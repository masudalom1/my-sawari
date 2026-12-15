# Phase 04: optional Redis backend read cache

Implemented 13 December 2026 for the existing persistent Express 5 / Mongoose 9
backend. The official `redis` 6.4.0 client is already installed and pinned; this
phase extends it rather than installing a second client or a serverless adapter.
No production deployment, paid service, environment secret, database data or
frontend source was changed.

**December 14 connection fix:** the former 300ms connection deadline was shorter
than the measured Upstash TLS handshake. That phase used 1500ms; the command
deadline remains 200ms. The configured local environment was corrected, and the
real cache protocol passed against Upstash in an isolated temporary namespace.
See [root cause, measurements and operator steps](upstash-connection-fix-2026-12-14.md).
The older verification results below describe their original execution dates.

**Environment follow-up:** native Node and dotenv loaders resolve the same local
Redis settings. Direct `app.js` imports now share the first-import preload instead
of loading dotenv after services. See [Phase 2 environment checks and production
differences](redis-environment-2026-12-14.md); its 26 focused tests pass.

**Lifecycle follow-up:** active event handling, readiness checks, cancellation
and terminal single-flight shutdown now cover idle disconnects and late-event
races. Recovery retains traffic-driven exponential backoff and verified TLS.
See [Phase 3 lifecycle repairs and verification](redis-lifecycle-2026-12-14.md):
77 focused regressions passed with one larger live test skipped; the separate
isolated Upstash cache-hit/invalidation diagnostic passed.

**Current timeout policy, December 15:** the cold connection default and local
setting are now **10000ms**, independently of the **200ms** warm-command budget.
A 20-read warm sample had 79ms p50, 85ms p95 and 88ms maximum on one connection.
See [Phase 4 timeout policy and cleanup validation](redis-timeouts-2026-12-15.md).

**Current recovery policy, December 15:** cache requests no longer wait for cold
connection establishment. One background recovery timer uses bounded exponential
backoff, and acknowledged recovery retires distributed memory snapshots and old
flights before reuse. See [Phase 5 fallback, recovery and race verification](redis-recovery-2026-12-15.md).

**Safe diagnostics, December 15:** startup configuration and acknowledged
connection/cache readiness now have explicit sanitized messages. Failure logs
separate connection/command deadlines, DNS, TLS, authentication, readiness and
circuit state. Normal hits/misses stay silent; lifecycle and failure messages
are rate limited. See [Phase 6 messages, confidentiality and verification](redis-logging-2026-12-15.md).

**Application validation, December 15:** actual protected HTTP endpoints passed
against fixture MongoDB and the configured Upstash service in a random namespace:
5 Redis writes, 8 hits, automatic recovery, authoritative fallback and security
checks. Successful commands reached 219ms on this host, so the private local warm
budget is now **400ms**; the **200ms code/example default remains unchanged**.
See [Phase 7 root cause, exact configuration, evidence and rollback](redis-application-validation-2026-12-15.md).

## Configuration and connection lifecycle

Redis requires **both** `REDIS_ENABLED=true` and a valid `REDIS_URL`. The example
environment defaults to disabled. `DASHBOARD_CACHE=off` still bypasses all reuse.
Configure these backend-only settings through the existing deployment environment
when a Redis service is available; this change does not provision one.

| Setting | Default | Purpose |
|---|---:|---|
| `REDIS_ENABLED` | `false` | Explicit opt-in |
| `REDIS_URL` | empty | `redis://` or verified TLS `rediss://`; ACL authentication is carried in the URL |
| `REDIS_CACHE_NAMESPACE` | `dashboard` | Application namespace, combined with Node environment and a Mongo URI digest |
| `REDIS_CACHE_VERSION` | `v2` | Namespace/protocol version; changing it retires prior payload reuse without scanning/deleting other namespaces |
| `REDIS_CONNECT_TIMEOUT_MS` | 10000 | Full DNS/TCP/TLS/auth handshake deadline, bounded to 50–30000 ms |
| `REDIS_COMMAND_TIMEOUT_MS` | 200 | Command/shutdown deadline, bounded to 25–2000 ms |
| `REDIS_RECONNECT_MIN_MS` / `REDIS_RECONNECT_MAX_MS` | 5000 / 60000 | Single background retry with exponential backoff and capped jitter |
| `REDIS_SOURCE_CONCURRENCY` | 8 | Maximum simultaneous source reads per Redis cache instance |
| `REDIS_SOURCE_QUEUE_LIMIT` | 64 | Bounded waiting source reads |
| `REDIS_SOURCE_QUEUE_TIMEOUT_MS` | 2000 | Queue deadline; overload is an explicit 503, never fake data |

