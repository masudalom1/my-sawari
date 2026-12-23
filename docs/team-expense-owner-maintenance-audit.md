# Team Expense maintenance and vehicle owner integration: architecture audit

Date: 22 December 2026. Phase 1 source audit.

Subsequent update: the user supplied the allocation rules and explicitly authorized recovery after confirmed company payment. The implementation and final verification are described in [the integration report](team-expense-owner-maintenance-integration.md). The findings below record the initial audit and the clarification it required.

## Scope and status

Inspected the existing repositories under `D:\Mysawari_Works\Mysawari`: `dashboard-my-sawari` and `my-sawari`. The older project paths in the request are not the workspace paths.

This audit used local source files. No existing database was accessed, changed, cleaned or migrated. Database contents, deployed indexes and deployed transaction capability have not been verified. Existing uncommitted changes from earlier work were preserved.

The integration is not implemented in this phase. One financial definition is required before implementing allocation: the relationship between **Expense Amount**, **Service Amount**, **Approve Amount**, and the owner/company shares under **Mix**. The approval flow currently has only one approved total. Adding or interpreting another charge without this definition could change the owner's liability or the employee payment total.

The previous explicit settlement policy remains applicable: calculate obligations automatically, retain **Pending Adjustment**, and require the existing authorized manual application before changing owner rent. The new request says to calculate an adjustment automatically; it does not explicitly replace that policy with automatic application.

## Architecture inventory

Frontend paths below are relative to `dashboard-my-sawari`; backend paths are relative to `my-sawari`.

