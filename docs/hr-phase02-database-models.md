# Phase 02 — Employee Management database models

This document supplements `hr-phase02-foundation.md` for the database-model request. It describes source changes only. No production database was connected, migrated, backfilled, or indexed. No business endpoint, page, salary calculator, payout provider, job, or finance integration was activated.

## Registered models

`src/models/employeeModels.js` explicitly registers the nine requested models. Files follow the backend's lower camel case `.model.js` convention. Collections are explicit, with `autoCreate: false`, `autoIndex: false`, timestamps and `strict: "throw"`.

| Model / collection | Stored facts and constraints |
| --- | --- |
| Employee / employees | Company, immutable normalized employee code, optional User link, personal/contact/emergency/address fields, employment dates/status/type, job role, department, Employee manager, salary revision pointer, private bank/documents and creator/updater. Company/code unique; a non-null User can link to one Employee per company. Unlinked employees require no dashboard account. |
| EmployeeAttendance / employeeAttendance | One company/employee/local-date record, attendance and approval status, approved leave type, manual/import/device source, minutes and up to 12 non-overlapping clock intervals. The daily key is unique. Intervals represent breaks or clock sessions within a day, not independent payroll shifts. |
| EmployeeSalaryStructure / employeeSalaryStructures | Employee revision, effective start, superseded revision, currency, fixed integer monthly component amounts, component type and proration flag, revision reason and approval evidence. Revision and approved effective-start keys are unique per company/employee. |
| EmployeeAdvance / employeeAdvances | Requested and approved limits, request date, planned recovery start/installment, reason and approval evidence. Actual disbursements and cash repayments belong to EmployeePayment; salary recoveries belong to posted EmployeePayroll snapshots. |
| EmployeeAdjustment / employeeAdjustments | Employee, payroll month, incentive/bonus/reimbursement/penalty/deduction, integer amount, policy/reason and approval evidence. Payroll must match the approved employee, month, code, kind and amount. No automatic or unapproved penalty is created. |
| EmployeePayroll / employeePayrolls | Exactly one company/employee/month record; employee display snapshot, effective settings revision/configuration snapshot, calculation/rounding version, attendance counts and daily record versions, salary rate/result segments, approved adjustment snapshots, advance recoveries, due date, approval/posting/void metadata. |
| EmployeePayment / employeePayments | One immutable confirmed cash fact, linked to exactly one payroll or advance for the same employee/company. Kind: salary, advance disbursement or advance repayment. Positive integer amount, cash movement reference, confirmation evidence and operation receipt reference. A full reversal is another immutable row referencing one original row. |
| EmployeePayrollSettings / employeePayrollSettings | Company revision, first-of-month effective start, superseded revision, typed versioned configuration, change reason and approval evidence. Drafts may be incomplete; approval requires the complete existing configuration contract. |
| EmployeeAuditLog / employeeAuditLogs | Reused existing append-only, company-scoped safe event metadata and operation reference. No bank data, document contents or arbitrary before/after payloads. Existing entity/actor history indexes remain in use. |

Every Employee child has required immutable `company` and `employeeId`. Master/configuration records have immutable company ownership. The job `role` is a designation string; it does not change the linked User's JWT identity, account, RBAC role or permissions. Duplicate employee contact details are allowed; existing User email/mobile uniqueness is untouched.

Bank details accept a typed AES-256-GCM ciphertext envelope with key ID, IV and authentication tag plus masked account metadata. Raw account numbers are not schema fields. Bank details, private documents, addresses and emergency contacts are excluded from normal queries. Encryption, decryption, private object storage and authorized DTOs remain future service responsibilities; do not expose a selected model document directly as an API response. Documents store private storage keys, bounded metadata and verification actors rather than file contents. No keys or encryption defaults were added to `.env`.

## Effective history and validation

Salary and settings records start as drafts and become immutable approved revisions. An approval must extend the latest approved revision, cite its predecessor and use a strictly later effective date. The first revision is 1. Effective end is derived from the next approved start; no separately editable end date can overlap another revision. Select the latest approved `effectiveFrom <= relevant local date`. A future revision does not replace the historical record. `Employee.salaryStructure` is an optional pointer, not the source of truth for historical calculation.

Settings take effect at the start of a month and use the company's attendance timezone. A new salary/settings approval cannot retroactively alter an already approved/posted payroll period. A payroll salary segment must cite the approved structure effective throughout that segment. Its source labels, component types, monthly rates and proration flags must match that immutable revision.

Calendar dates use validated `YYYY-MM-DD` local strings and payroll periods use `YYYY-MM`; nonexistent dates are rejected. Attendance is restricted to employment dates and clock intervals to the company-local day. Worked minutes must match intervals when clock intervals are supplied; overtime cannot exceed worked time. Payroll evidence covers every eligible employment day, matches approved attendance IDs/versions and reconciles category and minute totals. Evidence becomes immutable while an approved/posted payroll uses it.

