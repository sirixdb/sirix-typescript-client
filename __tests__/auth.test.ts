import {Sirix, sirixInit} from "../src/sirix";
import {ServerError, ServerErrorType} from "../src/constants";
import {refreshDelaySeconds} from "../src/auth";
import {
    AUTH_MODE_NONE_TOKEN,
    ContractServer,
    KEYCLOAK_TOKEN,
    startContractServer
} from "./support/contractServer";
import {expectServerError} from "./support/fixtures";

/**
 * TSC-110 — a token response without `expires_in` must not arm a timer.
 *
 * The defect these replace: `setTimeout(cb, (expires_in - 10) * 1000)` on an
 * absent `expires_in` evaluates to `NaN`, which `setTimeout` coerces to `0`;
 * the callback re-armed itself, so the client hammered `POST /token` without
 * bound against exactly the mode the server recommends for local
 * development.
 */
describe("refreshDelaySeconds (TSC-110)", () => {
    test("returns undefined when expires_in is absent", () => {
        expect(refreshDelaySeconds(AUTH_MODE_NONE_TOKEN)).toBeUndefined();
    });

    test("returns undefined rather than NaN for a non-numeric expires_in", () => {
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: "300" as never}))
            .toBeUndefined();
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: NaN}))
            .toBeUndefined();
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: Infinity}))
            .toBeUndefined();
    });

    test("subtracts the refresh lead from a usable lifetime", () => {
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: 300})).toBe(290);
    });

    test("waits within short positive lifetimes and ignores nonpositive lifetimes", () => {
        const delay = refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: 5})!;
        expect(delay).toBeGreaterThan(0);
        expect(delay).toBeLessThan(5);
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: 0})).toBeUndefined();
        expect(refreshDelaySeconds({...KEYCLOAK_TOKEN, expires_in: -1})).toBeUndefined();
    });

    test.each(["refresh-1", undefined])("five-second tokens pace refreshes (%s)", async refreshToken => {
        jest.useFakeTimers();
        const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async () =>
            new Response(JSON.stringify({...KEYCLOAK_TOKEN, expires_in: 5, refresh_token: refreshToken})));
        let client: Sirix | undefined;
        try {
            client = await sirixInit("http://localhost:9443", {username: "a", password: "b"});
            expect(fetch).toHaveBeenCalledTimes(1);
            let refreshedAt = Date.now();
            await jest.advanceTimersToNextTimerAsync();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(Date.now() - refreshedAt).toBeGreaterThan(0);
            expect(Date.now() - refreshedAt).toBeLessThan(5000);
            refreshedAt = Date.now();
            await jest.advanceTimersToNextTimerAsync();
            expect(fetch).toHaveBeenCalledTimes(3);
            expect(Date.now() - refreshedAt).toBeGreaterThan(0);
            expect(Date.now() - refreshedAt).toBeLessThan(5000);
        } finally {
            client?.shutdown();
            fetch.mockRestore();
            jest.useRealTimers();
        }
    });
});

describe("token handling (TSC-110)", () => {
    let server: ContractServer;
    let sirix: Sirix | undefined;

    afterEach(async () => {
        sirix?.shutdown();
        sirix = undefined;
        await server.stop();
    });

    test("an auth.mode=none token authenticates and arms no timer", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        expect(server.tokenRequests).toHaveLength(1);

        // If a timer had been armed with NaN -> 0 it would have fired by now
        // and posted again; let the event loop turn several times.
        for (let i = 0; i < 5; i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(server.tokenRequests).toHaveLength(1);
    });

    test("an auth.mode=none token is used as the authorization header", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await sirix.getInfo();
        expect(server.last.headers.authorization).toBe("Bearer auth-mode-none");
    });

    test("a Keycloak token is used as the authorization header", async () => {
        server = await startContractServer({token: KEYCLOAK_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await sirix.getInfo();
        expect(server.last.headers.authorization).toBe("Bearer access-1");
    });

    test("the credentials request carries grant_type=password", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "pw"});
        expect(JSON.parse(server.tokenRequests[0].body)).toEqual({
            username: "admin", password: "pw", grant_type: "password"
        });
    });

    test("a refused token rejects with the server's status", async () => {
        server = await startContractServer({tokenStatus: 401});
        const err = await expectServerError(
            sirixInit(server.uri, {username: "admin", password: "wrong"}));
        expect(err.status).toBe(401);
        expect(err.errorType).toBe(ServerErrorType.Unauthorized);
    });

    test("shutdown is safe when no timer was ever armed", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        expect(() => {
            client.shutdown();
            client.shutdown();
        }).not.toThrow();
    });

    test("logout posts the principal and clears the session (TSC-206)", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await sirix.logout();
        expect(server.tokenRequests).toHaveLength(1);
        const logout = server.requests.find(r => r.path === "/logout");
        expect(logout).toBeDefined();
        expect(JSON.parse(logout!.body)).toEqual(AUTH_MODE_NONE_TOKEN);
    });

    test("logout twice does not post twice", async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await sirix.logout();
        await sirix.logout();
        expect(server.requests.filter(r => r.path === "/logout")).toHaveLength(1);
    });
});

