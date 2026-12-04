/**
 * An in-process HTTP server that enforces the SirixDB REST contract.
 *
 * It is derived from `spec/TSC-client.md`'s oracle — `spec/REST-api.md` and
 * `openapi.yaml` in the server repository — and from transcripts captured
 * against `sirixdb/sirix:latest`. It is deliberately strict about the rules
 * the client used to get wrong:
 *
 * - `lastTopLevelNodeKey` is refused with 400, as `REST-213` requires;
 * - `nodeId` must be a decimal 64-bit integer (400) and must exist (404);
 * - a JSON update without `insert` is 400, and `insert=replace` on JSON is 400;
 * - `If-Match` must be the resource's current token; `"undefined"` and `""`
 *   are 400, and a resource with no hashes issues no `ETag` at all;
 * - `first-revision` / `second-revision` must be integers with `1 <= f < s`;
 * - `POST /token` answers the `auth.mode=none` body unless configured otherwise.
 *
 * Every request is recorded, so a test can assert the exact query string and
 * headers the client emitted rather than a value the client chose itself.
 */
import * as http from "node:http";
import {AddressInfo} from "node:net";

export interface RecordedRequest {
    method: string;
    /** Path without the query string. */
    path: string;
    /** The raw query string, without the leading `?`. */
    search: string;
    /** Path plus query string, exactly as it went on the wire. */
    url: string;
    query: URLSearchParams;
    headers: http.IncomingHttpHeaders;
    body: string;
}

export interface StoredResource {
    /** `undefined` models a resource created with the default `hashType=NONE`. */
    etag?: string;
    /** Pages of a record-paginated read, keyed by the cursor that returns them. */
    pages?: Record<string, unknown>;
    /** The body a plain read returns. */
    body?: unknown;
    history?: { revision: number, revisionTimestamp: string, author: string, commitMessage: string }[];
    nodeKeys?: number[];
}

export interface ContractServerOptions {
    /**
     * The `POST /token` body. Defaults to what a server started with
     * `auth.mode=none` returns: no `expires_in`, no `refresh_token`.
     */
    token?: Record<string, unknown> | null;
    /** Status for `POST /token`; 200 by default. */
    tokenStatus?: number;
    /**
     * Bodies and statuses for successive `POST /token` calls, for testing the
     * refresh path. Each entry is used once, in order; once the queue is
     * exhausted `token` / `tokenStatus` apply again.
     */
    tokenSequence?: {
        status?: number,
        body?: Record<string, unknown>,
        /** Close the socket without answering, for the transport-failure path. */
        drop?: boolean,
        /** Hold the answer this long, so a shutdown can land mid-flight. */
        delayMs?: number,
    }[];
    resources?: Record<string, StoredResource>;
    databases?: { name: string, type: "json" | "xml", resources?: string[] }[];
    /**
     * The result sequence a query answers with. Defaults to empty, which is
     * `{"rest":[]}` and a success.
     */
    queryResults?: unknown[];
    /**
     * Status for `/health`, `/metrics` and `/openapi.yaml`; 200 by default.
     * A server that is up but unhealthy answers `503` on `/health`.
     */
    observabilityStatus?: number;
    /** Status for `POST /logout`; 200 by default. */
    logoutStatus?: number;
    /**
     * Replaces the whole query response body, for the case the envelope is not
     * the one the client expects — a `{}` with no `rest` member, say.
     */
    queryEnvelope?: unknown;
}

export const AUTH_MODE_NONE_TOKEN = {
    access_token: "auth-mode-none",
    token_type: "Bearer",
    sub: "00000000-0000-0000-0000-000000000000",
    preferred_username: "admin",
};

export const KEYCLOAK_TOKEN = {
    access_token: "access-1",
    expires_in: 300,
    refresh_expires_in: 1800,
    refresh_token: "refresh-1",
    token_type: "Bearer",
    "not-before-policy": 0,
    session_state: "session-1",
    scope: "profile email",
};

const RETIRED_PAGINATION_PARAM = "lastTopLevelNodeKey";
const JSON_INSERT_MODES = ["asfirstchild", "asleftsibling", "asrightsibling"];

function error(res: http.ServerResponse, status: number, message: string) {
    const body = JSON.stringify({statusCode: status, message});
    res.writeHead(status, {"content-type": "application/json"});
    res.end(body);
}

function ok(res: http.ServerResponse, body: unknown, headers: http.OutgoingHttpHeaders = {}) {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(200, {"content-type": "application/json", ...headers});
    res.end(payload);
}

