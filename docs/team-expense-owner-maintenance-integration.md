# Team Expense maintenance approval and owner integration

Implemented in the existing frontend and backend repositories under `D:\Mysawari_Works\Mysawari`.

Current policy, 23 December 2026: Team approval/payment excludes owner-only labour and the additional owner bill. This supersedes the combined-approval rules recorded in the older Phase 3–5 notes below. See [the separation audit and implementation](team-owner-expense-separation-audit.md) for the current financial boundaries, paid-only recovery and legacy-record handling.

## Result

Maintenance approval offers Owner, Company and Mix in the existing approval modal, with no option selected initially. A selection is required. Company submits an explicit `{ "borneBy": "company" }` allocation and retains the original financial workflow. Owner and Mix show the original requested amount in read-only Expense Amount and Team Approve Amount fields. Service increases only the owner maintenance total. Mix retains its configurable owner share against that owner total. A valid existing receipt is reused or a new owner bill is required when absent. The original requested amount is never replaced by the combined owner total. Only confirmed company-paid obligations can reduce owner rent; unpaid labour remains pending.

An Owner/Mix allocation is embedded on the **original Expense document**, retaining its original ID, requested amount, requester, source, category, approval and transfer lifecycle. It appears in the selected vehicle's expense and maintenance histories. It does not create a second Expense, an operational maintenance job, a collection or a payment.

The clarified instruction to recover the owner share after confirmed company payment supersedes the earlier manual-only policy **for these Team Expense allocations**. Owner Add Expense continues its existing manual adjustment policy.

## Financial and settlement behavior

- All allocation arithmetic uses integer paise. Requested amount, approved amount and actual transferred amount remain distinct.
- Owner bears the entire approved cost. Mix accepts any owner share from zero through the approved total; the company bears the remainder. Company approvals create no owner allocation or adjustment.
- An approved payment request appears in owner histories immediately with **Awaiting Company Payment**, actual paid amounts zero, and no recoverable amount or deduction. The existing Record Transfer action confirms actual company payment.
- Wallet and collected-cash sources retain their original company funding. Owner/Mix with an additional service charge stays approved with that extra charge pending; Record Transfer confirms only the extra charge, without changing wallet/cash balances. Zero-service Owner/Mix retains original-funded settlement, and Company retains its existing approval/partial-refund workflow.
- Once payment is confirmed, the recoverable amount is exactly the owner share. The existing settlement expense fields and authoritative owner-rent calculator apply it once to an open, unpaid current-month settlement for the same vehicle and canonical owner.
- Paid, finalized and historical settlements are not changed automatically. If no eligible current settlement exists, the confirmed obligation remains **Pending Adjustment**. Existing monthly generation/reconciliation can apply it to an eligible subsequent settlement for that same ownership. Authorized manual review remains available through the existing Apply Deduction action.
- The apply operation is shared with the existing manual settlement action. Transactions, conditional approval/transfer status updates, settlement optimistic concurrency and the originating expense adjustment status prevent duplicate financial writes. The expense stores the applied settlement, actor, date and before/after amounts.
- Ownership is resolved from the expense period's saved owner row, or an applicable existing PROFILE agreement. The selected vehicle and owner use existing authorization scopes. Missing or ambiguous ownership produces a reviewable error. A later owner is not charged for the previous owner's allocation.
- A cost category does not establish vehicle downtime. These synchronized costs have zero downtime and no rent-day deduction. Existing explicit maintenance intervals, overlap deduplication, onboarding and historical rate policies remain unchanged.

## APIs and authorization

Extended existing operations:

| Operation | Change |
| --- | --- |
| `PATCH /expenses/:id/approve` | Accepts optional `maintenanceAllocation` with `borneBy`, `expenseAmount`, `serviceAmount`, and Mix `ownerShare`. Supports the existing authenticated receipt uploader for Owner/Mix. Existing JSON clients without allocation retain Company behavior. |
| `PATCH /expenses/:id/transfer` | Confirms linked company payment and applies or defers the owner recovery inside the same existing transaction. |
| Existing expense details | Returns a public maintenance allocation breakdown without storage identifiers or bank information. |
| `GET /expenses/:id/attachments/:kind` | Supports `owner-receipt` for the approval bill through existing expense read authorization. The original receipt remains intact. |
| Existing owner expense/history/receipt/adjustment endpoints | Include linked Team Expense allocations and their authorized receipts. An unconfirmed company payment cannot be manually deducted. |

No new route, permission, company restriction or unauthenticated endpoint was introduced. Existing Team Expense approve/transfer permissions, self-approval prevention and owner history/edit permissions remain in force. Multipart authorization checks the existing request before uploading files. Failed validation removes newly uploaded files; an unknown transaction commit outcome retains the receipt for reconciliation.

## Existing storage reused

- `Expense` / `expenses`: one original expense with embedded `ownerExpense` metadata.
- `VehicleOwner` / `vehicleowners`: existing agreements, monthly settlements, payment history and adjustment totals.
- `Vehicle` / `vehicles`: existing vehicle identity and owner rent schedule.
- `Maintenance` / `maintenances`: existing operational history, read without creating a duplicate job.
- Existing Wallet, WalletTransaction, User, ExpenseCategory and authentication/audit models.

