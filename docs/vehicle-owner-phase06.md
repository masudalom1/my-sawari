# Vehicles Owner - final integration report

Phase 06 completes the existing simple monthly record feature. It introduces no
settlement workflow, owner authentication, payment processing, automatic monthly
generation, ledger, payroll integration, delete API or extra owner collection.
No deployment or production data/index mutation was performed in this phase.

## 1. Implementation status

The single route includes the compact existing dashboard shell, monthly summary,
search/filter/sort/pagination, add/edit form and details drawer. Saves calculate
financial values on the backend, update list/summary data, and reject duplicate
vehicle periods and stale edits. Bank grants remain independent of record grants.
Focused correctness checks cover these flows; verification details appear below.

## 2. Frontend route

`Administration -> Vehicles Owner`: `/administration/vehicles-owner`.
Uses AuthGate, PermissionGate, the existing DashboardQueryProvider and existing
dark/light theme styles. All record actions remain inside this route.

## 3. MongoDB collection

Model `VehicleOwner`, explicit collection `vehicleowners`. `vehicleId` references
the existing `Vehicle` model. The existing vehicle's `vehicleName`, `displayName`,
`vehicleNumber`, `category`, `vehicleType` and `pricePerDay` supply identity,
category and daily rental defaults. No vehicle records are created or changed.
Owner monthly `rate` and editable `carRent` remain separate from `pricePerDay`.

## 4. Model fields

- Vehicle/scope: `vehicleId`, derived `company`, `vehicleName`,
  `registrationNumber`, `category`.
- Owner: `ownerName`, `ownerContactNumber`, `alternateContactNumber`, `ownerAddress`.
- Optional account: `accountHolderName`, `bankName`, virtual input `accountNumber`,
  encrypted storage `accountNumberEnc`, `accountLast4`, `ifscCode`, `upiId`.
- Period: `month`, `year`.
- Rent/payment: `rate`, `carRent`, `extraPaidLastMonth`, `newExpenseMade`,
  `payable`, `actualAmountPaid`, `extraPaymentMade`, `expensePlusPaid`, `balance`,
  `excessDeductionCredit`, `remarks`, `paymentStatus`.
- Revenue: `ratePerDay`, `applicableDays`, `availableDays`, `maxRevenue`,
  `availableCarRevenue`.
- Audit/concurrency: `createdBy`, `updatedBy`, `createdAt`, `updatedAt`, `__v`
  (public response `version`).

Owner name/contact and valid vehicle/period are required. Phones are strings of
8-15 digits with optional leading `+`, with no leading zero. Optional blank
fields are supported. Monetary inputs reject negatives, non-finite numbers,
exponent notation, excessive decimals and unsafe totals; calculations use integer
paise. Month is 1-12 and year 1-9999. Days are whole numbers within the selected
calendar month and availableDays cannot exceed applicableDays.

Account numbers use the existing encryption convention/key `EXPENSE_ENC_KEY`.
Ciphertext is excluded from ordinary queries. Lists include only masked account
numbers for authorized bank readers. The frontend never requests unmasked numbers
or persists owner/query data to localStorage/sessionStorage. Account numbers in
forms are blank replacement inputs, with masked placeholders where authorized.

## 5. Backend APIs

Base `/api/v1/vehicle-owners`:

| Method | Suffix | Purpose |
| --- | --- | --- |
| GET | `/` | Filtered, projected, paginated records with current vehicle DTO |
| GET | `/summary` | Totals across all matching records; month/year required |
| GET | `/vehicle-options` | Scoped, searchable vehicle picker, at most 50 per page |
| GET | `/:id` | Scoped record, masked account details subject to grants |
| POST | `/` | Create record with authoritative backend calculations |
| PATCH | `/:id` | Edit record; required version protects concurrent changes |

Static endpoints precede `/:id`, and the router precedes the catch-all 404.
All HTTP responses remain `private, no-store`. Existing authentication and data
boundaries apply before cache reads. Optional full account disclosure via
`/:id?includeBank=true` is separately authorized and never prefetched/cached.

List filters: search, month, year, paymentStatus, vehicleType/category, vehicleId,
page, limit, sortBy, sortOrder. Default page size 20, maximum 100. Literal search
matches snapshots, owner/contact and current vehicle names/plates. Reads have
bounded execution time and projected fields. Common list reads use lean documents
plus one batch vehicle lookup per page. Search applies the indexed owner scope
and period first, joins current vehicles by `_id`, then paginates in MongoDB; it
does not build an unbounded vehicle ID array. Dropdown classification of legacy
vehicles occurs in MongoDB before skip/limit, using the existing shared rules.

Summary uses one aggregation, exact paise sums, and constant-size counters.
One vehicle-period row per selected month/year makes linked-vehicle count equal
to record count without accumulating a fleet-sized distinct-ID array. Counts are
explicitly owner *records*, not distinct people. No bookings, payments, handovers,
returns or other financial collections are read to render the feature.

## 6. Frontend files created across the feature

Under `dashboard-my-sawari/`:

