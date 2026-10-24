# Collaborative editing

**Run at:** 2026-10-24T12:42:08.762Z on Node v26.8.1

Editors type into one text document of 1600 code points at the same time, over a 40 ms round trip. Each makes 40 edits, pausing 150 ms on average between them: 55% insert a new word, 30% delete up to 5 code points, 15% replace up to 4 with a new word, and 40% of all edits fall within the first 200 code points, so edits often meet. Every editor sees the others' edits as they arrive. Each figure is the median of 3 runs (systems alternated); correctness columns are the worst run.

The text consists of unique code points, so the outcome can be checked exactly: a unit belongs in the final text exactly once if it was in the base or inserted, and nobody deleted it.

## 10 editors

| System | Editors with the server's text | Units lost / duplicated / brought back | Edit visible to others, p50 / p95 (ms) | Settled after last edit (ms) | KB up / down | Requests | Server CPU (ms) | Kept by server (KB) |
|---|---|---|---|---|---|---|---|---|
| SYNC: watch + atomic changes with "merge": "always" | 10 of 10 | 0 / 0 / 0 | 47 / 88 | 4 | 146 / 493 | 410 | 834 | 7.1 |
| braid-text 0.6.6: simpleton client, diamond-types server | 10 of 10 | 0 / 0 / 0 | 1835 / 4859 | 402 | 164 / 758 | 410 | 1211 | 9.2 |

SYNC: 368 of 394 changes were merged with changes made since their base (1 overlapped one), 7 catch-up requests; the oldest base was 9 versions old.

## 20 editors

| System | Editors with the server's text | Units lost / duplicated / brought back | Edit visible to others, p50 / p95 (ms) | Settled after last edit (ms) | KB up / down | Requests | Server CPU (ms) | Kept by server (KB) |
|---|---|---|---|---|---|---|---|---|
| SYNC: watch + atomic changes with "merge": "always" | 20 of 20 | 0 / 0 / 0 | 46 / 88 | 9 | 300 / 1721 | 846 | 893 | 6.9 |
| braid-text 0.6.6: simpleton client, diamond-types server | 20 of 20 | 0 / 0 / 0 | 2113 / 4956 | 419 | 332 / 2676 | 820 | 1960 | 15.0 |

SYNC: 780 of 790 changes were merged with changes made since their base (10 overlapped one), 37 catch-up requests; the oldest base was 16 versions old.

## How to read this

- Both systems converge and keep every edit. braid-text merges with a CRDT that records the history of every character; SYNC merges at the server from a change's base and the current version (Section 7.3 of the draft), and keeps only recent versions, as differences.
- braid-text's server deliberately holds back updates to a simpleton client that sent an edit from an older version, for up to 3 s (backpressure), so that it sends fewer, larger updates; that is why its edits take longer to reach the other editors under concurrent typing. SYNC sends each change to every other editor at once, and each editor's own change returns only in the response to it (the "peer" member).
- An editor with edits not yet acknowledged moves them onto what arrives (SYNC: by the sequence rules of Section 7.3, in benchmarks/collab.js; braid-text's simpleton client: the server transforms for it).
- Both use undici over HTTP/1.1 with keep-alive through the same delaying proxy; each server runs in its own process.