Backward-compatible embedded schema additions include origin, approved total/parts/service paise, payment state, allocation and payment-confirmation audit fields, an optional additional approval receipt, an immutable request-receipt reference and a pending reason. Receipts can retain optional filename, MIME type and size metadata. The payer enum supports an unpaid state for linked Team Expense allocations. Existing manual owner validation continues to require an actual payer.

No configured database was accessed or changed. No existing record, collection, index or migration was modified or executed. Tests use newly created disposable databases and local fixtures.

## Histories, exports and synchronization

### Phase 5 receipt integration

- Owner/Mix approval requires a valid existing receipt reference or a new upload. Company and other expense categories keep their original receipt policy.
- Reuse copies the original storage reference into `ownerExpense.requestReceipt`; it does not upload or copy the file. New additional bills use `ownerExpense.receipt` and preserve the original request attachment. Removing a pending selection only clears local form state.
- The existing authenticated expense uploader accepts JPG/JPEG, PNG and WEBP up to 10 MB. Its image-only storage and reader do not support PDF, so this flow does not advertise or accept PDF.
- Team Expense Details uses the existing `receipt` and `owner-receipt` attachment kinds. Owner history uses the existing expense receipt endpoint, with `?source=request` to view the original when an additional receipt exists. Each read retains its existing authentication, permissions and relationship checks; responses contain protected paths and filenames, never provider URLs or public IDs.
- New uploads retain the supplied filename. Older files without filename metadata display the stored filename derived from their existing reference. No historical records are backfilled.

Phase 5 verification: 270 frontend tests passed across approval, personal expenses, owner history and exports; 74 backend tests passed across team approval, receipt authorization, personal expenses and owner expenses. The production build passed. Browser checks passed in both themes across desktop/tablet/mobile sizes, including actual file selection/removal, protected previews and existing modal/table behavior. Tests used only disposable databases, mocked storage and local fixtures.

### Phase 6 vehicle and owner relationship validation

The existing Team Expense details endpoint includes a `maintenanceOwner` preview for authorized Maintenance approvers while the request is pending. The same resolver runs again inside approval's transaction. It resolves `Expense.vehicle.id` to the actual vehicle; vehicle names and registration labels are never used as lookup keys. The preview includes the saved vehicle name/registration, applicable owner's name/contact and positive contractual monthly rate when configured. It exposes no bank or document data and creates no owner or rent records.

An exact expense-month settlement is the preferred ownership and rent snapshot. A conflicting owner profile, an ownership start after the expense date, a missing vehicle/owner, or an ambiguous relationship blocks Owner/Mix. Existing profiles or rent sources can provide a fallback only with supporting ownership dates; a newer mutable profile or future-period rent source cannot establish historical ownership. The UI shows the reason and keeps Company approval available. No vehicle picker or extra owner-view permission is introduced.

Owner/Mix submissions from the dashboard confirm the preview's record ID, ownership identity, version and expense date. The server revalidates this confirmation and uses the existing vehicle assignment revision to serialize approval against assignment writes. Older clients without the optional confirmation still undergo authoritative relationship validation. New cost snapshots retain the actual registration number as an optional backward-compatible field. Confirmed expense deductions continue to require the original ownership identity, so a different owner's current settlement is never charged.

Phase 6 verification: 76 frontend tests and 45 backend tests passed, including duplicate vehicle names, missing/deleted vehicles, unconfigured rent, stale/forged confirmations, supported rent-source dates and preservation of a new owner's settlement. The production build and responsive browser checks passed in both themes. No configured database was accessed or modified.

### Phase 7 schema and source integration

The Team Expense and owner expense remain **one document in `expenses`**. The existing embedded `ownerExpense` schema is extended, rather than creating a linked duplicate expense or a new collection. New Team approvals store `ownerExpense.sourceExpenseId = Expense._id`. Document validation and the approval query reject a different source ID; saved source references cannot be removed through document saves or individual source-field updates.

The logical fields map to the existing storage as follows:

| Requested information | Authoritative existing storage |
| --- | --- |
| Source type / source expense / source reference | `ownerExpense.origin = TEAM_APPROVAL`, `ownerExpense.sourceExpenseId`, outer `_id` and `refNo` |
| Linked owner expense ID | The same outer `_id`; no second expense is inserted |
| Vehicle / owner / ownership | `vehicle.id`, `ownerExpense.ownerRecordId`, `ownerExpense.ownerProfileId`; the owner record and its period/version are snapshotted |
| Expense category / subcategory / date / remarks | Outer `mainCategory`, `category`, `expenseAt`, `note`; `ownerExpense.expenseType` and India business-date `expenseDate` |
| Parts / service / approved total | `ownerExpense.partsPaise`, `servicePaise`, `totalPaise`; the outer requested `amount` and `approvedAmount` retain their original meanings |
| Responsibility / shares | `ownerExpense.borneBy`, `companySharePaise`, `ownerSharePaise` |
| Actual payments / owner obligations | `paidBy`, `paymentState`, `companyPaidPaise`, `ownerPaidPaise`, `recoverableFromOwnerPaise`, `reimbursableToOwnerPaise` |
| Receipt references | Existing outer `receipt`, immutable `ownerExpense.requestReceipt` reference and optional additional `ownerExpense.receipt` |
| Approval / payment status | Existing outer `status`, approval and transfer fields; owner allocation `paymentState` |
| Allocation / approval / payment audit | Embedded `allocatedBy/At`, `paymentConfirmedBy/At`; outer `approvedBy/At`, `transferredBy/At`, `requestedBy`, `updatedBy`, timestamps |
| Applied rent adjustment | Existing `ownerExpense.adjustment`, with settlement, amount, actor/time and before/after values |

