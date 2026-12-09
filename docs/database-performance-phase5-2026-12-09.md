# Phase 5: MongoDB performance, 9 December 2026

## Outcome and deployment status

Implemented two application query optimizations: Extension Requests enriches only
the visible page where filters permit, and grouped Team Expense reuses identical
summary aggregations. Authorization, response contracts, global totals and write
workflows are preserved. Prepared a measured, explicit index deployment manifest.
**No indexes or records in the configured database were changed. Production index
builds require approval after reviewing this report and the exact target.**

The configured database was inspected read-only: 69 actual collections and 18
bounded representative query shapes. The isolated test app registered 28 models;
their actual collection names, schema fields and declared indexes are captured in
the evidence. The fixture contains 6,000 documents in each of 17 measured
collections, using MongoDB 7.0.14. This is controlled diagnostic evidence, not a
production p95 or a complete workload/scale reproduction.

## Confirmed configured-database plans

These are individual `executionStats` observations, before any proposed index
build. Sample IDs and values were used internally and never exported. A zero-row
query is not evidence that its full business dataset is small. There is no
unrestricted profiler, database write, migration or index command in this audit.

| Query shape | Server ms | Docs examined | Keys examined | Returned | Scan / blocking sort |
|---|---:|---:|---:|---:|---|
| Activity default page | 40 | 7,563 | 0 | 25 | Collection scan + sort |
| App Users page | 0 | 137 | 0 | 20 | Collection scan + sort |
| Exact customer mobile lookup | 0 | 1 | 1 | 1 | Index scan |
| Company employee directory | 0 | 33 | 0 | 32 | Collection scan |
| Employee ownership audit history | 3 | 180 | 0 | 0 | Collection scan |
| Booking overlap candidate read | 2 | 1 | 4 | 1 | Index scan |
| Vehicle registration | 6 | 1 | 1 | 1 | Index scan |
| Handover company candidates | 2 | 20 | 20 | 20 | Index scan |
| Return by handover | 0 | 1 | 1 | 1 | Index scan |
| Membership by customer | 1 | 0 | 0 | 0 | Index scan |
| Customer activity by customer, date sort | 1 | 285 | 285 | 20 | Index scan + sort |
| Personal expense page | 0 | 258 | 0 | 9 | Collection scan + sort |
| Custom expense categories | 0 | 27 | 0 | 0 | Collection scan + sort |
| Wallet by employee | 0 | 1 | 0 | 1 | Collection scan |
| Wallet transactions | 1 | 77 | 0 | 4 | Collection scan + sort |
| Booking payment history | 0 | 0 | 0 | 0 | Index scan + sort |
| Booking extension requests | 1 | 0 | 0 | 0 | Index scan |
| Company active service tasks | 0 | 42 | 44 | 20 | Index scan + sort |

Values are MongoDB integer execution milliseconds, not network or API latency.
Zero milliseconds means below this measurement's resolution. Each execution is
bounded by `maxTimeMS: 3000`, reads run sequentially, and the diagnostic client
uses a separate two-connection maximum pool. Explain output saves only plan/work
metadata: no predicates, customer records, bank data, credentials, URIs or IDs.

Source: [configured-read-audit.json](performance/phase5-2026-12-09/configured-read-audit.json).

## Measured index candidates

The manifest is [readPerformanceIndexes.js](../src/config/readPerformanceIndexes.js).
It is **not executed by application startup** and does not change schemas or
mobile behavior. `autoIndex: false` remains in place.

| Collection and proposed key | Fixture docs before → after | Server ms before → after | Configured target plan |
|---|---:|---:|---|
| `apiactivitylogs {createdAt:-1,_id:-1}` | 6,000 → 25 | 22 → 4 | New build |
| `customers {mobileNumber:1}` | 6,000 → 1 | 11 → 2 | **Skip: already covered by unique `mobileNumber_1`** |
| `customers {createdAt:-1,_id:-1}` | 6,000 → 20 | 23 → 7 | New build |
| `users {businessName:1}` | 6,000 → 100 | 10 → 4 | New build |
| `rbacauditlogs {targetType:1,targetUser:1}` | 6,000 → 200 | 19 → 4 | New build |

Each after plan chose an index scan without a blocking sort; keys examined equal
the after document counts in this fixture. Full row IDs/order are equal before
and after for sorted pages; exact record sets are equal for unsorted reads.
The customer-mobile candidate is useful only for an installation missing that
index; it must not duplicate or replace the customer app's existing unique one.

The activity/customer date compounds follow the actual stable date + `_id` sort,
including reverse traversal. The employee-business key serves existing tenant
membership reads. Ownership history deliberately lacks a business-name predicate:
cross-business history is needed to reject ambiguous or moved employees. Adding
that predicate to fit an existing business-leading index would break isolation.
The new audit key supports that existing safe query instead.

These timings are single isolated explains, not percentiles. The tiny configured
user/audit collections currently have low scan latency; their indexes are justified
by the selective larger fixture and recurring ownership-query shape, not a claim
that today's small directory is slow. No extra index was added for every remaining
sort or low-selectivity filter.

