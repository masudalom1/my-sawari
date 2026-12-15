# Phase 7: minimal application-level Redis validation

## Exact root cause and corrected configuration

The original application imposed **300ms on the complete `client.connect()`
promise**, including DNS/TCP/TLS, authentication and client handshake. Both the
default and the explicit local timeout were 300ms. The user's successful standalone
handshake took 411ms. The earlier reproduction recorded `phase=connect`,
`reason=timeout`, `timeoutMs=300`, zero acknowledged connections and zero cache
commands while a separate 385ms baseline connection returned PONG. The application
correctly fell back, but its generic warning hid the failing stage.

This was not an invalid credential, disabled feature, failed Lua protocol or
dotenv-versus-`--env-file` discrepancy. `server.js` already preloaded dotenv before
environment readers. A separate direct-`app.js` import ordering issue was repaired
so both entry paths share the preload. Later review also found traffic-only retry
and outage-era local-cache recovery gaps; these have separate lifecycle fixes.
See [the reproduced original failure](upstash-connection-fix-2026-12-14.md).

Application-level validation found an additional, independently measured local
limit: the 200ms command deadline expired during recovery-epoch writes and a real
`SET` lease acquisition. The recorded 212–220ms failure durations are deadline
observations, not completed-command latency measurements. A controlled validator
run with a temporary 400ms allowance then measured **43 successful commands**:
72ms minimum, 80ms p50, 126ms p95 and **219ms maximum**, with zero timeouts. Thus
some successful application commands actually exceed 200ms on this host.
Only the private **local command setting** was changed to **400ms**, matching the
passing run. The code/example production default remains 200ms and the connection,
queue and retry budgets remain unchanged. No unrelated timeout was increased.

| Backend setting | Current policy |
| --- | --- |
| `REDIS_ENABLED` | Explicit `true` required; default disabled |
| `REDIS_URL` | Existing private endpoint; Upstash uses verified TLS `rediss://` |
| `REDIS_CONNECT_TIMEOUT_MS` | **10000ms**, full cold connection allowance |
| `REDIS_COMMAND_TIMEOUT_MS` | **400ms locally**, measured application allowance; **200ms code/example default** remains unchanged for other deployments |
| `REDIS_RECONNECT_MIN_MS` / `REDIS_RECONNECT_MAX_MS` | **5000 / 60000ms**, capped exponential backoff with jitter |
| `DASHBOARD_CACHE` | Reuse must not be `off`; change-stream health still gates reuse |

No endpoint URL, password, token or connection string belongs in this report.
Existing explicit host variables override defaults. Phase 7 changes no
hosting setting, framework, dependency or production service. The only environment
edit is the nonsecret private local command deadline; credentials are preserved.

## Connection and cache lifecycle

1. Load and validate backend environment settings; log only selected safe flags
   and deadlines. Health inspection does not create a socket.
2. First eligible activity starts one lazy persistent client and one shared
   initialization flight. HTTP cache reads use bounded source fallback while
   connecting instead of waiting for the cold connection allowance.
3. Verify client open/readiness and acknowledge a new recovery epoch before cache
   admission. Retire distributed memory entries/old generations and flush dirty
   invalidations. TCP readiness alone does not authorize cache reuse.
4. Authorized reads use bounded private memory, then Redis, then existing
   controller/MongoDB computation. Successful payloads are published using atomic
   dependency-version/lease checks. Remaining TTL is preserved during promotion.
5. On failure, cancel commands and retire the socket. One application timer
   retries with bounded exponential backoff; offline command replay stays off.
   Requests keep their MongoDB fallback and do not start a connection per request.
6. On acknowledged recovery, old generations cannot restore stale Redis or memory
   values. MongoDB remains authoritative, and authorization still precedes reuse.
   Shutdown cancels the timer, subscriptions and connection flights.

The connection default, recovery and sanitized diagnostics are explained in
[Phase 4](redis-timeouts-2026-12-15.md), [Phase 5](redis-recovery-2026-12-15.md)
and [Phase 6](redis-logging-2026-12-15.md).