All allocation money is bounded, nonnegative integer paise. New source-linked snapshots require the ownership identity, parts/service/total, payment state and allocation audit; confirmed snapshots also require the payment-confirmation actor and time. Existing allocations without the optional source field and manual owner expenses retain their previous validation and are not backfilled.

Existing protected Team and owner-history DTOs expose `sourceType: team_expense`, `sourceExpenseId`, `sourceExpenseReference`, `ownerExpenseId` and `syncStatus: synced`. Owner history also retains the original approval audit and category keys. Synchronization is atomic with approval, so an approved embedded allocation is already synchronized even when company payment or its settlement adjustment is pending. Failed approval rolls back the allocation with the approval; there is no separate synchronization queue or competing status to maintain.

The schema declares `owner_expense_team_source_unique`, a partial unique index on `ownerExpense.sourceExpenseId` for ObjectId values. This prevents another document from reusing a source link while allowing existing records with no such field. The original unique `_id`, conditional requested-status approval write and transaction remain the primary protection for the one-document architecture. `autoCreate` and `autoIndex` remain disabled. **The additional index is declared and tested only in a newly created disposable database; it has not been built or inspected in any configured database.** No migration, cleanup or historical-record rewrite was run.

Phase 7 verification: 88 backend tests passed (33 maintenance integration tests plus 55 existing Team, employee and manual owner expense regressions). They cover the installed partial unique constraint in a disposable database, copied source rejection, concurrent Owner/Mix approval, exact paise and audit snapshots, protected DTOs, and reading/paying legacy allocations without backfill. All 76 existing frontend approval/allocation tests passed against fixtures. Source whitespace checks passed; no frontend changes were needed for this phase.

### Phase 8 approval API integration

The existing authenticated `PATCH /expenses/:id/approve` remains the only approval operation. Existing Team Expense view/approve permissions, source-expense read scope, self-approval protection and transaction capability checks run as before. A missing expense returns 404, invalid input returns 400, permission denial returns 401/403, and an ineligible or already synchronized expense returns 409.

For Owner/Mix maintenance, the optional `maintenanceAllocation` object accepts only `borneBy`, `expenseAmount`, `serviceAmount`, Mix `ownerShare`, and the existing optional `ownerRelationship` confirmation. The server validates the canonical Maintenance category, resolves the actual vehicle ID and applicable ownership again in the transaction, and requires a reusable original receipt or a validated new upload. Malformed allocation objects are rejected instead of being treated as an implicit Company selection. JSON and multipart clients share the same validation.

The backend parses the **original unrounded approved input** into integer paise for Owner/Mix. This prevents the legacy approval converter's floating tolerance from silently accepting extra decimal places. Parts plus service must equal the approved total. Owner receives the entire responsibility; Mix must supply a nonnegative owner share within the total, and the backend calculates the company share as the exact remaining paise. Client-supplied company totals, payment amounts, owner/vehicle/source IDs and synchronization flags inside the allocation are rejected. Outer audit, source, payer and ownership fields are never copied from the request body.

For example, an approved INR 350 allocation can send `{ "borneBy": "mix", "expenseAmount": "300.01", "serviceAmount": "49.99", "ownerShare": "123.45" }`. The server stores owner responsibility 12,345 paise and company responsibility 22,655 paise. It does not accept a computed `companyShare` field. Confirmed payments and recoverable obligations continue to follow the existing payment lifecycle.

The pending-approval check now also rejects an existing embedded owner allocation, including an inconsistent legacy expense whose status was reset to `requested`. Multipart requests perform that check before upload. The conditional approval write requires both pending status and no owner metadata, so a concurrent approval cannot replace the allocation. An installed source-index conflict returns a meaningful 409 and preserves both expense records. Approval, the embedded allocation, any existing prepaid refund and the existing ledger adjustment commit or roll back together. On a known failure, only a newly uploaded receipt is cleaned up; original attachments remain intact.

Maintenance requires an explicit allocation. Passing `{ "borneBy": "company" }` keeps the original Company approval amounts and workflow; omitting allocation returns 400. No owner/vehicle lookup or owner-history entry is required or created for Company. Other categories continue to approve through their original path without allocation; supplying maintenance allocation to them returns 400. No approval route, permission, company restriction, collection or external payment workflow was added.