| Requested audit item | Existing implementation and reusable boundary |
| --- | --- |
| 1. Team Expense list | `/team-expense`, `app/team-expense/page.jsx`, `_TeamExpenseClient.jsx`, `_RequestGroups.jsx`, `_TeamFilters.jsx`. Uses the existing protected finance page, request grouping, filters and pagination. |
| 2. Expense Details | `/team-expense/[id]`, `app/team-expense/[id]/page.jsx`, `_TeamDetailsClient.jsx`. Wraps the shared `app/track-expenses/_ExpenseDetailsClient.jsx`; there is no need for another details route. |
| 3. Approval modal | `app/team-expense/_TeamActions.jsx`: `ExpenseDecisionDialog`; `_ApprovalReview.jsx`: `ApprovalReview`, `ExpenseInformation`, `ReceiptReview`, `Recipient`. Uses `app/vehicles/_DialogShell.jsx`, existing review panels, disabled/loading states, validation and uncertain-result reconciliation. |
| 4. Approval API | `PATCH /api/v1/expenses/:id/approve`, `src/routes/expense.routes.js`, `src/controllers/expenseController.js::approveExpense`. Uses a MongoDB transaction, conditional `requested` status update, authoritative server amount validation and prepaid refund handling. |
| 5. Expense storage | `src/models/Expense.js`, existing `expenses` collection. Requested amount, approved amount and transferred amount are distinct. Owner expense metadata already exists as the embedded `ownerExpense` schema, not another collection. |
| 6. Main/subcategories | Built-in `MAIN_CATEGORIES`, `CATEGORY_LIST`, `CATEGORY_TO_MAIN`, `mainOf` in `Expense.js`; custom main and subcategories in `src/models/ExpenseCategory.js`. `expenseController.js::categories` merges the catalogue. The built-in Maintenance main key is `maintenance`; do not match a subcategory label or arbitrary client text. |
| 7. Vehicle reference | `Expense.vehicle = { id, number, name }`. `expenseController.js::findVehicle` validates a real, non-deleted vehicle during creation. Maintenance requests require a vehicle; the existing request does not contain an owner allocation or maintenance downtime interval. |
| 8. Bill/receipt | Existing `Expense.receipt` and `expenseUpload` in `src/middlewares/upload.middleware.js`; authenticated Cloudinary image storage, JPG/JPEG/PNG/WebP, maximum 10 MB. `src/services/expenseAttachments.js` protects delivery through authenticated endpoints. Frontend `app/track-expenses/_ExpenseAttachment.jsx` supports preview/zoom. The current approve route is JSON-only and has no upload middleware. |
| 9. Approval lifecycle | Requested payment: `requested -> approved` or `requested -> rejected`; prepaid wallet/cash approval: `requested -> transferred`. A second decision receives a conflict rather than repeating the write. Reduction requires a note and cannot exceed the requested amount. |
| 10. Payment/disbursement lifecycle | `expenseController.js::transferExpense` records an already-made transfer against an approved request, with method/reference/explicit confirmation. Prepaid requests debit wallet or collected cash during existing request creation; approval returns only the rejected/reduced difference. Wallets and wallet transactions are existing models in `Expense.js`; collected cash uses existing `User.collectionStats.cash.amount`. Do not add a debit, refund or transfer for owner synchronization. |
| 11. Vehicles | `src/models/vehicle.model.js`, `vehicles` collection. Contains existing operational status/maintenance fields and private `ownerRentSchedule` cursor/source reference. Customer `pricePerDay` remains unrelated to owner contractual rent. |
| 12. Vehicle owner storage | `src/models/vehicleOwner.model.js`, explicitly `vehicleowners`. Holds PROFILE agreements and SETTLEMENT records, owner identity, financial snapshots, embedded payment history, optimistic concurrency and finalized-record protections. No new owner model is required. |
| 13. Vehicle-owner relationship | `VehicleOwner.vehicleId`; canonical identity is `ownerProfileId || generatedFrom || _id`. Monthly rows preserve owner snapshots. `src/services/vehicleOwnerAgreement.service.js::ownerAgreementSource` resolves the agreement, including the vehicle's schedule source. A Team Expense's requester/payee is not its vehicle owner. |
| 14. Owner Add Expense | `app/administration/vehicles-owner/_AddVehicleExpenseDialog.jsx`, `utils/vehicleOwnerExpense.mjs`; `POST /vehicle-owners/:id/expenses`, `src/controllers/vehicleOwnerExpense.controller.js::createOwnerExpense`. Reuse validation, paise arithmetic, owner snapshots, protected receipts, idempotency and adjustment semantics. Do not invoke this create endpoint to copy a Team Expense. |
| 15. Maintenance services/history | Operational jobs: `src/models/maintenance.model.js`; owner expense maintenance: existing Expense metadata. `src/services/vehicleOwnerMaintenanceHistory.service.js` and `vehicleOwnerHistory.service.js::readMaintenanceHistory` combine those sources. `src/utils/vehicleOwnerMaintenance.js` centralizes interval clipping and unique-day counting. |
| 16. Owner monthly rent | `src/services/vehicleOwnerRentCalculation.service.js::calculateOwnerRentSettlement` is authoritative for owner rent. `vehicleOwnerRent.service.js` supplies India calendar periods, downtime snapshots, reconciliation and the existing scheduler. `src/server.js` starts that scheduler. No second rent calculation or new job is required. |
| 17. Owner expense history | `src/services/vehicleOwnerHistory.service.js::readVehicleOwnerHistory` and `readVehicleOwnerSettlementHistory`; frontend `_OwnerFinancialActionDialog.jsx` and related history components. Existing four-tab history, vehicle filtering, date filters, pagination and exports can be extended. Owner cost queries currently explicitly require `recordType: "vehicle_owner"`. |
| 18. Settlement/adjustments | Existing `VehicleOwner` monthly records and `Expense.ownerExpense.adjustment`. `vehicleOwnerExpense.controller.js::applyOwnerExpenseAdjustment` applies a pending deduction/reimbursement transactionally to an open current-month settlement, checks version/owner identity, prevents duplicate application and saves actor/time/before/after/settlement link. Historical/finalized settlements are not automatically rewritten. |
| 19. Query cache/synchronization | Team reads: `_useExpenseRequest.mjs`, shared requests and realtime expense topic. Owner reads: TanStack Query through `lib/queries/vehicleOwners.mjs`. `services/api.js`, `lib/cachePolicy.mjs`, `lib/queryLifecycle.mjs` already invalidate owner queries on the `expenses` topic. Backend `src/realtime/changeFeed.js` and `vehicleOwnerReadCache.js` likewise include expenses as an owner dependency. Reuse these mechanisms; no browser reload or separate cache. |
| 20. Authentication/RBAC | Existing `protect`, `requirePermission`, `requireAllPermissions`, permission resolver and shared registry. Approval requires Team Expense view + approve; transfer has its own permission; self-approval is refused except the existing explicit development/test override. Owner history requires owner view; applying adjustments requires owner view + edit. Keep existing `expenseOwnership.js` / `fleetReadScope.js` boundaries; do not introduce another company predicate. |

