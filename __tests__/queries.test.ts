import {Sirix, sirixInit} from "../src/sirix";
import JsonStore from "../src/jsonStore";
import {DBType} from "../src/info";
import {ContractServer, startContractServer} from "./support/contractServer";

/**
 * TSC-114 — the whole generated query, pinned.
 *
 * These assert the complete query text rather than a fragment of it. A
 * fragment assertion passes while a neighbouring clause is dropped, which is
 * how a newline-joined sequence and a `jn:parse` round trip both survived
 * their tests; the same queries are executed for real in
 * `__tests__/live/jsonStore.live.test.ts`, so what is pinned here is known to
 * work rather than merely known to be unchanged.
 */
const MATCHER =
    "declare function local:q($i, $q) { " +
    "let $m := for $k in jn:keys($q) " +
    "return if (not(empty($i.$k))) then deep-equal($i.$k, $q.$k) else false() " +
    "return empty(index-of($m, false()))};";
const UPDATE =
    "declare %updating function local:update-fields($r, $u) { " +
    "for $key in bit:fields($u) " +
    "return replace json value of $r.$key with $u.$key};";
const UPSERT =
    "declare %updating function local:upsert-fields($r, $u) { " +
    "for $key in bit:fields($u) " +
    "return if (empty($r.$key)) then insert json {$key: $u.$key} into $r " +
    "else replace json value of $r.$key with $u.$key};";
const DOC = 'jn:doc("testing", "store")';
const ITEM = `sdb:select-item(${DOC}, 2)`;

let server: ContractServer;
let sirix: Sirix;
let store: JsonStore;

