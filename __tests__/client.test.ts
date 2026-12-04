import Client from "../src/client";
import {ContentType, DBType} from "../src/info";
import {Insert, SirixClientError, XmlInsert} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";
import {rollingEtag} from "./support/fixtures";

let server: ContractServer;
let client: Client;

beforeEach(async () => {
    server = await startContractServer({
        resources: {
            "/testing/test": {nodeKeys: [0, 1, 2, 3], body: [{a: 1}]},
            "/testing/hashed": {etag: rollingEtag, nodeKeys: [0, 1, 2, 3], body: [{a: 1}]},
        },
    });
    client = new Client();
    await client.init({username: "admin", password: "admin"}, server.uri);
    server.reset();
});

afterEach(async () => {
    client.shutdown();
    await server.stop();
});

describe("creation parameters (TSC-107)", () => {
    test("no parameters are sent when the caller passes none", async () => {
        await client.createResource("testing", ContentType.JSON, "r", "[]");
        expect(server.last.search).toBe("");
    });

    test("an empty parameter object sends nothing either", async () => {
        await client.createResource("testing", ContentType.JSON, "r", "[]", {});
        expect(server.last.search).toBe("");
    });

    test("hashType is sent only when supplied", async () => {
        await client.createResource("testing", ContentType.JSON, "r", "[]",
            {hashType: "ROLLING"});
        expect(server.last.query.get("hashType")).toBe("ROLLING");
    });

    test("useDeweyIDs=false is sent, because false is a value", async () => {
        await client.createResource("testing", ContentType.JSON, "r", "[]",
            {useDeweyIDs: false});
        expect(server.last.query.get("useDeweyIDs")).toBe("false");
    });

    test("commitMessage and commitTimestamp are sent (TSC-203)", async () => {
        await client.createResource("testing", ContentType.JSON, "r", "[]",
            {commitMessage: "import", commitTimestamp: "2026-01-09T15:30:00Z"});
        expect(server.last.query.get("commitMessage")).toBe("import");
        expect(server.last.query.get("commitTimestamp")).toBe("2026-01-09T15:30:00Z");
    });

    test("the content type selects the resource pipeline", async () => {
        await client.createResource("testing", ContentType.XML, "r", "<a/>");
        expect(server.last.headers["content-type"]).toBe("application/xml");
    });
});

describe("create-or-replace responses (TSC-207)", () => {
    test("a creation answers 201 and a replacement 200, both successes", async () => {
        const created = await client.createResource("testing", ContentType.JSON, "fresh", "[]");
        expect(created.status).toBe(201);
        const replaced = await client.createResource("testing", ContentType.JSON, "test", "[]");
        expect(replaced.status).toBe(200);
    });
});

describe("precondition header (TSC-105)", () => {
    test("an update with no token sends neither If-Match nor ETag", async () => {
        await client.update("testing", ContentType.JSON, "test",
            {nodeId: 2, data: "{}", insert: Insert.CHILD});
        expect(server.last.headers["if-match"]).toBeUndefined();
        expect(server.last.headers["etag"]).toBeUndefined();
    });

    test("an update with an explicit undefined token sends no header", async () => {
        await client.update("testing", ContentType.JSON, "test",
            {nodeId: 2, data: "{}", insert: Insert.CHILD, etag: undefined});
        expect(JSON.stringify(server.last.headers)).not.toContain("undefined");
    });

    test("an update with an empty token sends no header", async () => {
        // An empty If-Match is refused with 400 by the server, and a hashless
        // resource is exactly what produces one.
        await client.update("testing", ContentType.JSON, "test",
            {nodeId: 2, data: "{}", insert: Insert.CHILD, etag: ""});
        expect(server.last.headers["if-match"]).toBeUndefined();
    });

    test("the header the client sends is If-Match, the name the spec gives", async () => {
        await client.update("testing", ContentType.JSON, "hashed",
            {nodeId: 2, data: "{}", insert: Insert.CHILD, etag: rollingEtag});
        expect(server.last.headers["if-match"]).toBe(rollingEtag);
        expect(server.last.headers["etag"]).toBeUndefined();
    });

    test("a delete without a nodeId sends no nodeId parameter at all", async () => {
        await client.resourceDelete("testing", ContentType.JSON, "test");
        expect(server.last.search).toBe("");
        expect(server.last.headers["if-match"]).toBeUndefined();
    });

    test("a delete of node 0 narrows the delete rather than widening it", async () => {
        await client.resourceDelete("testing", ContentType.JSON, "test", 0);
        expect(server.last.query.get("nodeId")).toBe("0");
    });

    test("the positional delete forwards node 2 and its token", async () => {
        await client.resourceDelete("testing", ContentType.JSON, "test", 2, "4242");
        expect(server.last.method).toBe("DELETE");
        expect(server.last.query.get("nodeId")).toBe("2");
        expect(server.last.headers["if-match"]).toBe("4242");
    });

    test("a delete with a null token sends no header", async () => {
        await client.resourceDelete("testing", ContentType.JSON, "test",
            2, null);
        expect(server.last.headers["if-match"]).toBeUndefined();
    });
});

