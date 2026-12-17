# HR creation, Redis and background report repairs

## Deployed database correction

The employee-creation 503 was a real, undeployed index prerequisite. Before this repair, all 12 active HR collections were absent in the configured database `data`, and all 45 registered shared HR indexes were missing. The four indexes checked first by `assertHrConstraints` were:

- `hr_shared_operation_idempotency`
- `hr_shared_operation_actor_history`
- `hr_shared_audit_entity`
- `hr_shared_audit_actor`

The exact path was `employee.controller.js` -> `mutateEmployee` -> `hrOperation.service.js:78` -> `assertHrConstraints`. It threw `ApiError`, HTTP 503, at stage `index_constraints`, before starting the transaction. Neither the employee form nor Redis caused this failure.

The current user request authorized the actual repair. A fresh metadata/duplicate plan was inspected, then applied with the existing reviewed, additive migration tool:

```powershell
node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=data --plan=docs/hr-index-plan-2026-12-17-remediation.json --sha256=925f31ae24779c0f903c2a8515a98101cbaca34dca87e669f12a90d5b4e64cd6 --review-reference=user-request-2026-12-17-hr-remediation
```

The review reference identifies this user request; it does not represent a separate external approval ticket. Source definitions, target fingerprint, preserved index catalog and all 16 unique-index conflict checks passed immediately before creation. Result: **45 indexes created, `indexesPresent: true`, `ready: true`, empty `indexReview`**. No index was dropped and no employee/financial record was inserted, edited or deleted by this deployment. No future/report-only collection was included.

The post-deployment read-only report is [hr-readiness-verified-2026-12-17.json](hr-readiness-verified-2026-12-17.json). It prints expected source definitions and actual sanitized index metadata. Foundation, employee-model and all-index readiness pass, with usable replica-set transactions and no gate exception. Successful inspection and creation establish that the configured account has the permissions needed for this deployment.

The explicit target was the database selected by this backend's configured URI, verified as `data` and bound by the plan's credential-free cluster/database fingerprint. A later metadata-only check found 6,131 payments and 3,594 bookings, compared with 6,129 and 3,593 in the supplied earlier log. This is consistent with the configured operational dataset receiving new activity; no alternate URI or database override was introduced.

There were no incompatible company indexes in this target. The checker already compares definitions rather than requiring matching names, and does not cache readiness in Redis or process memory. `autoIndex` remains disabled deliberately. Startup now reports HR readiness, and reports missing definitions/actual metadata on failure; it never executes automatic DDL. Every write-boundary guard remains active.

No standalone employment-term or payroll-profile model was added. Existing embedded Employee fields and salary revision records remain authoritative. Shared HR access continues to use JWT authentication and exact existing RBAC permissions, without company assignment.

## Redis repair

The documented Redis client was missing from both the runtime dependencies and installation. An actual dynamic import failed with `ERR_MODULE_NOT_FOUND` before any socket was created, matching `client_init`, `unknown`, approximately 5 ms. Restored exact `redis: 6.4.0` and its lockfile entries, using installation with lifecycle scripts disabled. Missing dependencies now receive a fixed `client_dependency` diagnostic instead of an unclassified failure, without exposing module paths, URLs or provider messages.

`app.js` also loaded dotenv after importing services. It now uses the same first-import `dotenv/config` preload as `server.js`, honors `DOTENV_CONFIG_PATH`, and does not override injected host settings or perform a second default-file load.

After restoring the client, the configured 400 ms command deadline exposed a separate latency issue: a live command timed out at 426 ms. A bounded 1000 ms sample passed, so the local non-secret setting `REDIS_COMMAND_TIMEOUT_MS` was updated to **1000**. The 10000 ms connection deadline, verified TLS, offline-queue prohibition, background recovery, circuit breaker and authoritative fallback remain in place. Other deployment hosts should carry the same setting if they exhibit this measured latency; credentials and service URLs were not changed.

The final live check used the configured values and ten warm reads: **10 Redis hits, zero source fallbacks, zero timeouts/failures**, 91 ms p50 and 404 ms maximum. Ping, cache publication, invalidation and recomputation passed. Only random expiring diagnostic keys were touched, with exact-key cleanup completed. See [redis-verified-2026-12-17.json](redis-verified-2026-12-17.json). The diagnostic CLI now supports bounded `--command-timeout-ms` overrides for measurement without editing configuration.

