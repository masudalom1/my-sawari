# Phase 03 — Employee CRUD, authorization and backend APIs

Employee HR records now use `/api/v1/employees`. Existing `/api/v1/auth/employees` endpoints continue to manage dashboard User accounts. Employee job roles never grant account roles or permissions, and employee creation does not create a User, wallet, expense or payment. This phase adds backend APIs only; it does not add employee pages, attendance operations, payroll approval operations, salary calculation or payment processing.

## Routes and permissions

All routes use the existing JWT/cookie authentication, verified Company/User binding and **`page.employees.view`**. Company is derived on the server; body/query company selectors are rejected. Every response is `Cache-Control: private, no-store`. Cross-company and nonexistent resources both return 404. HR permission policy reads bypass the global authorization cache, so each request sees the current role policy and overrides; unrelated routes keep their existing cache behavior.

| Method and path after `/api/v1/employees` | Additional grants / behavior |
| --- | --- |
| `GET /` | Compact directory, filters and bounded pagination |
| `POST /` | `employees.create`, plus the field-specific grants below |
| `GET /summary` | Filtered status counts; the sole Redis-eligible employee response |
| `GET /:id` | Basic employee profile; optional explicitly authorized includes |
| `PATCH /:id` | `employees.edit`, plus field-specific grants |
| `PATCH /:id/status` | `employees.deactivate` for activation, suspension and other employment status changes |
| `GET /:id/history` | `employeeAudit.view`; safe company/employee audit metadata |
| `POST /:id/profile-image` | `employees.edit`; multipart image upload |
| `GET /:id/profile-image` | Authenticated image bytes, no storage URL |
| `POST /:id/documents` | `employeeDocuments.create`; multipart document upload |
| `GET /:id/documents/:documentId` | `employeeDocuments.view`; authenticated attachment download |

Permission names in the table are suffixes of `page.`. Guards and field checks use the existing central registry. There are no new automatic role grants and no new dashboard navigation entries.

| Private category | Read via `GET /:id?include=...` | Write grant in addition to employee action |
| --- | --- | --- |
| DOB, current/permanent addresses, emergency contact | `include=private` + `employeePayrollProfiles.view` | `employeePayrollProfiles.edit` |
| Masked bank metadata | `include=bank` + `employeePayrollProfiles.viewBank` | `employeePayrollProfiles.edit` **and** `employeePayrollProfiles.viewBank` |
| Effective approved salary components | `include=salary` + `compensation.view` | No salary mutation through employee CRUD |
| Document metadata and protected download paths | `include=documents` + `employeeDocuments.view` | Separate upload route with `employeeDocuments.create` |
| Existing User link or unlink | Basic profile includes the optional ID, without populating account data | `employees.linkUser` |

Includes can be combined, for example `include=private,salary`. Missing any requested permission returns 403; a response never quietly includes additional private categories. Default list/detail/mutation DTOs omit DOB, addresses, emergency contacts, documents, bank fields and salary references/components. DOB and the salary pointer are also excluded by default at the Mongoose projection layer. No Employee fields are joined into login, User directories or other general account responses.

Existing registered permissions for attendance (`attendance.view/edit/import/approve/lock`), salary (`compensation.view/create/approve`), payroll approval (`payroll.approve/post`) and payment handling (`employeePayments.create/prepare/confirm/reverse`) remain independently configurable through the existing RBAC APIs. Employee grants do not imply these grants. Their business endpoints remain outside Phase 03.

## Directory and profiles

`GET /` accepts only:

- `q`: literal prefix search, 2–80 characters, on normalized full name, employee code, mobile or email. Regex syntax is escaped. Names use NFKC/uppercase normalization; existing records without a search key have a company-scoped fallback until an explicitly reviewed backfill.
- `role`, `department`: exact trimmed designation/department values, up to 100 characters.
- `employmentStatus`: one schema-defined status.
- `joiningFrom`, `joiningTo`: inclusive valid `YYYY-MM-DD` bounds.
- `page`: positive page, default 1; `limit`: 1–100, default 25. Offset is capped at 10,000.
- `after`: immutable employee code cursor, exclusive; cannot be combined with `page`. Use the previous response's `pagination.next`.

Results sort by employee code, whose company-scoped unique index provides stable order. Example response:

```json
{
  "success": true,
  "data": {
    "employees": [{ "id": "...", "employeeCode": "E001", "fullName": "Employee Name", "role": "Driver", "department": "Operations", "employmentStatus": "active", "version": 4 }],
    "pagination": { "limit": 25, "page": 1, "total": 1, "hasMore": false, "next": null }
  }
}
```

