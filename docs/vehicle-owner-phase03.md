# Vehicles Owner APIs — Phase 03

This phase adds authenticated record APIs and assignable permissions. No owner
frontend route, settlement workflow, transfers, payment ledger, payroll, wallet
or automatic expense/payment integration is implemented. Actual Amount Paid
remains a manually maintained field. There is no delete endpoint.

## Routes and permissions

Base path: `/api/v1/vehicle-owners`. All responses are private and no-store.
The router is mounted before the existing catch-all 404 handler; summary and
vehicle-options are registered before the dynamic id route.

| Method | Path | Required permissions |
| --- | --- | --- |
| GET | `/` | `page.vehicleOwners.view` |
| GET | `/summary` | `page.vehicleOwners.view` |
| GET | `/vehicle-options` | `page.vehicleOwners.view` |
| GET | `/:id` | `page.vehicleOwners.view` |
| POST | `/` | view + `page.vehicleOwners.create` |
| PATCH | `/:id` | view + `page.vehicleOwners.edit` |

Additional independent grants:

- `page.vehicleOwners.viewBank`: read payment-account details; required for
  explicit `GET /:id?includeBank=true` to reveal an account number.
- `page.vehicleOwners.editBank`: include any account field in POST/PATCH.
  This grant does not imply viewBank or permission to create/edit records.

Both central permission registries contain the same module and keys. Existing
SUPER_ADMIN policy grants them, and SUPER_ADMIN can assign them through the
existing Roles & Permissions page. Other roles receive no automatic grants.
The module is permission-only in this phase: Settings supports its grants,
without publishing an unfinished sidebar link or a new frontend route.

## Data-access boundary and vehicle lookup

The APIs reuse `fleetReadScope`: non-super-admin records and selected vehicles
are limited to companies whose users have the authenticated businessName.
SUPER_ADMIN retains existing global financial access. No HR Company Scope or
CompanyUserBinding dependency is added. The company is derived from the selected
Vehicle by the model; it is never accepted from the request body. Foreign and
missing records/vehicles both return 404.

Existing fleet/expense endpoints require unrelated permissions and their shared
fleet reads do not implement this financial boundary. The new lightweight
`/vehicle-options` endpoint therefore returns a small projected vehicle DTO.
It supports search, category/vehicleType, page and limit (default 20, maximum 50).
Rented, service and deactivated vehicles remain eligible; deleted vehicles do
not. Legacy vehicles without category use the existing normalization rules.

List/detail return vehicleId and historical vehicleName/registrationNumber,
plus a `vehicle` object with the current authoritative name, displayName, plate,
category, car body type, daily rate and status. Current vehicle reads are also
scoped and projected. Historical records survive deletion of their vehicle.
No API writes to the vehicles collection.

## List query

```text
GET /api/v1/vehicle-owners?month=11&year=2026&paymentStatus=UNPAID&vehicleType=car&page=1&limit=20&sortBy=period&sortOrder=desc
```

Optional filters: search, month, year, paymentStatus, vehicleType/category, and
vehicleId. Vehicle type means `car` or `bike` here; the current vehicle DTO's
vehicleType is its existing car body type. `all` omits category filtering.
Conflicting aliases are rejected.

Search matches historical vehicle names/registration numbers, owner names and
owner contact numbers. It also finds current vehicle names/plates after a rename.
Patterns are escaped; query objects, repeated values and unsupported keys are
rejected. Search length is at most 100 characters.

Pagination defaults to page 1/limit 20; list limit is at most 100. Responses
contain success, data, total, page, limit, pages and hasMore.

Default sorting is period descending: year, month, updatedAt and _id. Allowlisted
sortBy alternatives are updatedAt, createdAt, vehicleName, registrationNumber,
ownerName, carRent, payable, actualAmountPaid, newExpenseMade, balance,
paymentStatus, ratePerDay, month and year. sortOrder is asc or desc. Queries have
bounded execution time. Existing period/company-period and vehicle-period indexes
support the default reads; no speculative substring-search indexes are added.

Records use an explicit projection. Current vehicle information is loaded in a
single batch per page, with no N+1 queries or whole vehicle documents. List
responses never reveal full account numbers or other bank details: viewBank
readers receive only the masked accountNumber; other readers receive no bank
fields. Ciphertext and accountLast4 storage fields are never returned.

## Create and update contract

Example create body:

```json
{
  "vehicleId": "EXISTING_VEHICLE_OBJECT_ID",
  "ownerName": "Owner name",
  "ownerContactNumber": "9876543210",
  "month": 11,
  "year": 2026,
  "rate": 11000,
  "carRent": 11000,
  "extraPaidLastMonth": 0,
  "newExpenseMade": 3050,
  "actualAmountPaid": 7950
}
```

Allowed ordinary fields: vehicleId, ownerName, ownerContactNumber,
alternateContactNumber, ownerAddress, month, year, rate, carRent,
extraPaidLastMonth, newExpenseMade, actualAmountPaid, remarks, ratePerDay,
applicableDays and availableDays.

