import {Sirix, sirixInit} from "../src/sirix";
import JsonStore, {jsoniqString} from "../src/jsonStore";
import {DBType} from "../src/info";
import {SirixClientError} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";

let server: ContractServer;
let sirix: Sirix;
let store: JsonStore;

/** The query the store sent, as it went on the wire. */
function sentQuery(): string {
    return JSON.parse(server.last.body).query;
}

beforeEach(async () => {
    server = await startContractServer({
        resources: {"/testing/store": {nodeKeys: [0, 1, 2, 3], body: []}},
    });
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    store = sirix.database("testing", DBType.JSON).jsonStore("store");
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

/**
 * TSC-112 — a value must reach the server as the value the caller gave.
 *
 * The defects these replace, each measured against a 1.0 server:
 *
 * 1. The store escaped values the JSON way (a backslash before a quote).
 *    A JSONiq string literal doubles the delimiter instead, so
 *    `{"k": "he said \"hi\""}` **stored** `he said \"hi\"` — silently
 *    corrupted — while the doubled form stores `he said "hi"`.
 * 2. Values went through `jn:parse`, whose JSON parser does not decode
 *    backslash escapes at all: `{"k": "a\nb"}` stored the characters `a`,
 *    `\`, `n`, `b` rather than a newline. The store now builds a JSONiq
 *    object constructor, which the XQuery parser handles correctly.
 * 3. A literal still cannot carry a backslash (the lexer validates the
 *    escape but emits it verbatim, and refuses an unknown one with
 *    `err:XPST0003`) or a carriage return (normalised to a line feed), so
 *    those characters are spliced in as `codepoints-to-string(n)`.
 *
 * Lesson: an embedded language needs its own escaping, and "it was
 * accepted" is not "it was stored" — only a read-back proves a write.
 */
describe("JSONiq string rendering (TSC-112)", () => {
    test("a double quote is escaped by doubling it", () => {
        expect(jsoniqString('he said "hi"')).toBe('"he said ""hi"""');
    });

    test("ordinary text is a plain literal", () => {
        expect(jsoniqString("plain")).toBe('"plain"');
    });

    test("an apostrophe needs no escape in a double-quoted literal", () => {
        expect(jsoniqString("it's")).toBe('"it\'s"');
    });

    test("a backslash is spliced in by code point, not written literally", () => {
        expect(jsoniqString("a\\b"))
            .toBe('concat("a", codepoints-to-string(92), "b")');
    });

    test("a lone backslash needs no surrounding literal", () => {
        expect(jsoniqString("\\")).toBe("codepoints-to-string(92)");
    });

    test("a carriage return is spliced in, since the query text normalises it", () => {
        expect(jsoniqString("a\rb"))
            .toBe('concat("a", codepoints-to-string(13), "b")');
    });

    test("a tab and a line feed stay literal, keeping the query readable", () => {
        expect(jsoniqString("a\tb")).toBe('"a\tb"');
        expect(jsoniqString("a\nb")).toBe('"a\nb"');
    });

    test("a NUL is rejected under the XML character contract", () => {
        expect(() => jsoniqString("a\u0000b")).toThrow(SirixClientError);
    });

    test("valid Unicode and allowed controls remain representable", () => {
        expect(jsoniqString("\uD7FF\uE000\uFFFD😀")).toBe('"\uD7FF\uE000\uFFFD😀"');
        expect(jsoniqString("\u007F")).toBe("codepoints-to-string(127)");
    });

    test("a quote and a backslash together are both handled", () => {
        expect(jsoniqString('a\\"b'))
            .toBe('concat("a", codepoints-to-string(92), """b")');
    });

    test("an empty string is an empty literal", () => {
        expect(jsoniqString("")).toBe('""');
    });
});
describe("XML-invalid strings reject before HTTP (TSC-112, Brackit CodepointsToString)", () => {
    const invalid = [
        ...Array.from({length: 32}, (_, point) => point).filter(point => ![9, 10, 13].includes(point)),
        0xD800, 0xDFFF, 0xFFFE, 0xFFFF,
    ];

    test.each(invalid)("rejects code point %i in every string consumer", async point => {
        const value = `a${String.fromCharCode(point)}b`;
        const operations = [
            () => store.insertOne({text: value}),
            () => store.insertOne({[value]: 1}),
            () => store.insertMany([{ok: 1}, {nested: [{text: value}]}]),
            () => store.insertMany([{[value]: 1}]),
            () => store.findAll({text: value}),
            () => store.findAll({[value]: 1}),
            () => store.findOne({text: value}),
            () => store.findAll({}, [value]),
            () => store.findOne({}, [value]),
            () => store.updateByKey(2, {text: value}),
            () => store.updateByKey(2, {[value]: 1}),
            () => store.updateByKey(2, {text: value}, true),
            () => store.updateMany({text: value}, {ok: 1}),
            () => store.updateMany({[value]: 1}, {ok: 1}),
            () => store.updateMany({}, {text: value}),
            () => store.updateMany({}, {[value]: 1}),
            () => store.updateMany({}, {[value]: 1}, true),
            () => store.deleteFieldsByKey(2, [value]),
            () => store.deleteField({text: value}, ["ok"]),
            () => store.deleteField({[value]: 1}, ["ok"]),
            () => store.deleteField({}, [value]),
            () => store.deleteRecords({text: value}),
            () => store.deleteRecords({[value]: 1}),
            () => sirix.database(value, DBType.JSON).jsonStore("store").findAll({}),
            () => sirix.database("testing", DBType.JSON).jsonStore(value).findAll({}),
        ];
        for (const operation of operations) {
            await expect(operation()).rejects.toBeInstanceOf(SirixClientError);
        }
        expect(server.requests).toHaveLength(0);
    });
});

describe("insertOne / insertMany (TSC-112)", () => {
    test("an apostrophe in a value needs no escape and no jn:parse", async () => {
        await store.insertOne({note: "it's fine"});
        const query = sentQuery();
        expect(query).not.toContain("jn:parse");
        expect(query).toContain('"it\'s fine"');
    });

    test("a backslash in a value is spliced in, not written literally", async () => {
        await store.insertOne({path: "C:\\tmp"});
        expect(sentQuery())
            .toContain('concat("C:", codepoints-to-string(92), "tmp")');
    });

    test("the database and resource names are quoted too", async () => {
        const odd = sirix.database('db"s', DBType.JSON).jsonStore('res"1');
        server.reset();
        await odd.insertOne({a: 1});
        expect(sentQuery()).toContain('jn:doc("db""s", "res""1")');
    });

    /**
     * The value is a JSONiq object constructor, not `jn:parse` of JSON text:
     * `jn:parse` does not decode backslash escapes on a 1.0 server, so every
     * value with a quote, a backslash or a control character was corrupted.
     */
    test("inserts the document as a constructor, not through jn:parse", async () => {
        await store.insertOne({a: 1, b: "x"});
        const query = sentQuery();
        expect(query).not.toContain("jn:parse");
        expect(query).toContain('{"a": 1, "b": "x"}');
        expect(query).toContain('into jn:doc("testing", "store")');
    });

    /**
     * XQuery has no statement terminator, so several updating expressions
     * must form one comma-separated sequence. The store used to join them
     * with a newline, which left two top-level expressions and was answered
     * `400 err:XPST0003: Expected end of query` — every multi-document
     * insert and every multi-field update failed.
     */
    test("insertMany emits one comma-separated sequence, not two expressions", async () => {
        await store.insertMany([{a: 1}, {a: 2}]);
        const query = sentQuery();
        expect(query).not.toContain("\n");
        expect(query).not.toContain("jn:parse");
        expect(query.split("append json ")).toHaveLength(3);
        expect(query).toContain('into jn:doc("testing", "store"), append json');
    });

    test("carries a commit message (TSC-203)", async () => {
        await store.insertOne({a: 1}, {commitMessage: "seed"});
        expect(JSON.parse(server.last.body).commitMessage).toBe("seed");
    });
});

describe("value rendering (TSC-112)", () => {
    test("a quote inside a projected field name is doubled", async () => {
        await store.findAll({}, ['we"ird']);
        expect(sentQuery()).toContain('"we""ird": $i."we""ird"');
    });

    test("a quote inside a query key is doubled", async () => {
        await store.findAll({'k"1': "v"});
        expect(sentQuery()).toContain('"k""1": "v"');
    });

    test("null, true and false use the JSONiq spellings", async () => {
        await store.findAll({a: null, b: true, c: false});
        expect(sentQuery()).toContain('"a": jn:null()');
        expect(sentQuery()).toContain('"b": true()');
        expect(sentQuery()).toContain('"c": false()');
    });

    test("nested arrays and objects are rendered structurally", async () => {
        await store.findAll({a: [1, {b: "x"}]});
        expect(sentQuery()).toContain('"a": [1, {"b": "x"}]');
    });

    test("non-finite numbers follow JSON serialization as null", async () => {
        await store.insertOne({a: Number.NaN, b: Number.POSITIVE_INFINITY});
        expect(sentQuery()).toBe('append json {"a": jn:null(), "b": jn:null()} into jn:doc("testing", "store")');
    });

    test("function and symbol properties are omitted according to JSON serialization", async () => {
        await store.insertOne({a: () => 1, b: Symbol("ignored"), c: 1});
        expect(sentQuery()).toBe('append json {"c": 1} into jn:doc("testing", "store")');
    });

    test("a top-level value with no JSON representation rejects before HTTP", async () => {
        await expect(store.insertOne(undefined as never)).rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });

    test("unsupported characters returned by toJSON still reject before HTTP", async () => {
        await expect(store.insertOne({value: {toJSON: () => "a\u0000b"}})).rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });
});

describe("reads (TSC-114)", () => {
    test("findAll with no criteria reads every document", async () => {
        await store.findAll({});
        expect(sentQuery()).toBe('for $i in jn:doc("testing", "store") return $i');
    });

    /**
     * A field name no JSONiq literal can carry cannot become a query path:
     * the server answers `500` for a computed key in an access path, so the
     * client refuses rather than corrupting the field or provoking that 500.
     */
    test("a field name with a backslash is refused where it becomes a path", async () => {
        await expect(store.findAll({}, ["C:\\k"]))
            .rejects.toBeInstanceOf(SirixClientError);
        await expect(store.updateByKey(2, {"C:\\k": 1}))
            .rejects.toBeInstanceOf(SirixClientError);
        await expect(store.deleteFieldsByKey(2, ["C:\\k"]))
            .rejects.toBeInstanceOf(SirixClientError);
        expect(server.requests).toHaveLength(0);
    });

    /**
     * `updateMany` iterates `bit:fields()` on the server, so the name never
     * becomes part of a query path and any name works.
     */
    test("the dynamic field update accepts a name a path cannot carry", async () => {
        await store.updateMany({}, {"C:\\k": 1});
        expect(sentQuery()).toContain("codepoints-to-string(92)");
    });

    test("findAll applies a projection", async () => {
        await store.findAll({}, ["a", "b"]);
        expect(sentQuery()).toContain('return {"a": $i."a", "b": $i."b"}');
    });

    test("findAll with criteria declares the matcher function", async () => {
        await store.findAll({a: 1});
        expect(sentQuery()).toContain("declare function local:q");
        expect(sentQuery()).toContain('where local:q($i, {"a": 1})');
    });

    test("findAll sends a result window", async () => {
        await store.findAll({}, undefined, undefined, 0, 9);
        expect(JSON.parse(server.last.body)).toMatchObject({
            startResultSeqIndex: 0, endResultSeqIndex: 9
        });
    });

    test("findAll at a numeric revision passes it to jn:doc", async () => {
        await store.findAll({}, undefined, 2);
        expect(sentQuery()).toContain('jn:doc("testing", "store", 2)');
    });

    test("findAll at a date revision passes a dateTime to jn:doc", async () => {
        await store.findAll({}, undefined, new Date("2026-01-09T15:30:00.000Z"));
        expect(sentQuery()).toContain('xs:dateTime("2026-01-09T15:30:00.000Z")');
    });

    test("findAll at revision 0 still selects revision 0", async () => {
        await store.findAll({}, undefined, 0);
        expect(sentQuery()).toContain('jn:doc("testing", "store", 0)');
    });

    test("findOne asks for the first result only", async () => {
        await store.findOne({a: 1});
        expect(JSON.parse(server.last.body)).toMatchObject({
            startResultSeqIndex: 0, endResultSeqIndex: 0
        });
    });

    test("findOne returns null when nothing matched", async () => {
        await expect(store.findOne({a: 1})).resolves.toBeNull();
    });

    test("findByKey reads the node directly instead of querying", async () => {
        await store.findByKey(2);
        expect(server.last.method).toBe("GET");
        expect(server.last.query.get("nodeId")).toBe("2");
    });

    test("findByKey of node 0 reads the document, not the whole resource", async () => {
        await store.findByKey(0);
        expect(server.last.query.get("nodeId")).toBe("0");
    });

    test("findByKey at a revision sends it", async () => {
        await store.findByKey(2, 3);
        expect(server.last.query.get("revision")).toBe("3");
    });

    test("findByKey at a date sends revision-timestamp", async () => {
        await store.findByKey(2, new Date("2026-01-09T15:30:00.000Z"));
        expect(server.last.query.get("revision-timestamp")).toBe("2026-01-09T15:30:00.000Z");
    });

    test("an empty result sequence becomes an empty array", async () => {
        await expect(store.findAll({})).resolves.toEqual([]);
    });

    test.each([undefined, []])("finders unwrap stored-node annotations with projection %j", async projection => {
        sirix.shutdown();
        await server.stop();
        server = await startContractServer({queryResults: [{
            revisionNumber: 3,
            revisionTimestamp: "2026-12-04T07:12:05.031347Z",
            revision: {a: 1},
        }]});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        store = sirix.database("testing", DBType.JSON).jsonStore("store");
        await expect(store.findAll({}, projection)).resolves.toEqual([{a: 1}]);
        await expect(store.findOne({}, projection)).resolves.toEqual({a: 1});
    });

    test.each([{}, {revisionNumber: 7}])("finders preserve constructed projection values with criteria %j", async criteria => {
        sirix.shutdown();
        await server.stop();
        const document = {revisionNumber: 7, revisionTimestamp: "custom", revision: {a: 1}};
        server = await startContractServer({queryResults: [document]});
        sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
        store = sirix.database("testing", DBType.JSON).jsonStore("store");
        const projection = ["revisionNumber", "revisionTimestamp", "revision"];
        await expect(store.findAll(criteria, projection)).resolves.toEqual([document]);
        await expect(store.findOne(criteria, projection)).resolves.toEqual(document);
    });
});

describe("writes (TSC-113, TSC-114)", () => {
    test("updateByKey replaces each named field", async () => {
        await store.updateByKey(2, {a: 1});
        expect(sentQuery()).toContain(
            'replace json value of sdb:select-item(jn:doc("testing", "store"), 2)."a" with 1');
    });

    test("updateByKey with upsert inserts a missing field", async () => {
        await store.updateByKey(2, {a: 1}, true);
        expect(sentQuery()).toContain("if (empty(");
        expect(sentQuery()).toContain('insert json {"a": 1} into');
    });

    test("updateByKey escapes a field name containing a quote", async () => {
        await store.updateByKey(2, {'a"b': 1});
        expect(sentQuery()).toContain('."a""b"');
    });

    test("updateMany declares the update function", async () => {
        await store.updateMany({a: 1}, {b: 2});
        expect(sentQuery()).toContain("local:update-fields");
    });

    test("updateMany with upsert declares the upsert function", async () => {
        await store.updateMany({a: 1}, {b: 2}, true);
        expect(sentQuery()).toContain("local:upsert-fields");
    });

    test("deleteFieldsByKey deletes each field in one sequence", async () => {
        await store.deleteFieldsByKey(2, ["a", "b"]);
        const query = sentQuery();
        expect(query).not.toContain("\n");
        expect(query).toContain('."a", delete json ');
    });

    test("updateByKey emits one sequence for several fields", async () => {
        await store.updateByKey(2, {a: 1, b: 2});
        const query = sentQuery();
        expect(query).not.toContain("\n");
        expect(query.split("replace json value of")).toHaveLength(3);
    });

    test("deleteField deletes from every match", async () => {
        await store.deleteField({a: 1}, ["b"]);
        expect(sentQuery()).toContain('delete json $i."b"');
    });

    /**
     * Deleting by array position - `delete json $doc[[$pos]]` - is answered
     * with `500 Internal server error`. Deleting the item the iteration is
     * already bound to works, and needs no ordering to stay correct.
     */
    test("deleteRecords deletes the bound item, not an array position", async () => {
        await store.deleteRecords({a: 1});
        const query = sentQuery();
        expect(query).toContain("return delete json $i");
        expect(query).not.toContain("[[$pos]]");
        expect(query).not.toContain("order by");
    });
});

describe("node history (TSC-114)", () => {
    test("the subtree form uses sdb:item-history", async () => {
        await store.history(2);
        expect(sentQuery()).toContain("sdb:item-history($item)");
    });

    test("the non-subtree form walks jn:all-times", async () => {
        await store.history(2, false);
        expect(sentQuery()).toContain("jn:all-times($item)");
        expect(sentQuery()).toContain("deep-equal");
    });

    test("historyEmbed embeds each revision", async () => {
        await store.historyEmbed(2);
        expect(sentQuery()).toContain('"revision": $t');
    });

    test("a revision argument reaches jn:doc", async () => {
        await store.historyEmbed(2, 3);
        expect(sentQuery()).toContain('jn:doc("testing", "store", 3)');
    });

    test("the resource history is the REST route, not a query", async () => {
        await store.resourceHistory();
        expect(server.last.path).toBe("/testing/store/history");
    });
});
