# VehicleOwner — Phase 02

This phase adds the model, calculations and a targeted additive index migration.
It does not add routes, controllers, a frontend, an owner account or a ledger.

Completion status (18 December 2026): the approved additive migration installed
all three required indexes in the configured `data.vehicleowners` collection.
An independent read-only check returned `ready: true` with no duplicate
conflicts; see `vehicle-owner-index-check-2026-12-18.json`. The 22 focused tests
passed. Existing production vehicle documents and other collections were not
modified.

## Record and write contract

- Model: `VehicleOwner`; explicit collection: `vehicleowners`.
- One document per `vehicleId`, `year`, `month`. The unique key is global to the
  vehicle, as required; it does not include `company`.
- `vehicleId` references the existing `Vehicle` model. On creation/relinking,
  validation checks the vehicle exists and is not deleted, then derives company,
  category, vehicleName and registrationNumber from it. Existing historical
  snapshots survive vehicle edits/deletion. This model never updates vehicles.
- `company` and `category` support the existing financial data-access boundary
  identified in Phase 01. Phase 03 controllers must use the existing financial
  scope for reads and writes; model validation does not authorize a request.
- Owner/contact/address and optional payment-account fields use the Phase 02
  names. Phone values must be strings with 8–15 digits and an optional leading
  plus. Optional text accepts null/blank as an empty value.
- Period: month 1–12; year 1–9999. Applicable days default to that month's actual
  length, including leap years. Available days default to applicable days and
  cannot exceed them. Explicit zero days is valid.
- `rate` and `carRent` remain independent editable inputs. No rent proration,
  previous-month lookup or automatic carry is performed.
- All financial totals and paymentStatus are recalculated in document validation.
  Monetary input allows nonnegative rupees with at most two decimal places.
  Arithmetic uses integer paise, capped at 10^15 paise for exact cent-level
  serialization; calculated sums/products must also remain within that bound.
- Negative raw payable is preserved as `excessDeductionCredit`, separately from
  `extraPaymentMade` (cash overpayment). Zero payable with zero cash paid is PAID.
- Supported persistence: `new VehicleOwner(...).save()` / `VehicleOwner.create()`;
  edit a loaded scoped document and save it. Query updates, insertMany, bulkWrite
  and validateBeforeSave:false are rejected because they bypass the document
  calculation/reference contract. Optimistic concurrency protects loaded edits.
- Every save verifies the exact unrestricted vehicle-period unique index. This
  is a VehicleOwner-only check, with no HR constraint/readiness dependency.

## Bank account handling

`accountNumber` is an input/output virtual. Its setter validates the string,
encrypts immediately with AES-256-GCM and stores only `accountNumberEnc` plus
`accountLast4`. Encryption follows the existing EXPENSE_ENC_KEY convention with
a separate purpose-derived key. The existing secret must be at least 32
characters and cannot be the development fallback. Do not change that secret
without a separately planned key migration.

The encrypted field is excluded from ordinary queries. JSON, toObject() and
toClient() mask accountNumber and remove internal encryption fields, even if
ciphertext was explicitly selected. Plaintext storage is rejected. Clearing the
number and edits unrelated to banking do not require a key. An authorized future
detail controller can explicitly select +accountNumberEnc and opt into
toClient({ revealAccount: true }); list responses must use default masking.
Lean/native queries do not run document serializers: Phase 03 must use an
explicit safe projection/DTO and must never return internal bank fields.

## Index migration

Application startup and model imports never install indexes. autoIndex and
autoCreate are disabled on this schema. The migration uses a native MongoDB
client, verifies the configured database, checks duplicates and conflicting
definitions, builds serially, and verifies the finished catalog. It never drops
indexes, calls syncIndexes(), updates vehicles, or repairs/deletes records.

Required named indexes:

1. vehicle_owner_vehicle_period_unique: `{ vehicleId: 1, year: 1, month: 1 }`, unique.
   Its vehicleId prefix also supports vehicle lookups.
2. vehicle_owner_period_list: `{ year: -1, month: -1, updatedAt: -1, _id: -1 }`.
3. vehicle_owner_company_period_list:
   `{ company: 1, year: -1, month: -1, updatedAt: -1, _id: -1 }`.

Default offline plan (no connection or credentials loaded):

```powershell
npm run vehicle-owner:indexes:plan
```

Read-only live plan/check after verifying the intended database name:

```powershell
npm run vehicle-owner:indexes:plan -- --dry-run --database=VERIFIED_DATABASE
npm run vehicle-owner:indexes:check -- --database=VERIFIED_DATABASE
```

Only after reviewing the plan and obtaining index-build authorization:

```powershell
npm run vehicle-owner:indexes:apply -- --database=VERIFIED_DATABASE --approved-index-build
npm run vehicle-owner:indexes:check -- --database=VERIFIED_DATABASE
```

The unique index is installed first, including for a new collection. Duplicate
or conflicting definitions stop the build without changing existing data.
Equivalent indexes with different names are accepted. Interrupted builds can be
rerun safely. A successful live check, not this document or an offline plan, is
the evidence that required indexes are installed.

## Focused verification

```powershell
node --test --test-concurrency=1 tests/vehicle-owner-calculations.test.mjs tests/vehicle-owner-model.test.mjs tests/schema-index-plan.test.mjs
```

The tests use an isolated temporary MongoDB, never MONGO_URI from .env. They
cover sheet examples, all payment states, excess credits, rounding, leap years,
invalid inputs, reference validation, snapshot preservation, encrypted/masked
accounts, recalculation, concurrency, missing indexes and additive migration
safety. Phase 03 must still implement HTTP authentication/RBAC, scoped DTOs,
allowed input fields, conflict responses and endpoint tests.
