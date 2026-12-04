import {Insert, XmlInsert} from "./constants";

/**
 * The type of a SirixDB database. Fixed at creation by the request
 * `Content-Type` and reported lower case by the server's listing.
 */
enum DBType {
    JSON = "JSON",
    XML = "XML"
}

enum ContentType {
    JSON = "application/json",
    XML = "application/xml"
}

/**
 * One entry of `GET /` (`DatabaseList`).
 *
 * `resources` is present only when the listing was requested with
 * `withResources=true`; `type` is the server's lower-case spelling
 * (`"json"` / `"xml"`).
 */
interface DatabaseInfo {
    name: string
    type: "json" | "xml"
    resources?: string[]
}

/** The body of `GET /{database}` (`ResourceList`). */
interface ResourceList {
    resources: string[]
}

interface LoginInfo {
    username: string
    password: string
}

/**
 * The body of `POST /token`.
 *
 * Only `access_token` and `token_type` are dependable. A server started with
 * `auth.mode=none` returns neither `expires_in` nor `refresh_token`, and the
 * schema declares the Keycloak body as passed through verbatim with
 * `additionalProperties: true` — so every other field is optional here.
 */
interface AuthData {
    access_token: string
    token_type: string
    expires_in?: number
    refresh_expires_in?: number
    refresh_token?: string
    scope?: string
    session_state?: string
    sub?: string
    preferred_username?: string

    [other: string]: unknown
}

/** Query-string values the client is allowed to emit. */
interface Params {
    [key: string]: string | number | boolean | undefined;
}

/** A revision, named either by its 1-based number or by a point in time. */
type Revision = number | Date

/**
 * The `withMetaData` modes of `GET /{database}/{resource}`.
 *
 * `ALL` is the canonical spelling of "full metadata"; the server treats any
 * value other than `nodeKey` and `nodeKeyAndChildCount` the same way.
 */
enum MetaType {
    ALL = "true",
    KEY = "nodeKey",
    KEY_AND_CHILD_COUNT = "nodeKeyAndChildCount"
}

/** Serialization and revision-selection parameters of a resource read. */
interface ReadParams {
    nodeId?: number,
    maxLevel?: number,
    maxChildren?: number,
    numberOfNodes?: number,
    nextTopLevelNodes?: number,
    startNodeKey?: number,
    withMetaData?: MetaType,
    prettyPrint?: boolean,
    revision?: number,
    "revision-timestamp"?: string,
    "start-revision"?: number,
    "end-revision"?: number,
    "start-revision-timestamp"?: string,
    "end-revision-timestamp"?: string,
}

/**
 * `GET /{database}/{resource}/diff` parameters.
 *
 * Both revisions are integers: the handler requires
 * `1 <= first-revision < second-revision` and answers a timestamp with
 * `400 "first-revision must be an integer"`.
 */
interface DiffParams {
    "first-revision"?: number,
    "second-revision"?: number,
    startNodeKey?: number,
    maxDepth?: number,
    "include-data"?: boolean,
}

/**
 * Node-hash kinds accepted by the creation routes.
 *
 * The server's default is `NONE`. `POSTORDER` is still accepted at the 1.0
 * baseline but `REST-216` has decided to retire it; pass `ROLLING` for the
 * hash-backed `ETag` / `If-Match` mechanism.
 */
type HashType = "NONE" | "ROLLING" | "POSTORDER";

/** Parameters of `POST /{database}`. */
interface BulkCreateResourceParams {
    hashType?: HashType,
    useDeweyIDs?: boolean,
}

/** Parameters of `PUT /{database}/{resource}`. */
interface CreateResourceParams extends BulkCreateResourceParams {
    commitMessage?: string,
    commitTimestamp?: string,
    /**
     * Send `If-None-Match: *`, so the request creates and never replaces.
     * A resource that already exists answers 412.
     */
    createOnly?: boolean,
    /**
     * Send `If-Match: *`, so the request replaces and never creates.
     * A resource that does not exist answers 412.
     */
    replaceOnly?: boolean,
}

/** Parameters of a resource update (`POST /{database}/{resource}`). */
interface UpdateParams {
    nodeId: number,
    data: any,
    /**
     * Insertion mode. Required by the server for JSON updates — omitting it
     * is answered `400 "Insertion mode must be given."` — so the client
     * always sends one.
     */
    insert?: Insert | XmlInsert,
    /**
     * The conditional-write token from a previous `ETag`, sent as `If-Match`.
     * Opaque: never parse or compare it. Leave it unset to have the client
     * read the current token itself; when the resource stores no hashes there
     * is no token and no header is sent.
     */
    etag?: string,
    commitMessage?: string,
    commitTimestamp?: string,
}

