import Client from "./client";
import {
    Commit,
    ContentType,
    CreateResourceParams,
    HistoryParams,
    QueryParams,
    QueryResult,
    ReadParams,
    Revision,
    SubtreeRevision,
} from "./info";
import {definedParams} from "./params";
import {SirixClientError} from "./constants";

const QUERY_FUNCTION =
    `declare function local:q($i, $q) { ` +
    `let $m := for $k in jn:keys($q) ` +
    `return if (not(empty($i.$k))) then deep-equal($i.$k, $q.$k) else false() ` +
    `return empty(index-of($m, false()))};`;

const UPSERT_FUNCTION =
    `declare %updating function local:upsert-fields($r, $u) { ` +
    `for $key in bit:fields($u) ` +
    `return if (empty($r.$key)) then insert json {$key: $u.$key} into $r ` +
    `else replace json value of $r.$key with $u.$key};`;

const UPDATE_FUNCTION =
    `declare %updating function local:update-fields($r, $u) { ` +
    `for $key in bit:fields($u) ` +
    `return replace json value of $r.$key with $u.$key};`;

/**
 * Characters a JSONiq string literal cannot carry faithfully.
 *
 * Measured against a 1.0 server:
 *
 * - A backslash begins an escape the lexer **validates but does not
 *   decode**. `"C:\a"` is refused with
 *   `err:XPST0003: Illegal JSONPredefinedCharRef`, while `"x\t"` is
 *   accepted and stored as a backslash followed by `t` rather than a tab,
 *   and `"C:\\tmp"` stores *two* backslashes. No spelling inside a
 *   literal yields exactly one backslash.
 * - A carriage return is normalised to a line feed along with the rest of
 *   the query text, so `"e\rf"` stores `e` newline `f`.
 *
 * A tab and a line feed do survive as themselves and keep the query
 * readable, so they are not listed here.
 */
const NOT_IN_LITERAL = /[\\\r\u007F]/;

/** One character as `codepoints-to-string(n)`, which the engine decodes. */
function codepoint(ch: string): string {
    return `codepoints-to-string(${ch.codePointAt(0)})`;
}

/** Quote `value` as a JSONiq double-quoted string literal. */
function literal(value: string): string {
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u.test(value)) {
        throw new SirixClientError("JSONiq strings cannot contain XML-invalid Unicode code points.");
    }
    return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Render `value` as a JSONiq expression denoting that exact string.
 *
 * Inside a literal the only escape is **doubling the delimiter**: two
 * quote characters stand for one. Characters a literal cannot carry (see
 * {@link NOT_IN_LITERAL}) are spliced in as `codepoints-to-string(n)` and
 * the pieces joined with `concat`.
 */
export function jsoniqString(value: string): string {
    if (!NOT_IN_LITERAL.test(value)) {
        return literal(value);
    }
    const parts: string[] = [];
    let run = "";
    for (const ch of value) {
        if (NOT_IN_LITERAL.test(ch)) {
            if (run !== "") {
                parts.push(literal(run));
                run = "";
            }
            parts.push(codepoint(ch));
        } else {
            run += ch;
        }
    }
    if (run !== "") {
        parts.push(literal(run));
    }
    // `fn:concat` needs two arguments; a single piece stands on its own.
    return parts.length === 1 ? parts[0] : `concat(${parts.join(", ")})`;
}

/**
 * Quote `value` as a JSONiq string **literal** for a member access path.
 *
 * An access path needs a literal: the server answers `500` for
 * `replace json value of $i.(<expression>)`, so a computed key cannot
 * stand in here. A name no literal can carry is refused rather than sent,
 * which would either corrupt the field or fail with an opaque `500`.
 */
function jsoniqName(value: string): string {
    if (NOT_IN_LITERAL.test(value)) {
        throw new SirixClientError(
            `the field name ${JSON.stringify(value)} contains a ` +
            `character a JSONiq name cannot carry (a backslash or a ` +
            `control character), so it cannot be addressed in a query. ` +
            `Read or replace the whole record instead.`
        );
    }
    return literal(value);
}

