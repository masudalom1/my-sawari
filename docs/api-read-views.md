# Backward-compatible website read optimizations

The registered prefix is `/api/v1`. Authentication and existing role/permission
middleware run before controllers. No mutation route or mobile response was replaced.

## Activity History

`GET /api/v1/activity-logs` retains the existing full records and pagination.
All previously supported search, date, actor, entity, outcome, method, page, limit
and sort parameters retain their behavior. Unrecognized `view` values retain the
legacy full response, as they did when `view` was ignored.

The website opts in with `GET /api/v1/activity-logs?view=summary`.

- Response envelope remains `{ success, data, pagination }`.
- Each row includes `_id`, `createdAt`, `actorName`, `actorRole`, `action`,
  `entityType`, `entityId`, `outcome`, `statusCode`, `method`, `path`, `summary`
  where recorded, plus integer `changeCount`.
- Full `changes`, arbitrary request/response snapshots and internal metadata are
  omitted. Search still matches the complete stored changes before pagination.
- Default page size 25, maximum 100, complete matching count and existing stable
  sort with `_id` tie-breaker are unchanged.

`GET /api/v1/activity-logs/:id/changes` returns
`{ success: true, data: { _id, changes } }`. `:id` is the Activity Log document's
MongoDB ID, not its business `entityId`. It returns 400 for malformed IDs and 404
for missing records. Both endpoints retain the existing **SUPER_ADMIN** boundary
and `Cache-Control: private, no-store`. The changes response contains no arbitrary
historical request/response snapshots. The website requests it only on expansion,
cancels obsolete reads and keeps the existing inline field comparison display.

The frontend also accepts an older backend's full `changes` array, allowing a
staggered deployment without requiring the new changes endpoint for legacy rows.

## Existing dashboard reports

The default payment import and booking-sheet JSON fields remain unchanged. Database projections
now include only the nested fields used by their existing response formatters.
Payment amounts, allocation, linking, full-scope ledger totals, filters and exports
retain their existing implementation. The booking-ID query executes once; its
dependent ledger begins without waiting for independent page/count/summary reads.

`GET /api/v1/dashboard/payments/import?view=revenue` is an opt-in website response
under the existing `revenue.view` permission. It preserves the complete receipt set,
amounts, types, methods, breakdowns, collection flags/amounts, created dates, booking
IDs, vehicle snapshots, notes and UPI suffixes. It returns `booking.bookingAmount`,
`customer.fullName` and each `collectionHistory[].amount`, omitting unused snapshot
dates/customer mobiles/history channel/date fields and the unused `channelSplit`.
The website engine already derives its report split from the retained breakdown.
No history amounts are aggregated, rounded, capped or dropped. In particular, a later
payment's booking snapshot remains available when filtering an earlier report range.
Default requests retain the full legacy fields; other unrecognized views stay legacy.
The response envelope/count/linking rules are unchanged. A frontend parity test checks
normalized data and complete report output across date ranges and grouping modes.

## Authentication and transport

Concurrent cold user/policy reads share a query only under the existing active
change-stream cache policy. Entries remain bounded to 60 seconds, change-invalidated,
and bypassed when the cache/stream is disabled. Consumers receive independent copies.
JWT verification and active-user/role checks still run for every request.

Allowlisted CORS preflights advertise `Access-Control-Max-Age: 600`. This caches
preflight policy, not API data or authorization decisions. Allowed origins, credential
rules, headers, security middleware and compression remain intact. No mutation
retry or new token-refresh behavior was introduced.
