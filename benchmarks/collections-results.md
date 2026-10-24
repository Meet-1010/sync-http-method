# Collections

**Run at:** 2026-10-24T12:43:00.757Z on Node v26.8.1

A client holds a collection of 500 items (about 0.3 KB of JSON each) and reconnects after 20 items were added, 10 removed and 30 changed (two fields each). It does not know the new items' names, and must end with exactly the server's items (checked). The round trip is 40 ms. Requests one by one use HTTP/1.1 with 6 connections, or HTTP/2 with one. Times are the median of 3 runs; bytes are counted on the wire in both directions, headers included.

## Lab: minimal request headers, no compression

| Approach | HTTP | Requests | KB up | KB down | Time (ms) |
|---|---|---|---|---|---|
| REST: whole list | 1.1 | 1 | 0.1 | 130.4 | 87 |
| REST: index + conditional GETs | 1.1 | 511 | 53.8 | 85.7 | 3686 |
| REST: index + conditional GETs | 2 | 511 | 18.7 | 30.4 | 154 |
| Braid (model): index + GET with Parents per item | 1.1 | 511 | 51.4 | 95.7 | 3662 |
| Braid (model): index + GET with Parents per item | 2 | 511 | 18.9 | 30.2 | 159 |
| WebDAV sync-collection (model, RFC 6578) + GETs | 1.1 | 51 | 4.5 | 29.8 | 501 |
| WebDAV sync-collection (model, RFC 6578) + GETs | 2 | 51 | 1.7 | 23.6 | 132 |
| JMAP (model, RFC 8620): changes + get, one request | 1.1 | 1 | 0.4 | 14.0 | 84 |
| SYNC: collection naming versions (one baseline) | 1.1 | 1 | 0.2 | 11.1 | 88 |
| SYNC: collection listing names (a baseline per item held) | 1.1 | 1 | 10.9 | 11.4 | 86 |

## Realistic: bearer token + cookie + browser-style headers, gzip

| Approach | HTTP | Requests | KB up | KB down | Time (ms) |
|---|---|---|---|---|---|
| REST: whole list | 1.1 | 1 | 0.7 | 24.4 | 93 |
| REST: index + conditional GETs | 1.1 | 511 | 342.7 | 80.4 | 3659 |
| REST: index + conditional GETs | 2 | 511 | 130.2 | 25.1 | 157 |
| Braid (model): index + GET with Parents per item | 1.1 | 511 | 340.3 | 92.5 | 3657 |
| Braid (model): index + GET with Parents per item | 2 | 511 | 131.7 | 27.0 | 163 |
| WebDAV sync-collection (model, RFC 6578) + GETs | 1.1 | 51 | 33.3 | 21.6 | 501 |
| WebDAV sync-collection (model, RFC 6578) + GETs | 2 | 51 | 13.0 | 15.2 | 131 |
| JMAP (model, RFC 8620): changes + get, one request | 1.1 | 1 | 1.0 | 3.3 | 84 |
| SYNC: collection naming versions (one baseline) | 1.1 | 1 | 0.8 | 2.6 | 87 |
| SYNC: collection listing names (a baseline per item held) | 1.1 | 1 | 11.4 | 2.5 | 88 |

## How to read this

- JMAP and WebDAV sync-collection are modelled: the server builds their responses in the structure their RFCs define, from the same data. Both need the server to keep a log of changes per collection state; SYNC computes the changes from versions.
- JMAP returns whole objects for changed items; SYNC returns patches. WebDAV sync-collection returns names and entity tags only, so the changed items are fetched one by one.
- With a collection that names its members' versions, the SYNC request carries one version, as a JMAP state does; with a plain list of names, it carries the version of every item held.
- Braid is modelled with range patches per changed member (as in benchmarks/comparative.js); Braid has no collection mechanism, so the index is an ordinary resource.
