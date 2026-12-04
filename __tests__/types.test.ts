import {
    Commit,
    DatabaseInfo,
    Diff,
    DiffResponse,
    HashType,
    MetaNode,
    Metadata,
    MetaType,
    MultiRevisionEnvelope,
    NodeType,
    PathSummary,
    QueryResult,
    RecordPage,
    ResourceList,
    RevertResult,
} from "../src/info";
import {metadataNode} from "./support/fixtures";

/**
 * TSC-108 — the exported types must describe what the server sends.
 *
 * These assertions are over values captured from a 1.0 server, so a type that
 * drifts back to the pre-1.0 shape fails to compile.
 */
describe("node kinds (TSC-108)", () => {
    test("the fused object-member kinds exist", () => {
        expect(NodeType.OBJECT_NAMED_OBJECT).toBe("OBJECT_NAMED_OBJECT");
        expect(NodeType.OBJECT_NAMED_ARRAY).toBe("OBJECT_NAMED_ARRAY");
        expect(NodeType.OBJECT_NAMED_STRING).toBe("OBJECT_NAMED_STRING");
        expect(NodeType.OBJECT_NAMED_NUMBER).toBe("OBJECT_NAMED_NUMBER");
        expect(NodeType.OBJECT_NAMED_BOOLEAN).toBe("OBJECT_NAMED_BOOLEAN");
        expect(NodeType.OBJECT_NAMED_NULL).toBe("OBJECT_NAMED_NULL");
    });

    test("every documented kind is present", () => {
        // The set `openapi.yaml` lists under `NodeMetadata.type`.
        expect(new Set(Object.values(NodeType))).toEqual(new Set([
            "OBJECT", "ARRAY", "OBJECT_KEY",
            "STRING_VALUE", "NUMBER_VALUE", "BOOLEAN_VALUE", "NULL_VALUE",
            "OBJECT_STRING_VALUE", "OBJECT_NUMBER_VALUE",
            "OBJECT_BOOLEAN_VALUE", "OBJECT_NULL_VALUE",
            "OBJECT_NAMED_OBJECT", "OBJECT_NAMED_ARRAY", "OBJECT_NAMED_STRING",
            "OBJECT_NAMED_NUMBER", "OBJECT_NAMED_BOOLEAN", "OBJECT_NAMED_NULL",
        ]));
    });
});

describe("metadata (TSC-108)", () => {
    test("a captured metadata response is assignable to MetaNode", () => {
        const node: MetaNode = metadataNode as MetaNode;
        expect(node.metadata.nodeKey).toBe(2);
    });

    test("hash is a hexadecimal string, not a number", () => {
        const metadata: Metadata = {nodeKey: 2, hash: "1977654af725e09e"};
        expect(typeof metadata.hash).toBe("string");
        expect(metadata.hash).toMatch(/^[0-9a-f]{16}$/);
    });

    test("hash, type and the counts are all optional", () => {
        // A hashless resource reports only the node key under
        // `withMetaData=nodeKey`, and omits `hash`/`descendantCount` under
        // full metadata.
        const minimal: Metadata = {nodeKey: 1};
        expect(minimal).toEqual({nodeKey: 1});
    });

    test("the metadata modes are the schema's enum", () => {
        expect(Object.values(MetaType)).toEqual(["true", "nodeKey", "nodeKeyAndChildCount"]);
    });
});

describe("response envelopes (TSC-108, TSC-109)", () => {
    test("a record continuation page is the value wrapper", () => {
        const page: RecordPage = {value: [{a: 3}, {a: 4}]};
        expect(page.value).toHaveLength(2);
    });

    test("a multi-revision read is the sirix wrapper", () => {
        const envelope: MultiRevisionEnvelope = {
            sirix: [
                {revisionNumber: 1, revision: [{a: 1}]},
                {revisionNumber: 2, revision: [{z: 1, a: 1}]},
            ]
        };
        expect(envelope.sirix.map(r => r.revisionNumber)).toEqual([1, 2]);
    });

    test("a query result is the rest wrapper and may be empty", () => {
        const empty: QueryResult = {rest: []};
        expect(empty.rest).toEqual([]);
    });

    test("a single-database listing is the resources wrapper", () => {
        const list: ResourceList = {resources: ["orders", "customers"]};
        expect(list.resources).toHaveLength(2);
    });

    test("a global listing entry has an optional resources field", () => {
        const withResources: DatabaseInfo = {name: "db", type: "json", resources: ["r"]};
        const without: DatabaseInfo = {name: "db", type: "json"};
        expect(withResources.resources).toEqual(["r"]);
        expect(without.resources).toBeUndefined();
    });

    test("a revert result names the new revision and the previous head", () => {
        const result: RevertResult = {revision: 3, previousHead: 2};
        expect(result).toEqual({revision: 3, previousHead: 2});
    });

    test("a path summary entry carries the stored path", () => {
        const summary: PathSummary = {
            pathSummary: [{nodeKey: 2, path: "/[]/a", references: 4, level: 2}]
        };
        expect(summary.pathSummary[0].path).toBe("/[]/a");
    });
});

describe("history (TSC-108)", () => {
    test("a microsecond timestamp stays a string", () => {
        const commit: Commit = {
            revision: 3,
            revisionTimestamp: "2026-12-04T06:43:08.521555Z",
            author: "admin",
            commitMessage: "",
        };
        expect(typeof commit.revisionTimestamp).toBe("string");
        // `Date` would truncate the last three digits; the client never does.
        expect(commit.revisionTimestamp).toContain(".521555Z");
    });
});

describe("diff (TSC-108)", () => {
    test("a captured insert entry is assignable, path field included", () => {
        const response: DiffResponse = {
            database: "db1",
            resource: "none",
            "old-revision": 1,
            "new-revision": 2,
            diffs: [{
                insert: {
                    nodeKey: 10,
                    insertPositionNodeKey: 2,
                    insertPosition: "asFirstChild",
                    path: "/[0]/z",
                    type: "jsonFragment",
                }
            }],
        };
        const first = response.diffs[0] as Extract<Diff, { insert: unknown }>;
        expect(first.insert.path).toBe("/[0]/z");
    });

    test("deweyID and depth are optional, since a resource may store neither", () => {
        const diff: Diff = {delete: {nodeKey: 4}};
        expect(diff).toEqual({delete: {nodeKey: 4}});
    });
});

describe("hash kinds (TSC-107)", () => {
    test("the type is the schema's enum", () => {
        const kinds: HashType[] = ["NONE", "ROLLING", "POSTORDER"];
        expect(kinds).toHaveLength(3);
    });
});
