# Phase 02: shared HR index definitions

## Live comparison

Read-only audit captured **2026-12-17T12:30:43.636Z**, against the backend's configured database `data`:

- **12 implemented HR models**, **45 schema-declared indexes**, all matching the registered deployment definitions and live MongoDB indexes.
- **45 present**, **0 missing/incompatible**, **0 legacy company indexes**, **0 unrecognized HR unique constraints**.
- All **16 unique-index duplicate preflights** report zero conflicting groups.
- Every indexed path exists in its actual Mongoose schema. None requires company, company assignment or a company binding. All HR models retain `autoIndex: false` and `autoCreate: false`.

The sanitized [audit artifact](hr-phase02-index-audit-2026-12-17.json) includes the model/collection inventory, expected definitions, actual index metadata and aggregate conflict counts. It contains no employee values or credentials. File SHA-256: `5ce52f338a8392883a96e0a1311447427687ab61a15fb71da2f29394ac87daa6`.

No live index or record was created, dropped or modified during this phase. The 45 shared indexes deployed in the preceding repair remain valid.

## Implemented models and requested concepts

| Requested model / concept | Actual implementation and index coverage |
| --- | --- |
| Employee | `Employee` / `employees`: 11 indexes. |
| EmployeeEmploymentTerm, EmployeePayrollProfile | Employment, bank/profile fields and salary reference are embedded in Employee; no separate models. |
| EmployeeAttendance | `EmployeeAttendance` / `employeeAttendance`: 2 indexes. Clock intervals remain inside one authoritative employee/day record. |
| EmployeeSalaryRevision | `EmployeeSalaryStructure` / `employeeSalaryStructures`: 2 indexes, preserving effective-dated revisions. |
| EmployeeAdvance | `EmployeeAdvance` / `employeeAdvances`: 3 indexes. |
| EmployeeAdvanceEntry | Disbursements/direct repayments use EmployeePayment; salary recoveries use payroll recovery lines. No duplicate entry collection was introduced. |
| PayrollAdjustment | `EmployeeAdjustment` / `employeeAdjustments`: 5 indexes. |
| PayrollPeriod, PayrollRun, PayrollItem | `EmployeePayroll` / `employeePayrolls`: 6 indexes. The implemented record is one employee/month, with snapshots and recovery/adjustment lines. There is no standalone period/run/item model. |
| EmployeePayment | `EmployeePayment` / `employeePayments`: 7 indexes. |
| EmployeePaymentAllocation | A salary payment references exactly one `payrollId`, enforced by validation. No separate split-allocation model exists. |
| HROperation | Actual Mongoose name `HrOperation` / `hrOperations`: 2 indexes. |
| EmployeeAuditLog | `EmployeeAuditLog` / `employeeAuditLogs`: 2 indexes. |
| EmployeeDocument | Embedded Employee `documents`; document IDs are unique within that employee and uploads use the existing audited/idempotent transaction. No document collection/index was invented. |
| HRJob | Not implemented; no speculative job index was added. |
| PayrollSettings | `EmployeePayrollSettings` / `employeePayrollSettings`: 2 indexes. |
| Additional implemented history | `EmployeeAttendanceRevision` / `employeeAttendanceRevisions`: 1 index; `EmployeeStatutoryAssessment` / `employeeStatutoryAssessments`: 2 indexes. |

## Preserved invariants

| Invariant | Existing shared constraint |
| --- | --- |
| Employee identifiers | Global unique `{ employeeCode: 1 }`. Codes remain strings. |
| Optional linked users | Unique `{ userId: 1 }` with partial filter `{ userId: { $type: 'objectId' } }`. Missing/null links remain outside the unique constraint. |
| Daily attendance | Unique `{ employeeId: 1, localDate: 1 }`. |
| Monthly payroll | Unique `{ employeeId: 1, payrollPeriod: 1 }`. The actual period field is `payrollPeriod`. |
| Salary history / settings | Employee/revision and approved employee/effective-date uniqueness; global settings revision and approved effective-date uniqueness. |
| Financial transactions | Unique `operationId`, unique `cashMovement.source` + `cashMovement.reference`, and partial unique `reversesPaymentId` for actual ObjectId references. Multiple distinct partial salary payments remain supported. |
| Operation replay | Unique `{ actor: 1, commandNamespace: 1, idempotencyKey: 1 }`, matching the service's lookup and replay identity. |
| Advance disbursement | Partial unique `advanceId` for original version-2 advance disbursements. Repayments and salary installments can legitimately repeat the same advance across operations/periods. |
| Salary recovery / embedded applications | Payroll validation rejects repeated advance or adjustment IDs inside a snapshot. Employee/month uniqueness and the existing per-employee transactional lock serialize balance reservations/recoveries. Direct repayments retain unique operation/source identities and aggregate balance checks. A global unique multikey advance index would prevent legitimate installments and was not added. |
| Controlled corrections | Partial approved adjustment-reversal uniqueness, payment-reversal uniqueness, and statutory revision/draft constraints remain intact. |

## Source corrections and safeguards

- Removed the stale report-only `{ company: 1, month: 1 }` placeholder for the unimplemented `payrollRuns` collection. Its export remains an empty array for compatibility. This changes no live collection and invents no replacement field names. Historical reviewed JSON plans were not rewritten, so their hashes remain valid.
- `registerHrIndexes` now validates each registered key against its real schema before declaring it, and rejects company ownership in keys, partial filters or expression field references. Business policy fields such as `companyConfirmed` and the payment-cycle value `company` remain valid.
- Added a read-only compiled-model audit. The planner and explicit migration CLI refuse schema/catalog drift, unregistered or duplicated declarations, missing models and automatic HR DDL. Equivalent definitions under different index names remain acceptable.
- The live comparison still uses the existing bounded inventory, partial-filter-aware duplicate preflight and reviewed additive deployment controls. No `syncIndexes` or unrelated module index operation was introduced.

To repeat the read-only comparison:

```powershell
Set-Location -LiteralPath 'D:\Mysawari_Works\sawari\my-sawari'
node scripts/plan-hr-indexes.mjs --inspect --preflight --scope=all --database=data
```

Without `--inspect` and `--database`, the planner audits compiled schemas offline, loads no credentials and makes no database connection. Any future environment with conflicts still requires its own reviewed migration; the present audit requires no database migration.

## Verification

**42 checks passed, zero failures or skips.** The focused unit checks cover ownership-predicate rejection, undeclared paths, schema/catalog drift, optional-user partial uniqueness, model completeness, automatic-DDL rejection and preserved historical records. Disposable MongoDB tests verify actual uniqueness, immutable financial history, balance/recovery behavior, audited transactions and non-destructive migration boundaries. Results are recorded in `.hr-phase02-index-definitions-check.log`. Offline planner output, source syntax and whitespace checks also pass.