describe("unauthenticated endpoints (TSC-205)", () => {
    let server: ContractServer;
    let sirix: Sirix;

    beforeEach(async () => {
        server = await startContractServer({token: AUTH_MODE_NONE_TOKEN});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        server.reset();
    });

    afterEach(async () => {
        sirix.shutdown();
        await server.stop();
    });

    test.each([401, "connection"])("probes remain available after login fails: %s", async failure => {
        const unavailable = await startContractServer({
            tokenSequence: failure === "connection" ? [{drop: true}] : [{status: failure as number}],
        });
        const client = new Sirix();
        try {
            await expect(client.init({username: "a", password: "b"}, unavailable.uri)).rejects.toBeDefined();
            await expect(client.health()).resolves.toEqual({status: "UP"});
            await expect(client.metrics()).resolves.toContain("http_requests_total");
            await expect(client.openapi()).resolves.toContain("openapi:");
            expect(unavailable.requests.filter(r => r.method === "GET").map(r => r.headers.authorization))
                .toEqual([undefined, undefined, undefined]);
        } finally {
            client.shutdown();
            await unavailable.stop();
        }
    });

    test("probes work while login is still pending", async () => {
        const pending = await startContractServer({tokenSequence: [{delayMs: 300, body: AUTH_MODE_NONE_TOKEN}]});
        const client = new Sirix();
        const login = client.init({username: "a", password: "b"}, pending.uri);
        try {
            await expect(client.health()).resolves.toEqual({status: "UP"});
            await expect(client.metrics()).resolves.toContain("http_requests_total");
            await expect(client.openapi()).resolves.toContain("openapi:");
            await login;
        } finally {
            client.shutdown();
            await pending.stop();
        }
    });

    test.each(["logout", "shutdown"] as const)("initial credentials cannot revive a session after %s", async action => {
        const pending = await startContractServer({tokenSequence: [{delayMs: 100, body: AUTH_MODE_NONE_TOKEN}]});
        const client = new Sirix();
        const login = client.init({username: "a", password: "b"}, pending.uri);
        try {
            await client[action]();
            await login;
            await client.getInfo();
            expect(pending.last.headers.authorization).toBeUndefined();
        } finally {
            client.shutdown();
            await pending.stop();
        }
    });

    test("health carries no authorization header", async () => {
        await expect(sirix.health()).resolves.toEqual({status: "UP"});
        expect(server.last.path).toBe("/health");
        expect(server.last.headers.authorization).toBeUndefined();
    });

    test("metrics carries no authorization header and returns text", async () => {
        await expect(sirix.metrics()).resolves.toContain("http_requests_total");
        expect(server.last.headers.authorization).toBeUndefined();
    });

    test("openapi carries no authorization header and returns the schema", async () => {
        await expect(sirix.openapi()).resolves.toContain("openapi:");
        expect(server.last.headers.authorization).toBeUndefined();
    });
});

