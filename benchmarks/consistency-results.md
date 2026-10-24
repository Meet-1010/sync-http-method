# Consistency across resources: torn-read benchmark

**Run at:** 2026-10-24T12:40:04.282Z on Node v26.8.1

A writer commits one transaction every 5 ms. Each transaction adds a user, a post by that user, and updates a counter, atomically, and drops the oldest user with their post. In every committed state every post's author is a current user, and the counter's `last` equals the newest user id and the newest post id.

Each approach reads `/users`, `/posts` and `/counts` 300 times through a proxy adding a 40 ms round trip, and checks both invariants. A read that violates either invariant is a combination of resources that never existed on the server.

## idealized (fixed delays)

16321 transactions were committed during this scenario.

| Approach | Torn reads | Rate | 95% CI (Wilson) | Median time |
|---|---|---|---|---|
| GET, parallel | 8 / 300 | 2.7% | 1.4% to 5.2% | 43 ms |
| GET, sequential | 300 / 300 | 100.0% | 98.7% to 100.0% | 126 ms |
| Braid (braid-http), parallel | 7 / 300 | 2.3% | 1.1% to 4.7% | 44 ms |
| SYNC | 0 / 300 | 0.0% | 0.0% to 1.3% | 43 ms |
| SYNC, consistent | 0 / 300 | 0.0% | 0.0% to 1.3% | 43 ms |

## realistic (network jitter up to 10 ms, store reads 1 to 8 ms)

21678 transactions were committed during this scenario.

| Approach | Torn reads | Rate | 95% CI (Wilson) | Median time |
|---|---|---|---|---|
| GET, parallel | 248 / 300 | 82.7% | 78.0% to 86.5% | 58 ms |
| GET, sequential | 300 / 300 | 100.0% | 98.7% to 100.0% | 165 ms |
| Braid (braid-http), parallel | 241 / 300 | 80.3% | 75.5% to 84.4% | 59 ms |
| SYNC | 184 / 300 | 61.3% | 55.7% to 66.7% | 57 ms |
| SYNC, consistent | 0 / 300 | 0.0% | 0.0% to 1.3% | 57 ms |

## Notes

- "SYNC, consistent" sends `"consistent": true`; the server reads every resource from one snapshot of the store and confirms it with `Sync-Consistent: ?1`. It is the only approach here whose result cannot be torn, whatever the timing.
- In the idealized scenario all delays are fixed, so parallel requests reach the server and read the store at almost the same instant; this is the most favourable case for separate requests. With realistic variation in network and database timing, reads made separately drift apart and commits land between them.
- Plain SYNC (without `consistent`) reads the resources concurrently but not atomically, so it can also be torn.
- Separate requests could avoid torn reads only with an additional mechanism, for example a version to read "as of"; HTTP and Braid-HTTP do not define one across resources.
- Every approach reuses its connections (HTTP keep-alive), so times compare like with like.
- The rates depend on the write rate, store latency and network; the comparison shows which approaches can produce a state that never existed, not universal percentages.
