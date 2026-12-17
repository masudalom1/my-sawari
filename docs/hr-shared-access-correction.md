# Shared Employee Management access — corrective implementation

Date: 2026-12-17. Scope: the new HR module only. This supersedes company-binding instructions in the earlier HR phase documents.

The deployment owner explicitly confirmed one shared My Sawari employee/payroll dataset, without company segregation. The source now implements that decision. No production database connection, data migration, index apply, collection/index drop, or deployment was performed.

## Root cause and corrected request flow

Previously every HR router resolved a verified Company and CompanyUserBinding before its operation permissions. That resolver required a reviewed active binding, ownership evidence and matching business identity even for SUPER_ADMIN. The frontend also waited for /hr/context to return a verified company identity before mounting employee pages. A missing binding produced the “Company access unavailable” state despite valid existing RBAC grants.

Current flow:

JWT authentication → existing permission resolver and requirePermission → controller → service → MongoDB.

hrRequest supplies the already-authenticated actor and ordinary payroll timezone metadata after RBAC. It does not resolve an organization, infer ownership, demand an assignment, or grant permissions. hrActor is an internal capability used to prevent forged transaction contexts; it adds no account type, credential, company or authorization policy.

SUPER_ADMIN follows the existing protected all-permissions policy. Ordinary users retain their SUPER_ADMIN-assigned RolePermission and per-user overrides. Existing businessName lookup of role policies remains part of legacy RBAC; it is not an HR company assignment. Unauthenticated requests return 401; denied, blocked and deleted accounts remain restricted.

Employee create and edit commands no longer implicitly require employee directory view permission. Known-record basic reads needed by an editor/document uploader are protected by their corresponding operation grants; they never include private, salary, bank or document contents automatically. Listing/summary require employee view. Private details, masked bank details, compensation, document downloads, user linking, status changes, audit, approval and payment operations retain their specific checks. An employee job title grants no dashboard access.

Writes recheck the active user and current registered permissions inside the MongoDB transaction. Optimistic versions, per-employee serialization, immutable receipts, source-reference checks and financial balances remain authoritative. Shared settings revision metadata is reserved in the transaction to serialize policy changes across actors; approved policy contents and calculation snapshots are preserved.

## API contracts

Existing employee, attendance, compensation, advance, adjustment, payroll, payment, audit and settings paths remain registered before the catch-all 404. No implemented HR endpoint needs a company selector. A client-supplied company field/query remains invalid rather than becoming a database filter.

GET /hr/context is retained only as optional authorized configuration metadata:

- configuration: displayName, INR currency, payroll timezone.
- modules: implemented/authorized flags.
- capabilities: foundation, index readiness, operation status and the existing capability flags.
- payrollConfiguration: readiness, contract version and missing policy field names.

The former company.id and capabilities.companyVerified fields are removed. It contains no binding/assignment state or private payroll amounts. The employee page starts after local authentication/permission resolution and fetches records concurrently with this optional metadata request. A metadata transport failure does not suppress employee records.

Operation identity is now actor + commandNamespace + idempotencyKey. Old receipts retain their stored company tag and can still be read/replayed by the authorized original actor. Payload/version checks still reject reuse with different details. Payment, disbursement, recovery, payroll-month and attendance-day duplicate protections remain enforced.

Private files still use Cloudinary authenticated raw storage and authorized backend byte downloads. New keys use my-sawari/hr/employees/EMPLOYEE_ID/UUID.ext. Historical my-sawari/hr/LEGACY_TAG/EMPLOYEE_ID/UUID.ext paths remain supported only for the exact authorized employee. No identity document is made publicly accessible. Bank encryption and last-four masking are unchanged.

## Models and financial compatibility

The company field on existing HR schemas is an optional, immutable historical ObjectId tag with no Company reference. New HR records do not need or populate it. Existing stored tags are neither removed nor rewritten. Actor, user, employee, salary revision, attendance, advance, adjustment, payroll and payment references remain intact.

Affected runtime models are Employee, EmployeeAttendance, EmployeeAttendanceRevision, EmployeeSalaryStructure, EmployeeAdvance, EmployeeAdjustment, EmployeePayroll, EmployeeStatutoryAssessment, EmployeePayment, EmployeePayrollSettings, EmployeeAuditLog and HrOperation. Shared schema helpers update inherited fields without rewriting every model file.

