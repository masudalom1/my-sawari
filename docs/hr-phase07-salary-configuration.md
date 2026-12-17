# Phase 07: salary structures and company payroll configuration

Implemented configuration, dated salary revisions and a read-only salary estimate. Payroll runs, posting, settlement, cash movements, statutory filings and overtime payments remain later-phase workflows. No production database records or indexes are modified by this change.

## Data and compatibility

- `EmployeeSalaryStructure` remains the single source of monthly salary components; base, allowance, other earning and approved fixed deduction categories are explicit. Amounts are integer paise. There is one base component, unique component codes, explicit attendance proration, optional employee monthly payment terms, overtime eligibility and employee statutory applicability.
- New full revisions use `contractVersion: 2`. The employee form's existing one-component `salaryDraft` shortcut remains a legacy draft; its author upgrades it in Salary Structure before it can be approved through the new API. The shortcut cannot overwrite a configured multi-component draft.
- New `EmployeePayrollSettings` use `configurationVersion: 2` and `configuration.policyVersion: 2`. Version 1 documents and historical payroll snapshots remain readable and valid under their original contract. A new reviewed policy/revision is required to use the Phase 07 estimate; legacy records are never rewritten in place.
- Approved and rejected history is immutable. Only the draft author edits a draft. One open draft per company/settings or company/employee is enforced under the existing company transaction fence. Approval and rejection require a different authorized user and a review reference.
- Revision numbers increase over **all** revisions, including rejected proposals. `supersedes` identifies the latest approved revision, so rejection does not strand a unique revision slot. Approved effective dates increase strictly; settings start on the first of a month. Salary revisions take effect within employment dates. Existing version 1 effective dates are preserved.
- Salary/settings approvals cannot affect an approved or posted payroll month. Approvals mark affected **draft** payrolls `calculationInvalidation: { reason: salary_changed | settings_changed, at, operationId }` and increment their versions atomically. Their saved calculation evidence and amounts remain untouched. Existing stale-draft approval/posting guards still apply.

## APIs

