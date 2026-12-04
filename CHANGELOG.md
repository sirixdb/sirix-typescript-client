# Changelog

## 1.0.0

The first release that speaks the SirixDB 1.0 REST contract. Every requirement is
written down in [`spec/TSC-client.md`](spec/TSC-client.md) and mapped to a test.

### Breaking changes

- The pagination cursor is `startNodeKey`. `lastTopLevelNodeKey` is gone with no
  alias: a 1.0 server answers `400` and names `startNodeKey` in the message.
- `Database.getInfo()` returns `ResourceList` (`{resources: […]}`), the shape the
  route actually returns, instead of an array.
- `Sirix.deleteAll()` returns `void` and rejects on failure, instead of returning a
  boolean that could not be told apart from a successful empty delete.
- `Resource.read()` with a revision range returns `MultiRevisionEnvelope`, and a
  continuation page returns `RecordPage`; both were previously typed as the value.
- `Resource.getEtag()` resolves to `undefined` for a resource that stores no hashes,
  rather than the string `"undefined"`.
- `Client.history()` no longer takes a content type: the route serves JSON only.
- Every method returns a rejected promise on invalid input instead of throwing
  synchronously, so one `try`/`catch` around an `await` suffices.
- `hashType` has no client-side default and is sent only when the caller passes it.
  The server's own default stores no hashes, so a resource created without it issues
  no conditional-write token.
- The `fetch-ponyfill` dependency is gone; the client uses the platform `fetch` and
  `engines.node` is `>= 18`.
- `@xmldom/xmldom` moves to `^0.9.12`, and the stale `@types/xmldom` duplicate is
  dropped — the `0.9.x` line ships its own typings.
- `Resource.createBrowser()` takes `{onProgress, ...CreateResourceParams}` instead of
  three bare event callbacks, and returns a promise of the status. It previously
  returned nothing, ignored the creation parameters, and reported a failing status
  and a dropped connection through the same opaque callback.
- Bulk resource creation accepts only `hashType` and `useDeweyIDs` through
  `BulkCreateResourceParams`; commit fields and existence preconditions belong
  to single-resource creation.

### Fixed

- `JsonStore` preserves JSON serialization when constructing queries: Dates and
  custom `toJSON` values retain their representation, undefined properties are
  omitted, and sparse or undefined array slots remain null slots. The same value
  rules apply to reads, updates and delete criteria.

- Falsy parameter values were dropped from the query string, so `read({nodeId: 0})`
  read the whole resource and `prettyPrint: false` was silently omitted. `0`, `false`
  and `""` are values and are now sent; only `undefined` and `null` are left out.
- The metadata parameter was spelled `withMetadata`, which the server ignores, so
  metadata was never actually requested. It is `withMetaData`.
- A header built from an absent value could be sent as the literal text
  `undefined`, which the server rejects with `400`.
- `JsonStore` escaped values with JSON's rules (`\"`). A JSONiq string literal
  escapes by doubling the delimiter, so every value containing a quote was stored
  corrupted — accepted by the server, wrong on the way back.
- `JsonStore` embedded values through `jn:parse`, which does not decode JSON escape
  sequences on a 1.0 server: a newline was stored as a backslash followed by `n`.
  Values are now built as JSONiq constructors, with characters no literal can carry
  spliced in as `codepoints-to-string(n)`. XML-invalid code points are rejected
  in keys and values before sending a request.
- `JsonStore` joined multiple updating expressions with a newline, which left two
  top-level XQuery expressions and was answered `400 err:XPST0003`. They now form
  one comma-separated sequence, so multi-document inserts and multi-field updates
  work at all.
- `JsonStore.deleteRecords()` deleted by array position, which the server answers
  with `500`. It deletes the bound item instead.
- `JsonStore` finders now strip the `{revisionNumber, revisionTimestamp, revision}`
  annotation the server adds to documents from a versioned resource, so they return
  documents rather than wrappers.