Phase 8 verification: 97 backend tests passed (42 maintenance/approval integration tests and 55 Team, employee and manual owner expense regressions). The new cases exercise malformed JSON/multipart allocation, original-amount precision, forged derived fields, prior synchronization, actual source-index collision, permission/status errors, non-Maintenance compatibility and an injected ledger failure with complete rollback and safe retry. All 76 fixture-based frontend approval/allocation tests passed. Syntax and whitespace checks passed. Verification used newly created disposable databases and mocked storage only; no configured database, record or index was inspected or modified.

### Phase 9 automatic owner expense synchronization

Successful Owner/Mix approval synchronizes the original Team Expense directly into the existing owner expense list, expense history, maintenance history and monthly payable detail. No manual re-entry, second Expense document, synchronization API or additional collection is involved. Both history tabs retain the same source expense ID and approved cost; their financial totals count that cost once.

The Add Expense controller's existing recording code has been extracted into `src/services/vehicleOwnerExpense.service.js`. Manual entry and Team approval now share that service, the ownership/vehicle snapshot, the existing Expense model, receipt metadata helper and settlement adjustment service. Authorization, input validation, transaction ownership and the different manual versus confirmed-payment adjustment policies remain in their existing callers. Company approval still executes its original conditional approval with no owner metadata.

New Team allocations save optional source-reference and category-label snapshots alongside the existing source ID. Owner DTOs retain the original source reference, vehicle/ownership IDs, expense date, main/subcategory keys and labels, parts/service/approved totals, responsibility and shares, original request note, separate approval note, requester, approver/date, protected receipt references and authoritative payment state. The original note stays in `Expense.note`; approval remarks stay in `Expense.approveNote`. Approval and requester audit fields are read from that same source record.

The UI displays **Source: Team Expense**, the original reference linked to the existing `/team-expense/:id` route, category/subcategory, both notes, requester/approver and approved date, payment state, and Expense Amount / Service Amount / Total Amount. It uses the shared expense-detail component in history, maintenance details, current payable rent and settlement details. Existing table columns and all settlement calculations remain unchanged. PDF/CSV public projections also include the source, reference, category labels, approval note and actors; storage URLs and bank details remain excluded. The shared detail adapter preserves receipt filenames and the verified reuse flag, and accepts the protected `?source=request` selector, so an existing bill remains reusable and both original/additional references remain viewable.

The source expense ID remains the original MongoDB primary key. Model guards preserve the linked source reference through document and query updates and prevent deletion/replacement of the linked Team record. The existing partial source-index declaration and transaction/status guards continue to prevent duplicate linkage. Older allocations without the new optional reference/labels derive their reference from the source record and remain readable/payable without backfill. No configured database or index has been inspected or modified.

Phase 9 automated verification: 101 backend tests passed across maintenance integration, existing Team/employee expenses and manual owner expenses. Across owner history, exports, approval UI and allocation contracts, all 164 frontend cases passed; the final affected owner-history/receipt-adapter run passed 92 tests after restoring receipt metadata and the protected original-receipt selector. The final production build passed for all 40 static pages and includes the selector. Verification used disposable databases, mocked uploads and fixture APIs only.

Final browser verification passed: source details and links wrap correctly at six owner-dialog sizes in both themes, with the existing sticky columns, pagination, loading/errors, focus and close behavior preserved. Team approval passed receipt reuse, real additional-file selection/removal and Owner/Mix controls at five sizes in both themes. No external requests or financial writes occurred during browser review.

Owner expense reads opt into linked Team Expense allocations while ordinary employee expense reads retain their original population. Owner DTOs and aggregate totals use the **approved allocation amount**, including partial approvals; they do not incorrectly reuse the original requested cost.

Expense and Maintenance tabs show the same expense ID and complete responsibility/payment breakdown. Details include parts, service, original requested amount, approved amount, allocation actor/time, payment confirmation and the linked adjustment audit. PDF and CSV use the existing public projections and include the new breakdown. No bank details or Cloudinary storage URLs are exported.

The existing API interceptor, protected query cache and `expenses` dependency already refresh owner rows, summaries, current payable rent and histories. Owner/expense change notifications are emitted after committed settlement writes. No browser reload, new cache, browser-dependent job or second scheduler was added. Existing rent generation scheduling and financial calculation policies remain in place.

## Modified frontend files for this integration

- `app/team-expense/_TeamActions.jsx`
- `app/team-expense/_TeamDetailsClient.jsx`
- `app/team-expense/_MaintenanceAllocation.jsx` (new)
- `app/team-expense/_ApprovalReview.jsx`
- `app/team-expense/team-expense.css`
- `app/track-expenses/_ExpenseAttachment.jsx`
- `app/track-expenses/_ExpenseDetailsClient.jsx`
- `app/track-expenses/expenses.css`
- `app/administration/vehicles-owner/_OwnerExpenseTable.jsx`
- `app/administration/vehicles-owner/_OwnerHistoryRecords.jsx`
- `app/administration/vehicles-owner/_OwnerMaintenanceHistory.jsx`
- `utils/teamMaintenanceAllocation.mjs` (new)
- `utils/teamExpense.mjs`
- `utils/expenseAdmin.mjs`
- `utils/vehicleOwnerHistoryExport.mjs`
- `tests/team-maintenance-allocation.test.mjs` (new)
- `tests/team-expense-ui.test.mjs`
- `tests/vehicle-owners-ui.test.mjs`
- `tests/vehicle-owner-history-export.test.mjs`
- `tests/helpers/vehicle-owner-browser.jsx`
- `tests/vehicle-owner-dialogs.browser.mjs`

