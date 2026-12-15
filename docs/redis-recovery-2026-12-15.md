# Phase 5: Redis fallback and automatic recovery

Implemented December 15, 2026 with the existing node-redis 6.4.0 client. MongoDB
remains authoritative. No dependency, credential, environment value, financial
calculation, authorization rule, API contract or production infrastructure changed.

## Findings

1. The previous transport retried only when traffic reached Redis after cooldown.
   Memory cache hits could indefinitely defer that probe on frequently read keys.
2. A probe request awaited the entire connection/recovery flight. With Phase 4's
   separate 10000ms cold allowance, another failed handshake could delay reads or
   post-commit invalidations even though MongoDB remained available.
3. Rotating the distributed epoch protected Redis snapshots, but did not retire
   outage-era HTTP memory entries. Late computations also needed an explicit
   recovery-generation guard before promotion into memory.

These are separate from the original verified 300ms connection deadline problem.
The current 10000ms connection / 200ms command defaults remain unchanged.

## Recovery flow and correctness

- First eligible cache activity calls non-blocking transport `prepare()`. It
  starts one shared connection flight; that request uses bounded source fallback.
  Concurrent reads do not join the handshake. Health inspection remains passive.
- Failures retire the socket, abort its pending commands, and retain the existing
  sanitized warning and capped exponential cooldown/jitter. One application-owned,
  unreferenced timer retries without API traffic. Defaults are 5–60 seconds between
  failed probes; attempts do not overlap. The underlying client's own reconnect
  loop and offline queue remain disabled. No cache command or mutation is replayed.
- A successful handshake must acknowledge a new Redis epoch before admission.
  The cache then increments its local generation and retires distributed HTTP
  memory entries. Existing memory-only caches retain their dependency/expiry policy.
  A successful cache command resets failure backoff; TCP readiness alone does not.
- Invalidations during an outage advance the local generation immediately. Their
  dependencies remain dirty until acknowledged, without waiting for a connection
  to complete before returning to the committed-write flow. Recovery flushes them
  through the ordered invalidation barrier before Redis hits/publication resume.
- Old source reads cannot publish into a recovered generation. Publication checks
  local generation, dirty state and authorization/session currency again after
  awaiting the barrier; Lua still atomically checks dependency versions and lease
  ownership. HTTP memory promotion checks the returned generation and memory hits
  recheck their distributed generation. Late completion cannot undo recovery eviction.
- Each read, lease acquisition, publication and lease release also rechecks
  transport admission. A long-running MongoDB read that outlives its socket
  cannot later join a new cold connection flight just to publish or release.
- Same-key source reads remain deduplicated; source admission remains 8 active,
  64 queued and a 2-second queue deadline by default. Real overload returns 503.
  Source errors propagate without automatic source retries or successful caching.
  Only eligible successful data is retained; decision endpoints stay authoritative.
- Session, tenant, effective permission, role, filter, pagination and date-range
  key isolation is unchanged. Authentication/RBAC still run before protected reuse.
  Private HTTP cache headers and MongoDB change-stream health requirements remain.
- Shutdown unsubscribes recovery listeners, cancels the retry timer, refuses new
  work and retains existing bounded transport cancellation/draining. A closed
  singleton cannot restart through a late event or request.

The first warm command discovering a lost connection can still consume its own
200ms deadline. Later requests bypass the unavailable transport while recovery
runs. This does not remove MongoDB latency, limiter queue waits, or distributed
lease contention while Redis is healthy. A Redis outage is not a fake cache hit.

Cross-instance network partitions still cannot guarantee immediate invalidation
delivery to every instance. Healthy MongoDB change streams, dependency versions,
recovery epoch rotation and bounded resource TTLs remain the existing safeguards.
Redis is never authoritative for payment verification, balances, refund approval,
availability or permission enforcement.

## Verification

All failure injection used local doubles, simulated time, disposable loopback
sockets or the existing isolated MongoDB replica-set harness. Application MongoDB
and cache namespaces were not accessed by those regressions.