The test harness explicitly disables external Redis by default. Deliberate live diagnostics still use their isolated random namespaces.

## Snapshot and authentication performance

The old booking snapshot builder launched four full financial result reads and a user lookup. Each invalidation created a new cache generation; a new generation could start another full build while an older one was still running. Startup launched multiple report groups together, and ordinary auth writes incorrectly included `staff`, scheduling more booking rebuilds.

- Added a background snapshot reader with a single build lock across invalidations. A write immediately retires the cached value; a result built across that write is discarded. One replacement can be scheduled after a 30-second cooldown. Automatic warming stops after five minutes without booking-sheet demand, and startup warming alone does not establish that demand.
- Cold/missing snapshots use the existing indexed booking-payment controller path immediately while warming proceeds. Foreground requests do not wait for the full snapshot. Only a fresh snapshot is eligible for reuse, and stream loss disables reuse. Failed and oversized builds cannot cause tight retry loops; the snapshot has a 25 MiB admission limit and existing bounded query entries.
- Reused the existing packed MongoDB read transport for the four snapshot datasets. The same filters, positive projections, BSON values, financial reconciliation and company ownership rules are preserved. This reduces transfer payload without adding unbounded parallel queries.
- Startup report groups run in sequence with short gaps instead of all starting together. Login, password and permission-only requests no longer invalidate staff-name report dependencies. Actual directory/name/role/status/deletion changes still invalidate them.
- Kept change-stream-gated user/policy caches and request-local permission sharing. Added generation checks so a known revocation during authentication or between permission guards cannot reuse an earlier grant. HR commands still reauthorize inside their existing transaction. Missing refresh request bodies now return the existing 401 instead of a TypeError.

The supplied 6.7-second production permission request and 48-53-second full snapshot timings were not replayed using the screenshot token. Disposable HTTP tests verify permission cache reuse, immediate revocation, and serving foreground requests while the full snapshot is intentionally blocked. Their local timings are not deployed latency claims. Existing opt-in `PERF_SERVER_TIMING=on` remains available to measure authenticated requests after restarting the running backend; it reports durations/counts without query values.

## Verification and use

**154 distinct targeted checks passed**, with one optional live-Redis test skipped in the fixture suite. The separate configured Redis diagnostic passed all ten warm reads and its invalidation/cleanup checks.

| Final verification | Result | Workspace log |
| --- | --- | --- |
| Redis, environment, dependency, HR readiness and initial snapshot suite | 84 passed; 1 optional live test skipped | `.hr-remediation-unit-check.log` |
| Final snapshot behavior, including idle demand | 6 passed, of which 5 repeat the initial snapshot suite | `.hr-remediation-snapshot-check.log` |
| Real Express/MongoDB API, deployment, packed reads and permissions | 37 passed | `.hr-remediation-integration-check.log` |
| Realtime permissions, reviewed migration and Socket.IO | 32 passed | `.hr-remediation-security-check.log` |

Coverage includes employee creation/optional fields/409 conflicts, the intentionally missing-index 503 before any write, duplicate-safe additive index deployment, invalidation during a build, foreground service while a full build is blocked, packed-read equivalence, auth cache sharing/revocation, environment loading and Redis recovery. API/financial fixtures use disposable local MongoDB replica sets. Existing unrelated ownership boundaries are covered by realtime company-room and expense/wallet invalidation tests. MongoDB-memory-server occasionally emits an `ECONNRESET` during replica-set teardown; the final suites exit successfully with zero failing or cancelled tests. Source syntax checks and `git diff --check` pass.

Restart the backend process to load the restored dependency, source changes and local deadline. Keep the open Add Employee page and use **Retry original request**, preserving its idempotency identity. No real employee payload or screenshot bearer token was replayed during this repair. The existing UI and payroll formulas were not changed.

For another database, generate and review its own plan, then use the explicit migration tool. Do not copy this target fingerprint/digest to a different environment, use `syncIndexes`, or disable the write guard.
