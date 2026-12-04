import {Sirix, sirixInit} from "../src/sirix";
import {DBType} from "../src/info";
import {ServerError} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";
import {rollingEtag} from "./support/fixtures";

let server: ContractServer;
let sirix: Sirix;

beforeEach(async () => {
    server = await startContractServer({
        databases: [
            {name: "testing", type: "json", resources: ["test"]},
            {name: "testing-xml", type: "xml", resources: ["test"]},
            {name: "newdb", type: "json", resources: []},
        ],
        resources: {
            "/testing/test": {nodeKeys: [0, 1, 2, 3], body: [{a: 1}]},
            "/testing-xml/test": {nodeKeys: [0, 1, 2, 3]},
            "/testing/hashed": {etag: rollingEtag, nodeKeys: [0, 1, 2, 3], body: [{a: 1}]},
        },
    });
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});


/**
 * Each route must be addressed at its own path and with its own method. A
 * permissive test server answers a neighbouring path the same way, so these
 * assert the exact path and the method together.
 */
describe("routes (TSC-108)", () => {
    test("the global listing is a GET of the root", async () => {
        await sirix.getInfo();
        expect(server.last.method).toBe("GET");
        expect(server.last.path).toBe("/");
    });

    test("deleting everything is a DELETE of the root", async () => {
        await sirix.deleteAll();
        expect(server.last.method).toBe("DELETE");
        expect(server.last.path).toBe("/");
    });

    test("a database is created at its own path", async () => {
        await sirix.database("newdb", DBType.JSON).create();
        expect(server.last.method).toBe("PUT");
        expect(server.last.path).toBe("/newdb");
    });

    test("a database is deleted at its own path, not at the root", async () => {
        await sirix.database("testing", DBType.JSON).delete();
        expect(server.last.method).toBe("DELETE");
        expect(server.last.path).toBe("/testing");
    });

    test("a resource lives under its database", async () => {
        await sirix.database("testing", DBType.JSON).resource("test").read();
        expect(server.last.path).toBe("/testing/test");
    });

    test("the sub-routes are addressed under the resource", async () => {
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.history();
        expect(server.last.path).toBe("/testing/test/history");
        await resource.pathSummary();
        expect(server.last.path).toBe("/testing/test/pathSummary");
        await resource.diff(1, 2);
        expect(server.last.path).toBe("/testing/test/diff");
        await resource.revert({targetRevision: 1});
        expect(server.last.path).toBe("/testing/test/revert");
    });

    test("the observability routes are addressed by name", async () => {
        await sirix.health();
        expect(server.last.path).toBe("/health");
        await sirix.metrics();
        expect(server.last.path).toBe("/metrics");
        await sirix.openapi();
        expect(server.last.path).toBe("/openapi.yaml");
        await sirix.logout();
        expect(server.last.path).toBe("/logout");
        expect(server.last.method).toBe("POST");
    });

    test("an unknown database is a 404, so a wrong path cannot pass unnoticed", async () => {
        await expect(sirix.database("nosuchdb", DBType.JSON).resource("r").read())
            .rejects.toBeInstanceOf(ServerError);
    });
});

/**
 * The `accept` header selects the server's pipeline. For a JSON database the
 * server defaults to JSON when it is absent, so these assert what the client
 * sends rather than relying on a server-side failure — except on `HEAD`,
 * where an absent `accept` matches the XML route and answers `500`.
 */
describe("content negotiation (TSC-108)", () => {
    test("a JSON read asks for JSON", async () => {
        await sirix.database("testing", DBType.JSON).resource("test").read();
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("an XML read asks for XML", async () => {
        await sirix.database("testing-xml", DBType.XML).resource("test").read();
        expect(server.last.headers.accept).toBe("application/xml");
    });

    test("the token request states its content type", async () => {
        // The setup resets the recorder, so log in again to observe one.
        const second = await sirixInit(server.uri, {username: "admin", password: "admin"});
        expect(server.tokenRequests[0].headers["content-type"])
            .toBe("application/json");
        second.shutdown();
    });

    test("a query states both its content type and what it accepts", async () => {
        await sirix.query({query: "1"});
        expect(server.last.headers["content-type"]).toBe("application/json");
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("the sub-routes ask for JSON", async () => {
        const resource = sirix.database("testing", DBType.JSON).resource("test");
        await resource.diff(1, 2);
        expect(server.last.headers.accept).toBe("application/json");
        await resource.pathSummary();
        expect(server.last.headers.accept).toBe("application/json");
        await resource.history();
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("the observability routes ask for what they return", async () => {
        await sirix.health();
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("a bulk upload part carries its own content type", async () => {
        await sirix.database("testing", DBType.JSON)
            .createResources([{name: "a.json", data: "[]"}]);
        expect(server.last.headers["content-type"]).toContain("multipart/form-data");
        expect(server.last.body).toContain("application/json");
    });
});
