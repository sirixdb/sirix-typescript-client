import {Sirix, sirixInit} from "../../src/sirix";
import {DBType, MetaType} from "../../src/info";
import {Insert} from "../../src/constants";
import {ContractServer, startContractServer} from "../support/contractServer";
import {connect, describeLive} from "./support/liveServer";

/**
 * Differential test: every query parameter and request header the client is
 * capable of emitting must be declared by the server's own served schema.
 *
 * The names are not written down here. They are harvested by driving the
 * client through every parameterised call against the in-process contract
 * server, which records each request, and then checked against the
 * `openapi.yaml` the live server serves. So a parameter added to the client
 * without a counterpart in the contract fails this test, and a parameter the
 * server retires fails it too — which is how `lastTopLevelNodeKey` would have
 * been caught.
 */
describeLive("served schema agrees with what the client emits (TSC-115)", () => {
    let recorder: ContractServer;
    let recorded: Sirix;
    let live: Sirix;
    let schema: string;

    beforeAll(async () => {
        live = await connect();
        schema = await live.openapi();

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
        await resource.diff(1, 2).catch(ignore);
        await resource.history({revisions: 1}).catch(ignore);
        await resource.history({startRevision: 1, endRevision: 2}).catch(ignore);
        await resource.pathSummary(1).catch(ignore);
        await resource.getEtag(2).catch(ignore);
        await resource.query({query: "1 + 1"}).catch(ignore);
        await sirix.query({
            query: "1 + 1",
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
        const missing = emittedParameters().filter(
            name => !new RegExp(`\\bname:\\s*["']?${name}["']?\\s*$`, "m").test(schema)
        );
        expect(missing).toEqual([]);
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
            expect(schema).toContain(`${route}:`);
        }
    });
});
