import {Insert, SirixClientError} from './constants';

import {
    Commit,
    ContentType,
    CreateResourceParams,
    DBType,
    DeleteParams,
    DiffParams,
    DiffResponse,
    HistoryParams,
    MetaNode,
    MetaType,
    MultiRevisionEnvelope,
    PathSummary,
    QueryParams,
    QueryResult,
    QueryResultWithPlan,
    ReadParams,
    RecordPage,
    RevertParams,
    RevertResult,
    Revision,
    UpdateParams,
    UploadOptions,
} from './info';
import Client from "./client";
import {definedParams} from "./params";

import {DOMParser} from "@xmldom/xmldom";

const domParser = new DOMParser();

/** Options shared by `read` and `readWithMetadata`. */
interface ReadOptions {
    /**
     * Node key of the subtree to serialize. `0` addresses the JSON document
     * itself and is a meaningful value, not an absence.
     */
    nodeId?: number,
    revision?: Revision | [Revision, Revision],
    maxLevel?: number,
    maxChildren?: number,
    numberOfNodes?: number,
    /** Return the next N top-level records of the selected subtree. */
    nextTopLevelNodes?: number,
    /**
     * Pagination cursor: continue after this node key. Omit it for the
     * initial page. This is the only accepted spelling — a request carrying
     * the retired `lastTopLevelNodeKey` is answered 400.
     */
    startNodeKey?: number,
    prettyPrint?: boolean,
}

/**
 * What a read can return.
 *
 * A single-revision read returns the stored value. A **continuation** page —
 * a read carrying `startNodeKey` — is wrapped as `{"value": […]}` while the
 * initial page of the same sequence is not. A read selecting more than one
 * revision is wrapped as `{"sirix": […]}`.
 */
type ReadResult = any | RecordPage | MultiRevisionEnvelope;

export default class Resource {
    constructor(
        public readonly dbName: string,
        public readonly name: string,
        public readonly dbType: DBType,
        private readonly contentType: ContentType,
        private readonly _client: Client
    ) {
    }

    /**
     * `PUT /{database}/{resource}` — create the resource, or replace it.
     *
     * Replacing starts a new revision history. Pass `createOnly` to refuse a
     * replacement (`If-None-Match: *`) or `replaceOnly` to refuse a creation
     * (`If-Match: *`); either refusal is a `ServerError` with
     * `ServerErrorType.PreconditionFailed`.
     *
     * No `hashType` is sent unless `resourceParams.hashType` is given, so the
     * resource is created with the server's default of no node hashes. Pass
     * `{hashType: "ROLLING"}` to opt into the hash-backed `ETag`/`If-Match`
     * mechanism.
     */
    public create(data: string, resourceParams?: CreateResourceParams): Promise<Response> {
        return this._client.createResource(this.dbName,
            this.contentType, this.name, data, resourceParams);
    }


    /**
     * Create or replace this resource through `XMLHttpRequest`, reporting
     * upload progress, and resolve with the status (`201` or `200`).
     *
     * Only for a browser, and only when progress matters: `create()` is the
     * ordinary path. Rejects with a `ServerError` on a failing status and a
     * `SirixClientError` when the runtime has no `XMLHttpRequest`.
     */
    public createBrowser(data: string, options: UploadOptions = {}): Promise<number> {
        return this._client.createResourceBrowser(
            this.dbName, this.contentType, this.name, data, options);
    }

    public exists(): Promise<boolean> {
        return this._client.resourceExists(this.dbName,
            this.contentType, this.name);
    }

    /**
     * `GET /{database}/{resource}` — serialize the resource or a subtree.
     *
     * See {@link ReadResult} for the envelopes a paginated or multi-revision
     * read is wrapped in.
     */
    public async read(inputParams?: ReadOptions): Promise<ReadResult | Document> {
        const params = Resource._readParams(inputParams || {});
        const res = await this._client.readResource(this.dbName, this.contentType,
            this.name, {prettyPrint: false, ...params});
        if (this.dbType === DBType.JSON) {
            return res.json();
        }
        const text = await res.text();
        return domParser.parseFromString(text, "application/xml") as unknown as Document;
    }