All paths have `/api/v1` prefix and verified company scope. No endpoint accepts a caller-selected company. Responses use `{ success: true, data }`. Reads are `private, no-store`; no salary/rate payload goes into Redis or general user APIs.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/payroll-settings` | Effective policy and paginated revision history |
| POST | `/payroll-settings` | Create a complete reviewed-policy draft |
| PATCH | `/payroll-settings/:settingsId` | Replace editable draft configuration |
| POST | `/payroll-settings/:settingsId/approve` or `/reject` | Separate review |
| GET | `/employees/:id/salary-structures` | Effective employee salary and revision history |
| POST | `/employees/:id/salary-structures` | New salary draft |
| PATCH | `/employees/:id/salary-structures/:salaryId` | Replace an author's draft |
| POST | `/employees/:id/salary-structures/:salaryId/approve` or `/reject` | Separate compensation review |
| GET | `/employees/:id/salary-preview?period=YYYY-MM` | Salary estimate from approved evidence; creates no payroll |

History queries: optional `limit` 1–50 (default 20), `beforeRevision` keyset cursor and `effectiveOn=YYYY-MM-DD` (default company-local today). Payload returns `items`, `effective`, `effectiveOn`, `next`; settings additionally return readiness and the verified company timezone. Object IDs, versions, actors and review metadata are included only behind the relevant salary/settings view permission.

Draft salary body:

```json
{
  "effectiveFrom": "2027-01-16",
  "revisionReason": "Reviewed increment",
  "components": [
    { "code": "BASIC", "label": "Monthly base salary", "category": "base", "type": "earning", "monthlyAmountPaise": 4500000, "proratable": true }
  ],
  "paymentCycle": "company",
  "overtimeEligible": false,
  "applicableStatutoryCodes": []
}
```

`paymentCycle: monthly` requires a `paymentDue` with integer `dayOfMonth` 1–31, `monthOffset` 0/1 and `nonWorkingDayRule: calendar_day | preceding_working_day`. Company terms omit employee `paymentDue`. Payment cycle is monthly in this phase. Statutory codes cannot be duplicated as manual salary component codes.

Settings body: `{ effectiveFrom, changeReason, configuration }`. The strict configuration schema defines the complete contract in `src/models/employeePayrollSettings.model.js`; the form submits it explicitly, including holiday calendar (at most 60 dates), workweek, leave eligibility, half-day rule, proration, divisor, rounding, recovery consent/cap/carry-forward and approval references. The API rejects incomplete configuration, string monetary values, unknown fields, fractions and unsafe integers.

All mutations require `Idempotency-Key` (16–100 allowed characters); update/approve/reject also require strong `If-Match: "<version>"`. Review body: `{ "approvalReference": "review reference" }`. Receipts contain safe references only. Namespace is `salary.create|update|approve|reject` or `payrollSettings.create|update|approve|reject`; uncertain outcomes are reconciled through the existing `/hr/operations/:namespace/:key`. A changed body cannot reuse a committed key. Expected-version reservation, reference/tenant checks, model validation, revision invalidation, operation receipt and audit event share one MongoDB transaction. No external side effect occurs in a retryable transaction callback.

Salary events are attached to the employee's activity history with `salaryStructure` safe metadata. Settings events are company-scoped audit records. Arbitrary before/after bank or private values are never logged.

## Permission matrix

| Capability | Exact grants, all required |
| --- | --- |
| Salary history | `employees.view`, `compensation.view` |
| Salary draft create/edit | above plus `compensation.create` |
| Salary approve/reject | salary history plus `compensation.approve`, separate actor |
| Salary estimate | salary history plus `attendance.view` |
| Settings history | `payrollSettings.view` |
| Settings draft create/edit | settings history plus `payrollSettings.edit` |
| Settings approve/reject | settings history plus `payrollSettings.edit`, `payroll.approve`, separate actor |

These are existing registered `page.<module>.<action>` permissions. No new job-role shortcut or automatic ordinary-role grant is introduced. Receipt reads recheck the original command's exact grants. All writes recheck the user and company binding inside the transaction.

## Calculation policy

`shared/salaryCalculation.mjs` is the pure, versioned salary calculation service used by the estimate API. It selects the approved company policy effective on month start and every approved salary revision applicable during the month. It uses a MongoDB snapshot read and approved, closed attendance. Missing/unapproved attendance produces blockers and **null calculated amounts**, never automatic absence. Only dates within inclusive joining/leaving boundaries are counted.

Each component in each effective salary segment is calculated with BigInt rational arithmetic, then rounded at the configured segment/component boundary. Policies choose half-up, half-to-even or floor, to a paise or rupee. Amounts exceeding the exact integer range fail closed.

Let `M` be actual calendar days, `D` the selected divisor, `E` eligible calendar days in a segment, `U` approved payable units in basis points and `L` approved unpaid units in basis points:

- **Actual calendar days:** component × `U / (M × 10000)`.
- **Scheduled working days:** `D` excludes the approved company weekly offs and holiday dates. Only scheduled dates contribute units: component × `U / (D × 10000)`. A zero working-day divisor blocks calculation.
- **Fixed divisor:** component × `max(0, E/M − L/(D × 10000))`. A fully employed, fully payable month pays one monthly amount regardless of month length. Joining/leaving and revision shares use actual calendar proportions; the company-confirmed divisor applies to unpaid attendance exactly once. No universal 26/30 default is supplied.
- **Components not prorated for attendance:** component × `E/M`; employment and revision boundaries still split them once, so an increment never duplicates a monthly allowance.

Attendance/work-calendar disagreements require review. Paid leave needs an approved eligible type. If the remaining half day uses approved leave, its eligible leave type must accompany the approved attendance; otherwise calculation blocks. Holiday/workweek settings affect attendance scheduling summaries without inventing authoritative daily records. Off days still need an approved attendance record for the monthly estimate.

Due dates clamp the configured day to that month's last date and optionally move backward using the approved work calendar. The last applicable salary segment supplies employee payment terms, otherwise company terms apply. A due date shifted before the payroll month is blocked, matching existing payroll model constraints.

The estimate returns source revisions, segment dates, component ratios, due date and reviewed statutory lines. It excludes adjustments, recovery allocation, overtime amounts and payments; `salaryAfterStatutoryPaise` is an estimate of salary after configured salary/statutory deductions, not a posted payroll liability. Later payroll processing must consume this service, preserve its source/rounding evidence, validate the complete payroll snapshot and implement recovery/adjustment/payment workflows before exposing approval/posting APIs. `financialWritesEnabled` remains false.

## Statutory review

PF, ESI, professional tax, TDS and other obligations each require an explicit company applicability decision, a company confirmation and a review reference. Applicable obligations also require a versioned reviewed rule. **No statutory rates, legal thresholds or jurisdictional defaults are supplied.** The salary approver confirms employee applicability against the effective reviewed company policy.

Supported explicit company inputs are a fixed monthly amount (optional employment proration), a percentage in integer basis points of named calculated earning components (optional monthly cap), or `external_reviewed`. Complex employee/month obligations use external review. They block a numeric salary estimate pending a later approved employee/month input workflow; the service never substitutes zero. Changing applicability mid-month also requires review rather than applying a whole-month assumption.

The rules express company-confirmed calculations; they do not certify that a chosen rate or formula satisfies law. Company payroll reviewers must verify the applicable obligations and use external review for unsupported assessment rules before enabling automatic calculation.

## Timezone, performance and rollout

The policy includes an IANA payroll timezone. Approval requires it to match the verified company attendance timezone, which defaults to Asia/Kolkata in the existing Company model. A different timezone may be drafted but cannot become effective through this route. Changing company timezone needs a separately reviewed migration that preserves existing local attendance dates; this phase never rewrites historical dates or changes company scope implicitly.

Salary/settings history uses existing company/revision and partial approved/effective indexes, keyset pagination and bounded projections. A preview reads one employee, one effective policy, at most 31 salary changes and 31 daily records. It requires the reviewed employee model constraints. Sensitive reads bypass Redis. Frontend queries use existing company/permission scopes, zero retention, cancellation and targeted HR topic invalidation. The salary editor loads only when its tab opens. No wallet/Expenses/Team Expenses/payment adapter is invoked.

Phase 07 adds **no index definitions**, collections or DDL. The existing reviewed 40-index manifest remains authoritative:

1. Run `node scripts/plan-hr-indexes.mjs --scope=all` offline; it loads no production credentials or connection.
2. Have the database operator inspect and preflight the exact named database using the existing documented Phase 02/06 tools. Resolve any duplicate company/employee revision, approved effective date, attendance day or payroll month records through a separate reviewed data plan; do not auto-delete them.
3. If indexes are missing, review the generated scoped plan/digest, sizes and deployment window, then use the existing explicit reviewed apply workflow. Never call `syncIndexes`, drop/rebuild all indexes or enable automatic Mongoose DDL.
4. Deploy the compatible backend to all instances before enabling authors to save new contracts in the UI. Verify reviewed company bindings, replica-set transactions and two appropriately authorized users. Then approve the first company policy and employee revisions.
5. Preserve version 1 history. Do not roll back to older writers while version 2 policies are active; withdraw relevant HR write grants during any compatibility rollback and review the data contract first.

Validation covers exact proration/rounding, leap years, effective segments, statutory confirmation, attendance blockers, tenant isolation, fresh grants, idempotency, self-approval denial, stale versions, rejected history, draft invalidation, legacy compatibility, uncertain frontend saves and the actual Next production build. Tests use synthetic policies and disposable MongoDB replica sets.
