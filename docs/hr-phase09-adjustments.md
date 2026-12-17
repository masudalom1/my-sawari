# Phase 09: employee incentives, bonuses and approved deductions

The company-scoped module is available at `/employees/adjustments` and in the employee profile's Incentives & Penalties tab. It uses existing JWT authentication, verified company bindings, configurable `payrollAdjustments` RBAC, exact integer paise, HR operation receipts, audited MongoDB transactions, existing private upload infrastructure and the current dashboard shell. It creates no cash payment, expense, booking charge or wallet entry.

## Record and lifecycle

`EmployeeAdjustment` retains its existing collection and legacy fields. New records have `contractVersion: 2`, `adjustmentType`, accounting `kind`, a generated type code, employee/company, amount, applicable payroll period, local adjustment date, reason, description, supporting evidence reference, company policy reference, actor name snapshots and review evidence. The eight types are performance/sales/booking incentive, attendance bonus, overtime, other bonus, authorized penalty and authorized deduction. No incentive, overtime or penalty is generated automatically from bookings, vehicles, attendance or customer losses. Overtime approval requires an effective approved salary structure with overtime eligibility; the amount is separately reviewed rather than an invented rate.

Creation atomically moves a validated draft to **pending**. The author can edit pending terms and attach one private supporting file. The employee identity stays fixed. An independent authorized reviewer approves or rejects; self-approval is prohibited. Rejected and cancelled history is immutable. Approved monetary terms cannot be edited.

An independent authorized reviewer may **withdraw** a pending or unused approved entry with a reason and withdrawal authorization reference. An approved/posted payroll reference prevents withdrawal. An already posted entry instead requires a **full reversal** in a later payroll period, with new evidence/reason/policy and independent approval. The original entry and payroll snapshot remain unchanged. Reversals preserve original type, employee and amount, invert the payroll sign and link `reversesAdjustmentId`. A reversal of earnings is itself a deduction and requires lawful deduction authorization. A refund of a deduction is an earning. Reversals of reversals and multiple approved reversals are blocked. Pending reversals can be edited; their original identity, type and amount remain fixed. Rejected reversal requests stay in history and may be replaced by a new request. An approved reversal must be resolved before its original payroll can be voided.

Approval status is stored; **payroll application status is derived** from live, scoped payroll references: `not_applied`, `draft`, `reserved` (approved payroll) or `applied` (posted payroll). There is no separately writable applied flag or balance. Voided payroll does not consume the adjustment. The employee/month unique payroll constraint, unique line IDs, exact amount/type/sign comparisons, same-month/employee eligibility checks, transaction serialization and duplicate-reference checks prevent repeated application.

## Deduction guardrails

The existing short lawful policy reference alone does not enable deductions. A separately approved, effective company payroll settings revision must include optional `configuration.deductionPolicy`:

```json
{
  "companyConfirmed": true,
  "jurisdiction": "Company-reviewed jurisdiction",
  "legalReviewReference": "Company legal review reference",
  "wageBaseCodes": ["COMPANY_REVIEWED_SALARY_CODE"],
  "maxTotalDeductionBps": 0,
  "maxFineBps": 0,
  "rules": []
}
```

The zeros above illustrate a disabled recovery cap, **not a recommended or default policy**. The UI supplies no deduction limits or rule amounts. The company must confirm the actual lawful jurisdiction, wage basis, limits, approved acts/notices and authority. A rule contains a unique uppercase `code`, `kind` (`penalty` or `deduction`), label, `legalBasis`, `authorizationReference`, positive `maxPerAdjustmentPaise` and `maxPerPeriodPaise`. At most 20 rules are supported. Applicable limits can be narrower than the technical ceilings.

Every negative adjustment additionally requires `deductionAuthorization` with the selected `policyCode`, individual authorization reference, employee notice reference, reviewed employee response reference and `lawfulConfirmed: true`. The reviewer rechecks the policy effective on the first of the applicable month. Payroll finalization checks it again. Per-entry and combined per-rule period amounts are enforced. All salary component deductions, negative adjustments and advance recoveries share the configured total limit against explicitly reviewed earning component codes. Every configured base code must be present; bonuses cannot inflate the denominator. No amount is silently truncated or carried to another month; exceeding a limit blocks calculation/finalization for review.