/** Is `value` a decimal 64-bit integer, as the server's `requireLongParam` is? */
function isDecimalLong(value: string): boolean {
    if (!/^-?\d+$/.test(value)) {
        return false;
    }
    try {
        const n = BigInt(value);
        return n >= -(2n ** 63n) && n < 2n ** 63n;
    } catch {
        return false;
    }
}

export class ContractServer {
    private readonly server: http.Server;
    private readonly options: ContractServerOptions;
    public readonly requests: RecordedRequest[] = [];
    /** Timers for delayed answers, cleared on `stop()`. */
    private readonly pending = new Set<NodeJS.Timeout>();
    /** Requests that reached `POST /token`, for refresh-behaviour tests. */
    public readonly tokenRequests: RecordedRequest[] = [];
    private port = 0;

    constructor(options: ContractServerOptions = {}) {
        this.options = options;
        this.server = http.createServer((req, res) => this.handle(req, res));
    }

    public async start(): Promise<string> {
        await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
        this.port = (this.server.address() as AddressInfo).port;
        return this.uri;
    }

    public get uri(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    public async stop(): Promise<void> {
        for (const timer of this.pending) {
            clearTimeout(timer);
        }
        this.pending.clear();
        this.server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
            this.server.close(err => (err ? reject(err) : resolve())));
    }

    public reset() {
        this.requests.length = 0;
        this.tokenRequests.length = 0;
    }

    /** The last recorded request that is not a token request. */
    public get last(): RecordedRequest {
        const found = this.requests[this.requests.length - 1];
        if (found === undefined) {
            throw new Error("no request was recorded");
        }
        return found;
    }

    /** Recorded requests for one method, oldest first. */
    public byMethod(method: string): RecordedRequest[] {
        return this.requests.filter(r => r.method === method);
    }