Salary/settings revision history, exact integer-paise arithmetic, joining/leaving logic, attendance rules, lawful-deduction controls, scheduled recoveries, partial payments and original-period dues are unchanged. Approved payroll retains its original immutable inputs/hash, including historical company metadata if present. Source changes still refresh/invalidate drafts and never silently recalculate finalized payroll.

No finance adapter was enabled and no legacy expense, wallet, booking or payment transaction was duplicated. Existing manual-voucher and ledger integrity checks remain in force.

## Cache, realtime and UI

HR query identity contains user, session identity, permission session/revision, exact effective HR grants, resource, filters, page and date range. It excludes HR company IDs and legacy company/business partitions. The general query identity and protectedCacheScope for unrelated application modules keep their legacy tenant behavior.

Changing/revoking access cancels and removes protected HR reads and rejects late results. Existing logout/permission-session retirement remains effective. A 401/403 withdraws previously rendered private data. MongoDB remains authoritative for financial operations; TanStack Query and request deduplication remain enabled.

Redis employee summaries use the new employee-summary-shared-v2 namespace, actor/session hash, role/permission revision, effective HR grants and validated filters. Raw JWTs never enter the key. The shared invalidation topic is hr-employees:shared-v2. A successful HR write and cross-instance HR collection changes invalidate the shared cache; the existing Redis fencing/outage behavior stays enabled.

Socket.IO sends topic names only for shared HR changes, including attendance and statutory assessments. Existing authenticated socket rooms and ownership rules for other modules are unchanged. The frontend recognizes HR topics during normal updates and reconnect resynchronization. The server-only Redis topic is excluded from browser payloads.

The company-assignment banners and loading prerequisite are removed. Normal loading, empty, permission-denied, session-expired and request-error states remain. Add Employee requires create permission; create-only users receive a saved confirmation instead of a redirect into a forbidden profile. Breadcrumb duplication is fixed. Themes, yellow accents, sidebar/header, typography, compact tables and responsive CSS are preserved.

## Source file inventory

Backend additions:

- src/services/hrAccess.service.js
- src/middlewares/hrRequest.middleware.js

Backend modifications, paths relative to my-sawari:

- src/app.js; src/config/hrIndexes.js; src/realtime/changeFeed.js.
- src/models/hrSchema.js; employeeSchema.js; employee.model.js; employeeAttendanceRevision.model.js; employeeAuditLog.model.js; employeePayrollSettings.model.js; hrOperation.model.js.
- src/controllers/employee.controller.js; advance.controller.js; adjustment.controller.js.
- src/routes/hr.routes.js; employee.routes.js; attendance.routes.js; advance.routes.js; adjustment.routes.js; payroll.routes.js; payrollSettings.routes.js.
- src/services/employee.service.js; employeeContract.service.js; employeeAssets.service.js; employeeBalances.service.js; employeeProfileData.service.js; employeeModelIntegrity.service.js; employeeWriteContext.js.
- src/services/hrOperation.service.js; hrConstraints.service.js; permissionResolver.js; attendance.service.js.
- src/services/advance.service.js; advanceBalances.service.js; adjustment.service.js; adjustmentEligibility.service.js.
- src/services/payroll.service.js; payrollCalculation.service.js; payrollConfiguration.service.js; payrollMonthly.service.js; payrollStatutory.service.js; payrollWorkflow.service.js.
- scripts/migrate-hr-indexes.mjs; scripts/lib/hrMigrationPlanning.mjs.

Frontend modifications, paths relative to dashboard-my-sawari:

- app/employees/_EmployeeProvider.jsx; _EmployeeUi.jsx; _EmployeeDirectory.jsx; _EmployeeForm.jsx; _EmployeeDetail.jsx; _EmployeeProfileHistory.jsx; _EmployeeAttendance.jsx; _EmployeeAdvances.jsx; _EmployeeAdjustments.jsx; _EmployeePayroll.jsx; _EmployeeModule.jsx; _PayrollConfiguration.jsx.
- utils/hrContext.mjs; utils/employeeManagement.mjs.
- lib/queryKeys.mjs; lib/hrQueryScope.mjs; lib/queries/hrContext.mjs; lib/queries/useHrContext.mjs.
- services/realtime.js.
- services/hr.js continues to call the same optional metadata endpoint through its updated parser; it needs no company argument.