The compact DTO also includes work contact fields, employment dates/type, optional manager/User IDs and the authenticated profile-image path. Returned asset paths are relative to the existing API client base (for example, `/employees/:id/profile-image`); fetch them through authenticated Axios with `responseType: "blob"`, following the existing expense-attachment convention. It never returns a company ownership object or populated User. Detail adds alternate contact and timestamps. `GET /summary` accepts the same filters without pagination and returns `{ total, byStatus }`, containing counts only.

All directory queries begin with a verified company predicate, use narrow projections/`lean()` and bounded pagination, and have a five-second database limit. Seven additive employee indexes support designation, department, status/code, joining dates and name/mobile/email prefix search. Counts and legacy-name fallback still have work proportional to the matching company data; this implementation does not claim a production load-test result.

## Create, update and lifecycle contracts

Every mutation requires an `Idempotency-Key` of 16–100 ASCII letters, digits, underscores or hyphens. Updates/status/uploads also require a strong `If-Match` version header, for example `If-Match: "4"`, using the version from the last employee response. Detail and JSON mutations expose that version as ETag as well. Missing version returns 428; stale version returns 409. Versions are opaque monotonic integers and can advance by more than one within a command.

`POST /` requires `employeeCode`, `fullName`, `mobileNumber`, `joiningDate`, `role`, `department`, `employmentType`. Optional basic fields are email, alternate mobile, leaving date, reporting manager and User ID. Private profile/bank fields require their own grants. New employees start as `onboarding`; activation uses the status route. Codes are trimmed, uppercased, unique per company and immutable. Required/value/date validation comes from the model and request contract. Unknown fields, arrays, query operators, client timestamps, permissions, passwords, company, profile-image URLs, document arrays and salary pointers are rejected.

`PATCH /:id` accepts only editable basic/private fields. `userId: null` explicitly unlinks an account. A linked account must be active with a valid reviewed binding to this same company; matching a business-name string alone is insufficient. A manager must be an Employee in the same company, and reporting cycles are rejected. No User role, permission, authentication or account-status field changes with an employee update.

Bank writes accept `{ accountHolderName, bankName, ifsc, accountNumber }`. The server encrypts the account number with AES-256-GCM and a domain-separated key derived from the existing `EXPENSE_ENC_KEY`; no new account system or secret default is created. An unset, placeholder or shorter-than-32-character secret fails bank writes with 503. The envelope key ID is `employee-bank-v1`. The API returns bank name, holder, IFSC and last four digits only to bank-view-authorized readers; it never returns ciphertext, encryption metadata or the complete account number. Key changes/rotation require a separate reviewed migration; this phase does not edit `.env`.

`PATCH /:id/status` accepts `employmentStatus` and optional `leavingDate`. Supported statuses are `onboarding`, `active`, `on_leave`, `suspended`, `terminated`, `resigned`, `retired`. Exit statuses require a leaving date. Reactivation from an exit requires explicitly clearing the date with `leavingDate: null`. Employment-date changes that alter approved/posted payroll periods are rejected by the existing model guard. Deactivation changes the employee record only, retaining salary, attendance, payment and audit history and leaving a linked account's access unchanged. There is no hard-delete endpoint, including for employees with financial history.

JSON mutation responses contain a basic employee DTO and an immutable operation receipt. Creation returns 201; a same-key/same-payload replay returns 200 and `operation.duplicate: true`. Changing actor, target, payload, permissions or expected version under a used key conflicts. New employee IDs are stable for retries of one company/actor/key. There is no automatic employee-code generator or collision-prone client code counter.

Writes reuse `executeHrOperation`: fresh active company/account/binding validation, explicit permission checks, expected-version reservation, full model validation, scoped references, majority transaction commit and atomic safe audit/operation receipt. External storage work occurs outside callbacks that MongoDB can retry. Mutation bodies, connection details and private error values are not logged. Model validation errors return generic safe HR errors; domain conflicts carry static messages without input values.

To resolve an interrupted result, poll `GET /api/v1/hr/operations/:namespace/:key`. Namespaces are `employee.create`, `employee.update`, `employee.status`, `employee.profileImage`, `employee.document`. Operation reads still require the original actor and current original grants. `not_confirmed` is not proof that a command failed; replay the same key/payload/version rather than submitting a new financial or file action blindly.

`GET /:id/history` accepts `limit` 1–100 (default 25), and optional paired `before` ISO timestamp and `beforeId` cursor. It returns employee-master event action, actor ID, safe change categories, versions and timestamp, with a next cursor. It does not expose payloads, raw before/after values, file keys, salary amounts or account data. Financial child-model audit/report endpoints remain later-phase work.

## Private upload lifecycle

Uploads use multipart `file`; documents additionally require `type` (lowercase identifier, up to 50 characters), with optional `expiresOn`. Profile uploads accept no other form fields. Files are capped at 5 MiB, one file per request, with bounded form fields/parts, 30 uploads per user per 15 minutes and four active upload handlers per process. Authentication, route permission, employee ownership, expected-version checks, reviewed constraints and transaction capability run before multer/storage work.