## Application validation method

Run explicitly from `my-sawari`:

```powershell
npm run validate:redis:application
```

This starts the **actual Express app** using the existing disposable MongoDB
replica-set harness. It logs in fixture users through the real login endpoint,
verifies their signed JWTs and RBAC with the existing middleware, and requests
existing protected routes. Controllers and API payloads are not mocked. Fixture
financial rows are isolated test data, not replacements for real API responses.
The configured Redis endpoint is used only with a fresh random namespace plus
the test MongoDB fingerprint. No application database, existing cache namespace,
production API, hosting plan or provider availability setting is touched.

The validator uses Node's test-only module interception to observe real node-redis
clients and inventory exact touched keys. Positive connections, readiness, Lua
publications and cache hits all execute against Redis. During the outage phase it
destroys only its own application connection and temporarily rejects its own new
connection attempts. It never stops or reconfigures Upstash. The interception is
confined to the validator process and requires the script's test flag; production
startup scripts are unchanged. See the official [Node test-module API](https://nodejs.org/download/release/v24.20.0/docs/api/test.html#mockmodulespecifier-options).

To observe actual Redis HTTP hits, a process-only wrapper initially declines
memory promotion of completed read-cache results. It does not alter cached/source
payloads, keys, policies or authorization. Promotion is then restored to check
normal memory hits. This avoids misreporting an L3 hit as proof of Redis reuse.

Checks include:

- Real client connection/readiness and application Lua publication.
- Stats, live-booking timeline and company-scoped booking-revenue HTTP cache hits.
- Exact cached-versus-source JSON equality and cache-disabled baseline parity;
  only the revenue endpoint's existing volatile `generatedAt`, `summary.today.to`
  and `summary.last7Days.to` are excluded from independent fresh-baseline comparison.
  The two range ends are verified equal to that response's `generatedAt` before
  normalization. Every financial field stays in the comparison. Cached-versus-source
  HTTP comparisons include all timestamps unchanged.
- MongoDB command observation confirms cache hits avoid controller data reads;
  authentication still executes before cache lookup.
- Distinct company payment fixtures remain distinct across the same protected
  URL, followed by correct repeated hits for each authorized identity.
- Anonymous/invalid-token 401 and same-role denied-business 403 responses cannot
  reuse a warmed protected response. Permission revocation blocks a warm token.
- Validator-only outage: source reads return a newly committed fixture change,
  deferred invalidation stays fenced, and repeated requests retain source fallback.
- Recovery without HTTP traffic, followed by publication and a Redis HTTP hit
  containing the post-mutation result.

Temporary metadata expires after five minutes, payloads retain their normal
resource TTLs and leases expire normally. After closing the test app, exact tracked
random-namespace keys are unlinked. There is no scan, `KEYS`, `FLUSHALL`, `FLUSHDB`,
index synchronization or production data deletion. Failure output uses a fixed
stage and safe error class rather than credentials or raw provider messages.

## Execution evidence

The final application run **passed**, with every check true and complete exact-key
cleanup. It used the configured Upstash endpoint, real node-redis protocol, actual
Express/auth/RBAC/controllers and a disposable local MongoDB replica set.

| Verified application observation | Result |
| --- | --- |
| Actual client connects / acknowledged ready events | **2 / 2**, initial connection plus automatic recovery |
| Final application cache status | **ready** |
| Application Redis publications / hits | **5 / 8** |
| Source bypasses during injected outage | **2**, both returned real post-mutation MongoDB data with HTTP 200 |
| Redis timeouts / cache protocol failures | **0 / 0** in the final 400ms run |
| Acknowledged invalidations / pending dirty fence | **6 / false** |
| Stats / live bookings / booking revenue | Source publication followed by Redis HTTP hits |
| Memory-layer compatibility | Genuine memory HTTP hit after restoring normal promotion |
| Source/cached response contract and financial parity | Passed; exact cached JSON, independent fresh baseline with only the three verified moving timestamps normalized |
| Company isolation | Distinct company payment fixtures returned their own values before and after repeated cached reads |
| Anonymous / invalid token / denied business | **401 / 401 / 403**, no cached-response header |
| Immediate permission revocation on a warm signed token | **403**, no cached-response header |
| Outage recovery without HTTP traffic | Passed; background retry established a real replacement connection and acknowledged the fence |
| Post-recovery mutation consistency | New source result published and returned by a subsequent Redis HTTP hit |
| Temporary key cleanup | **Complete** |

The observed MongoDB controller-read count was 41 across fixture baselines, source
misses and outage reads. Individual Redis HTTP hits were checked to add **zero
controller data reads**; this does not mean authorization was skipped or that
authentication/permission reads must never access MongoDB.

Earlier attempts were not reported as passes: the first exposed a validator hook
issue with Node's cached CommonJS module namespace; a credential-free probe showed
that uncached interception with explicit CJS/named exports worked, and the validator
now checks its hook before launching the app. Another attempt correctly rejected
fresh revenue comparisons until the existing moving summary timestamps were
handled explicitly. A subsequent run reproduced a 200ms application command timeout
and safely fell back. The final measured 400ms run completed all assertions.

The existing MongoDB-memory-server cleanup emitted `MongoNetworkError: read
ECONNRESET` from its own internal shutdown connection. The application closed, the
disposable replica set stop resolved, exact Redis cleanup completed and the command
exited 0. This fixture teardown diagnostic is recorded separately from application
Redis failures; it was not suppressed or counted as a successful cache operation.

This is a small functional verification, not a production capacity test, a full
route audit, a p95 uptime guarantee or proof of 20ms navigation. Command timing is
end-to-end from this process and includes client/event-loop/network scheduling,
not pure Redis CPU processing. Its 43-sample p95 is not a production distribution.

## Modified files and rollback

Phase 7 adds `scripts/validate-redis-application.mjs`, its opt-in `package.json`
script, and this report; updates the private local command budget and explanatory
`.env.example` comments; and links the report from the backend Redis guide.
Runtime API/controller/auth/financial modules are unchanged by this validation
stage. Earlier fixes remain in:

- `src/config/redis.js`, `.env.example`, and private local timeout values:
  independent bounded connection/command configuration.
- `src/app.js`, `src/server.js`: environment initialization and safe startup checks.
- `src/services/redis.service.js`, `src/services/redisDiagnostics.js`: persistent
  single-flight lifecycle, deadlines, cancellation, recovery and sanitized logs.
- `src/realtime/redisReadCache.js`, `src/realtime/responseCache.js`: bounded
  cache-aside execution, scoped keys, invalidation fencing and compatible memory reuse.
- `scripts/diagnose-redis.mjs`, `tests/redis-service.test.mjs`,
  `tests/redis-read-cache.test.mjs`, `tests/redis-diagnostics.test.mjs`,
  `tests/redis-environment.test.mjs`, `tests/response-cache-policy.test.mjs`,
  and their phase reports: focused connection, confidentiality and consistency
  checks. Prior frontend `REDIS-SETUP.md` documentation was also updated in earlier
  phases; frontend UI/source is unchanged by Phase 7.

To remove validation, remove only its package script, validator and report. To
bypass the local command adjustment, restore `REDIS_COMMAND_TIMEOUT_MS=200` and
restart, accepting the measured risk of local command fallback. Do not revert
the cold allowance to the original 300ms. To
bypass optional Redis, set `REDIS_ENABLED=false` and restart normally; MongoDB and
existing bounded memory behavior remain. Do not flush shared Redis or broadly
restore repositories with other uncommitted work. Production rollout remains a
separately authorized operation.

Restart the local backend normally so its running process reads the persisted
10000ms connection / 400ms command values. The validator used exactly those values
before the local file update; no duplicate full validation is needed to verify
the same budget. A separate post-edit dotenv configuration check confirmed
enabled/configured/TLS true, 10000ms connection, 400ms command and 5000/60000ms
retry bounds without printing connection values. For production, retain the existing setting initially and measure
from the actual backend region before independently choosing a bounded command
deadline. No host environment was inspected or modified here.