Focused tests were updated in both repositories. Historical Company/Binding objects used by older financial regression fixtures now live only in tests/helpers/legacy-hr-tags.mjs; they are permissive storage fixtures, with no application authorization logic. The dedicated shared-HR acceptance test creates no companies or bindings.

Removed after checking application consumers:

- src/middlewares/companyScope.middleware.js.
- src/services/companyScope.service.js.
- src/models/company.model.js.
- src/models/companyUserBinding.model.js.
- scripts/plan-hr-company-bindings.mjs.
- scripts/lib/hrCompanyBindingPlan.mjs.
- Temporary scripts/lib/hrScopeRefactor.tmp.mjs.

Removed company-scope functions include resolveCompanyScope, companyFilter, companyPipeline, assertCompanyScope, findCompanyResource, requireCompanyUser and the binding planner. HR frontend accept/retire/isCurrentHrCompanyScope functions are replaced with actor/session/grant lifecycle functions, with no company verification. Unrelated rentalCompanyScope and customerIntelligence company ownership filters are intentionally retained.

## Explicit safe index deployment plan — not executed

The active manifest declares 45 additive shared HR indexes, including 16 unique constraints. All remove company from their active HR key patterns. Names use hr_shared_* so older indexes can remain installed during review. Do not run syncIndexes.

1. Take verified backups of HR records, receipts, historical snapshots and index metadata. Retain the old company/binding collections and their data. Stop HR writes on every backend instance for the reviewed cutover; mixed company-scoped/shared writers are unsafe.
2. Review the offline plan first: node scripts/plan-hr-indexes.mjs --scope=all. This mode loads no database credentials and makes no connection.
3. With an explicitly approved database target, an operator can run: node scripts/plan-hr-indexes.mjs --scope=all --inspect --preflight --database=REVIEWED_DB. Save the exact JSON bytes for review. Online modes verify that the URI's database name matches the explicit target.
4. Review duplicate counts for every unique key, especially global employeeCode, linked userId, settings revision/effective date, actor operation identity, attendance day, employee payroll month and transaction/disbursement/reversal identifiers. Counts are capped; errors/timeouts do not mean clean. The tool exports no private record values.
5. Any cross-tag conflict requires a separately approved, auditable repair plan. Do not merge employees, financial transactions, payroll periods or approved settings silently. Different historical settings histories must be reconciled explicitly before a shared policy can become authoritative.
6. Compute SHA-256 over the reviewed plan's exact bytes. After separate production approval, an operator can invoke node scripts/migrate-hr-indexes.mjs --apply --scope=all --database=REVIEWED_DB --review-reference=APPROVED_CHANGE --plan=REVIEWED_PLAN.json --sha256=REVIEWED_DIGEST. Every scope requires reviewed clean duplicate preflight; apply rechecks current duplicates and index conflicts before creating anything.
7. Apply creates missing reviewed indexes only. It does not drop indexes/collections or mutate data. Verify readiness, then switch the frontend/backend together and reopen HR writes. Writes intentionally return 503 until their required shared constraints are installed; authorized reads do not require a binding.
8. Old company-based indexes may remain. Some older unique keys, especially old idempotency keys that omitted actor, can reject combinations now valid under shared identity. Inventory these and prepare a separate exact-name index retirement change after rollback review and explicit approval. Do not weaken the replacement protections.
9. The report-only HR_FUTURE_INDEX_REQUIREMENTS entry for payrollRuns was left untouched: no runtime PayrollRun model/collection migration is implemented here. It is not in HR_ALL_INDEXES and is never applied by this change. A proposed unrelated future-index edit was rejected by automatic review and excluded.
10. Collection cleanup is deferred: inventory counts and retention obligations, verify no consumers outside this source, archive/export with a restore test, and seek a separate explicit cleanup approval. Neither companies nor companyUserBindings is dropped by this implementation.

