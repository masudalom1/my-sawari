# Phase 01 — Add Employee 503 diagnosis

**Resolution update:** The later corrective request authorized deployment of the missing shared indexes. The configured database now passes every HR readiness check. See [the completed repair](hr-remediation-2026-12-17.md) for deployment evidence, Redis fixes and performance changes. The findings below document the original failure.

Date: 2026-12-17. Scope: inspect the failing workflow and add sanitized diagnostics. No company scope was reintroduced. No configured-database records, indexes, permissions or collections were changed.

## Exact root cause

The shared-HR index deployment has not been applied to the backend's configured database. All 45 required shared HR index definitions are missing/non-equivalent, including the four foundation indexes checked before any employee transaction starts:

- hr_shared_operation_idempotency
- hr_shared_operation_actor_history
- hr_shared_audit_entity
- hr_shared_audit_actor

The frontend's configured API target resolves to http://localhost:5000/api/v1. The failing action is POST /api/v1/employees. The user confirmed its actual Network status is **503 Service Unavailable**, rather than 500.

The same prerequisite guard, invoked read-only against the configured database, throws:

```text
ApiError: HR writes require reviewed database constraints
statusCode: 503
reason: HR_OPERATION_CONSTRAINTS_NOT_READY
stage: index_constraints
transaction: not_started
source: src/services/hrConstraints.service.js:44:63
caller in employee operation flow: src/services/hrOperation.service.js:77
```

The exception occurs before the transaction capability check, transaction start, employee save, salary draft save, operation receipt and audit writes. The request therefore cannot commit a new employee through this failing path. No successful employee.create receipts were observed in the preceding hour; that aggregate count is supporting evidence, not a substitute for the prerequisite/control-flow proof.

The original server logger retained only statusCode. The source frames above were recovered by invoking the same guard read-only, with a separate authenticated HTTP reproduction against a disposable database in the same missing-index state. The user's real request body/token was not captured, replayed or impersonated.

## Why the screen says Internal Server Error and uncertain save

src/middlewares/error.middleware.js deliberately replaces HR server-error messages for every status >= 500 with Internal Server Error, including this known 503 prerequisite failure. This hides the useful internal readiness reason.

dashboard-my-sawari/utils/employeeManagement.mjs:79 defines employeeWriteUncertain as no response OR HTTP status >= 500. Thus this 503 enters the same conservative state used for a network failure or ambiguous commit. The form retains its original payload/key, displays Check save status and Retry original request, and does not automatically send a second creation request.

This screen is not evidence that MongoDB committed the employee. For this particular failure, execution never reaches the transaction.

## Complete traced request path

1. app/employees/new/page.jsx uses the existing create PermissionGate and _EmployeeForm.jsx. The form validates editable fields and optional exact-paise salary, prepares optional file uploads for after the initial save, and submits employeeCommand with kind=create.
2. _EmployeeProvider.jsx's useEmployeeCommand stores one unresolved payload and idempotency key. services/employees.js sends POST /employees as JSON with Idempotency-Key, the existing authenticated Axios instance, an AbortSignal and a 30-second timeout.
3. services/api.js resolves NEXT_PUBLIC_API_URL, validates the current auth session and keeps existing JWT/cookie behavior. It does not automatically replay unsafe writes. No company argument/header is required.
4. src/routes/employee.routes.js runs existing protect/requirePermission checks, then ordinary hrRequest actor/timezone metadata and the specific employee-create permission.
5. employee.controller.js's jsonMutation validates query/body and command identity, computes explicit write permissions and calls mutateEmployee.
6. employee.service.js rechecks those grants, derives the employee ID from actor/command/key, prepares audit metadata and calls executeHrOperation.
7. hrOperation.service.js validates actor, command identity, expected version, audit shape and payload hash, then calls assertHrConstraints at line 77.
8. hrConstraints.service.js:44 checks the installed index metadata against HR_FOUNDATION_INDEXES. It throws the observed ApiError(503) because none of the four required shared definitions is installed/equivalent.
9. The error middleware returns HTTP 503 with the generic HR error message. New diagnostics add an opaque diagnosticId to the response and X-HR-Diagnostic-Id header, while internal sanitized logs identify the stage, class, safe reason and source frames.
10. Axios rejects the 503. employeeWriteUncertain returns true, so the form stays in the uncertain state even though the recorded failure happened before a transaction.

The successful continuation, verified in the existing disposable-database API tests, remains: transaction support probe → transaction → fresh active-user and RBAC checks → same-actor receipt lookup/replay → employee and optional salary draft saves → receipt and audit persistence → majority commit → basic employee response read → 201/200 response. The diagnostics distinguish these stages without changing their behavior.

## Operation status, audit and cache

Check save status calls GET /api/v1/hr/operations/employee.create/ORIGINAL_KEY with the same authenticated actor. readHrOperation searches actor + namespace + key and verifies the recorded permissions if a receipt exists. A missing receipt returns status=not_confirmed. Absence alone is intentionally not used as proof that an arbitrary in-flight request failed.

