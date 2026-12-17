# Phase 04 — HR models and safe index migration

**Deployment update:** The later user request authorized the actual additive repair. All 45 shared HR indexes are now installed in the configured target and readiness passes. See [the repair and verification record](hr-remediation-2026-12-17.md). The original inspection and deployment instructions below describe the earlier prepared state.

Date: 2026-12-17. Database inspected: the backend's configured `MONGO_URI`, default database **data**. Inspection was read-only. No production collection, index or record was created, dropped or modified.

## Observed database state

The final inventory is [hr-index-plan-2026-12-17-targeted.json](hr-index-plan-2026-12-17-targeted.json). It contains metadata, source index requirements and aggregate conflict counts; no employee values, credentials or raw live index predicates.

- All **12 active HR collections are absent** in this configured database.
- All **45 required shared HR indexes** therefore require creation.
- All **16 unique-index duplicate preflights** report zero conflicts.
- No obsolete company-based or broader optional-user unique indexes were found in the active HR collections. There are no indexes to drop for this observed target.
- The earlier namespace inspection found no additional employee/HR-named collections. Source registration also contains no standalone EmployeeEmploymentTerm or EmployeePayrollProfile model. Employment/private/bank/document fields are embedded in Employee; salary history uses EmployeeSalaryStructure.

These findings describe the inspected configured target. The plan is bound to its cluster/DNS configuration and database by a credential-free fingerprint, so a different configured cluster also named `data` cannot accept this plan.

## Schema and constraint review

All 12 HR models use strict schemas, `autoCreate: false` and `autoIndex: false`. No company field or company reference is required. The active shared index declarations already implement the intended constraints, so their definitions were preserved:

| Records | Shared constraint / index behavior |
| --- | --- |
| Employee ID | Global unique `{ employeeCode: 1 }`; employee codes remain strings. |
| Linked dashboard user | Unique `{ userId: 1 }` **only where `userId` is an ObjectId**. Missing/null references do not participate. No user link is required. |
| Employment terms / payroll profile | Existing Employee fields and optional references; no separate company-scoped model/index. |
| HR operation receipt | Unique `{ actor: 1, commandNamespace: 1, idempotencyKey: 1 }`, plus actor history. Existing authenticated actor/RBAC validation remains required. |
| Audit log | Entity/type/time and actor/time indexes; events and receipts remain append-only. |
| Attendance | Unique `{ employeeId: 1, localDate: 1 }`, plus calendar and correction history. |
| Salary structures | Unique employee/revision; unique employee/effective date for approved revisions. |
| Monthly payroll | Unique employee/payroll period, with processing, due, recovery and adjustment history indexes. |
| Payments | Unique operation, financial source/reference and qualifying reversal/disbursement constraints; employee/payroll/advance payment-history indexes. Optional reversal references use partial unique indexes. |
| Payroll settings | Global revision and approved effective-date uniqueness. |
| Adjustments / statutory assessments | Controlled reversal uniqueness, employee/period/history indexes, assessment revision and draft uniqueness. |

The full 45 definitions, including exact partial filters, are in the JSON plan. Its `futureNotApplied` entry is informational and is excluded from the deployment scope.

## Changes made

- Added `reviewHrIndexes`: legacy company indexes and all unrecognized unique constraints in active HR collections are flagged for separate review. A broad old user-link index cannot silently keep rejecting nulls after a correct partial replacement is added. Unknown constraints remain intact.
- HR write-readiness checks now remain closed if an unreviewed HR unique constraint is present. Ordinary historical company read indexes are reported without blocking writes.
- Improved duplicate preflight to count groups without accumulating document IDs. All partial filters are honored, no record values leave the database, and timeouts/errors abort the plan.
- Added target/catalog fingerprints, source-plan validation, exact plan-file SHA-256 verification and fresh duplicate checks immediately before additive DDL. Catalog drift, wrong target, changed definitions, name conflicts or duplicates stop deployment.
- The planner saves UTF-8 JSON with exclusive file creation. Offline modes load no credentials and perform no network access.
- The apply script creates only registered HR indexes. It never drops indexes, uses `syncIndexes`, changes records or invokes another migration. Partial completion is safe to inspect/resume: already equivalent indexes are skipped. Runtime readiness reports success only when required indexes are present and no blocking legacy constraint remains.
- Centralized safe E11000 responses. Existing employee codes return HTTP 409 / `EMPLOYEE_CODE_EXISTS` with an `employeeCode` field error. Linked-user collisions return HTTP 409 / `EMPLOYEE_USER_LINK_EXISTS`. Known legacy index names are recognized when driver key-pattern metadata is unavailable; driver messages/values are never returned. Idempotency receipt reconciliation still happens before classifying a conflict.

