# SirixDB TypeScript client

A typed client for the [SirixDB](https://sirix.io) REST API, for Node 18+ and modern
browsers. It speaks the 1.0 REST contract: every request it sends and every response
shape it returns is specified in [`spec/TSC-client.md`](spec/TSC-client.md) against
the server's `spec/REST-api.md` and `openapi.yaml`, and checked both by contract
tests and by a suite that runs against a real server.

```bash
npm install sirixdb
```

## Getting started

```typescript
import {sirixInit, DBType} from "sirixdb";

const sirix = await sirixInit("http://localhost:9443", {
    username: "admin",
    password: "admin",
});

const db = sirix.database("company", DBType.JSON);
await db.create();

const resource = db.resource("people");
await resource.create(JSON.stringify([{name: "Ada"}, {name: "Grace"}]));

console.log(await resource.read());        // [{name: "Ada"}, {name: "Grace"}]

sirix.shutdown();                          // stops the token refresh timer
```

`sirixInit` authenticates before it resolves, so a failure to log in rejects rather
than surfacing later on the first read. Call `sirix.shutdown()` when you are done:
it stops the token refresh the client schedules whenever the server issues a token
with a lifetime. The timer is unreferenced where the platform allows it, so
forgetting the call will not hang a program by itself, but a long-running process
should still make it.

Against a server started with `SIRIX_AUTH_MODE=none` the credentials are still
required by the `/token` route, and the token it returns has no lifetime; the client
then arms no refresh timer at all.

## Reading

```typescript
await resource.read();                                   // the whole resource
await resource.read({nodeId: 2});                        // one subtree
await resource.read({revision: 3});                      // at a revision
await resource.read({revision: new Date("2026-01-09")}); // at a point in time
await resource.read({revision: [1, 3]});                 // a revision range
await resource.read({maxLevel: 2, maxChildren: 10});     // a shaped serialization
```

`read` returns the parsed JSON for a JSON resource and a `Document` for an XML one.
JSON reads and queries have distinct response shapes:

| Request | Response |
|---|---|
| an initial page, or a whole resource | the value itself |
| a continuation page (`startNodeKey`) | `{"value": […]}` — `RecordPage` |
| a range selecting more than one revision (`revision: [a, b]`) | `{"sirix": […]}` — `MultiRevisionEnvelope` |
| a query | `{"rest": […]}` — `QueryResult` |

### Paginated reads

Page with `nextTopLevelNodes` and `startNodeKey`:

```typescript
const first = await resource.read({nextTopLevelNodes: 10});
const next = await resource.read({nextTopLevelNodes: 10, startNodeKey: 11});
```

The cursor parameter is `startNodeKey`. A server at 1.0 rejects the former
`lastTopLevelNodeKey` with `400` and an error message naming `startNodeKey`; this
client never sends the old name.

### Metadata

```typescript
const node = await resource.readWithMetadata({nodeId: 2});
node.metadata.nodeKey;          // 2
node.metadata.type;             // "OBJECT"
node.metadata.hash;             // "1977654af725e09e" — 16 hex digits, or undefined
```

`metadata.hash` is a **hexadecimal string**; the `ETag` header carries the same
number in **decimal**. They are not interchangeable: sending the hex form as a
precondition is rejected with `400`. A resource created without a `hashType` option
stores no hashes, so `metadata.hash` is `undefined` and no `ETag` is issued.

`MetaType.KEY` and `MetaType.KEYAndChild` ask for less:

```typescript
await resource.readWithMetadata({nodeId: 2, metaType: MetaType.KEY});
```

A JSON object member arrives as one **fused** node carrying both its name and its
value — `OBJECT_NAMED_STRING`, `OBJECT_NAMED_NUMBER` and the rest of the
`OBJECT_NAMED_*` kinds — with `key` set and the value's children directly under
`value`.

## Writing

```typescript
await resource.update({nodeId: 2, data: JSON.stringify({name: "Grace"})});
await resource.update({nodeId: 2, data: "…", insert: Insert.RIGHT});
await resource.delete(2);
await resource.delete();                     // the whole resource
```

An insertion mode is always sent, because the server requires one on a JSON
resource. JSON supports `asFirstChild`, `asLeftSibling` and `asRightSibling`
(`Insert`); XML additionally supports `replace` (`XmlInsert`).

Resource creation and updates accept `commitMessage` and `commitTimestamp`;
see [TSC-203](spec/TSC-client.md#2-10-endpoint-surface) for per-route support:

```typescript
await resource.update({nodeId: 2, data: "…", commitMessage: "renamed"});
```

### Conditional writes

A resource created with `hashType: "ROLLING"` issues a conditional-write token:

```typescript
const token = await resource.getEtag(2);          // undefined when hashes are off
if (token !== undefined) {
    await resource.update({nodeId: 2, data: "…", etag: token});
}
```

Treat the token as **opaque**: read it, carry it back unchanged, never parse it. It
is a decimal integer today — which may be negative — and `REST-204`/`REST-205`
replace it with an `<incarnation-hex>.<revision>` pair. `getEtag()` returns
`undefined` when no hashes are stored.

### Creating a resource

```typescript
await resource.create(data);                            // create or replace
await resource.create(data, {createOnly: true});        // 412 if it exists
await resource.create(data, {replaceOnly: true});       // 412 if it does not
await resource.create(data, {hashType: "ROLLING"});     // store node hashes
```

`createOnly` sends `If-None-Match: *` and `replaceOnly` sends `If-Match: *`; a
violated precondition rejects with a `ServerError` whose `errorType` is
`PreconditionFailed`. A creation answers `201` and a replacement `200`; both are
success.

**`hashType` has no client-side default.** The client sends the parameter only when
you pass it, so a resource created without it gets the server's default, which stores
no hashes. Node hashes are what conditional writes are built on, and they also retain
a record of overwritten content, so whether to switch them on is a decision for the
caller to make explicitly.

### Creating several resources at once

```typescript
await db.createResources([
    {name: "people.json", data: JSON.stringify([{name: "Ada"}])},
    {name: "orders.json", data: JSON.stringify([])},
]);
```

### Uploading with progress, in a browser

`create()` is the ordinary path. In a browser, when you need to show progress for a
large body, `createBrowser()` does the same `PUT` through `XMLHttpRequest` — the only
transport that can report upload progress — and takes the same creation parameters:

```typescript
const status = await resource.createBrowser(body, {
    createOnly: true,
    commitMessage: "import",
    onProgress: (uploaded, total) => {
        // `total` is 0 when the length is not known.
        bar.value = total === 0 ? 0 : uploaded / total;
    },
});
// 201 created, 200 replaced; rejects with ServerError on a failing status
// and SirixClientError on a transport failure or a runtime with no XMLHttpRequest.
```

Current server CORS headers do not allow `If-Match` or `If-None-Match` and do not
expose `ETag` to browser JavaScript. Browser conditional writes (including
`createOnly`/`replaceOnly`) and `getEtag()` therefore need a same-origin deployment
or proxy until the server fix lands. Ordinary cross-origin uploads and progress
reporting work; `getEtag()` across origins can return `undefined` even when hashes
are stored.

### Server follow-ups

The server task `sirix-rest-sdk-interop-defects` tracks three reproduced limitations:

- Auth-none logout rejects the server-issued principal with `400 Invalid logout payload.`
- XML subtree replacement returns `500 Internal server error` without committing
  (server log: `Must commit/rollback transaction first!`). XML creation, reads,
  selection and deletion remain covered normally.
- CORS omits the conditional request headers and ETag exposure described above.

The SDK retains the REST contract and propagates errors. The focused live checks
in `__tests__/live/interop.live.test.ts` assert these exact expected failures,
including raw replay and unchanged XML state. Unexpected success, a changed error,
or repaired CORS support fails the checks and requires reviewing the tracked task;
the remaining behavior is tested normally.

## History, diff and revert

```typescript
const commits = await resource.history();                       // newest first
await resource.history({revisions: 10});
await resource.history({startRevision: 3, endRevision: 7});
await resource.pathSummary(3);                                  // paths at revision 3

await resource.diff(1, 4);
await resource.diff(new Date("2026-01-09"), new Date("2026-02-01"));

await resource.revert({targetRevision: 3});
await resource.revert({targetRevision: 3, expectedHead: 7, message: "undo"});
```

`revisionTimestamp` stays a **string**, because the server reports microseconds and a
`Date` would silently truncate them.

The server's diff route accepts integer revisions only. Given `Date`s, the client
resolves them through the history to the newest revision at or before each instant,
and rejects a date no revision precedes rather than sending something the server
cannot read.

`revert` appends a new revision whose content equals the target; it does not rewrite
history. Pass `expectedHead` to make it conditional: a stale value rejects with `409`
and commits nothing.

## Queries

```typescript
await sirix.query({query: "for $i in (1, 2, 3) return $i"});     // '{"rest":[1,2,3]}'
await sirix.query({query: "…", startResultSeqIndex: 0, endResultSeqIndex: 9});
await sirix.query({query: "…", plan: true, planStage: "optimized"});
await resource.query({query: "…"});
```

`Sirix.query()` returns the response body as a string, including query plans.
Use `JSON.parse()` to inspect JSON results. `Resource.query()` returns parsed JSON.

An empty result is `{"rest": []}` and is a success, not a failure.

## `JsonStore`

`JsonStore` is a document-store API over a JSON resource, generating JSONiq for you:

```typescript
const store = db.jsonStore("people");
await store.create();

await store.insertMany([{name: "Ada", age: 36}, {name: "Grace", age: 45}]);
await store.findAll({age: 45});                     // [{name: "Grace", age: 45}]
await store.findAll({}, ["name"]);                  // [{name: "Ada"}, …]
await store.findOne({name: "Ada"});
await store.updateMany({name: "Ada"}, {age: 37});
await store.deleteRecords({name: "Ada"});
```

Data values follow native JSON serialization before query rendering. Dates become
ISO strings and custom `toJSON` methods are honored. Undefined object properties
are omitted; sparse or undefined array slots become null, preserving array length.
Functions and symbols in objects are omitted, and nonfinite numbers become null.
The same rules apply to inserts, finder criteria, updates, and delete criteria.
Inputs JSON cannot serialize reject before a request is sent.

Supported values round-trip exactly, including quotes, backslashes, tabs, newlines
and carriage returns. The store builds JSONiq constructors and escapes them for
JSONiq. XML-invalid code points — U+0000–0008, U+000B–000C, U+000E–001F,
unpaired surrogates, U+FFFE and U+FFFF — are rejected with `SirixClientError` in
serialized keys and values before a request is sent. A field name containing a backslash,
carriage return or DEL cannot be written into a query path, so `updateByKey`,
`deleteFieldsByKey`, `deleteField` and projections reject it as well. `insertOne`,
`insertMany` and `updateMany` accept those XML-valid names through computed keys.

## XML resources

```typescript
const db = sirix.database("docs", DBType.XML);
const resource = db.resource("doc");
await resource.create("<root><a>1</a></root>");

const doc = await resource.read() as Document;      // parsed with @xmldom/xmldom
await resource.update({nodeId: 2, data: "<b/>", insert: XmlInsert.REPLACE});
```

## Errors

A failing HTTP response rejects with a `ServerError`:

```typescript
import {ServerError, ServerErrorType} from "sirixdb";

try {
    await resource.read({nodeId: 999999});
} catch (error) {
    if (error instanceof ServerError) {
        error.status;       // 404
        error.errorType;    // ServerErrorType.NotFound
        error.message;      // the server's own message
        error.body;         // the raw response body
    }
}
```

`SirixClientError` marks a request the client refused to send — a contradictory
option, an unrepresentable field name, a revision range the server cannot express.
Both extend `Error`; use `try`/`catch` around awaited requests to handle them.
Fetch transport failures retain the platform error; browser upload transport
failures reject with `SirixClientError`.

## Observability

```typescript
await sirix.health();       // {status: "UP"}
await sirix.metrics();      // Prometheus text
await sirix.openapi();      // the served OpenAPI document
```

These three need no token and work before you have one.

## Migrating from 0.3.0

| 0.3.0 | 1.0 | Why |
|---|---|---|
| `lastTopLevelNodeKey` | `startNodeKey` | The server retired the old name and answers `400`. |
| `read({nodeId: 0})` read the whole resource | reads node `0` | Falsy values were dropped from the query string; `0`, `false` and `""` are values. |
| `withMetaData` sent as `withMetadata` | `withMetaData` | Canonical spelling; see [TSC-103](spec/TSC-client.md#tsc-103--metadata-query-parameter-spelling). |
| `diff(first, second)` sent dates verbatim | dates resolved to revisions | The server accepts integers only. |
| `metadata.hash` used as a precondition | the `ETag` value | The hash is hexadecimal, the `ETag` decimal; the hash is rejected with `400`. |
| `deleteAll()` returned a boolean | returns `void`, rejects on failure | A `false` return was indistinguishable from a successful empty delete. |
| `Database.getInfo()` typed as an array | `ResourceList` (`{resources: […]}`) | That is what the route returns. |
| `Insert.REPLACE` | `XmlInsert.REPLACE` for XML; JSONiq replacement for JSON | See [Writing](#writing) for supported insertion modes. |
| `hashKind` | removed | The server ignored it; see [Creating a resource](#creating-a-resource) for hash options. |
| `JsonStore` escaped values as JSON | escapes for JSONiq | Any value with a quote or a backslash was stored corrupted. |
| multiple updates joined by a newline | one comma-separated sequence | The old form was answered `400 err:XPST0003`. |
| `fetch-ponyfill` dependency | the platform `fetch` | Node 18 and every current browser provide it. |
| `@xmldom/xmldom` `0.8.4` | `>= 0.9.12` | The old line carries open high-severity advisories. |
| no `hashType` default, hashes on | no `hashType` default, hashes off | The server default changed; the client still sends nothing of its own. |

The whole surface is strictly typed, so most of these turn up at compile time.

## Development

```bash
npm install
npm run typecheck
npm test                 # contract tests, no server needed
npm run build
npm run audit:runtime    # runtime dependencies must carry no known advisory
npm run test:mutation    # mutation testing over src/ (needs Node 20 or newer)
```

The contract tests run against an in-process server that enforces the REST contract
and records every request, so a drift in what the client sends fails a test rather
than quietly changing an assertion.

The live tests need a real server:

```bash
docker run --rm -e SIRIX_AUTH_MODE=none -p 9443:9443 sirixdb/sirix:latest
SIRIX_URI=http://127.0.0.1:9443 npm run test:live
```

Without `SIRIX_URI` they are skipped, and the skip is visible in the report. CI runs
both suites, the live one against a `sirixdb/sirix` service container.

Pull requests mutate added, modified, or renamed TypeScript source files, with
one independent runner per file and a 20-minute timeout per shard. Every shard
must complete successfully; a final job combines all JSON reports and enforces
the configured 88% mutation score across all selected mutants, weighted by mutant
count. Shard HTML reports and the combined JSON report are saved as artifacts.
Missing reports, failed shards, and job timeouts fail the final check. A PR with
no changed source files has no mutants to run. A Monday schedule and manual CI
runs mutate all configured source files, with a 60-minute timeout and the same
score threshold. These CI triggers never publish a package;
publishing runs only when a release is published.

## License

[Apache-2.0](LICENSE)