For the reproduced missing-index request there is no receipt because the transaction was never started. Employee, receipt and audit collection counts remain zero in the isolated reproduction. The original idempotency key remains important; creating a fresh key is not an appropriate way to resolve ambiguous financial writes.

Audit events and operation receipts remain append-only within the transaction. No partial employee/salary/audit commit occurred in the reproduced failure.

Redis is not the source of the 503. Employee creation does not commit through Redis; MongoDB is authoritative. Existing request tracking may conservatively invalidate a cache before a write, but its finish handler returns without publishing successful mutation events when status >= 400. This error originates directly from the MongoDB index readiness guard.

## Models and other inspected causes

Actual source contains Employee, EmployeeSalaryStructure, EmployeePayrollSettings, HrOperation, EmployeeAuditLog and the implemented attendance/payroll/advance/payment/adjustment models. There is no standalone EmployeeEmploymentTerm or EmployeePayrollProfile model in this implementation. Employment/private/bank/document fields live in Employee; compensation history lives in EmployeeSalaryStructure.

Read-only configured checks found:

| Check | Observed result |
| --- | --- |
| Shared foundation constraints | Not ready; 4 missing definitions |
| All shared HR definitions | Not ready; 45 missing/non-equivalent |
| Employee-model constraints | Not ready |
| MongoDB topology | Replica set |
| Read-only snapshot transaction capability | Available |
| Bank encryption configuration validation | Configured |
| Applied employee.create receipts in preceding hour | 0 |

The transaction probe starts and aborts a snapshot **read**; it writes no employee or financial record. No connection URI, host credentials, encryption key, user ID, employee fields or individual receipt contents are printed by the inspector.

Schema validation and optional user/salary/bank writes are downstream of the failing guard and therefore are not the cause of this 503. JWT/RBAC remain required and do not use company assignment.

## Diagnostic changes made

- Added src/utils/hrDiagnostics.js: per-request opaque correlation ID, allowlisted stage/reason/error class/driver codes and labels, plus repository-relative existing-file stack locations. It excludes raw messages, request bodies, headers, entity/user/operation IDs, duplicate-key values, query contents, external stack paths and credentials. Multiline error-message content is stripped before extracting stack frames.
- Updated src/middlewares/error.middleware.js: attach correlation IDs to HR 5xx responses and log only the sanitized diagnostic object. Generic private client errors remain redacted; stack traces are not exposed to the browser.
- Instrumented src/controllers/employee.controller.js, src/services/employee.service.js and src/services/hrOperation.service.js with safe execution stages. Diagnostic observers cannot change command outcomes. Successful commits and majority-confirmed receipt replays are marked committed; an unconfirmed transaction is never described as committed.
- Added scripts/diagnose-employee-create.mjs. Without arguments it is offline and loads no credentials. --inspect-configured performs only configured metadata/read checks and an aborted read transaction; it never creates indexes, collections, employees or receipts.
- Added tests/employee-create-diagnostics.test.mjs for privacy and authenticated missing-index reproduction, including receipt-status behavior.

No frontend formula, retry semantics, permission grant, company-binding mechanism, financial calculation or index definition was changed in this diagnostic phase.

## Verification

The initial focused run passed 12 tests: the existing employee API suite plus the new diagnostic privacy and 503 reproduction checks. This covers successful creation with reviewed indexes installed in disposable MongoDB, banking/document privacy, salary draft handling, idempotency, concurrency and rollback.

The final focused rerun passed both diagnostic tests. It verified the operation-status endpoint returns HTTP 200 with not_confirmed for the rejected request, and captured sanitized HTTP stack frames at hrConstraints.service.js:44:63, hrOperation.service.js:77:3 and employee.controller.js:30:21. Live configured-database inspection is read-only; all test writes use disposable replicas and fake external upload services.

## Required remediation after this phase

Employee creation remains blocked until the required shared HR indexes are reviewed and deployed. Removing the guard, restoring company scope or treating every 503 as a successful save would compromise integrity.

Follow docs/hr-shared-access-correction.md, Explicit safe index deployment plan:

1. Generate the explicit read-only inventory and duplicate preflight for the approved database target.
2. Review conflicts across employee codes/user links, global settings revisions, actor idempotency, payroll/attendance periods and payment/reversal identifiers. Resolve conflicts only through a separately approved data plan.
3. Apply the reviewed additive shared indexes with the existing plan digest/review-reference safeguards; do not run syncIndexes or automatically drop old constraints/collections.
4. Verify both foundation and employee-model readiness, then use the original operation identity to reconcile/retry appropriately.
5. A subsequent UI/API correction can expose a safe machine-readable precondition-failure code and distinguish a server-confirmed not-started operation from genuinely unknown commit outcomes. Keep ambiguous transaction/network handling conservative.

No index apply or database repair was performed in Phase 01.
