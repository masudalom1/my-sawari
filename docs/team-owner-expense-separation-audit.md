# Team Expense and Vehicle Owner maintenance cost separation

Date: 23 December 2026. Phase 1 architecture and source audit.

## Scope and evidence

Inspected the existing `dashboard-my-sawari` and `my-sawari` repositories under `D:\Mysawari_Works\Mysawari`. The project paths in the request are older paths. No configured database, existing expense, financial ledger or external storage account was accessed or modified. EXP-00381's displayed values come from the supplied screenshot; its stored record was not queried.

The new requirement supersedes the prior additional-service approval rule. For the supplied example, the Team financial amount must stay INR 1, while the owner cost breakdown may contain INR 1 parts plus INR 67 service. Service payment and owner expense responsibility are distinct from Team approval/payment.

A pure local execution of the existing normalizer reproduced the defect: requested amount 1 and service 67 produce an owner total of 6,800 paise; Team approved amount 68 is accepted, while Team approved amount 1 is rejected with `Final Approve Amount must equal Original Requested Amount plus Service Amount`. The shared persistence guard rejects the separated amount too. This reproduction performed no API call or database operation.

## Confirmed coupling points

Paths beginning with `app/` or `utils/*.mjs` are frontend paths. `src/` paths are backend paths.

| Boundary | Existing implementation | Effect under the new requirement |
| --- | --- | --- |
| Approval form state | `app/team-expense/_TeamActions.jsx`, `ExpenseDecisionDialog`: derives `approvalAmount` from `maintenanceAllocationTotals` for Owner/Mix | The owner cost drives the Team amount, button, request payload and settlement message. |
| Approval presentation | `app/team-expense/_ApprovalReview.jsx`: calculated amount bypasses the requested-amount cap and displays additional service in the approval summary | Team financial UI explicitly implements the superseded rule. |
| Owner allocation validation | `utils/teamMaintenanceAllocation.mjs::maintenanceAllocationError`; `src/utils/teamMaintenanceAllocation.js::normalizeTeamMaintenanceAllocation` | Both require the Team approved amount to equal parts plus service. They must validate two separate totals instead. |
| Shared persistence boundary | `src/services/vehicleOwnerExpense.service.js::approveExpenseRecord`; `validateTeamApprovalAmount`; `Expense` query middleware | Server-side guards require the same combined total. Changing only the UI would be rejected or would leave an alternate write path inconsistent. |
| Approval API | `src/controllers/expenseController.js::approveExpense`, especially the assignment from `ownerExpense.totalPaise` | Saves the combined owner total into root `Expense.approvedAmount`. This is the authoritative source of the incorrect Team amount. |
| Mongoose lifecycle constraints | `src/models/Expense.js`, Team owner-allocation validation | Requires root approved amount, root transferred amount and owner total to agree; also couples owner payment confirmation to Team status. These constraints must be separated for new-policy records. |
| Team transfer | `expenseController.js::transferExpense`; `app/team-expense/_DecisionReview.jsx`; `utils/teamExpense.mjs::pendingTeamServiceAmount` | Transfers the stored combined approved amount for requests; permits wallet/cash service-only completion through Team Record Transfer. |
| Employee/payment acknowledgement | `utils/teamExpense.mjs::confirmedTeamApproval` / `confirmedTeamDecision`; `utils/myExpense.mjs::myExpenseTimeline` | Accepts combined approvals and prepaid service completion. The employee timeline can show a service-payment step. |
| Team aggregates | `expenseController.js::totalsGroup`, `pendingServiceFunding`, `totalsOfGroups`, `teamListRecord` | Approved, transferred and remaining-transfer figures depend on combined root amounts and special prepaid-service metadata. |
| Track Expenses and shared Expense Details | `expenseController.js::summaryGroup`; `app/track-expenses/_ExpenseDetailsClient.jsx::FinancialSummary` | Consume saved root approved/transferred amounts. The displayed negative difference is requested minus the stored combined approval, not an independent service calculation. |
| Owner payment confirmation | `src/services/teamMaintenanceOwner.service.js::prepareTeamOwnerAllocation` / `confirmTeamOwnerPayment` | Tracks combined owner cost and uses Team transfer as evidence that the whole cost was company-paid. This cannot remain true when service is owner-only. |
| Owner rent adjustment | `src/services/vehicleOwnerExpenseAdjustment.service.js` | Requires owner total, Team approved amount, Team transferred amount and company-paid amount to match before applying rent recovery. It supports one applied adjustment per expense, not successive partial applications. |
| Owner history and maintenance totals | `src/utils/vehicleOwnerExpense.js::vehicleOwnerExpenseDto`; `ownerExpenseAmount` / `ownerExpenseAmountExpression`; `vehicleOwnerHistory.service.js`; `vehicleOwnerMaintenanceHistory.service.js` | Already have an authoritative owner total distinct from root `amount`. Reuse this boundary rather than duplicating the expense or deriving owner totals from Team approval. |
| Current monthly rent | `vehicleOwnerRentCalculation.service.js`; `vehicleOwnerRent.service.js` | Consume applied expense deductions/reimbursements and approved downtime. They do not directly add service to rent; the payment/adjustment integration above is the change boundary. Preserve calendar-day and downtime calculations. |

