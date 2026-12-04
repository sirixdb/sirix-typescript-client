import {BrowserUploadRequest, initClient, logout, request, shutdown} from "./auth";
import {
    BulkCreateResourceParams,
    Commit,
    ContentType,
    CreateResourceParams,
    DeleteParams,
    DiffParams,
    History,
    HistoryParams,
    LoginInfo,
    Params,
    PathSummary,
    QueryParams,
    ReadParams,
    ResourceList,
    ResourceUpload,
    RevertParams,
    RevertResult,
    UpdateParams,
    UploadOptions
} from "./info";
import {definedHeaders, definedParams, RETIRED_PAGINATION_PARAM} from "./params";
import {ServerError, SirixClientError} from "./constants";

/**
 * The conditional-write precondition header.
 *
 * `REST-204` names `If-Match` and keeps the legacy request `ETag` header as an
 * alias; the client sends the specified name.
 */
const PRECONDITION_HEADER = "If-Match";

/** `If-None-Match: *` / `If-Match: *` — the RFC 9110 existence preconditions. */
const ANY_ENTITY = "*";

function assertNoRetiredParam(params: Params): Params {
    if (Object.prototype.hasOwnProperty.call(params, RETIRED_PAGINATION_PARAM)) {
        throw new SirixClientError(
            `'${RETIRED_PAGINATION_PARAM}' is not a SirixDB 1.0 parameter and the server ` +
            `rejects it with 400; pass 'startNodeKey' instead.`
        );
    }
    return params;
}

export default class Client {
    private _request!: request;
    private _unauthenticatedRequest!: request;
    private _browserUploadRequest!: BrowserUploadRequest;
    public shutdown!: shutdown;
    public logout!: logout;

    public init(loginInfo: LoginInfo, sirixUri: string) {
        const auth = initClient(loginInfo, sirixUri);
        this._request = auth.request;
        this._unauthenticatedRequest = auth.unauthenticatedRequest;
        this._browserUploadRequest = auth.browserUploadRequest;
        this.shutdown = auth.shutdown;
        this.logout = auth.logout;
        return auth.ready;
    }

    // ---------------------------------------------------------------- server

    public globalInfo(resources: boolean = true): Promise<Response> {
        return this._request("/", {method: "GET", headers: {accept: ContentType.JSON}},
            definedParams({withResources: resources}));
    }

    public deleteAll(): Promise<Response> {
        return this._request("/", {method: "DELETE"});
    }

    public postQuery(query: QueryParams): Promise<Response> {
        return this._request("/", {
            method: "POST",
            headers: {"content-type": ContentType.JSON, accept: ContentType.JSON},
            body: JSON.stringify(definedParams(query))
        });
    }

    /** `GET /health` — unauthenticated by design. */
    public health(): Promise<Response> {
        return this._unauthenticatedRequest("/health", {
            method: "GET", headers: {accept: ContentType.JSON}
        });
    }

    /** `GET /metrics` — Prometheus text exposition, unauthenticated by design. */
    public metrics(): Promise<Response> {
        return this._unauthenticatedRequest("/metrics", {method: "GET"});
    }

    /** `GET /openapi.yaml` — the server's own schema, unauthenticated by design. */
    public openapi(): Promise<Response> {
        return this._unauthenticatedRequest("/openapi.yaml", {method: "GET"});
    }

    // -------------------------------------------------------------- database

    public createDatabase(name: string, contentType: ContentType): Promise<Response> {
        return this._request(`/${name}`, {
            method: "PUT",
            headers: {"content-type": contentType}
        });
    }

    public getDatabaseInfo(name: string): Promise<ResourceList> {
        return this._request(`/${name}`, {
            method: "GET",
            headers: {accept: ContentType.JSON}
        }).then(res => res.json() as Promise<ResourceList>);
    }

    public deleteDatabase(name: string): Promise<Response> {
        return this._request(`/${name}`, {method: "DELETE"});
    }