/** The last query the store sent, as it went on the wire. */
function sentQuery(): string {
    const withQuery = server.requests.filter(r => r.body.includes('"query"'));
    return JSON.parse(withQuery[withQuery.length - 1].body).query;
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

describe("JSON.stringify value contract before JSONiq rendering (TSC-112)", () => {
    const value = () => ({
        createdAt: new Date("2026-01-01T00:00:00Z"),
        custom: {toJSON(key: string) { return key; }},
        missing: undefined,
        items: [, undefined],
    });
    const constructor = '{"createdAt": "2026-01-01T00:00:00.000Z", "custom": "custom", "items": [jn:null(), jn:null()]}';

    test.each([
        ["insertOne", () => store.insertOne(value()), `append json ${constructor} into ${DOC}`],
        ["insertMany", () => store.insertMany([value(), value()]),
            `append json ${constructor} into ${DOC}, append json ${constructor} into ${DOC}`],
        ["findAll", () => store.findAll(value()), `${MATCHER}for $i in ${DOC} where local:q($i, ${constructor}) return $i`],
        ["findOne", () => store.findOne(value()), `${MATCHER}for $i in ${DOC} where local:q($i, ${constructor}) return $i`],
        ["updateMany criteria", () => store.updateMany(value(), {ok: true}),
            `${MATCHER}${UPDATE}for $i in ${DOC} where local:q($i, ${constructor}) return local:update-fields($i, {"ok": true()})`],
        ["updateMany values", () => store.updateMany({}, value()),
            `${MATCHER}${UPDATE}for $i in ${DOC} where local:q($i, {}) return local:update-fields($i, ${constructor})`],
        ["updateMany upsert", () => store.updateMany({}, value(), true),
            `${MATCHER}${UPSERT}for $i in ${DOC} where local:q($i, {}) return local:upsert-fields($i, ${constructor})`],
        ["deleteField", () => store.deleteField(value(), ["field"]),
            `${MATCHER}for $i in ${DOC} where local:q($i, ${constructor}) return (delete json $i."field")`],
        ["deleteRecords", () => store.deleteRecords(value()),
            `${MATCHER}for $i in ${DOC} where local:q($i, ${constructor}) return delete json $i`],
    ] as const)("%s preserves Date, toJSON, omitted properties and sparse slots", async (_name, execute, expected) => {
        await execute();
        expect(sentQuery()).toBe(expected);
    });

    test.each([false, true])("updateByKey normalizes fields once before rendering (upsert=%s)", async upsert => {
        const toJSON = jest.fn((key: string) => key);
        await store.updateByKey(2, {custom: {toJSON}, omitted: undefined, items: Array(1)}, upsert);
        const expected = upsert
            ? `if (empty(${ITEM}."custom")) then insert json {"custom": "custom"} into ${ITEM} else replace json value of ${ITEM}."custom" with "custom", ` +
              `if (empty(${ITEM}."items")) then insert json {"items": [jn:null()]} into ${ITEM} else replace json value of ${ITEM}."items" with [jn:null()]`
            : `replace json value of ${ITEM}."custom" with "custom", replace json value of ${ITEM}."items" with [jn:null()]`;
        expect(sentQuery()).toBe(expected);
        expect(toJSON.mock.calls).toEqual([["custom"]]);
    });

    test("root toJSON receives the empty key once", async () => {
        const toJSON = jest.fn(() => ({value: 1}));
        await store.insertOne({toJSON});
        expect(sentQuery()).toBe(`append json {"value": 1} into ${DOC}`);
        expect(toJSON.mock.calls).toEqual([[""]]);
    });

    test("finder criteria use the serialized root even when it has no enumerable keys", async () => {
        const criteria = Object.defineProperty({}, "toJSON", {value: () => ({value: 1})});
        await store.findAll(criteria);
        expect(sentQuery()).toBe(`${MATCHER}for $i in ${DOC} where local:q($i, {"value": 1}) return $i`);
    });
});

describe("generated queries (TSC-114)", () => {
    test("insertOne", async () => {
        await store.insertOne({a: 1});
        expect(sentQuery()).toBe(`append json {"a": 1} into ${DOC}`);
    });

    test("insertMany", async () => {
        await store.insertMany([{a: 1}, {a: 2}]);
        expect(sentQuery()).toBe(
            `append json {"a": 1} into ${DOC}, append json {"a": 2} into ${DOC}`);
    });

    test("findAll with no criteria", async () => {
        await store.findAll({});
        expect(sentQuery()).toBe(`for $i in ${DOC} return $i`);
    });

    test("findAll with a projection", async () => {
        await store.findAll({}, ["a", "b"]);
        expect(sentQuery()).toBe(
            `for $i in ${DOC} return {"a": $i."a", "b": $i."b"}`);
    });

    test("findAll with an empty projection projects nothing", async () => {
        await store.findAll({}, []);
        expect(sentQuery()).toBe(`for $i in ${DOC} return $i`);
    });

    test("findAll with criteria", async () => {
        await store.findAll({a: 1});
        expect(sentQuery()).toBe(
            `${MATCHER}for $i in ${DOC} where local:q($i, {"a": 1}) return $i`);
    });

    test("findAll at a revision", async () => {
        await store.findAll({}, undefined, 2);
        expect(sentQuery()).toBe('for $i in jn:doc("testing", "store", 2) return $i');
    });

    test("findAll at a date", async () => {
        await store.findAll({}, undefined, new Date("2026-01-09T15:30:00.000Z"));
        expect(sentQuery()).toBe(
            'for $i in jn:doc("testing", "store", ' +
            'xs:dateTime("2026-01-09T15:30:00.000Z")) return $i');
    });

    test("findOne narrows through the result window, not the query", async () => {
        await store.findOne({a: 1});
        expect(sentQuery()).toBe(
            `${MATCHER}for $i in ${DOC} where local:q($i, {"a": 1}) return $i`);
        expect(JSON.parse(server.last.body)).toMatchObject({
            startResultSeqIndex: 0, endResultSeqIndex: 0
        });
    });

    test("updateByKey replaces, and does not test for presence", async () => {
        await store.updateByKey(2, {a: 1});
        expect(sentQuery()).toBe(
            `replace json value of ${ITEM}."a" with 1`);
    });

    test("updateByKey with upsert tests for presence first", async () => {
        await store.updateByKey(2, {a: 1}, true);
        expect(sentQuery()).toBe(
            `if (empty(${ITEM}."a")) then insert json {"a": 1} into ${ITEM} ` +
            `else replace json value of ${ITEM}."a" with 1`);
    });

    test("updateMany", async () => {
        await store.updateMany({a: 1}, {b: 2});
        expect(sentQuery()).toBe(
            `${MATCHER}${UPDATE}for $i in ${DOC} where local:q($i, {"a": 1}) ` +
            `return local:update-fields($i, {"b": 2})`);
    });

    test("updateMany with upsert", async () => {
        await store.updateMany({a: 1}, {b: 2}, true);
        expect(sentQuery()).toBe(
            `${MATCHER}${UPSERT}for $i in ${DOC} where local:q($i, {"a": 1}) ` +
            `return local:upsert-fields($i, {"b": 2})`);
    });

    test("deleteFieldsByKey", async () => {
        await store.deleteFieldsByKey(2, ["a", "b"]);
        expect(sentQuery()).toBe(
            `delete json ${ITEM}."a", delete json ${ITEM}."b"`);
    });

    test("deleteField", async () => {
        await store.deleteField({a: 1}, ["b"]);
        expect(sentQuery()).toBe(
            `${MATCHER}for $i in ${DOC} where local:q($i, {"a": 1}) ` +
            `return (delete json $i."b")`);
    });

    test("deleteRecords", async () => {
        await store.deleteRecords({a: 1});
        expect(sentQuery()).toBe(
            `${MATCHER}for $i in ${DOC} where local:q($i, {"a": 1}) ` +
            `return delete json $i`);
    });

    test("history of a subtree", async () => {
        await store.history(2);
        expect(sentQuery()).toBe(
            `let $item := ${ITEM} return sdb:item-history($item)`);
    });

    /**
     * Both node-history forms compare revisions with `deep-equal` and not with
     * `sdb:hash`: at the first iteration `$h[$pos - 1]` is an empty sequence,
     * `sdb:hash` requires exactly one item, and the server answers
     * `400 err:XPTY0004`. The hash form failed for every resource, hashed or
     * not.
     */
    test("history of a node across revisions", async () => {
        await store.history(2, false);
        expect(sentQuery()).toBe(
            `let $item := ${ITEM} let $h := jn:all-times($item) ` +
            `return for $t at $pos in $h ` +
            `where not(deep-equal($t, $h[$pos - 1])) ` +
            `return {"revisionNumber": sdb:revision($t), ` +
            `"revisionTimestamp": xs:string(sdb:timestamp($t))}`);
        expect(sentQuery()).not.toContain("sdb:hash");
    });

    test("historyEmbed embeds the revision and compares with deep-equal", async () => {
        await store.historyEmbed(2);
        expect(sentQuery()).toBe(
            `let $item := ${ITEM} let $h := jn:all-times($item) ` +
            `return for $t at $pos in $h ` +
            `where not(deep-equal($t, $h[$pos - 1])) ` +
            `return {"revisionNumber": sdb:revision($t), ` +
            `"revisionTimestamp": xs:string(sdb:timestamp($t)), "revision": $t}`);
        expect(sentQuery()).not.toContain("sdb:hash");
    });

    test("historyEmbed at a revision selects that revision's item", async () => {
        await store.historyEmbed(2, 3);
        expect(sentQuery()).toContain(
            'sdb:select-item(jn:doc("testing", "store", 3), 2)');
    });
});

describe("query results (TSC-114)", () => {
    test("findAll returns the result sequence", async () => {
        await server.stop();
        server = await startContractServer({
            resources: {"/testing/store": {nodeKeys: [0, 1, 2], body: []}},
            queryResults: [{a: 1}, {a: 2}],
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        const s = client.database("testing", DBType.JSON).jsonStore("store");
        await expect(s.findAll({})).resolves.toEqual([{a: 1}, {a: 2}]);
        client.shutdown();
    });

    test("findAll unwraps the revision annotation but leaves a near-miss alone", async () => {
        await server.stop();
        server = await startContractServer({
            resources: {"/testing/store": {nodeKeys: [0, 1, 2], body: []}},
            queryResults: [
                {
                    revisionNumber: 3,
                    revisionTimestamp: "2026-12-04T07:12:05.031347Z",
                    revision: {a: 1},
                },
                // Same key count, one name different: not the annotation.
                {revisionNumber: 3, revisionTimestamp: "…", revisionX: {a: 2}},
                // A stored document that merely has a `revision` field.
                {revision: {a: 3}},
            ],
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        const s = client.database("testing", DBType.JSON).jsonStore("store");
        await expect(s.findAll({})).resolves.toEqual([
            {a: 1},
            {revisionNumber: 3, revisionTimestamp: "…", revisionX: {a: 2}},
            {revision: {a: 3}},
        ]);
        client.shutdown();
    });

    test("findOne returns the first result of a non-empty sequence", async () => {
        await server.stop();
        server = await startContractServer({
            resources: {"/testing/store": {nodeKeys: [0, 1, 2], body: []}},
            queryResults: [{a: 1}, {a: 2}],
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        const s = client.database("testing", DBType.JSON).jsonStore("store");
        await expect(s.findOne({})).resolves.toEqual({a: 1});
        client.shutdown();
    });

    test("the node history forms return their result sequences", async () => {
        await server.stop();
        server = await startContractServer({
            resources: {"/testing/store": {nodeKeys: [0, 1, 2], body: []}},
            queryResults: [{revisionNumber: 1}, {revisionNumber: 2}],
        });
        const client = await sirixInit(server.uri, {username: "admin", password: "admin"});
        const s = client.database("testing", DBType.JSON).jsonStore("store");
        await expect(s.history(2, false)).resolves.toEqual(
            [{revisionNumber: 1}, {revisionNumber: 2}]);
        await expect(s.historyEmbed(2)).resolves.toEqual(
            [{revisionNumber: 1}, {revisionNumber: 2}]);
        client.shutdown();
    });

    test("deleteFieldsByKey resolves to the parsed result", async () => {
        await expect(store.deleteFieldsByKey(2, ["a"])).resolves.toEqual({rest: []});
    });

    test("undefined object properties are omitted while explicit null remains", async () => {
        await store.insertOne({a: undefined, b: null});
        expect(sentQuery()).toBe(
            `append json {"b": jn:null()} into ${DOC}`);
    });
});
