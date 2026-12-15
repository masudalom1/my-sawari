# Phase 3: persistent Redis connection lifecycle

Implemented and verified December 14, 2026 with the existing official node-redis
6.4.0 client. No second client, new dependency, environment change, production
deployment or hosting change was introduced. Phase 1's 1500ms connection and
200ms command deadlines remain in force; Phase 2's environment preload is retained.

## Findings and repairs

The existing read-cache singleton and connection promise were already working.
The changes preserve them and repair these specific lifecycle gaps:

- An idle socket's `error` handler previously did nothing. Unexpected errors and
  `end` events now retire the active connection immediately, record sanitized
  diagnostics and enter the existing bounded cooldown. Pending transport work
  is cancelled immediately instead of waiting for its own timeout.
- `connect()` resolving was trusted without explicitly checking `isReady`.
  Readiness is now verified after connection, after the recovery-epoch write,
  before command dispatch and after completion. A silent loss of readiness also
  enters cooldown instead of causing an immediate replacement attempt.
- `ready` events previously had no handler. They now update safe counters/times.
  They do not admit commands before the recovery epoch is acknowledged.
- The connection/recovery catch could reset the circuit a second time after an
  event handler retired the same socket. All retirement paths now check the
  expected client identity, preventing duplicate backoff and protecting a newer
  connection from late errors or events belonging to an old one.
- Successful connection/epoch recovery previously reset exponential failure
  history even if every subsequent cache command failed. Only a successful
  command now resets that history, so persistent command failures back off too.
- Forced cleanup previously tested `isOpen` before destroying the client.
  node-redis can set `isOpen=false` while graceful close still drains a socket;
  forced cleanup now attempts destruction regardless and tolerates an already
  closed client. Intentional destruction cannot create a second failure event.
- Shutdown now has one shared terminal promise, including synchronous re-entry
  from abort listeners. It rejects module-import, connection and recovery waiters,
  blocks late command admission, and destroys a handshake that completes after
  retirement. Stalled local module loading has no Redis network timeout, but its
  waiters can be cancelled by shutdown without creating a late client.

## Lifecycle contract

| Requirement | Final behavior |
| --- | --- |
| Singleton persistent client | Existing `getRedisReadCache()` owns one lazy transport per process. Healthy requests reuse its client. No connection per request. |
| Single-flight initialization | Concurrent callers await one connection promise, including the recovery-epoch barrier. |
| TLS | Existing authenticated URL and normal verified TLS handling remain. No insecure certificate override or alternative client. |
| Cache readiness | Socket open, `isReady=true`, active client identity, no retirement, and acknowledged recovery epoch are all required. |
| Events | One `error`, `ready` and `end` handler per client. Old-client and shutdown events cannot modify active state. Error handling logs only fixed labels and numeric metadata. |
| Recovery | Traffic-driven exponential cooldown, 5–60s by default, with up to 20% positive jitter capped at the configured maximum. One request probes after expiry; concurrent arrivals share it. |
| Retry ownership | Native autonomous reconnect stays disabled. No second retry loop, background ping timer, offline replay, or automatic mutation retry was added. |
| Cancellation | One lifetime signal per active connection and one deadline signal per operation. Event failure/shutdown cancels pending work. Timers and operation listeners are removed on settlement. |
| Shutdown | The server's existing drain waits for admitted HTTP/cache work, then closes the cache before MongoDB. Transport close is idempotent, bounded, terminal, and force-releases a stuck drain. |

`AbortSignal.any()` combines connection cancellation and each operation's own
deadline without adding a listener per request to the shared lifetime signal.
Retired identities are held in a `WeakSet`, not an unbounded strong-reference
collection. Event handlers are attached once per client; old handlers are inert
and can be collected with the closed client. Its `error` listener remains present
so a late event cannot become an unhandled EventEmitter exception.

