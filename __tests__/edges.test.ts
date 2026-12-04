import {Sirix, sirixInit} from "../src/sirix";
import {DBType} from "../src/info";
import {ServerError, SirixClientError} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";

/**
 * The failure paths the happy-path suites do not reach.
 *
 * Each of these is a branch that only runs when something goes wrong — a
 * dropped connection, a logout the server refuses, an error body with no
 * `message`. They are the branches most likely to be wrong, because nothing
 * exercises them in normal use, so they are pinned here rather than left to
 * the coverage report.
 */

/**
 * The server the current test started, if it started one. Several tests here
 * need no server at all, so this is cleared after each test rather than
 * stopped twice.
 */
let server: ContractServer | undefined;

async function serve(
    options: Parameters<typeof startContractServer>[0]
): Promise<ContractServer> {
    server = await startContractServer(options);
    return server;
}

/** The most recent recorded request with this method. */
function lastOf(method: string) {
    if (server === undefined) {
        throw new Error("this test started no server");
    }
    const found = server.byMethod(method);
    if (found.length === 0) {
        throw new Error(`no ${method} request was recorded`);
    }
    return found[found.length - 1];
}

afterEach(async () => {
    const running = server;
    server = undefined;
    if (running !== undefined) {
        await running.stop();
    }
});

describe("a server that cannot be reached", () => {
    /** A port that nothing listens on: a connection refused, not a 404. */
    async function unreachable(): Promise<Sirix> {
        const scratch = await startContractServer({});
        const uri = scratch.uri;
        const sirix = await sirixInit(uri, {username: "admin", password: "admin"});
        await scratch.stop();
        return sirix;
    }

    test("existence checks reject a connection failure", async () => {
        const sirix = await unreachable();
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await expect(resource.exists()).rejects.toBeDefined();
        await expect(sirix.database("testing", DBType.JSON).jsonStore("test").exists()).rejects.toBeDefined();
        sirix.shutdown();
    });

    test("a read rejects rather than resolving with nothing", async () => {
        const sirix = await unreachable();
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await expect(resource.read()).rejects.toBeDefined();
        sirix.shutdown();
    });
});

describe("existence status contract", () => {
    test.each([401, 403, 404, 500])("only 404 means absence, not status %s", async status => {
        const running = await serve({});
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const transport = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, {status}));
        try {
            const db = sirix.database("testing", DBType.JSON);
            for (const resource of [db.resource("test"), db.jsonStore("test")]) {
                if (status === 404) {
                    await expect(resource.exists()).resolves.toBe(false);
                } else {
                    await expect(resource.exists()).rejects.toMatchObject({status});
                }
            }
        } finally {
            transport.mockRestore();
            sirix.shutdown();
        }
    });
});

describe("logout", () => {
    test("a refused logout rejects with the server's status", async () => {
        const running = await serve({logoutStatus: 401});
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        let caught: unknown;
        try {
            await sirix.logout();
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ServerError);
        expect((caught as ServerError).status).toBe(401);
        sirix.shutdown();
    });

    test("after a logout the client sends no authorization header", async () => {
        // The token is forgotten before the call, so a request that follows a
        // logout must not present a stale bearer token.
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        await sirix.logout();
        running.reset();
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.read();
        expect(lastOf("GET").headers.authorization).toBeUndefined();
        sirix.shutdown();
    });
});

describe("an error body the client did not expect", () => {
    test("a JSON body without a message falls back to the raw text", () => {
        const error = new ServerError(500, '{"error":"boom","code":7}');
        expect(error.message).toBe('{"error":"boom","code":7}');
    });

    test("a JSON body whose message is not a string falls back too", () => {
        const error = new ServerError(500, '{"message":{"nested":true}}');
        expect(error.message).toBe('{"message":{"nested":true}}');
    });

    test("a non-JSON body is the message", () => {
        const error = new ServerError(502, "<html>Bad Gateway</html>");
        expect(error.message).toBe("<html>Bad Gateway</html>");
    });

    test("an empty body says so rather than being blank", () => {
        const error = new ServerError(500, "");
        expect(error.message).toBe("(no response body)");
    });

    test("a JSON null body is not mistaken for an object", () => {
        const error = new ServerError(500, "null");
        expect(error.message).toBe("null");
    });
});

