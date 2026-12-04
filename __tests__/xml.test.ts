import {Sirix, sirixInit} from "../src/sirix";
import Database from "../src/database";
import Resource from "../src/resource";
import {DBType} from "../src/info";
import {XmlInsert} from "../src/constants";
import {ContractServer, startContractServer} from "./support/contractServer";

/**
 * The XML path used to have no coverage at all: the only XML test was an
 * empty placeholder that `jest.config.js` additionally excluded, so the
 * `@xmldom/xmldom` parse step, the XML content-type dispatch and the XML
 * insertion modes were never exercised. This suite runs in CI.
 */
let server: ContractServer;
let sirix: Sirix;
let db: Database;
let resource: Resource;

beforeEach(async () => {
    server = await startContractServer({
        resources: {"/testing-xml/test": {nodeKeys: [0, 1, 2, 3]}},
    });
    sirix = await sirixInit(server.uri, {username: "admin", password: "admin"});
    db = sirix.database("testing-xml", DBType.XML);
    resource = db.resource("test");
    server.reset();
});

afterEach(async () => {
    sirix.shutdown();
    await server.stop();
});

describe("XML resources (TSC-106, TSC-108)", () => {
    test("create sends the XML content type", async () => {
        await resource.create("<a><b/></a>");
        expect(server.last.headers["content-type"]).toBe("application/xml");
        expect(server.last.body).toBe("<a><b/></a>");
    });

    test("read negotiates XML and parses the rest envelope into a DOM", async () => {
        const doc = await resource.read() as Document;
        expect(server.last.headers.accept).toBe("application/xml");
        expect(doc.documentElement.nodeName).toBe("rest:sequence");
    });

    test("the parsed DOM exposes the rest:id node keys", async () => {
        const doc = await resource.read() as Document;
        const item = doc.documentElement.firstChild as Element;
        const node = item.firstChild as Element;
        expect(node.nodeName).toBe("a");
        expect(node.getAttribute("rest:id")).toBe("1");
    });

    test("reading a subtree sends the nodeId", async () => {
        await resource.read({nodeId: 2});
        expect(server.last.query.get("nodeId")).toBe("2");
        expect(server.last.headers.accept).toBe("application/xml");
    });

    test("an update defaults to asFirstChild for XML too", async () => {
        await resource.update({nodeId: 1, data: "<c/>"});
        const post = server.byMethod("POST")[0];
        expect(post.query.get("insert")).toBe("asFirstChild");
        expect(post.headers["content-type"]).toBe("application/xml");
    });

    test("an XML update may use replace, which JSON cannot", async () => {
        await resource.update({nodeId: 2, data: "<c/>", insert: XmlInsert.REPLACE});
        expect(server.byMethod("POST")[0].query.get("insert")).toBe("replace");
    });

    test("getEtag sends an XML accept header so the JSON route is not matched", async () => {
        await resource.getEtag(2);
        expect(server.last.method).toBe("HEAD");
        expect(server.last.headers.accept).toBe("application/xml");
    });

    test("history is requested as JSON even for an XML resource", async () => {
        await resource.history();
        expect(server.last.path).toBe("/testing-xml/test/history");
        expect(server.last.headers.accept).toBe("application/json");
    });

    test("a jsonStore is refused on an XML database", () => {
        expect(() => db.jsonStore("s")).toThrow(/only available for JSON databases/);
    });

    test("the XML parser handles a namespaced attribute value with entities", async () => {
        const {DOMParser} = await import("@xmldom/xmldom");
        const doc = new DOMParser().parseFromString(
            '<rest:sequence xmlns:rest="https://sirix.io/rest">' +
            '<rest:item><a rest:id="1">a &amp; b &lt;c&gt;</a></rest:item></rest:sequence>',
            "application/xml");
        const text = doc.documentElement!.firstChild!.firstChild!.textContent;
        expect(text).toBe("a & b <c>");
    });
});