type JsonValue = null | boolean | number | string | JsonValue[] | {[key: string]: JsonValue};

function normalize(value: unknown): JsonValue {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
        throw new SirixClientError("The value has no JSON representation.");
    }
    return JSON.parse(serialized) as JsonValue;
}

function stringify(value: unknown): string {
    return render(normalize(value));
}

function render(value: JsonValue): string {
    if (value === null) {
        return "jn:null()";
    }
    if (typeof value === "boolean") {
        return value ? "true()" : "false()";
    }
    if (typeof value === "string") {
        return jsoniqString(value);
    }
    if (typeof value === "number") {
        return `${value}`;
    }
    if (Array.isArray(value)) {
        return `[${value.map(render).join(", ")}]`;
    }
    return `{${Object.entries(value)
        .map(([key, item]) => `${jsoniqString(key)}: ${render(item)}`)
        .join(", ")}}`;
}

/** `$expr."name"`, with the member name escaped. */
function member(expr: string, name: string): string {
    return `${expr}.${jsoniqName(name)}`;
}

/**
 * Combine several updating expressions into one query.
 *
 * XQuery has no statement terminator: several expressions must form a
 * sequence. Joining them with a newline leaves two top-level expressions and
 * the engine answers `400 err:XPST0003: Expected end of query`, so every
 * multi-field update and every multi-document insert used to fail.
 */
function sequence(statements: string[]): string {
    return statements.join(", ");
}

/** The keys a query result carries when it came from a versioned resource. */
const REVISION_ANNOTATION = ["revisionNumber", "revisionTimestamp", "revision"];

/**
 * Strip the revision annotation a query result carries.
 *
 * A document node read out of a versioned resource comes back as
 * `{"revisionNumber": n, "revisionTimestamp": "…", "revision": <document>}`.
 * The store's finders are about documents, so they return the document; the
 * check is on the exact key set, so a stored document that merely happens to
 * have a `revision` field is left alone.
 */
function unwrapRevision(item: unknown): unknown {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return item;
    }
    const keys = Object.keys(item);
    if (keys.length !== REVISION_ANNOTATION.length) {
        return item;
    }
    if (!REVISION_ANNOTATION.every(k => keys.includes(k))) {
        return item;
    }
    return (item as { revision: unknown }).revision;
}

export default class JsonStore {
    private readonly dbName: string;
    private readonly name: string;
    private readonly _client: Client;

    constructor(dbName: string, resourceName: string, client: Client) {
        this.dbName = dbName;
        this.name = resourceName;
        this._client = client;
    }

    /**
     * Create the store resource with initial data (an empty array by
     * default).
     */
    public create(data: string = "[]", resourceParams?: CreateResourceParams): Promise<Response> {
        return this._client.createResource(
            this.dbName, ContentType.JSON, this.name, data, resourceParams
        );
    }

    public exists(): Promise<boolean> {
        return this._client.resourceExists(
            this.dbName, ContentType.JSON, this.name
        );
    }

    /** The commit history of the store resource, newest first. */
    public resourceHistory(params: HistoryParams = {}): Promise<Commit[]> {
        return this._client.history(this.dbName, this.name, params);
    }

    /** Insert one JSON document into the store. */
    public async insertOne(insertDict: Record<string, any>,
                     commit?: { commitMessage?: string, commitTimestamp?: string }): Promise<QueryResult> {
        return this._query(
            `append json ${this._value(insertDict)} into ${this._docRef()}`, commit
        );
    }

    /** Insert several JSON documents into the store. */
    public async insertMany(insertList: Record<string, any>[],
                      commit?: { commitMessage?: string, commitTimestamp?: string }): Promise<QueryResult> {
        const statements = sequence(insertList
            .map(item => `append json ${this._value(item)} into ${this._docRef()}`));
        return this._query(statements, commit);
    }