| Collection | Replacement index | Key | Constraint |
| --- | --- | --- | --- |
| hrOperations | hr_shared_operation_idempotency | `{"actor":1,"commandNamespace":1,"idempotencyKey":1}` | Unique |
| hrOperations | hr_shared_operation_actor_history | `{"actor":1,"createdAt":-1,"_id":-1}` | Read |
| employeeAuditLogs | hr_shared_audit_entity | `{"entityType":1,"entityId":1,"createdAt":-1,"_id":-1}` | Read |
| employeeAuditLogs | hr_shared_audit_actor | `{"actor":1,"createdAt":-1,"_id":-1}` | Read |
| employees | hr_shared_employee_code_unique | `{"employeeCode":1}` | Unique |
| employees | hr_shared_employee_user_unique | `{"userId":1}` | Unique (partial) |
| employees | hr_shared_employee_directory | `{"employmentStatus":1,"fullName":1,"_id":1}` | Read |
| employees | hr_shared_employee_manager | `{"reportingManager":1,"_id":1}` | Read |
| employees | hr_shared_employee_department | `{"department":1,"employeeCode":1}` | Read |
| employees | hr_shared_employee_role | `{"role":1,"employeeCode":1}` | Read |
| employees | hr_shared_employee_status_code | `{"employmentStatus":1,"employeeCode":1}` | Read |
| employees | hr_shared_employee_joining | `{"joiningDate":1,"employeeCode":1}` | Read |
| employees | hr_shared_employee_search_name | `{"searchName":1}` | Read |
| employees | hr_shared_employee_search_mobile | `{"mobileNumber":1}` | Read |
| employees | hr_shared_employee_search_email | `{"email":1}` | Read |
| employeeAttendance | hr_shared_attendance_day_unique | `{"employeeId":1,"localDate":1}` | Unique |
| employeeAttendance | hr_shared_attendance_calendar | `{"localDate":1,"status":1,"employeeId":1}` | Read |
| employeeAttendanceRevisions | hr_shared_attendance_revision_history | `{"attendanceId":1,"createdAt":-1,"_id":-1}` | Read |
| employeeSalaryStructures | hr_shared_salary_revision_unique | `{"employeeId":1,"revision":1}` | Unique |
| employeeSalaryStructures | hr_shared_salary_effective_unique | `{"employeeId":1,"effectiveFrom":1}` | Unique (partial) |
| employeeAdvances | hr_shared_advance_history | `{"employeeId":1,"createdAt":-1,"_id":-1}` | Read |
| employeeAdvances | hr_shared_advance_approval | `{"approvalStatus":1,"createdAt":-1,"_id":-1}` | Read |
| employeeAdjustments | hr_shared_adjustment_period | `{"employeeId":1,"payrollPeriod":1,"approvalStatus":1}` | Read |
| employeePayrolls | hr_shared_payroll_month_unique | `{"employeeId":1,"payrollPeriod":1}` | Unique |
| employeePayrolls | hr_shared_payroll_processing | `{"payrollPeriod":1,"status":1,"_id":1}` | Read |
| employeePayrolls | hr_shared_payroll_due | `{"status":1,"dueDate":1,"_id":1}` | Read |
| employeePayrolls | hr_shared_payroll_advance_history | `{"employeeId":1,"recoveries.advanceId":1,"status":1,"postedAt":-1,"_id":-1}` | Read |
| employeePayments | hr_shared_payment_operation_unique | `{"operationId":1}` | Unique |
| employeePayments | hr_shared_payment_employee_history | `{"employeeId":1,"paidAt":-1,"_id":-1}` | Read |
| employeePayments | hr_shared_payment_payroll_history | `{"payrollId":1,"paidAt":-1,"_id":-1}` | Read |
| employeePayments | hr_shared_payment_advance_history | `{"advanceId":1,"paidAt":-1,"_id":-1}` | Read |
| employeePayments | hr_shared_payment_reversal_unique | `{"reversesPaymentId":1}` | Unique (partial) |
| employeePayments | hr_shared_payment_source_unique | `{"cashMovement.source":1,"cashMovement.reference":1}` | Unique |
| employeePayrollSettings | hr_shared_settings_revision_unique | `{"revision":1}` | Unique |
| employeePayrollSettings | hr_shared_settings_effective_unique | `{"effectiveFrom":1}` | Unique (partial) |
| employeeAdvances | hr_shared_advance_all_history | `{"createdAt":-1,"_id":-1}` | Read |
| employeePayments | hr_shared_advance_disbursement_once | `{"advanceId":1}` | Unique (partial) |
| employeeAdjustments | hr_shared_adjustment_all_history | `{"createdAt":-1,"_id":-1}` | Read |
| employeeAdjustments | hr_shared_adjustment_all_period | `{"payrollPeriod":1,"approvalStatus":1,"createdAt":-1,"_id":-1}` | Read |
| employeeAdjustments | hr_shared_adjustment_reversal_once | `{"reversesAdjustmentId":1}` | Unique (partial) |
| employeePayrolls | hr_shared_payroll_adjustment_history | `{"employeeId":1,"adjustments.adjustmentId":1,"status":1}` | Read |
| employeeStatutoryAssessments | hr_shared_statutory_revision_unique | `{"employeeId":1,"payrollPeriod":1,"code":1,"revision":-1}` | Unique |
| employeeStatutoryAssessments | hr_shared_statutory_draft_unique | `{"employeeId":1,"payrollPeriod":1,"code":1}` | Unique (partial) |
| employeePayrolls | hr_shared_payroll_engine_drafts | `{"calculationVersion":1,"status":1,"calculationInvalidation.reason":1,"payrollPeriod":1}` | Read |
| employeeAdjustments | hr_shared_adjustment_payroll_correction | `{"correctsPayrollId":1,"createdAt":-1,"_id":-1}` | Read |