- `app/administration/vehicles-owner/page.jsx`
- `app/administration/vehicles-owner/_VehiclesOwnerClient.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerDialog.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerForm.jsx`
- `app/administration/vehicles-owner/_OwnerProfileDefaults.jsx`
- `app/administration/vehicles-owner/_OwnerUi.jsx`
- `app/administration/vehicles-owner/vehicles-owner.css`
- `lib/queries/vehicleOwners.mjs`
- `utils/vehicleOwners.mjs`
- `tests/vehicle-owners-ui.test.mjs`
- `docs/vehicle-owner-phase04.md`, `docs/vehicle-owner-phase05.md`

## 7. Backend files created across the feature

Under `my-sawari/`:

- `src/models/vehicleOwner.model.js`
- `src/config/vehicleOwnerIndexes.js`
- `src/utils/vehicleOwnerCalculations.js`
- `src/utils/vehicleOwnerBank.js`
- `src/utils/vehicleOwnerReads.js` (Phase 06)
- `src/controllers/vehicleOwner.controller.js`
- `src/routes/vehicleOwner.routes.js`
- `src/realtime/vehicleOwnerReadCache.js` (Phase 06)
- `scripts/migrate-vehicle-owner-indexes.mjs`
- `tests/vehicle-owner-api.test.mjs`, `tests/vehicle-owner-calculations.test.mjs`,
  `tests/vehicle-owner-model.test.mjs`, `tests/vehicle-owner-read-cache.test.mjs`
- `docs/vehicle-owner-phase02.md`, `docs/vehicle-owner-phase03.md`, this report,
  `docs/vehicle-owner-index-check-2026-12-18.json`

## 8. Existing files modified

Existing application files changed during Phases 02-06:

- Backend: `package.json`, `shared/rbacPermissionRegistry.mjs`,
  `shared/vehicleCategory.mjs`, `src/app.js`, `src/realtime/changeFeed.js`,
  `src/realtime/topicAccess.js`, `tests/rbac-permission-registry.test.mjs`,
  `tests/realtime-permissions.test.mjs`.
- Frontend: `app/settings/_SettingsClient.jsx`,
  `app/shared/rbacPermissionRegistry.mjs`, `components/fleetNavigation.mjs`,
  `lib/cachePolicy.mjs`, `lib/queryKeys.mjs`, `lib/readPolicies.mjs`,
  `lib/routeWarmup.mjs`, `lib/useRouteWarmup.mjs`, `services/realtime.js`,
  `tests/settings-navigation.test.mjs`, `tests/sidebar-navigation.test.mjs`.

Phase 06 itself adds the two backend read helpers and their cache tests/report;
updates the feature controller/model/index inspection, UI client/query factories
and focused tests; and connects the route to existing navigation warmup. The
shared classifier function is unchanged; it exports immutable rule inputs for
the new MongoDB expression. No unrelated business logic was changed in Phase 06.

## 9. RBAC permissions

Canonical keys: `page.vehicleOwners.view`, `page.vehicleOwners.create`,
`page.vehicleOwners.edit`, `page.vehicleOwners.viewBank`,
`page.vehicleOwners.editBank`. Both permission registries agree. SUPER_ADMIN can
assign them through existing Roles & Permissions; staff receive no automatic
grant. Create/edit also require view. Bank write does not imply bank read.
Existing fleet financial business/company boundaries are preserved with
`fleetReadScope`. No HR constraint or CompanyUserBinding requirement is added.

## 10. Automatic calculations

All money calculations run in integer paise before returning INR values:

```text
rawPayable = carRent - extraPaidLastMonth - newExpenseMade
payable = max(rawPayable, 0)
excessDeductionCredit = max(-rawPayable, 0)
extraPaymentMade = max(actualAmountPaid - payable, 0)
expensePlusPaid = newExpenseMade + actualAmountPaid
balance = max(payable - actualAmountPaid, 0)
maxRevenue = ratePerDay * applicableDays
availableCarRevenue = ratePerDay * availableDays
```

Applicable days default to the actual calendar month, including leap years;
authorized users may adjust days and carRent. No rent proration or previous-month
carry happens automatically. Frontend previews are immediate, while saved totals
are independently recalculated by the backend.

Statuses: OVERPAID when paid > payable; UNPAID when payable > 0 and paid = 0;
PARTIALLY_PAID when paid > 0 with balance > 0; otherwise PAID.

## 11. Database index status

Read-only Phase 06 verification of the configured intended database `data`:

```powershell
node scripts/migrate-vehicle-owner-indexes.mjs --check --database=data
```

Collection exists, ready=true, duplicateConflictDetected=false. All required
non-partial indexes are installed and covered:

- Unique `vehicle_owner_vehicle_period_unique`: `{ vehicleId: 1, year: 1, month: 1 }`.
- `vehicle_owner_period_list`: `{ year: -1, month: -1, updatedAt: -1, _id: -1 }`.
- `vehicle_owner_company_period_list`: `{ company: 1, year: -1, month: -1, updatedAt: -1, _id: -1 }`.