    /** Every document matching the query criteria. */
    public async findAll(
        queryDict: Record<string, any>,
        projection?: string[],
        revision?: Revision,
        startResultIndex?: number,
        endResultIndex?: number
    ): Promise<any[]> {
        const docRef = this._docRef(revision);

        const returnClause = projection && projection.length > 0
            ? `{${projection.map(f => `${jsoniqString(f)}: ${member("$i", f)}`).join(", ")}}`
            : "$i";

        const criteria = normalize(queryDict);
        const queryStr = Object.keys(criteria as object).length === 0
            ? `for $i in ${docRef} return ${returnClause}`
            : QUERY_FUNCTION +
            `for $i in ${docRef} ` +
            `where local:q($i, ${render(criteria)}) ` +
            `return ${returnClause}`;

        const data = await this._query(queryStr, undefined, {
            startResultSeqIndex: startResultIndex,
            endResultSeqIndex: endResultIndex,
        });
        const results = data.rest ?? [];
        return projection && projection.length > 0 ? results : results.map(unwrapRevision);
    }

    /** The first document matching the query criteria, or `null`. */
    public findOne(
        queryDict: Record<string, any>,
        projection?: string[],
        revision?: Revision,
    ): Promise<any> {
        return this.findAll(queryDict, projection, revision, 0, 0)
            .then(results => results.length > 0 ? results[0] : null);
    }

    /**
     * A document by its node key.
     *
     * Reads the node directly rather than through a query; a key that is not
     * a node of the selected revision is answered 404 and rejects.
     */
    public async findByKey(
        nodeKey: number,
        revision?: Revision
    ): Promise<any> {
        const params: ReadParams = definedParams({
            nodeId: nodeKey,
            revision: typeof revision === "number" ? revision : undefined,
            "revision-timestamp": revision instanceof Date ? revision.toISOString() : undefined,
        }) as ReadParams;
        return this._client.readResource(
            this.dbName, ContentType.JSON, this.name, params
        ).then(res => res.json());
    }

    /** Update the fields of the document at `nodeKey`. */
    public async updateByKey(
        nodeKey: number,
        updateDict: Record<string, any>,
        upsert: boolean = false
    ): Promise<QueryResult> {
        const item = this._selectItem(nodeKey);
        const fields = normalize(updateDict) as {[key: string]: JsonValue};
        const statements = sequence(Object.entries(fields).map(([key, val]) => {
            if (upsert) {
                return `if (empty(${member(item, key)})) ` +
                    `then insert json {${jsoniqString(key)}: ${render(val)}} into ${item} ` +
                    `else replace json value of ${member(item, key)} with ${render(val)}`;
            }
            return `replace json value of ${member(item, key)} with ${render(val)}`;
        }));
        return this._query(statements);
    }

    /** Update the fields of every document matching the query criteria. */
    public async updateMany(
        queryDict: Record<string, any>,
        updateDict: Record<string, any>,
        upsert: boolean = false
    ): Promise<QueryResult> {
        const funcDecl = upsert ? UPSERT_FUNCTION : UPDATE_FUNCTION;
        const funcName = upsert ? "local:upsert-fields" : "local:update-fields";

        return this._query(
            QUERY_FUNCTION +
            funcDecl +
            `for $i in ${this._docRef()} ` +
            `where local:q($i, ${stringify(queryDict)}) ` +
            `return ${funcName}($i, ${stringify(updateDict)})`
        );
    }

    /** Delete named fields from the document at `nodeKey`. */
    public async deleteFieldsByKey(
        nodeKey: number,
        fields: string[]
    ): Promise<QueryResult> {
        const item = this._selectItem(nodeKey);
        return this._query(
            sequence(fields.map(field => `delete json ${member(item, field)}`))
        );
    }

    /** Delete named fields from every document matching the query criteria. */
    public async deleteField(
        queryDict: Record<string, any>,
        fields: string[]
    ): Promise<QueryResult> {
        const deletes = sequence(fields
            .map(field => `delete json ${member("$i", field)}`));
        return this._query(
            QUERY_FUNCTION +
            `for $i in ${this._docRef()} ` +
            `where local:q($i, ${stringify(queryDict)}) ` +
            `return (${deletes})`
        );
    }