Previously edited Add Owner, owner table and revenue-field-removal files were preserved; they are not part of this integration's feature changes.

## Modified backend files for this integration

- `src/controllers/expenseController.js`
- `src/controllers/vehicleOwnerExpense.controller.js`
- `src/services/expenseAttachments.js`
- `src/utils/expenseAttachments.js` (new metadata helpers)
- `src/models/Expense.js`
- `src/models/vehicleOwnerExpense.schema.js`
- `src/routes/expense.routes.js`
- `src/services/teamMaintenanceOwner.service.js` (new)
- `src/services/vehicleOwnerExpense.service.js` (shared recording and approval persistence)
- `src/services/vehicleOwnerExpenseAdjustment.service.js` (new shared application service)
- `src/services/vehicleOwnerHistory.service.js`
- `src/services/vehicleOwnerMaintenanceHistory.service.js`
- `src/services/vehicleOwnerRent.service.js`
- `src/utils/teamMaintenanceAllocation.js` (new)
- `src/utils/vehicleOwnerExpense.js`
- `tests/team-maintenance-owner.test.mjs` (new)

## Verification

The new integration suite covers exact allocation arithmetic, Company compatibility, partial approval, unpaid versus confirmed obligations, both history tabs, approved-versus-requested totals, bill authorization, wallet/cash refunds, concurrent transfer attempts, duplicate adjustment application, preservation of paid/finalized settlements, deferred reconciliation and authorization before upload.

Frontend regression checks cover the approval UI, complete owner histories, PDF/CSV projections, existing dialogs and cache invalidation.

Final results:

| Check | Result |
| --- | --- |
| Existing backend expense, employee wallet, approval and complete vehicle-owner suites | 248 passed, zero failed |
| `tests/team-maintenance-owner.test.mjs` | 12 passed, zero failed, using a newly created disposable replica set |
| Frontend allocation, team approval, expense contract, owner UI, export and synchronization suites | 155 passed in the full run; the final approval/transfer acknowledgement run passed 49 tests, including one additional case (156 distinct frontend cases overall) |
| `npm run build -- --webpack` | Passed against the final frontend source |
| `node --test tests/vehicle-owner-dialogs.browser.mjs` | Passed: existing owner table/dialogs at 1440x900, 768x1024, 600x850, 390x844, 320x568 and 844x390; maintenance approval at all of those except 600x850; both themes |
| Browser interaction checks | Sticky Vehicle/Actions columns, existing dialogs/history pagination, new Mix controls, mobile single-column layout, fixed approval header/footer, scrolling, Escape, focus handling, no external requests or financial writes |
| `git diff --check` in both repositories | Passed; existing line-ending normalization warnings only |

Backend regression command: `node --test --test-concurrency=1 tests/team-expense.test.mjs tests/expense-financial-cases.test.mjs tests/expense-employee.test.mjs tests/expense-tracking.test.mjs <all tests/vehicle-owner-*.test.mjs files>`.

Frontend full command: `node --test tests/team-maintenance-allocation.test.mjs tests/team-expense-ui.test.mjs tests/expense-api-contract.test.mjs tests/vehicle-owner-sync.test.mjs tests/vehicle-owner-history-export.test.mjs tests/vehicle-owners-ui.test.mjs`. The final acknowledgement checks reran the first two suites.

## Remaining operational limits

There is no unresolved allocation policy. An expense without a verifiable owner for its period requires ownership review. A confirmed owner cost without an eligible current settlement remains pending; paid or finalized history is never reopened automatically. Deployment and live database/index verification have not been performed, in accordance with the database restriction.

## Phase 10: confirmed payments and owner rent adjustments

`calculateOwnerExpenseObligations` is the shared integer-paise calculation for both the existing manual owner expense form and Team maintenance allocation. Responsibility is never inferred from the payer, and approval is never payment evidence:

```
recoverableFromOwner = max(0, companyPaid - companyShare)
reimbursableToOwner = max(0, ownerPaid - ownerShare)
```

The calculation validates nonnegative bounded integer paise, shares equal to the expense total, and confirmed payments not exceeding that total. Unpaid allocations produce zero obligations. For incomplete actual payments, only a payer's confirmed spending beyond its own responsibility is a proven obligation; an unpaid balance is never recovered or reimbursed. For example, for a total of INR 350 with owner responsibility INR 200 and company responsibility INR 150, a confirmed company payment of INR 200 proves a recovery of INR 50, not INR 200. The helper does not record a payment or authorize a new partial-payment workflow.

The existing Team payment-request flow confirms the complete approved amount using Record Transfer. It does not offer owner-paid or partially funded Team transfer entries, and this phase adds no such inputs or payment/disbursement behavior. The confirmed transferred amount is checked in exact paise before the owner payment snapshot is recorded. Wallet and collected-cash approval still settle their existing company-funded expense and refund any unapproved difference in the same transaction. An unpaid approval remains pending with actual payments and recoverable amounts at zero. Company allocation continues without an owner expense or adjustment.

