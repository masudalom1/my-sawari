# Phase 05: employee profile API additions

The profile and form reuse Phase 03 authentication, company resolution, upload
infrastructure, version checks, operation receipts and audit transactions.

## Read employee profile data

`GET /api/v1/employees/:id/profile-data?section=summary&period=2026-12`

All requests require `employees.view` and the current verified company scope.
No company identifiers are accepted from the caller. Supported sections:

| Section | Additional permission | Response |
| --- | --- | --- |
| summary | Each metric checks its own view grant | `{ metrics, period, asOfDate }` |
| attendance | `attendance.view` | Daily records for the month |
| salary | `compensation.view` | Salary revisions, components and draft/approval status |
| payroll | `payroll.view` | Monthly financial and attendance snapshot totals |
| advances | `advances.view` | Requests, approvals and derived settlements |
| adjustments | `payrollAdjustments.view` | Adjustments for the month and their approval status |
| payments | `employeePayments.view` | Confirmed payments and reversal references |

History returns `{ items, period, next }`. `limit` defaults to 25, maximum 50;
send `next.before` and `next.beforeId` together for older records. Period defaults
to the company's current local month. Salary, payroll, advance and payment
histories span all periods; attendance and adjustments filter the selected month.
Summary rejects pagination. Unknown parameters, tenant selectors, invalid periods
and malformed cursors are rejected.

Reads use one MongoDB snapshot transaction, company + employee predicates,
explicit projections and five-second database query limits. History balances use
batched aggregations rather than per-row settlement lookups. Monetary aggregate
intermediates use Decimal128 and convert only to checked integer paise. Redis is
not used for these private profile reads. Responses remain private/no-store.

Only approved attendance contributes to presence/absence totals. Missing days are
not inferred as absent. Incentive/bonus and penalty/deduction metrics use approved
adjustments for the selected month. Monthly salary uses the effective approved
structure as of the earlier of month end and today. Net payable uses an approved
or posted payroll snapshot; due exists only after posting. Salary payments and
due require both `payroll.view` and `employeePayments.view`. Missing payroll
returns null amounts. Advance balances derive from confirmed disbursements,
repayments, reversals and posted payroll recoveries. No independent financial
totals or additional finance transactions are persisted.

## Optional salary input on employee saves

Existing `POST /employees` and `PATCH /employees/:id` accept an optional
`salaryDraft: { monthlyAmountPaise, effectiveFrom, revisionReason }`. It requires
`compensation.view` and `compensation.create` in addition to the normal employee
write grants. Amount must be a nonnegative safe integer; dates and reason are
validated. No caller-supplied approval, revision or status fields are accepted.

The employee and one proratable monthly earning draft save in a single existing
HR transaction and operation receipt. It extends the latest approved revision,
or updates that author's existing next draft. Another draft author and rejected
revision slots require review instead of silent replacement. Effective dates
must follow approved revision history, start on/after joining and avoid finalized
payroll periods. Approved structures and the employee's approved salary pointer
are unchanged. The existing separate-approver rules still apply.

Employee-code uniqueness uses the existing company/code unique index. A duplicate
race returns `409` with `code: EMPLOYEE_CODE_EXISTS`, without exposing the
conflicting employee. Other idempotency/version protections remain intact.

## Deployment

No new collections, indexes or production migrations are introduced. Retain the
reviewed Phase 02 additive index deployment process; never call syncIndexes or
apply DDL on startup. A transaction-capable MongoDB replica set, reviewed company
bindings and existing private upload/bank encryption configuration are required.
No production data or environment values were modified during implementation.

Phase 05 adds profile reads and salary drafts only. It does not expose generic
financial commands, approve salary, calculate/post payroll, process payments or
duplicate wallet/expense transactions. Photo/document uploads continue through
the authenticated Cloudinary storage and grant-checked download proxies.

Validation: employee API integration tests, profile read tests against posted
payroll/reversal/recovery fixtures, employee contracts and frontend component
tests. All database fixtures use disposable MongoDB replica sets.