    /**
     * `POST /{database}` — multipart bulk create. Each upload becomes a
     * resource named after its file. All uploads must be of one type, and the
     * request fails on the first file that cannot be imported.
     */
    public async createResources(
        dbName: string,
        contentType: ContentType,
        uploads: ResourceUpload[],
        resourceParams?: BulkCreateResourceParams
    ): Promise<Response> {
        if (uploads.length === 0) {
            throw new SirixClientError(
                "a multipart bulk create needs at least one resource; the server " +
                "rejects a request with no uploaded file with 400."
            );
        }
        const form = new FormData();
        for (const upload of uploads) {
            form.append(upload.name, new Blob([upload.data], {type: contentType}), upload.name);
        }
        return this._request(`/${dbName}`, {method: "POST", body: form},
            definedParams({hashType: resourceParams?.hashType, useDeweyIDs: resourceParams?.useDeweyIDs}));
    }

    // -------------------------------------------------------------- resource

    public resourceExists(dbName: string, contentType: ContentType,
                          resource: string): Promise<boolean> {
        return this._request(`/${dbName}/${resource}`, {
            method: "HEAD",
            headers: {accept: contentType}
        })
            .then(res => res.ok)
            .catch(error => {
                if (error instanceof ServerError && error.status === 404) {
                    return false;
                }
                throw error;
            });
    }

    /**
     * Query-string parameters of a creation route.
     *
     * `hashType` is sent only when the caller passed one, so a resource is
     * created with the server's documented default `NONE`. The client does
     * not carry a default of its own: hashes staying off is the 1.0 decision,
     * and `REST-204` retires the node hash as a precondition in every hash
     * mode, so turning hashing on would cost storage and erasure guarantees
     * without buying a durable mechanism.
     */
    private static creationParams(resourceParams?: CreateResourceParams): Params {
        if (!resourceParams) {
            return {};
        }
        return definedParams({
            hashType: resourceParams.hashType,
            useDeweyIDs: resourceParams.useDeweyIDs,
            commitMessage: resourceParams.commitMessage,
            commitTimestamp: resourceParams.commitTimestamp,
        });
    }

    /** The RFC 9110 existence preconditions of `PUT /{database}/{resource}`. */
    private static creationHeaders(
        contentType: ContentType,
        resourceParams?: CreateResourceParams
    ): Record<string, string> {
        if (resourceParams?.createOnly && resourceParams?.replaceOnly) {
            throw new SirixClientError(
                "createOnly and replaceOnly are mutually exclusive: the server evaluates " +
                "If-None-Match first, so the request could only ever answer 412."
            );
        }
        return definedHeaders({
            "content-type": contentType,
            "If-None-Match": resourceParams?.createOnly ? ANY_ENTITY : undefined,
            "If-Match": resourceParams?.replaceOnly ? ANY_ENTITY : undefined,
        });
    }

    public async createResource(dbName: string, contentType: ContentType,
                                resource: string, body: string,
                                resourceParams?: CreateResourceParams): Promise<Response> {
        return this._request(`/${dbName}/${resource}`, {
            method: "PUT",
            headers: Client.creationHeaders(contentType, resourceParams),
            body
        }, Client.creationParams(resourceParams));
    }

    /**
     * `PUT /{database}/{resource}` through `XMLHttpRequest`, with progress.
     *
     * Takes the same creation parameters and preconditions as
     * {@link createResource}, so a browser caller is not quietly limited to a
     * plain create.
     */
    public async createResourceBrowser(
        dbName: string, contentType: ContentType, resource: string,
        body: string, options: UploadOptions
    ): Promise<number> {
        const {onProgress, xhr, ...resourceParams} = options;
        return this._browserUploadRequest(
            `/${dbName}/${resource}`, body,
            Client.creationParams(resourceParams),
            Client.creationHeaders(contentType, resourceParams),
            onProgress, xhr);
    }