Partial filters and full options are authoritative in src/config/hrIndexes.js; the table is a deployment review aid.

## Focused verification and remaining work

Passed checks include:

- 60 frontend UI/cache/realtime checks, including records loading while metadata is pending, create-only submission, revocation withdrawal, exact paise payloads and payment/slip controls.
- 21 model/contract/payroll workflow checks in the focused combined run, including competing approvals, advance reservation, immutable calculations, partial payments and reversals.
- CRUD/private uploads, advances, adjustments and salary/settings API suites on disposable MongoDB replicas, using fake external services.
- Attendance and dedicated binding-free authorization acceptance suites; integer calculation/recovery/deduction checks.
- Final financial model integration suite: 9 passed, including historical data, original-period settlement, immutability, rollback and duplicate preflight.
- HR contract/realtime and Redis correctness checks: 29 passed; 1 live-Redis integration test skipped. No production Redis instance was contacted.
- Changed backend entry points and migration script parse; offline all-index plan contains 45 indexes and applies none.

Earlier runs exposed obsolete company-separation assertions and one comparison of session/timestamp metadata; those fixtures were corrected and affected suites rerun. An import cycle introduced by the new helper was fixed with lazy payroll-settings model resolution. No payroll formula was changed.

No production load test, full performance audit or production deployment was run. The warm-navigation stretch goal was not benchmarked or claimed.

Remaining operational work is the explicit index/data-conflict review and paired deployment above. Production duplicate counts and old collection contents were deliberately not inspected without an approved target. There is no unresolved source-code access blocker identified by the focused checks.

## Security and rollback

This intentionally shares HR records across legacy business identities only for users with the corresponding existing HR grants, as confirmed by the deployment owner. Review those grants before release: a valid employee-view grant now sees the shared workforce. Salary, documents, private details and financial operations retain separate controls. No client company selector, user-link operation or job role can elevate access. Unrelated bookings, rentals, vehicles, payments, memberships, expenses and wallets retain their existing ownership logic.

For rollback, first freeze HR writes across instances and retire protected HR browser/server cache namespaces. Restore the reviewed pre-change frontend/backend pair together. Leave additive indexes and old company/binding collections intact pending review. New untagged records cannot safely be made invisible by simply restoring old company-scoped code: a reviewed compatibility mapping or verified backup-based recovery preserving all post-cutover financial entries is required before reopening writes. Never overwrite approved snapshots, drop shared protections or delete post-cutover payments as a shortcut. No production rollback action was executed.
