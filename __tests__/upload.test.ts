import {Sirix, sirixInit} from "../src/sirix";
import Resource from "../src/resource";
import {DBType} from "../src/info";
import {ServerError, ServerErrorType, SirixClientError} from "../src/constants";
import {nodeXhr} from "./live/support/nodeXhr";
import {ContractServer, startContractServer} from "./support/contractServer";

/**
 * TSC-116 — the browser upload path is a request like any other.
 *
 * It exists only because `fetch` cannot report upload progress. Before this
 * it took three bare callbacks, returned nothing, ignored the creation
 * parameters and could not tell a transport failure from a `412`; a caller
 * had no way to know whether the resource was created. It now resolves with
 * the status and rejects with the same error types as `create()`.
 *
 * The transport is driven through an injected `XMLHttpRequest` double, so the
 * path is covered in CI rather than only in a browser.
 */

/** A minimal `XMLHttpRequest` double that records what the client did. */
class FakeXhr {
    public static last: FakeXhr | undefined;
    public method = "";
    public url = "";
    public async_ = false;
    public readonly headers: Record<string, string> = {};
    public body: string | undefined;
    public status = 0;
    public responseText = "";
    public onload: (() => void) | null = null;
    public onerror: (() => void) | null = null;
    public readonly upload = {
        onprogress: null as ((e: {
            loaded: number, total: number, lengthComputable: boolean
        }) => void) | null,
    };

    /** What the next `send` should do. */
    public static outcome: {
        status?: number, responseText?: string, transportError?: boolean,
        progress?: { loaded: number, total: number, lengthComputable: boolean }[],
    } = {status: 201};

    constructor() {
        FakeXhr.last = this;
    }

    open(method: string, url: string, async_: boolean): void {
        this.method = method;
        this.url = url;
        this.async_ = async_;
    }

    setRequestHeader(key: string, value: string): void {
        const name = key.toLowerCase();
        this.headers[name] = this.headers[name] === undefined ? value : `${this.headers[name]}, ${value}`;
    }

    send(body: string): void {
        this.body = body;
        for (const event of FakeXhr.outcome.progress ?? []) {
            this.upload.onprogress?.(event);
        }
        if (FakeXhr.outcome.transportError === true) {
            this.onerror?.();
            return;
        }
        this.status = FakeXhr.outcome.status ?? 201;
        this.responseText = FakeXhr.outcome.responseText ?? "";
        this.onload?.();
    }
}

const xhr = () => new FakeXhr() as unknown as XMLHttpRequest;

let server: ContractServer;
let sirix: Sirix;
let resource: Resource;

