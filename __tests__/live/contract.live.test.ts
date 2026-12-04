import {Sirix} from "../../src/sirix";
import Database from "../../src/database";
import Resource from "../../src/resource";
import {DBType, MetaType} from "../../src/info";
import {Insert, ServerError, ServerErrorType, SirixClientError} from "../../src/constants";
import {parameterNames, parseOpenApi} from "../support/openapi";
import {connect, describeLive, raw, uniqueDbName} from "./support/liveServer";

/**
 * The same requirements the contract suite checks, re-checked against a real
 * SirixDB server. The contract server encodes what the oracle says; this
 * suite proves the oracle is still what the server does.
 */
describeLive("live contract (TSC-101 … TSC-210)", () => {
    const dbName = uniqueDbName("tsclive");
    let sirix: Sirix;
    let db: Database;

    beforeAll(async () => {
        sirix = await connect();
        db = sirix.database(dbName, DBType.JSON);
        await db.create();
    }, 60000);

    afterAll(async () => {
        try {
            await db.delete();
        } finally {
            sirix.shutdown();
        }
    }, 60000);

    /** A fresh resource per test, so tests cannot affect each other. */
    async function freshResource(
        name: string, data: string, hashType?: "ROLLING"
    ): Promise<Resource> {
        const resource = db.resource(`${name}_${Math.floor(Math.random() * 1e6)}`);
        await resource.create(data, hashType ? {hashType} : undefined);
        return resource;
    }

    describe("authentication (TSC-110)", () => {
        test("connects against a server with authentication disabled", async () => {
            await expect(sirix.health()).resolves.toEqual({status: "UP"});
        });

        test("the token body really omits expires_in and refresh_token", async () => {
            const res = await raw("/token", {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({
                    username: "admin", password: "admin", grant_type: "password"
                }),
            });
            expect(res.status).toBe(200);
            const token = JSON.parse(res.body);
            expect(token.access_token).toBeDefined();
            expect(token.expires_in).toBeUndefined();
            expect(token.refresh_token).toBeUndefined();
        });
    });

    describe("observability (TSC-205)", () => {
        test("metrics is reachable without a token", async () => {
            await expect(sirix.metrics()).resolves.toContain("# HELP");
        });

        test("openapi.yaml is reachable and is an OpenAPI document", async () => {
            const schema = parseOpenApi(await sirix.openapi());
            expect(schema.openapi).toBe("3.1.0");
            expect(parameterNames(schema, "GET", "/{database}/{resource}")).toContain("startNodeKey");
        });

        test("the served schema no longer documents the retired parameter as usable", async () => {
            const schema = parseOpenApi(await sirix.openapi());
            for (const [path, item] of Object.entries(schema.paths)) {
                for (const method of ["get", "post", "put", "delete", "head"]) {
                    if (item[method] !== undefined) {
                        expect(parameterNames(schema, method, path)).not.toContain("lastTopLevelNodeKey");
                    }
                }
            }
        });
    });

    describe("pagination (TSC-101, TSC-109)", () => {
        test("pages forward with startNodeKey", async () => {
            const resource = await freshResource("pag", '[{"a":1},{"a":2},{"a":3},{"a":4}]');
            const page1 = await resource.read({nextTopLevelNodes: 2});
            expect(page1).toEqual([{a: 1}, {a: 2}]);

            const page2 = await resource.read({nextTopLevelNodes: 2, startNodeKey: 4});
            // A continuation page is wrapped; the initial page is not.
            expect(page2).toEqual({value: [{a: 3}, {a: 4}]});
        });

        test("the server refuses the retired parameter the client never sends", async () => {
            const resource = await freshResource("retired", '[{"a":1},{"a":2}]');
            const res = await raw(
                `/${dbName}/${resource.name}?nextTopLevelNodes=2&lastTopLevelNodeKey=2`,
                {headers: {accept: "application/json"}});
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).message).toContain("startNodeKey");
        });

        test("an unknown parameter is still ignored, so a wrong name is silent", async () => {
            const resource = await freshResource("bogus", '[{"a":1}]');
            const res = await raw(`/${dbName}/${resource.name}?totallyBogusParam=1`,
                {headers: {accept: "application/json"}});
            expect(res.status).toBe(200);
        });

        test("an initial page rooted at a named field keeps the field name", async () => {
            const resource = await freshResource("named", '{"arr":[1,2,3]}');
            await expect(resource.read({nodeId: 2, nextTopLevelNodes: 2}))
                .resolves.toEqual({arr: [1, 2]});
        });
    });

    describe("node selection (TSC-102)", () => {
        test("an unknown nodeId is a 404, not the whole document", async () => {
            const resource = await freshResource("nid", '[{"a":1},{"a":2}]');
            const err: ServerError = await resource.read({nodeId: 999999})
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err).toBeInstanceOf(ServerError);
            expect(err.status).toBe(404);
            expect(err.errorType).toBe(ServerErrorType.NotFound);
        });

        test("a non-numeric nodeId is a 400", async () => {
            const resource = await freshResource("nid2", '[{"a":1}]');
            const res = await raw(`/${dbName}/${resource.name}?nodeId=notanumber`,
                {headers: {accept: "application/json"}});
            expect(res.status).toBe(400);
        });

        test("nodeId=0 addresses the document and is not treated as absent", async () => {
            const resource = await freshResource("nid3", '[{"a":1},{"a":2}]');
            await expect(resource.read({nodeId: 0})).resolves.toEqual([{a: 1}, {a: 2}]);
        });
    });

    describe("metadata (TSC-103, TSC-108)", () => {
        test("full metadata reports a hexadecimal hash string and fused kinds", async () => {
            const resource = await freshResource("meta", '[{"a":1}]', "ROLLING");
            const node = await resource.readWithMetadata({nodeId: 2});
            expect(node.metadata.type).toBe("OBJECT");
            expect(node.metadata.hash).toMatch(/^[0-9a-f]{16}$/);
            const [member] = node.value as { key?: string, metadata: { type?: string } }[];
            expect(member.key).toBe("a");
            expect(member.metadata.type).toBe("OBJECT_NAMED_NUMBER");
        });

        test("a hashless resource reports no hash at all", async () => {
            const resource = await freshResource("meta2", '[{"a":1}]');
            const node = await resource.readWithMetadata({nodeId: 2});
            expect(node.metadata.hash).toBeUndefined();
        });

        test("the nodeKey mode reports only the key", async () => {
            const resource = await freshResource("meta3", '[{"a":1}]');
            const node = await resource.readWithMetadata({
                nodeId: 2, metaType: MetaType.KEY
            });
            expect(Object.keys(node.metadata)).toEqual(["nodeKey"]);
        });
    });

    describe("conditional writes (TSC-105)", () => {
        test("a hashless resource issues no token and accepts an unconditional write", async () => {
            const resource = await freshResource("cw", '[{"a":1}]');
            await expect(resource.getEtag(2)).resolves.toBeUndefined();
            await expect(resource.getEtag()).resolves.toBeUndefined();
            const res = await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            expect(res.ok).toBe(true);
        });

        test("a hashed resource issues a token and the client round-trips it", async () => {
            const resource = await freshResource("cw2", '[{"a":1}]', "ROLLING");
            const etag = await resource.getEtag(2);
            // The token is opaque: it is a decimal integer today and may be
            // negative, and REST-204/205 replace it with
            // `<incarnation-hex>.<revision>`. The client must only carry it
            // back unchanged, so nothing here asserts its shape.
            expect(typeof etag).toBe("string");
            expect(etag).not.toBe("");
            await expect(resource.getEtag()).resolves.toEqual(expect.any(String));
            // Round-trip it explicitly: read the token, then write with it.
            const res = await resource.update({
                nodeId: 2, data: JSON.stringify({z: 1}), etag
            });
            expect(res.ok).toBe(true);
        });

        test("the hexadecimal metadata.hash is refused as a precondition", async () => {
            // Proves why the client must send the ETag value and never
            // metadata.hash: they are the same number in different bases.
            const resource = await freshResource("cw3", '[{"a":1}]', "ROLLING");
            const node = await resource.readWithMetadata({nodeId: 2});
            const res = await raw(
                `/${dbName}/${resource.name}?nodeId=2&insert=asFirstChild`,
                {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "If-Match": node.metadata.hash!,
                    },
                    body: JSON.stringify({z: 1}),
                });
            expect(res.status).toBe(400);
        });

        test("the literal text undefined is refused, which the client cannot send", async () => {
            const resource = await freshResource("cw4", '[{"a":1}]', "ROLLING");
            const res = await raw(
                `/${dbName}/${resource.name}?nodeId=2&insert=asFirstChild`,
                {
                    method: "POST",
                    headers: {"content-type": "application/json", "ETag": "undefined"},
                    body: JSON.stringify({z: 1}),
                });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).message).toContain("undefined");
        });

        test("a stale token is refused", async () => {
            const resource = await freshResource("cw5", '[{"a":1}]', "ROLLING");
            const err: ServerError = await resource
                .update({nodeId: 2, data: JSON.stringify({z: 1}), etag: "1234567890"})
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err.status).toBe(400);
        });
    });

    describe("updates (TSC-106)", () => {
        test("an update needs an insertion mode, and the client always sends one", async () => {
            const resource = await freshResource("upd", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const data = await resource.read() as Record<string, unknown>[];
            expect(data[0]).toMatchObject({z: 1});

            const res = await raw(`/${dbName}/${resource.name}?nodeId=2`, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({y: 1}),
            });
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).message).toContain("Insertion mode");
        });

        test("insert=replace is refused on a JSON resource", async () => {
            const resource = await freshResource("upd2", '[{"a":1}]');
            const res = await raw(`/${dbName}/${resource.name}?nodeId=2&insert=replace`, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({y: 1}),
            });
            expect(res.status).toBe(400);
        });

        test("an explicit sibling mode inserts beside the node", async () => {
            const resource = await freshResource("upd3", '[{"a":1}]');
            await resource.update({
                nodeId: 2, data: JSON.stringify({b: 2}), insert: Insert.RIGHT
            });
            const data = await resource.read() as Record<string, unknown>[];
            expect(data).toHaveLength(2);
        });

        test("commitMessage is recorded in the history (TSC-203)", async () => {
            const resource = await freshResource("upd4", '[{"a":1}]');
            await resource.update({
                nodeId: 2, data: JSON.stringify({z: 1}), commitMessage: "added z"
            });
            const commits = await resource.history();
            expect(commits[0].commitMessage).toBe("added z");
        });
    });

    describe("diff (TSC-104)", () => {
        test("integer revisions diff successfully", async () => {
            const resource = await freshResource("diff", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const diff = await resource.diff(1, 2);
            expect(diff["old-revision"]).toBe(1);
            expect(diff["new-revision"]).toBe(2);
            expect(Array.isArray(diff.diffs)).toBe(true);
        });

        test("a timestamp is refused by the server, so the client resolves dates", async () => {
            const resource = db.resource("diff_dates");
            await resource.create('[{"a":1}]', {commitTimestamp: "2026-01-01T00:00:00.000500Z"});
            await resource.update({
                nodeId: 2, data: JSON.stringify({z: 1}),
                commitTimestamp: "2026-01-02T00:00:00.000500Z",
            });

            const res = await raw(
                `/${dbName}/${resource.name}/diff` +
                `?first-revision=2026-01-01T00:00:00Z&second-revision=2026-01-02T00:00:00Z`,
                {headers: {accept: "application/json"}});
            expect(res.status).toBe(400);
            expect(JSON.parse(res.body).message).toContain("must be an integer");

            const diff = await resource.diff(
                new Date("2026-01-01T00:00:00.001Z"), new Date("2026-01-02T00:00:00.001Z"));
            expect(diff["old-revision"]).toBe(1);
            expect(diff["new-revision"]).toBe(2);
            await expect(resource.diff(new Date("2026-01-01T00:00:00.000Z"), 2))
                .rejects.toBeInstanceOf(SirixClientError);
        });

        test("a date no revision precedes is refused by the client", async () => {
            const resource = await freshResource("diff3", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            await expect(resource.diff(new Date("2000-01-01T00:00:00Z"), 2))
                .rejects.toBeInstanceOf(SirixClientError);
        });

        test("XML resources are refused with 400, not with the literal null", async () => {
            const xdbName = uniqueDbName("tsclivexml");
            const xdb = sirix.database(xdbName, DBType.XML);
            await xdb.create();
            try {
                const resource = xdb.resource("x1");
                await resource.create("<root><a>1</a></root>");
                const res = await raw(
                    `/${xdbName}/x1/diff?first-revision=1&second-revision=2`,
                    {headers: {accept: "application/json"}});
                expect(res.status).toBe(400);
                expect(res.body).not.toBe("null");
            } finally {
                await xdb.delete();
            }
        });
    });

    describe("history (TSC-210)", () => {
        test("is newest first with microsecond timestamps", async () => {
            const resource = await freshResource("hist", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const commits = await resource.history();
            expect(commits.map(c => c.revision)).toEqual([2, 1]);
            expect(commits[0].revisionTimestamp).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
        });

        test("the revisions limit returns the most recent entries", async () => {
            const resource = await freshResource("hist2", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const commits = await resource.history({revisions: 1});
            expect(commits).toHaveLength(1);
            expect(commits[0].revision).toBe(2);
        });

        test("an explicit range returns that range", async () => {
            const resource = await freshResource("hist3", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const commits = await resource.history({startRevision: 1, endRevision: 1});
            expect(commits.map(c => c.revision)).toEqual([1]);
        });
    });

    describe("revert (TSC-201)", () => {
        test("appends a revision restoring the target", async () => {
            const resource = await freshResource("rev", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const result = await resource.revert({targetRevision: 1});
            expect(result.previousHead).toBe(2);
            expect(result.revision).toBe(3);
            await expect(resource.read()).resolves.toEqual([{a: 1}]);
        });

        test("a stale expectedHead is a 409 and commits nothing", async () => {
            const resource = await freshResource("rev2", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const err: ServerError = await resource
                .revert({targetRevision: 1, expectedHead: 1})
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err.status).toBe(409);
            expect(err.errorType).toBe(ServerErrorType.Conflict);
            expect(await resource.history()).toHaveLength(2);
        });

        test("records the message it was given", async () => {
            const resource = await freshResource("rev3", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            await resource.revert({targetRevision: 1, message: "undo"});
            const commits = await resource.history();
            expect(commits[0].commitMessage).toBe("undo");
        });

        test("an unsupported field is refused", async () => {
            const resource = await freshResource("rev4", '[{"a":1}]');
            const res = await raw(`/${dbName}/${resource.name}/revert`, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({nodeId: 1}),
            });
            expect(res.status).toBe(400);
        });
    });

    describe("pathSummary (TSC-202)", () => {
        test("reports the distinct paths of the resource", async () => {
            const resource = await freshResource("ps", '[{"a":1},{"a":2}]');
            const summary = await resource.pathSummary();
            expect(summary.pathSummary.map(e => e.path)).toContain("/[]/a");
        });

        test("accepts a revision", async () => {
            const resource = await freshResource("ps2", '[{"a":1}]');
            const summary = await resource.pathSummary(1);
            expect(Array.isArray(summary.pathSummary)).toBe(true);
        });
    });

    describe("create-or-replace (TSC-107, TSC-207)", () => {
        test("a creation answers 201 and a replacement 200", async () => {
            const resource = db.resource(`cor_${Math.floor(Math.random() * 1e6)}`);
            const created = await resource.create('[{"a":1}]');
            expect(created.status).toBe(201);
            const replaced = await resource.create('[{"a":2}]');
            expect(replaced.status).toBe(200);
        });

        test("createOnly refuses a replacement with 412 and changes nothing", async () => {
            const resource = await freshResource("cor2", '[{"a":1}]');
            const err: ServerError = await resource.create('[{"a":2}]', {createOnly: true})
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err.status).toBe(412);
            expect(err.errorType).toBe(ServerErrorType.PreconditionFailed);
            await expect(resource.read()).resolves.toEqual([{a: 1}]);
        });

        test("replaceOnly refuses a creation with 412", async () => {
            const resource = db.resource(`cor3_${Math.floor(Math.random() * 1e6)}`);
            const err: ServerError = await resource.create("[]", {replaceOnly: true})
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err.status).toBe(412);
        });

        test("no hashType means the server default, which stores no hashes", async () => {
            const resource = await freshResource("ht", '[{"a":1}]');
            await expect(resource.getEtag(2)).resolves.toBeUndefined();
        });

        test("an explicit ROLLING hashType enables tokens", async () => {
            const resource = await freshResource("ht2", '[{"a":1}]', "ROLLING");
            const etag = await resource.getEtag(2);
            expect(typeof etag).toBe("string");
            expect(etag).not.toBe("");
        });

        test("an unsupported hashType is refused", async () => {
            const res = await raw(`/${dbName}/htbad?hashType=BOGUS`, {
                method: "PUT",
                headers: {"content-type": "application/json"},
                body: "[]",
            });
            expect(res.status).toBe(400);
        });
    });

    describe("bulk create (TSC-204)", () => {
        test("creates one resource per uploaded file", async () => {
            const a = `bulk_a_${Math.floor(Math.random() * 1e6)}.json`;
            const b = `bulk_b_${Math.floor(Math.random() * 1e6)}.json`;
            const res = await db.createResources([
                {name: a, data: '[{"m":1}]'},
                {name: b, data: '{"m":2}'},
            ]);
            expect(res.status).toBe(201);
            const info = await db.getInfo();
            expect(info.resources).toContain(a);
            expect(info.resources).toContain(b);
            await expect(db.resource(a).read()).resolves.toEqual([{m: 1}]);
            await expect(db.resource(b).read()).resolves.toEqual({m: 2});
        });
    });

    describe("listings (TSC-108)", () => {
        test("the global listing reports a lower-case type", async () => {
            const databases = await sirix.getInfo();
            const found = databases.find(d => d.name === dbName);
            expect(found?.type).toBe("json");
        });

        test("without withResources the field is absent", async () => {
            const databases = await sirix.getInfo(false);
            const found = databases.find(d => d.name === dbName);
            expect(found?.resources).toBeUndefined();
        });

        test("a single database answers the resources wrapper", async () => {
            const info = await db.getInfo();
            expect(Array.isArray(info.resources)).toBe(true);
        });
    });

    describe("queries (TSC-209)", () => {
        test("an empty result sequence is the rest envelope", async () => {
            const result = await sirix.query({query: "for $i in (1,2) where $i gt 5 return $i"});
            expect(typeof result).toBe("string");
            expect(JSON.parse(result)).toEqual({rest: []});
        });

        test("the result window selects a slice", async () => {
            const result = await sirix.query({
                query: "for $i in (1,2,3,4) return $i",
                startResultSeqIndex: 1,
                endResultSeqIndex: 2,
            });
            expect(JSON.parse(result)).toEqual({rest: [2, 3]});
        });

        test("plan=true returns the results-and-plan wrapper", async () => {
            const resource = await freshResource("plan", '[{"a":1}]');
            const result = JSON.parse(await sirix.query({
                query: `jn:doc('${dbName}','${resource.name}')`,
                plan: true,
                planStage: "optimized",
            })) as { results: unknown, plan: unknown };
            expect(result.results).toBeDefined();
            expect(result.plan).toBeDefined();
        });
    });

    describe("multi-revision and empty documents (TSC-109)", () => {
        test("a revision range is wrapped in the sirix envelope", async () => {
            const resource = await freshResource("multi", '[{"a":1}]');
            await resource.update({nodeId: 2, data: JSON.stringify({z: 1})});
            const result = await resource.read({revision: [1, 2]}) as {
                sirix: { revisionNumber: number }[]
            };
            expect(result.sirix.map(r => r.revisionNumber)).toEqual([1, 2]);
        });

        test("an empty document reads as an empty array, and as null once emptied", async () => {
            const resource = await freshResource("empty", "[]");
            await expect(resource.read()).resolves.toEqual([]);
            await resource.delete(1);
            await expect(resource.read()).resolves.toBeNull();
        });
    });

    describe("deletes (TSC-105)", () => {
        test("a positional subtree delete preserves the resource and its history", async () => {
            const resource = await freshResource("del", '[{"a":1},{"a":2}]', "ROLLING");
            const token = await resource.getEtag(2);
            const res = await resource.delete(2, token);
            expect(res.status).toBe(204);
            await expect(resource.read()).resolves.toEqual([{a: 2}]);
            const history = await resource.history();
            expect(history.map(commit => commit.revision)).toEqual([2, 1]);
        });

        test("an unknown nodeId is a 404 and removes nothing", async () => {
            const resource = await freshResource("del2", '[{"a":1}]');
            const err: ServerError = await resource.delete(999999)
                .then(() => {
                    throw new Error("expected a rejection");
                }, e => e);
            expect(err.status).toBe(404);
            await expect(resource.read()).resolves.toEqual([{a: 1}]);
        });

        test("a whole-resource delete removes it", async () => {
            const resource = await freshResource("del3", '[{"a":1}]');
            expect((await resource.delete()).status).toBe(204);
            await expect(resource.exists()).resolves.toBe(false);
        });
    });
});
