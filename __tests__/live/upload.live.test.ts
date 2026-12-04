import {Sirix} from "../../src/sirix";
import Database from "../../src/database";
import {DBType} from "../../src/info";
import {ServerError} from "../../src/constants";
import {connect, describeLive, uniqueDbName} from "./support/liveServer";
import {nodeXhr} from "./support/nodeXhr";

/**
 * TSC-116 against a real server.
 *
 * The contract test drives this path through a double, which proves the client
 * sends what the test expects. These tests prove the server accepts it: the
 * statuses, the preconditions and the creation parameters are the server's
 * answers, not the fixture's.
 */
describeLive("browser upload, live (TSC-116)", () => {
    let sirix: Sirix;
    let db: Database;
    let dbName: string;

    beforeAll(async () => {
        sirix = await connect();
        dbName = uniqueDbName("ts_upload");
        db = sirix.database(dbName, DBType.JSON);
        await db.create();
    });

    afterAll(async () => {
        await db.delete();
        sirix.shutdown();
    });

    test("creating answers 201 and the resource is readable", async () => {
        const resource = db.resource("created");
        await expect(resource.createBrowser('[{"a":1}]', {xhr: nodeXhr}))
            .resolves.toBe(201);
        await expect(resource.read()).resolves.toEqual([{a: 1}]);
    });

    test("replacing an existing resource answers 200", async () => {
        const resource = db.resource("replaced");
        expect(await resource.createBrowser("[]", {xhr: nodeXhr})).toBe(201);
        expect(await resource.createBrowser('[{"b":2}]', {xhr: nodeXhr})).toBe(200);
        await expect(resource.read()).resolves.toEqual([{b: 2}]);
    });

    test("create-only on an existing resource is refused with 412", async () => {
        const resource = db.resource("create_only");
        expect(await resource.createBrowser("[]", {xhr: nodeXhr})).toBe(201);
        let caught: unknown;
        try {
            await resource.createBrowser("[]", {xhr: nodeXhr, createOnly: true});
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ServerError);
        expect((caught as ServerError).status).toBe(412);
    });

    test("replace-only on a missing resource is refused with 412", async () => {
        let caught: unknown;
        try {
            await db.resource("absent_replace").createBrowser("[]", {
                xhr: nodeXhr, replaceOnly: true,
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ServerError);
        expect((caught as ServerError).status).toBe(412);
    });

    test("the commit message reaches the history", async () => {
        const resource = db.resource("with_message");
        await resource.createBrowser("[]", {
            xhr: nodeXhr, commitMessage: "uploaded in a browser",
        });
        const commits = await resource.history();
        expect(commits[0].commitMessage).toBe("uploaded in a browser");
    });

    test("hashType reaches the resource, so preconditions become available",
        async () => {
            const hashed = db.resource("hashed_upload");
            await hashed.createBrowser("[]", {xhr: nodeXhr, hashType: "ROLLING"});
            await expect(hashed.supportsPreconditions()).resolves.toBe(true);

            const plain = db.resource("plain_upload");
            await plain.createBrowser("[]", {xhr: nodeXhr});
            await expect(plain.supportsPreconditions()).resolves.toBe(false);
        });

    test("progress is reported for the body that was sent", async () => {
        const seen: [number, number][] = [];
        const body = JSON.stringify([{padding: "x".repeat(4096)}]);
        await db.resource("progress").createBrowser(body, {
            xhr: nodeXhr,
            onProgress: (uploaded, total) => seen.push([uploaded, total]),
        });
        expect(seen.length).toBeGreaterThan(0);
        const [uploaded, total] = seen[seen.length - 1];
        expect(uploaded).toBe(Buffer.byteLength(body, "utf8"));
        expect(total).toBe(uploaded);
    });

    test("an XML resource uploads as XML and reads back", async () => {
        const xmlDb = sirix.database(`${dbName}_xml`, DBType.XML);
        await xmlDb.create();
        try {
            const resource = xmlDb.resource("doc");
            expect(await resource.createBrowser("<a><b/></a>", {xhr: nodeXhr}))
                .toBe(201);
            const read = await resource.read() as Document;
            // The server wraps an XML serialization in its own envelope and
            // indents it, so the document is addressed by element rather than
            // by first child.
            expect(read.documentElement!.nodeName).toBe("rest:sequence");
            const a = read.getElementsByTagName("a");
            expect(a.length).toBe(1);
            expect(a[0].getElementsByTagName("b").length).toBe(1);
        } finally {
            await xmlDb.delete();
        }
    });
});