    private resource(path: string): StoredResource | undefined {
        return this.options.resources?.[path];
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(chunk as Buffer));
        req.on("end", () => {
            const raw = req.url ?? "/";
            const url = new URL(raw, this.uri);
            const recorded: RecordedRequest = {
                method: req.method ?? "GET",
                path: url.pathname,
                search: url.search.replace(/^\?/, ""),
                url: raw,
                query: url.searchParams,
                headers: req.headers,
                body: Buffer.concat(chunks).toString("utf8"),
            };
            if (url.pathname === "/token") {
                this.tokenRequests.push(recorded);
            } else {
                this.requests.push(recorded);
            }
            try {
                this.route(recorded, res);
            } catch (e) {
                error(res, 500, `contract server failure: ${(e as Error).message}`);
            }
        });
    }

    private route(req: RecordedRequest, res: http.ServerResponse) {
        const segments = req.path.split("/").filter(s => s.length > 0);

        if (req.path === "/token" && req.method === "POST") {
            const queued = this.options.tokenSequence?.shift();
            if (queued !== undefined) {
                const answer = () => {
                    if (queued.drop === true) {
                        res.destroy();
                        return;
                    }
                    if ((queued.status ?? 200) !== 200) {
                        return error(res, queued.status!, "token refused");
                    }
                    return ok(res, queued.body ?? AUTH_MODE_NONE_TOKEN);
                };
                if (queued.delayMs !== undefined && queued.delayMs > 0) {
                    const timer = setTimeout(answer, queued.delayMs);
                    this.pending.add(timer);
                    return;
                }
                return answer();
            }
            const status = this.options.tokenStatus ?? 200;
            if (status !== 200) {
                return error(res, status, "token refused");
            }
            const token = this.options.token === undefined
                ? AUTH_MODE_NONE_TOKEN
                : this.options.token;
            if (token === null) {
                return error(res, 500, "no token configured");
            }
            return ok(res, token);
        }
        if (req.path === "/logout" && req.method === "POST") {
            const status = this.options.logoutStatus ?? 200;
            if (status !== 200) {
                return error(res, status, "the session is already gone");
            }
            res.writeHead(status);
            return res.end();
        }
        const observability = this.options.observabilityStatus ?? 200;
        if (observability !== 200
            && ["/health", "/metrics", "/openapi.yaml"].includes(req.path)) {
            return error(res, observability, "service unavailable");
        }
        if (req.path === "/health") {
            return ok(res, {status: "UP"});
        }
        if (req.path === "/metrics") {
            res.writeHead(200, {"content-type": "text/plain"});
            return res.end("# HELP http_requests_total Total HTTP requests\n");
        }
        if (req.path === "/openapi.yaml") {
            res.writeHead(200, {"content-type": "text/yaml"});
            return res.end("openapi: 3.1.0\n");
        }

        // `/{database}` and below must name a database the server knows, so
        // that a request sent to the wrong path fails instead of being
        // answered by a neighbouring route.
        if (segments.length >= 1 && !this.knows(segments[0]) && req.method !== "PUT") {
            return error(res, 404, `Database ${segments[0]} not found.`);
        }
        if (segments.length >= 2 && req.method !== "PUT"
            && !this.knowsResource(segments[0], segments[1])) {
            return error(res, 404, `Resource ${segments[1]} not found.`);
        }

        // `/`
        if (segments.length === 0) {
            if (req.method === "DELETE") {
                if (req.query.has("nodeId")) {
                    return error(res, 400,
                        "nodeId addresses a node of a resource and requires a resource in the path.");
                }
                res.writeHead(204);
                return res.end();
            }
            if (req.method === "POST" || req.query.has("query")) {
                return this.query(req, res);
            }
            const databases = (this.options.databases ?? [{name: "testing", type: "json", resources: ["test"]}])
                .map(db => req.query.get("withResources") === "true"
                    ? db
                    : {name: db.name, type: db.type});
            return ok(res, {databases});
        }

        // `/{database}`
        if (segments.length === 1) {
            if (req.method === "PUT") {
                res.writeHead(201);
                return res.end();
            }
            if (req.method === "POST") {
                // Multipart bulk create.
                res.writeHead(201);
                return res.end();
            }
            if (req.method === "DELETE") {
                res.writeHead(204);
                return res.end();
            }
            return ok(res, {resources: ["test"]});
        }

        // `/{database}/{resource}[/sub]`
        const sub = segments[2];
        if (sub === "history") {
            return this.history(req, res);
        }
        if (sub === "diff") {
            return this.diff(req, res);
        }
        if (sub === "pathSummary") {
            return ok(res, {
                pathSummary: [{nodeKey: 1, path: "/[]", references: 1, level: 1}]
            });
        }
        if (sub === "revert") {
            return this.revert(req, res);
        }
        if (sub !== undefined) {
            return error(res, 404, `unknown sub-route ${sub}`);
        }

        switch (req.method) {
            case "HEAD":
                return this.head(req, res);
            case "GET":
                return this.get(req, res);
            case "PUT":
                return this.put(req, res);
            case "POST":
                return this.update(req, res);
            case "DELETE":
                return this.remove(req, res);
            default:
                return error(res, 405, "method not allowed");
        }
    }

    /**
     * Validate `nodeId` the way the server does: a non-integer is 400 before
     * any storage access, and a key that is not a node is 404.
     */
    private checkNodeId(req: RecordedRequest, res: http.ServerResponse): boolean {
        const raw = req.query.get("nodeId");
        if (raw === null) {
            return true;
        }
        if (!isDecimalLong(raw)) {
            error(res, 400, `nodeId must be a long: '${raw}'`);
            return false;
        }
        const known = this.resource(req.path)?.nodeKeys;
        if (known !== undefined && !known.includes(Number(raw))) {
            error(res, 404, `Node with ID ${raw} not found.`);
            return false;
        }
        return true;
    }

    private checkPagination(req: RecordedRequest, res: http.ServerResponse): boolean {
        if (req.query.has(RETIRED_PAGINATION_PARAM)) {
            error(res, 400,
                `Query parameter '${RETIRED_PAGINATION_PARAM}' is no longer supported; ` +
                `use 'startNodeKey' instead.`);
            return false;
        }
        return true;
    }

    private etagHeaders(req: RecordedRequest): http.OutgoingHttpHeaders {
        const etag = this.resource(req.path)?.etag;
        return etag === undefined ? {} : {etag};
    }

    private head(req: RecordedRequest, res: http.ServerResponse) {
        if (req.headers.accept === undefined) {
            // Without `Accept` the real server matches the XML route and
            // fails; the client must always send one.
            return error(res, 500, "Internal server error");
        }
        if (!this.checkNodeId(req, res)) {
            return;
        }
        res.writeHead(200, this.etagHeaders(req));
        res.end();
    }

    private get(req: RecordedRequest, res: http.ServerResponse) {
        if (!this.checkPagination(req, res) || !this.checkNodeId(req, res)) {
            return;
        }
        if (req.query.has("query")) {
            return this.query(req, res);
        }
        const stored = this.resource(req.path);
        const cursor = req.query.get("startNodeKey");
        if (cursor !== null && stored?.pages?.[cursor] !== undefined) {
            return ok(res, stored.pages[cursor], this.etagHeaders(req));
        }
        if (req.query.has("nextTopLevelNodes") && stored?.pages?.["initial"] !== undefined) {
            return ok(res, stored.pages["initial"], this.etagHeaders(req));
        }
        if (req.headers.accept === "application/xml") {
            res.writeHead(200, {"content-type": "application/xml", ...this.etagHeaders(req)});
            return res.end(
                '<rest:sequence xmlns:rest="https://sirix.io/rest">' +
                '<rest:item><a rest:id="1">1</a></rest:item></rest:sequence>'
            );
        }
        return ok(res, stored?.body ?? [], this.etagHeaders(req));
    }

    private put(req: RecordedRequest, res: http.ServerResponse) {
        const exists = this.resource(req.path) !== undefined;
        const ifNoneMatch = req.headers["if-none-match"];
        const ifMatch = req.headers["if-match"];
        if (ifNoneMatch !== undefined) {
            if (ifNoneMatch !== "*") {
                return error(res, 400,
                    `If-None-Match on resource creation accepts only '*' (create-only): '${ifNoneMatch}'`);
            }
            if (exists) {
                return error(res, 412, "The resource already exists.");
            }
        }
        if (ifMatch !== undefined) {
            if (ifMatch !== "*") {
                return error(res, 400,
                    "If-Match on resource creation accepts only '*' until conditional-write " +
                    `tokens are issued: '${ifMatch}'`);
            }
            if (!exists) {
                return error(res, 412, "The resource does not exist.");
            }
        }
        res.writeHead(exists ? 200 : 201, {
            "content-type": "application/json", ...this.etagHeaders(req)
        });
        res.end(req.body);
    }

    /**
     * `POST /{database}/{resource}` — a JSON update.
     *
     * Enforces that `insert` is present and a JSON mode, and that `If-Match`
     * matches the stored token when the resource has one.
     */
    private update(req: RecordedRequest, res: http.ServerResponse) {
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.startsWith("application/json") && !contentType.startsWith("application/xml")) {
            return this.query(req, res);
        }
        if (!this.checkNodeId(req, res)) {
            return;
        }
        const insert = req.query.get("insert");
        const isJson = contentType.startsWith("application/json");
        if (insert === null) {
            if (isJson) {
                return error(res, 400, "Insertion mode must be given.");
            }
        } else if (isJson && !JSON_INSERT_MODES.includes(insert.toLowerCase())) {
            return error(res, 400,
                `No enum constant io.sirix.rest.crud.json.JsonInsertionMode.${insert.toUpperCase()}`);
        }
        const precondition = req.headers["if-match"] ?? req.headers["etag"];
        const expected = this.resource(req.path)?.etag;
        if (precondition !== undefined && typeof precondition === "string") {
            if (!/^-?\d+$/.test(precondition)) {
                return error(res, 400,
                    `If-Match/ETag header must be the node hash (a long): '${precondition}'`);
            }
            if (expected !== undefined && precondition !== expected) {
                return error(res, 400, "Someone might have changed the resource in the meantime.");
            }
        } else if (expected !== undefined && req.query.get("nodeId") !== null) {
            // A hashed resource with no precondition: the server's own
            // behaviour here is a 500 (reported upstream), and the client
            // must never produce it.
            return error(res, 500, "Internal server error");
        }
        if (!isJson) {
            res.writeHead(200, {
                "content-type": "application/xml", ...this.etagHeaders(req)
            });
            return res.end(req.body);
        }
        return ok(res, req.body === "" ? [] : JSON.parse(req.body), this.etagHeaders(req));
    }

    private remove(req: RecordedRequest, res: http.ServerResponse) {
        if (!this.checkNodeId(req, res)) {
            return;
        }
        const precondition = req.headers["if-match"] ?? req.headers["etag"];
        if (typeof precondition === "string" && !/^-?\d+$/.test(precondition)) {
            return error(res, 400,
                `If-Match/ETag header must be the node hash (a long): '${precondition}'`);
        }
        res.writeHead(204);
        res.end();
    }

    private history(req: RecordedRequest, res: http.ServerResponse) {
        const hasStart = req.query.has("startRevision");
        const hasEnd = req.query.has("endRevision");
        if (hasStart !== hasEnd) {
            return error(res, 400, "Both startRevision and endRevision must be specified.");
        }
        const history = this.resource(req.path.replace(/\/history$/, ""))?.history ?? [
            {revision: 2, revisionTimestamp: "2026-01-02T00:00:00.000002Z", author: "admin", commitMessage: ""},
            {revision: 1, revisionTimestamp: "2026-01-01T00:00:00.000001Z", author: "admin", commitMessage: ""},
        ];
        const revisions = req.query.get("revisions");
        if (revisions !== null) {
            return ok(res, {history: history.slice(0, Number(revisions))});
        }
        if (hasStart) {
            const from = Number(req.query.get("startRevision"));
            const to = Number(req.query.get("endRevision"));
            return ok(res, {
                history: history.filter(c => c.revision >= from && c.revision <= to)
            });
        }
        return ok(res, {history});
    }

    private diff(req: RecordedRequest, res: http.ServerResponse) {
        for (const name of ["first-revision", "second-revision"]) {
            const raw = req.query.get(name);
            if (raw === null) {
                return error(res, 400, "First and second revision must be specified.");
            }
            if (!/^\d+$/.test(raw)) {
                return error(res, 400, `${name} must be an integer: '${raw}'`);
            }
        }
        const first = Number(req.query.get("first-revision"));
        const second = Number(req.query.get("second-revision"));
        if (first < 1 || first >= second) {
            return error(res, 400, "First revision must be smaller than second revision.");
        }
        return ok(res, {
            database: "testing",
            resource: "test",
            "old-revision": first,
            "new-revision": second,
            diffs: [],
        });
    }

    private revert(req: RecordedRequest, res: http.ServerResponse) {
        if (req.query.toString() !== "") {
            return error(res, 400, "No query parameters are supported.");
        }
        let body: Record<string, unknown>;
        try {
            body = JSON.parse(req.body);
        } catch {
            return error(res, 400, "Supported fields are targetRevision, expectedHead and message");
        }
        const allowed = new Set(["targetRevision", "expectedHead", "message"]);
        for (const key of Object.keys(body)) {
            if (!allowed.has(key)) {
                return error(res, 400,
                    "Supported fields are targetRevision, expectedHead and message");
            }
        }
        if (typeof body.targetRevision !== "number" || body.targetRevision < 1) {
            return error(res, 400, "targetRevision must be a positive integer");
        }
        const head = 2;
        if (body.expectedHead !== undefined && body.expectedHead !== head) {
            return error(res, 409, `Expected head ${body.expectedHead} but current head is ${head}`);
        }
        res.writeHead(201, {"content-type": "application/json"});
        res.end(JSON.stringify({revision: head + 1, previousHead: head}));
    }

    /** The database names this server knows about. */
    private knows(database: string): boolean {
        if (this.options.databases?.some(db => db.name === database)) {
            return true;
        }
        if (this.options.resources !== undefined) {
            return Object.keys(this.options.resources)
                .some(path => path.split("/")[1] === database);
        }
        return database === "testing" || database === "testing-xml";
    }

    /** Whether `resource` exists in `database`. */
    private knowsResource(database: string, resource: string): boolean {
        const declared = this.options.databases
            ?.find(db => db.name === database)?.resources;
        if (declared !== undefined && declared.includes(resource)) {
            return true;
        }
        if (this.options.resources !== undefined
            && `/${database}/${resource}` in this.options.resources) {
            return true;
        }
        // A server with no declared storage accepts any resource name, so that
        // a test about parameters need not declare one.
        return this.options.resources === undefined
            && (declared === undefined || declared.includes(resource));
    }

    private query(req: RecordedRequest, res: http.ServerResponse) {
        const body = req.body === "" ? {} : JSON.parse(req.body);
        const query = body.query ?? req.query.get("query");
        if (query === undefined || query === null || query === "") {
            return ok(res, {databases: []});
        }
        if (this.options.queryEnvelope !== undefined) {
            return ok(res, this.options.queryEnvelope, this.etagHeaders(req));
        }
        const results = {rest: (this.options.queryResults ?? []) as unknown[]};
        if (body.plan === true || req.query.get("plan") === "true") {
            return ok(res, {results, plan: {type: "MainModule"}});
        }
        return ok(res, results, this.etagHeaders(req));
    }
}

/** Start a contract server and return it with its base URI. */
export async function startContractServer(
    options: ContractServerOptions = {}
): Promise<ContractServer> {
    const server = new ContractServer(options);
    await server.start();
    return server;
}
