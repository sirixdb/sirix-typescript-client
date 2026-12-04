import {Sirix, sirixInit} from "../src/sirix";
import {ContractServer, startContractServer} from "./support/contractServer";
import {postQuery} from "./support/fixtures";

let server: ContractServer;
let sirix: Sirix;

beforeEach(async () => {
    server = await startContractServer();
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

describe("global query (TSC-209)", () => {
    test("posts the query as a JSON body", async () => {
        await sirix.query({query: postQuery});
        expect(server.last.method).toBe("POST");
        expect(server.last.path).toBe("/");
        expect(server.last.headers["content-type"]).toBe("application/json");
        expect(JSON.parse(server.last.body)).toEqual({query: postQuery});
    });

    test("returns the rest envelope as raw text", async () => {
        await expect(sirix.query({query: postQuery})).resolves.toBe('{"rest":[]}');
    });

    test("an empty result sequence is a success, not a failure", async () => {
        const result = await sirix.query({query: "for $i in (1) where $i gt 5 return $i"});
        expect(result).toBe('{"rest":[]}');
    });

    test("carries the result-sequence window", async () => {
        await sirix.query({query: postQuery, startResultSeqIndex: 0, endResultSeqIndex: 9});
        expect(JSON.parse(server.last.body)).toEqual({
            query: postQuery, startResultSeqIndex: 0, endResultSeqIndex: 9
        });
    });

    test("sends index 0 rather than dropping it", async () => {
        await sirix.query({query: postQuery, startResultSeqIndex: 0});
        expect(JSON.parse(server.last.body).startResultSeqIndex).toBe(0);
    });

    test("carries commitMessage for an updating query (TSC-203)", async () => {
        await sirix.query({query: postQuery, commitMessage: "bulk update"});
        expect(JSON.parse(server.last.body).commitMessage).toBe("bulk update");
    });

    test("plan=true returns the results-and-plan wrapper", async () => {
        const result = await sirix.query({query: postQuery, plan: true, planStage: "optimized"});
        expect(typeof result).toBe("string");
        expect(JSON.parse(result)).toEqual({results: {rest: []}, plan: {type: "MainModule"}});
        expect(JSON.parse(server.last.body)).toMatchObject({plan: true, planStage: "optimized"});
    });

    test("plan=false is sent rather than dropped", async () => {
        await sirix.query({query: postQuery, plan: false});
        expect(JSON.parse(server.last.body).plan).toBe(false);
    });

    test("query preserves response-body whitespace", async () => {
        sirix.shutdown();
        await server.stop();
        server = await startContractServer({queryEnvelope: ' { "rest": [1] }\n'});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        await expect(sirix.query({query: "1"})).resolves.toBe(' { "rest": [1] }\n');
    });
});

describe("deleteAll (TSC-111)", () => {
    test("deletes every database and resolves", async () => {
        await expect(sirix.deleteAll()).resolves.toBeUndefined();
        expect(server.last.method).toBe("DELETE");
        expect(server.last.path).toBe("/");
        expect(server.last.search).toBe("");
    });
});
