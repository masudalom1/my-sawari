# Phase 4: independent Redis connection and command deadlines

Implemented December 15, 2026 using the existing node-redis 6.4.0 client. No new
dependency, production deployment, hosting setting or credential was changed.
Only the nonsecret local connection-timeout setting changed in the private
environment file; its credentials were preserved.

## Decision and effective configuration

The original **300ms** deadline was demonstrably too short for the user's **411ms**
successful standalone handshake. Phase 1 corrected it to **1500ms**. That setting
was above the measured successful connections, and this phase does not claim a
new observed 1500ms connection failure. At the user's request, cold connection
establishment now allows **10000ms** to accommodate variable DNS/TCP/TLS/auth
startup, separately from steady-state cache latency.

| Budget | Current value | Scope |
| --- | --- | --- |
| `REDIS_CONNECT_TIMEOUT_MS` | **10000ms** default and explicit local setting; accepted range 50–30000ms | Native socket setup plus the transport's bounded complete `connect()` promise |
| `REDIS_COMMAND_TIMEOUT_MS` | **200ms**, unchanged; accepted range 25–2000ms | Each cache command, including recovery-epoch acknowledgement; covers waiting for the reply through the transport's outer deadline |
| Reconnect cooldown | Existing 5–60s with capped jitter | Traffic-driven recovery after an actual failure, with one shared connection attempt |
| Command queue | Existing maximum 128, offline queue disabled | No replay while disconnected; per-command cancellation and socket retirement on deadline |
| Source admission | Existing 8 active / 64 waiting / 2s queue deadline | Authoritative source fallback remains bounded |

The previous configuration rejected a requested 10000ms value because its upper
bound was only 5000ms, silently reverting to 1500ms. The configuration validator
and diagnostic CLI now accept the intended 10000ms value. Explicit smaller
operator budgets remain supported; invalid values use the documented default.

Both connection deadlines use the same configuration value; warm commands do not
inherit it. A 10-second maximum is not a delay: a successful 300ms handshake
returns immediately. A cold request sharing an unsuccessful initialization can
wait up to the connection deadline before existing source fallback; a longer
connection allowance deliberately increases that cold-outage wait. It does not
certify a fast cold API response. Warm HTTP requests reuse the persistent client.

