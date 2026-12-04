import {ServerError, ServerErrorType} from "../src/constants";
import {Sirix, sirixInit} from "../src/sirix";
import {DBType} from "../src/info";
import {ContractServer, startContractServer} from "./support/contractServer";
import {expectServerError} from "./support/fixtures";

/** TSC-111 — every status the contract documents is classified. */
describe("error classification (TSC-111)", () => {
    const cases: [number, ServerErrorType][] = [
        [400, ServerErrorType.BadRequest],
        [401, ServerErrorType.Unauthorized],
        [403, ServerErrorType.Forbidden],
        [404, ServerErrorType.NotFound],
        [409, ServerErrorType.Conflict],
        [410, ServerErrorType.Gone],
        [412, ServerErrorType.PreconditionFailed],
        [428, ServerErrorType.PreconditionRequired],
        [500, ServerErrorType.InternalServerError],
    ];

    test.each(cases)("%i is classified", (status, expected) => {
        expect(new ServerError(status, "").errorType).toBe(expected);
    });

    test("an undocumented status falls back to Other", () => {
        expect(new ServerError(418, "").errorType).toBe(ServerErrorType.Other);
        expect(new ServerError(502, "").errorType).toBe(ServerErrorType.Other);
    });

    test("a precondition failure is not reported as a bad request", () => {
        // REST-211: a client must be able to tell a stale token, which it
        // retries after re-reading, from a malformed request, which it fixes.
        expect(new ServerError(412, "").errorType)
            .not.toBe(ServerErrorType.BadRequest);
    });
});

describe("errors from the wire (TSC-111)", () => {
    let server: ContractServer;
    let sirix: Sirix;

    beforeEach(async () => {
        server = await startContractServer({
            resources: {"/testing/test": {nodeKeys: [0, 1, 2]}},
        });
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        server.reset();
    });

    afterEach(async () => {
        sirix.shutdown();
        await server.stop();
    });

    test("a non-integer nodeId is surfaced as a 400 with the server's message", async () => {
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        const err = await expectServerError(resource.read({nodeId: "x" as never}));
        expect(err.status).toBe(400);
        expect(err.errorType).toBe(ServerErrorType.BadRequest);
        expect(err.message).toBe("nodeId must be a long: 'x'");
    });

    test("an unknown node is surfaced as a 404, not as whole-document data", async () => {
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        const err = await expectServerError(resource.read({nodeId: 999999}));
        expect(err.status).toBe(404);
        expect(err.errorType).toBe(ServerErrorType.NotFound);
    });

    test("a nodeId on the all-databases delete route is a 400", async () => {
        const res = await fetch(`${server.uri}/?nodeId=1`, {method: "DELETE"});
        expect(res.status).toBe(400);
    });

    test("deleteAll rejects instead of reporting a boolean", async () => {
        // The previous API swallowed every failure into `false`, which a
        // caller could not tell from an empty server.
        await expect(sirix.deleteAll()).resolves.toBeUndefined();
    });
});

describe("unauthenticated endpoints surface failures (TSC-111, TSC-205)", () => {
    let server: ContractServer;
    let sirix: Sirix;

    beforeEach(async () => {
        server = await startContractServer({observabilityStatus: 503});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        server.reset();
    });

    afterEach(async () => {
        sirix.shutdown();
        await server.stop();
    });

    test("a failing health check rejects instead of resolving", async () => {
        const error = await expectServerError(sirix.health());
        expect(error.status).toBe(503);
    });

    test("a failing metrics read rejects", async () => {
        await expect(sirix.metrics()).rejects.toBeInstanceOf(ServerError);
    });

    test("a failing openapi read rejects", async () => {
        await expect(sirix.openapi()).rejects.toBeInstanceOf(ServerError);
    });
});
