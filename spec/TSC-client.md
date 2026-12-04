# TSC — SirixDB TypeScript client baseline

Target: **1.0.0**. Status: **the specification the 1.0 client is built and tested against**.

Every requirement below carries a stable id, a level, its place in the oracle and the
tests that verify it. A requirement is not met until both its contract test and, where
one applies, its live test pass.

## Oracle

The contract this client must speak is defined, in this order of authority, by

1. `spec/REST-api.md` in the [SirixDB server repository](https://github.com/sirixdb/sirix)
   — REST semantics beyond the schema, with requirement ids `REST-1xx`/`REST-2xx`;
2. `bundles/sirix-rest-api/src/main/resources/openapi.yaml` in the same repository
   — the machine schema (routes, parameters, response shapes);
3. the behaviour of a server built from that revision, where 1 and 2 disagree or are silent.

Baseline revision used for this document: server `main` at `fb9ca8ad38b0d45dc82308562f7454260006e141`
(3 December 2026), whose published container image is `sirixdb/sirix:latest`. Every
requirement below that says "observed" was measured against that image with
`SIRIX_AUTH_MODE=none`; the captured transcripts are the evidence for the
corresponding tests.

Where the server spec marks a requirement **designed** or **proposed** rather than
implemented — notably the `REST-204`/`REST-205` conditional-write token that replaces
the node hash — this client is written against the implemented behaviour and in a way
that stays correct when the designed behaviour lands. That is called out per
requirement.

## Scope

Every requirement is a statement about what the client sends on the wire, what it
accepts back, and what it exposes to a caller. Requirements are verified by tests in
`__tests__/`; `__tests__/support/contractServer.ts` is an in-process HTTP server that
enforces the oracle's parameter and status rules, so a client change that drifts from
the contract fails rather than merely changing an assertion. The same requirements are
re-checked against a real server by `__tests__/live/` when `SIRIX_URI` is set.

Requirement levels follow the server spec's convention: MUST, SHOULD, MAY.

---

## 1. Wire conformance

### TSC-101 — Pagination cursor parameter

- **Level:** MUST
- **Oracle:** `REST-213`; `openapi.yaml` `components.parameters.startNodeKey`,
  `components.parameters.nextTopLevelNodes`
- **Verified by:** `__tests__/resource.test.ts` ("pages with startNodeKey …",
  "rejects lastTopLevelNodeKey …"), `__tests__/live/contract.live.test.ts`

Paginated record reads MUST send the cursor as `startNodeKey` and MUST NOT send
`lastTopLevelNodeKey` under any circumstance, including as a caller-supplied extra
parameter. No deprecated alias is offered. Observed: a server at the baseline
revision answers `lastTopLevelNodeKey` with
`400 {"statusCode":400,"message":"Query parameter 'lastTopLevelNodeKey' is no longer
supported; use 'startNodeKey' instead."}` whatever its value, and whether or not
`startNodeKey` or `nextTopLevelNodes` is also present.

### TSC-102 — Zero is a value, not an absence

- **Level:** MUST
- **Oracle:** `REST-203` ("A JSON document context retains node key `0`";
  "Cursor 0 selects the initial page only for the document root; a non-document
  subtree-root cursor yields an empty page")
- **Verified by:** `__tests__/params.test.ts`, `__tests__/resource.test.ts`
  ("nodeId 0 addresses the document root")

Numeric read, diff and serialization parameters MUST be sent whenever the caller
supplied them, including the value `0`, and MUST be omitted only when the caller
supplied `undefined`. Booleans MUST be sent including `false`. This covers at least
`nodeId`, `maxLevel`, `maxChildren`, `numberOfNodes`, `nextTopLevelNodes`,
`startNodeKey`, `revision`, `startResultSeqIndex`, `endResultSeqIndex`,
`include-data`, `useDeweyIDs` and `prettyPrint`.

Root cause of the defect this replaces: the parameter object was assembled with
`...(nodeId && {nodeId})`, so every falsy value was dropped. `read({nodeId: 0})`
therefore serialized the whole resource instead of the document root, and
`read({startNodeKey: 0})` requested an initial page where the oracle defines an empty
one. Lesson: a conditional spread over a numeric option silently conflates "zero" with
"not given"; build parameters with an explicit `!== undefined` test.

### TSC-103 — Metadata query parameter spelling

- **Level:** SHOULD
- **Oracle:** `openapi.yaml` `components.parameters.withMetaData`
- **Verified by:** `__tests__/resource.test.ts` ("readWithMetadata sends withMetaData")

The client SHOULD send the canonical spelling `withMetaData`. Observed: Vert.x builds
the query map case-insensitively, so `withMetadata` is accepted identically; this is a
conformance and readability requirement, not a bug fix, and is recorded as such.

### TSC-104 — Diff revision arguments

- **Level:** MUST
- **Oracle:** `REST-208`; `openapi.yaml` `getDiff` (`first-revision`,
  `second-revision`: `integer`, required, `1 <= first < second`)
- **Verified by:** `__tests__/resource.test.ts` ("diff with integer revisions",
  "diff resolves Date revisions through history", "diff rejects an unresolvable date"),
  `__tests__/live/contract.live.test.ts`

`diff()` MUST send integer revision numbers. Timestamps MUST NOT be sent: observed,
the server answers `first-revision=<ISO>` with
`400 … "first-revision must be an integer"`. When the caller passes `Date`s the client
MUST resolve them to revision numbers through `GET /{db}/{res}/history` — for each
date, the newest revision whose `revisionTimestamp` is at or before it, including
submillisecond precision in that comparison — and MUST
raise a `SirixClientError` naming the date when no such revision exists. The client
MUST reject `first >= second` before issuing a request.

Root cause: `Resource.diff` branched on `instanceof Date` and emitted
`toISOString()`, which was a guaranteed 400 on every server that ever shipped the
integer-only handler. The pre-existing test asserted the ISO form, so the suite
confirmed the bug. Lesson: a test that asserts the request the client happens to
build, with no oracle behind the expectation, cannot fail when the request is wrong.

### TSC-105 — Conditional-write token handling

- **Level:** MUST
- **Oracle:** `REST-204`, `REST-205`, `REST-211`; `openapi.yaml`
  `components.headers.ETag`, `If-Match` on `updateOrQueryResource` and
  `deleteResource`
- **Verified by:** `__tests__/client.test.ts` ("omits If-Match when no token …",
  "sends If-Match …"), `__tests__/resource.test.ts` ("getEtag returns undefined …"),
  `__tests__/live/contract.live.test.ts`

The token MUST be treated as an opaque string: the client MUST NOT parse it, compare
it numerically, or assume any encoding. It MUST be sent in the `If-Match` request
header. When no token is available the header MUST be omitted entirely — the client
MUST NOT send the string `"undefined"`, an empty value, or any placeholder.
`getEtag()` MUST return `undefined` when the response carries no `ETag`, which the
oracle defines as the normal case for a resource created with `hashType=NONE` (the
1.0 default), and MUST NOT treat that as an error.

Root cause: `update()` passed `updateParams.etag` straight into
`headers: {ETag: ...}`. With hashes off, `getEtag()` returned `undefined`, and the
header was serialized as the literal text `undefined`. Observed on the baseline
server: `ETag: undefined` is answered
`400 … "If-Match/ETag header must be the node hash (a long): 'undefined'"` on a
hashed resource, and silently accepted on a hashless one — so the defect was
invisible exactly where the client's own default put it. Lesson: an optional header
must be omitted by not constructing the key, because every value placed in a header
map is stringified.

Second lesson, from a test that got this wrong before the implementation did: the
baseline server's token is a signed long, and is negative often enough to matter —
`-528009837037194140` is a real one. An assertion or a fixture that validates the
token as digits contradicts the opaqueness this requirement states, and would reject
a token the server itself had just issued. One of these tests asserted `/^\d+$/` and
the contract server validated `If-Match` the same way; both are corrected, and
`__tests__/edges.test.ts` ("a negative token is carried back unchanged") pins the
round trip.

The opaque-string rule is what keeps this requirement correct across the server's
planned change: `REST-204` retires the node hash in favour of
`<incarnation-hex>.<revision>`, and a client that never interprets the token needs no
change when it lands.

### TSC-106 — Insertion mode

- **Level:** MUST
- **Oracle:** `openapi.yaml` `updateOrQueryResource` (`insert` required for JSON
  updates, enum `asFirstChild | asLeftSibling | asRightSibling`; `replace` is XML
  only)
- **Verified by:** `__tests__/client.test.ts`, `__tests__/errors.test.ts`,
  `__tests__/live/contract.live.test.ts`

Updates MUST always send `insert`. The type system MUST NOT offer `replace` for a
JSON resource: observed, `insert=replace` on a JSON resource is answered
`400 … "No enum constant io.sirix.rest.crud.json.JsonInsertionMode.REPLACE"`, and
omitting `insert` is answered `400 … "Insertion mode must be given."`.

### TSC-107 — Hash kind parameter

- **Level:** MUST
- **Oracle:** `openapi.yaml` `components.parameters.hashType`
  (`enum [NONE, ROLLING, POSTORDER]`, `default NONE`); `REST-216` (decided
  narrowing to `[NONE, ROLLING]`, not implemented at the baseline)
- **Verified by:** `__tests__/client.test.ts` ("createResource sends hashType"),
  `__tests__/live/contract.live.test.ts`

`hashType` MUST be typed as the schema's enum. The dead `hashKind` parameter MUST be
removed: observed, it is ignored by the server. The client MUST send `hashType` only
when the caller passes it, so a created resource gets the server's documented default
`NONE`, and MUST NOT carry a default of its own or a switch that could change this
default. Because `REST-216` has decided to retire `POSTORDER`, the client MUST
document `ROLLING` as the value to pass for hash-backed concurrency control and MUST
NOT present `POSTORDER` as a recommended choice.

Provenance: hashes staying off by default was decided on 2026-11-28 — erasure residue,
slower writes and more storage — and the server contract follows it (`openapi.yaml`
`default: NONE`, `REST-204`/`REST-205` retiring the node hash as a precondition in
every hash mode). The acceptance checkbox in issue #26 asking the client to default a
hash type, and the audit's item T2, both predate that decision and are superseded by
it.

### TSC-108 — Response types match the schema

- **Level:** MUST
- **Oracle:** `openapi.yaml` `NodeMetadata`, `MetadataWrappedNode`, `History`,
  `Diff`, `DatabaseList`, `ResourceList`, `QueryResult`, `MultiRevisionEnvelope`,
  `PathSummary`
- **Verified by:** `__tests__/types.test.ts`, `__tests__/live/*.live.test.ts`

Exported types MUST describe what the server sends:

- `Metadata.hash` is an optional **string** — observed `"1977654af725e09e"`, a
  16-digit hex value the schema documents as a string because it does not fit in a
  double. It is absent unless the resource stores hashes.
- `Metadata.descendantCount` and `childCount` are optional.
- `NodeType` MUST list the kinds the schema documents, including the fused object
  members `OBJECT_NAMED_{OBJECT,ARRAY,STRING,NUMBER,BOOLEAN,NULL}` — observed
  `"type":"OBJECT_NAMED_NUMBER"` on a named scalar field.
- `MetaNode` MUST describe a fused member as carrying `key`, `metadata` and a `value`
  that is the child array **directly**, with no inner `{metadata,value}` wrapper —
  observed
  `{"metadata":{…,"type":"OBJECT"},"value":[{"key":"a","metadata":{…},"value":1}]}`.
- A single-database `GET /{database}` returns `{"resources": […]}` and MUST have its
  own type; it is not the `{name,type,resources?}` shape of the global listing.
- `DatabaseInfo.resources` MUST be optional — observed absent without
  `withResources=true` — and `type` is lower case (`"json"`, `"xml"`).
- `Commit.revisionTimestamp` carries microsecond precision (`REST-207`) — observed
  `"2026-12-04T06:43:08.521555Z"` — so it MUST stay a string and MUST NOT be parsed
  into a `Date` by the client.

### TSC-109 — Paginated and multi-revision response shapes

- **Level:** MUST
- **Oracle:** `REST-203`; `openapi.yaml` `MultiRevisionEnvelope`
- **Verified by:** `__tests__/resource.test.ts` ("read returns a continuation page
  envelope", "read of a revision range returns the sirix envelope"),
  `__tests__/live/contract.live.test.ts`

The client MUST NOT claim a single response shape for `read()`. Observed at the
baseline revision: an initial record page is a bare value (`[{"a":1},{"a":2}]`, or
`{"arr":[1,2]}` when rooted at a named field), a continuation page with
`startNodeKey` is wrapped as `{"value":[…]}`, and a request selecting more than one
revision is wrapped as `{"sirix":[{"revisionNumber":…,"revision":…},…]}`. These
shapes MUST be expressed in the return type and documented, so a caller is not
surprised by the wrapper.

### TSC-110 — Authentication without Keycloak

- **Level:** MUST
- **Oracle:** `openapi.yaml` `TokenResponse` (`additionalProperties: true`; no
  field required), `info.description` (`auth.mode=none`); `NoneAuth`
- **Verified by:** `__tests__/auth.test.ts` ("token without expires_in …",
  "token without refresh_token …"), `__tests__/live/contract.live.test.ts`

The client MUST accept a token response that omits `expires_in`, `refresh_token`,
`refresh_expires_in`, `scope`, `session_state` and `not-before-policy`. With no
`expires_in` it MUST NOT schedule a refresh at all, and MUST NOT retry the token
endpoint on a timer. Nonpositive or nonfinite lifetimes MUST NOT arm a timer.
A positive lifetime MUST schedule a positive delay before expiry, including when
it is shorter than the normal ten-second refresh lead. With no `refresh_token` it MUST re-authenticate with credentials
instead of posting a refresh. Observed: a server started with `SIRIX_AUTH_MODE=none`
answers `POST /token` with
`{"access_token":"auth-mode-none","token_type":"Bearer","sub":"…","preferred_username":"admin"}`.

Root cause: `setTimeout(refreshAndSetTimeout, (authData.expires_in - 10) * 1000)`
evaluates to `NaN` when the field is absent, and `setTimeout` coerces `NaN` to `0`,
so the callback ran immediately and re-armed itself — an unbounded `POST /token`
loop against the very mode the server's quickstart recommends for local development.
Lesson: arithmetic on an optional numeric field must be guarded before it reaches an
API that silently coerces `NaN`.

#### Shutting the client down

`shutdown()` MUST stop the refresh for good. Clearing the pending timer is not
enough: a refresh already in flight calls back into the scheduler when its response
arrives and would arm a new timer, and an exhausted refresh would fall through to a
credentials request, both after the caller asked the client to stop. A client that
has been shut down MUST issue no further request of its own. Delayed refresh and
credentials responses MUST NOT replace its principal; after logout, subsequent
requests MUST carry no bearer token.

The timer SHOULD additionally be unreferenced where the platform offers it, so that
a caller who forgets `shutdown()` does not find a program that will not exit. This
is Node-only; in a browser `setTimeout` returns a number.

---

### TSC-111 — Errors

- **Level:** MUST
- **Oracle:** `REST-209`, `REST-211`; `openapi.yaml` `Error`
- **Verified by:** `__tests__/errors.test.ts`, `__tests__/live/contract.live.test.ts`

A failed request MUST reject with an error that is an instance of `Error`, carries
the HTTP status, and exposes the server's `message` when the body is the documented
`{"statusCode","message"}` envelope. The classification MUST cover the statuses the
oracle documents: 400, 401, 403, 404, 409, 410, 412, 428 and 500. A `412` MUST NOT be
reported as a generic failure, because `REST-211` requires a client to tell a stale
token from a malformed request.

Root cause: `ServerError` was a plain class, so `instanceof Error` was false, it had
no stack, and `Promise.reject` of it was indistinguishable from a rejected value in
most tooling. Lesson: anything thrown across a library boundary must extend `Error`.

---

### TSC-112 — Embedded query values round-trip

Every supported value the `JsonStore` writes or matches on MUST reach the server
as the value the caller gave, and MUST come back from a read unchanged. The store
MUST first normalize data using the native `JSON.stringify` / `JSON.parse` value
contract, then render the result as JSONiq object and array constructors. It MUST
NOT route values through the server's `jn:parse`. Dates serialize to their ISO
strings, `toJSON(key)` is honored once per value with its actual property key,
undefined/function/symbol object properties are omitted, and sparse or undefined
array slots become null without changing array length. Nonfinite numbers become
null. A root value with no JSON representation and inputs JSON cannot serialize
MUST reject before HTTP. Inserts, finder criteria, update fields and criteria,
and delete criteria MUST use this same interpretation.

Inside a JSONiq string literal the only escape is **doubling the
delimiter** (`""` is one `"`); a character that no literal can carry MUST be spliced
in as `codepoints-to-string(n)` and the pieces joined with `concat`, provided
that the code point is representable by the engine. Under
[Brackit's XML character contract](https://github.com/sirixdb/brackit/blob/e6515a9ffa0a9565db7baa024b1a9a9c42ec63c0/src/main/java/io/brackit/query/function/fn/CodepointsToString.java#L68), U+0000–0008, U+000B–000C, U+000E–001F, unpaired surrogates, U+FFFE and
U+FFFF MUST reject with `SirixClientError` before HTTP. This rule applies to
inserted keys and values, finder criteria and projections, update keys and values,
delete criteria and fields, and database/resource identifiers in generated queries.

The constructor rewrite originally traversed host objects directly, turning a Date
into `{}`, dropping sparse slots, and retaining undefined properties as null.
Escaping and value interpretation are separate obligations: preserve the existing
JSON value first, then render that value in the server's language. Executable
regressions in `__tests__/queries.test.ts` use worked JSON values as their oracle;
`__tests__/live/jsonStore.live.test.ts` verifies the resulting stored data.

The characters no literal can carry, each measured against a 1.0 server:

| Input | Spelled literally | Stored |
|---|---|---|
| `he said "hi"` | `"he said \"hi\""` (JSON escaping) | `he said \"hi\"` — corrupted |
| `he said "hi"` | `"he said ""hi"""` | `he said "hi"` — correct |
| `a` newline `b` | `jn:parse('{"k":"a\nb"}')` | `a\nb` — four characters, not a newline |
| `C:\a` | `"C:\a"` | `400 err:XPST0003: Illegal JSONPredefinedCharRef '\a'` |
| `C:\tmp` | `"C:\tmp"` | `C:\tmp` — the escape is validated, then emitted verbatim |
| `C:\\tmp` | `"C:\\tmp"` | `C:\\tmp` — *two* backslashes |
| `C:\tmp` | `concat("C:", codepoints-to-string(92), "tmp")` | `C:\tmp` — correct |
| `e` CR `f` | `"e\rf"` | `e` LF `f` — the query text normalises it |

A tab and a line feed survive as themselves and keep the query readable, so they stay
literal.

Multiple updating expressions MUST form one comma-separated sequence. XQuery has no
statement terminator, so joining them with a newline leaves two top-level expressions
and the server answers `400 err:XPST0003: Expected end of query`.

A document read out of a versioned resource arrives annotated as
`{"revisionNumber": n, "revisionTimestamp": "…", "revision": <document>}`. The
finders return the document, so their stored-node return path MUST strip exactly
that three-key annotation. Projection constructors produce ordinary objects, so
projected results MUST remain intact even when they have exactly the annotation
field names. `findAll` and `findOne` MUST obey the same rule.

Root cause: the store escaped values with the host language's rules (`\"`) and
embedded JSON text through `jn:parse`, which this engine does not unescape. Both
writes were *accepted*, so nothing failed; the data was simply wrong on the way back.
Lesson: an embedded language needs its own escaping, and "the server accepted it" is
not "the server stored it" — only a read-back proves a write.

---

### TSC-113 — A field name that cannot become a query path is refused

A name containing a character no JSONiq literal can carry MUST NOT be written into a
member access path. The server answers `500 Internal server error` for
`replace json value of $i.(<expression>)`, so a computed key cannot stand in. The
client MUST reject such a name with `SirixClientError` before sending anything, so
the record is left untouched rather than corrupted.

This affects only the operations that address a field by path — `updateByKey`,
`deleteFieldsByKey`, `deleteField` and a projection. `insertOne`, `insertMany` and
`updateMany` carry any XML-valid name, because the first two use a computed key in a
constructor (which the server accepts) and the last iterates `bit:fields()` on the
server, where the name never becomes part of a path.

---

### TSC-114 — `JsonStore` generates valid, targeted JSONiq

Every `JsonStore` operation MUST generate JSONiq that the server accepts, addressed
at the right document and revision:

- The document reference MUST be `jn:doc(<db>, <resource>)`, with a third argument
  when a revision is given, and `xs:dateTime(…)` when a point in time is given.
  Revision `0` MUST be sent as revision `0`, not dropped as a falsy value.
- `findByKey` MUST read the node through the REST route with `nodeId`, not through a
  query, and MUST send `revision` or `revision-timestamp` when given one.
- `findOne` MUST ask for the first result only, through the result window, and MUST
  resolve to `null` rather than an error when nothing matched.
- `deleteRecords` MUST delete the item the iteration is bound to. Deleting by array
  position (`delete json $doc[[$pos]]`) is answered `500`.
- `deleteFieldsByKey` and `deleteField` MUST delete each named field in one sequence.
- `updateByKey` with `upsert` MUST insert a field that is absent and replace one
  that is present; `updateMany` MUST go through the server-side field iteration so
  that any field name works (see `TSC-113`).
- `history` MUST use `sdb:item-history` for the subtree form, and `jn:all-times`
  for the non-subtree form; `resourceHistory` MUST use the REST history route rather
  than a query.
- Both `jn:all-times` forms MUST compare successive revisions with `deep-equal` and
  MUST NOT use `sdb:hash`. At the first iteration `$h[$pos - 1]` is `$h[0]`, an
  empty sequence; `sdb:hash` requires exactly one item and the server answers
  `400 err:XPTY0004: Invalid empty typed sequence (expected One)`, so the hash form
  failed for every resource, hashed or not, while `deep-equal($t, ())` is false.
- Data values MUST follow the JSON normalization contract in `TSC-112`, including
  omission of undefined object properties and null array slots. Unserializable
  inputs MUST reject before sending a query.

---

### TSC-115 — What the client emits agrees with the served schema

Every query parameter and precondition header the client emits MUST be declared
for that method and path in the served `openapi.yaml`. Global query body fields
MUST match `QueryRequest`. Every called operation MUST exist.

This is checked differentially rather than from a written-down list: the client is
driven through every parameterised call against the recording contract server, the
recorded method/path/parameter tuples are compared to a parsed schema fetched
from a live server, resolving path-level and operation-level parameter references.
Declarations on another operation or unused components cannot authorize an input.
So a parameter added to the client without a counterpart in the contract fails, and a parameter the server retires fails too —
which is how `TSC-101`'s retired name would have been caught before it shipped.

The check MUST guard its own harvest: if driving the client stops early, the lookup
would pass by checking nothing, so the test also asserts that the harvest is of the
expected size and contains the names it must.

---

### TSC-116 — The browser upload path is a request like any other

Each upload MUST send exactly one `Content-Type` value for JSON or XML. XHR test
transports MUST combine repeated header values as browsers do.

`Resource.createBrowser` exists only because `fetch` cannot report upload progress
and `XMLHttpRequest` can. In every other respect it MUST behave like `create()`:

- it MUST accept the same `CreateResourceParams` — `hashType`, `useDeweyIDs`,
  `commitMessage`, `commitTimestamp`, `createOnly`, `replaceOnly` — and send them
  as query parameters and preconditions, so a browser caller is not silently
  limited to a plain create;
- it MUST resolve with the status: `201` for a create, `200` for a replace;
- it MUST reject with `ServerError` on a failing status, carrying that status and
  the server's message, and with `SirixClientError` on a transport failure, so a
  caller can tell a `412` from a dropped connection;
- it MUST reject with `SirixClientError`, not a `ReferenceError`, in a runtime with
  no `XMLHttpRequest`;
- it MUST let the `XMLHttpRequest` constructor be supplied, so the path is covered
  by a test rather than only in a browser.

Root cause of what this replaces: the method took three bare event callbacks, handed
them to `xhr` and returned `undefined`. A caller could not await it, could not learn
the status, could not tell a precondition failure from a network error, and silently
got none of the creation parameters. Lesson: a second code path to an endpoint has
to meet the same contract as the first, or it is a hole in the contract the rest of
the client keeps.

---

## 2. 1.0 endpoint surface

Each requirement below is MUST unless noted, and each is verified by the named
contract test plus a live test.

| Id | Surface | Oracle | Verified by |
|---|---|---|---|
| TSC-201 | `POST /{db}/{res}/revert` — body `{targetRevision, expectedHead?, message?}`, `201 {revision, previousHead}`, `409` stale head, `410` pruned target, `400` any other field | `REST-206`; `openapi.yaml` `revertResource` | `__tests__/resource.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-202 | `GET /{db}/{res}/pathSummary` with optional `revision` | `openapi.yaml` `getPathSummary` | `__tests__/resource.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-203 | `commitMessage` / `commitTimestamp` on resource create (`PUT`) and on update-or-query (`POST`). Global queries also support them in the JSON `QueryRequest` body. `deleteResource` and `createMultipleResources` do not declare them, and the client MUST NOT offer them there, where the server accepts an undeclared parameter and ignores it (verified: a `DELETE ?commitMessage=…` answers `204` and the history records an empty message) | `openapi.yaml` `components.parameters.commitMessage`, `commitTimestamp` | `__tests__/client.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-204 | `POST /{db}` multipart bulk create, with only `hashType` / `useDeweyIDs`; no existence preconditions or commit fields | `REST-210`; `openapi.yaml` `createMultipleResources` | `__tests__/database.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-205 | `GET /health`, `GET /metrics`, `GET /openapi.yaml` — unauthenticated, reachable during login and after token endpoint failure | `openapi.yaml` `health`, `metrics`, `openapi` | `__tests__/sirix.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-206 | `POST /logout` revoking the current principal | `openapi.yaml` `logout` | `__tests__/auth.test.ts` |
| TSC-207 | `PUT /{db}/{res}` create-or-replace preconditions: `createOnly` sends `If-None-Match: *`, `replaceOnly` sends `If-Match: *`; `201` on create and `200` on replace are both success; `412` is surfaced as a precondition failure | `REST-217`; `openapi.yaml` `createResource` | `__tests__/client.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-208 | Serialization parameters `maxChildren`, `numberOfNodes`, `prettyPrint`, `maxLevel` exposed on reads | `openapi.yaml` `getResource` | `__tests__/resource.test.ts` |
| TSC-209 | `Sirix.query()` preserves the raw response body as a string, including plans; `Resource.query()` returns parsed JSON. `startResultSeqIndex` / `endResultSeqIndex` and `plan` / `planStage` on queries; an empty result is `{"rest":[]}` and MUST NOT be reported as a failure | `openapi.yaml` `QueryRequest`, `QueryResult`, `QueryResultWithPlan` | `__tests__/sirix.test.ts`, `__tests__/live/contract.live.test.ts` |
| TSC-210 | History selectors `revisions`, `startRevision`, `endRevision` | `REST-207`; `openapi.yaml` `getHistory` | `__tests__/resource.test.ts`, `__tests__/live/contract.live.test.ts` |

`Resource.delete(nodeId?, etag?)` and `Client.resourceDelete(db, type, resource,
nodeId?, etag?)` MUST retain their positional arguments. A node ID of zero MUST
remain a subtree delete. Only an absent or null node ID selects whole-resource
deletion; omitting the token MUST NOT emit a literal `undefined` header. The
existing `MetaType.KEYAndChild` member MUST retain its spelling and wire value
`nodeKeyAndChildCount`.

`Resource.exists()` and `JsonStore.exists()` MUST resolve false only for HTTP 404;
authorization, server, and connection failures MUST reject.

---

## 3. Package and delivery

| Id | Requirement | Level |
|---|---|---|
| TSC-301 | The runtime MUST use the platform `fetch`. `fetch-ponyfill` MUST be removed; `engines.node` MUST state the floor that provides `fetch` (`>=18`). | MUST |
| TSC-302 | No runtime dependency may carry a known high-severity advisory. `@xmldom/xmldom` MUST be at or above `0.9.12`, the first release with no open high-severity advisory on either the `0.8.x` or the `0.9.x` line, and the stale `@types/xmldom` duplicate MUST be removed (`0.9.x` ships its own typings). `npm audit --omit=dev` MUST report no high or critical finding. | MUST |
| TSC-303 | CI MUST run on `pull_request` as well as `push`, MUST build, type-check and test, and MUST run on supported Node versions. The dead `.travis.yml` MUST be removed. | MUST |
| TSC-304 | Publishing MUST be triggered by a release tag, never by a push to the default branch. The tag/version guard MUST exit successfully for matching package versions and fail for mismatches before publishing; `__tests__/workflows.test.ts` executes the guard in isolated fixtures without publishing. | MUST |
| TSC-305 | Pull requests MUST mutate changed TypeScript source files within 20 minutes; scheduled/manual CI MUST run all configured mutants within 60 minutes. Surviving mutants MUST be killed or justified in writing. | MUST |
| TSC-306 | `README.md` MUST document the full 1.0 surface and the breaking changes from `0.3.0`; `CHANGELOG.md` MUST list them. | MUST |

---

## How these requirements are verified

Each requirement is checked twice, and the two checks answer different questions.

A **contract test** runs against an in-process server, in `__tests__/support/`,
that enforces the oracle and records every request. It answers "does the client send
what the contract says?". That server is deliberately strict: an unknown database or
resource is a `404`, so a request aimed at the wrong path fails instead of being
answered by a neighbouring route.

A **live test** runs the same requirement against a real SirixDB server. It answers
"does the server do what the contract says, and does the client's request actually
work?". Two of the defects fixed here — `jn:parse` not decoding escapes, and
`historyEmbed` failing on an empty sequence — were *accepted* by the server, so no
assertion about a request's shape could have found them. Only a read-back, or an
executed query, shows them.

Generated query text is asserted **in full**, never by fragment. A fragment
assertion keeps passing while a neighbouring clause disappears, which is how the
newline-joined sequence and the `jn:parse` round trip both survived their original
tests.

**Mutation testing** answers a third question: "would these tests notice?".
`npm run test:mutation` runs Stryker over its configured source files. CI limits
pull requests to added/modified source files; Monday scheduled and manual runs
cover the full configured set. Neither trigger publishes. It is not a score to
decorate the repository with — every survivor is read. Doing so found four pieces of
dead code (a `super()` argument overwritten two lines later, a ternary between two
equal calls, two defaults no caller could reach, and a ternary between two wordings
of one message), nine tests that passed for the wrong reason, and one defect in the
contract server itself. Where a survivor is justified rather than killed, it falls
into one of three groups: the wording of an error message, a request detail this
server supplies by default, or a mutation that is equivalent by construction. The
reasoning for each group is in the pull request.

One reported survivor is unexplained, and is recorded here rather than removed. A
mutant on `constants.ts:96` empties an error message that three tests assert;
applying it by hand fails all three, yet the tool reports it as survived and lists
one of those tests as having run against it. Narrowing by jest's module graph was
the obvious suspect, so `jest.enableFindRelatedTests` is off, but that changed
neither the score nor this survivor. The measured score is therefore a floor, and
`thresholds.break` is set below it. The behaviour itself is pinned by tests that go
red when it breaks, which is the property that matters; the discrepancy is in the
measurement, and claiming otherwise would be the same mistake this spec exists to
prevent.

---

## Traceability

| Requirement | Verified by | Live check |
|---|---|---|
| TSC-101 | `__tests__/resource.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-102 | `__tests__/params.test.ts`, `__tests__/resource.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-103 | `__tests__/resource.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-104 | `__tests__/resource.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-105 | `__tests__/client.test.ts`, `__tests__/resource.test.ts`, `__tests__/params.test.ts`, `__tests__/edges.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-106 | `__tests__/client.test.ts`, `__tests__/xml.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-107 | `__tests__/client.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-108 | `__tests__/types.test.ts`, `__tests__/index.test.ts`, `__tests__/routes.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-109 | `__tests__/resource.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-110 | `__tests__/auth.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-111 | `__tests__/errors.test.ts`, `__tests__/index.test.ts` | `__tests__/live/contract.live.test.ts` |
| TSC-112 | `__tests__/jsonStore.test.ts` | `__tests__/live/jsonStore.live.test.ts` |
| TSC-113 | `__tests__/jsonStore.test.ts` | `__tests__/live/jsonStore.live.test.ts` |
| TSC-114 | `__tests__/queries.test.ts`, `__tests__/jsonStore.test.ts` | `__tests__/live/jsonStore.live.test.ts` |
| TSC-115 | n/a — the check needs the schema a real server serves | `__tests__/live/schema.live.test.ts` |
| TSC-116 | `__tests__/upload.test.ts` | `__tests__/live/upload.live.test.ts`, through a minimal `XMLHttpRequest` over `node:http` |
| TSC-201 … TSC-210 | see the table in section 2 | see the table in section 2 |
| TSC-301 … TSC-306 | `package.json`, `.github/workflows/`, `README.md`, `CHANGELOG.md`, `stryker.config.json` | n/a |

## Known server defects observed while writing this client

These are reported upstream rather than worked around here; the client's behaviour is
specified above against the implemented contract, not against these defects.

| # | Observed | Oracle says |
|---|---|---|
| 1 | `POST /{db}/{res}?nodeId=N&insert=…` on a resource with `hashType=ROLLING` and **no** `If-Match` header → `500 {"statusCode":500,"message":"Internal server error"}` | `REST-204`: a missing required precondition is `428`, a failed one `412`; `REST-209` forbids reporting a client error as `500` |
| 2 | `HEAD /{db}/{res}` with **no** `Accept` header on a JSON database → `500`, because the request matches the XML `produces` route and `openXmlDatabase` throws `SirixUsageException` | `openapi.yaml` `headResource`: `Accept` selects the pipeline and defaults to JSON |
| 3 | `GET /{unknown-db}/{unknown-res}` → `500 "Internal server error"` | `openapi.yaml` `getResource`: `404` for an unknown database or resource |
| 4 | `POST /{db}/{res}?nodeId=N&insert=replace` and `POST …?nodeId=N` (no `insert`) on an **XML** resource → `500` | `openapi.yaml` `updateOrQueryResource`: XML supports `replace` and defaults to it when `insert` is omitted |
| 5 | `GET /{db}/{res}/diff` emits a `path` field inside `insert` diff entries | `openapi.yaml` `DiffOperation.insert` does not declare `path` |
| 6 | `GET /{unknown-db}` → `404` with an empty body | `REST-209`: every failure terminates with the `{"statusCode","message"}` envelope |
| 7 | `jn:parse` does not decode JSON escape sequences: `jn:parse('{"k": "he said \"hi\""}')` stores `he said \"hi\"`, and `jn:parse('{"k": "a\nb"}')` stores `a`, `\`, `n`, `b` rather than a newline | `jn:parse` parses JSON (RFC 8259 §7: `\"`, `\\`, `\n` and the rest are escape sequences) |
| 8 | A JSONiq string literal validates a backslash escape and then emits it verbatim: `"x\t"` is accepted and stores a backslash followed by `t`, `"C:\\tmp"` stores two backslashes, and `"C:\a"` is refused with `err:XPST0003: Illegal JSONPredefinedCharRef '\a'`. No literal spelling yields exactly one backslash | A validated escape should be decoded, or no escape should be recognised at all; validating and then not decoding leaves a value with no spelling |
| 9 | `delete json $doc[[$pos]]` → `500 {"statusCode":500,"message":"Internal server error"}`, for an in-range position of an existing array | `REST-209` forbids reporting a client error as `500`; deleting by array position is a documented JSONiq update |
| 10 | `replace json value of $i.(<expression>) with …` → `500`, while `delete json $i.(<expression>)` and a computed key in an object constructor both work | A computed key expression is valid wherever a member access is |
| 11 | `PUT /{db}/{res}?hashType=POSTORDER` → `201`; the served `openapi.yaml` still declares the `POSTORDER` enum member and `info.version: 1.0.0-alpha22` | `REST-216` decides `[NONE, ROLLING]`; `REST-101` requires the served version to identify the release |