    /**
     * `GET /{database}/{resource}` with `withMetaData`.
     *
     * Defaults to full metadata. A fused object member
     * (`OBJECT_NAMED_OBJECT` / `OBJECT_NAMED_ARRAY`) carries its name in
     * `key` and its children directly in `value`.
     */
    public async readWithMetadata(
        inputParams: ReadOptions & { metaType?: MetaType } = {}
    ): Promise<MetaNode> {
        const params = Resource._readParams({
            ...inputParams,
            metaType: inputParams.metaType ? inputParams.metaType : MetaType.ALL
        });
        const res = await this._client.readResource(this.dbName, this.contentType,
            this.name, params);
        return res.json() as Promise<MetaNode>;
    }

    private static _readParams(inputParams: ReadOptions & { metaType?: MetaType }): ReadParams {
        const {
            nodeId,
            revision,
            maxLevel,
            metaType,
            nextTopLevelNodes,
            startNodeKey,
            numberOfNodes,
            maxChildren,
            prettyPrint,
        } = inputParams;
        // Every value the caller supplied is kept, including 0 and false:
        // nodeId=0 addresses the JSON document root and startNodeKey=0 has a
        // meaning of its own, so dropping falsy values would silently change
        // which nodes are read.
        const params: ReadParams = definedParams({
            nodeId,
            maxLevel,
            nextTopLevelNodes,
            startNodeKey,
            numberOfNodes,
            maxChildren,
            prettyPrint,
            withMetaData: metaType,
        }) as ReadParams;
        if (revision !== undefined) {
            Object.assign(params, Resource._revisionParams(revision));
        }
        return params;
    }

    private static _revisionParams(revision: Revision | [Revision, Revision]): ReadParams {
        if (typeof revision === 'number') {
            return {revision};
        }
        if (revision instanceof Date) {
            return {'revision-timestamp': revision.toISOString()};
        }
        const [from, to] = revision;
        if (typeof from === 'number' && typeof to === 'number') {
            return {'start-revision': from, 'end-revision': to};
        }
        if (from instanceof Date && to instanceof Date) {
            return {
                'start-revision-timestamp': from.toISOString(),
                'end-revision-timestamp': to.toISOString()
            };
        }
        throw new SirixClientError(
            "a revision range must be two revision numbers or two dates, not a mixture: " +
            "the server's selection groups are mutually exclusive."
        );
    }

    /**
     * `GET /{database}/{resource}/history` — newest revision first.
     *
     * Pass `revisions` for the most recent N, or `startRevision` **and**
     * `endRevision` for an inclusive range.
     */
    public history(params: HistoryParams = {}): Promise<Commit[]> {
        return this._client.history(this.dbName, this.name, params);
    }

    /** `GET /{database}/{resource}/pathSummary` (EXPERIMENTAL server-side). */
    public pathSummary(revision?: number): Promise<PathSummary> {
        return this._client.pathSummary(this.dbName, this.name, revision);
    }

    /**
     * `POST /{database}/{resource}/revert` — append a revision restoring the
     * whole resource from `targetRevision`.
     *
     * Pass `expectedHead` to make it conditional: a mismatch is answered 409
     * without committing. A pruned target is answered 410. The operation is
     * not idempotent — after an ambiguous network failure, read `history()`
     * before retrying.
     */
    public revert(params: RevertParams): Promise<RevertResult> {
        return this._client.revert(this.dbName, this.name, params);
    }

    /**
     * `GET /{database}/{resource}/diff` between two revisions.
     *
     * The server takes integer revisions only and requires
     * `1 <= first < second`; a timestamp is answered
     * `400 "first-revision must be an integer"`. `Date` arguments are
     * therefore resolved here, through `history()`, to the newest revision at
     * or before each date.
     */
    public async diff(firstRevision: Revision, secondRevision: Revision, inputParams?: {
        nodeId?: number,
        maxLevel?: number,
        includeData?: boolean,
    }): Promise<DiffResponse> {
        const [first, second] = await this._resolveRevisionPair(firstRevision, secondRevision);
        if (first < 1) {
            throw new SirixClientError(
                `diff needs revisions of at least 1, got first-revision=${first}.`
            );
        }
        if (first >= second) {
            throw new SirixClientError(
                `diff needs first-revision < second-revision, got ${first} and ${second}.`
            );
        }
        const params: DiffParams = definedParams({
            "first-revision": first,
            "second-revision": second,
            startNodeKey: inputParams?.nodeId,
            maxDepth: inputParams?.maxLevel,
            "include-data": inputParams?.includeData,
        }) as DiffParams;
        const res = await this._client.diff(this.dbName, this.name, params);
        return res.json() as Promise<DiffResponse>;
    }

