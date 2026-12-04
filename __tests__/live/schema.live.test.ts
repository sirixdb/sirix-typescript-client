import {Sirix, sirixInit} from "../../src/sirix";
import {DBType, MetaType} from "../../src/info";
import {Insert} from "../../src/constants";
import {ContractServer, startContractServer} from "../support/contractServer";
import {OpenApi, operation, parseOpenApi, undeclaredInputs} from "../support/openapi";
import {connect, describeLive} from "./support/liveServer";

describeLive("served schema agrees with what the client emits (TSC-115)", () => {
    let recorder: ContractServer;
    let recorded: Sirix;
    let live: Sirix;
    let schema: OpenApi;

    beforeAll(async () => {
        live = await connect();
        schema = parseOpenApi(await live.openapi());

        recorder = await startContractServer({
            resources: {"/db/res": {nodeKeys: [0, 1, 2, 3], pages: {}}},
        });
        recorded = await sirixInit(recorder.uri, {username: "admin", password: "admin"});
        await exerciseEveryParameter(recorded);
    }, 120000);

    afterAll(async () => {
        recorded?.shutdown();
        live?.shutdown();
        await recorder?.stop();
    });

    /** Drive every call that can put a name on the wire. */
    async function exerciseEveryParameter(sirix: Sirix): Promise<void> {
        const db = sirix.database("db", DBType.JSON);
        const resource = db.resource("res");
        const ignore = () => undefined;

        await sirix.getInfo(true).catch(ignore);
        await db.getInfo().catch(ignore);
        await resource.create("[]", {
            hashType: "ROLLING",
            useDeweyIDs: true,
            commitMessage: "m",
            commitTimestamp: "2026-12-04T00:00:00Z",
        }).catch(ignore);
        await resource.create("[]", {createOnly: true}).catch(ignore);
        await resource.create("[]", {replaceOnly: true}).catch(ignore);
        await db.createResources([{name: "bulk.json", data: "[]"}], {
            hashType: "ROLLING", useDeweyIDs: true,
        }).catch(ignore);
        await resource.revert({targetRevision: 1}).catch(ignore);
        await sirix.health().catch(ignore);
        await sirix.metrics().catch(ignore);
        await sirix.openapi().catch(ignore);
        await resource.read({
            nodeId: 0,
            maxLevel: 2,
            maxChildren: 3,
            numberOfNodes: 4,
            prettyPrint: false,
            nextTopLevelNodes: 2,
            startNodeKey: 4,
            revision: 1,
        }).catch(ignore);
        await resource.read({revision: new Date("2026-01-09T00:00:00Z")}).catch(ignore);
        await resource.read({revision: [1, 2]}).catch(ignore);
        await resource.read({revision: [new Date("2026-01-01T00:00:00Z"), new Date("2026-01-09T00:00:00Z")]}).catch(ignore);
        await resource.readWithMetadata({
            nodeId: 2, metaType: MetaType.ALL, maxLevel: 1
        }).catch(ignore);
        await resource.readWithMetadata({
            nodeId: 2, metaType: MetaType.KEY_AND_CHILD_COUNT
        }).catch(ignore);
        await resource.update({
            nodeId: 2,
            data: "{}",
            insert: Insert.CHILD,
            commitMessage: "m",
            commitTimestamp: "2026-12-04T00:00:00Z",
            etag: "1234567890",
        }).catch(ignore);
        // `deleteResource` declares only `nodeId` and `If-Match`; the commit
        // parameters are not offered there (see TSC-203).
        await resource.delete({nodeId: 2, etag: "1234567890"}).catch(ignore);
        await resource.diff(1, 2, {nodeId: 2, maxLevel: 3, includeData: true}).catch(ignore);
        await resource.history({revisions: 1}).catch(ignore);
        await resource.history({startRevision: 1, endRevision: 2}).catch(ignore);
        await resource.pathSummary(1).catch(ignore);
        await resource.getEtag(2).catch(ignore);
        await resource.query({query: "1 + 1", startResultSeqIndex: 0, endResultSeqIndex: 1}).catch(ignore);
        await sirix.query({
            query: "1 + 1",
            commitMessage: "global query commit",
            commitTimestamp: "2026-12-04T00:00:00Z",
            startResultSeqIndex: 0,
            endResultSeqIndex: 1,
            plan: true,
            planStage: "optimized",
        }).catch(ignore);
    }

    /** Every distinct query-parameter name the client put on the wire. */
    function emittedParameters(): string[] {
        const names = new Set<string>();
        for (const request of recorder.requests) {
            for (const key of request.query.keys()) {
                names.add(key);
            }
        }
        return [...names].sort();
    }

    test("the client emitted a parameter vocabulary worth checking", () => {
        // A guard on the harvest itself: if the exercise above stopped early,
        // the checks below would pass by checking nothing.
        const names = emittedParameters();
        expect(names.length).toBeGreaterThanOrEqual(15);
        expect(names).toContain("startNodeKey");
        expect(names).toContain("nodeId");
        expect(names).toContain("withMetaData");
    });

    test("every parameter the client emits is declared in the served schema", () => {
        for (const request of recorder.requests) {
            expect({method: request.method, path: request.path, undeclared: undeclaredInputs(schema, request)})
                .toEqual({method: request.method, path: request.path, undeclared: []});
        }
    });

    test("the client never emits the retired pagination parameter", () => {
        expect(emittedParameters()).not.toContain("lastTopLevelNodeKey");
    });

    test("the served schema declares the routes the client calls", () => {
        for (const route of [
            "/{database}/{resource}/diff",
            "/{database}/{resource}/history",
            "/{database}/{resource}/revert",
            "/{database}/{resource}/pathSummary",
            "/health",
            "/metrics",
            "/token",
            "/logout",
        ]) {
            expect(operation(schema, route === "/token" || route === "/logout" || route.endsWith("/revert") ? "POST" : "GET", route)).toBeDefined();
        }
    });
});