- `Resource.diff()` sent `Date`s straight to a route that accepts integers only. It
  resolves each date through the history to the newest revision at or before that
  instant, and rejects a date no revision precedes.
- The token refresh timer was armed with `NaN` when the server returned a token
  without `expires_in` — as a server with authentication disabled does — which
  scheduled an immediate, endless refresh loop. No timer is armed without a usable
  lifetime, and a token without a `refresh_token` re-authenticates instead.
- `JsonStore.historyEmbed()` compared revisions with
  `sdb:hash($h[$pos - 1])`, which at the first iteration is `sdb:hash(())`: the
  server requires exactly one item and answers `400 err:XPTY0004`, so the call
  failed for every resource, hashed or not. Both node-history forms now compare
  with `deep-equal`, which is defined on an empty sequence.
- `shutdown()` cleared the pending refresh timer but a refresh already in flight
  armed a new one when its response arrived, so the client kept a Node process
  alive after the caller had stopped it. `shutdown()` now sticks, and the timer is
  unreferenced where the platform allows it, so a forgotten `shutdown()` cannot
  hang a program on its own.
- `Resource.createBrowser()` could not be awaited and discarded the server's answer,
  so a browser upload that failed a precondition looked the same as one that
  succeeded. It now resolves with `201`/`200` and rejects with `ServerError` or
  `SirixClientError`, and in a runtime without `XMLHttpRequest` it rejects with a
  clear message instead of throwing `ReferenceError`.
- `ServerError` did not extend `Error`: it had no stack and `instanceof Error` was
  false. It extends `Error`, carries `status`, `errorType` and `body`, and exposes
  the server's own message.

### Added

- `Resource.revert()`, `Resource.pathSummary()`, `Resource.history()` selectors
  (`revisions`, `startRevision`, `endRevision`).
- `Database.createResources()` for multipart bulk create.
- `Sirix.health()`, `Sirix.metrics()`, `Sirix.openapi()` and `Sirix.logout()`.
- `createOnly` / `replaceOnly` on resource creation, sending `If-None-Match: *` and
  `If-Match: *`.
- Query result windows (`startResultSeqIndex`, `endResultSeqIndex`) and query plans
  (`plan`, `planStage`).
- Serialization parameters `maxChildren`, `numberOfNodes`, `prettyPrint`, `maxLevel`.
- `SirixClientError` for a request the client refuses to send, and
  `ServerErrorType` covering every status the contract documents.
- Types for the real response shapes: `RecordPage`, `MultiRevisionEnvelope`,
  `QueryResult`, `QueryResultWithPlan`, `ResourceList`, `PathSummary`, `Commit`,
  `RevertResult`, and the fused `OBJECT_NAMED_*` node kinds.

### Testing and delivery

- Contract tests run against an in-process server that enforces the REST contract
  and records every request, so a drift in what the client sends fails a test.
- A live suite runs the same requirements against a real SirixDB server, gated on
  `SIRIX_URI`; CI runs it against a `sirixdb/sirix` service container. It is what
  caught the `jn:parse` corruption and the `historyEmbed` failure, neither of which
  any assertion on a request's shape could have found.
- Every generated query is pinned in full rather than by fragment, so a dropped
  clause fails a test; and a differential test harvests every parameter name the
  client can emit and looks each one up in the `openapi.yaml` a live server serves.
- Mutation testing over `src/` is a required CI job, and every survivor was read
  rather than only counted: that is what found four pieces of dead code, nine tests
  that passed for the wrong reason, and a fixture that would have rejected a
  conditional-write token the server itself had just issued.
- CI runs on `pull_request` as well as `push`, across Node 18, 20 and 22, and
  type-checks, builds, tests, audits the runtime dependencies and runs mutation
  testing. The dead `.travis.yml` is removed.
- Publishing is triggered by a published release, not by a push to the default
  branch, and checks that the tag and `package.json` agree.

## 0.3.0 and earlier

See the git history.
