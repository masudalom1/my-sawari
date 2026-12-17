# Phase 10: authoritative employee payroll calculation

## Scope and entry points

`shared/payrollCalculation.mjs` is the deterministic payroll engine (`employee-payroll-v1`). It accepts an explicit company/employee/month source snapshot and company-local review date. It performs no I/O and reads no clock. `src/services/payrollCalculation.service.js` collects scoped approved sources in a MongoDB snapshot, materializes draft evidence, verifies frozen calculations and refreshes affected drafts. The existing salary policy calculator and advance allocator supply their respective parts of this engine; the old salary-only preview remains explicitly a salary estimate.

The current dashboard uses the real payroll APIs at `/employees/payroll` and the employee profile's Payroll History tab. The browser displays backend amounts and explanations. It sends employee/month identifiers and concurrency versions, never calculated financial totals. Existing themes, employee controls, company context, permission gates and query infrastructure are reused.

Phase 10 creates calculation drafts and reviewed external statutory inputs. General payroll approval/posting commands, batch payroll runs, salary disbursement screens, PDF salary slips and report exports remain subsequent workflows. Their backend integration points are ready: `validateEnginePayrollWrite`, `frozenPayrollCalculation`, `payrollSlipData`, `payrollReportData` and the salary-payment model guard all use the same engine or verified snapshot. This phase does not create expenses, wallet movements or salary payments.

## Exact calculation rules

- All monetary inputs, lines and successful payment facts use safe integer paise. Ratios, percentages, rounding and intermediate sums use `BigInt`; database cash aggregation uses Decimal128 before exact integer conversion. Unsupported ranges require review. The frontend formats paise with integer division and preserves every paise even at the supported maximum.
- The effective approved company policy determines timezone, work calendar, paid leave eligibility, half-day treatment, divisor, proration, rounding, recovery and deduction limits. No statutory rate or fixed 26/30-day divisor is assumed.
- The divisor is the month's actual calendar days, approved scheduled working days, or the company's fixed divisor. Daily rate is retained as an exact numerator/denominator, rather than a prematurely rounded currency amount.
- Approved salary revisions divide the employed portion of the month into effective-date segments. Dates before joining or after leaving do not incur absence. Calendar/working-day policies pay approved eligible units divided by the configured divisor. Fixed-divisor policy first prorates employment/revision segments by actual calendar days, then subtracts approved unpaid units once at the fixed daily rate. Non-attendance-proratable components use calendar employment/revision proration.
- Each segment/component is rounded once with the approved increment and `half_up`, `half_even` or `floor` policy. Statutory rules apply their configured rounding/cap. Exact approved adjustment and payment amounts are not rounded again. A final total is the sum of these authoritative lines.
- Approved weekly offs and holidays inferred from the company calendar are paid according to the selected divisor. Paid leave needs an eligible approved leave type. Explicit pending, rejected, incomplete-clock or missing scheduled attendance blocks readiness; missing days never become absence automatically. Calendar/attendance conflicts require review.
- Earned salary already includes the eligible unpaid absence reduction. The itemized absence amount explains that reduction; it is not another deduction line. Fixed allowances and other salary earnings come from their approved component/proration terms.
- Only approved, eligible employee/month incentives, bonuses, overtime and authorized deductions are included, once per source ID. Existing eligibility, reversal and lawful deduction-policy checks still apply. Recorded eligible overtime needs a separately approved monetary amount; the engine invents no overtime rate.
- Statutory applicability comes from the approved salary structures and company-confirmed obligations. Fixed monthly and percentage rules use only company-reviewed amounts, explicit earning codes, version references and optional caps. Percentage bases can explicitly include approved variable earning codes. An applicability change between salary segments requires review rather than silently extending an obligation over the month. `external_reviewed` rules require a separately approved employee/month assessment matching the effective rule version; zero can be explicitly approved. No PF, ESI, professional tax or TDS rates are supplied by this phase.
- Statutory lines, salary-component deductions, negative adjustments and advance recoveries share the reviewed company deduction capacity. Advance allocation also respects consent, start month, installment/one-time terms, salary capacity, priority, actual disbursement, posted recovery and approved payroll reservations. Multiple advances share the remaining capacity. A draft/preview consumes no debt. Deferred recovery remains attached to the original advance; it does not become another payment or silently recover the full principal each month.
- Gross earnings, total deductions and net payable are derived from the stored itemized arrays by `shared/payrollMoney.mjs`; there are no independent persisted totals. When deductions exceed earnings, the signed net and full `deductionDeficitPaise` remain visible in a review draft. Missing/unreviewed sources yield unknown totals. Both cases disallow approval and disbursement; `disbursementAmountPaise` is zero. An extreme fixed-divisor negative earned component also requires review.

`breakdown` identifies every source, period, earning/deduction sign, exact amount, salary ratio, unpaid absence already included, statutory basis/rate/cap or reviewed assessment reference, and scheduled recovery. `blockers` explains unresolved evidence or policy. No deficit is silently discarded or automatically turned into employee debt.