The [official node-redis production guide](https://redis.io/docs/latest/develop/clients/nodejs/produsage/)
documents separate socket connection configuration and per-command cancellation.
Its examples include a 10-second connection timeout. The installed client was
also inspected: aborting a command after it has been sent is not enough by itself
to guarantee that the reply wait is released. This transport retains its outer
deadline and forcibly retires the socket on timeout, flushing pending client
work instead of leaving an abandoned reply wait behind.

## Independent warm measurement

One diagnostic execution used the actual application transport and cache Lua
protocol in a random, expiring namespace, with no Express HTTP requests or MongoDB
connection:

```powershell
npm run diagnose:redis -- --warm-samples=20
```

| Observation | Result |
| --- | --- |
| Sequential warm read attempts / Redis hits | **20 / 20** |
| Source fallbacks | **0** |
| Warm hit latency, minimum / p50 / p95 / maximum | **72 / 79 / 85 / 88ms** |
| Application connections / ready events | **1 / 1** |
| Total cache commands | 32 |
| Transport timeouts / cache protocol failures | **0 / 0** |
| Cold application connect / recovery epoch | 269 / 99ms |
| Separately timed baseline connect | 957ms, PONG |
| Initial read / repeat / invalidated read | Source / Redis hit / fresh source |
| Temporary-key cleanup | Complete |

Warm hit timing includes the cache read wrapper, one Redis read-script round trip
and its local decoding; it is not pure Redis CPU time or HTTP latency. The first
transport operation took 575ms including lazy module/connection/recovery work,
so it is excluded from the warm sample. Quantiles use nearest rank over successful
hits only; fallback counts are shown separately and any fallback fails the probe.

The independent **200ms** budget exceeds twice this sample's maximum and was
retained. No command deadline was increased merely because TLS setup takes
411ms. This is a small local sample from one time window, not a production
distribution, uptime guarantee or proof of a 20ms route target. Production tail
latency should be checked from the actual backend region before separately tuning
its cache-command budget.

The optional sample count is bounded to 1–30. Samples reuse the same transport;
temporary payloads last 30 seconds while sampling, metadata expires after 60
seconds and leases after ten seconds. Normal diagnostics retain their previous
five-second payload TTL. Only explicitly tracked random-namespace keys are
unlinked at exit. Application cache epochs and real data are never modified.

## Cleanup and correctness checks

The connection singleton, single-flight initialization, epoch fence, active
identity checks, exponential backoff and terminal shutdown from Phase 3 remain.
No per-API reconnect, retry timer, library replacement, financial retry or
independent cache layer was introduced. Existing behavior is verified rather
than replaced with a second timeout mechanism.

Added focused tests exercise a simulated nine-second successful connection shared
by several callers, one ten-second timeout rejecting all connection waiters, a
warm operation expiring at 200ms, and shutdown immediately cancelling a pending
ten-second connection. Simulated time avoids waiting ten real seconds per case.

A real node-redis loopback fixture acknowledges connection/recovery commands,
then intentionally withholds replies to two already-sent commands. It verifies
that the 200ms deadline rejects both operations, closes the TCP socket, and leaves
no connection or command replay during cooldown. Its test-process guard is
separate from the application deadlines and permits loading the real dependency.

| Focused verification | Final result |
| --- | --- |
| `tests/redis-service.test.mjs` | **35 passed**, zero failed, zero skipped; includes the real in-flight socket timeout fixture |
| `tests/redis-environment.test.mjs` | Five checks passed after a targeted retry; two direct-app-import checks still exceed their existing 20-second child-process guard |
| Live warm-cache diagnostic | Passed, 20/20 warm hits, zero failures and complete cleanup |

The initial combined run had three environment startup timeouts. Retrying those
checks alone resolved native/dotenv parity; both direct `app.js` import cases
still timed out. An isolated import probe with Redis disabled did not finish
module initialization within a separate 60-second diagnostic guard. No listening
server, real Redis connection or application database was used by that probe.
The exact import stall remains unverified; it is not evidence that a Redis
command needs a longer deadline. One isolated installed-client module load also
took about 15 seconds before any Redis connection operation. The environment
test limits were not raised or their assertions suppressed to report success.

The complete environment regression gate is therefore **not green**. These
startup limits are recorded separately from the passing Redis-specific tests and
live network measurements. Historical Phase 1–3 reports retain their original
settings and results; this report supersedes their connection-budget recommendation.

## Files and operator steps

- `src/config/redis.js`: 10000ms connection default and bounded validation.
- `.env.example`: connection/command separation documented with current values.
- Private `.env`: only the explicit connection budget changed to 10000ms.
- `scripts/diagnose-redis.mjs`: accepted connection range, aligned diagnostic
  baseline, optional bounded warm sampling and hit-only quantiles.
- `tests/redis-service.test.mjs`: timeout bounds and focused cleanup/deadline tests.
- Backend Redis guide, frontend `REDIS-SETUP.md`, and this report: current policy.

Restart the local backend normally to load the changed environment. For a
separately authorized production rollout, set the backend host's
`REDIS_CONNECT_TIMEOUT_MS=10000`; retain `REDIS_COMMAND_TIMEOUT_MS=200` unless
actual backend-region command measurements justify a different bounded budget.
Existing explicit host values override code defaults. No host settings were
accessed or changed here, and no secret needs to be rotated.

To reverse this timeout choice, restore `REDIS_CONNECT_TIMEOUT_MS=1500` and the
matching default/example while retaining Phase 3's socket cleanup and independent
command deadline. To bypass optional Redis entirely, set `REDIS_ENABLED=false`
and restart. Do not flush shared Redis. No database, cache-data or infrastructure
rollback is necessary.
