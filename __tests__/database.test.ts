import {Sirix, sirixInit} from "../src/sirix";
import Database from "../src/database";
import {DBType} from "../src/info";
import {ContractServer, startContractServer} from "./support/contractServer";

let server: ContractServer;
let sirix: Sirix;
let db: Database;

beforeEach(async () => {
    server = await startContractServer();
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    db = sirix.database("testing", DBType.JSON);
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

describe("Database (TSC-108, TSC-204)", () => {
    test("create sends the type-selecting content type and answers 201", async () => {
        const res = await db.create();
        expect(res.status).toBe(201);
        expect(server.last.method).toBe("PUT");
        expect(server.last.path).toBe("/testing");
        expect(server.last.headers["content-type"]).toBe("application/json");
    });

    test("an XML database creates with the XML content type", async () => {
        await sirix.database("xdb", DBType.XML).create();
        expect(server.last.headers["content-type"]).toBe("application/xml");
    });

    /**
     * TSC-108 — `GET /{database}` answers `{"resources": […]}`.
     *
     * The previous type claimed the `{name, type, resources}` shape of the
     * global listing, so `getInfo().name` was always `undefined`.
     */
    test("getInfo returns the resource list, not the global listing shape", async () => {
        await expect(db.getInfo()).resolves.toEqual({resources: ["test"]});
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("delete answers 204", async () => {
        const res = await db.delete();
        expect(res.status).toBe(204);
        expect(server.last.method).toBe("DELETE");
    });

    test("resource builds a Resource scoped to this database", () => {
        const resource = db.resource("test");
        expect(resource.dbName).toBe("testing");
        expect(resource.name).toBe("test");
        expect(resource.dbType).toBe(DBType.JSON);
    });

    test("jsonStore is refused for an XML database", () => {
        expect(() => sirix.database("xdb", DBType.XML).jsonStore("s")).toThrow(/only available/);
    });

    test("bulk creation sends only its supported options (TSC-204)", async () => {
        await db.createResources([{name: "one.json", data: "[]"}], {
            hashType: "ROLLING", useDeweyIDs: true,
            ...{createOnly: true, replaceOnly: true, commitMessage: "ignored", commitTimestamp: "2026-01-01T00:00:00Z"},
        });
        expect(Object.fromEntries(server.last.query)).toEqual({hashType: "ROLLING", useDeweyIDs: "true"});
        expect(server.last.headers["if-match"]).toBeUndefined();
        expect(server.last.headers["if-none-match"]).toBeUndefined();
    });

    test("createResources posts a multipart upload (TSC-204)", async () => {
        const res = await db.createResources([{name: "one.json", data: "[]"}]);
        expect(res.status).toBe(201);
        expect(server.last.path).toBe("/testing");
        expect(server.last.headers["content-type"]).toContain("multipart/form-data");
    });
});

describe("Sirix global surface (TSC-108)", () => {
    test("getInfo returns the databases array", async () => {
        await expect(sirix.getInfo()).resolves.toEqual([
            {name: "testing", type: "json", resources: ["test"]}
        ]);
    });

    test("without resources the field is absent rather than empty", async () => {
        await expect(sirix.getInfo(false)).resolves.toEqual([
            {name: "testing", type: "json"}
        ]);
    });

    test("the database type is the server's lower-case spelling", async () => {
        const [info] = await sirix.getInfo();
        expect(info.type).toBe("json");
    });
});