## Settlement and prior unpaid salary

Salary cash remains authoritative in immutable `EmployeePayment` transactions, scoped to the original payroll. Successful confirmed payments and their linked reversals determine `paidAmountPaise`. Posted payroll due is `max(net - paid, 0)`; overpayment is `max(paid - net, 0)` and the signed balance is retained separately. New salary payments validate the verified frozen net and current ledger balance inside the existing serialized HR transaction and cannot exceed remaining due.

`employeeSalaryOutstanding` totals outstanding balances across original posted payroll IDs without adding previous dues to this month's earnings. An overpayment in one month does not automatically offset another month's due. Original-period balances are paginated; the aggregate remains across all matched posted periods. A bounded history above 1,000 periods requires an archival report rather than an unbounded scan. The authorized employee profile receives the same outstanding/overpayment metrics.

## Snapshots, invalidation and transaction boundaries

Each new payroll stores private `calculationInputs` (`select: false`), a canonical SHA-256 `sourceHash`, engine version, source readiness, review errors and itemized salary/attendance/adjustment/statutory/recovery evidence. It stores no bank account, identity document URL, address or DOB in the engine snapshot. Penalty eligibility is checked internally; only the eligibility result enters calculation facts. General user APIs do not expose this data.

Before saving, approving, posting or validating a salary payment, the applicable model boundary replays the engine and compares the calculated evidence with the snapshot. Approval additionally compares current sources and checks recovery availability. An already approved/posted record replays its original source snapshot, preserving its historical salary and policies. Tampered amounts or evidence fail verification. An engine-managed record cannot downgrade to the legacy contract.

Relevant employee, attendance, approved salary/settings, adjustment, advance cash/recovery, statutory assessment and payroll reservation changes mark affected engine drafts durably stale in the same HR transaction. The existing command then recalculates up to 20 queued drafts and appends safe audit events in that transaction. Larger changes leave additional drafts explicitly invalidated; draft list/detail/preview/profile reads automatically calculate against current sources without writing during GET. Explicit recalculation materializes their new snapshots before finalization. Salary cash settlement is read live and does not trigger formula recalculation.

Approved or posted payroll is never silently recalculated from later sources. Existing finalized-period correction guards remain active. Read snapshots and writes use primary MongoDB snapshot transactions; HR writes retain fresh company binding/RBAC checks, optimistic versions, scoped idempotency receipts, audit logs and existing write serialization. Source collection queries are sequential within a session. No Cloudinary or cash side effect occurs inside a retried calculation.

Legacy finalized payroll keeps its original recorded lines and is labeled `legacySnapshot`; the engine does not invent historical attendance explanations. Legacy drafts need explicit recalculation/adoption into current reviewed settings. No bulk migration, inferred authorization, historical rewrite or production record change runs automatically. Deployments must retain replay support for every enabled engine version before introducing a later version.

## API contracts and permissions

All routes use `/api/v1/payroll`, existing JWT authentication, verified company scope and `page.payroll.view`. Private responses are `private, no-store`; no Redis/shared persistent financial cache is introduced. The browser uses existing short-lived company/grant-scoped query state and mutation invalidation. The company cannot be selected in payloads.

| Method | Route | Additional grant and contract |
| --- | --- | --- |
| GET | `/` | List: optional `employeeId`, `period`, `status`, `page`, `limit` (max 25); compact totals and readiness |
| GET | `/meta?q=...` | Minimal name/code prefix search, max 25 identities; company date/timezone |
| GET | `/preview?employeeId=...&period=YYYY-MM` | `page.payroll.calculate`; current draft calculation, or frozen result for a finalized period |
| POST | `/drafts` | `page.payroll.calculate`; body `{ "employeeId": "...", "period": "YYYY-MM" }` |
| POST | `/:id/recalculate` | `page.payroll.calculate`; empty JSON body, draft only |
| GET | `/:id` or `/:id/breakdown` | Verified calculation and itemized explanation |
| GET | `/outstanding?employeeId=...&page=1&limit=25` | `page.employeePayments.view`; original-period settlement and aggregate outstanding/overpayment |
| GET | `/statutory-assessments?employeeId=...&period=...` | Optional `code`, `beforeRevision` with code, `limit` (max 50); immutable review history |
| POST | `/statutory-assessments` | `page.payroll.calculate`; create the reviewed input draft described below |
| POST | `/statutory-assessments/:assessmentId/approve` or `/reject` | `page.payroll.approve`; independent reviewer, body `{ "approvalReference": "..." }` |

All POSTs require a stable `Idempotency-Key` (16–100 letters/digits/underscore/dash). Existing-record POSTs also require `If-Match: "VERSION"`. Commands return the existing HR operation receipt. Receipt namespaces are `payroll.calculate`, `payroll.recalculate`, and `payrollStatutory.create|approve|reject`, read through `/api/v1/hr/operations/NAMESPACE/KEY` with fresh access checks. Retry an uncertain outcome with the original key/body/version. Writes are rate limited per actor. Duplicate company/employee/month payroll is rejected.