/** Parameters of a delete (`DELETE /{database}/{resource}`). */
interface DeleteParams {
    nodeId?: number | null,
    etag?: string | null,
}

/** Body and query parameters of a query request. */
interface QueryParams {
    query: string,
    startResultSeqIndex?: number,
    endResultSeqIndex?: number,
    commitMessage?: string,
    commitTimestamp?: string,
    /** EXPERIMENTAL: include the compiled plan (JSON output only). */
    plan?: boolean,
    /** EXPERIMENTAL: which plan stage(s) to include. */
    planStage?: PlanStage,
}

type PlanStage = "parsed" | "optimized" | "both" | "candidates";

/** Selectors of `GET /{database}/{resource}/history`. */
interface HistoryParams {
    /** Return only the most recent N revisions. */
    revisions?: number,
    /** First revision of an explicit range; requires `endRevision`. */
    startRevision?: number,
    /** Last revision of an explicit range; requires `startRevision`. */
    endRevision?: number,
}

/**
 * One entry of `GET /{database}/{resource}/history`, newest first.
 *
 * `revisionTimestamp` keeps microsecond precision
 * (`"2026-12-04T06:43:08.521555Z"`), which `Date` cannot represent, so it
 * stays a string.
 */
interface Commit {
    revision: number,
    revisionTimestamp: string,
    author: string,
    commitMessage: string,
}

/** The body of `GET /{database}/{resource}/history`. */
interface History {
    history: Commit[]
}

/** The body of `POST /{database}/{resource}/revert`. */
interface RevertParams {
    /** Existing, retained revision to restore; at most the current head. */
    targetRevision: number,
    /**
     * Expected latest committed revision, checked under the writer lock.
     * A mismatch is answered 409 without committing.
     */
    expectedHead?: number,
    message?: string,
}

/** The 201 body of `POST /{database}/{resource}/revert`. */
interface RevertResult {
    revision: number,
    previousHead: number,
}

/** One entry of `GET /{database}/{resource}/pathSummary`. */
interface PathSummaryEntry {
    nodeKey: number,
    path: string,
    references: number,
    level: number,
}

/** The body of `GET /{database}/{resource}/pathSummary`. */
interface PathSummary {
    pathSummary: PathSummaryEntry[]
}

interface DiffResponse {
    database: string,
    resource: string,
    "old-revision": number,
    "new-revision": number,
    diffs: Diff[]
}

type insertPosition = "asFirstChild" | "asLeftSibling" | "asRightSibling" | "replace";
type dataType = "string" | "number" | "boolean" | "null" | "jsonFragment";

interface InsertDiff {
    insert: {
        nodeKey: number,
        insertPositionNodeKey: number,
        insertPosition: insertPosition,
        deweyID?: string,
        depth?: number,
        type: dataType,
        data?: unknown,
        /**
         * The JSON path of the inserted node. Emitted by the 1.0 server but
         * not yet declared in `openapi.yaml`'s `DiffOperation`.
         */
        path?: string
    }
}

interface ReplaceDiff {
    replace: {
        oldNodeKey: number,
        newNodeKey: number,
        deweyID?: string,
        depth?: number,
        type: dataType,
        data?: unknown
    }
}

interface UpdateDiff {
    update: {
        nodeKey: number,
        deweyID?: string,
        depth?: number,
        name?: string,
        type: dataType,
        value?: string | number | boolean
    }
}

interface DeleteDiff {
    delete: {
        nodeKey: number,
        deweyID?: string,
        depth?: number
    }
}

type Diff = InsertDiff | ReplaceDiff | UpdateDiff | DeleteDiff;

/**
 * JSON node kinds reported in `metadata.type`.
 *
 * The `OBJECT_NAMED_*` kinds are **fused** object members: the key and its
 * value are one stored node, so such an entry carries its member name in
 * `key` and its children directly in `value`, with no inner
 * `{metadata, value}` wrapper of their own.
 */
enum NodeType {
    OBJECT = "OBJECT",
    ARRAY = "ARRAY",
    OBJECT_KEY = "OBJECT_KEY",
    STRING_VALUE = "STRING_VALUE",
    NUMBER_VALUE = "NUMBER_VALUE",
    BOOLEAN_VALUE = "BOOLEAN_VALUE",
    NULL_VALUE = "NULL_VALUE",
    OBJECT_STRING_VALUE = "OBJECT_STRING_VALUE",
    OBJECT_NUMBER_VALUE = "OBJECT_NUMBER_VALUE",
    OBJECT_BOOLEAN_VALUE = "OBJECT_BOOLEAN_VALUE",
    OBJECT_NULL_VALUE = "OBJECT_NULL_VALUE",
    OBJECT_NAMED_OBJECT = "OBJECT_NAMED_OBJECT",
    OBJECT_NAMED_ARRAY = "OBJECT_NAMED_ARRAY",
    OBJECT_NAMED_STRING = "OBJECT_NAMED_STRING",
    OBJECT_NAMED_NUMBER = "OBJECT_NAMED_NUMBER",
    OBJECT_NAMED_BOOLEAN = "OBJECT_NAMED_BOOLEAN",
    OBJECT_NAMED_NULL = "OBJECT_NAMED_NULL",
}

