import * as api from "../index";

/**
 * The published surface. A rename or an accidental removal shows up here,
 * which is what a consumer upgrading from 0.3.0 actually sees.
 */
describe("public surface (TSC-108, TSC-301)", () => {
    test("exports the entry points", () => {
        expect(typeof api.sirixInit).toBe("function");
        expect(typeof api.Sirix).toBe("function");
        expect(typeof api.Database).toBe("function");
        expect(typeof api.Resource).toBe("function");
        expect(typeof api.JsonStore).toBe("function");
        expect(typeof api.contentType).toBe("function");
    });

    test("exports the error types as real Error subclasses", () => {
        expect(new api.ServerError(404, "")).toBeInstanceOf(Error);
        expect(new api.SirixClientError("x")).toBeInstanceOf(Error);
        expect(api.ServerErrorType.PreconditionFailed).toBeDefined();
    });

    test("exports the insertion modes, with replace for XML only", () => {
        expect(Object.values(api.Insert)).not.toContain("replace");
        expect(Object.values(api.XmlInsert)).toContain("replace");
    });

    test("exports the node kinds including the fused members", () => {
        expect(api.NodeType.OBJECT_NAMED_NUMBER).toBe("OBJECT_NAMED_NUMBER");
    });

    test("exports the metadata modes and database types", () => {
        expect(api.MetaType.ALL).toBe("true");
        expect(api.DBType.JSON).toBe("JSON");
        expect(api.ContentType.JSON).toBe("application/json");
    });

    test("names the retired pagination parameter, so a consumer can assert on it", () => {
        expect(api.RETIRED_PAGINATION_PARAM).toBe("lastTopLevelNodeKey");
    });

    test("does not export the fetch polyfill that used to be a dependency", () => {
        expect(Object.keys(api)).not.toContain("fetchPonyfill");
    });
});