## Wallet and collected cash findings

Expense creation debits the original requested amount through the existing wallet or collected-cash functions. The extra service does not produce another automatic wallet debit. `returnTeamPrepaid` only restores a positive requested-minus-approved difference; it ignores a negative difference. The incorrect coupling is in approval status, additional-service Record Transfer, cumulative recorded payment and related reporting. Preserve the original funding and legitimate reduction/rejection refunds rather than changing wallet arithmetic globally.

## Receipt findings

- The original Team bill is stored in root `Expense.receipt` during request creation.
- Approval-time uploads are already stored in the embedded `Expense.ownerExpense.receipt` by `prepareTeamOwnerAllocation`, not assigned to root `Expense.receipt`. Both are physically in the same existing Expense document; there is no separate copied owner cost document.
- `ownerExpense.requestReceipt` retains the original bill reference. The owner DTO uses the additional receipt as the owner cost bill and can expose the original as a linked request receipt.
- `Expense.toClient`, `protectExpenseAttachments`, `/expenses/:id/attachments/owner-receipt` and `TeamAllocationSummary` expose/render the owner approval receipt through Team Expense responses and its details page. Exclusively owner-module access needs server response/attachment authorization changes as well as the Team presentation change.
- Owner receipt reads already have the reusable `GET /vehicle-owners/:id/expenses/:expenseId/receipt` route, authorized through existing Vehicle Owner permissions. Preserve authenticated storage, type/size validation and the multipart encoding fix. Do not copy or reupload an existing file merely to change its module ownership.

## Required implementation boundaries

1. Keep root Team requested/approved/transferred amounts and original bill independent from owner-only service and receipt. Reapply the requested-amount cap to new Team approvals.
2. Keep the parts/service breakdown, responsibility split, owner total and owner-only receipt in the existing owner expense structure with a permanent Team source reference.
3. Separate proof of Team payment from proof of owner-only service payment. Approval and selecting an owner bill do not establish either payer's actual payment.
4. Version or otherwise distinguish new-policy records so existing combined approvals, transferred amounts, historical allocations and audit evidence are not silently reinterpreted or rewritten. No data cleanup/migration is authorized.
5. Update the API, persistence guards, Mongoose constraints, transfers, aggregates, DTOs, attachment permissions, UI and acknowledgement checks together. Do not clamp or subtract service only when displaying a saved combined Team amount.
6. Update regression expectations that currently require 100 requested plus 100 service to produce a Team approval of 200. Include Team 1/owner 68, unpaid service, Owner/Mix, original wallet/cash funding, receipts, retries and historical compatibility.

## Resolved financial policy and implementation

There is no existing owner-expense payment-confirmation operation. The owner's Record Payment action records rent paid to the owner, not a mechanic/service bill. Owner Add Expense records already-paid payer splits, and Apply Deduction applies an existing pending adjustment; neither can be silently reused to claim an unpaid service has been paid.

The user selected: recover only confirmed company-paid amounts and keep unpaid service pending. New embedded owner allocations carry optional `accountingVersion: 2`. Team approval and transfer remain the original requested amount. Owner total remains parts plus service; owner/company responsibility is calculated against that owner total. Team payment proves only the original Team amount, never labour payment. The existing net-obligation calculation determines the recoverable paid share, and the existing settlement service applies that known amount once with its actor, time and before/after audit. An unpaid service is not included in that application. Owner history exposes the remaining unpaid owner cost separately.

For all Team-linked allocations, including legacy records, the added bill remains in `ownerExpense.receipt`; it is not returned as a Team bill and the Team `owner-receipt` attachment operation refuses it. The existing owner receipt operation remains available under Vehicle Owner permissions. Original Team receipts are preserved. Team Details has no owner allocation panel or linked-owner notice; legacy financial values remain unchanged. The multipart upload fix remains active.