Source: [isolated-query-plans.json](performance/phase5-2026-12-09/isolated-query-plans.json).

### Index deployment procedure — pending approval

1. Review the metadata-only plan with `node scripts/plan-read-indexes.mjs`.
   The recorded target has four new builds and one already-covered candidate.
2. Before production approval, identify the exact deployment/database, confirm
   current index inventory, free disk/replica health, write volume and the hosting
   maintenance window. Recheck with the production operator; local configuration
   does not establish a database's hosting role. Use a read-only account for
   diagnostics and an approved DDL account only for the build.
3. After approval, the operator runs
   `node scripts/plan-read-indexes.mjs --apply --database=<verified-name> --approved-index-build`.
   `--database` is verified against the URI's selected database before any build.
   Collection existence and name conflicts are checked before the first build.
4. The tool builds missing indexes **sequentially**. It skips equivalent normal
   indexes (including reverse/prefix coverage), and never calls `syncIndexes`,
   drops collections/indexes, changes data, or replaces unique/TTL/idempotency
   indexes. Partial, sparse, hidden or collated indexes are not blindly assumed
   to cover an ordinary query.
5. Watch build resource usage, replication lag and API write latency; pause further
   builds if they regress. Re-run bounded explains and ordinary authorized API
   parity checks after each approved build. Do not automatically remove an index
   as a rollback; removal needs a separately reviewed plan.

Impact: each added index consumes disk and cache and adds work to writes on its
collection. The compound `_id` suffix supports stable pagination at additional
storage cost. No production index size, build duration, disk headroom or write-rate
measurement was available; those remain operator checks, not estimated guarantees.
No historical data cleanup or uniqueness migration is included.

## Application query changes

### Extension Requests

[extensionRequest.service.js](../src/services/extensionRequest.service.js) now splits
mandatory booking authorization from optional display relationships. Booking
ownership still runs before counts and pagination, including missing-booking and
Super Admin behavior. Global status totals still cover all authorized records.

With no relationship-dependent search/category filter, handover, vehicle and
processor lookups run after the stable sort/skip/limit. With search or vehicle
category filters, enrichment remains before filtering so matching rows and counts
remain exact. Requested-return sorting still uses the original date fallback.
Details, approval, transactions, notifications and mobile contracts are unchanged.

In a separate 300-request fixture with two tenants and 30 orphan booking links,
the three display lookup stages each received **135 → 10** records. Each lookup
used `_id_`; booking authorization still examined 270 linked bookings. The source
request stream still scans the full collection because exact authorized global
statistics and the schema's booking-based ownership require it. A status index
alone would not remove that work.

Five alternating local database round trips measured a median **965.01 → 304.98ms**.
The one full explain reported **856 → 428ms**. Nested lookup stage estimates are
cumulative within their branch and must not be added as independent durations.
These are fixture measurements, not live API latency. Sixteen comparisons verify
exact output parity for both authorization scopes, pagination, all legacy status
aliases, date filters, requested-return sorting and relationship search/category.

Source: [extension-plans.json](performance/phase5-2026-12-09/extension-plans.json).

### Team Expense

[expenseController.js](../src/controllers/expenseController.js) now shares one
executed totals aggregation for the grouped dashboard when search is empty or
whitespace. Previously it sent the same aggregation twice. When search is active,
global and search-matching totals still execute separately. Status filter and
group-total semantics, ownership filters, all matching amounts, and record/member
pagination remain unchanged. The actual command-count regression verifies this
through the authenticated API, not just a mocked function count.

The existing bounded per-employee page reads were also measured. A proposed
`$unionWith` batch retained exact independent page offsets, sort, tenant scope and
financial rows and reduced 20 commands to one. However, on 2,520 fixture expenses
it increased the median local round trip **40.47 → 58.48ms**. It is **not shipped**;
the prototype exists only in a benchmark test. Reducing command count without
improving measured latency was not accepted as an optimization. The existing
employee-page reads remain a bounded N+1 pattern, not a claimed solved problem.

Source: [team-page-batch.json](performance/phase5-2026-12-09/team-page-batch.json).

## Collection/query coverage and remaining work

Actual registered names include `bookings`, `vehicles`, `handovers`,
`vehiclereturns`, `users`, `customers`, `memberships`, `expenses`,
`expensecategories`, `expensecounters`, `wallets`, `wallettransactions`,
`paymenthistories`, `servicetasks`, `extend_booking`, `customer_activity`,
`apiactivitylogs`, `rbacauditlogs`, `rolepermissions`, `cashhandovers`,
`maintenances`, `leads`, `leadhistories`, `leadactivities`, `refunds`,
`usermanagementlocks`, `referralqrs` and `qrtemplates`.
The JSON inventory records every field/index for these registered models and
the configured database's separate actual inventory. Extra legacy collections
were not assumed to belong to an active model or deleted.

- Bookings/availability: existing company/vehicle/status/date compound bounds
  the overlap query (19 fixture docs examined); all conflict checks stay intact.
