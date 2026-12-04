import {Sirix, sirixInit} from "../src/sirix";
import Database from "../src/database";
import Resource from "../src/resource";
import {DBType, MetaType} from "../src/info";
import {ServerErrorType, SirixClientError} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";
import {
    expectServerError,
    metadataNode,
    resourceQuery,
    rollingEtag,
    rollingHashHex
} from "./support/fixtures";

let server: ContractServer;
let sirix: Sirix;
let db: Database;
let resource: Resource;

beforeEach(async () => {
    server = await startContractServer({
        resources: {
            "/testing/test": {
                body: [{a: 1}, {a: 2}, {a: 3}, {a: 4}],
                nodeKeys: [0, 1, 2, 3, 4, 5],
                pages: {
                    // The initial page is a bare value; a continuation page
                    // carrying startNodeKey is wrapped as {"value": …}.
                    initial: [{a: 1}, {a: 2}],
                    "4": {value: [{a: 3}, {a: 4}]},
                },
            },
            "/testing/hashed": {etag: rollingEtag, nodeKeys: [0, 1, 2, 3], body: [{a: 1}]},
        },
    });
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    db = sirix.database("testing", DBType.JSON);
    resource = db.resource("test");
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

describe("pagination cursor (TSC-101)", () => {
    test("sends startNodeKey and never the retired name", async () => {
        await resource.read({nextTopLevelNodes: 10, startNodeKey: 5});
        expect(server.last.query.get("nextTopLevelNodes")).toBe("10");
        expect(server.last.query.get("startNodeKey")).toBe("5");
        expect(server.last.url).not.toContain("lastTopLevelNodeKey");
    });

    test("pages forward without ever emitting the retired name", async () => {
        await resource.read({nextTopLevelNodes: 2});
        await resource.read({nextTopLevelNodes: 2, startNodeKey: 4});
        const [first, second] = server.byMethod("GET");
        expect(first.query.has("startNodeKey")).toBe(false);
        expect(second.query.get("startNodeKey")).toBe("4");
        server.requests.forEach(r => expect(r.url).not.toContain("lastTopLevelNodeKey"));
    });

    test("an initial page is bare and a continuation page is wrapped", async () => {
        const initial = await resource.read({nextTopLevelNodes: 2});
        const next = await resource.read({nextTopLevelNodes: 2, startNodeKey: 4});
        expect(initial).toEqual([{a: 1}, {a: 2}]);
        expect(next).toEqual({value: [{a: 3}, {a: 4}]});
    });

    test("read() cannot emit the retired name even when a caller supplies it", async () => {
        // read() builds its query string from a fixed set of options, so an
        // unknown key is dropped rather than forwarded: there is no code path
        // from read() to the retired spelling.
        await resource.read({nextTopLevelNodes: 2, lastTopLevelNodeKey: 4} as never);
        expect(server.last.url).not.toContain("lastTopLevelNodeKey");
        expect(server.last.query.get("nextTopLevelNodes")).toBe("2");
    });

    test("the pass-through query path refuses the retired name", async () => {
        // query() forwards a caller's parameter object verbatim, so that path
        // needs its own guard; it refuses rather than letting the server 400.
        await expect(
            resource.query({query: ".", lastTopLevelNodeKey: 4} as never)
        ).rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });

    test("the server refuses the retired name, so the guard is not cosmetic", async () => {
        // Reach past the client's own guard to prove the contract server —
        // and the real server it mirrors — rejects the old spelling.
        const res = await fetch(`${server.uri}/testing/test?nextTopLevelNodes=2&lastTopLevelNodeKey=4`);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({
            statusCode: 400,
            message: "Query parameter 'lastTopLevelNodeKey' is no longer supported; use 'startNodeKey' instead.",
        });
    });
});

describe("zero-valued parameters (TSC-102)", () => {
    test("nodeId 0 addresses the document root instead of being dropped", async () => {
        await resource.read({nodeId: 0});
        expect(server.last.query.get("nodeId")).toBe("0");
    });

    test("startNodeKey 0 is sent, because it is not the same as omitting it", async () => {
        await resource.read({nextTopLevelNodes: 2, startNodeKey: 0});
        expect(server.last.query.get("startNodeKey")).toBe("0");
    });

    test("maxLevel 0 and maxChildren 0 are sent", async () => {
        await resource.read({maxLevel: 0, maxChildren: 0, numberOfNodes: 0});
        expect(server.last.query.get("maxLevel")).toBe("0");
        expect(server.last.query.get("maxChildren")).toBe("0");
        expect(server.last.query.get("numberOfNodes")).toBe("0");
    });

    test("a read with no options still sends prettyPrint=false and nothing else", async () => {
        await resource.read();
        expect(server.last.search).toBe("prettyPrint=false");
    });

    test("an explicit prettyPrint wins over the default", async () => {
        await resource.read({prettyPrint: true});
        expect(server.last.query.get("prettyPrint")).toBe("true");
    });
});

describe("metadata reads (TSC-103, TSC-108)", () => {
    test("sends the canonical withMetaData spelling", async () => {
        await resource.readWithMetadata({nodeId: 2});
        expect(server.last.query.get("withMetaData")).toBe("true");
        expect(server.last.url).not.toContain("withMetadata=");
    });

    test("honours an explicit metadata mode", async () => {
        await resource.readWithMetadata({metaType: MetaType.KEYAndChild});
        expect(server.last.query.get("withMetaData")).toBe("nodeKeyAndChildCount");
    });

    test("a fused member keeps its name and its value is the child array", async () => {
        sirix.shutdown();
        await server.stop();
        server = await startContractServer({resources: {"/testing/test": {body: metadataNode, nodeKeys: [2]}}});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        resource = sirix.database("testing", DBType.JSON).resource("test");
        const typed = await resource.readWithMetadata({nodeId: 2});
        expect(typed).toMatchObject({
            metadata: {hash: "1977654af725e09e"},
            value: [{key: "a", metadata: {type: "OBJECT_NAMED_NUMBER"}, value: 1}],
        });
    });
});

describe("revision selection (TSC-108)", () => {
    test("a revision number is sent as revision", async () => {
        await resource.read({revision: 3});
        expect(server.last.query.get("revision")).toBe("3");
    });

    test("a date is sent as revision-timestamp", async () => {
        await resource.read({revision: new Date("2026-01-09T15:30:00.000Z")});
        expect(server.last.query.get("revision-timestamp")).toBe("2026-01-09T15:30:00.000Z");
    });

    test("a numeric range is sent as start-revision and end-revision", async () => {
        await resource.read({revision: [1, 2]});
        expect(server.last.query.get("start-revision")).toBe("1");
        expect(server.last.query.get("end-revision")).toBe("2");
    });

    test("a date range is sent as the timestamp pair", async () => {
        await resource.read({
            revision: [new Date("2026-01-01T00:00:00.000Z"), new Date("2026-02-01T00:00:00.000Z")]
        });
        expect(server.last.query.get("start-revision-timestamp")).toBe("2026-01-01T00:00:00.000Z");
        expect(server.last.query.get("end-revision-timestamp")).toBe("2026-02-01T00:00:00.000Z");
    });

    test("a mixed range is refused rather than sent as a conflicting selection", async () => {
        await expect(resource.read({revision: [1, new Date()] as never}))
            .rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });
});

describe("diff (TSC-104)", () => {
    test("sends integer revisions", async () => {
        await resource.diff(1, 2);
        expect(server.last.path).toBe("/testing/test/diff");
        expect(server.last.query.get("first-revision")).toBe("1");
        expect(server.last.query.get("second-revision")).toBe("2");
    });

    test("never sends an ISO timestamp, which the server answers with 400", async () => {
        await resource.diff(new Date("2026-01-01T12:00:00Z"), new Date("2026-01-03T00:00:00Z"));
        const diff = server.byMethod("GET").find(r => r.path.endsWith("/diff"))!;
        expect(diff.query.get("first-revision")).toBe("1");
        expect(diff.query.get("second-revision")).toBe("2");
        expect(diff.url).not.toContain("T12%3A00");
    });

    test("resolves dates through history, newest revision at or before each date", async () => {
        await resource.diff(new Date("2026-01-01T12:00:00Z"), new Date("2026-01-03T00:00:00Z"));
        expect(server.byMethod("GET").map(r => r.path))
            .toEqual(["/testing/test/history", "/testing/test/diff"]);
    });

    test("rejects a date no revision precedes, instead of letting the server 400", async () => {
        await expect(resource.diff(new Date("2020-01-01T00:00:00Z"), 2))
            .rejects.toThrow(/at or before 2020-01-01/);
        expect(server.byMethod("GET").some(r => r.path.endsWith("/diff"))).toBe(false);
    });

    test("rejects first >= second before issuing a request", async () => {
        await expect(resource.diff(2, 2)).rejects.toBeInstanceOf(SirixClientError);
        await expect(resource.diff(3, 2)).rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });

    test("rejects a revision below 1, which the schema forbids", async () => {
        await expect(resource.diff(0, 2)).rejects.toThrow(/at least 1/);
        expect(server.requests).toHaveLength(0);
    });

    test("maps nodeId to startNodeKey and maxLevel to maxDepth", async () => {
        await resource.diff(1, 2, {nodeId: 3, maxLevel: 4, includeData: true});
        expect(server.last.query.get("startNodeKey")).toBe("3");
        expect(server.last.query.get("maxDepth")).toBe("4");
        expect(server.last.query.get("include-data")).toBe("true");
    });

    test("sends include-data=false when the caller asks for it", async () => {
        await resource.diff(1, 2, {includeData: false});
        expect(server.last.query.get("include-data")).toBe("false");
    });
});

describe("conditional-write token (TSC-105)", () => {
    test("getEtag returns undefined for a resource that stores no hashes", async () => {
        await expect(resource.getEtag(2)).resolves.toBeUndefined();
    });

    test("getEtag returns the token of a hashed resource verbatim", async () => {
        await expect(db.resource("hashed").getEtag(2)).resolves.toBe(rollingEtag);
    });

    test("getEtag always sends Accept, because the server 500s without it", async () => {
        await resource.getEtag(2);
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("getEtag reports whether the resource stores hashes", async () => {
        await expect(resource.getEtag()).resolves.toBeUndefined();
        await expect(db.resource("hashed").getEtag()).resolves.toBe(rollingEtag);
    });

    test("an update on a hashless resource sends no precondition header at all", async () => {
        await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
        const post = server.byMethod("POST")[0];
        expect(post.headers["if-match"]).toBeUndefined();
        expect(post.headers["etag"]).toBeUndefined();
        expect(JSON.stringify(post.headers)).not.toContain("undefined");
    });

    test("an update on a hashed resource sends the token as If-Match", async () => {
        await db.resource("hashed").update({nodeId: 2, data: JSON.stringify({z: 1})});
        const post = server.byMethod("POST")[0];
        expect(post.headers["if-match"]).toBe(rollingEtag);
    });

    test("the hexadecimal metadata.hash is never sent as a precondition", async () => {
        await db.resource("hashed").update({nodeId: 2, data: JSON.stringify({z: 1})});
        const post = server.byMethod("POST")[0];
        expect(post.headers["if-match"]).not.toBe(rollingHashHex);
    });

    test("a stale token surfaces the server's refusal", async () => {
        await expect(
            db.resource("hashed").update({nodeId: 2, data: "{}", etag: "1"})
        ).rejects.toThrow(/changed the resource in the meantime/);
    });

    test("a caller-supplied token is used without a HEAD lookup", async () => {
        await db.resource("hashed").update({nodeId: 2, data: "{}", etag: rollingEtag});
        expect(server.byMethod("HEAD")).toHaveLength(0);
    });
});

describe("updates (TSC-106)", () => {
    test("always sends an insertion mode", async () => {
        await resource.update({nodeId: 2, data: "{}"});
        expect(server.byMethod("POST")[0].query.get("insert")).toBe("asFirstChild");
    });

    test("honours an explicit mode", async () => {
        const {Insert} = await import("../src/constants");
        await resource.update({nodeId: 2, data: "{}", insert: Insert.RIGHT});
        expect(server.byMethod("POST")[0].query.get("insert")).toBe("asRightSibling");
    });

    test("carries commitMessage and commitTimestamp (TSC-203)", async () => {
        await resource.update({
            nodeId: 2, data: "{}",
            commitMessage: "added z", commitTimestamp: "2026-01-09T15:30:00Z"
        });
        const post = server.byMethod("POST")[0];
        expect(post.query.get("commitMessage")).toBe("added z");
        expect(post.query.get("commitTimestamp")).toBe("2026-01-09T15:30:00Z");
    });

    test("an update of node 0 is sent as nodeId=0", async () => {
        await resource.update({nodeId: 0, data: "{}"});
        expect(server.byMethod("POST")[0].query.get("nodeId")).toBe("0");
    });
});

describe("delete (TSC-105)", () => {
    test("a whole-resource delete sends no nodeId and no precondition", async () => {
        await resource.delete();
        const del = server.byMethod("DELETE")[0];
        expect(del.query.has("nodeId")).toBe(false);
        expect(del.headers["if-match"]).toBeUndefined();
    });

    test("a subtree delete reads the token first", async () => {
        await db.resource("hashed").delete(2);
        expect(server.byMethod("HEAD")).toHaveLength(1);
        expect(server.byMethod("DELETE")[0].headers["if-match"]).toBe(rollingEtag);
    });

    test("a subtree delete of a hashless resource sends no header", async () => {
        await resource.delete(2);
        const del = server.byMethod("DELETE")[0];
        expect(del.query.get("nodeId")).toBe("2");
        expect(del.headers["if-match"]).toBeUndefined();
    });

    test("deleting node 0 narrows the delete instead of removing the resource", async () => {
        await resource.delete(0);
        expect(server.byMethod("DELETE")[0].query.get("nodeId")).toBe("0");
    });
});

describe("history (TSC-210)", () => {
    test("returns the entries newest first", async () => {
        const commits = await resource.history();
        expect(commits.map(c => c.revision)).toEqual([2, 1]);
    });

    test("keeps the microsecond timestamp as a string", async () => {
        const commits = await resource.history();
        expect(commits[0].revisionTimestamp).toBe("2026-01-02T00:00:00.000002Z");
    });

    test("sends the revisions limit", async () => {
        await resource.history({revisions: 1});
        expect(server.last.query.get("revisions")).toBe("1");
    });

    test("sends an explicit range", async () => {
        await resource.history({startRevision: 1, endRevision: 2});
        expect(server.last.query.get("startRevision")).toBe("1");
        expect(server.last.query.get("endRevision")).toBe("2");
    });

    test("refuses a half-given range, which the server cannot interpret", async () => {
        await expect(resource.history({startRevision: 1}))
            .rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });
});

describe("revert (TSC-201)", () => {
    test("posts the body and returns the new revision", async () => {
        await expect(resource.revert({targetRevision: 1}))
            .resolves.toEqual({revision: 3, previousHead: 2});
        expect(server.last.path).toBe("/testing/test/revert");
        expect(server.last.method).toBe("POST");
        expect(JSON.parse(server.last.body)).toEqual({targetRevision: 1});
        expect(server.last.search).toBe("");
    });

    test("carries expectedHead and message", async () => {
        await resource.revert({targetRevision: 1, expectedHead: 2, message: "undo"});
        expect(JSON.parse(server.last.body))
            .toEqual({targetRevision: 1, expectedHead: 2, message: "undo"});
    });

    test("a stale expectedHead is reported as a conflict, not a generic failure", async () => {
        const err = await expectServerError(
            resource.revert({targetRevision: 1, expectedHead: 1}));
        expect(err.status).toBe(409);
        expect(err.errorType).toBe(ServerErrorType.Conflict);
    });
});

describe("pathSummary (TSC-202)", () => {
    test("reads the summary", async () => {
        await expect(resource.pathSummary()).resolves.toEqual({
            pathSummary: [{nodeKey: 1, path: "/[]", references: 1, level: 1}]
        });
        expect(server.last.path).toBe("/testing/test/pathSummary");
    });

    test("sends a revision when given", async () => {
        await resource.pathSummary(1);
        expect(server.last.query.get("revision")).toBe("1");
    });
});

describe("resource query (TSC-209)", () => {
    test("sends the query and the result window", async () => {
        await resource.query({query: resourceQuery, startResultSeqIndex: 0, endResultSeqIndex: 9});
        expect(server.last.query.get("query")).toBe(resourceQuery);
        expect(server.last.query.get("startResultSeqIndex")).toBe("0");
        expect(server.last.query.get("endResultSeqIndex")).toBe("9");
    });

    test("an empty result is the rest envelope, not a failure", async () => {
        await expect(resource.query({query: resourceQuery})).resolves.toEqual({rest: []});
    });
});

describe("create (TSC-107, TSC-207)", () => {
    test("sends no hashType unless the caller passes one", async () => {
        await resource.create("[]");
        expect(server.last.search).toBe("");
        expect(server.last.url).not.toContain("hashType");
    });

    test("sends an explicit hashType", async () => {
        await resource.create("[]", {hashType: "ROLLING"});
        expect(server.last.query.get("hashType")).toBe("ROLLING");
    });

    test("never sends the dead hashKind parameter", async () => {
        await resource.create("[]", {hashType: "ROLLING", useDeweyIDs: true});
        expect(server.last.url).not.toContain("hashKind");
    });

    test("createOnly sends If-None-Match: *", async () => {
        await db.resource("fresh").create("[]", {createOnly: true});
        expect(server.last.headers["if-none-match"]).toBe("*");
    });

    test("createOnly on an existing resource is a precondition failure", async () => {
        const err = await expectServerError(resource.create("[]", {createOnly: true}));
        expect(err.status).toBe(412);
        expect(err.errorType).toBe(ServerErrorType.PreconditionFailed);
    });

    test("replaceOnly sends If-Match: *", async () => {
        await resource.create("[]", {replaceOnly: true});
        expect(server.last.headers["if-match"]).toBe("*");
    });

    test("createOnly and replaceOnly together are refused before sending", async () => {
        await expect(resource.create("[]", {createOnly: true, replaceOnly: true}))
            .rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });
});

describe("delete parameter handling (TSC-105)", () => {
    test("an explicit null nodeId removes the whole resource", async () => {
        await resource.delete(null);
        expect(server.last.method).toBe("DELETE");
        expect(server.last.query.has("nodeId")).toBe(false);
        // No token is read, because there is no node to read one for.
        expect(server.byMethod("HEAD")).toHaveLength(0);
    });

    test("the positional node and token delete only node 2", async () => {
        await resource.delete(2, "4242");
        expect(server.byMethod("DELETE")[0].query.get("nodeId")).toBe("2");
        expect(server.byMethod("HEAD")).toHaveLength(0);
        expect(server.last.headers["if-match"]).toBe("4242");
    });

    test("a positional null token reads the node token before deletion", async () => {
        await db.resource("hashed").delete(2, null);
        expect(server.byMethod("HEAD")).toHaveLength(1);
        expect(server.byMethod("DELETE")[0].query.get("nodeId")).toBe("2");
        expect(server.byMethod("DELETE")[0].headers["if-match"]).toBe(rollingEtag);
    });

    test("an update with an explicit etag reads no token first", async () => {
        await resource.update({nodeId: 2, data: "{}", etag: "4242"});
        expect(server.byMethod("HEAD")).toHaveLength(0);
        expect(server.byMethod("POST")[0].headers["if-match"]).toBe("4242");
    });
});

describe("resolving a date to a revision (TSC-104)", () => {
    /** A history whose timestamps are exactly the instants under test. */
    async function withHistory(history: { revision: number, revisionTimestamp: string }[]) {
        await server.stop();
        server = await startContractServer({
            resources: {
                "/testing/test": {
                    nodeKeys: [0, 1, 2, 3],
                    history: history.map(c => ({...c, author: "admin", commitMessage: ""})),
                }
            },
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        resource = sirix.database("testing", DBType.JSON).resource("test");
        server.reset();
    }

    test("a date equal to a commit timestamp selects that revision", async () => {
        await withHistory([
            {revision: 2, revisionTimestamp: "2026-02-01T00:00:00.000000Z"},
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000000Z"},
        ]);
        // At-or-before, so the instant of the commit itself counts.
        await resource.diff(new Date("2026-01-01T00:00:00.000Z"),
            new Date("2026-02-01T00:00:00.000Z"));
        expect(server.last.query.get("first-revision")).toBe("1");
        expect(server.last.query.get("second-revision")).toBe("2");
    });

    test("both diff endpoints exclude commits later within the same millisecond", async () => {
        await withHistory([
            {revision: 4, revisionTimestamp: "2026-01-02T00:00:00.000500Z"},
            {revision: 3, revisionTimestamp: "2026-01-01T23:59:59Z"},
            {revision: 2, revisionTimestamp: "2026-01-01T00:00:00.000500Z"},
            {revision: 1, revisionTimestamp: "2025-12-31T23:59:59Z"},
        ]);
        await resource.diff(new Date("2026-01-01T00:00:00.000Z"), new Date("2026-01-02T00:00:00.000Z"));
        expect(server.last.query.get("first-revision")).toBe("1");
        expect(server.last.query.get("second-revision")).toBe("3");
        await resource.diff(new Date("2026-01-01T00:00:00.001Z"), new Date("2026-01-02T00:00:00.001Z"));
        expect(server.last.query.get("first-revision")).toBe("2");
        expect(server.last.query.get("second-revision")).toBe("4");
    });

    test("a date one millisecond before a commit skips it", async () => {
        await withHistory([
            {revision: 2, revisionTimestamp: "2026-02-01T00:00:00.000000Z"},
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000000Z"},
        ]);
        await resource.diff(new Date("2026-01-01T00:00:00.000Z"),
            new Date("2026-01-31T23:59:59.999Z"))
            .catch(() => undefined);
        // Only revision 1 is at or before the second instant, so the pair
        // would be 1 and 1, which the client refuses.
        await expect(resource.diff(new Date("2026-01-01T00:00:00.000Z"),
            new Date("2026-01-31T23:59:59.999Z")))
            .rejects.toBeInstanceOf(SirixClientError);
    });

    test("the newest revision at or before the date wins", async () => {
        await withHistory([
            {revision: 3, revisionTimestamp: "2026-03-01T00:00:00.000000Z"},
            {revision: 2, revisionTimestamp: "2026-02-01T00:00:00.000000Z"},
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000000Z"},
        ]);
        await resource.diff(new Date("2026-01-15T00:00:00.000Z"),
            new Date("2026-02-15T00:00:00.000Z"));
        expect(server.last.query.get("first-revision")).toBe("1");
        expect(server.last.query.get("second-revision")).toBe("2");
    });

    test("a commit whose timestamp cannot be parsed is skipped, not treated as epoch", async () => {
        await withHistory([
            {revision: 2, revisionTimestamp: "not a timestamp"},
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000000Z"},
        ]);
        // Were the unparseable timestamp treated as a number, revision 2
        // would win and the diff would name it.
        await resource.diff(new Date("2026-01-15T00:00:00.000Z"),
            new Date("2026-02-15T00:00:00.000Z"))
            .catch(() => undefined);
        await expect(resource.diff(new Date("2026-01-15T00:00:00.000Z"),
            new Date("2026-02-15T00:00:00.000Z")))
            .rejects.toBeInstanceOf(SirixClientError);
    });

    test("a history of only unparseable timestamps rejects", async () => {
        await withHistory([{revision: 1, revisionTimestamp: "nonsense"}]);
        await expect(resource.diff(new Date("2026-01-15T00:00:00.000Z"), 2))
            .rejects.toBeInstanceOf(SirixClientError);
    });
});