Approved compensation, settings, advances and adjustments require a separate approver, timestamp and review reference. Approval actor must be the transaction's authenticated actor. Employee links, reporting chains, salary pointers and financial references, including draft references, are checked against the verified company; reporting loops are rejected. Approved monetary history cannot be edited through a query or bulk update. Employment date edits cannot change an approved/posted month; an exit after all finalized periods is permitted. Employee snapshots preserve the employment dates/type used for approval.

## One authoritative financial representation

Money is a nonnegative safe integer **paise** at schema boundaries. Fractional paise, negative cash rows and numbers beyond `Number.MAX_SAFE_INTEGER` are rejected. BigInt computes exact sums before bounds-checked conversion. Database sums cast integer amounts to BSON Long and then Decimal128 so intermediate aggregation cannot silently round a double sum.

| Value | Authority / derivation |
| --- | --- |
| Payroll gross | Earning salary-result components plus incentive/bonus/reimbursement snapshots |
| Payroll deductions | Deduction salary-result components plus approved penalty/deduction snapshots plus recovery snapshots |
| Payroll net payable | Gross minus deductions; negative net is invalid |
| Salary paid | Salary cash facts less their full reversal rows |
| Posted payroll outstanding | Net payable minus salary paid |
| Payment status | `not_posted`, `unpaid`, `partially_paid`, `paid` or `voided`, derived from lifecycle and settlement facts |
| Overdue | A posted positive outstanding balance whose company-local due date has passed |
| Advance disbursed | Disbursement cash facts less their reversals |
| Advance recovered | Cash repayment facts less reversals, plus recoveries in currently posted payrolls |
| Advance remaining | Disbursed minus recovered; undisbursed approval is not recoverable debt |

Monthly source rates and prorated result amounts have different meanings; both are retained in salary component snapshots. Settings, attendance and adjustment snapshots preserve calculation evidence. There are no independently mutable `paid`, `remaining`, `net`, `outstanding` scalar fields. Gross/deduction/net are virtuals over stored component facts. Live settlement virtuals are deliberately **absent until loaded**, not a misleading zero from an unloaded payment history.

Use `loadEmployeeFinancialState(document, verifiedScope)` from `employeeBalances.service.js` to refetch the payroll/advance and derive its live settlement projection in one snapshot transaction. The returned document exposes totals/status and `settlementAsOf`. Its optional `now` argument is a clock for overdue evaluation, not a historical accounting cutoff. Do not use `lean()` and expect virtuals or serialize an old instance after further payments. Historical facts remain available through immutable cash/reversal rows and posted/voided snapshots.

`employeeFinancialHistory(document, scope, { limit, paymentCursor, recoveryCursor })` returns bounded cash and recovery history with independent date/ID cursors, including voided recovery snapshots for traceability. Limits are 1–100; default 25. A document and its history must belong to the scope. Higher-level reports must use company-filtered aggregations rather than loading every employee's history.

Payments cannot exceed posted salary outstanding, approved advance disbursement limits, or outstanding advance debt. Posting a payroll cannot recover more than disbursed outstanding debt. A reversal must exactly mirror one original amount, kind, employee and target, and may happen only once. An already recovered disbursement cannot be reversed until recoveries have been undone. Approval limits are distinct from cash facts, and payroll recoveries are non-cash debt settlement, not a second expense.

## Transaction boundary and lifecycle

All new-model Mongoose writes must run inside the existing internal `executeHrOperation` service. There is no generic HTTP mutation endpoint. The service rechecks/locks active company binding, company and User; checks explicitly supplied HR permissions; reserves the expected resource version; binds the idempotency key to actor/target/payload; and atomically commits resource changes, one operation receipt and one safe audit event. Callbacks are database-only and may be retried. Do not upload, call a payment provider, or send messages inside them.

The service supplies a session-bound internal capability. Model saves require that capability and an active transaction. Same-company references and aggregate financial limits are validated before writes. Employee child writes lock their parent Employee before checking balances, so concurrent settlement/recovery attempts conflict and retry. Queries, `insertMany`, bulk writes, replacement and deletion are rejected; only the operation service's exact version reservation query is allowed. Business mutations use validated document saves. Optimistic document versions also detect stale saves. A reservation and subsequent save can each advance the version; clients must treat versions as opaque monotonic values, and audit records capture the actual final version.

Advance/adjustment draft → pending → approved/rejected/cancelled; draft approval is also supported. Salary/settings draft → approved/rejected. New approved financial records cannot bypass the draft and acting-approver checks. Attendance approval/import follows its typed status and actor checks. Payroll draft → approved → posted → voided, with draft/approved voiding also possible. Approved snapshots cannot be edited; voiding a paid payroll requires full salary payment reversals first. Voiding releases its non-cash recoveries while retaining the snapshot and cash history.