    public async readResource(dbName: string, contentType: ContentType,
                              resource: string, params: ReadParams | QueryParams): Promise<Response> {
        return this._request(`/${dbName}/${resource}`, {
            method: "GET",
            headers: {accept: contentType},
        }, assertNoRetiredParam(definedParams(params)));
    }

    /**
     * `GET /{database}/{resource}/history`.
     *
     * JSON-only on the server (the route declares
     * `produces("application/json")`), including for an XML resource, so this
     * takes no content type.
     */
    public async history(dbName: string, resource: string,
                        params: HistoryParams = {}): Promise<Commit[]> {
        if ((params.startRevision === undefined) !== (params.endRevision === undefined)) {
            throw new SirixClientError(
                "startRevision and endRevision are an inclusive range and must be given together."
            );
        }
        return this._request(`/${dbName}/${resource}/history`, {
            method: "GET",
            headers: {accept: ContentType.JSON}
        }, definedParams(params))
            .then(res => res.json() as Promise<History>)
            .then(data => data.history);
    }

    public diff(dbName: string, resource: string, params: DiffParams): Promise<Response> {
        return this._request(`/${dbName}/${resource}/diff`, {
            method: "GET",
            headers: {accept: ContentType.JSON}
        }, definedParams(params));
    }

    /** `GET /{database}/{resource}/pathSummary` (EXPERIMENTAL server-side). */
    public pathSummary(dbName: string, resource: string, revision?: number): Promise<PathSummary> {
        return this._request(`/${dbName}/${resource}/pathSummary`, {
            method: "GET",
            headers: {accept: ContentType.JSON}
        }, definedParams({revision}))
            .then(res => res.json() as Promise<PathSummary>);
    }

    /** `POST /{database}/{resource}/revert`. */
    public revert(dbName: string, resource: string, params: RevertParams): Promise<RevertResult> {
        return this._request(`/${dbName}/${resource}/revert`, {
            method: "POST",
            headers: {"content-type": ContentType.JSON, accept: ContentType.JSON},
            body: JSON.stringify(definedParams(params))
        }).then(res => res.json() as Promise<RevertResult>);
    }

    /**
     * `HEAD /{database}/{resource}` — read the conditional-write token.
     *
     * `accept` is always sent: without it the request matches the XML
     * `produces` route, which fails with 500 against a JSON database.
     */
    public getEtag(dbName: string, contentType: ContentType, resource: string,
                   params: ReadParams): Promise<Response> {
        return this._request(`/${dbName}/${resource}`, {
            method: "HEAD",
            headers: {accept: contentType}
        }, definedParams(params));
    }

    public update(dbName: string, contentType: ContentType, resource: string,
                  updateParams: UpdateParams): Promise<Response> {
        return this._request(`/${dbName}/${resource}`, {
            method: "POST",
            headers: definedHeaders({
                "content-type": contentType,
                [PRECONDITION_HEADER]: updateParams.etag,
            }),
            body: updateParams.data
        }, definedParams({
            nodeId: updateParams.nodeId,
            insert: updateParams.insert,
            commitMessage: updateParams.commitMessage,
            commitTimestamp: updateParams.commitTimestamp,
        }));
    }

    public resourceDelete(dbName: string, contentType: ContentType, resource: string,
                          deleteParams: DeleteParams): Promise<Response> {
        const {nodeId, etag} = deleteParams;
        if (nodeId === undefined || nodeId === null) {
            // Whole-resource delete: a nodeId must not be sent at all, and no
            // precondition applies.
            return this._request(`/${dbName}/${resource}`, {method: "DELETE"});
        }
        return this._request(`/${dbName}/${resource}`, {
            method: "DELETE",
            headers: definedHeaders({
                "content-type": contentType,
                [PRECONDITION_HEADER]: etag,
            })
        }, definedParams({nodeId}));
    }
}
