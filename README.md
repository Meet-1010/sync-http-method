# SYNC: Consistent, Cacheable Synchronization of Many HTTP Resources

A client that holds copies of many resources keeps them in sync with **one request**: it states the version it holds of each, and gets an **independent result per resource**: a patch, "unchanged", or the full representation. It can keep receiving the changes as they happen, change several resources **atomically**, and do all of it through an **ordinary CDN**.

```
Client: "I hold /users at v42, /doc.md at [alice-17, bob-9], and nothing for /logo.png."
Server: "/users: patch.  /doc.md: splice.  /logo.png: here it is."
```

SYNC is a request format for the standard HTTP **QUERY** method ([RFC 10008](https://www.rfc-editor.org/rfc/rfc10008)), with a companion format for POST, so it works with existing servers, browsers and intermediaries. Specification: [`spec/SYNC-method-draft.md`](spec/SYNC-method-draft.md), posted to the IETF as [draft-chauhan-http-sync](https://datatracker.ietf.org/doc/draft-chauhan-http-sync/). Paper: [doi:10.5281/zenodo.24889807](https://doi.org/10.5281/zenodo.24889807).

## What it solves, measured

Keeping many resources in sync one request at a time costs overhead, shows clients states that never existed, piles load on the origin when clients reconnect together, leaves related writes half done, and loses or retries concurrent edits. Every claim below comes from a benchmark in [`benchmarks/`](benchmarks/README.md) that runs the real alternatives (braid-http 1.5, braid-text 0.6.6, the Mercure hub) or faithful models of them (JMAP, WebDAV sync, Braid over HTTP/2) over real sockets with a 40 ms round trip, and checks every client's final state. (KB are 1024 bytes.)

**1. One request instead of one per resource.** Catching up 100 resources ([full results](benchmarks/comparative-results.md)):

| | SYNC | SYNC over HTTP/2 | Mercure hub 1.1 | Braid model over HTTP/2 | braid-http 1.5 |
|---|---|---|---|---|---|
| After 1 round of change, minimal headers | **11.9 KB** | **11.9 KB** | 17.2 KB | 13.6 KB | 58.9 KB |
| After 25 rounds, minimal headers | **308.9 KB** | 309.2 KB | 401.3 KB | 310.1 KB | 469.6 KB |
| After 1 round, realistic headers and gzip | 4.3 KB | **4.0 KB** | 18.7 KB | 35.5 KB | 108.5 KB |

From 10 resources up, SYNC is the smallest or tied in every cell of the comparison; for a single resource a per-resource request is 0.1 to 0.2 KB smaller.

**2. Never a state that never existed.** A writer commits a transaction every 5 ms that changes three resources together; clients read them 300 times ([full results](benchmarks/consistency-results.md)):

| With realistic network and database timing | Reads that never existed on the server | Median time |
|---|---|---|
| GET, three requests in parallel | 82.7% | 58 ms |
| Braid (braid-http), three requests in parallel | 80.3% | 59 ms |
| **SYNC, `"consistent": true`** | **0%** (95% CI 0 to 1.3%) | **57 ms** |

**3. Reconnect storms served by the CDN.** 100 or 500 clients reconnect at once through a shared cache (nginx). Each response names a **next URI**, the client's next catch-up as a plain GET, which every client in the same state shares ([100 clients](benchmarks/storm-results.md), [500](benchmarks/storm-results-k500.md)):

| Every client was current before the outage | Origin requests | Origin bytes | Requests per client | Per-client time p50 |
|---|---|---|---|---|
| **SYNC, next URI, 100 clients** | **1** | **40 KB** | **1** | **84 ms** |
| **SYNC, next URI, 500 clients** | **1** | **40 KB** | **1** | **84 ms** |
| Braid, made cacheable (`Vary: Parents`), 100 clients | 50 | 66 KB | 50 | 464 ms |
| GET (full), cacheable, 100 clients | 50 | 1046 KB | 50 | 399 ms |
| Mercure hub, 500 clients | 500 | 22019 KB | 1 | 89 ms |

**4. Live updates, whole transactions.** 100 clients keep 50 resources current while the server commits 10 transactions (medians of 3 runs, [full results](benchmarks/live-results.md)):

| | Origin bytes | Origin CPU | Whole transaction received, p50 | Views that never existed |
|---|---|---|---|---|
| **SYNC watch** | 8.0 MB | **102 ms** | **36 ms** | **0%** |
| **SYNC watch, links through a CDN** | **0.29 MB** | 124 ms | 87 ms | **0%** |
| Mercure, one event per transaction | 7.9 MB | 107 ms | 39 ms | 0% |
| Mercure, one event per resource | 8.7 MB | 256 ms | 73 ms | 91.6% |
| braid-http subscriptions | 20.2 MB | 800 ms | 156 ms | 91.6% |

When each client watches 10 of the 50 resources, SYNC sends 1.6 MB and delivers in 34 ms; keeping transactions whole with Mercure means sending every subscriber the whole transaction, 7.4 MB, including changes to resources it does not watch.

**5. Atomic writes.** ([full results](benchmarks/writes-results.md))

| 10 writers, transfers between 20 accounts | Transfers per second | Reads that saw a wrong total | Debits undone |
|---|---|---|---|
| **SYNC, one atomic write** | **41.6** | **0%** | **0** |
| HTTP, two PUTs with If-Match | 22.9 | 91.7% | 120 |

| 10 writers, edits to one document | Edits per second | Retries | Edits lost | Bytes |
|---|---|---|---|---|
| **SYNC, `"merge": "always"`** | **154.0** | **0** | **0** | **186 KB** |
| SYNC, `"merge": true` | 148.8 | 1 | 0 | 191 KB |
| HTTP, If-Match | 11.1 | 900 | 0 | 6240 KB |
| HTTP, last writer wins | 112.4 | 0 | 180 of 200 | 1030 KB |

**6. Collaborative editing, against a CRDT.** 10 or 20 editors type into one document at once, each seeing the others live; against braid-text 0.6.6 (Braid's simpleton client and diamond-types server), medians of 3 runs ([full results](benchmarks/collab-results.md)):

| 20 editors | Edits lost / duplicated | Edit visible to the others, p50 | KB up / down | Server CPU | Kept by server |
|---|---|---|---|---|---|
| **SYNC** | **0 / 0** | **46 ms** | **300 / 1721** | **893 ms** | **6.9 KB** |
| braid-text | 0 / 0 | 2113 ms | 332 / 2676 | 1960 ms | 15.0 KB |

With 10 editors: 47 ms against 1835 ms, 146 / 493 KB against 164 / 758 KB, 834 ms against 1211 ms of server CPU.

**7. Collections, without knowing the names.** A client reconnects to 500 items after 20 were added, 10 removed and 30 changed ([full results](benchmarks/collections-results.md)):

| Minimal headers, no compression | Requests | KB up | KB down |
|---|---|---|---|
| **SYNC, collection naming its members' versions** | **1** | **0.2** | **11.1** |
| JMAP (model): changes and get in one request | 1 | 0.4 | 14.0 |
| WebDAV sync-collection (model), HTTP/2 | 51 | 1.7 | 23.6 |
| Braid (model), HTTP/2 | 511 | 18.9 | 30.2 |
| REST, index and conditional GETs, HTTP/2 | 511 | 18.7 | 30.4 |

**And it is general.** Any media type: JSON (JSON Patch or JSON Merge Patch, whichever is smaller), text and binary (a splice format, with scattered binary changes found by content-defined chunking), with a JSON or `multipart/mixed` result. Versions can be sets of identifiers, as in Braid, so histories that merge are supported.

### Where others still do better

- For a single resource, a per-resource request (Braid, a conditional GET) is 0.1 to 0.2 KB smaller than a SYNC request; SYNC pays for itself from a few resources up.
- When every client watches a different subset of resources, the Mercure hub (Go) uses less CPU than this Node server (95 ms against 169 ms in the benchmark): it sends every subscriber the same whole transaction, 4.7 times the bytes, while SYNC computes each client's event.
- With clients in five different states, cacheable Braid sends slightly fewer bytes from the origin than SYNC's next URIs (99 KB against 132 KB); with links, SYNC sends 93 KB and 65 requests against Braid's 97.
- braid-text's CRDT merges without a server, peer to peer; SYNC merges at the server, following the edits each version was made with.
- With links, live updates take one extra round trip (87 ms against 36 ms) in exchange for 28 times less origin traffic.
- In the collections benchmark SYNC's response takes 4 ms longer than the JMAP model's (88 ms against 84 ms): the server computes patches where JMAP sends whole objects.

## Where SYNC fits

| Effort | What it does | How SYNC relates |
|---|---|---|
| **Braid-HTTP** | Per-resource `GET` with `Parents`, subscriptions, `PUT`, version DAGs, merge types | SYNC adopts Braid's versions and adds what is missing across resources: one request, consistent snapshots, one stream for many resources with transactions whole, atomic multi-resource writes with merging, collections, and catch-up that caches share. |
| **Mercure** | Publish/subscribe hub over SSE | SYNC needs no hub, resumes with the net change instead of replaying events, keeps transactions whole without sending clients changes they do not watch, and evaluates access per event. |
| **Events Query** | `QUERY` with a notification stream for one resource | SYNC covers many resources, resumption, and writes. |
| **JMAP** (RFC 8620) | `/changes` and `/get` within its own object model | SYNC works for any resources identified by URI, with patches instead of whole objects, and a collection that names its members' versions gives JMAP's one-state catch-up. |
| **WebDAV sync** (RFC 6578) | Sync token for one collection, names only | SYNC returns the content with the names, in one request, and caches can serve it. |

## Install

```bash
npm install sync-http-method
```

### Client (browsers and Node 18+, built on `fetch`)

```js
const { createSyncClient } = require('sync-http-method');

const client = createSyncClient('https://api.example.com/sync', {
  next: true,       // catch up through cacheable next URIs
  links: true,      // large updates as cacheable links
});

// Catch up (one request; later calls download only what changed)
const { values, changed } = await client.sync(['/users', '/posts', '/doc.md'], { consistent: true });

// Keep current: one stream, changes made together arrive together
const watch = client.watch(['/users', '/posts'], { consistent: true, onChange: ({ values, changed }) => render(values) });

// A collection: its members come with it, including ones the client has never heard of,
// and the client drops members that leave
await client.sync(['/todos/'], { expand: ['/todos/'] });
client.watch(['/todos/'], { expand: ['/todos/'], onChange: render });

// Change several resources atomically. merge: true merges edits from an older version
// that touch different parts; merge: 'always' merges every concurrent edit and never conflicts
await client.write({ '/doc.md': { value: newText }, '/todos': { value: todos } }, { merge: 'always' });

// Every intermediate version, not only the net change (audit logs, undo)
const { history } = await createSyncClient(url, { history: true }).sync(['/ledger']);

// Save and resume (with patches, and with the next URI)
localStorage.setItem('sync', JSON.stringify(client));
```

The client sends QUERY and falls back to POST where QUERY is not supported, tracks versions, refuses patches that do not start from what it holds, follows redirects and links, reconnects watches with the versions it holds, and recovers on its own when a version, a link or a next URI has expired. It asks for compact results without entries for unchanged resources, and names itself to the server (`peer`) so that its own changes are not streamed back to it. `write` sends the smallest patch from the version it holds and retries safely with an `Idempotency-Key`. Tested in Node and Chromium.

### Server (any Node HTTP server; Express included)

```js
const { syncHandler } = require('sync-http-method/server');

app.use(syncHandler({
  store: {
    // { version, type?, data } or null; context = { method, target, headers } for per-resource access control
    async getCurrent(resource, context) { /* ... */ },
    async getVersion(resource, version, context) { /* ... */ },  // null when no longer kept
    async versionsAfter(resource, version, context) { /* ... */ }, // optional: the versions since, for "history" and merging
    async snapshot(context) { /* ... */ },          // optional: a read view at one instant ("consistent")
    subscribe(listener) { /* ... */ },              // optional: listener(changedResources); enables watching
    async write(changes, context) { /* ... */ },    // optional: atomic conditional write; enables changes
  },
  links: {
    secret: process.env.SYNC_LINK_SECRET,         // 32+ characters, the same on every server
    path: '/sync/u',                              // links, shared results and next URIs live here
    cacheControl: 'public, max-age=31536000, immutable',  // only for data that is the same for everyone
  },
  cacheControl: 'public, max-age=5',              // current results (QUERY and next URIs); default no-store
}));
```

`createMemoryStore()` implements all of them (with atomic `commit()` and `remove()`), and keeps older text and binary versions as differences, so keeping many versions costs little more than the changes. URIs for links, shared results and next URIs are encrypted and authenticated, reveal no resource names or versions, and are evaluated for each requester. The server computes each distinct update once, and encodes each watch event once for all watchers in the same state with the same credentials. TypeScript definitions are included.

## The formats in brief

Read (QUERY, `application/sync-baseline+json`):

```json
{ "baselines": { "/users": "a4f2", "/doc.md": ["alice-17", "bob-9"], "/config": null },
  "accept": ["application/merge-patch+json", "application/sync-splice+json"],
  "consistent": true, "next": true }
```

Result (`application/sync-result+json`, or `multipart/mixed`):

```json
{ "results": {
    "/users":  { "status": 200, "from": "a4f2", "to": "c93b", "format": "application/merge-patch+json", "data": { "1": { "email": "new@example.com" } } },
    "/doc.md": { "status": 200, "from": ["alice-17", "bob-9"], "to": "alice-18", "format": "application/sync-splice+json",
                 "data": { "unit": "codepoint", "splices": [[120, 4, "SYNC"]] } },
    "/config": { "status": 304, "to": "5d0e" } } }
```

- Per-resource status: `200` update, `304` unchanged, `404` absent or not readable, `409` unknown version (only with `"recover": false`).
- `"watch": true` with `Accept: text/event-stream` turns the response into a stream of result documents; `"peer"` keeps a client's own changes out of its stream.
- `"redirect": true` allows `303 See Other` to a shared result; `"next": true` adds `Sync-Next`; `"links": true` allows links.
- `"expand": ["/todos/"]` adds the members of a collection that the client does not have; a collection that names its members' versions is one baseline for all of them.
- `"unchanged": false` leaves out results for resources that did not change; `"compact": true` leaves out `"status": 200` and implied patch formats; `"history": true` returns every intermediate version.
- Write (POST, `application/sync-changes+json`): `{ "changes": { "/doc.md": { "base": "v7", "format": "...", "data": ... } }, "merge": "always" }`; all or nothing, with a status per resource (`412` stale base, `409` conflict, `424` not applied because another change failed). `"merge": true` merges changes to different parts; `"merge": "always"` merges every concurrent change, following the edits each version was made with.

## This repository

```bash
npm install
npm test                    # 270 tests
npm run demo                # end-to-end demo
npm run bench               # one client: bytes, requests, time vs GET, Braid, Mercure
npm run bench:consistency   # torn reads
npm run bench:storm         # reconnect storms through nginx (needs Docker)
npm run bench:live          # live updates through Varnish (needs Docker)
npm run bench:writes        # concurrent writes
npm run bench:collab        # collaborative editing vs braid-text
npm run bench:collections   # collections vs REST, Braid, WebDAV sync, JMAP
```

```
server/src/
  package.js        # public server API (sync-http-method/server)
  handler.js        # syncHandler: reads, watches, writes, links, shared results, next URIs
  sync-handler.js   # request validation, negotiation, redirects, next URIs, content coding
  sync-core.js      # per-resource planning and updates, update reuse
  writes.js         # atomic changes: validation, preconditions, merging, all or nothing
  rebase.js         # merging concurrent changes: conservative (JSON paths, splice ranges) and always (along recorded edits)
  encode.js         # JSON and multipart result formats, Accept negotiation
  links.js          # opaque, authenticated URIs
  versions.js       # versions as sets of identifiers
  version-store.js  # in-memory store: snapshots, atomic commits and writes, notifications
  create-server.js  # experimental: the dedicated SYNC method over raw TCP
client/src/
  fetch-client.js   # createSyncClient (sync, watch, write), syncFetch, syncFetchNext
  apply.js          # applies results; refuses patches that do not match the held version
  multipart.js      # multipart/mixed parser
shared/             # media types, patch formats and the choice of the smallest update (server and client)
benchmarks/         # comparative, consistency, storm, live, writes, collaborative editing and collections benchmarks
spec/               # Internet-Draft (Markdown, and RFC XML via spec/tools/md2rfcxml.py) and security analysis
paper/              # paper source
```

The repository keeps the original dedicated `SYNC` method for comparison (`createSyncServer`, client transport `'method'`). Node's HTTP parser rejects unknown methods, so serving it needs a raw TCP front; that cost is one reason the design moved to QUERY ([spec, Appendix A](spec/SYNC-method-draft.md)).

## Status

- Spec: [`spec/SYNC-method-draft.md`](spec/SYNC-method-draft.md) (draft-chauhan-http-sync-00; changes in Appendix B), and as an Internet-Draft in [XML](spec/draft-chauhan-http-sync-00.xml), [text](spec/draft-chauhan-http-sync-00.txt) and [HTML](spec/draft-chauhan-http-sync-00.html), built with `python3 spec/tools/md2rfcxml.py spec/SYNC-method-draft.md spec/draft-chauhan-http-sync-00.xml && xml2rfc --v3 --text --html spec/draft-chauhan-http-sync-00.xml`
- Security analysis: [`spec/SECURITY-ANALYSIS.md`](spec/SECURITY-ANALYSIS.md)
- Package: [`sync-http-method`](https://www.npmjs.com/package/sync-http-method) on npm
- Discussion: IETF HTTP working group list

## License

MIT. See [LICENSE](LICENSE).
