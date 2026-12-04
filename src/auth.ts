import {AuthData, ContentType, LoginInfo, Params} from "./info";
import {ServerError, SirixClientError} from "./constants";
import {appendParams, definedHeaders} from "./params";

export type request = (
    urlString: string,
    requestInit: RequestInit,
    params?: Params
) => Promise<Response>;
export type shutdown = () => void;
export type logout = () => Promise<void>;
export type BrowserUploadRequest = (
    urlString: string,
    contentType: ContentType,
    body: string,
    params: Params,
    headers: Record<string, string>,
    onProgress?: (uploaded: number, total: number) => void,
    xhrFactory?: () => XMLHttpRequest) => Promise<number>;

interface Auth {
    request: request;
    unauthenticatedRequest: request;
    shutdown: shutdown;
    logout: logout;
    browserUploadRequest: BrowserUploadRequest;
}

/** How long before expiry the access token is refreshed. */
const REFRESH_LEAD_SECONDS = 10;
/** How many refresh attempts to make before falling back to credentials. */
const MAX_REFRESH_ATTEMPTS = 3;

/**
 * Seconds to wait before refreshing a token, or `undefined` when the token
 * carries no usable lifetime and therefore must not be refreshed on a timer.
 *
 * A server running with `auth.mode=none` answers `POST /token` with
 * `{"access_token":"auth-mode-none","token_type":"Bearer", …}` — no
 * `expires_in`. Computing `(expires_in - 10) * 1000` on that produces `NaN`,
 * which `setTimeout` coerces to `0`; the callback then re-armed itself and
 * hammered `POST /token` without bound. Guard the arithmetic before it
 * reaches `setTimeout`.
 */
export function refreshDelaySeconds(authData: AuthData): number | undefined {
    const expiresIn = authData.expires_in;
    if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) {
        return undefined;
    }
    return Math.max(0, expiresIn - REFRESH_LEAD_SECONDS);
}