Existing tenant/session/permission cache keys, Lua version checks, distributed
leases, source concurrency limits and post-commit invalidation are unchanged.
Redis remains optional: transport failures use the existing source fallback;
financial operations and authorization remain authoritative.

## Verification

The focused command explicitly disables external Redis and uses only injected
clients, isolated loopback endpoints and a disposable MongoDB fixture:

```powershell
node --test --test-isolation=none --test-concurrency=1 tests/redis-service.test.mjs tests/redis-read-cache.test.mjs tests/distributed-write-fence.test.mjs tests/response-cache-policy.test.mjs tests/server-lifecycle.test.mjs tests/redis-environment.test.mjs
```

**77 passed, zero failed, one opt-in live concurrency/protocol test skipped.**
After making local module-import waiting immediately cancellable, the affected
30-test `redis-service` suite was rerun: **30 passed**, zero failures. Reruns replace
the earlier affected result; they are not added to the combined total.

The 16 added lifecycle tests cover 128 concurrent/warm commands on one persistent
client, recovery-barrier ordering, readiness loss, idle and active socket errors,
late events, single-flight recovery, exponential/capped backoff, command-failure
backoff, shutdown during module load/connect/recovery, forced drain cleanup and
re-entrant shutdown. Existing tests cover TLS API compatibility, real-client hung
handshake fallback, cache races, authorization scope, invalidation, and server
drain order. Completed fake-client operations retain no abort listeners, and the
concurrency test produces no listener-limit warning.

The existing response-cache fixture emitted a MongoDB-memory-server teardown
`ECONNRESET` diagnostic; its assertions and the overall process exit passed. No
application MongoDB database was accessed. The skipped larger real-Redis test is
not claimed as passed by the following separate diagnostic.

One isolated Upstash diagnostic using `npm run diagnose:redis` verified:

| Observation | Result |
| --- | --- |
| Application connection / ready events | **1 / 1** |
| Connection / recovery epoch | 290 / 84ms |
| Commands | 12 |
| Socket error / unexpected-end events | 0 / 0 |
| Timeout / protocol failures | 0 / 0 |
| Initial / repeated / invalidated read | Source / **Redis hit** / fresh source |
| Source computations / cache publications | 2 / 2 |
| Temporary-key cleanup | Complete |

The separately timed baseline connection took 369ms and returned PONG. The first
transport operation took 508ms including initialization/recovery; subsequent
operations took 68–103ms. These are individual local observations, not p50/p95,
production latency, outage-free certification or a 20ms performance claim.
Fault/recovery cases were injected locally instead of disconnecting the real
Upstash service. The diagnostic used only random expiring keys and exact cleanup,
never the application's cache namespace or MongoDB. The later import-cancellation
adjustment changes shutdown behavior only; it was covered by the final 30-test
rerun, without repeating external writes.

## Files and reversal

- `src/services/redis.service.js`: lifecycle/event/cancellation/readiness repairs.
- `tests/redis-service.test.mjs`: 16 additional focused lifecycle regressions;
  the old late-failure assertion now expects immediate retirement rejection and
  still verifies that the later underlying failure cannot retire its successor.
- `docs/redis-backend.md` and this report: current behavior, evidence and reversal.

No package, environment, server entry-point, cache protocol or frontend changes
were required in this phase. Restart the backend through its normal lifecycle
to load source changes. For operational cache bypass, set `REDIS_ENABLED=false`
and restart; do not flush shared Redis or change credentials. To reverse only
this phase, restore the preceding transport implementation and matching lifecycle
tests while retaining the verified 1500ms connection budget and environment
preload. That reversal reintroduces the documented event/shutdown gaps. No data
or infrastructure rollback is necessary.

The installed client behavior was checked against its socket and client sources
and the official [connection guide](https://redis.io/docs/latest/develop/clients/nodejs/connect/)
and [production usage guide](https://redis.io/docs/latest/develop/clients/nodejs/produsage/).