The unique index also covers vehicleId lookup. Its existence proves period
uniqueness, so readiness inspection avoids a redundant full duplicate grouping
when it is present. Evidence is in `vehicle-owner-index-check-2026-12-18.json`.
No migration was needed or applied. Saves fail closed if required uniqueness is
missing. There is no HR readiness dependency, syncIndexes, automatic index DDL,
production data deletion or modification of existing vehicle records.

For a different database missing indexes, first inspect the explicit target. An
operator must separately approve additive index installation before using
`--apply --database=<verified-target> --approved-index-build`. Conflicts/duplicates
require separate review; the script never repairs or deletes records.

## 12. Redis and TanStack Query integration

Uses DashboardQueryProvider, the existing Axios client, protected query factories,
transport deduplication, mutation topics, session retirement and realtime feeds.
Keys contain authenticated user/company/business/role, session and permission
identity plus normalized filters. Equivalent default filters share a key.

Browser retention: list stale 15s / GC 120s; summary stale 10s / GC 60s; options
stale 30s / GC 120s; details stale 0 / GC 0. Query data stays in memory, without
persistence or server dehydration. Logout/access changes use existing protected
cache clearing and reject late old-session reads. Detail drafts are scoped to the
session and discarded on scope changes.

The existing bounded navigation warmer prefetches eligible route code. Authorized
navigation intent may also prefetch the current-month summary, with existing
network/memory/budget guards. It never prefetches owner lists, details or bank
data. The destination shares that summary key. Initial list/summary/type reads
start in parallel. Dialog code warms on action intent, without an API read.

Previous list rows remain visible during paging/sorting/page-size changes and
retain their original serial/footer page numbers until replacement data arrives.
Search, month, status, type and authorization changes do not reuse mislabeled old
rows. Owner saves invalidate only owner-dependent queries, leaving vehicle-option
and unrelated module caches intact. Existing permission/logout handling retires
all protected data when appropriate.

Redis reuses the existing singleton/database/namespace. Only whitelisted numeric
summary fields are cached for a bounded maximum of 10s, with existing TTL jitter,
size/concurrency bounds, generation/topic fences and distributed read leases.
Keys include effective authorization and session identity, then are hashed by the
existing cache implementation. Cache reuse requires healthy change streams.
Owner, vehicle, user/staff or permission invalidations retire owner summaries.
Post-commit invalidation queues its fence synchronously and is never awaited by
owner writes. No contact/account/list/detail/write responses enter Redis.
Redis failures fall back to one authoritative MongoDB computation. Redis is
optional and never required for owner saves or edits.

## 13. Focused verification and remaining blockers

Results: 109 focused checks passed, one optional live-Redis check skipped, and
the production webpack build passed with `/administration/vehicles-owner` in its
generated route manifest. This includes 57 backend/cache checks, 30 owner UI and
navigation checks, and 22 existing protected-query/session checks. A subsequent
API/model rerun passed all 25 checks after the final legacy projection adjustment.
Whitespace validation passed for both repositories. The build reported the
existing preferredRegion deprecation; it did not prevent compilation.

No feature implementation or database-readiness blocker remains. Staff grants and
an existing encryption key are normal environment configuration requirements;
this phase did not change production grants or secrets. No deployment was made.

Checks use small fixtures and isolated temporary MongoDB, with mocked Redis
transport. No load test, full performance audit or production write was run.
The optional live-Redis Lua test is skipped without TEST_REDIS_URL. Redis hit,
failure, TTL, invalidation and recovery behavior are exercised using the existing
cache protocol doubles plus the owner summary tests. A 20ms warm transition is a
stretch target, not a measured result or a guarantee for network/database loads.

Commands:

```powershell
# Backend, isolated tests
node --test --test-concurrency=1 tests/vehicle-owner-api.test.mjs tests/vehicle-owner-calculations.test.mjs tests/vehicle-owner-model.test.mjs tests/vehicle-owner-read-cache.test.mjs tests/redis-read-cache.test.mjs
# Frontend, local API fixtures
node --test tests/vehicle-owners-ui.test.mjs tests/route-warmup.test.mjs
node --test tests/native-query.test.mjs tests/auth-session.test.mjs
npm run build -- --webpack
```

## 14. Rollback

1. Stop staff access through the existing Roles & Permissions page if immediate
   isolation is needed. Retain permission/data backups before any manual change.
2. For a Phase 06-only rollback, revert only the reviewed Phase 06 hunks: remove
   the owner Redis summary helper/listener and Mongo read-expression helper;
   restore the previous owner controller/model projection and migration-check
   reads; restore owner query/UI pagination and route-warmup changes. Keep the
   preceding functional owner route/API/model and uniqueness protection intact.
3. For a full feature rollback, release the prior application build and revert
   the reviewed owner-specific router, navigation, permission and realtime hooks
   together with the feature files. Preserve unrelated workspace changes. Do not
   use a blanket git reset/clean or revert unrelated modules.
4. Keep `vehicleowners`, all historical records, required indexes and the existing
   bank encryption key. An application rollback needs no collection/index drop or
   data repair. Cached owner summaries expire within 10s; no Redis-wide flush is
   required. Restart application processes normally as part of an approved release.
5. Any deployment/production rollback remains an operator-approved release action.
