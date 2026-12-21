# Vehicle owner information and automatic monthly rent

The final delivery report and acceptance checklist are in
[Phase 17](#phase-17--final-acceptance-and-delivery-report). That section records
the final application checks and configured-database index verification; earlier
sections retain the implementation and verification history for each phase.

Phase 5 adds versioned owner-rent proration. The current financial behavior and
compatibility rules are described in [Phase 5](#phase-5-current-month-owner-rent-and-proration).

## Phase 2: owner selection and personal information

The existing full-width owner card follows Additional Information and reuses
`VehicleForm`'s card, yellow underline and input components. The personal fields
use three desktop columns, two tablet columns and one mobile column. The existing
optional-owner toggle preserves vehicle creation without owner information.

Owner Selection offers Add New Owner and Select Existing Owner. The searchable,
paginated combobox calls the existing owner router's new read-only
`GET /api/v1/vehicle-owners/owner-options` endpoint. It returns names, contacts,
email, address and PIN only. Search uses actual scoped MongoDB records; no account
or settlement amounts are fetched. Keyboard selection, retry, empty results and
pagination are supported. Selecting an owner copies only personal fields and
clears any banking draft from a previous selection.

Add Vehicle requires owner full name, Indian contact number and complete address
when owner information is included. Alternate contact, email and PIN are optional.
Indian mobile numbers accept local, `+91`, `91` and trunk-zero forms, start with
6-9, and normalize to ten digits without truncating invalid input. PIN codes contain
six digits and cannot start with zero. The backend independently validates inputs.
Historical owner settlements retain their existing optional-address and
international-contact model behavior.

`ownerEmail` and `ownerPinCode` are additive optional fields in the existing
VehicleOwner model. They appear in owner management, participate in profile reuse,
and carry into automatic monthly snapshots. No collection or dependency was added.

Existing-owner submissions include `ownerSelection: "existing"` and
`existingOwnerId`. The server rechecks that record within the vehicle transaction.
Each new vehicle still needs its own monthly settlement row; these rows share
`ownerProfileId`, referencing an existing owner record in `vehicleowners`.
Add New Owner starts one identity using its initial settlement ID. The picker
groups linked monthly snapshots into one owner choice without rewriting the
selected record, copying its payments or creating another owner identity. Unknown
legacy records retain their IDs; matching names or phone numbers never silently
merge people. No backfill or destructive migration is required.

Phase 2 verification: 127 distinct focused checks passed (50 backend and 77 UI),
including owner search authorization, identity reuse, personal validation,
transaction rollback, monthly metadata, autofill, retry/pagination/keyboard use,
and clearing a previous identity when a new search is typed. The final production
webpack build passed, retaining the existing `preferredRegion` warning. Backend
integration tests used temporary MongoDB; no live-data migration or deployment was
performed. Commands added for this phase:

```powershell
# Backend
node --test --test-concurrency=1 tests/vehicle-owner-information.test.mjs tests/vehicle-owner-rent.test.mjs tests/vehicle-owner-api.test.mjs tests/vehicle-owner-model.test.mjs
# Frontend
node --test tests/vehicle-owner-information-ui.test.mjs tests/vehicle-owners-ui.test.mjs tests/fleet-manager-ui.test.mjs
npm run build -- --webpack
```

Implemented in the existing projects under `D:\Mysawari_Works\Mysawari`.
The older `sawari\New-Projects\my-sawari` backend path supplied in the request
does not exist in this environment.

## Using the integration

1. Open the existing `/vehicles/add` page. Staff with the existing Vehicle Owner
   View and Create grants see an optional Vehicle Owner Information section below
   Additional Information. Leave it unchecked to retain ordinary vehicle creation.
2. Enter owner name/contact, optional alternate contact/address, monthly owner rent,
   and first rent month/year. Bank inputs require the independent Edit Bank grant.
3. Save Vehicle creates both the vehicle and its first monthly `VehicleOwner` row
   in one MongoDB transaction. Any failure rolls back both and uses the existing
   uploaded-image cleanup. The existing image, status and vehicle fields are kept.
4. The automatic-entry checkbox opts that vehicle into monthly generation. The
   backend checks due schedules five seconds after startup and then hourly. It
   processes at most 120 periods per batch and continues successful backlogs in
   subsequent batches. No browser tab needs to remain open.
5. In `/administration/vehicles-owner`, open an owner record to see the automatic
   rent source and next pending month. Open the source record and use Edit to
   change future owner details/rate or pause generation. Existing vehicles can
   opt in through the existing Add Owner/Edit dialog and vehicle picker.
6. Generate Due Rent processes a bounded batch immediately, within the existing
   fleet business boundary. It requires View and Create grants and reports created,
   preserved, failed and remaining work. It accepts no client-selected future date.

## Financial behavior

- The existing monthly `VehicleOwner` row is the authoritative owner profile and
  recurring template. No owner model or owner collection was added.
- Each vehicle has one optional, normally unselected `ownerRentSchedule` containing
  the source row reference, enabled flag, next month key and author. Existing
  vehicles remain opted out; there is no backfill or data migration.
- The initial Add Vehicle row sets `rate = carRent = monthly owner rent`.
  Subsequent automatic rows set both values from the source record's `rate`.
  A one-off `carRent` adjustment on the source does not change the recurring rate.
- Generation begins after the source month. A future first month is permitted;
  future automatic months are never generated early. Calendar periods use
  `Asia/Kolkata`, including December rollover and leap years.
- New months begin with zero payments, expenses and prior-month credits. The
  existing paise calculations, payment statuses and revenue preview formulas run
  through `VehicleOwner.save()` validation. Versioned owner-rent calculations
  now apply the Phase 5 proration policy; legacy saved calculations retain their
  original basis. Vehicle revenue calculations are unchanged.
- Existing monthly rows are preserved in full, including manual payments,
  adjustments, versions and remarks. Operational vehicle status is independent;
  pause the owner schedule explicitly when generation should stop. Deleted
  vehicles are excluded. Resuming recovers still-missing months from the cursor.
- Owner/rate edits affect future missing entries, using the selected source's
  current values. Source detail/rate changes and replacement are rejected while
  older months are pending, so an edit cannot silently reprice a backlog. Generate
  pending months first (resume a paused source if necessary). The source is a
  single agreed-rate template; historical adjustments remain explicit ledger edits.
- Switching the template keeps the later of its first following month and the
  existing cursor. An active source cannot move vehicle/period until paused.

## Consistency, permissions and sensitive data

Per-period transactions lock the schedule's vehicle before reading the source or
inserting the monthly row. The existing unique `(vehicleId, year, month)` index
protects concurrent workers/manual creation. A cursor advances in the same
transaction as creation/preservation; failures leave it unchanged. Worker restarts
and multiple server processes can safely retry. A batch scans the fleet once and
uses indexed vehicle IDs for subsequent per-month transactions.

Owner source and schedule edits commit together, retain optimistic record versions,
and share the worker's vehicle lock. Enabling a schedule requires Create permission;
editing or pausing an existing source uses the existing Edit permission. Bank read
and write permissions remain independent. The existing business-based
`fleetReadScope` is reused; no company binding or new company restriction is added.

Bank input uses the existing account setter and encryption key. Generation copies
encrypted account snapshots internally, and the existing model validates them.
Ordinary owner responses remain masked and permission filtered; fleet DTOs never
include owner bank/contact data or the schedule. Worker logs contain no account,
contact, connection URI or driver error values. Existing query/realtime topics
invalidate affected owner reads; shutdown stops scheduling and awaits in-flight
work before disconnecting MongoDB.

## API additions

- Existing `POST /api/v1/vehicles/create` accepts optional multipart
  `ownerInformation`, a JSON object containing owner fields, optional authorized
  bank fields, `month`, `year`, `rate` and boolean `automaticMonthlyRent`.
- Existing owner POST/PATCH accepts optional boolean `automaticMonthlyRent`.
  PATCH still requires the last-read `version`, including schedule-only edits.
- `POST /api/v1/vehicle-owners/generate-monthly-rent` accepts `{}` and returns
  `{ created, preserved, processed, failed, remaining }` in `data`.
- Owner details include `automaticMonthlyRent`, safe `rentSchedule` metadata,
  `generationSource` and `generatedFrom`. Generated rows are marked
  `AUTOMATIC_MONTHLY_RENT`.

## Environment and verification

The existing MongoDB must support transactions, as the other transactional
workflows already require. The existing VehicleOwner unique index must be ready;
no index is created automatically. Existing bank configuration is needed when
account numbers are entered or copied. No dependencies or `.env` values changed.
No deployment or writes to the configured application database were performed.

Tests use the existing isolated MongoDB replica-set harness, fake Cloudinary and
WATI transports, and network-free DOM fixtures. Relevant commands:

Verification completed: 145 distinct focused checks passed (74 backend and 71
frontend), including the existing owner API/model/calculation checks, new monthly
integration checks, vehicle edit/deactivation, return settlement, graceful shutdown,
Fleet Manager, and owner/Add Vehicle UI checks. The final production webpack build
passed with both existing routes present. `git diff --check` and backend syntax
checks passed. The build retains the existing `preferredRegion` deprecation warning;
isolated MongoDB teardown can log `ECONNRESET` while the test runner still exits 0.
No live database write, browser visual review or deployment was used for validation.

```powershell
# Backend
node --test --test-concurrency=1 tests/vehicle-owner-api.test.mjs tests/vehicle-owner-model.test.mjs tests/vehicle-owner-calculations.test.mjs
node --test --test-concurrency=1 tests/vehicle-owner-rent.test.mjs tests/vehicle-edit-deactivate.test.mjs tests/vehicle-return-settlement.test.mjs tests/server-lifecycle.test.mjs
# Frontend
node --test tests/vehicle-owners-ui.test.mjs tests/vehicle-owner-information-ui.test.mjs tests/fleet-manager-ui.test.mjs
npm run build -- --webpack
```

To roll back application code, first pause active sources in the owner module.
Retain `vehicleowners`, all settlement history, the existing unique index and the
bank encryption key. Optional schedule fields can remain stored without affecting
older code; do not delete historical vehicles or owner records.

## Owner vehicle expenses and reviewed adjustments

The owner row menu opens Add Vehicle Expense, This Month's Payable Rent and
History inside the existing administration page. Expense identity is fetched
again by the selected monthly owner record ID and checked against its vehicle.
Dates default to the current Asia/Kolkata date. Explicit downtime uses inclusive
calendar start/end dates; recording a cost never changes vehicle availability,
maintenance operations, available rent days or existing monthly generation.

Expenses reuse the `Expense` model and `expenses` collection. The additive
`recordType: vehicle_owner` entry contains an owner/vehicle snapshot, expense
type/date, responsibility split, actual payment split, optional authenticated
receipt and adjustment audit. It is a recorded cost, not an employee request or
payout. Existing employee Expense queries and aggregates exclude this type;
approval, transfer, collected-cash and wallet operations keep their existing
population and rules. Legacy records without `recordType` remain included.

All allocation arithmetic uses integer paise. Net owner recovery is
`max(company actually paid - company share, 0)`; reimbursement owed to the owner
is `max(company share - company actually paid, 0)`. An owner who already paid
their own share has no additional recovery. Mixed responsibilities and payments
must each sum exactly to the total cost. Nonzero net obligations start as
Pending Adjustment; zero obligations require no adjustment.

Saving an expense never saves the owner settlement, including finalized or
historical rows. An explicit Apply action requires the existing owner edit
permission and an open current-month settlement with the same verified owner
identity and vehicle. Application and its audit commit in one MongoDB
transaction. Repeated/concurrent requests return the existing application.

- Deduction increments `newExpenseMade`, with its audited portion tracked in
  read-only `appliedExpenseDeductions`.
- Reimbursement increments read-only `expenseReimbursement`, which adds to the
  existing payable formula without changing `rate` or `carRent`.
- The existing calculator recomputes payable, outstanding balance, overpayment
  and status. Prior rows default both additive fields to zero.
- Ordinary edits cannot reduce expenses below the applied portion or move an
  adjusted settlement to another vehicle, owner identity or period.
- Application records actor ID/name, time, target period/settlement, amount and
  before/after payable/balance. Recorded cost fields remain immutable.
- Historical and `finalizedAt` settlements are not targets for these actions.
  No legacy record is inferred to be finalized from its payment status.

Existing optional identity references are used to assemble history. Unlinked
legacy owner records are not merged by matching a name or telephone number.
History shows monthly settlement totals and the newly recorded expense/application
audit; it does not invent individual payment events from historical paid totals.

API operations (under `/api/v1/vehicle-owners`):

| Operation | Existing permissions |
| --- | --- |
| `POST /:id/expenses` | Owner view + Expense create |
| `GET /:id/expenses` | Owner view |
| `GET /:id/financial-history` | Owner view |
| `GET /:id/expenses/:expenseId/receipt` | Owner view |
| `POST /:id/expenses/:expenseId/apply` | Owner view + Owner edit |

Creation reuses the existing unique `requestedBy + clientRequestId` expense
index for retry protection and fails closed if it is unavailable. No index is
built at runtime, no new collection is introduced and no destructive migration
is required. Receipts use the existing authenticated image upload/reader and
existing 10 MB JPG/PNG/WebP limit. Neither bank data nor storage URLs are added
to the new financial responses.

Validation used isolated test databases and network-free component fixtures.
Existing owner, monthly-generation, employee expense and finance regression
checks passed; the final expense suite passed 17 checks, owner UI passed 44 and
Add Vehicle owner-information UI passed 12. The production webpack build and
both repositories' `git diff --check` passed. No live database writes or index
changes were performed.

```powershell
# Backend regression coverage
node --test --test-concurrency=1 tests/vehicle-owner-expense.test.mjs tests/vehicle-owner-calculations.test.mjs tests/vehicle-owner-model.test.mjs tests/vehicle-owner-api.test.mjs tests/vehicle-owner-rent.test.mjs tests/expense-employee.test.mjs tests/expense-tracking.test.mjs tests/team-expense.test.mjs
# Frontend
node --test tests/vehicle-owners-ui.test.mjs tests/vehicle-owner-information-ui.test.mjs
npm run build -- --webpack
```

## Phase 4: expense persistence and ownership history

The existing `expenses` collection remains the only expense store. Owner costs
use its embedded `ownerExpense` metadata; maintenance availability records,
employee payouts and customer payments retain their existing workflows.

| Requested information | Existing storage / additive metadata |
| --- | --- |
| Vehicle and ownership relationship | `vehicle.id`, `ownerExpense.ownerRecordId`, `ownerExpense.ownerProfileId` |
| Ownership history | Immutable vehicle/name/contact snapshots, owner version and original `ownerMonth` / `ownerYear` |
| Expense type and date | `ownerExpense.expenseType`, `expenseAt` (Date at India midnight), `ownerExpense.expenseDate` (business date key) |
| Total amount | `amount`, the existing validated rupee representation; calculations use integer paise |
| Responsibility and actual payer | `ownerExpense.borneBy`, `ownerExpense.paidBy` |
| Shares, payment splits, recovery and reimbursement | Corresponding integer `*Paise` fields on `ownerExpense` |
| Downtime dates and days | `ownerExpense.maintenanceStartDate`, `maintenanceEndDate`, `maintenanceDays`; date keys use the existing India calendar parser |
| Remarks and attachment | `note`, optional existing `receipt` reference to authenticated attachment storage |
| Creator, updater and timestamps | `requestedBy` (creator User reference), `updatedBy` (User reference), existing `createdAt` / `updatedAt` |
| Manual settlement audit | `ownerExpense.adjustment`: status, target, actor/time, amount and before/after totals |

The API exposes the creator reference as `createdBy`, alongside `updatedBy`,
both timestamps and `ownerPeriod`. The server sets audit actors; clients cannot
submit audit fields, snapshots or storage URLs. Existing documents without the
new optional period/updater fields remain readable and eligible for authorized
adjustments. Reads return a null original period rather than guessing one, and
derive their last actor from an existing application or creator without writing
to historical documents.

Reassigning an original ledger row preserves its recorded expenses and receipt
links. History includes that row's immutable original costs, with their original
vehicle and owner details. Pending totals and adjustment application continue to
require the current vehicle and canonical owner identity: costs cannot follow a
row onto a different vehicle or be inherited by a new owner. The history API
marks those costs `matchesCurrentOwnership: false`, and the existing dialog
omits their Apply action. History reads remain available when a vehicle has
been deleted, subject to existing owner permissions and business scope.
Receipt authorization follows the expense's immutable business snapshot, so
moving a ledger row does not transfer receipt access to a different business or
remove access from the original business.

Saving an ordinary expense never writes a settlement. Phase 5 additionally
allows authorized explicit rent-day approval to update an eligible current
calculation transactionally. Applying an expense adjustment updates its audit
actor and the open current-month settlement in the same transaction. Duplicate
retries preserve timestamps and application history. Recorded fields cannot be
overwritten or deleted through document/query operations, validation cannot be
skipped on owner cost saves, and an applied audit cannot be rewritten. Paid
historical and finalized settlements remain unchanged. The existing unique
expense request index is checked before saving; an absent collection or missing
index returns a recoverable 503 without building indexes or creating costs.

Phase 4 validation: the 130-check backend regression run passed. The owner UI
suite passed 45 checks; the final five targeted history/application checks
passed, including an additional unavailable-vehicle case. The production build
and whitespace checks passed. Verification used isolated test databases; no
live database data or indexes were changed.

## Phase 5: current-month owner rent and proration

`This Month's Payable Rent` uses the existing financial-history endpoint and
the server's actual `Asia/Kolkata` month. Table month/year filters are never sent
to that endpoint. Its header shows the settlement month, vehicle/registration,
owner/contact, onboarding date and payment status. Four compact cards show
contractual monthly rent, net payable, total paid and outstanding balance. A
complete server-produced breakdown includes day counts, owner daily rate,
proration, maintenance deductions, applied costs/reimbursements, signed manual
adjustments, credit and overpayment. An absent current row is shown explicitly;
historical amounts are never substituted or presented as zero current charges.

### Authoritative owner-rent calculation

`src/services/vehicleOwnerRentCalculation.service.js` is the owner settlement
calculator used by model saves and read DTOs. The existing rent service builds
its inputs for new records, authorized current adjustments and scheduled work.
History and summary cards use the resulting stored settlement values. Existing
`ratePerDay`, `applicableDays`, `availableDays`, `maxRevenue` and
`availableCarRevenue` continue through the existing vehicle revenue calculator.
They are not used as owner-rent pricing inputs.

New owner settlements store an additive `ownerRentTerms` snapshot in the existing
`vehicleowners` collection: policy version 1, India onboarding date, unique
maintenance/deductible dates, refresh timestamp/actor and whether the refresh
came from an authorized action or scheduler. Onboarding uses the vehicle's
existing `createdAt`, as the fleet calendar does. Unknown onboarding dates are
not guessed. No owner, expense, maintenance or settlement collection is added.

For policy version 1:

```text
Daily owner rent = saved monthly Rate / actual calendar days
Eligible days = calendar days on/after vehicle onboarding, including that day
Payable days = eligible days - unique explicitly deductible maintenance days
Gross rent = round(monthly Rate * eligible days / calendar days, to paise)
Base payable rent = round(monthly Rate * payable days / calendar days, to paise)
Maintenance-day deduction = gross rent - base payable rent
Signed manual adjustments = (Car Rent - Rate)
                          - (New Expense Made - Applied Expense Deductions)
                          - Extra Paid Last Month
Net payable = base payable rent - applied owner expense recovery
              + applied reimbursement + signed manual adjustments
Balance = max(0, net payable - total paid)
Overpaid = max(0, total paid - net payable)
```

Proration uses an exact rational monthly-paise/day fraction and rounds the final
prorated charge once; the displayed daily currency value is not multiplied back
into rent. A full month therefore returns the exact saved monthly amount, even
when its daily rate repeats. The `Car Rent - Rate` difference retains an existing
one-off monthly adjustment. Manual deductions and prior credit remain separate
visible components rather than being lost or charged twice. Net payable may be
negative under the requested signed formula; the existing numeric `payable`
field supports this, while balance remains nonnegative. Summary validation now
accepts a signed `totalPayable` and retains its numeric-only cache whitelist.

### Downtime approval and expense responsibility

The existing Add Expense dialog exposes an initially unchecked **Deduct these
downtime days from owner rent** control only to users with the existing Owner Edit
grant. It requires confirmed downtime and valid dates. The server independently
checks that grant when `rentDeductible: true` is submitted. This marks existing
Expense metadata; it does not create another maintenance or expense record.
Operational maintenance also supports optional `ownerRentDeductible`; absence
on existing records means no day deduction.

The service unions applicable dates across noncancelled/nondeleted operational
maintenance and owner-reported expense downtime. Operational periods retain
their existing `[start, end)` convention; expense business dates remain inclusive.
Dates are clipped to the settlement month and onboarding date. Overlapping
reports, duplicate requests and repeated recalculations cannot deduct a day twice.

Saving explicitly approved downtime may refresh an eligible open current-month
settlement in the same transaction as the expense. Transaction failure rolls both
back. Expense **amounts** remain pending manual application: Company responsibility
does not create an owner recovery, Owner/Mix recovers only the outstanding owner
share actually funded by the company, and an owner's payment of the company's
share creates a pending reimbursement. The existing idempotent Apply actions,
audit history, payment splits and authenticated receipt storage remain in use.

### Scheduling and compatibility

The existing server worker still runs five seconds after startup and then hourly,
with bounded follow-up batches when work remains. Missing monthly records use
the new proration service. The worker additionally reconciles up to 120 eligible
open, unpaid current-month records per batch. `Generate Due Rent` invokes the
same reconciliation within its existing fleet scope and reports its count.
Neither generation nor reconciliation depends on an open browser.

Previously paid, historical and finalized calculation snapshots are not
automatically repriced. Legacy records retain their saved monthly calculation
and display that basis. Finalized financial values reject edits. Paid current
version-1 snapshots can refresh only through an explicit authorized current
action; their recorded payment amount is preserved. History uses saved snapshots
after the month closes, so subsequent maintenance edits cannot reprice old rent.

The drawer refreshes on focus and every minute, and uses the server's next India
month boundary to refresh while open. Mutation invalidation still refreshes
history/summary after manual application. New-policy owner forms show server
totals for an unchanged record and defer revised owner totals to Save; vehicle
revenue previews remain live and unchanged. No frontend owner-rent calculator or
production placeholder values were introduced.

All schema changes are additive, apart from permitting signed derived payable
values. No data backfill, index migration, library installation or environment
change is required. Existing unique-index guards and transactions remain active.

Phase 5 verification passed: the owner backend suite ran 64 checks, the final
expense/finance/revenue suite ran 106 checks, and the frontend suite ran 62 checks.
These suites overlap. Final targeted runs also passed 12 owner-rent persistence
checks and eight UI checks, including policy activation and list projection
coverage. Coverage includes India-month selection, full/partial/leap months,
paise rounding, overlapping downtime, transaction rollback, manual adjustments,
signed credit, historical protection, receipts, cache behavior and actual
timer-driven generation without browser requests. The production webpack build,
backend syntax checks and both repositories' whitespace checks passed. Tests
used isolated MongoDB databases; no live-data migration or deployment was run.

## Phase 6: rent calculation integration

The existing version-1 owner-rent calculator remains the single authority for
proration, stored settlement totals and the monthly drawer. It includes the
onboarding day, divides by the actual Gregorian calendar month (including
century leap-year rules), and rounds the prorated charge to paise without first
rounding the daily rate. Signed manual adjustments, approved expense recoveries
and reimbursements then use integer-paise arithmetic.

The downtime integration reads the existing Maintenance and Expense records.
It clips dates to each settlement month and the eligible onboarding period,
deduplicates overlaps across both sources and applies only explicitly approved
rent-deductible days. Expense downtime stays tied to its saved vehicle and owner
identity. Cancelled/deleted maintenance and another owner's expense reports do
not reduce this owner's rent. New historical information does not automatically
reprice closed months or overwrite their saved rent rates and ownership snapshots.

Payment statuses derive from the ledger's recorded `actualAmountPaid` and its
calculated net payable. For version-1 calculations, zero liability with zero
recorded payment remains **Unpaid** rather than automatically becoming **Paid**.
Positive recorded amounts yield **Partially Paid**, **Paid** or **Overpaid** as
appropriate. The authorized signed formula still reports credit when net rent
is negative: `max(0, totalPaid - netPayable)`. Generation, downtime approval,
reconciliation and Apply Adjustment never create a payment or transfer money.
Protected historical settlements and the legacy fixed-monthly policy retain
their existing compatibility rules.

Expense responsibility and actual payment remain independent. Owner-paid own
shares and company-only costs create no owner recovery. Only the outstanding
owner share funded by the company becomes a pending deduction; company shares
funded by the owner become pending reimbursements. The existing authorized
manual Apply actions update rent once, with actor/time and before/after audit
snapshots; pending amounts stay outside net rent.

Regression coverage in `tests/vehicle-owner-rent-integration.test.mjs` exercises
last-day onboarding, February/century leap years, exact rounding, all payment
statuses, zero-payable reconciliation, month-spanning overlapping maintenance,
ownership isolation and actual expense application through the APIs. The rent
schedule suite additionally compares entire historical rows before and after
template rate/name edits. Tests use isolated MongoDB databases.

Phase 6 verification passed all 99 checks across the owner API, model, rent,
proration, expense, information, cache and vehicle-revenue regression suites.
Backend syntax and both repositories' whitespace checks also passed. No live
database migration, payment or deployment was performed.

## Phase 7: record monthly rent payments

The current-month rent dialog includes **Record Payment** for users with the
existing Owner View and Edit permissions. Its compact form displays the owner,
vehicle, server-selected settlement month, payable, already paid and balance.
It accepts a positive amount, India payment date, Cash/UPI/Bank Transfer/Cheque/
Other method, optional transaction reference, remarks and optional receipt.
The date defaults to the server's Asia/Kolkata business date; future dates are
rejected. The form records a payment already made and never calls a bank,
payment gateway, wallet, customer collection or payroll payout.

The audit found that owner payments previously used only the existing monthly
ledger's cumulative `actualAmountPaid`. Customer `PaymentHistory` requires a
booking, while EmployeePayment requires a payroll/advance and HR authorization.
Neither is an equivalent owner-payment service. The implementation therefore
extends `vehicleowners` with optional embedded `ownerPaymentHistory` entries;
it does not add a payment collection or duplicate the settlement calculation.
Records without this field remain compatible. The paid amount present before
the first entry is shown as a previously recorded opening amount, without
inventing its transaction date, method or receipt.

### API and transaction behavior

- `POST /vehicle-owners/:settlementId/payments` requires Owner View and Edit.
  JSON or multipart fields: `vehicleId`, `version`, `clientRequestId`, `amount`,
  `paymentDate` (`YYYY-MM-DD`), `method` (`cash`, `upi`, `bank_transfer`, `cheque`,
  `other`), optional `transactionReference`, `remarks`, `confirmOverpayment` and
  optional multipart `receipt`. Only an open current-month settlement accepts
  a new payment. The submitted vehicle and optimistic version must match.
- The existing ledger is loaded and its cumulative paid amount is increased in
  integer paise. Its existing authoritative calculator updates balance, payment
  status and overpayment. The payment and resulting audit snapshot are saved in
  the same transaction and document. No rent-rate, expense or downtime refresh
  is silently bundled with payment recording.
- An amount above the saved remaining balance requires explicit
  `confirmOverpayment: true`; otherwise the API returns 409 with code
  `OWNER_RENT_OVERPAYMENT_CONFIRMATION_REQUIRED`. The UI shows the excess and an
  initially unchecked confirmation, cleared whenever the amount changes. Excess
  remains on its original settlement under the existing overpayment policy.
- The actor's `clientRequestId` identifies one immutable submission on that
  settlement. Matching retries return the original payment with `duplicate:
  true`; changed payloads return 409. Concurrent saves serialize through the
  existing transaction, unique monthly-ledger index and optimistic version.
  Reusing a nonempty method/reference pair on the same settlement is rejected.
  The client locks an uncertain submission and retries the identical payload.
- Receipt upload and delivery reuse the existing authenticated Cloudinary
  service: JPG/PNG/WebP, up to 10 MB. Failed or duplicate submissions remove new
  uploads. `GET /vehicle-owners/:settlementId/payments/:paymentId/receipt`
  requires Owner View and the existing fleet read scope, including after a
  vehicle becomes unavailable. Responses expose authenticated API paths only.

Payment history stores the original vehicle/owner/period snapshot, amount,
payment date/method/reference, remarks, recording actor/time, before/after paid
totals, resulting balance/status and confirmed-overpayment flag. Saved entries
cannot be edited or removed through model saves. A ledger with payment history
cannot be relinked to another vehicle, owner identity or settlement month.
Finalized records retain their existing financial-write protection.

The existing owner editor still supports cumulative paid-total corrections.
Once itemized payment history exists, such a change appends a signed
`TOTAL_CORRECTION` audit entry while preserving every original payment. It is
displayed separately from a physical payment. Direct unaudited paid-total
changes on an itemized ledger are rejected. Monthly generation copies neither
paid totals nor payment history into the next month's rent.

The existing financial-history endpoint adds `payments`, `hasMorePayments`,
`paymentPage` and `openingPaidAmount`. `paymentPage` pages 20 entries at a time;
`paymentPeriod=current` (default) reads the current month, while `all` reads the
linked ownership's saved periods. The rent dialog and History display the
entries and receipts. Successful recording refreshes the current drawer and
uses the existing `vehicleOwners` mutation topic to invalidate table, detail
and summary queries. Session fencing, permission checks, themes and the current
table layout are preserved. No new dependency, collection or index is required.

Phase 7 verification passed: all 99 existing owner-finance/revenue checks, a final
37-check owner API/model/payment run, the 13-check payment suite including an
expense applied after a partial payment, and 68 owner UI checks. These suites
overlap. Coverage includes permission boundaries, precise partial/excess
payments, concurrent retries, stale versions, receipt cleanup/access, immutable
history, paid-total corrections (including invalid cleared values), finalized
and historical protection, paging and next-month payment isolation. The webpack
production build, backend syntax checks and whitespace checks passed. All
database tests used isolated MongoDB; no live migration or deployment was run.

## Phase 8: complete vehicle owner history

The existing History action opens a responsive modal up to 1120px wide, using
the existing theme, dialog, field, status and receipt components. It presents
owner/vehicle/registration/onboarding details and eight compact summary values:
current contractual monthly rent, historical payable, rent paid, outstanding,
maintenance expenses, unique maintenance days, company share and owner share.
Four keyboard-accessible tabs show **Monthly Rents**, **Maintenance**,
**Payments** and **Expenses**. Arrow keys, Home and End select tabs; paging is
independent per tab. Pending tab requests never display another tab's rows.

### Existing API extension and vehicle boundary

`GET /vehicle-owners/:id/financial-history?view=vehicle&vehicleId=:vehicleId&tab=monthly-rents&page=1`
uses the existing Owner View permission and fleet read scope. Allowed tabs are
`monthly-rents`, `maintenance`, `payments` and `expenses`; each page contains up
to 20 records and returns an authoritative total/count and `hasMore`. The
selected owner-row ID supplies existing authorization context; `vehicleId` must
match that row or the API returns 409. Client month/year filters are rejected.
The existing financial-history contract without `view=vehicle` remains intact
for the current-month rent dialog and previous clients.

Complete History follows the selected **vehicle**, including its previous saved
ownership periods. It never expands an owner identity into their other vehicles.
Expense selection uses the immutable expense vehicle reference, including when
the original ledger row was later moved elsewhere. Original owner/vehicle names,
registration, payment allocations and expense application audits remain visible.
Payment and expense cards are shared with the current-month rent dialog.

The server sets the range from the vehicle's India onboarding date through its
actual current Asia/Kolkata business date. Soft-deleted vehicles retain their
saved onboarding date; when a vehicle is missing, a saved owner-rent onboarding
snapshot is used if available. Unknown dates stay unknown and existing records
remain readable. Missing saved rent months are reported rather than fabricated.
Future settlement months and expenses dated outside the range are excluded.
Payments follow their saved monthly allocations within the vehicle's history
window, retaining original payment dates, corrections and audit timestamps.
Earlier unitemized paid amounts are disclosed without inventing transactions.

### Authoritative summaries and maintenance

Summary totals cover the entire matching history, not the displayed page.
Historical payable and paid use stored `payable` and `actualAmountPaid` values;
outstanding is the sum of each saved `balance`. An overpayment in one month
does not silently offset another month's outstanding rent. Legacy fixed-monthly
and versioned prorated settlements retain their saved financial basis. Current
monthly rent is the current settlement's saved Rate; an absent record is shown
explicitly, without substituting a historical amount. Monetary aggregation uses
decimal sums of integer paise and the existing precision checks.

Maintenance expense totals use the recorded owner Expense entries categorized
as Maintenance. Company/owner share totals use the saved allocations across all
owner expenses for the selected vehicle and date range. Operational Maintenance
job costs are shown separately and are not added to the expense ledger again;
the existing models do not contain a reliable cross-reference for identifying
the same bill across those two sources.

The Maintenance tab includes saved jobs and owner maintenance/downtime expense
reports. It preserves operational `[start, end)` and expense inclusive-day
conventions through a shared range helper also used by the rent service.
Summary days are the union of applicable dates clipped to onboarding through
today, including overlaps across both sources and ownership changes. Cancelled
jobs remain visible with zero counted days; deleted jobs are excluded under the
existing policy. Ongoing jobs count only through today. These history-day facts
do not recalculate or change any stored monthly rent deduction.

Expense Apply actions still call the existing authorized manual settlement
functionality. An action is offered only for an expense matching the current
vehicle/ownership identity and targets the actual current settlement, even when
History opened from an older owner row. Unavailable vehicles and finalized
settlements retain their existing write protection. Successful application
refreshes history summaries through the existing mutation topics. Opening or
paging History performs no writes, generation, repricing or payment operation.

No collection, index migration, library, company-scope architecture or main-table
layout was added or changed. Tests cover whole-period totals, all ownership
periods of one vehicle, exclusion of another vehicle with the same owner,
relinked expense anchors, unique day counting, future/cancelled/deleted records,
pagination, authorization, stale selection, receipts, tab keyboard behavior,
loading-state isolation and authorized adjustment refreshes.

Phase 8 verification passed all 119 backend checks across owner history, rent,
payments, expenses, authorization, models, caching, onboarding and vehicle
revenue, plus all 71 owner UI checks. The webpack production build, backend
syntax checks and both repositories' whitespace checks passed. MongoDB tests
used isolated databases; no live-data migration or deployment was performed.

## Phase 9: monthly settlement table and details

The Monthly Rents history tab displays all 16 requested columns, newest saved
month first: Month / Year, Monthly contractual rent, Eligible days, Maintenance
days, Payable days, Rate per day, Gross rent, Maintenance deduction, Owner
expense deduction, Reimbursements, Net payable, Paid amount, Outstanding balance,
Overpaid amount, Status and View Details. Each row retains its saved owner name.
The wide table scrolls within the existing history modal. Main-page columns and
the surrounding history tabs and summary cards are unchanged.

The owner daily rate comes from the authoritative owner-rent breakdown, never
the vehicle's revenue Rate/Day. The browser formats money for display without
calculating rent. Historical breakdowns use the selected row's saved contractual
rate, adjustments and versioned day terms. Older fixed-monthly records retain
that policy; unknown day facts show Not recorded and the unused daily rate shows
Not applied. Missing months are not reconstructed from the current rent.

`GET /vehicle-owners/:id/financial-history?view=settlement&vehicleId=:vehicleId&settlementId=:settlementId&expensePage=1&maintenancePage=1&paymentPage=1`
extends the existing read endpoint and Owner View authorization. The selected
settlement must belong to the exact vehicle and existing fleet scope, within
its history period through the actual current month. Stale vehicle selection,
malformed IDs/pages, and client pricing or month/year parameters are rejected.
Both previous financial-history contracts remain supported.

View Details reuses the complete owner-rent breakdown and expense, maintenance,
payment and receipt components. It includes saved day snapshots, manual
adjustments, original ownership details, finalized state, remarks, payment
allocations and adjustment audit information. Each related section has its own
20-record pagination and total count. Payments and their cumulative amounts are
read from the same saved monthly document snapshot. Unitemized opening payments
are disclosed rather than converted into invented transactions.

Related expenses use their immutable vehicle and ownership references. They
include expenses dated in the eligible month, downtime overlapping that month,
and expenses explicitly applied to the selected settlement even when recorded
in another month. A source label distinguishes applied adjustments from period
records; an expense's presence never deducts it again. Pending adjustments stay
pending, and this detail view offers no financial write actions.

Operational jobs use the existing nondeleted maintenance records and interval
conventions. Owner maintenance/downtime expense records use the same ownership
filter as the selected settlement. Job metadata is related period context;
historical rent uses the saved maintenance and deductible-date snapshots. Older
terms do not contain immutable job IDs or archived copies of later-edited jobs,
so the UI explicitly distinguishes current related metadata from those saved
calculation dates. Reads never refresh terms, modify finalized settlements,
generate months, create payments or initiate transfers. No collection, schema
migration, dependency or revenue formula is added.

Phase 9 verification passed 59 backend checks: 12 vehicle/settlement history
checks and 47 existing payment, rent, owner API and revenue compatibility checks.
All 73 owner UI checks and the webpack production build passed, along with
backend syntax and whitespace checks. Coverage includes historical rates,
leap-month day snapshots, finalized settlements, cross-month adjustments,
independent pagination beyond 20 entries, vehicle/ownership boundaries,
read-only database comparisons and stale-response isolation. Tests used
isolated MongoDB databases; no live-data migration or deployment was performed.

## Phase 10: maintenance history table and details

The Maintenance tab in the existing owner History dialog now shows all 15
requested columns: Maintenance ID, Start date, End date, Maintenance days,
Deductible days, Maintenance type, Reason / Remarks, Total cost, Company share,
Owner share, Actual payer, Rent deduction, Settlement month, Created by and View
Details. The table scrolls within the existing responsive modal and retains
server pagination. Operational jobs use their real MongoDB IDs; expense-backed
maintenance also displays the existing expense reference. No main owner-table
columns or financial policies change.

View Details reuses the existing financial-history endpoint with
`view=maintenance&vehicleId=:vehicleId&source=maintenance|expense&maintenanceId=:id&allocationPage=1`.
It requires the existing Owner View grant and fleet read scope, validates the
selected vehicle, and looks up the exact operational job or immutable expense
vehicle reference. Records outside the vehicle's history window, unrelated
vehicles, unsupported sources and client pricing/month overrides are rejected.
The original financial-history views remain supported.

Operational job details show original times and duration, garage/contact/GSTIN,
parts/labour/total costs, odometer, expected and actual completion information,
completion notes, images, creator, creation/update dates and recorded status
changes with actor names, dates and notes. The maintenance model does not store
company/owner responsibility splits, actual payer amounts or a last editor for
every edit; unavailable facts remain Not recorded. A completion card photo is
shown as a document and never treated as proof of a financial payment.

Expense-backed records retain their original owner/vehicle snapshots, company
and owner responsibility, actual payment split, recoverable and reimbursable
amounts, receipt and created/updated actor references. Applied expense audit
information retains its explicit target settlement, actor, timestamp, period
and before/after amounts. A bill spanning several rent months is not charged
again or automatically split into new expenses; its financial adjustment stays
in the month to which an authorized user applied it.

### Saved monthly allocation and overlap handling

The server splits each original maintenance period into calendar months using
the existing operational `[start, end)` and expense-inclusive date conventions.
Each allocation displays original period days, eligible days clipped to the
saved onboarding date, intersections with saved deductible date snapshots,
the month's saved contractual rate and its authoritative maintenance deduction.
February/leap years and month/year boundaries use the existing rent utilities.
Up to 20 months are returned per detail page; the list previews three months and
points to details for longer periods. Missing settlements and legacy fixed-month
records are identified without inventing day deductions or using today's rate.

Existing rent terms record dates, not immutable job IDs. Consequently a saved
deductible date may match multiple overlapping records, and later job edits may
differ from the saved terms. Counts are explicitly labelled **saved date
matches**. Deduction amounts are explicitly labelled **month totals**; they are
not assigned as exclusive per-job charges or added across overlapping jobs.
The allocation describes saved financial facts and current related job metadata;
it never refreshes terms or changes historical, finalized or paid settlements.
Full original duration is distinct from elapsed days in the through-today history
window. Future settlement periods do not generate new ledger records on read.

### Maintenance documents

`GET /vehicle-owners/:id/maintenance/:maintenanceId/attachments/:kind` serves
stored bill/card/additional-image references with the existing Owner View and
vehicle authorization. It reuses the existing attachment storage reader,
allowlisting the configured Cloudinary cloud and supported image formats.
Client URLs, redirects, unrelated vehicles, invalid kinds and unsafe legacy
references are rejected. DTOs expose authenticated API paths rather than raw
storage URLs. The existing attachment viewer retrieves protected blobs and
retains its preview, cleanup and retry behavior. Owner expense receipts keep
their existing immutable expense receipt route.

No collection, schema migration, library, payment action, maintenance status
mutation or owner-rent/revenue calculation policy was introduced.

Regression testing also exposed an initial idle-search debounce in the existing
Add Vehicle owner picker that could reset pagination or keyboard selection.
The picker now schedules a search reset only when its trimmed search text
actually changes. The existing retry/paging/keyboard test now waits beyond the
idle debounce interval to verify that page two stays selected. Vehicle form
fields, creation payloads, validation and upload behavior are unchanged.

All history views share the existing onboarding-date fallback: live vehicle,
selected saved terms, then the earliest scoped saved onboarding snapshot for
that vehicle. Settlement-specific saved terms keep precedence for their own
calculation. Removed vehicles retain available archived dates; genuinely unknown
dates remain unknown instead of producing invented eligible-day counts.

Phase 10 verification passed 20 vehicle, settlement and maintenance history
checks, plus 27 existing payment, owner-rent, scheduler and revenue checks.
All 64 owner-administration UI checks passed; all 12 owner-information UI checks
passed after the owner-picker race fix. The final-source webpack production
build, backend syntax checks and both repositories' whitespace checks passed.
Coverage includes leap-year and cross-month allocation, overlapping date
matches, original versus elapsed duration, future periods, missing/legacy terms,
historical rates, removed vehicles, ownership changes, precise expense/payment
splits, adjustment audits, protected documents, pagination, stale response
isolation and byte-for-byte read-only record comparisons. Database tests used
isolated MongoDB instances; no live-data migration or deployment was performed.

## Phase 11 — Vehicle-specific payment history

The existing History drawer's Payments tab now displays the ten requested
columns: payment ID, payment date, settlement month, amount, method, transaction
reference, remarks, recorded by, receipt and View Details. Long values wrap in
the existing responsive history table. Shared theme tokens, keyboard-accessible
buttons, server pagination and the existing History refresh remain in use.

View Details displays the immutable transaction snapshot supplied by the
existing payment DTO: original settlement ID and month, original owner and
vehicle identifiers and names, payment metadata, recorder identity and time,
overpayment confirmation, and the saved payable, paid-before, paid-after,
balance, overpaid amount and status. These values describe the time of
recording; they are not recalculated using today's owner, rate or settlement.
The focused detail section follows the selected row on the active page and is
removed when that transaction is no longer present.

Receipt buttons reuse the authenticated attachment viewer and the existing
`/vehicle-owners/:settlementId/payments/:paymentId/receipt` route from the
payment DTO. The original parent settlement remains in the URL even when
History was opened from a different month's owner row. Storage references and
request identifiers remain private. Missing receipts and transaction metadata
are shown as unrecorded. Opening paid balances with no itemized transactions
are disclosed separately. Signed paid-total corrections remain visibly labelled
audit entries rather than invented payments.

The existing vehicle-scoped history aggregation supplies all pages across
ownership changes. Opening, refreshing, paging, viewing details and reading
receipts use GET requests only. No payment endpoint, collection, schema,
financial calculation, settlement allocation or mutation was added for this
phase. Current-month payment recording and settlement-detail payment cards
continue using their existing components.

Phase 11 verification passed 24 backend checks covering payment history,
existing payment recording and vehicle history. All 66 owner-administration UI
checks passed (the receipt/detail test was rerun after correcting its expected
negative-currency formatting). Coverage includes all ten columns, immutable
details, receipt preview, original settlement routing, ownership changes,
partial payments, signed corrections, opening balances, server pagination,
authorization and repeated read-only refreshes with unchanged database records.
Backend syntax and both repositories' whitespace checks passed. Database tests
used isolated MongoDB instances rather than live records.
The final-source webpack production build passed, including TypeScript and
generation of all 40 static pages. No deployment or live-data migration ran.

## Phase 12 — Vehicle-specific expense history

The existing History drawer's Expenses tab now displays all thirteen requested
columns: expense date and type, total, responsibility, actual payer, company
and owner shares, recoverable and reimbursable amounts, remarks, attachment,
creator and View Details. Values come from the existing vehicle-scoped expense
history response. This includes recorded expenses under previous ownership;
the original vehicle and owner snapshots remain unchanged.

View Details shows the original expense ID/reference, owner record and profile,
original owner month, creator/updater IDs and timestamps, financial responsibility,
actual payment splits, recoverable/reimbursable obligations, downtime dates and
duration, rent-day approval, remarks and bill. Applied adjustments include their
original settlement, period, actor, time and complete saved before/after values.
Pending adjustments retain the existing authorized Apply Deduction and Apply
Reimbursement controls inside details. Existing ownership, current settlement,
finalization and permission checks continue to govern those actions.

The Attachment column opens the same authenticated receipt viewer used by
existing expense cards, using the original owner-record receipt path supplied
by the DTO. Missing attachments and unavailable metadata remain unrecorded.
Details and receipts follow the selected expense on the active page; records
from another page or tab are not retained as the active expense details.
Shared theme tokens, responsive table scrolling and server pagination remain
in use. The main owner table and the expense cards in other financial views
retain their existing behavior.

Expenses and Maintenance reference the same Expense document when an expense
has maintenance or downtime details. The existing server aggregation counts
each owner expense once for company/owner shares and each Maintenance-category
expense once for maintenance expense totals. The UI never adds amounts across
tabs. Pending obligations still require authorized manual application; this
view adds no automatic deduction, reimbursement, payment or historical rewrite.
No schema, collection, migration, endpoint or financial calculation was added.

Phase 12 verification passed all 68 owner-administration UI checks and 35
backend checks covering expense allocation and application, complete vehicle
history, maintenance history, protected receipts and audit preservation.
The shared-maintenance-expense regression verifies matching IDs in both tabs,
unchanged authoritative summaries and byte-for-byte unchanged expense records
after repeated reads. UI checks cover the thirteen columns, original ownership,
full adjustment audit, paging, selection changes and receipt viewing. Backend
syntax and both repositories' whitespace checks passed. Database tests used
isolated MongoDB instances; no live records were changed.
The final-source webpack production build passed, including TypeScript and
all 40 static pages. No deployment or database migration ran.

## Phase 13 — Shared history filters and PDF/CSV export

The existing History drawer now has All Time, This Month, Last Month, Last 6
Months, This Year, Last Year and Custom Date Range filters. Presets resolve on
the server in Asia/Kolkata. Last 6 Months includes the current month plus its
five preceding months. Custom dates are validated in the browser and again on
the server, with the effective range clipped to available onboarding history
and today. Applying or resetting filters resets pagination. The applied period
is shared across tabs; unsaved filter edits must be applied before exporting.

Applicable filters are payment status on Monthly Rents/Payments, payment method
on Payments, and expense type/responsibility on Expenses/Maintenance. Invalid,
unknown or inapplicable filters are rejected by the API. Rent selects complete
saved settlement months overlapping the date range and never reprices them.
Payments select transaction dates independently of their settlement month;
paid-total corrections use their original audit date. Expenses use expense
dates; maintenance uses overlapping downtime/job dates. Expense-specific filters
on Maintenance exclude operational jobs with no recorded owner allocation.

Each tab displays matching server totals across all pages. Settlement-month
summary amounts remain distinct from payment-transaction totals. Operational job
costs remain separate from owner expenses. A shared maintenance Expense document
is not duplicated across financial totals. Missing-month notices do not treat
status-filtered-out settlements as missing records.

`GET /vehicle-owners/:id/financial-history?view=export&vehicleId=...&tab=...`
uses the same read service, ownership snapshots, authorization and filters as
the screen. It returns all matching records, with an explicit 5,000-record
limit. Oversized exports fail instead of silently truncating. Full maintenance
allocations are included, with an explicit 1,200-period per-record limit. Export
totals are summed in integer paise from the exact exported records, including
signed rent and correction values. No financial record is mutated by reads.

PDF reports use the installed jsPDF and AutoTable libraries, following the
existing payroll/report PDF pattern. They contain the actual company's business
name from the saved company User reference, My Sawari branding, owner/vehicle
identity, selected/effective reporting periods, matching totals, complete saved
financial fields, original settlement links and the server generation timestamp
formatted in IST. Detail sections keep wide financial breakdowns readable and
repeat branding/page information. Missing company identity remains unavailable
rather than being replaced with another viewer's business.

CSV reuses the existing `membershipAdmin.mjs` spreadsheet-safe cell formatter,
now also exported for reuse, preserving the existing membership serialization.
Reports include UTF-8 metadata, matching totals, explicit public-field columns,
quoted multiline remarks and formula-safe text. PDF/CSV never serialize whole
model objects or bank fields. The server uses bank-free DTOs even for viewers
with bank permissions; bank-export overrides are not accepted. Authenticated
receipt availability is included without private storage references.

Exports require the existing Owner View grant, bind to the selected vehicle,
tab and applied filters, and do not depend on the table's current page. Duplicate
clicks are locked. Incomplete/mismatched export responses do not produce files.
Closing History aborts the request; scope/session changes prevent a late download.
No new library, collection, migration, payment action or revenue calculation was
introduced. Existing main-table filters and current-month payment actions retain
their existing behavior.

Phase 13 verification passed 75 frontend checks, including actual PDF generation,
CSV escaping and formula protection, all four financial projections, applied
filters, complete exports beyond one page, incomplete-response rejection and
cancelled late downloads. The four report-format checks passed again after the
maintenance financial columns were completed. Across the final filtered-history,
maintenance, vehicle, payment and settlement history suites, 34 distinct backend
checks passed. These cover leap-year/India date boundaries, payment dates linked
to older settlements, actual branding, original rates and ownership, bank-field
omission, exact totals, authorization, explicit oversized-export rejection and
unchanged financial records. The final timestamp regression confirms future
maintenance allocation periods remain future at the report's own year boundary.
The production webpack build passed with TypeScript and all 40 static pages.
Syntax and whitespace checks passed. All database tests ran on isolated MongoDB
instances; no deployment or live-data migration was performed.

## Phase 14 — API and backend integration

All operations reuse the existing `/api/v1/vehicle-owners` router. Its `protect`
middleware, existing permission resolver and `fleetReadScope` business access
rules apply before controller execution. There is no new owner, expense,
maintenance, payment or settlement collection, and no additional company access
restriction. Responses remain private and `no-store`.

The `:id` below is the selected **monthly vehicle-owner record**, not a User ID
or an arbitrary owner-profile identifier. Historical reads use saved ownership
and expense snapshots. Vehicle-wide history includes prior owners of that same
vehicle; it never expands to other vehicles belonging to the owner.

| Operation | Existing endpoint, relative to `/api/v1/vehicle-owners` | Required grants |
| --- | --- | --- |
| Create expense | `POST /:id/expenses` | Owner View + Expense Create |
| Original record's expenses | `GET /:id/expenses?page=1&limit=20` | Owner View |
| Current settlement and pending adjustments | `GET /:id/financial-history` | Owner View |
| Monthly rent history | `GET /:id/financial-history?view=vehicle&vehicleId=…&tab=monthly-rents&page=1` | Owner View |
| Vehicle maintenance history | Same history URL with `tab=maintenance` | Owner View |
| Vehicle payment history | Same history URL with `tab=payments` | Owner View |
| All expenses for the vehicle | Same history URL with `tab=expenses` | Owner View |
| Saved monthly calculation and linked records | `GET /:id/financial-history?view=settlement&vehicleId=…&settlementId=…` | Owner View |
| Maintenance detail and allocations | `GET /:id/financial-history?view=maintenance&vehicleId=…&source=maintenance\|expense&maintenanceId=…` | Owner View |
| Record a payment already made | `POST /:id/payments` | Owner View + Owner Edit |
| Apply pending expense adjustment | `POST /:id/expenses/:expenseId/apply` | Owner View + Owner Edit |
| Complete filtered export data | `GET /:id/financial-history?view=export&vehicleId=…&tab=…` | Owner View |
| Expense receipt | `GET /:id/expenses/:expenseId/receipt` | Owner View |
| Payment receipt | `GET /:id/payments/:paymentId/receipt` | Owner View |
| Maintenance attachment | `GET /:id/maintenance/:maintenanceId/attachments/:kind` | Owner View |

The current settlement endpoint derives the actual Asia/Kolkata month on the
server independently of the table's historical selection. The vehicle history
response combines its selected tab, reporting period, saved current settlement,
summary and pagination. Export reuses the same service and bank-free DTOs; the
existing frontend PDF/CSV utilities format those actual records. It is not a
second financial calculation or a second export dataset.

History pages contain 20 records. The original-record expense endpoint permits
1–100 per page. Saved settlement details independently page expenses,
maintenance and payments through `expensePage`, `maintenancePage` and
`paymentPage`; maintenance detail allocations use `allocationPage`. Page numbers
are bounded at 100,000. Missing page parameters retain their existing defaults;
blank, fractional, exponential, object and array values are rejected. Export
accepts the shared Phase 13 filters and deliberately rejects page parameters;
it fails explicitly if more than 5,000 records match instead of truncating.

Identifiers, allowed fields, amounts, responsibility/payment splits, dates,
versions and filter enums are checked server-side. Array values cannot impersonate
expense types or optimistic-lock versions. Vehicle-specific history requires
the submitted vehicle ID to match the scoped selected owner record. Expense
creation snapshots the actual relationship inside its transaction; application
requires the original vehicle and owner identity. Saved settlement, maintenance
and receipt IDs are constrained to their authorized parent relationships.
Owner/vehicle authorization occurs before uploading new financial receipts.
Approving explicitly rent-deductible downtime additionally requires Owner Edit;
ordinary Expense Create permission does not authorize rent-day deductions.

Financial writes retain the existing MongoDB transactions and optimistic
concurrency checks. Expense creation and explicitly approved day changes commit
together. Applying an adjustment saves its existing ledger totals and expense
audit in the same transaction. Recording a payment appends immutable payment
history and saves the existing cumulative paid total atomically. Historical and
finalized-settlement safeguards, manual adjustment policy, overpayment
confirmation and existing revenue calculations are unchanged. Transactions need
a replica set or transaction-capable MongoDB deployment; there is no fallback
to unprotected related writes.

Expense duplicate protection uses the existing unique requester/request-ID
index. Payment duplicate protection uses the immutable settlement payment entries,
actor/request ID, original payload comparison and versioned transaction. Retries
must reuse the **same clientRequestId and original payload**, including the
original version and receipt presence. Exact replays return `200` with
`duplicate: true`; new records return `201`. Reusing a request ID for different
data returns `409`. The existing transaction-reference check is preserved.
Expense replays also enforce the immutable expense company scope already used
by history and receipts. A later user/business or ledger transfer cannot expose
an old expense through a retry; its global duplicate key still prevents another
financial record from being created.

A lost commit acknowledgement now returns `503` with
`OWNER_FINANCIAL_COMMIT_UNCONFIRMED` and `Retry-After: 2`. It does not delete the
protected receipt, because the financial record may already be committed. The
caller can verify history or retry the original submission; a committed request
is returned without another charge or payment. Ordinary aborted writes still
clean up their newly uploaded receipts. Known database timeouts, transient
transaction failures and connection errors return a safe `503` with
`VEHICLE_OWNER_DATABASE_BUSY`. Errors omit driver messages, connection strings,
private asset references and stacks. Other existing `400` validation, `401`
authentication, `403` permission, `404` scoped-record, `409` conflict and `413`
export-limit responses remain meaningful and unchanged.

Two additive read indexes are included in the existing explicit deployment
manifest, `src/config/readPerformanceIndexes.js`:

- `read_owner_expense_record`: original owner record plus expense date and ID
  ordering, prefixed by record type.
- `read_owner_expense_vehicle`: immutable expense vehicle plus expense date and
  ID ordering, prefixed by record type.

They support deterministic expense pagination and restrict summary/downtime
queries to the relevant vehicle. Existing vehicle-period uniqueness, maintenance
vehicle/date indexes and embedded-payment parent queries are reused. The shared
`scripts/plan-read-indexes.mjs` now derives its collection inventory from the
manifest, so its existing read-only plan and approved additive build also cover
these expense indexes. It preserves existing indexes and skips equivalents; no
startup DDL or index synchronization was added. Review its read-only plan against
the explicitly verified deployment database before using its existing
`--apply --database=<verified database> --approved-index-build` workflow. The
Expense collection remains shared with the mobile backend. No live database
index build or financial-data migration was executed during implementation.

The new backend integration suite passed nine checks against an isolated
MongoDB replica set. It simulates a lost reply after a real commit for both
expense and payment recording, verifies exact retries preserve the original
receipt and single financial record, and rolls back an interruption after both
adjustment writes. It also checks authentication and foreign-scope rejection
across every history/receipt view, malformed scalar/page inputs, safe timeout
errors and expense retry isolation after a user/business and ledger transfer.
With 5,000 additional isolated test fixtures, both new expense page
queries examined exactly 21 documents and keys for 21 results using `IXSCAN`,
without a collection scan or blocking sort. Results and existing unique/index
definitions were preserved.

Final Phase 14 verification passed 100 checks across the existing API, expense,
payment, history/filter/export, maintenance, payable-rent, proration/integration,
saved-settlement and general database index suites. The final expense rerun
passed 28 checks, comprising the nine new integration checks and 19 existing
expense checks after the retry-scope change: **109 distinct backend checks
passed**, with no failures. Syntax checks, tracked diffs and changed untracked
file whitespace checks passed. Frontend code was unchanged in this phase.

## Phase 15 — Automatic data synchronization

Successful expense creation, payment recording and authorized expense application
continue through the existing Axios mutation interceptor, `topicsForMutation`,
`invalidateForTopics` and protected TanStack Query lifecycle. No second cache,
mutation replay, optimistic financial calculation or browser reload was added.

All owner financial queries now depend directly on `expenses` and `maintenances`
as well as their existing owner, vehicle and user topics. This covers the selected
monthly settlement, owner details and table rows, filtered Total Payable / Total
Paid / Total Balance cards, the four vehicle history tabs, saved settlement
details and maintenance allocations. External expense/maintenance notifications
therefore refresh these views even when they do not carry an owner-change topic.
Vehicle picker queries retain their narrower existing dependencies.

The same dependencies were added to the existing legacy owner read policy, so
revisit snapshots and pending legacy reads are retired too. The server's numeric
owner-summary Redis cache now tags and invalidates expense/maintenance
dependencies, preserving its existing transaction/change-stream fencing,
permission/session partitioning, short TTL and MongoDB fallback. No personal,
bank, payment-receipt or expense-detail data was added to that cache.

The existing lifecycle cancels affected in-flight reads, removes inactive
matching pages and coalesces active query refetches. A late response cannot
overwrite refreshed financial values. Previously unmounted tabs/pages obtain a
fresh response when opened. Main-table search, sorting, filters and pagination
remain in place. Existing authorization and session checks remain authoritative.

Redundant success-path `refetch()` calls were removed from expense saving,
payment saving and adjustment application in both financial/history dialogs.
The shared interceptor owns those refreshes; callbacks close their form and
show the existing notice. Manual Refresh controls and verification reads after
an uncertain cancellation remain available. A successful duplicate-request
response follows the same invalidation path without recording another payment
or expense. Failed submissions and read-only quote requests do not fan out
refreshes or retry financial writes.

The existing `OWNER_FINANCIAL_COMMIT_UNCONFIRMED` response is handled separately:
the same mutation topics refresh displayed records to verify the server state,
but the Axios promise still rejects and the form retains its uncertain state,
original payload and request identifier. No financial write is replayed
automatically. Ordinary rejected submissions retain the normal no-refresh
behavior. Session validation still precedes this verification refresh.

Monthly background rent generation, worker timing and reconciliation logic are
unchanged. They continue reading the existing immutable owner expense references
and operational maintenance records. Each month's stored day snapshot replaces
the earlier snapshot using unique eligible calendar dates; overlapping expense
and maintenance reports do not add another deduction for the same day. Only
explicitly rent-deductible downtime affects rent days. Recoverable/reimbursable
expense amounts remain pending until manually applied with the existing audited,
transactional action. Historical/finalized safeguards and recorded payments are
preserved.

Synchronization tests use the real Axios interceptors and protected query
lifecycle with a local network adapter. They verify one active refresh for each
of ten owner views after expense/payment/adjustment success, authoritative card
values, preserved unrelated reads, external expense/maintenance events, removal
of inactive cached pages and rejection of stale responses. The owner UI expense
test also asserts exactly one additional table and summary request while keeping
the selected month. The reconciliation regression advances the actual test
business clock into the following month, generates its settlement from newly
recorded expenses/maintenance, adds a later overlapping record, and repeats
hourly reconciliation to verify unique days, no automatic pending-cost deduction
and no duplicate monthly ledger or expense record.

Phase 15 verification passed 94 distinct frontend checks: 71 owner UI checks
and 23 shared cache/API/query lifecycle checks, including four synchronization
regressions using the real API interceptor. It also passed 23 distinct backend
checks across summary caching, authoritative payable rent, scheduler behavior
and future-month reconciliation. The future-month integration suite passed all
eight checks with the model's historical-settlement guard enforced against a
simulated business clock. The final production webpack build passed TypeScript
checks and generated all 40 static pages. Syntax and whitespace checks passed.
No live database, payment record or index was changed during verification.

## Phase 16 — Owner dialog layout and interaction

The owner financial dialogs continue using the administration page's existing
`vo-*` theme tokens, yellow primary buttons, 34px button minimum height, card
borders, typography and payment status badges. Paid and balance cards in the
rent breakdown now reuse the same green and amber metric styles as the main
page. Changes are confined to the owner dialog components and their stylesheet;
the page header, sidebar, table columns, filters and financial services retain
their existing behavior.

Add Expense uses three form columns on desktop, two below 768px and one below
640px, including conditional share/payment splits and maintenance dates. Its
existing header and action footer stay visible while form content scrolls.
The payment form now uses that same body/footer structure, keeping Save Payment
and Cancel accessible on short screens. Owner rent retains four compact summary
cards, with two columns on narrow screens and the existing authoritative
breakdown underneath.

History retains its 1120px maximum width and server-paginated tables. Filters,
exports and tabs share a sticky toolbar above records on viewports wider than
700px and at least 600px tall. On phones and shorter viewports, just the tab bar
stays sticky so the filters do not cover the available reading area. History
summary values remain in two columns on phones. Each wide table owns its
horizontal overflow and a bounded vertical scroll area with sticky column
headings. Pagination and footer actions can wrap at narrow widths.

Dialog bodies use a stable scrollbar gutter and contain scroll chaining.
Headers, errors, notices and long values wrap inside the frame. Empty notices
occupy no space. Background refreshes have a visible status message and retain
the existing busy state. Date-filter validation uses the existing error color.
The shared dialog accessibility hook continues to own Escape, focus trapping,
focus return, layered receipt viewers and background scroll locking. Existing
in-flight financial write guards still prevent dismissal while saving.

`tests/vehicle-owner-dialogs.browser.mjs` runs the actual page/dialog components
with an isolated local fixture and the exact stylesheet order and root font
classes from the production owner route. It uses the existing Next compiler
and installed Chromium, with a disposable profile and localhost-only requests.
It adds no application dependency. Run after the production webpack build:

```powershell
node --test tests/vehicle-owners-ui.test.mjs
npm run build -- --webpack
node --test tests/vehicle-owner-dialogs.browser.mjs
```

The browser matrix covers 1440×900, 768×1024, 600×850, 390×844, 320×568 and
844×390, each in dark and light themes. It checks Add Expense, current rent,
Record Payment and all four history tabs for viewport fit, contained overflow,
scrolling, persistent headers/footers, sticky controls, theme/card/badge parity
and pagination. It also checks loading/error dismissal, Tab/Shift+Tab trapping,
Escape/backdrop close, restored focus and restored page scrolling. The fixture
uses test records only and does not contact application APIs or a database.

Phase 16 verification passed all 71 owner component checks and the Chromium
layout matrix in both themes, including dismissal and keyboard interaction
checks. The final production webpack build passed TypeScript and generated all
40 static pages. Syntax and whitespace checks passed. No live financial records
were changed during verification.

## Phase 17 — Final acceptance and delivery report

Delivery date: 21 December 2026. The implementation uses the actual projects at
`D:\Mysawari_Works\Mysawari\dashboard-my-sawari` and
`D:\Mysawari_Works\Mysawari\my-sawari`.

Status: all 17 phases and all 23 acceptance criteria completed. The final pass
also resolved configured-database index readiness gaps without changing
financial documents.

### 1. Completed implementation phases

| Phase | Delivered behavior |
| --- | --- |
| 1 | Architecture audit: existing `/vehicles/add`, shared vehicle form/edit flow, owner administration, Mongoose models, ledger calculations, uploads, authentication, RBAC, cache and server lifecycle reused. |
| 2 | Per-row portal action menu with exactly Add Expense, This Month's Payable Rent and History; existing View/Edit retained. The preceding Add Vehicle owner-information phase also adds inline new/existing owner selection and validated personal fields. |
| 3 | Compact expense form with selected vehicle/owner identity, responsibility and actual-payer splits, optional explicit downtime and receipt. |
| 4 | Expense persistence in the existing collection, immutable ownership snapshots, integer-paise allocations, idempotency, receipt storage and audited pending adjustments. |
| 5 | Current Asia/Kolkata month drawer with authoritative rent summary, complete breakdown and payment status. |
| 6 | Inclusive onboarding-day proration, actual month divisor, unique approved maintenance dates and preserved saved historical calculations. |
| 7 | Partial payment recording, explicit overpayment confirmation, immutable transaction history and authenticated receipts. |
| 8 | Vehicle-specific complete history, including former owners of the same vehicle, summary totals and four tabs. |
| 9 | Saved monthly settlement table and independently paginated related details. |
| 10 | Maintenance table, complete details, documents, audit and allocation across settlement months. |
| 11 | Payment table, original transaction/settlement relationship, detail view and receipts. |
| 12 | Expense table, full details and adjustment audit; maintenance expenses counted once in financial totals. |
| 13 | Shared period/applicable tab filters and complete filtered PDF/CSV reports using existing utilities. |
| 14 | Existing protected router extended with validated, scoped, paginated and transactional financial operations. |
| 15 | Existing query/realtime invalidation refreshes settlements, rows, cards and histories after writes, with stale-response protection. |
| 16 | Existing themes and page design preserved; compact responsive dialogs, persistent action footers, sticky history controls and contained table scrolling. |
| 17 | Final acceptance audit, integration/UI/browser checks, configured-database readiness inspection and installation of missing declared indexes. |

### 2. Frontend files added or updated

All paths below are relative to `dashboard-my-sawari`. Existing files were
extended in place; new components remain inside the existing owner module.

Owner administration:

- `app/administration/vehicles-owner/_VehiclesOwnerClient.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerDialog.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerForm.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerActionMenu.jsx` — added.
- `app/administration/vehicles-owner/_AddVehicleExpenseDialog.jsx` — added.
- `app/administration/vehicles-owner/_OwnerFinancialActionDialog.jsx` — added.
- `app/administration/vehicles-owner/_OwnerPayableRent.jsx` — added.
- `app/administration/vehicles-owner/_OwnerRecordPaymentForm.jsx` — added.
- `app/administration/vehicles-owner/_OwnerVehicleHistory.jsx` — added.
- `app/administration/vehicles-owner/_OwnerMonthlyRents.jsx` — added.
- `app/administration/vehicles-owner/_OwnerMaintenanceHistory.jsx` — added.
- `app/administration/vehicles-owner/_OwnerPaymentTable.jsx` — added.
- `app/administration/vehicles-owner/_OwnerExpenseTable.jsx` — added.
- `app/administration/vehicles-owner/_OwnerHistoryRecords.jsx` — added.
- `app/administration/vehicles-owner/vehicles-owner.css`

Existing vehicle onboarding and attachment integration:

- `app/vehicles/_VehicleForm.jsx`
- `app/vehicles/_VehicleOwnerInformation.jsx` — added.
- `app/vehicles/vehicles.css`
- `app/track-expenses/_ExpenseAttachment.jsx`

API/cache integration and reusable utilities:

- `lib/queries/vehicleOwners.mjs`
- `lib/cachePolicy.mjs`
- `lib/readPolicies.mjs`
- `services/api.js`
- `utils/vehicleOwners.mjs`
- `utils/vehicleOwnerInformation.mjs` — added.
- `utils/vehicleOwnerExpense.mjs` — added.
- `utils/vehicleOwnerPayment.mjs` — added.
- `utils/vehicleOwnerHistory.mjs` — added.
- `utils/vehicleOwnerHistoryExport.mjs` — added.
- `utils/expenseAdmin.mjs` — accepts existing authenticated owner document paths.
- `utils/membershipAdmin.mjs` — exports the existing CSV cell utility for reuse.

Owner UI/test additions or extensions:

- `tests/vehicle-owners-ui.test.mjs`
- `tests/vehicle-owner-information-ui.test.mjs`
- `tests/vehicle-owner-history-export.test.mjs`
- `tests/vehicle-owner-sync.test.mjs`
- `tests/vehicle-owner-dialogs.browser.mjs`
- `tests/helpers/vehicle-owner-browser.jsx`

The pre-existing user edit in `app/_DashboardClient.jsx` is outside this
integration and is preserved. `_OwnerUi.jsx`, `_OwnerProfileDefaults.jsx`, the
shared dialog/accessibility hook, query lifecycle, authentication and permission
components are reused without a parallel implementation.

### 3. Backend files added or updated

All paths below are relative to `my-sawari`.

Controllers and routing:

- `src/controllers/vehicle.controller.js`
- `src/controllers/vehicleOwner.controller.js`
- `src/controllers/vehicleOwnerExpense.controller.js` — added.
- `src/controllers/vehicleOwnerPayment.controller.js` — added.
- `src/routes/vehicleOwner.routes.js`

Existing models and embedded schemas:

- `src/models/vehicle.model.js`
- `src/models/vehicleOwner.model.js`
- `src/models/Expense.js`
- `src/models/maintenance.model.js`
- `src/models/vehicleOwnerExpense.schema.js` — added embedded schema.
- `src/models/vehicleOwnerPayment.schema.js` — added embedded schema.
- `src/models/vehicleOwnerRentTerms.schema.js` — added embedded schema.

Authoritative services:

- `src/services/vehicleOwnerRent.service.js` — added generation/reconciliation service.
- `src/services/vehicleOwnerRentCalculation.service.js` — added owner-rent calculator.
- `src/services/vehicleOwnerPayment.service.js` — added ledger payment helpers.
- `src/services/vehicleOwnerHistory.service.js` — added saved history reader.
- `src/services/vehicleOwnerMaintenanceHistory.service.js` — added maintenance allocation/detail reader.

Validation, read invalidation and index deployment integration:

- `src/utils/vehicleOwnerCalculations.js`
- `src/utils/vehicleOwnerDatabaseErrors.js` — added.
- `src/utils/vehicleOwnerExpense.js` — added.
- `src/utils/vehicleOwnerPayment.js` — added.
- `src/utils/vehicleOwnerPersonal.js` — added.
- `src/utils/vehicleOwnerMaintenance.js` — added.
- `src/utils/vehicleOwnerHistoryFilters.js` — added.
- `src/utils/vehicleOwnerHistoryExport.js` — added.
- `src/realtime/vehicleOwnerReadCache.js`
- `src/config/readPerformanceIndexes.js`
- `scripts/plan-read-indexes.mjs`
- `src/server.js` — starts/stops the server-side owner worker with the existing lifecycle.

Backend test additions or extensions:

- `tests/vehicle-owner-api.test.mjs`
- `tests/vehicle-owner-read-cache.test.mjs`
- `tests/vehicle-owner-backend-integration.test.mjs`
- `tests/vehicle-owner-expense.test.mjs`
- `tests/vehicle-owner-information.test.mjs`
- `tests/vehicle-owner-rent.test.mjs`
- `tests/vehicle-owner-rent-integration.test.mjs`
- `tests/vehicle-owner-payable-rent.test.mjs`
- `tests/vehicle-owner-payments.test.mjs`
- `tests/vehicle-owner-history.test.mjs`
- `tests/vehicle-owner-settlement-history.test.mjs`
- `tests/vehicle-owner-maintenance-history.test.mjs`
- `tests/vehicle-owner-payment-history.test.mjs`
- `tests/vehicle-owner-history-filters.test.mjs`

This integration document is the delivery, operation and acceptance record.

### 4. Existing models reused

| Existing model/collection | Responsibility |
| --- | --- |
| `VehicleOwner` / `vehicleowners` | Owner identity references, recurring source, monthly settlement, saved rates/terms, adjustments and embedded payment audit. |
| `Vehicle` / `vehicles` | Vehicle relationship, `createdAt` onboarding date and optional recurring schedule cursor. |
| `Expense` / `expenses` | Actual owner cost, receipt, immutable original ownership, responsibility/payment split and adjustment application audit. |
| Existing Expense counter | Existing expense reference-number sequence. |
| `Maintenance` / `maintenances` | Operational maintenance, downtime intervals, existing documents and explicit rent-deductibility flag. |
| `User` and existing RBAC models | Authentication, business access, permissions and actor references/snapshots. |

The three new `*.schema.js` files define embedded data only. No owner, expense,
maintenance, payment or settlement collection was added. Existing upload/storage
and authenticated attachment-reading services are reused.

### 5. Database schema changes and configured-database readiness

Additive fields are optional/defaulted for backward compatibility:

- `Vehicle.ownerRentSchedule`: enabled flag, source owner-record reference, next
  period and updater; excluded from ordinary vehicle DTOs.
- `VehicleOwner`: `ownerEmail`, `ownerPinCode`, `ownerProfileId`, `finalizedAt`,
  `ownerRentTerms`, `ownerPaymentHistory`, `expenseReimbursement`,
  `appliedExpenseDeductions`, `generationSource` and `generatedFrom`.
- `Expense`: owner-specific `recordType`, embedded `ownerExpense`, audit updater
  and the owner-only `recorded` status. Existing employee requests retain their
  original fields, query population and finance flow.
- `Maintenance.ownerRentDeductible`: absent/false retains the existing behavior.
- Version-1 owner-rent derived payable values can be signed, preserving an
  excess-deduction credit; legacy saved calculation behavior remains available.

Read-only metadata inspection of the configured application database confirmed
transaction support and all three existing owner indexes, including unique
`(vehicleId, year, month)`. It identified three missing declared expense indexes.
Phase 17 installed only those indexes and verified them again:

| Index | Definition | Result |
| --- | --- | --- |
| `read_owner_expense_record` | `recordType`, `ownerExpense.ownerRecordId`, descending `expenseAt`, descending `_id` | Added non-unique read index; covered. |
| `read_owner_expense_vehicle` | `recordType`, `vehicle.id`, descending `expenseAt`, descending `_id` | Added non-unique read index; covered. |
| `requestedBy_1_clientRequestId_1` | Existing Expense model's unique `(requestedBy, clientRequestId)`, partial to string request IDs | Restored declared duplicate protection after a successful duplicate preflight; verified. |

The duplicate preflight found no conflicting expense request keys. No existing
index was dropped or replaced, and no application document, payment, expense,
settlement value, environment setting or historical rate was modified by the
readiness work. Other deployments should inspect these same existing
declarations before enabling financial writes; the APIs retain their fail-closed
uniqueness guards.

### 6. APIs added or extended

All owner routes use the existing `/api/v1/vehicle-owners` router and require
authentication and existing grants/business access. `:id` is the selected monthly
owner ledger record.

| Method/path | Purpose |
| --- | --- |
| `POST /api/v1/vehicles/create` | Existing multipart creation extended with optional inline `ownerInformation`, transactionally linked to the vehicle. |
| `GET /api/v1/vehicle-owners/owner-options` | Search/paginate real saved owner identities for reuse. |
| `GET /api/v1/vehicle-owners/rent-preview` | Authoritative onboarding/proration preview. |
| `POST /api/v1/vehicle-owners/generate-monthly-rent` | Existing scoped generation action uses the same worker/reconciliation services. |
| `GET /api/v1/vehicle-owners`, `GET /summary`, `GET /:id`, `POST /`, `PATCH /:id` | Existing list/summary/detail/create/update extended with the new safe metadata and settlement service. |
| `POST /:id/expenses`, `GET /:id/expenses` | Save and page real owner expenses. |
| `POST /:id/expenses/:expenseId/apply` | Apply one authorized pending deduction/reimbursement transactionally. |
| `GET /:id/financial-history` | Actual current India month, saved calculation, pending obligations and paged expenses/payments. |
| Same URL, `view=vehicle&vehicleId=...&tab=monthly-rents\|maintenance\|payments\|expenses` | Complete vehicle-specific history and selected-tab pagination. |
| Same URL, `view=settlement&vehicleId=...&settlementId=...` | Saved calculation and linked expenses, maintenance and payments. |
| Same URL, `view=maintenance&vehicleId=...&source=maintenance\|expense&maintenanceId=...` | Complete maintenance record and paged saved monthly allocations. |
| Same URL, `view=export&vehicleId=...&tab=...` | Complete authorized filtered dataset for PDF/CSV. |
| `POST /:id/payments` | Record an already-made payment; partial payments and explicit overpayment confirmation. |
| `GET /:id/expenses/:expenseId/receipt` | Authorized expense receipt. |
| `GET /:id/payments/:paymentId/receipt` | Authorized original payment receipt. |
| `GET /:id/maintenance/:maintenanceId/attachments/:kind` | Authorized maintenance bill, card or image. |

After the first full prefix in this table, abbreviated paths are relative to
`/api/v1/vehicle-owners`. Phase 14 above specifies permission combinations,
validation, pagination and error contracts in detail.

### 7. Financial calculation and adjustment rules

- The authoritative server service prices owner rent from the vehicle's India
  onboarding date, including that day, using the saved monthly owner rate and
  actual calendar days. February and leap years are supported.
- Daily rent is retained as an exact monthly-paise/calendar-days fraction.
  Final base/gross amounts round to paise; the displayed daily rate never feeds
  another frontend calculation.
- Eligible payable days exclude unique explicitly deductible maintenance dates
  only. Overlaps count once, dates before onboarding are excluded, and intervals
  allocate to their corresponding months. Existing operational maintenance end
  times remain exclusive; expense downtime calendar dates remain inclusive.
- Base rent equals monthly rent times payable days divided by calendar days.
  Net payable equals base rent minus applied owner recoveries plus applied
  reimbursements plus signed existing manual adjustments.
- Existing manual car-rent overrides, manual expenses and prior credit retain
  their existing financial effect and are identified in the breakdown.
- Responsibility and actual payer are independent. Recovery is
  `max(companyPaid - companyShare, 0)`; reimbursement is
  `max(companyShare - companyPaid, 0)`. An owner's directly paid share produces
  no additional recovery. Company-only responsibility produces no owner cost
  deduction.
- Saving a cost records pending obligations. Authorized Apply Deduction or Apply
  Reimbursement uses the existing ledger, records actor/time and before/after
  totals, and applies each expense once. Explicit approved downtime affects rent
  days separately from applying the expense amount.
- Outstanding is `max(netPayable - totalPaid, 0)`; overpaid is
  `max(totalPaid - netPayable, 0)`. Status derives from saved settlement/payments:
  Unpaid, Partially Paid, Paid or Overpaid. A zero-charge version-1 record with
  no payment remains Unpaid; saved legacy status behavior is preserved.
- New Record Payment and expense Apply actions target an open current-month
  settlement. Payments retain original relationships, request IDs and receipts.
  Partial payments work; excess payments require explicit confirmation. Existing
  cumulative-paid corrections remain audited entries.
- Automatic generation runs five seconds after server startup and then hourly,
  with bounded catch-up batches for enabled schedules. Unpaid current settlements
  reconcile through the same service. Paid/finalized/historical calculations are
  protected from automatic repricing. Recorded payments are preserved.
- Vehicle Rate/Day, Max Revenue, Available Car Revenue, booking/handover/rental
  calculations and operational status remain on their existing calculation path.
  These APIs record money already paid; they initiate no transfer.

### 8. History, exports and acceptance evidence

History stays within the selected vehicle, including its saved prior ownership
snapshots. It uses recorded monthly rates and day snapshots, authentic payment
entries, original expense relationships, maintenance allocations, documents and
audit actors/timestamps. Missing legacy monthly records/day snapshots are
identified rather than inventing historical rates or transactions.

All Time, This Month, Last Month, Last 6 Months, This Year, Last Year and Custom
Range share server-side Asia/Kolkata filtering, with applicable payment-status,
expense-type, responsibility and payment-method filters. PDF and CSV use that
same authorized filtered dataset, including branding, owner/vehicle/period,
complete financial details, totals and generation date. Bank details are omitted.
CSV retains spreadsheet escaping; PDF reuses installed jsPDF/autotable. Exports
over 5,000 records return an explicit limit error rather than a truncated report.

| Acceptance criterion | Evidence/result |
| --- | --- |
| [x] Three-dot button on every row | Owner UI tests cover separate row contexts and missing/crossed selection protection. |
| [x] Existing View/Edit unchanged | Existing owner and Fleet Manager UI checks pass. |
| [x] Exactly three requested options | Menu text/count, icons, keyboard navigation, portal positioning and dismissal checked. |
| [x] Add Expense persists actual records | HTTP/Mongoose integration saves to the real Expense collection in an isolated replica set. |
| [x] Company/Owner/Mix responsibility | Split validation and persisted allocations checked. |
| [x] Actual payer stored separately | Company/Owner/Both cases and net obligations checked. |
| [x] Correct maintenance days | Inclusive expense dates, exclusive operational ends, leap/month boundaries and eligible clipping checked. |
| [x] No double expense deduction | Direct owner payments, pending/manual application, replay and concurrent application checked. |
| [x] Accurate current payable rent | Independent server India month and authoritative calculation checked. |
| [x] Onboarding date respected | Before/on/mid/after-month and India-boundary cases checked. |
| [x] Partial payments | Persisted partial payments update totals, balance, status and immutable history. |
| [x] Payment statuses | Unpaid/Partially Paid/Paid/Overpaid calculations and confirmation checked. |
| [x] Monthly Rents history | Saved rate/terms, detail response, paging and ownership boundary checked. |
| [x] Full maintenance history | Details, saved allocation, documents and audit checked. |
| [x] Full payment history | Original settlement, recorded-by information, corrections and receipts checked. |
| [x] Full expense history | Original owner/vehicle, allocations, actual payer, pending/applied audit and receipts checked. |
| [x] Historical rates preserved | Saved historical rates/day snapshots retained after source changes and reconciliation. |
| [x] PDF/CSV exports | All four projections, exact filtered totals, escaping, actual PDF generation and authorized complete export reads checked. |
| [x] Summary cards synchronize | Real API interceptor/query invalidation tests check active owner views and authoritative totals. |
| [x] Existing UI/UX preserved | Existing page layout retained; responsive dialogs checked in both themes. |
| [x] Existing financial behavior compatible | Legacy calculations, vehicle revenue, employee expenses and explicit manual policy retained. |
| [x] No duplicate records/deductions | Transactions, request-key uniqueness, optimistic versions, payment append guards and unique month records checked. |
| [x] No production mock data/placeholder APIs | Production components call the authenticated existing router/services; fixtures remain confined to tests. |

Phase 17 owner acceptance suites passed **154 backend checks** and **144 frontend
checks**, with no failures or skipped checks. Backend HTTP/write tests use the
existing temporary MongoDB replica-set harness, including real model persistence,
transactions, rollback, concurrent retries, commit-recovery and receipt handling.
The frontend run includes owner/onboarding UI, Fleet Manager compatibility,
PDF/CSV generation and real cache/API invalidation checks with local transports.
Application financial writes were not used as live-data smoke tests.

The production webpack build from the unchanged Phase 16 application sources
passed TypeScript and generated all 40 static pages. The browser regression uses
the production route's exact CSS order/font classes, six viewport sizes and both
themes. Its final run passed all layout and interaction checks. The harness now
waits for queued resize/scroll frames before opening a menu, preserving the
application's intentional dismissal on table movement and viewport changes.

The additional legacy compatibility run passed **83 checks**, covering employee
expense workflows/tracking/financial cases, vehicle editing and status changes,
return settlement and graceful server shutdown. In total the final acceptance
pass completed **237 backend checks**, **144 frontend checks** and the complete
browser matrix, with no failures or skipped checks in the final runs. Syntax
checks passed for all 29 changed/added backend implementation files; whitespace
checks passed in both repositories. The report inventory was checked against
the actual filesystem: 31 frontend implementation files plus six owner test
files, and 29 backend implementation files plus 14 owner test files.

The configured database's final read-only verification returned transaction
support, owner indexes ready, no owner-period duplicate conflict, expense
idempotency ready and both owner-expense read indexes covered. The only live
database writes in this acceptance pass were the three named additive index
builds; application records were untouched. Verification artifacts are saved
locally under the workspace `.tmp` directory:

- `phase17-backend-acceptance.log`
- `phase17-frontend-acceptance.log`
- `phase17-compatibility.log`
- `phase17-browser-acceptance-final.log`
- `phase17-database-readiness-final.json`
- `phase17-expense-read-indexes.json`
- `phase17-expense-idempotency-index.json`

Reproduce the owner and compatibility suites from the backend:

```powershell
$ownerAcceptanceTests = @(rg --files tests -g 'vehicle-owner-*.test.mjs')
node --test --test-concurrency=1 $ownerAcceptanceTests
node --test --test-concurrency=1 tests/expense-employee.test.mjs tests/expense-tracking.test.mjs tests/expense-financial-cases.test.mjs tests/vehicle-edit-deactivate.test.mjs tests/vehicle-return-settlement.test.mjs tests/server-lifecycle.test.mjs
```

From the frontend:

```powershell
node --test --test-concurrency=2 tests/vehicle-owners-ui.test.mjs tests/vehicle-owner-information-ui.test.mjs tests/vehicle-owner-history-export.test.mjs tests/vehicle-owner-sync.test.mjs tests/fleet-manager-ui.test.mjs tests/api-cache-invalidation.test.mjs tests/cache-policy.test.mjs tests/tanstack-shared-cache.test.mjs
npm run build -- --webpack
node --test tests/vehicle-owner-dialogs.browser.mjs
```

### 9. Remaining blockers and operating limits

There are no remaining implementation blockers or unresolved financial policy
decisions. The manual adjustment and
owner-rent proration rules follow the user's explicit decisions. The configured
database readiness gaps found in this acceptance pass have been resolved with
the three targeted, verified additive index builds above.

Known operating limits are explicit: records without historical rate/day data
remain identified as legacy; finalized historical values are preserved; exports
are capped at 5,000 matching records per report; new payments/expense applications
use an open current-month settlement; automatic monthly generation needs its
enabled schedule and a running backend service. A release/restart of a deployed
server is outside this workspace implementation and was not performed.