Direct owner payments and both parties paying their own shares remain available through the existing owner Add Expense form. Paying the owner's own responsibility produces no deduction. An owner paying the company's responsibility produces a pending reimbursement for authorized manual application under the existing policy; it is never treated as a recovery.

The shared `applyExpenseToOwnerSettlement` boundary revalidates the responsibility, actual payments, stored obligations, adjustment kind and adjustment amount before writing either ledger field. A linked Team adjustment also requires the existing confirmed full-payment evidence. Inconsistent imported or stale pending amounts return a conflict without changing the settlement. Team model validation additionally requires the calculated amount and an application audit for applied adjustments.

After confirmation, eligible current unpaid settlements for the same vehicle and owner receive the proven deduction exactly once. Existing transactions, conditional status updates, source identity and the persisted APPLIED audit guard duplicate retries. Paid, finalized or historical ledgers remain protected from automatic changes. A confirmed cost without an eligible settlement stays pending for existing reconciliation or authorized review. Existing change-feed/cache invalidation refreshes owner payable/history/table totals after a successful commit; there is no new browser reload or scheduler.

The authoritative owner-rent service is unchanged. Approved reimbursements increase payable rent, and signed manual adjustments retain their existing sign:

```
netPayable = basePayable - appliedRecoveries + approvedReimbursements + signedManualAdjustments
outstanding = max(0, netPayable - ownerRentAlreadyPaid)
overpaid = max(0, ownerRentAlreadyPaid - netPayable)
```

Existing prorated settlements retain their signed negative net and excess-deduction credit. Legacy fixed-month settlements retain their existing zero floor. No carry-forward row, extra owner payment, transfer, or paid marker is created by this integration. Existing owner payments, rent rates, maintenance-day policy and revenue fields are preserved. No database schema, index, endpoint or configured database changes are required for Phase 10.

Phase 10 verification: 128 distinct backend cases were verified using fresh disposable databases. The combined seven-file run passed 127 cases; its only failure was a new test reading `.length` from an absent optional payment-history array. After correcting that assertion, all 53 cases in the affected maintenance and obligation suites passed, including the negative-net/reconciliation scenario. The other 75 backend cases passed unchanged (existing Team Expense, employee expense/wallet, manual owner expense, rent integration and current payable-rent suites). All 81 frontend Team approval, allocation and owner synchronization cases passed against fixtures. Syntax and whitespace checks passed. No frontend source changed in this phase, so the prior production build and browser layout results were not rerun. No configured database or existing database records were accessed by these checks.

## Required allocation selection: targeted Phase 1 update

Every Maintenance approval now starts with `borneBy: ""`. Owner, Company and Mix are all unselected, the allocation amount/receipt fields stay hidden, and no blank amount error is displayed initially. The existing required radio group and approval validation keep Approve disabled until a selection and its applicable requirements are valid. The dialog's existing expense/action key and mount lifecycle create a fresh form after closing/reopening or selecting another expense; previously chosen allocations are never restored.

Maintenance Company approval now sends `maintenanceAllocation: { borneBy: "company" }`. It does not send owner amounts, ownership confirmation or additional receipts. This explicit choice is necessary because the backend no longer interprets omitted allocation as Company. Missing, empty or invalid choices return 400 before approval, ownership locking, wallet/cash settlement or owner adjustment writes. JSON and multipart requests enforce the same requirement.

Other main categories bypass required maintenance-allocation validation and retain their original payload and approval behavior. Canonical Maintenance recognition remains independent of the display label and its capitalization. Existing company financial processing, Owner/Mix calculations, receipts, permissions and settlement policies are unchanged by this selection-only phase. No database changes, migrations or additional endpoints were introduced.

Verification: the final affected maintenance API suite passed 52 tests in a new disposable replica set, and the final frontend approval/allocation suites passed 79 fixture tests. The initial combined runs also passed all 36 unchanged Team/employee backend cases and all four owner cache-synchronization cases. Earlier failures were old implicit-Company test expectations and a required-field error assertion, which were corrected before rerunning the affected suites. The production webpack build passed. The browser fixture passed existing owner dialogs at six sizes and Maintenance approval at five sizes, both themes, including fresh unselected radios on every opening, disabled approval, no initial amount errors and keyboard selection. Syntax/whitespace checks passed. No configured database was accessed or changed.

## Original requested amount: targeted Phase 2 update

When the existing protected expense-details request resolves, the dialog initializes its allocation from that record's `amount`, independently of the list row or editable Approve Amount. Owner and Mix show that value as the read-only Expense Amount with an explanatory hint. The input has no change handler; selecting another allocation, editing Approve Amount or dispatching a scripted input event cannot change its form state. A newly opened expense initializes from its own details record. Missing or invalid source amounts are never replaced with zero.