describe("ServerError shape (TSC-111)", () => {
    test("is a real Error so it survives a rejection", () => {
        const err = new ServerError(404, JSON.stringify({statusCode: 404, message: "gone"}));
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(ServerError);
        expect(err.stack).toBeDefined();
        expect(err.name).toBe("ServerError");
    });

    test("uses the message of the documented error envelope", () => {
        const err = new ServerError(400, JSON.stringify({statusCode: 400, message: "nodeId must be a long: 'x'"}));
        expect(err.message).toBe("nodeId must be a long: 'x'");
    });

    test("falls back to the raw body when it is not the envelope", () => {
        expect(new ServerError(500, "boom").message).toBe("boom");
    });

    test("reports an empty body without crashing", () => {
        expect(new ServerError(404, "").message).toBe("(no response body)");
    });

    test("keeps the unparsed body available", () => {
        const body = JSON.stringify({statusCode: 410, message: "pruned"});
        expect(new ServerError(410, body).body).toBe(body);
    });
});

describe("token refresh (TSC-110)", () => {
    let server: ContractServer;
    let sirix: Sirix | undefined;

    afterEach(async () => {
        sirix?.shutdown();
        sirix = undefined;
        await server.stop();
    });

    /** Wait until `predicate` holds, or fail after `timeoutMs`. */
    async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
            if (Date.now() > deadline) {
                throw new Error("condition did not hold in time");
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }

    /**
     * Wait until a request carries `expected` as its authorization header.
     *
     * A token response is applied after the request that fetched it is
     * recorded, so asserting right after the request count would race.
     */
    async function untilAuthorization(client: Sirix, expected: string): Promise<void> {
        let seen: string | undefined;
        const deadline = Date.now() + 3000;
        while (seen !== expected) {
            await client.getInfo();
            seen = server.last.headers.authorization;
            if (seen === expected) {
                return;
            }
            if (Date.now() > deadline) {
                throw new Error(`authorization stayed ${seen}, expected ${expected}`);
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }

    test("a short-lived token is refreshed with its refresh_token", async () => {
        server = await startContractServer({
            tokenSequence: [
                {body: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "refresh-1"}},
                {body: {...KEYCLOAK_TOKEN, access_token: "access-2", expires_in: 300}},
            ],
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await until(() => server.tokenRequests.length >= 2);
        expect(JSON.parse(server.tokenRequests[1].body)).toEqual({
            refresh_token: "refresh-1", grant_type: "refresh_token"
        });
        // The refresh response is applied asynchronously, so poll the header
        // rather than racing the request count.
        await untilAuthorization(sirix, "Bearer access-2");
    });

    test("a refused refresh falls back to credentials", async () => {
        server = await startContractServer({
            tokenSequence: [
                {body: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "refresh-1"}},
                {status: 401},
                {status: 401},
                {status: 401},
                {body: {...KEYCLOAK_TOKEN, access_token: "access-fresh", expires_in: 300}},
            ],
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await until(() => server.tokenRequests.length >= 5);
        // Three refresh attempts, then the credentials request.
        const last = JSON.parse(server.tokenRequests[4].body);
        expect(last).toEqual({username: "admin", password: "admin", grant_type: "password"});
        await untilAuthorization(sirix, "Bearer access-fresh");
    });

    test.each(["logout", "shutdown"] as const)("delayed credentials cannot revive a session after %s", async action => {
        server = await startContractServer({
            tokenSequence: [
                {body: {...KEYCLOAK_TOKEN, expires_in: 10}},
                {status: 401}, {status: 401}, {status: 401},
                {delayMs: 400, body: {...KEYCLOAK_TOKEN, access_token: "late-token", expires_in: 5}},
            ],
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await until(() => server.tokenRequests.length === 5);
        await sirix[action]();
        await new Promise(resolve => setTimeout(resolve, 1000));
        await sirix.getInfo();
        expect(server.last.headers.authorization).toBe(action === "logout" ? undefined : "Bearer access-1");
        expect(server.tokenRequests).toHaveLength(5);
    });

    test("a token with a lifetime but no refresh_token re-authenticates", async () => {
        server = await startContractServer({
            tokenSequence: [
                {body: {access_token: "a1", token_type: "Bearer", expires_in: 10}},
                {body: {access_token: "a2", token_type: "Bearer", expires_in: 300}},
            ],
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await until(() => server.tokenRequests.length >= 2);
        // With nothing to refresh against, the client must not post a
        // refresh_token request; it re-authenticates instead.
        expect(JSON.parse(server.tokenRequests[1].body)).toEqual({
            username: "admin", password: "admin", grant_type: "password"
        });
    });

    test("shutdown stops a scheduled refresh", async () => {
        server = await startContractServer({
            token: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "r"},
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        client.shutdown();
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(server.tokenRequests).toHaveLength(1);
    });

    /**
     * `shutdown` must stick. Clearing only the pending timer is not enough:
     * a refresh already in flight calls back into the scheduler when its
     * response arrives, and would arm a new timer after the caller asked the
     * client to stop — keeping a Node process alive indefinitely.
     */
    test("a refresh in flight when shutdown lands arms no new timer", async () => {
        server = await startContractServer({
            tokenSequence: [
                {body: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "r1"}},
                {body: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "r2"}},
            ],
            token: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "r3"},
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await until(() => server.tokenRequests.length >= 2);
        client.shutdown();
        // A request already on the wire when shutdown lands may still be
        // recorded, so let things settle and then assert that the count has
        // stopped growing. Without the fix the loop keeps refreshing and the
        // second window shows more requests than the first.
        await new Promise(resolve => setTimeout(resolve, 300));
        const settled = server.tokenRequests.length;
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(server.tokenRequests.length).toBe(settled);
    });

    test("shutdown disarms a timer that has not fired yet", async () => {
        server = await startContractServer({
            token: {...KEYCLOAK_TOKEN, expires_in: 11, refresh_token: "r"},
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        expect(server.tokenRequests).toHaveLength(1);
        client.shutdown();
        await new Promise(resolve => setTimeout(resolve, 2000));
        expect(server.tokenRequests).toHaveLength(1);
    }, 10000);

    test("a second shutdown is harmless", async () => {
        server = await startContractServer({
            token: {...KEYCLOAK_TOKEN, expires_in: 10, refresh_token: "r"},
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        client.shutdown();
        client.shutdown();
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(server.tokenRequests).toHaveLength(1);
    });
});

describe("a refresh that goes wrong", () => {
    const SHORT_LIVED = {
        access_token: "access-1",
        refresh_token: "refresh-1",
        token_type: "Bearer",
        expires_in: 11,
    };

    test("a dropped connection falls back to the credentials", async () => {
        // The refresh request never gets an answer. The client must not sit
        // there with an expiring token: it re-authenticates.
        const server = await startContractServer({
            tokenSequence: [
                {body: SHORT_LIVED},          // the initial login
                {drop: true},                 // refresh 1
                {drop: true},                 // refresh 2
                {drop: true},                 // refresh 3
                {body: {...SHORT_LIVED, access_token: "access-after-credentials"}},
            ],
        });
        const sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        try {
            // Wait for the fourth token request: three failed refreshes and
            // then the credentials request.
            const start = Date.now();
            while (server.tokenRequests.length < 5 && Date.now() - start < 8000) {
                await new Promise(r => setTimeout(r, 50));
            }
            expect(server.tokenRequests.length).toBeGreaterThanOrEqual(5);
            const grants = server.tokenRequests.map(
                r => JSON.parse(r.body).grant_type);
            expect(grants.slice(1, 4)).toEqual([
                "refresh_token", "refresh_token", "refresh_token",
            ]);
            // The last one presents the credentials, not a refresh token.
            expect(grants[4]).toBe("password");
            expect(JSON.parse(server.tokenRequests[4].body).username).toBe("admin");
        } finally {
            sirix.shutdown();
            await server.stop();
        }
    }, 20000);

    test("a shutdown during a refresh stops there, with no credentials request",
        async () => {
            // The refresh is held open; `shutdown()` lands while it is in
            // flight. The client must not fall through to a credentials
            // request for a session the caller has closed.
            const server = await startContractServer({
                tokenSequence: [
                    {body: SHORT_LIVED},
                    {delayMs: 400, status: 401},
                ],
            });
            const sirix = await sirixInit(server.uri, {
                username: "admin", password: "admin",
            });
            try {
                const start = Date.now();
                while (server.tokenRequests.length < 2 && Date.now() - start < 5000) {
                    await new Promise(r => setTimeout(r, 20));
                }
                expect(server.tokenRequests.length).toBe(2);
                // The answer has not arrived yet: shut down mid-flight.
                sirix.shutdown();
                await new Promise(r => setTimeout(r, 1200));
                expect(server.tokenRequests.length).toBe(2);
            } finally {
                await server.stop();
            }
        }, 20000);
});