Existing combined records are not rewritten or assigned a new accounting version. A pending legacy approval whose saved Team total includes service is blocked from Team transfer with an explicit financial-correction error. Its original displayed amounts and historical payment evidence remain intact. The provided EXP-00381 record was not queried or altered. Correcting stored legacy amounts requires a separate authorized correction; no migration or cleanup is run here.

This change does not introduce an owner service-payment operation or claim an unpaid service has been paid. Team Record Transfer cannot settle it. The remaining service amount stays pending in owner history; a future owner-only payment confirmation must preserve the existing applied-adjustment audit and cannot reapply the Team-funded portion.

Phase 1 audit and the confirmed calculation-source correction are implemented at the form, API, shared persistence, Mongoose, payment-confirmation, owner ledger, DTO and attachment boundaries. Calendar-day rent/revenue calculations, employee wallet and collected-cash debits, Company allocation and unrelated categories retain their existing rules. No new collection, endpoint, index migration or direct configured-database operation was added.

## Verification

- Backend: 84 distinct regression cases passed across the Team API, owner integration and service suites, including focused reruns after replacing superseded combined-total expectations. The final persistence-guard case also passed after adding a forged-original-amount check. Coverage includes request/wallet/cash funding, partial recovery, Owner/Mix, private receipts, rollback, retries and legacy preservation.
- Frontend: 90 distinct cases passed across UI, allocation validation and real multipart/JSON transport suites, including focused reruns for updated policy expectations.
- The production frontend build passed using `npm run build -- --webpack`.
- The real browser harness passed six owner-dialog viewports and five maintenance-approval viewports in both themes. It verifies scrolling, sticky columns, focus/closing behavior, receipt selection/removal and a service amount greater than the original Team amount while Team approval stays unchanged.
- `git diff --check` passed in both repositories, and the final Expense model syntax check passed.

Database tests used fresh disposable `MongoMemoryReplSet` instances with the installed MongoDB executable. Initial test startup timed out with the default binary; reruns used the explicit local executable and temporary database paths. No configured database, existing records, live approval or external attachment storage was used. Browser tests made no financial writes or external requests. Historical EXP-00381 remains unchanged.

## Phase 2: independent financial calculations

For Owner/Mix Maintenance approvals, the saved original request remains the Team approval and payment amount. The owner snapshot keeps the original request as parts/materials and adds service only to its own maintenance total. For INR 1 plus INR 67 service, Team requested/approved/paid values are INR 1, the Team difference is zero, and the owner maintenance total is INR 68. Company-only and non-Maintenance approvals retain their existing reductions and reasons.

The follow-up audit found two remaining presentation dependencies: owner history's Total Amount read the Team `approvedAmount`, and the owner export labelled that same value as an approved maintenance cost. Owner history now reads the authoritative `ownerTotalAmount` (falling back to the existing owner `amount` for older responses). Exports label the Team-approved column explicitly and keep the owner cost in the separate total/recorded-cost column. No frontend financial recalculation or historical record rewrite is involved.

Phase 2 regression coverage checks both totals in the owner API/history, Team summaries and Track Expenses summaries, plus Company-only and non-Maintenance reductions. Owner history rendering and both expense/maintenance export projections verify the separate values.

Phase 2 validation passed: all 15 backend service/API cases, all 17 allocation/export cases and the focused owner-history rendering case. The backend cases used only a fresh disposable replica; existing/configured databases and records remain untouched.

## Phase 3: approval modal presentation

The existing Maintenance approval modal now labels its financial groups explicitly as Team Expense and Vehicle Owner Maintenance. The Team summary shows requested amount, approved amount and Difference. The owner group retains the original read-only expense amount, editable service (initially zero), configurable Mix share and separate maintenance total; its receipt section is labelled Owner Bill / Receipt. No new modal, route or upload service was introduced.

Allocation choices remain unselected on each opening and approval requires a choice. For Owner/Mix, the Team amount remains read-only at the original requested amount. The INR 1 plus INR 67 example displays Team requested/approved INR 1, Difference INR 0, owner maintenance total INR 68 and Approve INR 1. Company reductions and non-Maintenance presentation retain their existing behavior. These changes only clarify the existing separated calculations and do not access or rewrite database records.

