# Phase 02 — Remove remaining HR company dependencies

Date: 2026-12-17. Applies only to the shared Employee Management and Payroll dataset.

## Changes

- Removed the optional `company` schema path and `legacyHrCompanyField` helper from Employee, shared employee financial fields, attendance revisions, payroll settings, HR operation receipts and audit logs. All 12 registered HR models now have no company ownership path, reference, required validator or default. Strict schemas reject company fields on new documents.
- Removed `companyBinding` from the metadata allowed for new HR audit events. Historical audit records remain readable and append-only.
- Removed the historical company-ID equality check from frozen payroll verification. Employee identity, payroll period, original source hash and recomputed itemized amounts must still match. Historical calculation inputs are hashed unchanged; no approved snapshot is rewritten.
- Removed the unused company variable from the attendance summary lookup.
- Fixed upload retry admission to look up receipts by **actor + command namespace + idempotency key**, matching command execution and operation-status lookup. Another actor's receipt cannot suppress a required upload.
- Removed the reporting-manager form hint that implied company membership. Updated direct model test fixtures to create shared records without ownership fields.

## Active employee creation path checked

`app/employees/new` → `_EmployeeForm.jsx` → employee API service / existing Axios authentication → `POST /api/v1/employees` → existing authentication and `employees.create` permission → `hrRequest` actor/configuration metadata → employee controller request allowlist → `mutateEmployee` → `executeHrOperation` → Employee / optional salary draft / operation receipt / audit writes in one MongoDB transaction → basic permission-safe response.

The creation form and API accept no company selector. Optional user linking checks an existing active User and its separate link permission. It does not assign permissions from an employee's job role. Employment terms and payroll-profile fields are stored on Employee; there are no separate active employment-term or payroll-profile Mongoose models requiring a company.

Transactions retain fresh account/RBAC validation, snapshot reads, majority writes, expected-version checks, financial reference checks, audit events and idempotency. Deterministic employee IDs use actor/namespace/key only. Operation-status reads use the authenticated actor and recheck the receipt's required permissions.

## Existing storage and integrations

Removing schema paths does not remove existing BSON fields. Mongoose hydrates historical unknown fields without marking them modified. Validated document saves update changed paths without replacing documents or unsetting historical tags. Replacement and bulk-write bypasses remain blocked. Explicit public projections continue excluding legacy ownership metadata, private documents, bank values and salary fields without their individual grants.

No configured-database records, indexes or collections were changed. No company records, assignments, fallback IDs or default ObjectIds were introduced.

Active HR index definitions are already shared; uniqueness remains global for employee codes, optional account links, employee/date attendance, employee/month payroll and transaction references. The existing reviewed additive index deployment process remains required. This phase neither runs DDL nor bypasses missing-index/transaction guards. The previously diagnosed Add Employee 503 from missing reviewed shared indexes therefore still requires its separate deployment step; see [the Phase 01 diagnosis](hr-add-employee-503-diagnosis.md).

Redis summary keys and TanStack Query identities already use authenticated session, actor, permission revision, grants and validated filters, without HR company assignment. HR changes invalidate shared HR topics. Existing non-HR cache partitions and Socket.IO delivery rooms were preserved.

## Search disposition

The requested company-scope identifiers have no matches in active HR models, controllers, services, routes, validation, or frontend form/query modules after this cleanup. Remaining uses of the word `company` are deliberately distinct:

- Output sanitizers exclude historical metadata; `hrFilter` rejects an ownership selector rather than requiring one.
- Employer-confirmed statutory obligations, lawful deduction policies, approved payment modes and shared payment-term inheritance remain enforced. `companyAttendanceDate` is a pure timezone helper, with no company lookup or assignment.
- Historical test fixtures, frozen historical calculation evidence and earlier architecture documents describe prior storage.
- The existing unapplied `HR_FUTURE_INDEX_REQUIREMENTS` report entry for the unimplemented `payrollRuns` collection is outside `HR_ALL_INDEXES` and remains untouched. No runtime model or deployed-index requirement uses it.
- Company ownership in Bookings, Payments, Revenue, Expenses, Vehicles, Memberships, Wallet and generic realtime infrastructure remains unchanged.

## Validation

Focused model/contract/calculation tests passed (29 checks), including all-model ownership rejection, historical hydration, frozen-source hash/employee/period tamper detection and unchanged exact monetary calculations.

API regressions passed (71 checks, zero failures) on disposable local MongoDB replica sets with fake external services, never the configured database. They cover company-free creation, actor-specific receipt lookup/status/replay, same-key uploads by different administrators, historical-tag preservation on edits, RBAC revocation, rollback, private assets, attendance corrections, advances, adjustments, salary settings and immutable approved payroll. Together with the focused tests, **100 checks passed**. The API regression log is `.hr-phase02-scope-removal-check.log`.