JPEG, PNG and WebP images are signature checked and decoded with Sharp, constrained to eight million input pixels, stripped of metadata and re-encoded to WebP. Profiles fit 512×512 and document images fit 2048×2048, without enlargement. PDFs require a PDF 1.x/2.0 signature and EOF marker and are served only as attachments. These are format/content checks, not a malware-scanning service.

All stored assets use the existing Cloudinary service with `resource_type: raw`, `type: authenticated`, random server-generated company/employee-scoped keys and overwrite disabled. This delivery combination and signature requirement were checked against [Cloudinary's resource/delivery documentation](https://cloudinary.com/documentation/ts_how_to_view_resource_type_and_delivery_type). Neither provider URLs nor storage keys reach API responses. These files never enter the public `/uploads` directory. Byte retrieval validates the stored scope/path, fetches only signed HTTPS assets on the configured provider host with redirects disabled and bounded size/timeout, and requires current API authorization. Documents validate the stored content digest. Download responses are no-store, nosniff, sandboxed attachments; private profile images are authorized inline WebP.

Uploads precede the database command. A duplicate receipt avoids uploading again; competing attempts use separate candidate assets and clean up a losing candidate. Known rejected/aborted commands attempt private-asset cleanup. A confirmed asset is retained even if the following response read fails. Successful profile replacement attempts removal of the previous validated owned asset. Unknown commit results return 503 with `EMPLOYEE_OPERATION_UNCONFIRMED`, retain potentially referenced assets and direct the client to operation status. Provider outages/process crashes can leave private orphans; operational reconciliation must compare assets under `my-sawari/hr/<company>/<employee>/` against database references before removal. No automatic sweeping or production deletions were run. Legacy/public profile assets require explicit ownership review or replacement, and are not fetched through an arbitrary-URL proxy.

## Eligible caching and safe deployment

Only `GET /summary` can use the existing Redis read-through transport, for 15 seconds. It contains counts, not contact, payroll or document data. Every request is authenticated, company-resolved and authorized before consulting Redis. Cache identity binds company ID, authoritative company write version, actor, binding, effective HR grant set and serialized filter values (including regex source/flags). Every HR command already increments the company version in the same transaction, so post-write requests cannot reuse a pre-write summary, including across backend instances. No TTL or Redis flag is used for ownership, balance, version or permission decisions. Redis-disabled/unavailable behavior reads MongoDB through the existing bounded transport fallback. The response remains private/no-store for browsers/CDNs.

The employee router is mounted before the legacy global write tracker, avoiding broad domain/finance invalidations. Existing authorization-lock User updates still pass through the normal change stream and can retire authorization lookup caches; that safety behavior is preserved. Existing users, wallet, expense, transaction and payment modules retain their behavior. Native/direct database maintenance that bypasses the HR boundary must invalidate/bump company versions before allowing summary caching; ordinary application writes cannot use that bypass.

No production database was connected or migrated, and no indexes or role grants were applied. All new indexes are declarative with automatic DDL disabled. The combined index plan is now **39 indexes**, seven more than Phase 02. Before production writes, follow the reviewed plan/digest/preflight/apply process in `hr-phase02-database-models.md`, using a **new** `--scope=all` plan; an old reviewed 32-index artifact fails source-definition comparison. The employee write guard fails closed until all constraints exist. Never call `syncIndexes` or silently repair records. Review legacy Employee schema compatibility/search-key backfill separately; the read fallback avoids requiring an automatic backfill.

Validation uses offline schema/contract tests and disposable local MongoDB replica sets with mocked Cloudinary/messaging and Redis disabled. Tests cover actual unique constraints, field grants and revocation, tenant isolation, current salary visibility, bank encryption, idempotency, versions, upload validation/download authorization, concurrent upload rollback and preserved finance model boundaries. No production storage upload, deployment, load test, payroll mutation API or frontend implementation is part of Phase 03.

Validation result: **80 targeted tests passed**, counting parent tests; one optional live-Redis test was skipped. The suites comprise 23 employee/schema/HR/registry tests, 25 replica-set employee API/model/foundation tests, and 32 existing authorization/cache regressions. The index planner was exercised offline and reported 39 required indexes with `appliesIndexes: false`.

```powershell
node --test --test-isolation=none tests/employee-contracts.test.mjs tests/employee-models.test.mjs tests/hr-contracts.test.mjs tests/rbac-permission-registry.test.mjs
node --test --test-concurrency=1 tests/employee-api.test.mjs tests/employee-models-integration.test.mjs tests/hr-foundation.test.mjs
$env:REDIS_ENABLED = 'false'
$env:TEST_REDIS_URL = ''
node --test --test-concurrency=1 tests/auth-cache.test.mjs tests/auth-cache-flight.test.mjs tests/redis-read-cache.test.mjs
```