Phase 3 validation: all 92 modal, allocation-validation and real upload-transport cases passed, including both exact INR 1/67/68 cases, required fresh selections, reopening, Company switching and approval reductions. The production webpack build passed. An older direct-child DOM assertion was updated to target the explicitly labelled Team summary; the complete suite passed after that test update.

The real browser harness also passed: six owner-dialog viewports and five Maintenance approval viewports in both themes, including the distinct financial/receipt headings, native amount validation, scrolling, focus, Escape and receipt selection/removal. It made no financial writes or external requests.

## Phase 4: Owner, Company and Mix allocation

The existing implementation follows all three requested branches. Owner bears the entire owner maintenance total: INR 1 original plus INR 67 service produces INR 68 owner share and zero company share, while Team approval remains INR 1. Mix accepts a manually entered owner share up to the owner maintenance total, even when it exceeds the Team amount: INR 100 original plus INR 100 service with INR 150 owner share produces INR 50 company share and Team approval INR 100. Frontend and backend calculate the remaining company share in integer paise; the persistence guard requires both shares to equal the owner total.

Company selection hides owner amounts/service/receipt controls and omits them from the approval payload. Its existing reductions, payment lifecycle and original receipt remain unchanged; no embedded owner expense or rent adjustment is created. The audit found no production calculation change necessary for this phase. Regression coverage was extended for the exact examples, configurable and boundary shares, invalid/forged splits, switching to Company and back, history totals and once-only recovery of confirmed payments.

Phase 4 validation passed: 13 allocation cases, four focused modal cases and 16 distinct service/API cases. The new Mix API case passed on a focused rerun after its expected error text was aligned with the existing share-sum validator; the other 15 API cases passed in the full run. The checks confirm INR 100 Team approval/payment, INR 200 owner history cost, INR 150/50 responsibility, INR 100 still unpaid, and only INR 50 recoverable after the INR 100 Team payment. Malformed shares and duplicate transfers are rejected. Only fresh disposable test databases were used; no existing/configured database or historical record was accessed or changed.

## Phase 5: owner-only receipt upload and access

The additional file input is now labelled Owner Bill / Receipt and has the helper: "This receipt will be saved in the Vehicle Owner Maintenance and Expense History." The helper is also associated with the input for assistive technology. Owner/Mix still require a valid owner bill when no reusable original receipt exists. A reusable original is referenced without another upload, while a selected additional file uses the existing multipart field/storage validation and is stored only under `ownerExpense.receipt`. The employee's root receipt and its reference remain unchanged.

The audit found a remaining legacy exposure: old allocation DTOs and the Team attachment route still returned the added owner receipt. Team/Track DTOs now omit that receipt for every accounting version, the shared Team summary no longer renders it, and `/expenses/:id/attachments/owner-receipt` returns 404. Original request receipt access remains intact. No stored legacy receipt, financial amount or relationship was changed.

Both Expense and Maintenance details in owner history use the existing authenticated owner receipt route and preview component. An optional download link is enabled only for owner expense/history receipts; it downloads the already-authorized blob with the recorded filename and does not fetch storage directly or expose a public storage URL. Preview and download reuse the same authenticated request. Existing file types, maximum size, MIME/signature checks, permissions and upload-before-approval safeguards remain intact.

Phase 5 focused validation passed: eight Team/Track/upload UI cases, two owner-history preview/download cases, 16 allocation/multipart transport cases and eight backend receipt/security cases. These cover legacy/current isolation, unchanged original attachments, both history tabs, missing/invalid receipt rejection, original-reference reuse without upload, duplicate submission without another upload and rejection of unauthorized reads before storage access. Backend tests used only fresh disposable databases; no existing/configured database or external storage was accessed or modified.

The production webpack build and final responsive browser harness passed. Browser checks cover six owner-dialog and five Maintenance approval viewports in both themes, the exact upload label/helper association, original-receipt reuse, selected-file removal, scrolling and closing. Backend syntax checks and `git diff --check` also passed. No financial writes or external requests were made by the browser harness.

## Phase 6: Team Expense Details

Removed the full-width allocation panel from Team Expense Details for all accounting versions, including the newer linked-owner notice. The unused `TeamAllocationSummary` renderer was removed; Maintenance allocation inputs remain available inside the approval modal. Owner totals, labour, responsibility shares, adjustments, receipts and settlement information remain in the owner module.

