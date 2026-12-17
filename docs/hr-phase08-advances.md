# Phase 08: employee advance payments

Implemented company-scoped advance requests, separate approval, confirmed disbursements, direct repayments, private payment proof, outstanding balances, recovery history and monthly payroll recovery allocation. The frontend route is `/employees/advances`; the employee profile's Advance Payments tab uses the same real APIs.

## Authoritative records

`EmployeeAdvance` holds the request and approved terms. New requests use `contractVersion: 2`: employee/company, requested amount/date, reason, preferred payment mode, recovery type/start month/installment, recovery priority, employee consent reference, remarks, approval and cancellation evidence. Authenticated actors supply request/review/payment identities; clients cannot choose company, approver or payer IDs. Actor names are display snapshots, while user IDs remain the audit authority. An employee does not need a linked dashboard user or wallet.

`EmployeePayment` remains the immutable cash ledger. A confirmed `advance_disbursement` or `advance_repayment` points to exactly one advance and employee in the same company, with integer paise, actual payment date/mode, unique normalized transaction/voucher reference, confirming actor, review reference and optional private proof. One new advance is disbursed **once for the approved amount**. Approval may reduce the request, but cannot fall below its configured installment. Partial advance funding is not exposed in this phase.

Posted `EmployeePayroll.recoveries` are the only salary recovery facts. The existing company/employee/month unique index and unique advance IDs within a payroll prevent duplicate monthly recovery entries. Approved, unposted payroll recoveries reserve debt; draft allocations do not consume or reserve money.

```
disbursed = confirmed advance disbursements − disbursement reversals
recovered = confirmed direct repayments − repayment reversals + posted payroll recoveries
outstanding = disbursed − recovered
available for another repayment/allocation = outstanding − approved payroll reservations
```

These totals are derived in snapshot reads, never maintained as competing independent balances on the advance. MongoDB accumulates money as Decimal128 and the application validates exact integer paise before returning numbers. No rounded floating-point sum is used.

The visible lifecycle is derived from approval and ledger facts: Requested → Approved → Disbursed → Partially Recovered → Fully Recovered. Rejected and Cancelled are terminal request states. Only requested advances can be edited, by their author. A different authorized user approves/rejects them. Authorized reviewers can cancel requested or approved advances only before any payment history exists. There is no delete endpoint.

Legacy advance/payment/payroll history remains readable without migration. New disbursement and request-term workflows require the reviewed contract; direct repayments can settle existing approved legacy debt. Legacy recovery terms are not inferred into new automatic salary plans. Existing reversal records are respected when deriving balances; this phase adds no reversal or payroll posting UI/API.

## API contract

