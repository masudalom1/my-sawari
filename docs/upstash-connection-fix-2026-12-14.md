# Upstash connection timeout: investigation and fix

Verified locally on December 14, 2026 with the installed official `redis` 6.4.0
client and the existing configured Upstash service. No connection to application
MongoDB, source data mutation, deployment, hosting change or new dependency was
required. Regression integration tests use a disposable local MongoDB replica set.

## Confirmed cause

`src/services/redis.service.js` emits
`[cache] Redis unavailable; using the authoritative source.` when its transport
retires a failed connection or command. Previously this warning omitted the
failure phase and reason, so connection failure, recovery failure and command
failure looked identical.

Both the old default in `src/config/redis.js` and the explicit local environment
setting used **300ms for the entire `client.connect()` promise**. That promise
includes TCP connection, verified TLS, Redis authentication and client handshake.
It is a separate budget from the **200ms command deadline**. The user's standalone
411ms successful connection already exceeded the application's deadline.

The isolated reproduction confirmed **`phase=connect`, `reason=timeout`,
`timeoutMs=300`**, with zero acknowledged connections and zero cache commands.
Its separately bounded baseline connection took 385ms and returned PONG. Cache
reads therefore used the source, published no Redis entries, and entered the
existing traffic-driven cooldown. This was a connection deadline failure, not a
disabled flag, missing URL, bad password, failed Lua command, or an initialization
ordering bug. The warning itself was accurate; its missing context hid the cause.

## Startup and execution trace

1. `src/server.js` imports `dotenv/config` before environment consumers. Environment
   loading order is correct. Redis is enabled only with `REDIS_ENABLED=true`, a
   valid Redis URL, and dashboard reuse enabled.
2. Initial `getRedisCacheHealth()` checks configuration without connecting. The
   singleton transport connects lazily; MongoDB readiness remains independent.
3. `src/realtime/responseCache.js` registers local and Redis invalidation listeners
   with the change feed. When `src/realtime/changeFeed.js` first activates its
   change stream, it logs activation and awaits resync invalidation to retire
   snapshots that might predate missed writes.
4. That invalidation calls `redisReadCache.invalidate()` and its Lua transport.
   `ready()` opens the connection, then writes a recovery epoch before allowing
   cache commands. Concurrent arrivals share this same connection/barrier.
5. The former 300ms outer connection deadline destroyed the socket before the
   handshake completed. The transport warned and entered its bounded 5–60 second
   cooldown. Cache-aside reads safely fell back to the existing source. This
   explains the warning appearing immediately after change-stream activation,
   even before a dashboard request.

## Changes

| File | Change |
| --- | --- |
| `src/config/redis.js` | Connection default 300 → 1500ms, still bounded to 50–5000ms. This allows headroom above the observed ~400ms cold handshake. |
| `.env.example` | Documents 1500ms for a full TLS/auth handshake. |
| Private local environment | Changes only the explicit nonsecret connection-timeout value to 1500ms. No credential is copied into this report. |
| `src/services/redis.service.js` | Rate-limited warnings and health snapshots now include fixed failure phase/reason, deadline and elapsed time. Successful connect/recovery timings are tracked. No raw provider error, key, URL or credential is logged. |
| `scripts/diagnose-redis.mjs`, `package.json` | Adds `npm run diagnose:redis` to check the actual transport, recovery epoch, read/write Lua, cache hit and invalidation in a random temporary namespace. |
| `tests/redis-service.test.mjs` | Adds deterministic 411ms-handshake regression, recovery-barrier failure diagnosis and sanitized error-classification checks; extends existing timeout assertions. |
| `docs/redis-backend.md`, frontend `docs/performance-optimization/REDIS-SETUP.md` | Updates the current connection budget and links this investigation. |

Command timeout remains **200ms**. TLS certificate verification, ACL auth,
single-flight connection setup, epoch fencing, offline-queue disabling, bounded
fallback concurrency, retry cooldown and warning rate limiting remain enforced.
No eager Redis startup dependency or independent reconnect loop was introduced.
Explicit environment settings still override defaults; an old host-level 300ms
setting must be corrected explicitly.

## Live evidence

These are two diagnostic executions, not a load test or p50/p95 distribution.