External statutory assessment creation body:

```json
{
  "employeeId": "EMPLOYEE_OBJECT_ID",
  "period": "2027-01",
  "code": "TDS",
  "amountPaise": 0,
  "reason": "Documented company-reviewed monthly assessment",
  "evidenceReference": "Restricted assessment evidence reference",
  "ruleVersionReference": "EXACT_EFFECTIVE_COMPANY_RULE_VERSION"
}
```

The example amount is illustrative and sets no default obligation. The code must be enabled as `external_reviewed` for this employee and effective settings. An assessment records the settings ID, revision, prior approved assessment, author and separate reviewer. Approved/rejected records are immutable; a later correction creates a new revision linked to the prior approved one. One open draft per company/employee/month/code is allowed. Frozen payroll prevents retrospective assessment changes. The read-only statutory history and these APIs support the input review workflow; a dedicated assessment UI is not part of this phase.

Salary payment facts appear in payroll responses only with `page.employeePayments.view`. Payroll access remains distinct from employment role, salary authoring, attendance editing, banking and identity-document permissions. An access revocation removes previously displayed calculations and open forms.

## Bounds and operational behavior

Per employee/month the collector bounds salary changes and daily attendance to the month's days, approved adjustments to 100 and advance histories to 500. More than 100 allocated recovery lines require a reviewed allocation; the engine reports unknown totals rather than returning an apparently ready result that cannot fit its snapshot. Excess history blocks readiness. Queries use company/employee/month/status indexes and explicit projections; lists are at most 25 records and details are lazy. No browser formula, unbounded company-wide eager recalculation, automatic money movement, shared financial cache or startup DDL was added.

## Safe index deployment

No production connection, record migration or index application was performed for this phase. Auto-create/auto-index remain disabled. The offline manifest now contains **49** definitions, including these three additive definitions:

| Collection | Name | Purpose |
| --- | --- | --- |
| `employeeStatutoryAssessments` | `hr_statutory_revision_unique` | Unique company / employee / month / code / revision; revision history |
| `employeeStatutoryAssessments` | `hr_statutory_draft_unique` | Unique company / employee / month / code where status is draft |
| `employeePayrolls` | `hr_payroll_engine_drafts` | Company / calculation version / status / invalidation reason / period |

New engine and statutory-input writes fail closed until required constraints are verified. Existing unrelated HR commands keep their prior constraint sets.

1. Run offline `node scripts/plan-hr-indexes.mjs --scope=all`. This loads no credentials, connects to no database and reports `appliesIndexes: false`.
2. An operator verifies the target database and runs `node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=VERIFIED_DATABASE_NAME`. Preserve the exact UTF-8 output. Review duplicate preflight, name conflicts, capacity and the deployment window. Resolve existing-data conflicts through a separately reviewed process; do not delete or reclassify records automatically.
3. After reviewing that concrete plan, use `node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=VERIFIED_DATABASE_NAME --review-reference=REVIEW_REFERENCE --plan=REVIEWED_PLAN_FILE --sha256=REVIEWED_FILE_SHA256`. The script rechecks the reviewed target/plan and creates only approved missing definitions. Never run `syncIndexes`, drop existing indexes or use a blanket rebuild.
4. Deploy compatible backend readers/writers before enabling UI/write grants. Review effective company settings and statutory obligations with independent authorized users. Exercise preview/review-draft behavior before any future payroll approval/payment rollout. Disable calculation/input write grants before a reviewed rollback; do not mix legacy writers with engine-managed payroll.

## Verification

Tests use disposable MongoDB replica sets, fake test credentials and the existing scoped JWT/RBAC helpers. Pure cases cover deterministic replay, exact rounding, all divisor methods, employment/revision segments, paid calendar days, incomplete attendance, statutory rules and assessments, variable earnings, multiple advances, retained deficits, overflow and overpayments. API cases cover index gates, company isolation, live source recalculation, independent assessment review, snapshot tampering, approval/payment model boundaries, partial payments and original-period balances. Frontend cases cover server-only amounts, exact formatting, read/write grants, lazy explanations, receipts and access revocation.

Validation completed: the broad backend run passed 95 of 97 checks; its sole failing attendance read also failed its containing suite. That entire attendance suite then passed all seven checks in isolation. The final pure payroll/salary run passed 19 checks, including the additional recovery-capacity case, bringing the verified backend coverage to 98 distinct checks across these runs. All 53 employee/frontend scope/cache checks passed. The final isolated Next production build passed compilation, TypeScript and generation of all 39 static pages plus dynamic employee routes. Thirteen backend files passed syntax checks. The offline index plan reported 49 definitions and `appliesIndexes: false`. No production data or indexes were changed.