Conservative technical ceilings are 50% combined deductions and 3% fines; they do not determine that a deduction is legally permitted. Penalties also require an incident date, verified employee DOB establishing age at least 15 and recovery within 90 days of the incident. Missing eligibility evidence blocks approval/finalization. Company/legal review remains necessary for permitted acts, government approvals/notices, procedural requirements, wage definitions, local rules and individual circumstances. Sources for these safety ceilings and process requirements: [Ministry of Labour, Code on Wages 2019, sections 18, 19 and 21](https://www.labour.gov.in/static/uploads/2025/06/c328da14bbb15fc4ad571dc33e7a4ab3.pdf), [India Code official text](https://www.indiacode.nic.in/bitstream/123456789/15793/1/aA2019-29.pdf). No PF, ESI, tax or overtime rates are introduced.

## API contract

All routes have prefix `/api/v1/employee-adjustments`. All reads require `page.payrollAdjustments.view` and return `Cache-Control: private, no-store`. Clients cannot select a company, creator, approver, application flag or payroll reference.

| Method | Path | Additional permission / purpose |
| --- | --- | --- |
| GET | `/` | Compact list, derived application states, totals and pagination |
| GET | `/meta?q=...&month=...` | At most 25 minimal employee identities and effective policy/rule choices |
| GET | `/:id` | Detail, up to 50 safe audit events, up to 20 linked reversal requests |
| POST | `/` | `payrollAdjustments.create`: create pending request |
| PATCH | `/:id` | `payrollAdjustments.create`: author edits pending request |
| POST | `/:id/approve` | `payrollAdjustments.approve`: independent approval |
| POST | `/:id/reject` | `payrollAdjustments.approve`: independent rejection |
| POST | `/:id/withdraw` | `payrollAdjustments.approve`: documented independent withdrawal |
| POST | `/:id/reverse` | `payrollAdjustments.create`: full later-period reversal request |
| POST | `/:id/evidence` | `payrollAdjustments.create`: author's private evidence upload |
| GET | `/:id/evidence` | Scoped authenticated attachment download |
| POST | `/payroll/:payrollId/apply` | `payroll.view` and `payroll.calculate`: replace existing draft adjustment lines |

Permissions in the table use the `page.` prefix. Requests require an `Idempotency-Key` (16–100 letters/digits/underscore/dash). Every write to an existing record also requires `If-Match: "VERSION"`. Committed operation receipts are available through `/api/v1/hr/operations/adjustment.ACTION/KEY`, after fresh scope/grant verification. An unconfirmed result retains the original body/file, key and version; do not issue a new operation identity for the same intended write.

Create/edit fields: `employeeId`, `adjustmentType`, `amountPaise`, `payrollPeriod` (`YYYY-MM`), `adjustmentDate` (`YYYY-MM-DD`), `reason`, optional `description`, `evidenceReference`, `policyReference`, and negative-only `deductionAuthorization` / fine-only `incidentOn`. Reversal fields are the same, but employee/type/amount must equal the original and the month must be later. Approval body: `{ "approvalReference": "..." }`. Rejection body: `{ "reason": "..." }`. Withdrawal body: `{ "reason": "...", "authorizationReference": "..." }`. Applying adjustments has an empty JSON object body and uses the payroll version.

Filters: `employeeId`, `type`, `month`, `from`, `to`, `status`, `applicationStatus`, `page`, `limit` (1–50). Pagination and summaries reflect all matching rows, not just the visible page. Metrics give signed approved totals by accounting category (incentives, bonuses, deductions), with linked reversals offsetting their category, plus pending approval count. Private bank, salary, DOB, addresses and document URLs are excluded. Employee search requires a 2–80 character name/code prefix. General employee APIs receive no new private fields.

Evidence upload is multipart with one `file` (PDF/JPEG/PNG/WebP, max 5 MB) and no text fields. It shares the existing bounded upload concurrency, verifies file bytes and image decoding, strips image metadata and uses authenticated Cloudinary raw storage under the employee/company prefix. Storage keys/digests are hidden and never returned. Download proxies verified bytes with attachment/sandbox/nosniff headers. Upload occurs outside retryable DB callbacks; definite rollback removes only the new losing asset and uncertain commit preserves it for reconciliation. Existing evidence is never overwritten or deleted by this workflow.

## Payroll integration

The existing-draft connector replaces adjustment lines from **all** currently approved eligible entries for the employee/month, rather than appending client-selected amounts. It validates the effective settings, original reversal evidence, individual eligibility and limits. It cannot clear attendance, salary or policy invalidation. Changed earnings/deductions invalidate any advance allocation; the connector removes those draft lines and requires the existing advance recovery refresh before finalization. Combined adjustment/advance invalidation is preserved, so refreshing one dependency cannot hide another.

Request edits/reviews/evidence/withdrawals invalidate affected draft periods, including both old and new periods when a pending entry moves. Finalized periods reject new or changed adjustment requests. Approved/posted snapshots never silently change. Finalization requires every eligible approved adjustment exactly once and revalidates limits including the final advance lines. Full payroll generation/posting UI remains a later phase; this phase adds its adjustment calculation connector and model boundaries only.

Legacy records remain readable without migration. New commands require version 2; unreviewed legacy entries cannot enter newly finalized payroll. Do not rewrite historical records to infer missing authorization. Existing legacy payroll with adjustments may require explicit review before further finalization; no automatic migration or historical recalculation is provided.

## Safe rollout

No production data or indexes were modified. Auto-index and auto-create remain disabled. The manifest contains 46 definitions, with four additive Phase 09 indexes:

- `hr_adjustment_company_history`: company / descending creation / ID.
- `hr_adjustment_company_period`: company / payroll period / approval / descending creation / ID.
- `hr_adjustment_reversal_once`: unique company / original adjustment, partial on approved version 2 reversal entries.
- `hr_payroll_adjustment_history`: company / employee / adjustment line ID / payroll status.

The module's writes fail closed until these definitions and existing core constraints are verified. Unrelated employee/salary/advance commands retain their existing constraint sets.

1. Run offline `node scripts/plan-hr-indexes.mjs --scope=all` to review the manifest; it loads no credentials and writes nothing.
2. An operator verifies the database target and uses `node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=VERIFIED_DATABASE_NAME`. Preserve the exact UTF-8 output and review duplicates, name conflicts, capacity and deployment window. Do not delete, reclassify or deduplicate production records automatically.
3. Run `node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=VERIFIED_DATABASE_NAME --review-reference=REVIEW_REFERENCE --plan=REVIEWED_PLAN_FILE --sha256=REVIEWED_FILE_SHA256` only after review. It rechecks the plan and creates missing approved definitions. Never run `syncIndexes`, drop existing indexes or run a blanket rebuild.
4. Deploy compatible backend versions before granting UI/write access. Confirm two independent authorized users, approve effective deduction settings only where applicable, and verify the safe default refusal without policy evidence. Disable adjustment write grants before a reviewed rollback; do not mix old financial writers after enabling reversals.

Tests use only disposable MongoDB replica sets, fake credentials and mocked external storage. They cover company boundaries, missing indexes, grants, exact paise, private evidence/replay, immutable approvals, policy caps, replacement allocation, stale drafts, payroll reservation/posting and controlled reversals. UI checks cover permission-filtered reads/actions, filters, exact forms, uncertain receipts and withdrawal of visible data after access revocation.

Completed validation: 10 adjustment API/rule tests (including competing reversal approvals), 60 related backend regression tests, 47 frontend/scope/cache tests, and the isolated Next production build (39 static pages plus dynamic employee detail routes). The offline index plan reports 46 definitions and `appliesIndexes: false`.