`src/config/redis.js` validates configuration and builds the versioned namespace.
`src/services/redis.service.js` owns the lazy shared connection, bounded commands,
backoff, sanitized warnings, health metadata and bounded graceful close. URL-based
TLS uses the client's normal certificate verification; no insecure TLS override
is added. Offline replay and the client's internal reconnect loop are disabled.
The application owns one unreferenced retry timer after cache activity enables
recovery. Commands share one connection **and** its recovery epoch before reading;
HTTP cache admission bypasses Redis while either is pending.

Connection or command failures retire the socket and enter cooldown. Subsequent
traffic falls back while cooldown or connection setup is active. Recovery retries
without requiring another API request, with one attempt at a time and 5–60s capped
backoff/jitter by default. A first command discovering a failed warm connection can
still consume its independent 200ms deadline; subsequent reads bypass the outage.
A successful new connection rotates the namespace epoch before reuse, retiring
snapshots that may predate writes during disconnection. Neither credentials nor
connection-error objects enter logs, health metadata or browser code.
Unacknowledged invalidations remain queued locally and fence reuse until flushed.
Recovery increments the read generation, evicts only distributed HTTP memory
entries, and rejects publication/promotion from older generations. Memory-only
cache entries retain their existing topic/expiry policy. See the Phase 5 report
for the existing cross-instance network-partition limitation.

Existing SIGTERM/SIGINT handling drains HTTP/realtime work, closes Redis and then
closes MongoDB. Redis shutdown is terminal for the singleton: late callbacks
cannot create a new connection. A stuck connection, command or drain cannot hold
the service indefinitely.

## Read coverage and authority

**Phase 05 supersedes the maximum ages and dependency groups in the historical
Phase 04 table below.** See [current resource policies](cache-policies.md) and
`src/realtime/readPolicies.js`. The connection, namespace, fencing and fallback
contracts in this report remain in effect. Phase 05 also covers selected booking,
fleet, customer, membership-summary, expense-list and QR-template read routes.

All middleware remains **after** `protect` and `requirePermission`. Private HTTP
responses retain `Cache-Control: private, no-store`. Keys include resource version,
session-token digest, effective permission digest, requested permission, identity,
tenant, business, role, normalized URL/filter/page/date parameters and dependencies.
Query parameter ordering is canonicalized; repeated parameter value order remains
significant. The final Redis data/lease key is hashed, with a shared namespace hash
tag for atomic scripts. Different freshness policies also use different data keys.

| Route under `/api/v1/dashboard` | Maximum age | Dependency topics |
|---|---:|---|
| `/stats` | 30s | vehicles, bookings, handovers, returns, maintenances, permissions |
| `/import` vehicle summary/reference catalog | 15s | vehicles, permissions |
| `/bookings/import` authorized booking snapshot | 5min | bookings, handovers, vehicles, permissions |
| `/payments/import` historical read/report input | 5min | payments, vehicles, permissions |
| `/bookings/timeline` | 30s live / existing 5min range | conservative any-change |
| `/maintenance/timeline` | 30s | maintenances, vehicles, permissions |
| `/revenue/vehicles` | 30s | vehicles, payments, bookings, maintenances, permissions |
| `/bookingrevenue` | 30s | payments, permissions |
| `/payments/booking` historical report | existing 5min | conservative any-change |

The booking revenue report includes clock-relative quick totals even for a
historical month, so it keeps a short maximum age. Existing range parsing,
financial calculations, generated timestamps, pagination, API schemas and mobile
contracts are unchanged. Cached reports are snapshots, not a claim that their
amounts were freshly verified. Payment verification, availability enforcement,
refund approval, authorization, balances and duplicate transaction prevention
continue to use their existing authoritative database/transaction paths.

## Cache-aside, invalidation and bounded fallback

`responseCache.js` checks its bounded process cache first, then Redis, then the
existing controller/MongoDB read. The process cache can retain successful Redis
or outage-fallback results within the existing age and byte limits. Redis hits
supply remaining TTL rather than resetting the full freshness policy. Results
rejected by the distributed version check do not populate process memory.

Redis keeps the existing 200-entry / 4 MiB per-entry / 64 MiB payload budget;
process memory keeps 200 / 25 MiB / 64 MiB. These bound serialized payloads, not
process RSS or all Redis allocator overhead. Local flights remain bounded to 128.
Same-key requests share work; cross-instance misses use expiring token leases,
bounded contention waits and ownership-checked release. Source concurrency and
its queue are bounded even when Redis is down or the flight limit is reached.
An overloaded report can return 503 while unrelated application operations remain
available. No financial writes or authorization decisions use this queue.