## Exact deployment instructions — after approval

Production DDL has **not** been run. The existing migration control requires the reviewed source, explicit database, plan bytes/digest and an actual approved change reference. Review the JSON and deploy the shared-HR source before running the following in PowerShell on the intended backend host, with its normal configured environment.

This plan creates 45 indexes and their 12 HR namespaces; it inserts no records and requires no index retirement for the observed target.

```powershell
Set-Location -LiteralPath 'D:\Mysawari_Works\sawari\my-sawari'
$hrPlan = 'docs/hr-index-plan-2026-12-17-targeted.json'
$hrExpectedHash = 'b85c7dd400ddfa3f465f8cf1117f6dc5ce5d5e77ed1682a057de0af40cd9edac'
$hrActualHash = (Get-FileHash -LiteralPath $hrPlan -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hrActualHash -ne $hrExpectedHash) { throw 'Plan bytes changed. Inspect and obtain a new review.' }
$hrReviewReference = Read-Host 'Approved change reference'
node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=data "--plan=$hrPlan" "--sha256=$hrExpectedHash" "--review-reference=$hrReviewReference"
if ($LASTEXITCODE -ne 0) { throw 'Migration stopped. Inspect the safe diagnostic and retained indexes before proceeding.' }
```

The operator must check that the result reports `indexesPresent: true` and `ready: true`. A successful rerun may create zero indexes because equivalent indexes already exist.

Verify with read-only commands:

```powershell
node scripts/diagnose-employee-create.mjs --inspect-configured
node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=data
```

Require foundation/all readiness, `employeeModelReady: true`, transaction availability, all index actions `present`, no blocking index-review entries and zero duplicate groups. Then reconcile/retry the Add Employee operation through the existing authenticated UI; do not replay a real employee payload from a shell without its original operation identity.

If a fresh review artifact is needed, generate a **new filename**; the planner deliberately refuses to overwrite an existing plan:

```powershell
node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=data --out=docs/hr-index-plan-next-review.json
```

Review that artifact and its newly printed digest before applying it. Do not replace the approved digest simply to bypass a mismatch.

If another environment reports legacy constraints, first build and verify the shared replacements using its own reviewed plan. Keep HR writes closed while blocking unique constraints remain. Obtain a separate review listing the exact live collection/index/definition and verified replacement before retiring any old index. This tool intentionally provides no automatic removal mode. Duplicate records require their own authorized data-resolution plan; they are never deleted or rewritten by this migration.

If an index build fails, stop and inspect the additive state. Existing records and indexes remain intact; resume only after the current target, catalog and duplicate preflight pass review. Do not roll back by dropping the new financial integrity constraints while HR writes are active.

## Verification

**70 distinct targeted checks passed**: 25 unit/model/contract checks and 45 API/integration checks. The final deployment integration rerun also passed all 6 of its checks after target binding was added.

Coverage includes cross-company historical duplicates detected before new DDL, duplicates introduced after review, preserved legacy records/indexes, broader old optional-user constraints blocking readiness, multiple null/missing user links, real duplicate-code/user conflicts, wrong-cluster rejection, catalog drift, resumable deployment, authenticated API 409 responses, existing financial boundaries, private uploads, RBAC and missing-index diagnostics.

API/integration logs: `.hr-phase04-index-check.log` and `.hr-phase04-index-deployment-check.log`. All test writes/builds used disposable MongoDB replica sets. Unrelated Bookings, Payments, Revenue, Expenses, Vehicles, Memberships and Wallet ownership/index logic was not changed.