## Authoritative financial values

| Value | Authority | Integration implication |
| --- | --- | --- |
| Requested cost | `Expense.amount` | Preserve it, including when approval is reduced. It is not necessarily the approved cost. |
| Approved cost | `Expense.approvedAmount`, validated inside `approveExpense` | Allocate the verified approved total. Never silently add service charges to the approved/disbursed total. |
| Actual recorded company payment | Existing source and settlement lifecycle: wallet/cash prepaid approval settles the approved expense; payment requests become paid only through `transferExpense` and `transferredAmount` | Approval alone must not manufacture a company payment or a payment-backed recoverable amount for an untransferred request. Preserve the original source and its accounting records. |
| Expense responsibility | Currently captured only by owner Add Expense: `borneBy`, `companySharePaise`, `ownerSharePaise` | Needs explicit approval allocation metadata on the existing Team Expense. Mix must have a defined split. |
| Actual payer split | `companyPaidPaise`, `ownerPaidPaise`, distinct from responsibility | Existing owner Add Expense describes already-paid expenses. Team approval needs to distinguish approved/unpaid from paid; do not infer owner payment from Owner responsibility. |
| Owner recovery / reimbursement | `normalizeOwnerExpense` in `src/utils/vehicleOwnerExpense.js`: net company payment versus company responsibility, in integer paise | Reuse the same net-obligation rule once the actual payment state is established. Do not deduct an owner-paid share again. An unpaid request cannot be passed through the current already-paid validator unchanged. |
| Owner identity | Saved VehicleOwner relationship and canonical identity, resolved server-side | Preserve the relevant owner snapshot with the expense; never use the approver, requester or current owner name as a historical identity substitute. If ownership cannot be established unambiguously, return a reviewable error. |
| Contractual rent | Saved monthly `VehicleOwner.rate` and `ownerRentTerms`; agreement source for current/future terms | Preserve historical rates. Do not substitute the current vehicle price or current agreement into old settlements. |
| Payable rent | `calculateOwnerRentSettlement` and saved settlement fields | Inclusive onboarding; actual calendar days; round final paise amounts; apply only saved approved adjustments and explicitly deductible unique downtime dates. |
| Owner rent paid | `VehicleOwner.actualAmountPaid` and `ownerPaymentHistory` | Team Expense vendor/staff disbursement is not an owner rent payment. Do not add it to owner rent paid. |
| Applied expense deduction | `newExpenseMade` plus `appliedExpenseDeductions`, linked to the originating expense adjustment | Keep pending obligations distinct from deductions already included in net rent. Existing apply action is the transaction and audit boundary. |

## Integration gaps and implementation boundaries