One monthly payroll record is retained even when voided. Reopening posted months, supplementary/correction runs, waivers, partial payment reversals, multi-employee batch payouts, overnight/multiple shifts and provider reconciliation need an explicit later-phase contract; these model writes do not silently support them. The future payroll calculator must implement reviewed attendance credit, proration, statutory rules, segment amounts and rounding before supplying a snapshot for approval. This phase validates persistence, references, evidence, lifecycle and settlement limits; it does not activate automatic payroll calculations or statutory rates.

`EmployeePayment.cashMovement` can describe a reviewed manual voucher or a future finance adapter reference. **Only manual vouchers are currently accepted by the write validator.** Expense, wallet and bank-provider references fail closed until an adapter can prove company ownership and exactly-once movement identity. Existing booking-bound PaymentHistory, shared Expense/Wallet/WalletTransaction, account collections and transactions are untouched. No finance cash movement is created by an EmployeePayment insert.

Native MongoDB collection calls bypass Mongoose validation/hooks. Keep them restricted to reviewed internal lock/index tooling and deployment identities. Future commands must supply the correct complete HR permission set, use explicit safe DTOs and company-scoped reads, and implement approval workflow authorization; model hooks do not replace endpoint authorization. Database access roles must prevent unreviewed native financial writes.

## Safe index deployment — explicit, opt-in and additive

`src/config/hrIndexes.js` now declares 23 employee-model indexes plus the nine existing foundation indexes. Models register these definitions locally with automatic DDL disabled. `HR_ALL_INDEXES` is the combined set; foundation-only planning remains the default for compatibility. The later company-wide `payrollRuns` index remains future metadata, not a collection created by this phase.

1. Review collection ownership, schema compatibility, database name, replica-set transaction support, backup/restore readiness and privileges in staging. Keep business write endpoints disabled while deploying constraints. Export a database backup using the normal operational process. These scripts never modify/delete records to repair a conflict.
2. Preview offline, without loading credentials or connecting:

   ```powershell
   node scripts/plan-hr-indexes.mjs --scope=all
   ```

3. After an operator explicitly selects the intended connection, inspect metadata and run read-only duplicate checks against an exact database name. Save the complete output bytes to a protected review artifact outside public assets:

   ```powershell
   node scripts/plan-hr-indexes.mjs --scope=all --inspect --preflight --database=EXACT_DATABASE > hr-model-index-plan.json
   Get-FileHash -LiteralPath .\hr-model-index-plan.json -Algorithm SHA256
   ```

   The URI's actual database must equal the supplied name. Duplicate checks cover every unique key/partial filter, return only capped conflict-group counts, and fail on errors/timeouts. Existing index options are compared, including uniqueness, ordered keys, partial filters, collation, TTL, sparse and hidden options. Review scans on staging first and schedule production scans/builds during a suitable operational window; large existing collections may need a separately reviewed operational plan.

4. Stop if any duplicate count is nonzero, a definition conflicts, collection ownership is uncertain, or a scan fails. Investigate and prepare a separate reviewed data-repair plan; do not delete duplicates or weaken a unique index. Obtain owner review of the exact plan, target and hash. Online plans and apply actions were **not** run during implementation.
5. Only the deployment operator, after review, may run the explicit apply command:

   ```powershell
   node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=EXACT_DATABASE --review-reference=APPROVED_REVIEW --plan=hr-model-index-plan.json --sha256=REVIEWED_SHA256
   ```

   Apply verifies the exact artifact hash, target, source definitions and clean reviewed preflight, then rechecks duplicate counts and current index metadata. It creates only missing named indexes. Equivalent installed indexes are preserved. It never drops/replaces indexes, calls `syncIndexes`, rewrites documents, or runs at server startup. A partial build failure leaves writes gated; inspect again and review the additive continuation.
6. Verify all required definitions are present and transaction tests pass before enabling later-phase commands. Every new-model mutation checks all required constraints, once per operation attempt, and fails with 503 if verification is missing/unavailable. A removed constraint is detected on the next operation. Foundation-only context/operations retain their original gate and do not advertise employee/payroll features as active.

Validation is limited to offline schema/contracts and disposable local replica-set fixtures, including actual unique indexes, company links, revisions, transaction rollback, concurrent salary payments, exact settlement arithmetic and missing/dropped constraints. No production performance test or frontend change is part of this request.

Validation commands:

Result: 17 schema/contract/RBAC registry tests, eight employee replica-set tests and nine existing HR foundation tests passed (34 total, including parent tests). Offline index planning reported 32 required indexes and `appliesIndexes: false`.

```powershell
node --test --test-isolation=none tests/employee-models.test.mjs tests/hr-contracts.test.mjs tests/rbac-permission-registry.test.mjs
node --test --test-concurrency=1 tests/employee-models-integration.test.mjs tests/hr-foundation.test.mjs
```
