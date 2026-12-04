import {Sirix} from "../../src/sirix";
import Database from "../../src/database";
import JsonStore from "../../src/jsonStore";
import {DBType} from "../../src/info";
import {SirixClientError} from "../../src/constants";
import {connect, describeLive, uniqueDbName} from "./support/liveServer";

/**
 * TSC-112 — the store's generated JSONiq must round-trip values that contain
 * the characters an embedded literal is delimited by.
 *
 * These are regression tests for a corruption that only a real engine shows:
 * the JSON-style escaping the store used stored `he said \"hi\"` instead of
 * `he said "hi"`, and an apostrophe ended the `jn:parse('…')` literal early.
 */
describeLive("live JsonStore (TSC-112, TSC-113, TSC-114)", () => {
    const dbName = uniqueDbName("tsclivestore");
    let sirix: Sirix;
    let db: Database;

    beforeAll(async () => {
        sirix = await connect();
        db = sirix.database(dbName, DBType.JSON);
        await db.create();
    }, 60000);

    afterAll(async () => {
        try {
            await db.delete();
        } finally {
            sirix.shutdown();
        }
    }, 60000);

    async function freshStore(name: string): Promise<JsonStore> {
        const store = db.jsonStore(`${name}_${Math.floor(Math.random() * 1e6)}`);
        await store.create();
        return store;
    }

    test.each(["insertOne", "insertMany"] as const)("%s preserves the JSON value of Dates, toJSON and sparse slots", async method => {
        const store = await freshStore(`json_semantics_${method}`);
        const input = {
            createdAt: new Date("2026-01-01T00:00:00Z"),
            custom: {toJSON(key: string) { return key; }},
            omitted: undefined,
            items: [, undefined],
        };
        if (method === "insertOne") {
            await store.insertOne(input);
        } else {
            await store.insertMany([input]);
        }
        await expect(store.findAll({})).resolves.toEqual([{
            createdAt: "2026-01-01T00:00:00.000Z", custom: "custom", items: [null, null],
        }]);
        await expect(store.findOne({createdAt: new Date("2026-01-01T00:00:00Z")})).resolves.toMatchObject({custom: "custom"});
    });

    test("updates and delete criteria use the same JSON value semantics", async () => {
        const store = await freshStore("json_semantics_updates");
        await store.insertOne({createdAt: "2026-01-01T00:00:00.000Z", value: "initial"});
        await store.updateByKey(2, {value: {toJSON: () => "byKey"}, items: Array(1), omitted: undefined}, true);
        await expect(store.findAll({})).resolves.toEqual([{
            createdAt: "2026-01-01T00:00:00.000Z", value: "byKey", items: [null],
        }]);
        await store.updateMany({createdAt: new Date("2026-01-01T00:00:00Z")}, {value: {toJSON: () => "many"}});
        await expect(store.findAll({value: "many"})).resolves.toHaveLength(1);
        await store.deleteField({createdAt: new Date("2026-01-01T00:00:00Z")}, ["items"]);
        await expect(store.findAll({})).resolves.toEqual([{createdAt: "2026-01-01T00:00:00.000Z", value: "many"}]);
        await store.deleteRecords({createdAt: new Date("2026-01-01T00:00:00Z")});
        await expect(store.findAll({})).resolves.toEqual([]);
    });

    test("an apostrophe in a value round-trips", async () => {
        const store = await freshStore("quote");
        await store.insertOne({note: "it's fine"});
        await expect(store.findAll({})).resolves.toEqual([{note: "it's fine"}]);
    });

    test("a double quote in a value round-trips", async () => {
        const store = await freshStore("dquote");
        await store.insertOne({note: 'he said "hi"'});
        await expect(store.findAll({})).resolves.toEqual([{note: 'he said "hi"'}]);
    });

    test("a backslash in a value round-trips", async () => {
        const store = await freshStore("backslash");
        await store.insertOne({path: "C:\\tmp\\a"});
        await expect(store.findAll({})).resolves.toEqual([{path: "C:\\tmp\\a"}]);
    });

    test("XML-invalid values reject without changing stored data", async () => {
        const store = await freshStore("invalid_codepoint");
        await expect(store.insertOne({text: "a\u0000b"})).rejects.toBeInstanceOf(SirixClientError);
        await expect(store.findAll({})).resolves.toEqual([]);
    });

    test("valid Unicode values round-trip", async () => {
        const store = await freshStore("unicode");
        const text = "\uD7FF\uE000\uFFFD😀";
        await store.insertOne({text});
        await expect(store.findAll({})).resolves.toEqual([{text}]);
    });

    test("a carriage return in a value round-trips", async () => {
        const store = await freshStore("cr");
        await store.insertOne({note: "a\rb"});
        await expect(store.findAll({})).resolves.toEqual([{note: "a\rb"}]);
    });

    test("a tab in a value round-trips", async () => {
        const store = await freshStore("tab");
        await store.insertOne({note: "a\tb"});
        await expect(store.findAll({})).resolves.toEqual([{note: "a\tb"}]);
    });

    test("a field name containing a backslash round-trips", async () => {
        const store = await freshStore("bskey");
        await store.insertOne({"C:\\k": 1});
        await expect(store.findAll({})).resolves.toEqual([{"C:\\k": 1}]);
    });

    test("such a name is updatable through the dynamic field update", async () => {
        // `updateMany` iterates `bit:fields()` on the server, so the name
        // never appears in a query path and any name works.
        const store = await freshStore("bskey2");
        await store.insertOne({"C:\\k": 1});
        await store.updateMany({}, {"C:\\k": 2});
        await expect(store.findAll({})).resolves.toEqual([{"C:\\k": 2}]);
    });

    test("such a name is refused where it would become a query path", async () => {
        // The server answers `500` for a computed key in an access path
        // (`replace json value of $i.(<expression>)`), so the client refuses
        // rather than sending one or corrupting the field.
        const store = await freshStore("bskey3");
        await store.insertOne({"C:\\k": 1});
        await expect(store.updateByKey(2, {"C:\\k": 2}))
            .rejects.toBeInstanceOf(SirixClientError);
        await expect(store.findAll({}, ["C:\\k"]))
            .rejects.toBeInstanceOf(SirixClientError);
        await expect(store.deleteFieldsByKey(2, ["C:\\k"]))
            .rejects.toBeInstanceOf(SirixClientError);
        // Nothing was sent, so the record is untouched.
        await expect(store.findAll({})).resolves.toEqual([{"C:\\k": 1}]);
    });

    test("a field name containing a double quote round-trips", async () => {
        const store = await freshStore("key");
        await store.insertOne({'we"ird': 1});
        await expect(store.findAll({})).resolves.toEqual([{'we"ird': 1}]);
    });

    test("a value with a newline round-trips", async () => {
        const store = await freshStore("newline");
        await store.insertOne({note: "line1\nline2"});
        await expect(store.findAll({})).resolves.toEqual([{note: "line1\nline2"}]);
    });

    test("a quoted value survives an update built by the store", async () => {
        const store = await freshStore("upd");
        await store.insertOne({k: "plain"});
        const [doc] = await store.findAll({}, undefined, undefined);
        expect(doc).toEqual({k: "plain"});
        await store.updateMany({k: "plain"}, {k: 'he said "hi"'});
        await expect(store.findAll({})).resolves.toEqual([{k: 'he said "hi"'}]);
    });

    test("insertMany inserts every document", async () => {
        const store = await freshStore("many");
        await store.insertMany([{a: 1}, {a: 2}, {a: 3}]);
        await expect(store.findAll({})).resolves.toEqual([{a: 1}, {a: 2}, {a: 3}]);
    });

    test("findAll filters by criteria", async () => {
        const store = await freshStore("filter");
        await store.insertMany([{a: 1, b: "x"}, {a: 2, b: "y"}]);
        await expect(store.findAll({a: 2})).resolves.toEqual([{a: 2, b: "y"}]);
    });

    test("findAll projects the named fields", async () => {
        const store = await freshStore("project");
        await store.insertOne({a: 1, b: "x"});
        await expect(store.findAll({}, ["b"])).resolves.toEqual([{b: "x"}]);
    });

    test("projection fields matching revision annotation names stay intact", async () => {
        const store = await freshStore("revision_fields");
        const document = {revisionNumber: 7, revisionTimestamp: "custom", revision: {a: 1}};
        await store.insertOne(document);
        const fields = ["revisionNumber", "revisionTimestamp", "revision"];
        await expect(store.findAll({}, fields)).resolves.toEqual([document]);
        await expect(store.findOne({}, fields)).resolves.toEqual(document);
        await expect(store.findAll({})).resolves.toEqual([document]);
        await expect(store.findOne({})).resolves.toEqual(document);
    });

    test("findOne returns the first match and null when there is none", async () => {
        const store = await freshStore("one");
        await store.insertMany([{a: 1}, {a: 2}]);
        await expect(store.findOne({a: 2})).resolves.toEqual({a: 2});
        await expect(store.findOne({a: 99})).resolves.toBeNull();
    });

    test("deleteRecords removes the matches", async () => {
        const store = await freshStore("delrec");
        await store.insertMany([{a: 1}, {a: 2}, {a: 3}]);
        await store.deleteRecords({a: 2});
        await expect(store.findAll({})).resolves.toEqual([{a: 1}, {a: 3}]);
    });

    test("deleteFieldsByKey removes a field from one document", async () => {
        const store = await freshStore("delfield");
        await store.insertOne({a: 1, b: 2});
        const [found] = await store.findAll({});
        expect(found).toEqual({a: 1, b: 2});
        // Node key 2 is the first top-level record of the array.
        await store.deleteFieldsByKey(2, ["b"]);
        await expect(store.findAll({})).resolves.toEqual([{a: 1}]);
    });

    test("updateByKey with upsert adds a missing field", async () => {
        const store = await freshStore("upsert");
        await store.insertOne({a: 1});
        await store.updateByKey(2, {b: 2}, true);
        await expect(store.findAll({})).resolves.toEqual([{a: 1, b: 2}]);
    });

    test("findByKey reads one record", async () => {
        const store = await freshStore("bykey");
        await store.insertMany([{a: 1}, {a: 2}]);
        await expect(store.findByKey(2)).resolves.toEqual({a: 1});
    });

    /**
     * Both node-history forms must execute. `historyEmbed` used to compare
     * revisions with `sdb:hash($h[$pos - 1])`, which at the first iteration
     * is `sdb:hash(())` — the server requires exactly one item and answers
     * `400 err:XPTY0004`, so the call failed for every resource, hashed or
     * not. Only running the query shows that; a test on the query text does
     * not.
     */
    test("the node history of a subtree executes", async () => {
        const store = await freshStore("nhist");
        await store.insertOne({a: 1});
        expect(Array.isArray(await store.history(2))).toBe(true);
    });

    test("the node history across revisions executes and reports revisions", async () => {
        const store = await freshStore("nhist2");
        await store.insertOne({a: 1});
        await store.updateByKey(2, {a: 2});
        const entries = await store.history(2, false);
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries[0].revisionNumber).toBeDefined();
    });

    test("historyEmbed executes and embeds each revision", async () => {
        const store = await freshStore("nhist3");
        await store.insertOne({a: 1});
        await store.updateByKey(2, {a: 2});
        const entries = await store.historyEmbed(2);
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries[0].revision).toBeDefined();
    });

    test("historyEmbed executes on a resource that stores no hashes", async () => {
        // The default stores no hashes, so a hash-based predicate would be
        // doubly wrong here.
        const store = await freshStore("nhist4");
        await store.insertOne({a: 1});
        expect(Array.isArray(await store.historyEmbed(2))).toBe(true);
    });

    test("the resource history is available through the REST route", async () => {
        const store = await freshStore("hist");
        await store.insertOne({a: 1});
        const commits = await store.resourceHistory();
        expect(commits.length).toBeGreaterThanOrEqual(2);
    });
});
