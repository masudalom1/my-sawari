# Availability and graceful shutdown

Implemented 2026-12-14 for the existing persistent Express process. No hosting
configuration, application data, real environment file or production deployment
was changed.

## Health checks

`GET`/`HEAD /health/live` returns 200 while HTTP is serving.
`GET`/`HEAD /health/ready` returns 200 only when Mongoose's connection state is
connected and the process has not begun shutdown; otherwise it returns 503.
Bodies contain only a status value, with `Cache-Control: private, no-store`.

The availability router runs after CORS and Helmet, before logging, body parsing
and API quotas. It does not query MongoDB or open Redis connections. Untrusted
origins are still rejected; protected business routes retain authentication and
RBAC. Optional Redis failure does not make the application unready. Driver state
can lag a new connection failure and cannot establish query latency, replica lag,
financial freshness or the health of every external integration.

After an approved source deployment, the proposed native Render health-check path
is `/health/ready`. Do not configure a path missing from the currently deployed
version or add artificial keep-alive traffic.

## Shutdown order and deadline

`src/utils/serverLifecycle.js` provides a single shared drain state and one
shutdown promise for SIGTERM/SIGINT. Shutdown:

1. Marks readiness unavailable and rejects new business work with 503,
   `Retry-After: 1`, `Connection: close` and private/no-store headers.
2. Stops accepting HTTP connections and disconnects Socket.IO transports.
3. Waits for admitted HTTP work, keeping the change stream active.
4. Stops realtime services, closes Redis and closes MongoDB, in that order.
5. Exits zero after success or nonzero after cleanup failure/deadline expiry.

`SHUTDOWN_TIMEOUT_MS` defaults to **25000**; accepted integer values are
1000–290000. Invalid values retain the default. Keep it below the hosting
platform's actual termination window. Repeated signals share the same operation.
Cleanup errors report the failed step without driver messages or credentials.

The source default fits Render's normal 30-second termination window. For the
existing 180-second report-read budget, the proposed coordinated manual settings
are **platform `maxShutdownDelaySeconds: 240`** and **backend
`SHUTDOWN_TIMEOUT_MS=230000`**, subject to deployment approval and platform support.
Do not extend only the application timeout. Render permits up to 300 seconds;
services with persistent disks cannot customize it.
[Render shutdown settings](https://render.com/docs/deploys)

Any bounded deadline can interrupt longer work. This change does not retry
financial mutations, alter transaction semantics or guarantee a response after a
client disconnect. The existing read deadlines, pool configuration and startup
MongoDB readiness remain unchanged.

## Checks and operations

- `tests/server-lifecycle.test.mjs`: six isolated tests for status/auth ordering,
  early drain rejection, native HTTP drain, idempotence, failure/deadline and bounds.
- `tests/availability-integration.test.mjs`: mounted app against disposable MongoDB,
  checking CORS/Helmet, quota exclusion, protected-route 401 and actual disconnect.
- `tests/realtime.test.mjs`: existing transaction/tenant/permission coverage plus
  an authenticated WebSocket disconnect check that leaves HTTP and the Mongo
  watcher active until HTTP draining finishes.

The focused lifecycle, Mongo connection, Redis service/cache and realtime runs
passed **62 tests**, with one explicit live Redis integration skip. Existing
fixture teardown warnings were visible. No configured application database or
production Redis instance was used.

For capacity, regions, authenticated TLS Redis provisioning, Vercel settings,
scaling gates and the precise manual cutover procedure, see the
[Phase 19 infrastructure runbook](../../dashboard-my-sawari/docs/performance-optimization/39-production-infrastructure-2026-12-14.md).
Do not deploy, change paid plans or migrate regions merely to apply this document.