beforeEach(async () => {
    server = await startContractServer({
        resources: {"/testing/test": {nodeKeys: [0, 1, 2, 3], body: []}},
    });
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    resource = sirix.database("testing", DBType.JSON).resource("test");
    FakeXhr.last = undefined;
    FakeXhr.outcome = {status: 201};
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

describe("browser upload (TSC-116)", () => {
    test("resolves with the creation status", async () => {
        await expect(resource.createBrowser("[]", {xhr})).resolves.toBe(201);
    });

    test("resolves with 200 when the server reports a replacement", async () => {
        FakeXhr.outcome = {status: 200};
        await expect(resource.createBrowser("[]", {xhr})).resolves.toBe(200);
    });

    test("PUTs the body to the resource with its content type", async () => {
        await resource.createBrowser('[{"a":1}]', {xhr});
        const sent = FakeXhr.last!;
        expect(sent.method).toBe("PUT");
        expect(new URL(sent.url).pathname).toBe("/testing/test");
        expect(sent.headers["content-type"]).toBe("application/json");
        expect(sent.body).toBe('[{"a":1}]');
        expect(sent.async_).toBe(true);
    });

    test("XML uploads send one XML Content-Type", async () => {
        await sirix.database("xdb", DBType.XML).resource("doc").createBrowser("<a/>", {xhr});
        expect(FakeXhr.last!.headers["content-type"]).toBe("application/xml");
    });

    test.each([
        [DBType.JSON, "application/json", "[]"],
        [DBType.XML, "application/xml", "<a/>"],
    ] as const)("the HTTP XHR adapter preserves the single media type for %s", async (type, mediaType, body) => {
        await sirix.database("testing", type).resource("test").createBrowser(body, {xhr: nodeXhr});
        expect(server.last.headers["content-type"]).toBe(mediaType);
    });

    test("carries the bearer token", async () => {
        await resource.createBrowser("[]", {xhr});
        expect(FakeXhr.last!.headers.authorization).toMatch(/^Bearer /);
    });

    test("carries the creation parameters, as create() does", async () => {
        await resource.createBrowser("[]", {
            xhr, hashType: "ROLLING", useDeweyIDs: true, commitMessage: "seed"
        });
        const url = new URL(FakeXhr.last!.url);
        expect(url.searchParams.get("hashType")).toBe("ROLLING");
        expect(url.searchParams.get("useDeweyIDs")).toBe("true");
        expect(url.searchParams.get("commitMessage")).toBe("seed");
    });

    test("sends no hashType when the caller passes none", async () => {
        await resource.createBrowser("[]", {xhr});
        expect(new URL(FakeXhr.last!.url).searchParams.has("hashType")).toBe(false);
    });

    test("carries the create-only precondition", async () => {
        await resource.createBrowser("[]", {xhr, createOnly: true});
        expect(FakeXhr.last!.headers["if-none-match"]).toBe("*");
    });

    test("carries the replace-only precondition", async () => {
        await resource.createBrowser("[]", {xhr, replaceOnly: true});
        expect(FakeXhr.last!.headers["if-match"]).toBe("*");
    });

    test("refuses the contradictory pair, as create() does", async () => {
        await expect(resource.createBrowser("[]", {
            xhr, createOnly: true, replaceOnly: true
        })).rejects.toBeInstanceOf(SirixClientError);
    });

    test("reports progress, and a total of zero when the length is unknown", async () => {
        FakeXhr.outcome = {
            status: 201,
            progress: [
                {loaded: 5, total: 10, lengthComputable: true},
                {loaded: 10, total: 0, lengthComputable: false},
            ],
        };
        const seen: [number, number][] = [];
        await resource.createBrowser("[]", {
            xhr, onProgress: (uploaded, total) => seen.push([uploaded, total])
        });
        expect(seen).toEqual([[5, 10], [10, 0]]);
    });

    test("a failing status rejects with a ServerError carrying it", async () => {
        FakeXhr.outcome = {
            status: 412,
            responseText: '{"statusCode":412,"message":"resource already exists"}',
        };
        let caught: unknown;
        try {
            await resource.createBrowser("[]", {xhr, createOnly: true});
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ServerError);
        const error = caught as ServerError;
        expect(error.status).toBe(412);
        expect(error.errorType).toBe(ServerErrorType.PreconditionFailed);
        expect(error.message).toBe("resource already exists");
    });

    test("a transport failure rejects with a SirixClientError", async () => {
        FakeXhr.outcome = {transportError: true};
        await expect(resource.createBrowser("[]", {xhr}))
            .rejects.toBeInstanceOf(SirixClientError);
    });

    test("a runtime without XMLHttpRequest rejects with a clear error", async () => {
        // No `xhr` factory, and Node has no global XMLHttpRequest.
        const error: SirixClientError = await resource.createBrowser("[]")
            .then(() => {
                throw new Error("expected a rejection");
            }, e => e);
        expect(error).toBeInstanceOf(SirixClientError);
        expect(error.message).toContain("XMLHttpRequest");
    });

    test("an XML resource uploads as XML", async () => {
        const xml = sirix.database("testing-xml", DBType.XML).resource("test");
        await xml.createBrowser("<a/>", {xhr});
        expect(FakeXhr.last!.headers["content-type"]).toBe("application/xml");
    });
});

describe("browser upload status handling at the boundaries", () => {
    test("299 is a success, 300 is not", async () => {
        FakeXhr.outcome = {status: 299};
        await expect(resource.createBrowser("[]", {xhr})).resolves.toBe(299);

        FakeXhr.outcome = {status: 300, responseText: "moved"};
        const error = await resource.createBrowser("[]", {xhr})
            .then(() => {
                throw new Error("expected a rejection");
            }, (e: ServerError) => e);
        expect(error).toBeInstanceOf(ServerError);
        expect(error.status).toBe(300);
    });

    test("199 is not a success either", async () => {
        FakeXhr.outcome = {status: 199, responseText: "informational"};
        await expect(resource.createBrowser("[]", {xhr}))
            .rejects.toBeInstanceOf(ServerError);
    });

    test("a transport with no upload object still uploads", async () => {
        // Not every `XMLHttpRequest` implementation exposes `upload`; asking
        // for progress from one that does not must not break the upload.
        class NoUpload extends FakeXhr {
            public override readonly upload = undefined as unknown as FakeXhr["upload"];
        }
        FakeXhr.outcome = {status: 201};
        const seen: number[] = [];
        await expect(resource.createBrowser("[]", {
            xhr: () => new NoUpload() as unknown as XMLHttpRequest,
            onProgress: uploaded => seen.push(uploaded),
        })).resolves.toBe(201);
        expect(seen).toEqual([]);
    });
});