export function initClient(loginInfo: LoginInfo, sirixUri: string): Promise<Auth> {
    let authData: AuthData | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    /**
     * Set by {@link shutdown}, and never cleared.
     *
     * `shutdown` clearing the current timer is not enough: a refresh already
     * in flight calls `scheduleRefresh` when its response arrives and would
     * arm a new timer after the caller asked the client to stop, keeping a
     * Node process alive indefinitely.
     */
    let stopped = false;

    function scheduleRefresh() {
        clearScheduled();
        if (stopped || authData === undefined) {
            return;
        }
        const delay = refreshDelaySeconds(authData);
        if (delay === undefined) {
            // The token states no lifetime, so there is nothing to refresh
            // against. Leave it in place rather than polling the endpoint.
            return;
        }
        timeout = setTimeout(refreshAndSetTimeout, delay * 1000);
        // A library's housekeeping timer should not be the reason a program
        // fails to exit. `unref` is Node-only; in a browser `setTimeout`
        // returns a number and there is nothing to unreference.
        if (typeof timeout === "object" && typeof timeout.unref === "function") {
            timeout.unref();
        }
    }

    /** Clear the pending timer, without marking the client stopped. */
    function clearScheduled() {
        if (timeout !== undefined) {
            clearTimeout(timeout);
            timeout = undefined;
        }
    }

    async function getTokenWithCredentials(): Promise<void> {
        const res = await fetch(`${sirixUri}/token`, {
            method: "POST",
            mode: "cors",
            headers: {"content-type": ContentType.JSON},
            body: JSON.stringify({...loginInfo, grant_type: "password"})
        });
        if (!res.ok) {
            const text = await res.text();
            throw new ServerError(res.status, text);
        }
        authData = await res.json() as AuthData;
        scheduleRefresh();
    }

    async function refreshAndSetTimeout(): Promise<void> {
        let attempt = 0;
        let newAuthData: AuthData | undefined;
        while (newAuthData === undefined && attempt < MAX_REFRESH_ATTEMPTS
            && !stopped) {
            newAuthData = await refreshClient();
            attempt++;
        }
        if (stopped) {
            // The caller shut the client down while a refresh was in flight.
            // Stop here rather than falling through to a credentials request
            // the caller no longer wants.
            return;
        }
        if (newAuthData !== undefined) {
            authData = newAuthData;
            scheduleRefresh();
            return;
        }
        await getTokenWithCredentials();
    }

    async function refreshClient(): Promise<AuthData | undefined> {
        const refreshToken = authData?.refresh_token;
        if (refreshToken === undefined) {
            // Nothing to refresh with; the caller falls back to credentials.
            return undefined;
        }
        try {
            const res = await fetch(`${sirixUri}/token`, {
                method: "POST",
                mode: "cors",
                headers: {"content-type": ContentType.JSON},
                body: JSON.stringify({refresh_token: refreshToken, grant_type: "refresh_token"})
            });
            if (res.status === 200) {
                return await res.json() as AuthData;
            }
            return undefined;
        } catch {
            return undefined;
        }
    }

    function shutdown() {
        stopped = true;
        clearScheduled();
    }

    function authorization(): Record<string, string> {
        if (authData === undefined) {
            return {};
        }
        return {
            authorization: `${authData.token_type} ${authData.access_token}`
        };
    }

    async function send(
        urlString: string,
        requestInit: RequestInit,
        params: Params,
        authorize: boolean
    ): Promise<Response> {
        const headers = definedHeaders({
            ...(requestInit.headers as Record<string, string | undefined> | undefined),
            ...(authorize ? authorization() : {}),
        });
        const url = appendParams(new URL(urlString, sirixUri), params);
        const res = await fetch(url.toString(), {...requestInit, headers});
        if (!res.ok) {
            throw new ServerError(res.status, await res.text());
        }
        return res;
    }

    function request(urlString: string, requestInit: RequestInit, params: Params = {}) {
        return send(urlString, requestInit, params, true);
    }

    /**
     * `GET /health`, `GET /metrics` and `GET /openapi.yaml` are declared
     * `security: []`: they carry no authorization header, so that they stay
     * reachable against a server whose token endpoint is unavailable.
     */
    function unauthenticatedRequest(urlString: string, requestInit: RequestInit, params: Params = {}) {
        return send(urlString, requestInit, params, false);
    }

    /** `POST /logout` revokes the principal returned by `POST /token`. */
    async function doLogout(): Promise<void> {
        shutdown();
        if (authData === undefined) {
            return;
        }
        const principal = authData;
        authData = undefined;
        const res = await fetch(`${sirixUri}/logout`, {
            method: "POST",
            mode: "cors",
            headers: {"content-type": ContentType.JSON},
            body: JSON.stringify(principal)
        });
        if (!res.ok) {
            throw new ServerError(res.status, await res.text());
        }
    }

    /**
     * `PUT` a resource body through `XMLHttpRequest`, reporting progress.
     *
     * This exists only because `fetch` cannot report upload progress. It
     * behaves like every other request otherwise: it resolves with the status
     * on success and rejects with a {@link ServerError} on a failing status or
     * with a {@link SirixClientError} on a transport error, rather than
     * handing a caller three callbacks and no way to tell the two apart.
     */
    function browserUploadRequest(
        urlString: string,
        contentType: ContentType,
        body: string,
        params: Params,
        headers: Record<string, string>,
        onProgress?: (uploaded: number, total: number) => void,
        xhrFactory?: () => XMLHttpRequest,
    ): Promise<number> {
        const create = xhrFactory ?? (
            typeof XMLHttpRequest === "function"
                ? () => new XMLHttpRequest()
                : undefined
        );
        if (create === undefined) {
            return Promise.reject(new SirixClientError(
                "a browser upload needs XMLHttpRequest, which this runtime does " +
                "not provide. Use create(), or pass an xhr factory."
            ));
        }
        const url = appendParams(new URL(urlString, sirixUri), params);
        const xhr = create();
        return new Promise<number>((resolve, reject) => {
            xhr.open("PUT", url.toString(), true);
            xhr.setRequestHeader("content-type", contentType);
            for (const [key, value] of Object.entries(
                {...authorization(), ...headers}
            )) {
                xhr.setRequestHeader(key, value);
            }
            if (onProgress !== undefined && xhr.upload !== undefined) {
                xhr.upload.onprogress = event => onProgress(
                    event.loaded, event.lengthComputable ? event.total : 0);
            }
            xhr.onerror = () => reject(new SirixClientError(
                `the upload to ${url.pathname} failed before a response arrived.`
            ));
            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(xhr.status);
                    return;
                }
                reject(new ServerError(xhr.status, xhr.responseText ?? ""));
            };
            xhr.send(body);
        });
    }

    return getTokenWithCredentials()
        .then(() => ({
            request,
            unauthenticatedRequest,
            shutdown,
            logout: doLogout,
            browserUploadRequest
        }));
}