describe("JsonStore surface", () => {
    test("create() PUTs the default empty array", async () => {
        const running = await serve({
            databases: [{name: "testing", type: "json"}],
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const store = sirix.database("testing", DBType.JSON).jsonStore("store");
        await store.create();
        const sent = lastOf("PUT");
        expect(sent.path).toBe("/testing/store");
        expect(sent.body).toBe("[]");
        expect(sent.headers["content-type"]).toBe("application/json");
        sirix.shutdown();
    });

    test("create() passes the caller's data and parameters through", async () => {
        const running = await serve({
            databases: [{name: "testing", type: "json"}],
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const store = sirix.database("testing", DBType.JSON).jsonStore("store");
        await store.create('[{"a":1}]', {commitMessage: "seed"});
        const sent = lastOf("PUT");
        expect(sent.body).toBe('[{"a":1}]');
        expect(sent.query.get("commitMessage")).toBe("seed");
        sirix.shutdown();
    });

    test("exists() asks with HEAD and reports what the server says", async () => {
        const running = await serve({
            resources: {"/testing/store": {nodeKeys: [0], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const db = sirix.database("testing", DBType.JSON);
        await expect(db.jsonStore("store").exists()).resolves.toBe(true);
        expect(lastOf("HEAD").path).toBe("/testing/store");
        await expect(db.jsonStore("absent").exists()).resolves.toBe(false);
        sirix.shutdown();
    });
});

describe("unwrapRevision leaves what it does not recognise alone", () => {
    async function findAllWith(results: unknown[]): Promise<unknown[]> {
        const running = await serve({
            resources: {"/testing/store": {nodeKeys: [0, 1, 2], body: []}},
            queryResults: results,
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const store = sirix.database("testing", DBType.JSON).jsonStore("store");
        const found = await store.findAll({}) as unknown[];
        sirix.shutdown();
        return found;
    }

    test("a primitive passes through", async () => {
        expect(await findAllWith([1, "two", true, null])).toEqual([1, "two", true, null]);
    });

    test("an array passes through", async () => {
        expect(await findAllWith([[1, 2]])).toEqual([[1, 2]]);
    });

    test("an object with a different key count passes through", async () => {
        const item = {revisionNumber: 1, revision: {a: 1}};
        expect(await findAllWith([item])).toEqual([item]);
    });

    test("an object with three other keys passes through", async () => {
        const item = {a: 1, b: 2, c: 3};
        expect(await findAllWith([item])).toEqual([item]);
    });

    test("the annotation itself is unwrapped", async () => {
        const item = {
            revisionNumber: 3,
            revisionTimestamp: "2026-12-04T09:00:00Z",
            revision: {a: 1},
        };
        expect(await findAllWith([item])).toEqual([{a: 1}]);
    });
});

describe("a response envelope the client does not recognise", () => {
    test("a query answer with no `rest` member reads as no results", async () => {
        // The client must not hand a caller `undefined` where the contract
        // says a list: an envelope it cannot read means nothing was found.
        const running = await serve({
            resources: {"/testing/store": {nodeKeys: [0, 1], body: []}},
            queryEnvelope: {},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const store = sirix.database("testing", DBType.JSON).jsonStore("store");
        await expect(store.findAll({})).resolves.toEqual([]);
        await expect(store.history(2)).resolves.toEqual([]);
        await expect(store.historyEmbed(2)).resolves.toEqual([]);
        sirix.shutdown();
    });
});

describe("methods called with no arguments at all", () => {
    /** Every optional-parameter default, exercised rather than assumed. */
    test("readWithMetadata, resourceDelete and createBrowser take none", async () => {
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");

        await resource.readWithMetadata();
        // The point is the default: no arguments still asks for metadata.
        expect(lastOf("GET").query.get("withMetaData")).toBe("true");
        expect(lastOf("GET").query.has("nodeId")).toBe(false);

        await resource.delete();
        expect(lastOf("DELETE").path).toBe("/testing/test");

        // No `xhr` factory and no options: the no-XMLHttpRequest branch.
        await expect(resource.createBrowser("[]")).rejects.toBeDefined();
        sirix.shutdown();
    });
});

describe("a diff range mixing a revision number and a date", () => {
    test("each end is resolved on its own", async () => {
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        // The contract server's history has revisions 1 and 2; the second end
        // is a date, the first a plain number, so both arms of the pair run.
        await resource.diff(1, new Date("2030-01-01T00:00:00Z"));
        const sent = lastOf("GET");
        expect(sent.path).toBe("/testing/test/diff");
        expect(sent.query.get("first-revision")).toBe("1");
        expect(sent.query.get("second-revision")).toBeDefined();
        sirix.shutdown();
    });

    test("a date first and a number second resolves the other way round", async () => {
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        // The history holds revisions 1 (2026-01-01) and 2 (2026-01-02); the
        // date picks 1, and the plain number passes straight through.
        await resource.diff(new Date("2026-01-01T12:00:00Z"), 2);
        const sent = lastOf("GET");
        expect(sent.query.get("first-revision")).toBe("1");
        expect(sent.query.get("second-revision")).toBe("2");
        sirix.shutdown();
    });

    test("a date before every commit is refused, naming the history", async () => {
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await expect(resource.diff(new Date("1999-01-01T00:00:00Z"), 2))
            .rejects.toThrow(/at or before 1999-01-01/);
        sirix.shutdown();
    });
});

describe("the error types carry their own identity", () => {
    test("ServerError names itself and keeps the raw body", () => {
        const error = new ServerError(404, '{"statusCode":404,"message":"gone"}');
        expect(error.name).toBe("ServerError");
        expect(error.message).toBe("gone");
        expect(error.body).toBe('{"statusCode":404,"message":"gone"}');
        expect(error.stack).toContain("ServerError");
    });

    test("SirixClientError names itself", () => {
        const error = new SirixClientError("refused");
        expect(error.name).toBe("SirixClientError");
        expect(error.message).toBe("refused");
    });

    test("a bare JSON scalar body is the message, not undefined", () => {
        // `JSON.parse("5")` is a number, which has no `message`; reading one
        // anyway would make the message `undefined`.
        expect(new ServerError(500, "5").message).toBe("5");
        expect(new ServerError(500, '"text"').message).toBe('"text"');
        expect(new ServerError(500, "true").message).toBe("true");
    });
});

describe("a whole-resource delete carries nothing but the method", () => {
    test("no nodeId, no content type, no precondition", async () => {
        // The route takes no body and no precondition. Sending a content type
        // or an If-Match on it would be a request the contract does not have.
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.delete();
        const sent = lastOf("DELETE");
        expect(sent.path).toBe("/testing/test");
        expect([...sent.query.keys()]).toEqual([]);
        expect(sent.headers["content-type"]).toBeUndefined();
        expect(sent.headers["if-match"]).toBeUndefined();
        sirix.shutdown();
    });

    test("a null nodeId is an absent nodeId, not a node delete", async () => {
        // `nodeId` typed optional still arrives as `null` from JSON callers.
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: []}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.delete({nodeId: null} as unknown as {nodeId?: number});
        const sent = lastOf("DELETE");
        expect([...sent.query.keys()]).toEqual([]);
        expect(sent.headers["content-type"]).toBeUndefined();
        sirix.shutdown();
    });

    test("a node delete does carry the precondition and the node", async () => {
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: [], etag: "-528009837037194140"}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.delete({nodeId: 2});
        const sent = lastOf("DELETE");
        expect(sent.query.get("nodeId")).toBe("2");
        expect(sent.headers["if-match"]).toBeDefined();
        sirix.shutdown();
    });
});

describe("content negotiation on every route that has it", () => {
    test("the server listing, a query and an existence check all state accept",
        async () => {
            const running = await serve({
                resources: {"/testing/test": {nodeKeys: [0], body: []}},
            });
            const sirix = await sirixInit(running.uri, {username: "a", password: "b"});

            await sirix.getInfo();
            expect(lastOf("GET").headers.accept).toBe("application/json");

            await sirix.query({query: "1"});
            const query = lastOf("POST");
            expect(query.headers["content-type"]).toBe("application/json");
            expect(query.headers.accept).toBe("application/json");

            await sirix.database("testing", DBType.JSON).resource("test").exists();
            expect(lastOf("HEAD").headers.accept).toBe("application/json");

            await sirix.database("testing", DBType.XML).resource("test").exists();
            expect(lastOf("HEAD").headers.accept).toBe("application/xml");

            sirix.shutdown();
        });

    test("the token request states its content type", async () => {
        const running = await serve({});
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        expect(running.tokenRequests[0].headers["content-type"])
            .toBe("application/json");
        sirix.shutdown();
    });
});

describe("unwrapRevision only unwraps the annotation itself", () => {
    test("a document carrying those three fields and more is left whole",
        async () => {
            // A stored document may legitimately have a `revision` field. Only
            // the server's annotation — exactly those three keys — is unwrapped.
            const item = {
                revisionNumber: 1,
                revisionTimestamp: "2026-12-04T09:00:00Z",
                revision: {a: 1},
                name: "a document of its own",
            };
            const running = await serve({
                resources: {"/testing/store": {nodeKeys: [0, 1], body: []}},
                queryResults: [item],
            });
            const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
            const store = sirix.database("testing", DBType.JSON).jsonStore("store");
            await expect(store.findAll({})).resolves.toEqual([item]);
            sirix.shutdown();
        });
});

describe("findByKey returns the document", () => {
    test("the node the server sent, not an empty promise", async () => {
        const running = await serve({
            resources: {
                "/testing/store": {nodeKeys: [0, 1, 2], body: [{a: 1}, {b: 2}]},
            },
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const store = sirix.database("testing", DBType.JSON).jsonStore("store");
        const found = await store.findByKey(2);
        expect(found).toBeDefined();
        expect(lastOf("GET").query.get("nodeId")).toBe("2");
        sirix.shutdown();
    });
});

describe("the conditional-write token is opaque (TSC-105)", () => {
    test("a negative token is carried back unchanged", async () => {
        // The server's token is a signed long today and negative often
        // enough that a client validating it as digits would break on a
        // token the server itself had just issued. The client must not
        // inspect it at all.
        const token = "-528009837037194140";
        const running = await serve({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2], body: [], etag: token}},
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await expect(resource.getEtag(2)).resolves.toBe(token);
        await resource.update({nodeId: 2, data: "{}"});
        expect(lastOf("POST").headers["if-match"]).toBe(token);
        sirix.shutdown();
    });
});

describe("the newest revision at or before a date (TSC-104)", () => {
    test("is found whatever order the history arrives in", async () => {
        // The route's ordering is not part of the contract, so the client must
        // not depend on the newest commit coming first.
        const ascending = [
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000001Z",
                author: "admin", commitMessage: ""},
            {revision: 2, revisionTimestamp: "2026-01-02T00:00:00.000002Z",
                author: "admin", commitMessage: ""},
            {revision: 3, revisionTimestamp: "2026-01-03T00:00:00.000003Z",
                author: "admin", commitMessage: ""},
        ];
        const running = await serve({
            resources: {
                "/testing/test": {nodeKeys: [0, 1, 2], body: [], history: ascending},
            },
        });
        const sirix = await sirixInit(running.uri, {username: "a", password: "b"});
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        // Revisions 1 and 2 are at or before this instant; 2 is the newest.
        await resource.diff(new Date("2026-01-02T12:00:00Z"), 3);
        expect(lastOf("GET").query.get("first-revision")).toBe("2");
        sirix.shutdown();
    });
});