    /** Delete every document matching the query criteria. */
    public async deleteRecords(
        queryDict: Record<string, any>
    ): Promise<QueryResult> {
        // Deleting by array position — `delete json $doc[[$pos]]` — is
        // answered with `500 Internal server error`; deleting the item the
        // iteration is already bound to works and needs no ordering.
        return this._query(
            QUERY_FUNCTION +
            `for $i in ${this._docRef()} ` +
            `where local:q($i, ${stringify(queryDict)}) ` +
            `return delete json $i`
        );
    }

    /** The revision history of one node of the resource. */
    public async history(
        nodeKey: number,
        subtree: boolean = true,
        revision?: Revision
    ): Promise<SubtreeRevision[]> {
        const query = subtree
            ? `let $item := ${this._selectItem(nodeKey)} return sdb:item-history($item)`
            : `let $item := ${this._selectItem(nodeKey, revision)} ` +
            `let $h := jn:all-times($item) ` +
            `return for $t at $pos in $h ` +
            `where not(deep-equal($t, $h[$pos - 1])) ` +
            `return {"revisionNumber": sdb:revision($t), "revisionTimestamp": xs:string(sdb:timestamp($t))}`;
        return this._query(query).then(data => data.rest ?? []);
    }

    /** The revision history of one node, with each revision's data embedded. */
    public async historyEmbed(
        nodeKey: number,
        revision?: Revision
    ): Promise<any[]> {
        // The predicate compares with `deep-equal` and not with `sdb:hash`.
        // At the first iteration `$h[$pos - 1]` is `$h[0]`, an empty
        // sequence: `sdb:hash` requires exactly one item and the server
        // answers `400 err:XPTY0004: Invalid empty typed sequence`, so the
        // hash form failed for every resource, hashed or not, while
        // `deep-equal($t, ())` is simply false.
        return this._query(
            `let $item := ${this._selectItem(nodeKey, revision)} ` +
            `let $h := jn:all-times($item) ` +
            `return for $t at $pos in $h ` +
            `where not(deep-equal($t, $h[$pos - 1])) ` +
            `return {"revisionNumber": sdb:revision($t), "revisionTimestamp": xs:string(sdb:timestamp($t)), "revision": $t}`
        ).then(data => data.rest ?? []);
    }

    private _query(
        query: string,
        commit?: { commitMessage?: string, commitTimestamp?: string },
        window?: { startResultSeqIndex?: number, endResultSeqIndex?: number }
    ): Promise<QueryResult> {
        const params: QueryParams = {
            query,
            ...definedParams({
                commitMessage: commit?.commitMessage,
                commitTimestamp: commit?.commitTimestamp,
                startResultSeqIndex: window?.startResultSeqIndex,
                endResultSeqIndex: window?.endResultSeqIndex,
            })
        };
        return this._client.postQuery(params)
            .then(res => res.json() as Promise<QueryResult>);
    }

    /**
     * Render `value` as a JSONiq expression the server will store faithfully.
     *
     * This deliberately does **not** go through `jn:parse`. On a 1.0 server
     * `jn:parse` does not process JSON backslash escapes: the JSON text
     * `{"k": "he said \"hi\""}` is stored as `he said \"hi\"`, and
     * `{"k": "a\nb"}` as the three characters `a`, `\`, `n`, `b` rather than
     * a newline. Every value containing a quote, a backslash or a control
     * character was silently corrupted. A JSONiq object constructor is parsed
     * by the XQuery parser, which handles its own escaping correctly, so the
     * value round-trips. See the server-defect note in `spec/TSC-client.md`.
     */
    private _value(value: unknown): string {
        return stringify(value);
    }

    private _revisionArgument(revision?: Revision): string {
        if (revision === undefined) {
            return "";
        }
        if (typeof revision === "number") {
            return `, ${revision}`;
        }
        return `, xs:dateTime(${jsoniqString(revision.toISOString())})`;
    }

    private _docRef(revision?: Revision): string {
        return `jn:doc(${jsoniqString(this.dbName)}, ${jsoniqString(this.name)}` +
            `${this._revisionArgument(revision)})`;
    }

    private _selectItem(nodeKey: number, revision?: Revision): string {
        return `sdb:select-item(${this._docRef(revision)}, ${nodeKey})`;
    }
}