Service Amount starts at zero for a valid source amount. This removes the former empty amount error for a valid Owner allocation with a reusable receipt. Mix still requires its owner share, and receipt validation remains applicable. Company continues to hide additional fields. The mandatory unselected initial allocation and existing modal styling are preserved.

The existing backend approval service writes approved amounts and allocation metadata without assigning the request's root `amount`. New disposable-database tests verify that both Owner and Mix preserve an original INR 100.29 even when a caller supplies different root `amount`, `requestedAmount` and `originalRequestedAmount` properties. No backend production code, monetary-total policy, schema, endpoint or existing data changed in this auto-fill phase.

Verification: all 82 frontend approval/allocation tests and all 54 maintenance API tests passed. Cases cover original amounts and decimals, a details-record amount differing from a stale list value, read-only scripted-event resistance, changing Approve Amount, switching allocation choices, a different expense's amount, receipts, and preservation of the saved requested amount. The production webpack build passed. Browser checks passed the existing owner dialogs at six sizes and Maintenance allocation at five sizes in both themes, including real Backspace/text input against the read-only field, no initial blank amount errors, and the original amount remaining visible for Owner and Mix. Syntax and whitespace checks passed. API tests used only a new disposable database; browser tests used fixture APIs with no financial writes. No configured database was accessed.

## Additional Service Amount: Phase 3

This phase supersedes the former component-within-requested-total rule for new Owner/Mix approvals:

```
Expense Amount = saved Expense.amount
Total Maintenance Cost = Expense Amount + Service Amount
Final Approve Amount = Total Maintenance Cost
```

Service Amount starts at zero, accepts nonnegative values with at most two decimal places, and updates the total, responsibility shares and final approval immediately. Expense Amount and final Approve Amount are read-only in Owner/Mix. Invalid or negative service amounts disable approval. The backend independently derives the original amount from the saved request, validates an optional client amount/total against the derived values, and uses integer paise throughout. An omitted client total is calculated by the server. The existing INR 500,000 expense limit applies to the combined total. For example, a requested INR 100 plus service INR 100 approves INR 200 while `Expense.amount` remains INR 100. Linked original requested amounts are protected against document/query updates, including attempts to bypass document validation.

Company and other categories keep their original approval cap, editable approval amount, partial-approval note and existing refund behavior. Owner/Mix uses the new combined total and cannot silently reduce or replace the original amount. All existing permissions, receipts, ownership checks and idempotent source relationships remain in use.

### Confirmed payment policy

The user explicitly selected: approve the combined total, keep additional service pending, confirm it through Record Transfer, and leave wallet/cash balances unchanged.

- Payment requests: approve the combined total with no assumed actual payment. Existing Record Transfer confirms the full combined total.
- Wallet/cash with zero additional service: preserve the existing original-funded approval/settlement.
- Wallet/cash with additional service: preserve original funding in optional `ownerExpense.prepaidAmountPaise`, save the actual funded company amount, and retain status `approved` / `AWAITING_PAYMENT`. The existing Record Transfer action is available for the service remainder only. No extra wallet debit, collection change, refund, top-up or external transfer is initiated.
- Recording that remaining payment stores the additional amount in optional `servicePaymentPaise`, records the existing actor/method/reference/time audit, and sets cumulative `transferredAmount` / company-paid amount to the full combined total. The source remains the original wallet/cash request. Payment confirmation cannot be recorded twice.
- Proven owner obligations can be displayed while funding is incomplete, but the adjustment remains pending until the additional company payment is confirmed. Then the existing owner ledger applies the eligible full recovery once to a matching open unpaid settlement, or retains it pending under the existing historical/finalized/paid-settlement policy.

Team/employee summary calculations account for original prepaid funding once: pending transfer excludes that already-paid amount, paid totals include it, and an added service charge does not become a negative Approval Reduction. The adjustment is conditional on this linked source metadata; unrelated expense and wallet calculations are unchanged. Team list/detail, approval acknowledgement, transfer acknowledgement and timeline use the same remaining-service information. Owner expense and maintenance history reuse the one original expense and its combined approved cost.

Schema changes are optional fields on existing embedded owner-expense metadata. No collection, index, endpoint, migration or historical rewrite was added. Existing historical component allocations continue to read/pay with their saved totals and components.

Phase 3 verification: the final two maintenance suites passed all 62 tests (54 existing maintenance cases plus eight additional-service cases) in new disposable databases. All 45 existing Team/employee/financial cases passed in the broader regression run. Its single maintenance failure was an outdated original-amount assertion, corrected before the final 62-test run. The frontend combined approval/allocation/cache run passed 86 cases; its three new payment-flow tests initially used the details-page transfer button label on compact list rows. After accepting the existing compact label, all three affected tests passed, verifying 89 distinct frontend cases overall. The production webpack build passed. Browser validation passed all existing owner dialogs at six sizes and maintenance approval at five sizes, both themes, including actual service entry, immediate larger totals, negative rejection, immutable originals and receipt reuse. The first browser launch timed out before rendering; the unchanged check passed on retry. Syntax and whitespace checks passed. No configured database was accessed, no cleanup/migration ran, and browser fixtures performed no financial writes.

## Automatic Approve Amount update: Phase 4