    private async _resolveRevisionPair(
        first: Revision, second: Revision
    ): Promise<[number, number]> {
        if (typeof first === "number" && typeof second === "number") {
            return [first, second];
        }
        const commits = await this.history();
        return [
            typeof first === "number" ? first : Resource._revisionAt(commits, first),
            typeof second === "number" ? second : Resource._revisionAt(commits, second),
        ];
    }

    /**
     * The newest revision committed at or before `when`.
     *
     * `revisionTimestamp` keeps microsecond precision, which `Date` truncates
     * to milliseconds; truncation only ever moves a timestamp earlier, so a
     * revision committed inside the same millisecond as `when` still counts
     * as at or before it.
     */
    private static _revisionAt(commits: Commit[], when: Date): number {
        const target = when.getTime();
        let best: Commit | undefined;
        for (const commit of commits) {
            const committed = Date.parse(commit.revisionTimestamp);
            if (Number.isNaN(committed)) {
                continue;
            }
            if (committed <= target && (best === undefined || commit.revision > best.revision)) {
                best = commit;
            }
        }
        if (best === undefined) {
            throw new SirixClientError(
                `no revision of this resource was committed at or before ` +
                `${when.toISOString()}; its history holds ${commits.length} ` +
                `revision(s).`
            );
        }
        return best.revision;
    }

    /**
     * `HEAD /{database}/{resource}` — the conditional-write token of a node.
     *
     * Returns `undefined` when the response carries no `ETag`, which is the
     * normal state of a resource created without `hashType`: the server
     * stores no node hashes, so it issues no token and needs no precondition.
     * That is **not** an error, and the returned value must never be placed
     * in a header as-is — {@link update} and {@link delete} omit the header
     * instead.
     *
     * The token is opaque. Do not parse it: `REST-204` replaces today's
     * decimal node hash with `<incarnation-hex>.<revision>`, and
     * `metadata.hash` is the same number in hexadecimal, which `If-Match`
     * does not accept.
     */
    public getEtag(nodeId?: number): Promise<string | undefined> {
        return this._client.getEtag(this.dbName, this.contentType, this.name,
            definedParams({nodeId}) as ReadParams)
            .then(res => res.headers.get("etag") ?? undefined);
    }

    /**
     * Whether this resource issues conditional-write tokens — that is,
     * whether it was created with a `hashType` other than `NONE`.
     *
     * Optimistic concurrency is unavailable when this is `false`, and writes
     * are last-writer-wins.
     */
    public supportsPreconditions(): Promise<boolean> {
        return this.getEtag().then(etag => etag !== undefined);
    }

    /**
     * `POST /{database}/{resource}` — insert `data` relative to `nodeId`.
     *
     * `insert` defaults to `asFirstChild`; the server requires a mode for
     * every JSON update. When `etag` is not supplied the current token is
     * read first, and when the resource stores no hashes no precondition
     * header is sent at all.
     */
    public async update(updateParams: UpdateParams): Promise<Response> {
        // Both enums spell the default the same way, so there is nothing to
        // branch on; `XmlInsert` exists only to offer `replace` as well.
        const insert = updateParams.insert ?? Insert.CHILD;
        const etag = updateParams.etag === undefined
            ? await this.getEtag(updateParams.nodeId)
            : updateParams.etag;
        return this._client.update(this.dbName, this.contentType,
            this.name, {...updateParams, insert, etag});
    }

    /** `GET /{database}/{resource}?query=…` with the resource as context item. */
    public async query(queryParams: QueryParams): Promise<QueryResult | QueryResultWithPlan> {
        const res = await this._client.readResource(this.dbName, this.contentType, this.name,
            queryParams);
        return res.json() as Promise<QueryResult | QueryResultWithPlan>;
    }

    /**
     * `DELETE /{database}/{resource}` — remove the resource, or one subtree.
     *
     * With no `nodeId` the whole resource and its history are removed. With a
     * `nodeId` the subtree is removed in a new revision, under the same
     * precondition as an update; the token is read first unless `etag` is
     * supplied.
     */
    public async delete(deleteParams: DeleteParams = {}): Promise<Response> {
        const {nodeId} = deleteParams;
        if (nodeId === undefined || nodeId === null) {
            return this._client.resourceDelete(this.dbName, this.contentType, this.name, {});
        }
        const etag = deleteParams.etag === undefined
            ? await this.getEtag(nodeId)
            : deleteParams.etag;
        return this._client.resourceDelete(this.dbName, this.contentType,
            this.name, {nodeId, etag});
    }
}

export {ReadOptions, ReadResult};
