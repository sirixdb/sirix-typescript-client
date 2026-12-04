import {ServerError} from "../../src/constants";

export const dataForQuery = {
    "foo": ["bar", null, 2.33],
    "bar": {"hello": "world", "helloo": true},
    "baz": "hello",
    "tada": [{"foo": "bar"}, {"baz": false}, "boo", {}, []],
};

export const postQuery =
    `let $nodeKey := sdb:nodekey(jn:doc('testing','test')=>foo[[2]])
return $nodeKey`;

export const resourceQuery =
    `let $nodeKey := sdb:nodekey(.=>foo[[2]])
return $nodeKey`;

/**
 * Full metadata for `{"a": 1}` as a 1.0 server serializes it with
 * `withMetaData=true` on a `hashType=ROLLING` resource.
 *
 * The outer node is an `OBJECT` with a hexadecimal `hash` **string**; its
 * single member is a **fused** `OBJECT_NAMED_NUMBER`, so the member carries
 * its name in `key` and its scalar directly in `value`. Captured from
 * `GET /{db}/{res}?nodeId=2&withMetaData=true`.
 */
export const metadataNode = {
    metadata: {
        nodeKey: 2,
        hash: "1977654af725e09e",
        type: "OBJECT",
        descendantCount: 1,
        childCount: 1,
    },
    value: [
        {
            key: "a",
            metadata: {nodeKey: 3, hash: "2c88a016966d082d", type: "OBJECT_NAMED_NUMBER"},
            value: 1,
        },
    ],
};

/** The decimal `ETag` a `hashType=ROLLING` resource issues for node 2. */
export const rollingEtag = "1835046745825206430";

/**
 * The same hash as `rollingEtag`, in the hexadecimal form `metadata.hash`
 * uses. `If-Match` does not accept it — it is here to prove the client never
 * sends it.
 */
export const rollingHashHex = "1977654af725e09e";

/**
 * Await `promise`, assert it rejected with a `ServerError`, and return it so
 * the test can assert its status and classification.
 */
export async function expectServerError(promise: Promise<unknown>): Promise<ServerError> {
    let caught: unknown;
    try {
        await promise;
    } catch (e) {
        caught = e;
    }
    expect(caught).toBeInstanceOf(ServerError);
    return caught as ServerError;
}