| Check | Measured outcome |
| --- | --- |
| Transport/read-cache checks in the final combined run | 61 passed, zero failed, one opt-in live Lua integration test skipped |
| Existing HTTP memory policy suite, including new recovery regression | 14 passed, zero failed; disposable MongoDB harness |
| Isolated configured Upstash diagnostic | Passed, complete exact-key cleanup |
| Syntax checks for changed service/cache/diagnostic/HTTP test files | Passed |

The **75 passing checks** include initial failure, bounded automatic backoff and
resumption without API traffic, no repeated cold-wait admission, connection
single flight, deadline cleanup, source concurrency, deferred invalidation,
old-flight rejection, source error propagation, scope isolation, memory-only
cache compatibility, combined transport/cache startup recovery, post-source
disconnect admission and shutdown. These are focused regression results, not a
new complete application acceptance run. The earlier environment suite's two
20-second direct-app-import guards were not rerun or relaxed here; this phase's
full HTTP harness did successfully import the application and complete.

Commands used from the backend:

```powershell
node --test --test-isolation=none --test-concurrency=1 tests/redis-service.test.mjs tests/redis-read-cache.test.mjs tests/response-cache-policy.test.mjs
node scripts/diagnose-redis.mjs --warm-samples=5
```

The final combined run completed with 75 passed, zero failed and one skipped.
The optional larger live Lua test was left skipped because no dedicated test
endpoint was supplied. The smaller
configured diagnostic used only one random expiring namespace, no application
cache keys, no MongoDB, no scans/flushes, and exact tracked-key `UNLINK` cleanup.
No real provider outage was induced.

| Isolated healthy Upstash observation | Result |
| --- | --- |
| Baseline TLS connection / PING | 463ms / PONG |
| Explicit application initialization | 678ms including setup and recovery epoch |
| Application connect / epoch acknowledgement | 328 / 75ms |
| Initial / repeat / post-invalidation read | Source / Redis / source |
| Source computations / successful publications | 2 / 2 |
| Warm attempts / hits / fallbacks | 5 / 5 / 0 |
| Warm hit minimum / p50 / p95 / maximum | 77 / 82 / 91 / 91ms |
| Connections / ready events / cache commands | 1 / 1 / 17 |
| Timeouts / cache failures | 0 / 0 |
| Cleanup | Complete |

Five warm reads are a connectivity/smoke sample, not a production latency
distribution, outage-duration guarantee or 20ms navigation claim. Initialization
is timed separately because normal requests no longer await it.

## Files, operation and rollback

- `src/services/redis.service.js`: non-blocking admission, readiness subscriptions,
  one bounded recovery timer, explicit diagnostic initialization and timer cleanup.
- `src/realtime/redisReadCache.js`: deferred dirty fences, recovery generations,
  publication/promotion metadata and observer cleanup.
- `src/realtime/responseCache.js`: retire distributed memory entries on recovery,
  validate their generation and reject late memory promotion.
- `scripts/diagnose-redis.mjs`: exercise admission/readiness integration and report
  initialization separately from warm commands.
- `tests/redis-service.test.mjs`, `tests/redis-read-cache.test.mjs`,
  `tests/response-cache-policy.test.mjs`: focused recovery and race regressions.
- Backend Redis guide, frontend `REDIS-SETUP.md`, and this report: current policy
  and evidence. Earlier phase reports retain their historical results.

Restart the local backend normally to load the changed modules. No new setting
is required. Monitor private health fields `status`, `retryScheduled`,
`retryInMs`, connection/timeout counters, and cache `recoveries`,
`invalidationPending`, hits, source queue and rejected publications. Last-failure
metadata is historical and can remain present after readiness recovers; logs and
health never include credentials, endpoint URLs, keys or provider error messages.

To disable optional Redis, set backend `REDIS_ENABLED=false` and restart normally;
bounded memory/MongoDB behavior remains. `DASHBOARD_CACHE=off` bypasses result
reuse for correctness investigation. Do not flush shared Redis or alter RBAC.
For code rollback, revert only this phase's listed service/cache/diagnostic hunks
and corresponding tests/docs as one stage, preserving other uncommitted work.
Do not broadly restore repositories. Keep Phase 4's separate timeout settings
and earlier TLS/cancellation/security fixes. No database or infrastructure rollback
is required. Production release remains a separate authorized action.