/**
 * Per-node metadata (`NodeMetadata`).
 *
 * `hash` is the stable node hash as a **16-digit hexadecimal string** — the
 * schema serializes it as a string because it does not fit in a double. It
 * and `descendantCount` are present only when the resource stores hashes, so
 * both are optional. The hash is **not** interchangeable with the `ETag`
 * header, which carries the same number in decimal; use the `ETag` value, as
 * `Resource.getEtag` returns it, for `If-Match`.
 */
interface Metadata {
    nodeKey: number;
    hash?: string;
    type?: NodeType;
    descendantCount?: number;
    childCount?: number;
}

/**
 * A node serialized with `withMetaData` (`MetadataWrappedNode`).
 *
 * `key` is present for object members. For a fused member
 * (`OBJECT_NAMED_OBJECT` / `OBJECT_NAMED_ARRAY`) `value` is the child array
 * directly.
 */
interface MetaNode {
    metadata: Metadata;
    key?: string;
    value:
        | MetaNode[]
        | {}
        | []
        | string
        | number
        | boolean
        | null;
}

/**
 * Options of a browser upload.
 *
 * The only reason this path exists rather than `create()` is upload progress:
 * `fetch` cannot report it, `XMLHttpRequest` can. Everything else about the
 * call — the creation parameters, the status handling, the error type — is the
 * same as `create()`, so only the progress callback is extra.
 */
interface UploadOptions extends CreateResourceParams {
    /** Called as the body is uploaded; `total` is 0 when the size is unknown. */
    onProgress?: (uploaded: number, total: number) => void;
    /**
     * The `XMLHttpRequest` constructor to use. Defaults to the global one;
     * a test supplies a double, and a non-browser caller gets a clear error
     * instead of a `ReferenceError`.
     */
    xhr?: () => XMLHttpRequest;
}

interface SubtreeRevision {
    revisionTimestamp: string,
    revisionNumber: number,
}

interface RevisionResult {
    revisionTimestamp: string,
    revisionNumber: number,
    revision: any,
}

/**
 * The envelope of a JSON query result (`QueryResult`).
 *
 * An empty result sequence — including an excluded pagination window and an
 * updating query with no result — is `{"rest": []}`, not an empty body.
 */
interface QueryResult {
    rest: any[]
}

/** The `plan=true` wrapper (`QueryResultWithPlan`). */
interface QueryResultWithPlan {
    results: QueryResult,
    plan: unknown
}

/**
 * The wrapper a GET uses when it serializes **more than one** revision.
 * Single-revision reads return their data unwrapped.
 */
interface MultiRevisionEnvelope {
    sirix: {
        revisionNumber: number,
        revisionTimestamp?: string,
        revision: any,
    }[]
}

/**
 * A continuation page of a record-paginated read — a read carrying
 * `startNodeKey`. The initial page of the same sequence is **not** wrapped.
 */
interface RecordPage {
    value: any[]
}

/** One file of a multipart bulk create (`POST /{database}`). */
interface ResourceUpload {
    /** The resource name; becomes the uploaded file's name. */
    name: string,
    /** The document. Exactly one complete document per file. */
    data: string,
}

export {
    DBType,
    ContentType,
    DatabaseInfo,
    ResourceList,
    LoginInfo,
    AuthData,
    Revision,
    Params,
    ReadParams,
    MetaType,
    Metadata,
    DiffParams,
    HashType,
    BulkCreateResourceParams,
    CreateResourceParams,
    UpdateParams,
    DeleteParams,
    QueryParams,
    PlanStage,
    HistoryParams,
    Commit,
    History,
    RevertParams,
    RevertResult,
    PathSummaryEntry,
    PathSummary,
    DiffResponse,
    InsertDiff,
    ReplaceDiff,
    UpdateDiff,
    DeleteDiff,
    Diff,
    MetaNode,
    NodeType,
    UploadOptions,
    SubtreeRevision,
    RevisionResult,
    QueryResult,
    QueryResultWithPlan,
    MultiRevisionEnvelope,
    RecordPage,
    ResourceUpload,
}