1. **Keep one expense identity.** Calling `createOwnerExpense` after approval would create a second financial record. Converting the Team Expense to `recordType: "vehicle_owner"` would hide it from team reads and break its payment lifecycle. Extend the existing expense document with validated allocation metadata while preserving its original type, amount, status, source and payment fields.
2. **Extend schema guards deliberately.** `Expense.js` currently rejects `ownerExpense` on ordinary requests and excludes dedicated owner records from ordinary queries/aggregations. Merely adding metadata or broadening every query is unsafe. Only explicitly linked, validated maintenance allocations should become visible to owner reads; unlinked team requests and Company approvals must keep existing behavior.
3. **Separate approved and paid states.** Approval and the later transfer must persist owner integration atomically with their existing transaction. A deferred transfer must refresh the linked obligation once, without a second expense or a separate money movement. Retry/concurrency behavior must retain the existing conditional status check.
4. **Use the correct amount throughout history.** The existing owner DTO and aggregate totals use `Expense.amount`. Linked team allocations need a shared authoritative approved allocation amount in DTOs, summaries, exports and maintenance details; otherwise partial approval overstates the owner cost.
5. **Keep Company as the existing path.** A Company selection must leave owner allocation metadata absent and produce no owner history entry or adjustment. Non-maintenance approval payloads must not acquire allocation behavior.
6. **Preserve owner snapshots and access.** Resolve the vehicle from the expense's stored reference, then resolve an authorized ownership relationship from existing records. Do not trust arbitrary client owner IDs, names, shares, company IDs or payment assertions. Continue to enforce existing permissions for manual application and rent-deductible downtime.
7. **Do not manufacture downtime.** Team Expense has an expense timestamp but no maintenance interval or deductibility flag. Maintenance categorization alone is not evidence that a vehicle was unavailable. A synchronized maintenance cost can appear with zero downtime; any rent-day deduction needs the existing explicit authorized downtime data and clipping/deduplication policy.
8. **Reuse existing history composition.** Include the linked expense once in expense totals and as the same source record in Maintenance history. Do not create an operational Maintenance job merely to make the cost visible: that job has availability/status effects and mandatory start/end dates.
9. **Reuse protected attachments.** Approval currently has no file parser. Any added receipt upload must run after authorization, use the existing authenticated storage and failed-upload cleanup, preserve the original evidence, and be accessible through owner-authorized delivery as well as existing team access. Do not expose vendor payout QR or bank details to owner-history-only viewers.
10. **Retain manual settlement policy.** Automatically calculate and display the obligation. Pending Adjustment becomes APPLIED only through the existing authorized action. Preserve that action's idempotency, ownership/version checks, finalized/history protections and audit fields.
11. **Reuse invalidation.** An `expenses` mutation already retires owner reads. After a committed linked write, use existing change notifications and response handling; add no parallel cache or polling job. If a settlement is explicitly changed, emit its existing owner topic as well.
12. **No database migration is authorized.** Future code should remain backward compatible with absent allocation metadata. Declared indexes are source evidence only; this audit did not inspect, create or alter any deployed index.

## Required financial clarification

For an approved INR 10,000 maintenance request with INR 8,000 expense/parts and INR 2,000 service:

- Does **Expense Amount + Service Amount** have to equal **Approve Amount**?
- Under **Owner**, does the owner bear the full INR 10,000, or only one component?
- Under **Mix**, are the components assigned to different parties, or are company/owner share amounts entered separately?

These are one allocation-definition question. No existing code or model defines these new components. The approval/payment/wallet total will continue to be the approved amount; choosing how to allocate it is the outstanding policy decision.

## Verification for this phase

Source tracing covered the twenty requested architecture areas, model guards, actual payment paths, adjustment application, attachment authorization and cache dependencies. No application behavior, API, schema or financial record was changed for this audit.

Baseline verification passed: **64/64 tests**, using `node --test tests/team-expense-ui.test.mjs tests/expense-api-contract.test.mjs tests/vehicle-owner-sync.test.mjs` in the frontend repository. These use local test fixtures and do not access a database. Backend `git diff --check` also passed (existing line-ending normalization warnings only).

Backend tests that start a server or database were not run for this source-only audit. Runtime integration and allocation tests must be added when the clarified implementation is made; this document does not claim that the feature is working yet.