All paths below have `/api/v1` prefix, existing JWT authentication, fresh reviewed company binding, exact RBAC and `Cache-Control: private, no-store`. No endpoint accepts a company selector.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/advances` | Company list, derived status filters, balances and compact metrics |
| GET | `/advances/meta?q=...&date=...` | Minimal employee search and payment modes approved on an optional local date |
| GET | `/advances/:id` | Scoped request, terms and current ledger balances |
| GET | `/advances/:id/history` | Paginated payments and posted/voided salary recovery history |
| POST | `/advances` | Create a requested advance atomically |
| PATCH | `/advances/:id` | Edit an author's requested advance |
| POST | `/advances/:id/approve` | Record separate approval and approved amount |
| POST | `/advances/:id/reject` | Reject a requested advance |
| POST | `/advances/:id/cancel` | Cancel an unpaid requested/approved advance |
| POST | `/advances/:id/disburse` | Record one completed approved disbursement |
| POST | `/advances/:id/repay` | Record a completed direct employee repayment |
| GET | `/advances/:id/payments/:paymentId/proof` | Authorized attachment download; no Cloudinary URL is exposed |
| GET | `/advances/recovery-preview` | Read-only allocation for an employee, payroll month and available salary |
| POST | `/advances/payroll/:payrollId/recoveries` | Replace recovery lines in an existing valid draft using server-derived salary |

List filters: `employeeId`, derived `status`, `from`/`to` for request dates, `page` and `limit` (1–50, default 25). Counts, summaries and filtering are calculated before pagination. Employee search requires 2–80 characters and returns at most 25 basic identities, without phone, DOB, addresses, salary or bank data. History uses independent `before`/`beforeId` and `recoveryBefore`/`recoveryBeforeId` cursors; each stream returns at most 25 records.

Request example (amounts are illustrative, not a configured default):

```json
{
  "employeeId": "EMPLOYEE_OBJECT_ID",
  "requestedAmountPaise": 200000,
  "requestedOn": "2026-12-17",
  "reason": "Employee advance request",
  "preferredPaymentMode": "cash",
  "recoveryType": "installment",
  "recoveryStartPeriod": "2027-01",
  "scheduledRecoveryPaise": 50000,
  "recoveryPriority": 1,
  "recoveryConsent": { "confirmed": true, "reference": "Employee consent reference" },
  "remarks": "Optional remarks"
}
```

`recoveryType` is `one_time`, `installment` or `direct_only`. Salary recovery requires a start month in/after the advance month and recorded consent. Only installments include `scheduledRecoveryPaise`; direct-only requests omit salary recovery terms. Approval body is `{ approvedAmountPaise, approvalReference }`; rejection/cancellation body is `{ reason }`.

Payment body is `{ amountPaise, paidOn, method, transactionReference, reviewReference, remarks }`, optionally `otherModeCode`. It can be JSON, or multipart with exactly one JSON `data` field and optional `file`. Supported standard modes are `cash`, `upi`, `bank_transfer`. `other` requires an approved company mode effective on the local payment date. Company settings now support up to ten optional `advancePaymentModes: [{ code, label, reviewReference }]`; these are reviewed through the existing immutable settings revision workflow. The settings UI preserves and displays them for the reviewer.

Transaction/voucher references are normalized to uppercase, 3–100 supported characters, and unique across the company's HR cash movements. Cash requires a unique voucher reference too. Dates use the verified company payroll timezone, never the browser/server local timezone; payments cannot be future-dated or precede the request/disbursement as appropriate.

Recovery preview query: `employeeId`, `period=YYYY-MM`, `availableNetPaise` (nonnegative integer paise). The preview is informational: caller-entered salary is never used for a persisted recovery. Applying recovery uses an empty body, the existing payroll's version, and salary calculated from that server record before advance deductions.

All mutations require a 16–100-character `Idempotency-Key`. Update/review/cancel/payment/apply commands also require strong `If-Match: "<version>"`. Namespaces are `advance.create|update|approve|reject|cancel|disburse|repay|applyRecoveries`. Receipts use `/hr/operations/:namespace/:key`; committed keys cannot be reused with a different payload, actor, target or version. Receipt resources contain safe IDs only.

## Permissions

All entries are existing `page.<module>.<action>` grants, combined with AND semantics:

| Action | Required grants |
| --- | --- |
| List/details/history/basic employee picker | `advances.view` |
| Create/edit own requested advance | `advances.view`, `advances.create` |
| Approve/reject | `advances.view`, `advances.approve`, separate actor |
| Cancel an unpaid request | `advances.view`, `advances.approve` |
| Record disbursement/repayment | `advances.view`, `employeePayments.view`, `employeePayments.create`, `employeePayments.confirm` |
| Transaction references/modes/payer/proof | `advances.view`, `employeePayments.view` |
| Preview/apply payroll recovery | `advances.view`, `payroll.view`, `payroll.calculate` |

An advance viewer can track the amount/date/direction needed to reconcile debt. Private payment references and proof remain behind Payment History viewing permission. No employee job title or linked account changes dashboard grants. Permission, company/binding and actor checks run again in the write transaction and when reconciling operation receipts.

## Recovery and transaction safety

`shared/advanceRecovery.mjs` plans the selected month from current authoritative facts. A loan is eligible only after disbursement, at/after its start month, with confirmed consent. Installment due is `min(unreserved outstanding, installment − recovery already allocated in this period)`, floored at zero. Missed installments are not multiplied into a later month. One-time recovery is limited to the remaining unreserved debt; any unpaid part carries forward. Fully recovered advances always contribute zero. Direct repayments are available for every recovery type, subject to reservations.

The approved company policy supplies a maximum share of available net salary, consent requirement, carry-forward rule and ordering (oldest disbursement or explicit approved priority). The cap uses exact integer arithmetic and is shared across loans, not applied independently to each loan. There is no hardcoded recovery percentage. A complete reviewed company recovery policy is required before automatic salary allocation; later payroll approval/posting revalidates monthly applicability, reservations, company cap and remaining balances.

Applying recovery replaces an existing draft's recovery array, never appends another deduction blindly. It cannot alter approved/posted payroll or clear an attendance/salary/settings invalidation. Advance balance changes mark affected otherwise-current draft payrolls `advance_changed`, preserving their saved salary/attendance snapshots. Recovery refresh clears only that recovery marker. Approving/posting/voiding recovery allocations also invalidates affected other draft plans. Approved reservations stop a concurrent direct repayment or another payroll from consuming the same debt.

The existing HR operation transaction commits the expected-version reservation, scoped reference checks, immutable cash fact or draft allocation, balance validation, invalidation metadata, receipt and safe audit event together. Company and employee locks serialize related changes; conflicts retry against fresh data. Disbursement uniqueness, cash-source uniqueness, operation uniqueness and payroll period/line uniqueness provide independent duplicate protection.

Proof uses the existing signature-checking/image-decoding upload infrastructure with bounded memory/concurrency, one file up to 5 MB and authenticated Cloudinary raw storage. Proof keys include verified company and employee. Upload happens outside retryable database callbacks. Definite rollback removes only a newly allocated losing asset; an uncertain commit retains it for receipt reconciliation. A replay does not upload another proof. The frontend freezes the original body/file, version and key through an ambiguous failure and offers receipt checking or retry of that same command.

## Finance integration and scope

The existing HR `EmployeePayment` ledger is reused. Expense, Team Expense and Wallet records depend on legacy user ownership/creation evidence and do not supply a reviewed company-scoped employee-loan adapter, especially for employees without dashboard accounts. Consequently these commands create **no parallel expense, wallet transaction or booking payment**. A payroll recovery is non-cash debt settlement, not another expense. The user records an already completed cash/bank movement and its unique voucher; this module does not initiate a bank/UPI transfer.

Full payroll generation, posting UI, salary settlements, reversal UI and financial reports remain their own phases. The recovery service and existing-draft connector are ready for that payroll workflow; no separate recovery ledger competes with posted payroll snapshots.

## Safe deployment

No production records or indexes were modified during implementation. Auto-create/auto-index remain disabled. The manifest now has 42 reviewed indexes; only two are new:

- `hr_advance_company_history`: `employeeAdvances { company, createdAt: -1, _id: -1 }`.
- `hr_advance_disbursement_once`: unique `employeePayments { company, advanceId }`, partial on `{ kind: "advance_disbursement", contractVersion: 2, reversesPaymentId: null }`. Legacy and reversal records are outside this new disbursement constraint.

New advance commands require these indexes plus the existing core HR constraints and verified replica-set transaction support. Other employee/salary writes keep their existing constraint set, so adding the module does not force an unrelated outage before the new indexes are reviewed.

1. Offline review: `node scripts/plan-hr-indexes.mjs --scope=all`. This loads no production credentials, connects to no database and applies nothing.
2. An operator verifies the exact database name, then runs `node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=VERIFIED_DATABASE_NAME`. Save the complete output as the reviewed plan, in UTF-8. Inspect existing definitions, duplicate results, capacity and the deployment window. Do not auto-delete or relabel conflicting records.
3. After reviewing the exact plan bytes and SHA-256, the existing guarded apply script accepts `--apply --scope=all --database=VERIFIED_DATABASE_NAME --review-reference=REVIEW_REFERENCE --plan=REVIEWED_PLAN_FILE --sha256=REVIEWED_FILE_SHA256`. It rechecks the target, manifest and duplicates, and creates only missing reviewed indexes. Conflicts require a separate review; do not run `syncIndexes` or drop/rebuild the manifest.
4. Deploy compatible backend instances before enabling the UI/write grants. Verify two authorized users for request approval and the distinct payment confirmation grants. Configure company-approved other modes and recovery policies where needed.
5. Keep legacy history intact; do not roll back to writers that omit the new contract while new advance processing is active. Disable relevant advance/payment write grants before a reviewed compatibility rollback.

Validation includes real Express APIs and disposable MongoDB replica sets: scope/RBAC, missing-index refusal, request/review lifecycle, authenticated proof, duplicate references/disbursements, replay, concurrent repayments, monthly installments, payroll reservations/posting, stale recovery plans, mode approval, immutable history and existing employee/attendance/payroll regressions. Frontend tests cover exact paise/consent, private action visibility, profile history and uncertain multipart command reconciliation. The isolated production Next build validates the actual routes.