Maintenance Owner and Mix approvals retain the controlled calculation introduced in Phase 3: the saved original requested amount plus the additional service charge drives the read-only Approve Amount, Approved Amount summary, Total Maintenance Cost and final approval button. Owner allocation assigns the full combined cost to the owner. Mix retains the manually entered owner share and recalculates the company remainder in integer paise. The original requested amount stays unchanged. The approval summary explicitly labels Additional Service Amount and announces its changes through a polite, atomic live region, matching the existing maintenance breakdown.

Company uses the separately stored editable approval amount and the existing reduction/note rules. Switching back to Company hides allocation fields, restores that amount and the Reduced Amount summary, and excludes all additional Owner/Mix amounts and receipts from the submission. Switching back to Owner or Mix resumes the calculated total for the current review. Non-Maintenance approvals retain their existing behavior. This phase does not change backend APIs, financial rules, schemas, settlement services or database records.

Two focused component regression cases cover every requested displayed amount for Owner and Mix, including zero, whole and decimal service changes, the configurable Mix share, restoration of a previously reduced Company amount, and submission of the combined final total while preserving the original request. All 87 frontend approval and allocation tests passed, including existing Company payload, unrelated-category, receipt and payment-confirmation cases. The production webpack build and whitespace checks passed. These tests use local fixtures and do not connect to a database. No configured database was accessed or modified.

## Scoped approval amount restrictions: Phase 5

The frontend already derives Owner/Mix approval totals only for the canonical Maintenance category and validates service precision and exact totals. Its editable Company and non-Maintenance approvals retain the requested-amount cap. The existing approval endpoint validates the actual saved category, request amount, owner relationship, receipt and permissions; it derives the combined total server-side. Supplied totals must match exactly, and changing root requested-amount aliases cannot authorize an increase. Company accepts only its explicit responsibility choice, without additional owner/service payload fields. There is no separate API schema layer to bypass or duplicate.

The shared approval persistence service now revalidates prepared monetary snapshots before writing. Only a Team Maintenance Owner/Mix allocation can exceed the request, and its parts must equal the saved request, service must be nonnegative integer paise within existing limits, and the final total and both responsibility shares must reconcile. Calls without a linked allocation retain the original approval cap. The conditional update also matches the request amount that was reviewed.

Mongoose validates the same financial rule when a Team allocation is first assigned through document validation or an allocation query update. Query validation reads the saved request in the caller's transaction and runs even when an internal caller disables Mongoose's field validators. Existing historical component allocations retain their recorded values during payment confirmation and adjustment handling; this phase does not rebase or rewrite them. Authentication, Team view/approve permissions, self-approval checks, financial transactions, receipt storage and payment confirmation remain in the existing workflow. No collection validator, index, migration or configured database is changed.

Focused regressions cover Owner and Mix mismatched totals and forged originals, Company/non-Maintenance caps and reductions, shared-service and model rejection of forged snapshots, and unauthenticated/unauthorized approval attempts. All 84 backend tests across the existing Team Expense and two maintenance suites passed, including historical allocation transfers and transactional rollback cases. All 12 frontend allocation-validation tests passed. Syntax and whitespace checks passed. Tests use fresh disposable local databases or frontend fixtures only; no configured database was accessed or modified.

## Maintenance approval receipt upload: root cause and fix

The selected file was correctly stored as a native File, validated by MIME type/size, and appended under the expected `receipt` FormData field. The approval call omitted the multipart override used by the existing expense-creation form. The shared Axios client defaults to `application/json`; its request transform serialized FormData into JSON and reduced the File to `{}`. This was reproduced through the real shared client: FormData before Axios became a JSON string with `receipt: {}` afterward. Multer correctly skipped the JSON body, leaving `req.files.receipt` absent, so the approval service correctly reported the missing receipt. The visible filename was only local form state.

`maintenanceApprovalRequest` now packages the existing approval body with an explicit multipart content type when it contains a new receipt. The modal submits that request through the same authenticated client and approval endpoint. Axios/browser supply the multipart boundary; no boundary is hardcoded. JSON defaults remain unchanged for reused receipts, Company allocation and other actions. State reset/removal behavior, upload formats, the 10 MB limit, server receipt validation, private storage and existing financial approval rules are preserved. No backend production change or validation bypass was needed: upload middleware already runs before the approval controller and the service already reads the correct `req.files.receipt[0]` field.

New transport tests use the actual shared Axios client and a disposable local HTTP receiver to verify exact PNG bytes, filename, MIME type, multipart boundary and allocation fields for Owner and Mix, plus unchanged JSON behavior for reused receipts and Company. Modal regression assertions require the multipart override at the actual submission call. New isolated API cases reproduce INR 1 plus INR 45 service with the reported PNG filename, reject filename-only JSON, approve the multipart upload, verify one authenticated stored receipt and private Team/owner-history references, and reject duplicate approval without reuploading. No configured backend, database or external storage service is used in these tests.

Verification: all 69 maintenance backend tests and all 90 frontend tests passed (75 modal regressions plus 15 transport/allocation checks). The production webpack build, syntax and whitespace checks passed. Configured databases and existing records remain untouched.