| Measurement | Before | After |
| --- | --- | --- |
| Effective connect / command deadlines | 300 / 200ms | 1500 / 200ms |
| Separately measured baseline connect | 385ms, PONG | 517ms, PONG |
| Application transport | Connect timeout, zero admitted commands | Ready, one connection, 12 admitted commands |
| Application connection / recovery epoch | Failed at connection deadline | 299 / 78ms |
| Initial / repeated / post-invalidation result | Source / source / source | Source / **Redis** / fresh source |
| Source computations | 3 | 2 |
| Successful distributed publications | 0 | 2 |
| Cache protocol failures | 4 (timeout followed by cooldown bypasses) | **0** |
| Transport timeouts | 1 | **0** |
| Temporary key cleanup | Complete | Complete |

After connecting, measured transport operations took 68–175ms. The first operation
took 519ms because it also included the lazy connection and recovery epoch; it is
not a warm command timing. The 299ms successful connection in the second run was
already very close to the former 300ms deadline; network variability explains why
the old threshold could fail intermittently as well as consistently.

The diagnostic performs no application HTTP requests and never imports the
Express server or connects to MongoDB. Metadata expires after 60 seconds,
payloads after at most five seconds and leases after ten seconds. It records only
its explicitly touched random-namespace keys and unlinks exactly those keys on
exit. No `KEYS`, `FLUSHDB`, `FLUSHALL`, application epoch rotation, or broad deletion
is used. The source computations contain synthetic diagnostic markers only; no
real API result is replaced.

## Regression validation

- `tests/redis-service.test.mjs`: **14 passed**, zero failed. Includes the real
  installed client against an isolated TCP server that never completes a Redis
  handshake, proving bounded source fallback.
- `tests/redis-read-cache.test.mjs`, `tests/distributed-write-fence.test.mjs`, and
  `tests/response-cache-policy.test.mjs`: **34 passed**, zero failed, one opt-in
  live integration test skipped. This covers cache isolation, cross-instance
  leases, stale publication races, invalidation fences, source bounds and outage
  fallback. External Redis was disabled for this regression command. The response
  policy fixture used a disposable MongoDB replica set; its teardown emitted an
  `ECONNRESET` diagnostic, while all assertions and the process exit passed.
- Combined focused regressions: **48 passed, zero failed, one skipped**. The
  separate successful Upstash diagnostic above verifies actual Lua/hit/invalidation
  behavior; it does not replace the skipped larger live concurrency test. Earlier
  full application regression reports are historical, not reruns of this fix.

## Operator steps and recovery

1. Restart the local backend normally so it reads the changed environment:
   `npm run dev`. An already-running process retains the settings it loaded.
2. Run `npm run diagnose:redis` from the backend directory when checking this
   integration. A successful report requires a Redis hit, an invalidated fresh
   computation, zero protocol failures and complete cleanup. It prints only safe
   configuration flags, timings, counters and fixed diagnostic labels.
3. For a separately authorized deployment, set backend-only
   `REDIS_CONNECT_TIMEOUT_MS=1500` in the host environment and restart through its
   normal lifecycle. Keep `REDIS_COMMAND_TIMEOUT_MS=200`. No production setting
   has been changed by this fix. Do not paste connection URLs into commands/logs.
4. If fallback recurs, inspect the appended `phase` and `reason`: `connect`,
   `recovery_epoch`, or `command` isolates the failed stage; `timeout`, `network`,
   `tls`, `authentication`, or `permission` identifies known failure classes.
   Unknown provider errors deliberately remain `unknown` rather than exposing
   their messages. Cooldown is a consequence of a recorded failure, not proof of
   a separate configuration problem. Use `getRedisCacheHealth()` internally.
5. Investigate observed command or provider failures separately. This single
   success does not certify free-tier capacity, future network latency, all
   deployed instances, outage-free operation, or a 20ms route/API target.

To bypass Redis safely, set `REDIS_ENABLED=false` and restart; existing bounded
memory/source reads remain. No cache-data rollback is necessary. Reversing the
connection budget to 300ms is possible but reintroduces this measured failure.
The diagnostic and added health fields can be removed independently without
changing the cache protocol or authentication.
