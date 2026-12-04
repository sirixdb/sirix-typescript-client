import {Sirix} from "../../src/sirix";
import {DBType, ContentType} from "../../src/info";
import {ServerError, XmlInsert} from "../../src/constants";
import {connect, describeLive, raw, uniqueDbName} from "./support/liveServer";
import {nodeXhr} from "./support/nodeXhr";

/**
 * Server follow-up: sirix-rest-sdk-interop-defects.
 * Oracles: the served /logout and XML update contracts, and the Fetch CORS
 * protocol (conditional request headers must be allowed; ETag must be exposed).
 * Exercise the real endpoints, not a server double or SDK source inspection.
 *
 * These are narrow expected-failure signatures, not test.failing: inverting a
 * whole test would also accept unrelated failures. Success or a changed error
 * must fail this suite so the tracked server task and expectations get reviewed.
 */
describeLive("server interoperability (sirix-rest-sdk-interop-defects)", () => {
    let sirix: Sirix;
    const dbName = uniqueDbName("ts_interop");
    const origin = "http://localhost:19445";

    beforeAll(async () => {
        sirix = await connect();
        await sirix.database(dbName, DBType.XML).create();
    }, 60000);

    afterAll(async () => {
        try {
            await sirix.database(dbName, DBType.XML).delete();
        } finally {
            sirix.shutdown();
        }
    }, 60000);

    async function expectedServerFailure(operation: Promise<unknown>, status: number, message: string) {
        const error = await operation.then(() => {
            throw new Error("Unexpected success: review sirix-rest-sdk-interop-defects");
        }, error => error);
        expect(error).toBeInstanceOf(ServerError);
        expect({status: error.status, message: error.message}).toEqual({status, message});
        expect(JSON.parse(error.body)).toEqual({statusCode: status, message});
    }

    test("expected failure: auth-none logout rejects its issued principal", async () => {
        const client = await connect();
        try {
            await expectedServerFailure(client.logout(), 400, "Invalid logout payload.");
            // Direct replay distinguishes a server defect from SDK serialization.
            const token = await raw("/token", {
                method: "POST", headers: {"content-type": ContentType.JSON},
                body: JSON.stringify({username: "admin", password: "admin", grant_type: "password"}),
            });
            expect(token.status).toBe(200);
            const principal = JSON.parse(token.body);
            expect(principal.access_token).toEqual(expect.any(String));
            expect(principal.expires_in).toBeUndefined();
            expect(principal.refresh_token).toBeUndefined();
            const replay = await raw("/logout", {
                method: "POST", headers: {"content-type": ContentType.JSON}, body: token.body,
            });
            expect(replay.status).toBe(400);
            expect(JSON.parse(replay.body)).toEqual({statusCode: 400, message: "Invalid logout payload."});
        } finally {
            client.shutdown();
        }
    });

    test.each([false, true])("expected failure: XML subtree replacement (timestamp=%s)", async timed => {
        const resource = sirix.database(dbName, DBType.XML).resource(timed ? "timed" : "plain");
        await resource.create("<root><a>one &amp; two</a><a>three</a></root>",
            timed ? {commitTimestamp: "2026-01-01T00:00:00Z"} : undefined);
        const before = (await resource.read()).toString();
        const history = await resource.history();
        const selected = await resource.read({nodeId: 4}) as Document;
        expect(selected.getElementsByTagName("a")[0].textContent).toBe("three");
        const historical = await resource.read({revision: 1}) as Document;
        expect(historical.getElementsByTagName("a")[0].textContent).toBe("one & two");
        await expect(resource.read({nodeId: 999999})).rejects.toMatchObject({status: 404});
        const options = {
            nodeId: 2, data: "<b>replacement</b>", insert: XmlInsert.REPLACE,
            ...(timed ? {
                commitMessage: "XML replacement", commitTimestamp: "2026-01-02T00:00:00Z",
            } : {}),
        };
        await expectedServerFailure(resource.update(options), 500, "Internal server error");
        const params = new URLSearchParams({nodeId: "2", insert: "replace"});
        if (timed) {
            params.set("commitMessage", "XML replacement");
            params.set("commitTimestamp", "2026-01-02T00:00:00Z");
        }
        const replay = await raw(`/${dbName}/${resource.name}?${params}`, {
            method: "POST", headers: {"content-type": ContentType.XML}, body: "<b>replacement</b>",
        });
        expect(replay.status).toBe(500);
        expect(JSON.parse(replay.body)).toEqual({statusCode: 500, message: "Internal server error"});
        expect((await resource.read()).toString()).toBe(before);
        await expect(resource.history()).resolves.toEqual(history);
        // Selection and deletion remain required, even while replace is broken.
        expect((await resource.delete(4)).status).toBe(204);
        const afterDelete = await resource.read() as Document;
        expect(afterDelete.getElementsByTagName("a").length).toBe(1);
        expect(afterDelete.getElementsByTagName("a")[0].textContent).toBe("one & two");
        expect((await resource.history()).map(commit => commit.revision)).toEqual([2, 1]);
    });

    function headerList(headers: Headers, name: string): string[] {
        return (headers.get(name) ?? "").toLowerCase().split(",").map(value => value.trim());
    }

    test.each(["if-match", "if-none-match"])("expected failure: CORS omits %s", async header => {
        // The guard itself works without browser CORS enforcement.
        const resource = sirix.database(dbName, DBType.XML).resource(`cors_${header}`);
        const progress: number[] = [];
        expect(await resource.createBrowser("<root/>", {
            xhr: nodeXhr, onProgress: uploaded => progress.push(uploaded),
        })).toBe(201);
        expect(progress).toContain(Buffer.byteLength("<root/>"));
        if (header === "if-none-match") {
            await expect(resource.createBrowser("<changed/>", {xhr: nodeXhr, createOnly: true}))
                .rejects.toMatchObject({status: 412});
            const unchanged = await resource.read() as Document;
            expect(unchanged.getElementsByTagName("root").length).toBe(1);
        } else {
            await expect(sirix.database(dbName, DBType.XML).resource("absent").createBrowser(
                "<root/>", {xhr: nodeXhr, replaceOnly: true}))
                .rejects.toMatchObject({status: 412});
        }
        const response = await raw(`/${dbName}/${resource.name}`, {
            method: "OPTIONS",
            headers: {
                origin,
                "access-control-request-method": "PUT",
                "access-control-request-headers": `authorization,content-type,${header}`,
            },
        });
        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(headerList(response.headers, "access-control-allow-methods")).toContain("put");
        const allowed = headerList(response.headers, "access-control-allow-headers");
        expect(allowed).toEqual(expect.arrayContaining(["authorization", "content-type"]));
        expect(allowed).not.toContain(header);
        expect(allowed).not.toContain("*");
    });

    test("expected failure: CORS hides a stored ETag", async () => {
        const resource = sirix.database(dbName, DBType.XML).resource("cors_etag");
        await resource.create("<root/>", {hashType: "ROLLING"});
        const response = await raw(`/${dbName}/${resource.name}`, {
            method: "HEAD", headers: {origin, accept: ContentType.XML},
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        const token = response.headers.get("etag");
        expect(token).toEqual(expect.any(String));
        expect(token).not.toBe("");
        await expect(resource.getEtag()).resolves.toBe(token);
        const exposed = headerList(response.headers, "access-control-expose-headers");
        expect(exposed).not.toContain("etag");
        expect(exposed).not.toContain("*");
    });
});