Account fields requiring editBank: accountHolderName, bankName, accountNumber,
ifscCode and upiId. Omit accountNumber to preserve it; null/blank clears it;
otherwise supply a string of 9–18 digits. Never submit a masked placeholder.
Encrypted storage requires the existing configured EXPENSE_ENC_KEY. A missing
key returns a safe 503 for an account-number write, without blocking ordinary
record edits or account clearing.

The model checks references and validates owner/period/phone/financial inputs.
Snapshots, company, category, derived totals, paymentStatus and audit fields are
read-only and rejected if submitted. All financial calculations run on the
backend. Cross-field errors identify the input requiring correction. POST
returns 201 and the saved record. The unique vehicle/year/month database index
arbitrates concurrent or repeated creates and returns 409 for duplicates.

Every record response includes `version` (Mongoose __v). PATCH must include the
version last read, plus at least one changed input:

```json
{ "version": 0, "newExpenseMade": 3200, "actualAmountPaid": 7800 }
```

Stale versions and competing saves return 409 EDIT_CONFLICT. Document save uses
the existing optimistic-concurrency model; query updates never bypass its
calculations. createdBy/createdAt are preserved, updatedBy/updatedAt are updated.
Changing vehicle is scoped, revalidates uniqueness and refreshes snapshots; if
ratePerDay is omitted it defaults from the replacement vehicle. Changing period
resets omitted day counts to the new calendar month; explicit day adjustments
are validated. Car Rent is never automatically prorated and previous-month
credit is never automatically carried.

Detail responses expose no bank fields without viewBank. With viewBank,
default detail/create/update responses include masked account information.
An authorized explicit `?includeBank=true` detail read can reveal accountNumber.
These responses are never server/Redis cached.

## Summary

Month and year are required. Optional list filters apply; pagination and sort
parameters are validated but do not limit the aggregation.

Returned data includes totalLinkedVehicles, totalOwnerRecords, totalCarRent,
totalPayable, totalActualAmountPaid, totalExpenses, totalBalance,
totalExtraPayment, totalExcessDeductionCredit, paidRecords, unpaidRecords,
partiallyPaidRecords and overpaidRecords, plus month/year. totalOwnerRecords
counts saved rows, not distinct people. Empty results return zeros. Decimal INR
values are aggregated as rounded integer paise before conversion to rupees.

## Errors and infrastructure

- 400: invalid fields, types, period/days, identifiers, money or missing version.
- 401/403: existing authentication/permission checks and conditional bank guards.
- 404: missing or inaccessible records/selected vehicles.
- 409 DUPLICATE_VEHICLE_PERIOD or EDIT_CONFLICT: duplicate submissions or stale edits.
- 422 SUMMARY_PRECISION_LIMIT: summary totals exceed safe INR representation.
- 503: missing bank encryption or unavailable required uniqueness index.
- 500: unexpected failures, with a safe message and no input/driver/stack details.

The Phase 02 unique and listing indexes are reused; no database migration or live
data change is needed for this phase. Saving/editing does not depend on Redis.
Existing write/change-stream tracking recognizes vehicleOwners separately from
customer payments, expenses and HR. A pre-existing missing commitMeta variable
in successful-write tracking was corrected so response completion does not
throw after a successful write. No unrelated endpoint behavior was changed.

Tests use isolated temporary MongoDB only. Coverage includes authenticated
role assignment, bank permissions, business boundaries, filtering/projection,
summaries across pages, exact money, legacy vehicle options, error responses,
duplicate races, edit races, immutable creation history and absence of automatic
financial transactions. Settings component tests verify all five permissions
can be saved using the existing role editor.

## Verification results

- 30 VehicleOwner API/model/calculation tests passed against temporary MongoDB.
- 22 permission-registry, existing RBAC route-boundary, realtime and role-model
  regression tests passed.
- Six focused Settings/sidebar checks passed, including assigning and saving
  all five VehicleOwner permissions and validating route/permission registries.
- The broader Settings/sidebar suites are not fully green: older tests expect
  "Fleet Dashboard", while the committed frontend registry already labels it
  "Fleet Calendar". The existing bulk-selection assertion also includes unrouted
  HR controls (Employee Documents, Payroll Profiles, Compensation, Payroll
  Reports, Employee Audit and My Employment). Diagnostic output confirmed no
  VehicleOwner controls were left unchecked. These unrelated issues were not
  changed as part of this backend phase.
- No production records, vehicle documents, indexes or role grants were changed
  during Phase 03. Production deployment and assigning staff grants remain
  normal release/operator actions; the new frontend page belongs to a later phase.

Commands used for backend verification:

```powershell
node --test --test-concurrency=1 tests/vehicle-owner-api.test.mjs tests/vehicle-owner-calculations.test.mjs tests/vehicle-owner-model.test.mjs
node --test --test-concurrency=1 tests/rbac-permission-registry.test.mjs tests/realtime-permissions.test.mjs tests/rbac-route-boundaries.test.mjs tests/role-permission-model.test.mjs
```
