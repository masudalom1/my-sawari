# Phase 03 — Employee form payload and validation

Date: 2026-12-17. Employee Management continues to use one shared HR dataset and existing authentication/RBAC.

## Findings and fixes

The frontend already omitted some empty fields, but backend validation rejected empty strings for optional references and dates. The form could call `trim()` on an undefined employee code and could omit an incomplete bank section silently. Mongoose errors were reduced to a generic HR error without their safe field paths. Document uploads also rejected an explicitly blank expiry date.

The form payload and backend contract now normalize these cases consistently. The backend validates provided values and required creation fields before opening a transaction. Schema validation remains active inside the transactional save. A schema fallback returns fixed, field-specific messages without exposing submitted values, MongoDB details, encrypted bank fields or stack traces.

## Field contract

| Form field | Request contract and handling |
| --- | --- |
| Employee ID | `employeeCode`: required string on creation, trimmed and uppercased. Leading zeros remain intact. Immutable on edit. |
| Full name | `fullName`: required, trimmed, maximum 150 characters. |
| Mobile number | `mobileNumber`: required phone string; never converted to a number. |
| Alternate mobile / email | `alternateMobileNumber`, `email`: optional; blank values omitted on creation, cleared with `null` on edit. Email is lowercased. |
| Job role / department | `role`, `department`: required job metadata, separate from dashboard permissions. |
| Employment type | `employmentType`: existing supported enum. |
| Joining date | `joiningDate`: required `YYYY-MM-DD` string. |
| Leaving date / DOB | `leavingDate`, `dateOfBirth`: optional date-only strings; blanks omitted on creation or normalized to `null` on edit. Date ordering remains validated. |
| Reporting manager | `reportingManager`: optional employee ObjectId; blank means no manager. Provided IDs require valid syntax and an existing employee without a circular hierarchy. |
| Linked dashboard user | `userId`: optional existing active User ObjectId. `linkedUserId` is accepted as a compatibility alias and converted to `userId`; conflicting aliases are rejected. It is never persisted as a second field. Linking retains its separate permission. |
| Current / permanent address | `currentAddress`, `permanentAddress`: optional structured objects. Blank properties are removed; an empty section is omitted on creation or cleared on edit. |
| Emergency contact | `emergencyContact`: optional structured object. A provided, nonblank section requires name, relationship and valid phone; an entirely blank section remains optional. |
| Monthly salary | `salaryDraft: { monthlyAmountPaise, effectiveFrom, revisionReason }`: optional approved-workflow draft, with exact integer paise and existing compensation grants. Blank drafts are omitted. Approved salary history is preserved. |
| Bank details | `bankDetails: { accountHolderName, bankName, ifsc, accountNumber }`: optional replacement section. Blank objects/inputs keep existing details; explicit API `null` clears them with bank-edit permission. A nonblank section must be complete. Account numbers stay strings and are encrypted by the existing service. Masked account metadata is never submitted as a replacement. |
| Documents / photo | Existing secure multipart upload endpoints after employee save. Empty JSON document placeholders are ignored; nonempty JSON metadata cannot bypass file validation or authenticated storage. Blank document expiry is omitted; provided dates must be valid date-only strings. |
| Employment status | `employmentStatus`: defaults to `onboarding` on creation. Explicit status changes require the existing `employees.deactivate` grant in addition to create/edit permission. Exited statuses require leaving dates; reactivation must explicitly clear the exit date. The existing status endpoint remains available. |

Calendar dates are never converted through a browser-local timestamp or sliced from a UTC conversion. Timestamp inputs are rejected with a field error rather than shifted to another day. Optional ObjectIds are validated only when a value exists. The existing partial unique User-link index excludes null/missing values; multiple unlinked employees were verified in MongoDB.

## Error response and form behavior

Invalid fields return HTTP 400 with `code: EMPLOYEE_VALIDATION_FAILED`, a safe summary and `fieldErrors`, keyed by the actual form fields, for example `reportingManager` or `bankDetails.accountNumber`. Duplicate employee codes and already-linked users return HTTP 409 with their matching field error. Invalid existing references and model-level date failures use the same safe field response.

The UI renders these messages beside the matching inputs using `aria-invalid` and `aria-describedby`, retains unsaved values and stays editable after validation errors. Correcting a field clears its error. Uncertain writes retain the original payload, key and version; validation failures do not enter that flow. Existing summary feedback also shows field errors for secure uploads.

## Changed code

- Frontend: `utils/employeeManagement.mjs`, `_EmployeeForm.jsx`, `_EmployeeProvider.jsx`, `_EmployeeUi.jsx`.
- Backend: `employeeContract.service.js`, `employee.model.js`, `employee.service.js`, `employeeModelIntegrity.service.js`, `employee.controller.js`, `hrOperation.service.js`, the employee-only schema-error response branch in `error.middleware.js`, and the new `utils/employeeValidation.js`.
- Tests: new cross-repository payload/contract and API regressions; expanded employee frontend regressions.

## Verification

- 23 backend unit/model/contract checks passed, including the actual frontend payload passed into backend validation.
- 48 frontend checks passed, including field accessibility, retained edits, private fields, bank payloads, exact salary amounts, upload recovery, permission gates and idempotent retries.
- 41 distinct API checks passed across the focused runs. The initial suite passed 40 checks; the expanded payload suite then passed all 8 of its checks, including the added secure-upload expiry case. Coverage includes multiple unlinked employees, leading-zero IDs, complete and partial optional sections, encrypted bank preservation, reference failures, duplicate linking, transaction rollback, status permissions, existing CRUD/private uploads and unrelated authentication/error behavior.

API logs: `.hr-phase03-form-api-check.log` and `.hr-phase03-form-upload-check.log`. All API tests use disposable MongoDB replica sets and mocked external services. No configured-database records or indexes were changed; no automatic index deployment was added. The separate missing-reviewed-index 503 prerequisite from Phase 01 remains enforced.
