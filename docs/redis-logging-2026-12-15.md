# Phase 6: safe Redis diagnostic logging

Implemented December 15, 2026. The existing Redis client, timeouts, retry policy,
MongoDB fallback, invalidation fences and authorization rules are preserved.
No dependency, credential, environment value or production setting changed.

## Lifecycle messages

The normal enabled startup path can emit:

```text
[redis] Configuration loaded
[redis] Connecting...
[redis] Connection ready
[cache] Redis distributed cache enabled
```

Configuration is logged once by the backend entry point after the existing
first-import dotenv preload and environment validation. Its structured details
contain only enabled/configured/TLS booleans and numeric connection/command
deadlines. It does not open a connection. Intentional disablement emits
`[cache] Redis distributed cache disabled`; an enabled feature with an absent or
invalid URL instead produces the corresponding missing/invalid configuration warning.

Connection initialization remains lazy and single-flight. The connection-ready
message follows both client readiness and acknowledged recovery epoch rotation,
rather than the raw client `ready` event. The distributed-cache message comes from
the configured singleton's recovery callback. It means the layer is enabled;
individual requests still obey change-stream health, dirty invalidation fences,
scope checks, expiry and resource policy. It does not imply a cache hit or fresh
MongoDB data. Existing health queries remain passive.

Each of the three fixed lifecycle events is limited to once per 60 seconds per
process logger. Rapid reconnects can therefore omit repeated lifecycle messages;
private health counters/state still update on every attempt and success. Rate
tracking has only three fixed event slots and never retains request/cache keys.

## Failure classification and volume

The transport emits the actual recognized failure class, then the circuit state:

```text
[redis] DNS resolution failure; using cache fallback
[redis] Circuit breaker open
```

| Recognized condition | Safe label |
| --- | --- |
| Cold `connect()` deadline / connection timeout error | Connection timeout |
| Warm command deadline | Command timeout |
| Recovery epoch command deadline | Recovery epoch command timeout |
| Idle socket timeout | Socket timeout |
| `WRONGPASS` / `NOAUTH` | Authentication failure |
| Known certificate errors / TLS or SSL error-code families | TLS failure |
| `ENOTFOUND` / `EAI_AGAIN` / `EAI_FAIL` | DNS resolution failure |
| Refused/reset/broken/unreachable socket | Network connection failure |
| `NOPERM` | Redis command permission failure |
| Client offline/closed or explicit not-ready check | Redis not ready |
| Enabled feature without a URL | Missing configuration |
| Enabled feature with an unsupported/invalid URL | Invalid configuration |
| Retry cooldown | Circuit breaker open |
| Unrecognized provider failure | Unclassified Redis failure |

The allowlist selects fixed labels; unrecognized provider text is never printed.
Failure metadata permits only known phase/operation/reason values and nonnegative
integer timeout/elapsed durations. Circuit output contains only its numeric retry
delay. The transport retains its existing single warning batch per 60 seconds;
each batch has a cause line and a circuit-state line. Cooldown reads never emit a
new warning or overwrite the original failure with a generic circuit-open reason.
Direct command callers can identify cooldown via `REDIS_CIRCUIT_OPEN`; the existing
error message and fallback behavior remain compatible.

Normal misses and hits emit no per-request logs. A healthy Redis miss increments
the existing miss counter; a failed read updates failure/connection diagnostics,
and unavailable admission uses the existing bypass counter. The response's legacy
source/miss markers are preserved. Source/MongoDB failures are not relabeled as
Redis failures or automatically retried. Configuration and lifecycle messages do
not assert that MongoDB reads or a route transition finished.

No full error object, stack, provider message, URL, hostname, username, password,
JWT, namespace, cache key, filter, tenant identifier or payload is passed to a
diagnostic sink. Logging is built from selected primitives rather than redacting
arbitrary strings. Sink exceptions are contained so logging cannot break recovery.
The opt-in Redis diagnostic deliberately suppresses lifecycle output and retains
its machine-readable JSON report with the existing safe health metadata.

## Verification

Focused command:

```powershell
node --test --test-isolation=none --test-concurrency=1 tests/redis-diagnostics.test.mjs tests/redis-service.test.mjs tests/redis-read-cache.test.mjs
```

Result: **69 passed, zero failed, one opt-in live Lua integration test skipped**.
The eight logging tests cover configuration secrecy, intentional disablement,
missing/invalid configuration, fixed failure labels, connection/command timeout
distinction, metadata allowlisting, lifecycle rate bounds, failed sinks and actual
cache-miss-versus-outage flow. Repeated cooldown/fallback calls produce no additional
logs. Existing lifecycle tests also verify DNS classification and that raw socket
readiness cannot log connection-ready before epoch acknowledgement.

Tests use fixture-only credentials, injected clients and disposable local TCP
endpoints. No application database or configured Upstash endpoint was contacted.
Syntax checks passed for the logging module, transport, entry point and tests.
These are focused logging/cache regressions, not a complete application acceptance
run or a production latency claim.

## Files and operation

- `src/services/redisDiagnostics.js`: centralized fixed labels, selected metadata,
  bounded lifecycle logging and isolated sinks.
- `src/services/redis.service.js`: lifecycle calls, safe DNS classification,
  retry-delay metadata and identifiable circuit-open errors; warning rate retained.
- `src/realtime/redisReadCache.js`: enabled message on singleton epoch readiness.
- `src/server.js`: one sanitized startup configuration summary and explicit
  missing/invalid/disabled states.
- `scripts/diagnose-redis.mjs`: keep the diagnostic JSON-only.
- `tests/redis-diagnostics.test.mjs` and `tests/redis-service.test.mjs`: focused
  logging, rate, confidentiality and readiness checks.
- Backend Redis guide and this report: current operator documentation.

Restart the local backend normally to load the changes. No new environment flag
is required. If a failure occurs, inspect the fixed cause/phase/deadline and
private health counters; do not paste connection values or enable raw provider
error logging. Last-failure metadata remains historical after recovery, while
health status and retry delay reflect the current state.

To roll back, revert only this phase's diagnostic imports/calls, classifier,
metadata/error-code additions and test/doc hunks together. Preserve earlier TLS,
timeout, cancellation, background recovery and generation-fence repairs and all
other uncommitted changes. Disabling Redis still uses `REDIS_ENABLED=false` plus
a normal restart. No database, infrastructure or secret rollback is required.