- Vehicles: existing company/registration index examines one fixture document.
- Handovers: company/booking indexes and batched relationships exist; exact
  active-rental status depends on return/booking checks. A date sort inside a
  facet cannot be fixed by blindly adding a date index. No totals narrowed to
  the visible page.
- Vehicle returns: existing unique handover index bounds the linked-return
  lookup to one record; it is preserved.
- Memberships: customer/membership unique indexes and date indexes remain in
  place. Existing performance tests verify selective date/identity reads,
  page-bounded lookups, no per-row customer/creator queries and exact totals.
- Expenses/wallets/categories: declared schema indexes and configured inventory
  differ. In particular, the configured expense, category, wallet and wallet-
  transaction collections currently report only `_id_`. Blanket installation
  would include financial uniqueness constraints and needs a separate historical
  duplicate/idempotency review. No such migration is performed here. Small live
  scans and fixture residual sorts are reported rather than concealed.
- Wallet transaction sorting includes `_id` for ties; the existing declared
  user/date index bounds user reads in the fixture but does not remove every
  stable sort. Wallet amounts/refunds/ownership and document methods stay intact.
- Payments: existing booking/date and financial idempotency indexes are
  preserved. Full-scope ledger and revenue snapshot calculations are not capped
  or approximated. Unbounded intentional Revenue imports remain the Phase 4
  architectural limitation; this phase does not silently change report scope.
- Service tasks: existing company/status/schedule and unique booking/type indexes
  are retained. The fixture examines 100 matching records for a 20-row page;
  tie-breaking sorts remain. The list's relationship enrichment is already batched.
- Customer activity: configured customer index exists and examines 285 records
  for the sampled page, with a residual sort. The real details query includes a
  mobile fallback and action exclusions; the simple customer-only diagnostic is
  not presented as its full query. A complete compound-index recommendation for
  that OR shape needs its own representative plan, not a blind field index.
- User/role authorization: unique identity and business/role permission indexes
  remain unchanged. No `lean()` was added to encrypted financial documents or
  results requiring getters/document methods. List projections already exist;
  joins retain their explicit safe projections.

The workload inventory is broad, but this is not an assertion that every remaining
collection scan, historical report or N+1 path has been eliminated. The report
distinguishes deployed inventory, isolated plans and changes safe to ship.

## Connection and transaction audit

The backend is a persistent Express/Socket.IO process, separate from the Next.js
frontend. `src/server.js` calls `connectDB()` once at startup. Production source
contains one `mongoose.connect()` call and no per-request `createConnection()`.
Mongoose's shared connection is used for controllers, sessions and change streams.

Existing settings remain: max pool 50, min pool 2, server selection 10 seconds,
socket timeout 45 seconds, automatic index creation off. There is no measured
connection-churn fault or verified database connection-limit/concurrency budget to
justify tuning these values. With R backend instances, pools can allow up to
50 × R application connections, plus monitoring/other clients; determine R and
the actual cluster limit before changing it. No serverless connection shim was
added to a non-serverless backend. All transaction/session boundaries are intact.

## Verification and reproducibility

All tests below use disposable MongoDB replica sets and fake configuration before
loading the app. WATI and Cloudinary are mocked. No real customer notification,
booking change, wallet movement or financial operation was performed. The
configured database audit and index planner were run only in read-only mode.

- `tests/database-query-performance.test.mjs`: 18 query shapes, all original
  indexes retained, sorted page/set parity, exact expense totals, planner safety.
- `tests/extension-query-performance.test.mjs`: 16 eager/optimized result
  comparisons and explain/round-trip measurements.
- `tests/team-expense-aggregate-sharing.test.mjs`: exact summaries and actual
  database command counts with empty, whitespace and active search.
- `tests/team-expense-query-performance.test.mjs`: rejected batching experiment,
  six scope/sort/status parity cases and measured command/latency tradeoff.
- Affected regressions: Extension Requests (26), Team Expense (17), Track
  Expenses (28), membership performance (2), Activity History API (2).
  Extension tests include atomic approval rollback, conflict prevention, company
  boundaries and post-commit notifications; finance tests include rollback.

The final per-suite results are in
[verification.json](performance/phase5-2026-12-09/verification.json). Earlier failed
test-development logs are retained as superseded evidence, not final results.
Only affected suites are claimed; the entire repository was not rerun. There are
no frontend changes, so no new Next.js build was needed for this phase.

Run the configured diagnostic with
`node scripts/database-read-audit.mjs --out=<local-metadata-report.json>`.
It never executes DDL or logs document/connection values. Run isolated tests
individually with `node --test --test-isolation=none tests/<suite>.test.mjs`.
`PERF_DB_OUT`, `PERF_EXTENSION_OUT` and `PERF_TEAM_PAGES_OUT` optionally save
metadata-only fixture measurements to local files.

Interpretation follows MongoDB's official [explain result documentation](https://www.mongodb.com/docs/manual/reference/explain-results/)
and [compound-index sort rules](https://www.mongodb.com/docs/manual/core/indexes/index-types/index-compound/sort-order/).
Explain ignores the plan cache, so these measurements do not establish ordinary
warm-plan performance or cross-region network latency.