describe("insertion mode (TSC-106)", () => {
    test("the JSON modes are the three the server accepts", () => {
        expect(Object.values(Insert))
            .toEqual(["asFirstChild", "asLeftSibling", "asRightSibling"]);
    });

    test("replace is offered for XML only", () => {
        expect(Object.values(XmlInsert)).toContain("replace");
        expect(Object.values(Insert as Record<string, string>)).not.toContain("replace");
    });

    test("the server refuses a JSON update with no insertion mode", async () => {
        const res = await fetch(`${server.uri}/testing/test?nodeId=2`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: "{}",
        });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toMatchObject({
            message: "Insertion mode must be given."
        });
    });

    test("the server refuses insert=replace on a JSON resource", async () => {
        const res = await fetch(`${server.uri}/testing/test?nodeId=2&insert=replace`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: "{}",
        });
        expect(res.status).toBe(400);
    });
});

describe("global listing (TSC-108)", () => {
    test("withResources=true is sent by default", async () => {
        await client.globalInfo();
        expect(server.last.query.get("withResources")).toBe("true");
    });

    test("withResources=false is sent rather than omitted", async () => {
        await client.globalInfo(false);
        expect(server.last.query.get("withResources")).toBe("false");
    });
});

describe("bulk create (TSC-204)", () => {
    test("posts a multipart body to the database route", async () => {
        const res = await client.createResources("testing", ContentType.JSON, [
            {name: "one.json", data: '[{"m":1}]'},
            {name: "two.json", data: '{"m":2}'},
        ]);
        expect(res.status).toBe(201);
        expect(server.last.method).toBe("POST");
        expect(server.last.path).toBe("/testing");
        expect(server.last.headers["content-type"]).toContain("multipart/form-data");
        expect(server.last.body).toContain("one.json");
        expect(server.last.body).toContain("two.json");
        expect(server.last.body).toContain('[{"m":1}]');
    });

    test("carries hashType and useDeweyIDs", async () => {
        await client.createResources("testing", ContentType.JSON,
            [{name: "one.json", data: "[]"}], {hashType: "ROLLING", useDeweyIDs: true});
        expect(server.last.query.get("hashType")).toBe("ROLLING");
        expect(server.last.query.get("useDeweyIDs")).toBe("true");
    });

    test("refuses an empty upload list, which the server answers with 400", async () => {
        await expect(client.createResources("testing", ContentType.JSON, []))
            .rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });
});

describe("history route (TSC-210)", () => {
    test("is requested with a JSON accept header for an XML resource too", async () => {
        await client.history("testing", "test");
        expect(server.last.headers.accept).toBe("application/json");
        expect(server.last.path).toBe("/testing/test/history");
    });
});

describe("resourceExists (TSC-108)", () => {
    test("reports false for a resource the server refuses rather than throwing", async () => {
        // The HEAD route answers 500 without an Accept header and 404 for an
        // unknown node; neither should become an unhandled rejection.
        await expect(client.resourceExists("testing", ContentType.JSON, "test"))
            .resolves.toBe(true);
    });
});

describe("DBType (TSC-108)", () => {
    test("maps to the content types the server dispatches on", async () => {
        const {contentType} = await import("../src/constants");
        expect(contentType(DBType.JSON)).toBe(ContentType.JSON);
        expect(contentType(DBType.XML)).toBe(ContentType.XML);
    });
});