Only validated successful JSON envelopes are published by HTTP Redis caching.
Corrupt cached JSON, unsuccessful envelopes, 4xx/5xx responses, source failures,
abandoned responses and oversize values are not retained as successful Redis
responses. Current followers may receive the actual source error status/body;
this is transient single-flight sharing, not an error cache. Source failures are
never retried as Redis failures.

Request tracking does not invalidate before running the controller. After the
controller awaits its write/transaction commit and sends a 2xx response, dependency
versions are retired before the success is acknowledged. Failed/unauthorized
requests and read-only POST quotes do not invalidate. Mongo change streams still
handle committed writes from any backend and committed partial writes that precede
a failed HTTP response. Lua publication checks versions and lease ownership
atomically; pre-invalidation reads cannot restore a retired distributed snapshot.
Local topic versions also prevent old work overwriting a newer process entry.

Reuse still requires healthy MongoDB change-stream monitoring. Losing it clears
and bypasses caches until recovery, preserving the existing correctness policy.
Configured distributed routes retain source concurrency bounds during this
bypass without executing Redis commands or retaining results.
During a network partition where an invalidation cannot reach another instance,
immediate cross-instance freshness cannot be guaranteed; stream invalidations,
recovery epochs and bounded TTLs remain the safety mechanisms. Redis is never the
authority for financial or permission decisions. No `KEYS`, `FLUSHALL`, `FLUSHDB`,
production database operation or production region/configuration change is used.

## Monitoring and verification

Server-side `getRedisCacheHealth()` exposes enabled/configured status, protocol
version, connection state, connection/command/timeout counters, recovery delay and
last successful connection/command times. `getResponseCacheStats()` also exposes
bounded memory, source-queue and Redis hit/miss/invalidation/race counters. These
snapshots do not create a socket or reveal URLs, cache keys, private payloads or
credentials. Runtime read activity updates health; no additional public endpoint
or background health-polling loop was introduced.

Focused unit checks cover real installed-client API/TLS compatibility, singleton
startup, recovery epoch ordering, deadlines, shutdown, queue limits, version/CAS
races, namespace/freshness isolation, invalid payloads and failure fallback.
Integration regressions use isolated MongoDB replica sets with fake credentials;
they never connect to the application's MongoDB or Redis environment. The live
Lua test runs only with an explicitly supplied dedicated `TEST_REDIS_URL` and
cleans only its randomly generated namespace with `UNLINK`.

Verification outcomes:

| Check | Result |
|---|---|
| `node --test --test-concurrency=1 tests/redis-service.test.mjs tests/redis-read-cache.test.mjs tests/distributed-write-fence.test.mjs` | 29 passed, one live Redis test skipped |
| Final `tests/response-cache-policy.test.mjs` | 11 passed, including expired promotion and change-stream-loss source bounds |
| Mounted APIs: `tests/critical-payment-reads.test.mjs` and `tests/payment-import.test.mjs` | Passed; confirms collection/verification, allocation and legacy/compact report input contracts |
| Broader auth, import/stat, cache, RBAC, transaction and legacy payment-report command | 65 passed, 15 failed; every failure is in the existing `tests/payment-report.test.mjs` against the unmounted `/api/v1/payments/report` routes |
| Whitespace check | `git diff --check` passed |

The broader command is not green. `src/app.js` is unchanged from HEAD and mounts
payments at `/api/v1/dashboard/payments-history`; HEAD also has no
`/api/v1/payments/report` mount. Restoring a separate legacy financial API is
outside this cache implementation. The failures were not skipped or converted
to passing assertions. The cache-dependent import/stat and RBAC checks in that
command passed.

An early connection-barrier unit fixture used a 30ms test deadline and failed
during a 626ms local scheduling pause. It now synchronizes with the pending
epoch directly and verifies a command arriving after TCP readiness still waits.
The final Redis suite passes with production timeout defaults unchanged.
MongoMemoryReplSet teardown emitted existing `ECONNRESET` diagnostics; assertions
and final process exits were inspected separately. Runs use one test worker.

No dedicated `TEST_REDIS_URL` or local Redis server is available for the live Lua
test. The real-client failure test instead uses a disposable local TCP socket and
proves a hung handshake falls back once to the source; it does not simulate a
successful Redis server. No deployed latency, production Redis connectivity or
20ms navigation result is claimed by these checks.

Client behavior was checked against the installed package and the official
[connection guide](https://redis.io/docs/latest/develop/clients/nodejs/connect/)
and [production usage guide](https://redis.io/docs/latest/develop/clients/nodejs/produsage/).
