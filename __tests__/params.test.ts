import {appendParams, definedHeaders, definedParams, RETIRED_PAGINATION_PARAM} from "../src/params";

/**
 * TSC-102 — zero and false are values, not absences.
 *
 * The defect these replace: parameters were assembled with
 * `...(nodeId && {nodeId})`, so `0` and `false` were dropped. The oracle
 * gives both a meaning distinct from absence.
 */
describe("definedParams (TSC-102)", () => {
    test("keeps zero", () => {
        expect(definedParams({nodeId: 0, startNodeKey: 0, maxLevel: 0}))
            .toEqual({nodeId: 0, startNodeKey: 0, maxLevel: 0});
    });

    test("keeps false", () => {
        expect(definedParams({prettyPrint: false, useDeweyIDs: false}))
            .toEqual({prettyPrint: false, useDeweyIDs: false});
    });

    test("keeps an empty string", () => {
        expect(definedParams({commitMessage: ""})).toEqual({commitMessage: ""});
    });

    test("drops undefined and null", () => {
        expect(definedParams({a: undefined, b: null, c: 1})).toEqual({c: 1});
    });

    test("does not invent keys", () => {
        expect(definedParams({})).toEqual({});
    });
});

describe("appendParams (TSC-102)", () => {
    test("stringifies zero and false rather than dropping them", () => {
        const url = appendParams(new URL("http://h/db/res"),
            {nodeId: 0, prettyPrint: false, startNodeKey: 0});
        expect(url.search).toBe("?nodeId=0&prettyPrint=false&startNodeKey=0");
    });

    test("never writes the text undefined into the query string", () => {
        const url = appendParams(new URL("http://h/db/res"),
            {nodeId: undefined, maxLevel: 3});
        expect(url.search).toBe("?maxLevel=3");
        expect(url.toString()).not.toContain("undefined");
    });

    test("percent-encodes values", () => {
        const url = appendParams(new URL("http://h/db/res"), {commitMessage: "a b&c=d"});
        expect(url.search).toBe("?commitMessage=a+b%26c%3Dd");
    });
});

/**
 * TSC-105 — an absent header must be omitted, not stringified.
 *
 * The defect this replaces: `headers: {ETag: updateParams.etag}` with an
 * `undefined` etag put the literal text `undefined` on the wire.
 */
describe("definedHeaders (TSC-105)", () => {
    test("omits an undefined value instead of stringifying it", () => {
        expect(definedHeaders({"If-Match": undefined, "content-type": "application/json"}))
            .toEqual({"content-type": "application/json"});
    });

    test("omits an empty value, which the server refuses with 400", () => {
        expect(definedHeaders({"If-Match": ""})).toEqual({});
    });

    test("omits a null value", () => {
        expect(definedHeaders({"If-Match": null})).toEqual({});
    });

    test("keeps a present value unchanged", () => {
        expect(definedHeaders({"If-Match": "1835046745825206430"}))
            .toEqual({"If-Match": "1835046745825206430"});
    });

    test("no header value is ever the text undefined", () => {
        const headers = definedHeaders({a: undefined, b: "x", c: null, d: ""});
        expect(Object.values(headers)).not.toContain("undefined");
        expect(Object.values(headers)).toEqual(["x"]);
    });
});

describe("retired parameter name (TSC-101)", () => {
    test("is the server's spelling, so the guard matches the server's rejection", () => {
        expect(RETIRED_PAGINATION_PARAM).toBe("lastTopLevelNodeKey");
    });
});

describe("explicit null (TSC-102)", () => {
    test("appendParams drops an explicit null and keeps an explicit zero", () => {
        const url = appendParams(new URL("http://h/p"), {
            a: null as unknown as undefined, b: 0, c: undefined
        });
        expect(url.search).toBe("?b=0");
    });

    test("definedParams drops an explicit null", () => {
        expect(definedParams({a: null as unknown as undefined, b: 0}))
            .toEqual({b: 0});
    });

    test("definedHeaders drops an explicit null", () => {
        expect(definedHeaders({a: null as unknown as undefined, b: "v"}))
            .toEqual({b: "v"});
    });
});