Expense, requester, vehicle, payee, payout, approval, original receipt, activity and transfer sections retain their existing components and saved Team values. Team Approval Details labels its existing requested-minus-approved value as Difference. A correctly separated INR 1 request/approval displays INR 1, INR 1 and INR 0 regardless of the linked owner's INR 67 service charge.

The blanket warning that attributed every over-approval to owner costs was removed. The quoted "recorded approved amount exceeds" message is no longer displayed in Team Details. A neutral historical-review notice remains only when the saved Team approved amount exceeds its requested amount; unrelated genuine mismatches and saved values are not hidden or reclassified as owner costs. Track Expense's existing historical warning is unchanged. Pre-existing combined approvals still require authorized correction rather than a display-only reduction or database rewrite. No API, payment workflow or database record was changed for this phase.

Phase 6 focused validation passed all 13 cases: original receipts and hidden owner data for both versions in Team/Track, correct Owner/Mix detail amounts before/after transfer, all retained information panels, successful Team-only payment recording, unrelated/new/legacy historical mismatches and Company reductions. The approval modal's existing Owner/Company/Mix workflow also passed after its unused detail-page renderer was removed. All tests used local fixtures and made no external or database requests.

The production webpack build passed, including compilation, TypeScript, generation of all 40 static pages and output tracing. The existing `preferredRegion` deprecation notice was non-blocking. Final `git diff --check` checks passed in both repositories. No existing database, stored attachment or historical financial record was accessed or changed.

## Phase 7: Track Expenses financial views and exports

The audit verified that Track list/summary queries already read the original root Expense amounts. Existing Expense query and aggregate hooks exclude standalone `recordType: vehicle_owner` rows. Linked Team owner allocations stay embedded on their original request, so the ordinary company-wide ledger sees one Team record; owner history uses its separate explicit owner view. No other company financial report imports the Expense model outside the expense controller. These boundaries are retained rather than joining owner costs or creating another collection.

`expenseReporting.js` provides the backend report financials and equivalent decimal aggregate expressions. Requested and approved values come from root `amount` and `approvedAmount`; paid/settled comes from saved `transferredAmount`. Pending requests retain their requested amount; approved or settled records retain any positive approved-minus-paid remainder; rejected records have no pending obligation. A transferred record missing its recorded payment has an unknown paid/pending amount, not an assumed zero. Difference is requested minus approved where approved is known. Aggregate amounts are rounded to two decimals, with explicit missing-value/review counts. Embedded service amounts, responsibility shares, owner payments and adjustments are not added.

Track list now shows requested, approved, paid/settled, pending and difference columns. Details use the same server financials; the original receipt, payout, status and activity remain intact. Existing six status/record cards retain their original meaning, with compact pending and difference cards added. Overview retains its existing all-status scope; the list and report retain the selected status. Search, categories, source, payee, IST dates, sorting, pagination and realtime invalidation reuse their existing contracts. Historical over-approvals, overpayments or payments recorded in another status remain flagged. No saved legacy amount is clamped, repriced or rewritten.

`GET /expenses/report` is protected by the existing authentication and Track Expenses view permission and reuses the list's scope and filter builder. One aggregate response supplies all matching rows and matching financial totals. It exports all pages rather than the visible page, rejects results over 5,000 records without truncation, and excludes owner metadata, attachments and payout/bank fields. No new permission restriction, collection, index migration or financial write is introduced.

The existing CSV encoder and jsPDF/AutoTable libraries generate the two downloads from that same validated report response. Both include actual Company branding, generation time, selected filters/period, financial columns, complete matching totals, missing-value counts and historical review notes. CSV protects spreadsheet formulas. Export requests prevent duplicates and are cancelled on filter changes/unmount; downloads also verify that the authentication session is still current. No public receipt/storage links are exported.

Phase 7 validation passed 31 distinct backend tracking cases, 53 UI cases, 17 API-contract cases and five real CSV/PDF artifact cases across the full runs and focused reruns. Updated expectations for the renamed Requested Amount header and existing text trimming passed on rerun. Owner INR 1 plus INR 67 service and Mix INR 100 plus INR 100 service remain INR 1 and INR 100 respectively in the Team report. Tests also cover complete filtered totals, Company reductions, historical inconsistencies, missing payments, zero/decimal values, authorization, oversized export rejection, cancellation and read-only database command monitoring. The production webpack build, all 40 static pages, output tracing, backend syntax checks and whitespace checks passed. Backend fixtures used only fresh disposable local databases and mocked storage; no existing/configured database, stored attachment or historical financial record was accessed or modified.
