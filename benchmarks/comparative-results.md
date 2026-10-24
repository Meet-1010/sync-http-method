# SYNC vs GET, Braid, and Mercure: catch-up benchmark

**Run at:** 2026-10-24T12:36:35.223Z on Node v26.8.1

## What is measured

A client holds N resources (100 items each, about 20 KB as JSON) at round 0. The server has advanced L rounds. Each round, about 20% of resources change (at least one), and each changed resource has 3 of its 100 items modified. The client must bring all N resources current and its reconstructed state is checked against the server's (any mismatch aborts the run).

- **Bytes** are measured at a TCP proxy between client and server and include HTTP/2 framing and all headers, both directions. TCP and TLS handshakes are not included; the connection counts at the end of each section show where they would add cost.
- **Time** is wall clock with the proxy adding a 40 ms RTT and one RTT for each new TCP connection. It models latency, not bandwidth or server load. Median of 3 runs. Connections are cold, as when an app resumes.
- All delta protocols except real Braid use the same update generator: the smaller of a JSON Patch and a JSON Merge Patch, or the full document when neither is smaller (SYNC's rule). Differences between them therefore come from protocol framing, request count, and coalescing, not from the diff algorithm. Real Braid uses its own range patches.

## Protocols

- **GET (full)**: N plain GETs, HTTP/1.1, pool of 6 keep-alive connections.
- **GET + ETag**: as above with `If-None-Match`; unchanged resources return 304.
- **Braid model H1 / H2**: my minimal model of draft-toomim-httpbis-braid-http-04 (per-resource `GET` with `Parents`, an update or 304). H2 is cleartext HTTP/2 with all N requests on one connection.
- **Braid real**: the `braid-http` library v1.5.1 (`braidify` on the server, its `fetch` on the client), one `GET` with `Parents` per resource. Its Node client uses undici over HTTP/1.1 here (cleartext rules out HTTP/2 negotiation), so requests run on parallel connections.
- **Braid real mux**: the same library with subscriptions and its Multiplexing v1.0 extension forced on: one `POST` creates a multiplexer, then one `GET` per resource, with all responses carried on the multiplexer stream. The client stops once each resource is caught up (`Current-Version` or the first update).
- **Braid real, patch format**: Braid range patches (`unit: json`, a JSON Pointer range per changed item, as in draft-toomim-httpbis-range-patch-00), with the same "snapshot if smaller" rule. braid-http does not compress responses.
- **Mercure model**: my minimal model of draft-dunglas-mercure-08 (one SSE request, `Last-Event-ID`, replay of every intermediate event), not compressed.
- **Mercure real**: the Mercure.rocks hub (Docker image `dunglas/mercure`, v1.1.0, default bolt history). The history is published to the hub before measurement; the client subscribes with N `match` parameters and `Last-Event-ID`, and disconnects after receiving the expected number of events (a real subscriber would stay connected). In the realistic profile the client sends a real RFC 9068 subscriber token. The hub's default configuration does not compress responses.
- **SYNC**: this repository's `syncHandler` on an ordinary Node HTTP server and its client, sending one `QUERY` (RFC 10008) with N baselines, `"unchanged": false` and `"compact": true`, as `SyncClient` does by default (and no accept list: the default one names the formats used).
- **SYNC H2**: the same request and handler over cleartext HTTP/2 (one connection, compressed headers), the counterpart of the Braid H2 model.

## Caveats

- "Model" columns are minimal re-implementations written for this benchmark; "real" columns run the projects' own software. Real Braid patch semantics on the client (applying `json` range patches) are application code written for this benchmark, as the library leaves them to the application.
- Braid's Node client cannot use HTTP/2 over cleartext, so "Braid real" is measured over HTTP/1.1 only; "Braid model H2" is the HTTP/2 estimate.
- Every run is a single cold exchange on fresh connections, so connection reuse (which the SYNC server now supports) is not exercised.
- Only the catch-up exchange is measured. Braid and Mercure also provide live push, which SYNC does not.
- In the realistic profile the "real" Braid and Mercure columns run with their default configuration, which does not compress responses, while the model columns and SYNC use gzip. Part of the realistic-profile gap to the real software is therefore compression defaults, not protocol design; the model columns are the compression-fair comparison.
- Braid's range patches replace whole items, while JSON Patch (used by SYNC and the models) emits one operation per changed field. With many accumulated changes this makes "Braid real" smaller in the lab profile. That is a patch-format difference, and SYNC could negotiate an equivalent format.
- Mercure's replay is history, not state: the client receives every intermediate patch. That is a feature when history matters and a cost when it does not.

## Lab: minimal request headers, no compression

### Total wire bytes (KB, both directions)

| N | L | changed | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 1 | 20.9 | 21.0 | 0.9 | 0.9 | 1.4 | 3.4 | 1.0 | 1.5 | 1.0 | 1.0 |
| 1 | 5 | 1 | 21.0 | 21.0 | 3.3 | 3.3 | 4.7 | 8.7 | 3.7 | 4.3 | 3.5 | 3.4 |
| 1 | 25 | 1 | 21.1 | 21.1 | 11.8 | 11.7 | 16.2 | 27.1 | 17.4 | 18.8 | 11.9 | 11.9 |
| 10 | 1 | 3 | 209.4 | 64.4 | 4.2 | 2.5 | 7.2 | 15.7 | 2.5 | 3.4 | 2.5 | 2.4 |
| 10 | 5 | 8 | 209.5 | 168.3 | 11.9 | 9.9 | 17.6 | 33.6 | 10.8 | 12.1 | 9.9 | 9.9 |
| 10 | 25 | 10 | 209.6 | 210.0 | 41.3 | 39.2 | 57.9 | 98.4 | 49.9 | 53.3 | 39.2 | 39.2 |
| 50 | 1 | 12 | 1047.2 | 259.8 | 19.1 | 9.4 | 33.1 | 70.4 | 9.2 | 11.8 | 8.7 | 8.6 |
| 50 | 5 | 41 | 1047.4 | 862.1 | 49.9 | 38.6 | 74.9 | 144.5 | 42.3 | 46.6 | 38.2 | 38.2 |
| 50 | 25 | 50 | 1048.9 | 1050.5 | 174.0 | 162.3 | 244.6 | 416.9 | 197.3 | 209.5 | 161.8 | 162.0 |
| 100 | 1 | 16 | 2094.5 | 353.5 | 32.8 | 13.6 | 58.9 | 126.4 | 12.8 | 17.2 | 11.9 | 11.9 |
| 100 | 5 | 69 | 2094.8 | 1454.3 | 89.9 | 67.6 | 136.3 | 263.4 | 73.6 | 81.2 | 66.6 | 66.6 |
| 100 | 25 | 100 | 2096.5 | 2099.7 | 333.5 | 310.1 | 469.6 | 802.3 | 378.1 | 401.3 | 308.9 | 309.2 |

### Bytes as a fraction of GET (full)

| N | L | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 100.2% | 4.2% | 4.2% | 6.5% | 16.2% | 4.6% | 6.9% | 5.0% | 4.7% |
| 1 | 5 | 100.2% | 15.7% | 15.6% | 22.2% | 41.2% | 17.7% | 20.7% | 16.5% | 16.2% |
| 1 | 25 | 100.2% | 55.8% | 55.8% | 77.1% | 128.6% | 82.9% | 89.4% | 56.6% | 56.3% |
| 10 | 1 | 30.8% | 2.0% | 1.2% | 3.4% | 7.5% | 1.2% | 1.6% | 1.2% | 1.1% |
| 10 | 5 | 80.3% | 5.7% | 4.7% | 8.4% | 16.0% | 5.1% | 5.8% | 4.7% | 4.7% |
| 10 | 25 | 100.2% | 19.7% | 18.7% | 27.6% | 46.9% | 23.8% | 25.4% | 18.7% | 18.7% |
| 50 | 1 | 24.8% | 1.8% | 0.9% | 3.2% | 6.7% | 0.9% | 1.1% | 0.8% | 0.8% |
| 50 | 5 | 82.3% | 4.8% | 3.7% | 7.2% | 13.8% | 4.0% | 4.4% | 3.6% | 3.6% |
| 50 | 25 | 100.2% | 16.6% | 15.5% | 23.3% | 39.7% | 18.8% | 20.0% | 15.4% | 15.4% |
| 100 | 1 | 16.9% | 1.6% | 0.6% | 2.8% | 6.0% | 0.6% | 0.8% | 0.6% | 0.6% |
| 100 | 5 | 69.4% | 4.3% | 3.2% | 6.5% | 12.6% | 3.5% | 3.9% | 3.2% | 3.2% |
| 100 | 25 | 100.2% | 15.9% | 14.8% | 22.4% | 38.3% | 18.0% | 19.1% | 14.7% | 14.7% |

### Wall time (ms, simulated 40 ms RTT)

| N | L | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 83 | 83 | 83 | 85 | 86 | 91 | 83 | 87 | 83 | 85 |
| 1 | 5 | 83 | 84 | 84 | 85 | 87 | 92 | 83 | 86 | 82 | 82 |
| 1 | 25 | 82 | 83 | 83 | 85 | 88 | 95 | 83 | 93 | 83 | 84 |
| 10 | 1 | 132 | 131 | 130 | 87 | 94 | 100 | 86 | 89 | 85 | 85 |
| 10 | 5 | 125 | 128 | 129 | 89 | 95 | 105 | 85 | 93 | 83 | 84 |
| 10 | 25 | 128 | 129 | 132 | 88 | 96 | 108 | 86 | 96 | 86 | 87 |
| 50 | 1 | 434 | 431 | 423 | 96 | 110 | 121 | 83 | 84 | 83 | 84 |
| 50 | 5 | 416 | 409 | 407 | 87 | 95 | 104 | 83 | 88 | 90 | 92 |
| 50 | 25 | 435 | 436 | 436 | 223 | 116 | 153 | 93 | 127 | 94 | 174 |
| 100 | 1 | 785 | 744 | 747 | 100 | 111 | 116 | 88 | 88 | 87 | 91 |
| 100 | 5 | 778 | 779 | 784 | 110 | 119 | 138 | 99 | 132 | 97 | 135 |
| 100 | 25 | 778 | 781 | 792 | 438 | 129 | 180 | 112 | 177 | 102 | 264 |

### Requests / TCP connections opened

Connections matter because the byte counts above exclude TCP and TLS handshakes; under TLS each new connection adds a handshake of several kilobytes.

| N | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 2 / 2 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 10 | 10 / 6 | 10 / 6 | 10 / 6 | 10 / 1 | 10 / 10 | 11 / 11 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 50 | 50 / 6 | 50 / 6 | 50 / 6 | 50 / 1 | 50 / 50 | 51 / 51 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 100 | 100 / 6 | 100 / 6 | 100 / 6 | 100 / 1 | 100 / 100 | 101 / 101 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |

## Realistic: bearer token + cookie + browser-style headers, gzip

### Total wire bytes (KB, both directions)

| N | L | changed | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 1 | 5.3 | 5.4 | 1.5 | 1.3 | 1.8 | 3.9 | 1.5 | 2.3 | 1.6 | 1.4 |
| 1 | 5 | 1 | 5.4 | 5.4 | 1.8 | 1.6 | 5.1 | 9.1 | 4.3 | 5.2 | 1.9 | 1.7 |
| 1 | 25 | 1 | 5.6 | 5.6 | 3.7 | 3.5 | 16.7 | 27.6 | 18.0 | 19.7 | 3.8 | 3.6 |
| 10 | 1 | 3 | 53.3 | 21.6 | 9.9 | 4.8 | 12.1 | 20.6 | 3.0 | 4.2 | 1.7 | 1.5 |
| 10 | 5 | 8 | 53.5 | 44.6 | 13.3 | 7.7 | 22.6 | 38.6 | 11.3 | 13.0 | 3.3 | 3.1 |
| 10 | 25 | 10 | 54.1 | 54.4 | 20.2 | 14.4 | 62.9 | 103.3 | 50.5 | 54.2 | 9.0 | 8.8 |
| 50 | 1 | 12 | 266.5 | 94.0 | 47.4 | 20.4 | 57.9 | 95.2 | 9.8 | 12.9 | 3.3 | 3.1 |
| 50 | 5 | 41 | 267.1 | 227.5 | 66.9 | 37.7 | 99.7 | 169.3 | 42.9 | 47.7 | 8.3 | 8.0 |
| 50 | 25 | 50 | 269.8 | 271.4 | 93.8 | 62.7 | 269.3 | 441.6 | 197.8 | 210.6 | 30.5 | 30.3 |
| 100 | 1 | 16 | 532.9 | 151.3 | 89.4 | 35.5 | 108.5 | 175.9 | 13.4 | 18.7 | 4.3 | 4.0 |
| 100 | 5 | 69 | 534.0 | 395.2 | 124.3 | 66.3 | 185.8 | 312.9 | 74.2 | 82.7 | 12.7 | 12.4 |
| 100 | 25 | 100 | 539.5 | 542.7 | 185.6 | 123.0 | 519.1 | 851.8 | 378.6 | 402.7 | 56.0 | 55.8 |

### Bytes as a fraction of GET (full)

| N | L | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 100.6% | 27.3% | 23.8% | 34.7% | 73.0% | 28.2% | 42.9% | 30.1% | 25.8% |
| 1 | 5 | 100.6% | 33.5% | 29.6% | 95.6% | 169.8% | 78.9% | 96.3% | 35.8% | 31.2% |
| 1 | 25 | 100.6% | 66.2% | 62.3% | 300.9% | 496.2% | 323.7% | 353.7% | 68.5% | 64.0% |
| 10 | 1 | 40.4% | 18.6% | 9.0% | 22.8% | 38.7% | 5.7% | 8.0% | 3.3% | 2.8% |
| 10 | 5 | 83.5% | 24.8% | 14.4% | 42.3% | 72.2% | 21.2% | 24.3% | 6.2% | 5.7% |
| 10 | 25 | 100.6% | 37.4% | 26.6% | 116.2% | 190.9% | 93.3% | 100.2% | 16.7% | 16.3% |
| 50 | 1 | 35.3% | 17.8% | 7.7% | 21.7% | 35.7% | 3.7% | 4.8% | 1.2% | 1.1% |
| 50 | 5 | 85.2% | 25.0% | 14.1% | 37.3% | 63.4% | 16.1% | 17.9% | 3.1% | 3.0% |
| 50 | 25 | 100.6% | 34.8% | 23.2% | 99.8% | 163.7% | 73.3% | 78.1% | 11.3% | 11.2% |
| 100 | 1 | 28.4% | 16.8% | 6.7% | 20.4% | 33.0% | 2.5% | 3.5% | 0.8% | 0.8% |
| 100 | 5 | 74.0% | 23.3% | 12.4% | 34.8% | 58.6% | 13.9% | 15.5% | 2.4% | 2.3% |
| 100 | 25 | 100.6% | 34.4% | 22.8% | 96.2% | 157.9% | 70.2% | 74.6% | 10.4% | 10.3% |

### Wall time (ms, simulated 40 ms RTT)

| N | L | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 84 | 84 | 83 | 83 | 84 | 86 | 81 | 85 | 82 | 81 |
| 1 | 5 | 82 | 82 | 81 | 84 | 83 | 87 | 81 | 83 | 82 | 83 |
| 1 | 25 | 82 | 82 | 82 | 84 | 84 | 91 | 82 | 90 | 83 | 83 |
| 10 | 1 | 134 | 129 | 128 | 88 | 89 | 94 | 85 | 89 | 85 | 86 |
| 10 | 5 | 137 | 133 | 130 | 87 | 93 | 104 | 85 | 92 | 85 | 86 |
| 10 | 25 | 137 | 137 | 133 | 92 | 99 | 113 | 87 | 110 | 88 | 88 |
| 50 | 1 | 459 | 436 | 422 | 96 | 105 | 118 | 93 | 102 | 89 | 90 |
| 50 | 5 | 462 | 465 | 434 | 101 | 112 | 127 | 89 | 96 | 91 | 94 |
| 50 | 25 | 460 | 466 | 446 | 108 | 118 | 160 | 97 | 127 | 100 | 100 |
| 100 | 1 | 812 | 768 | 758 | 103 | 112 | 125 | 91 | 102 | 92 | 93 |
| 100 | 5 | 844 | 823 | 788 | 112 | 117 | 147 | 97 | 106 | 95 | 98 |
| 100 | 25 | 845 | 856 | 799 | 165 | 129 | 179 | 111 | 217 | 110 | 111 |

### Requests / TCP connections opened

Connections matter because the byte counts above exclude TCP and TLS handshakes; under TLS each new connection adds a handshake of several kilobytes.

| N | GET (full) | GET + ETag | Braid model H1 | Braid model H2 | Braid real | Braid real mux | Mercure model | Mercure real | SYNC | SYNC H2 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 2 / 2 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 10 | 10 / 6 | 10 / 6 | 10 / 6 | 10 / 1 | 10 / 10 | 11 / 11 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 50 | 50 / 6 | 50 / 6 | 50 / 6 | 50 / 1 | 50 / 50 | 51 / 51 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| 100 | 100 / 6 | 100 / 6 | 100 / 6 | 100 / 1 | 100 / 100 | 101 / 101 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |

