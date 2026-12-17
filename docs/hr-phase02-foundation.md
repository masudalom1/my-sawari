# Phase 02 — HR foundation completion and operating notes

Date: 16 December 2026 (Asia/Kolkata).

**1. Completion status**

Phase 02 source implementation is complete. Production activation is pending reviewed company onboarding and index installation. No production records, indexes, credentials, deployments, or financial calculations were changed. Phase 03 was not started. There are no employee CRUD, attendance, payroll calculation, salary payment, or document upload features in this phase.

**2. Backend files created**

- `shared/hrPermissions.mjs`
- `shared/payrollConfiguration.mjs`
- `src/config/hrIndexes.js`
- `src/models/hrSchema.js`
- `src/models/company.model.js`
- `src/models/companyUserBinding.model.js`
- `src/models/hrOperation.model.js`
- `src/models/employeeAuditLog.model.js`
- `src/middlewares/companyScope.middleware.js`
- `src/services/companyScope.service.js`
- `src/services/hrConstraints.service.js`
- `src/services/hrOperation.service.js`
- `src/routes/hr.routes.js`
- `scripts/lib/hrMigrationPlanning.mjs`
- `scripts/lib/hrCompanyBindingPlan.mjs`
- `scripts/plan-hr-indexes.mjs`
- `scripts/migrate-hr-indexes.mjs`
- `scripts/plan-hr-company-bindings.mjs`
- `tests/hr-contracts.test.mjs`
- `tests/hr-foundation.test.mjs`
- `docs/hr-phase02-foundation.md` (this report)

**3. Backend files modified**

- `shared/rbacPermissionRegistry.mjs`: registers the HR permission families and action metadata.
- `src/app.js`: mounts the read-only HR router before write tracking and the 404 handler.
- `src/middlewares/requirePermission.middleware.js`: adds `requireAllPermissions`; existing OR behavior is unchanged.
- `src/middlewares/error.middleware.js`: suppresses private HR error details, stacks and balance metadata.
- `src/utils/requestLogging.js`: redacts HR operation identifiers and query parameters in request logs.
- `tests/rbac-permission-registry.test.mjs`: updates the canonical permission snapshot and recognizes the explicit HR catalogue guard. Also includes Team Expense keys already present in source but absent from its old snapshot.

**4. Frontend files created**

- `app/shared/hrPermissions.mjs`
- `lib/hrQueryScope.mjs`
- `lib/queries/hrContext.mjs`
- `lib/queries/useHrContext.mjs`
- `services/hr.js`
- `utils/hrContext.mjs`
- `tests/hr-foundation.test.mjs`

**5. Frontend files modified**

- `app/shared/rbacPermissionRegistry.mjs`: matches backend permission keys and action definitions.
- `components/fleetNavigation.mjs`: prepares the Employee Management group and icons; unimplemented destinations remain hidden.
- `lib/queryKeys.mjs`: adds HR resources and optional verified HR identity fields without changing legacy keys.
- `app/settings/_SettingsClient.jsx`: explicit bulk selection includes configurable foundation permissions. It remains an unsaved draft until the existing confirmation/save flow runs.
- `tests/settings-navigation.test.mjs`: verifies explicit HR grants through the existing role editor.

**6. New database collections**

| Model | Collection | Purpose |
| --- | --- | --- |
| Company | `companies` | Immutable HR company ID, legal/display name, policy namespace, currency/timezone, reviewed root references |
| CompanyUserBinding | `companyUserBindings` | Reviewed link to an existing User, validity, verification and audit metadata |
| HrOperation | `hrOperations` | Immutable committed operation receipt, hash, actor, permissions and resource references |
| EmployeeAuditLog | `employeeAuditLogs` | Append-only safe business event metadata |

All four models disable automatic collection/index creation. The application does not provision them at startup. Fixture tests create collections only in temporary MongoDB instances. No new production collection was created by this work.

Append-only guards cover Mongoose saves, updates, deletes and bulk mutations. They do not make privileged direct database access tamper-proof; production database privileges and retained backups must protect these collections independently.

Employee records remain a separate future collection. Existing account APIs and User schema were not repurposed or extended with employment fields.

**7. Company resolution and resource boundaries**

The router uses existing authentication, then `companyScope`, then existing registered permission checks. Scope resolution reads the active User fresh, requires exactly one active reviewed binding, validates its effective interval and account-history snapshot, and resolves the explicitly referenced verified active Company.

The binding evidence must match the User's current `businessName` and `createdBy`; its reviewed root must be among the Company's verified ownership references. Neither a submitted company ID nor a branch/creator fallback can create HR access. Super Admin follows the same binding requirement.

Existing RolePermission records use `businessName` as their policy namespace. The new Company's `rbacBusinessName` explicitly identifies that existing namespace. Independent verified companies cannot share it: the resolver rejects ambiguity even before indexes are installed, and a partial unique index enforces it afterward. This is a policy-consistency check after explicit ownership verification, not an inference that matching names establish ownership. Legal/display company names need not be unique. Ambiguous legacy namespaces require owner review; no existing name is changed automatically.

`companyFilter` encloses caller filters in an AND with the company constraint. `findCompanyResource` returns generic 404s for unauthorized or missing records. `requireCompanyUser` verifies account links without disclosing another company. `companyPipeline` starts with the company constraint, checks nested facets, and rejects joins, unions, collection-reading and write stages that would require a separate reviewed company-safe implementation.

Future document, attendance, salary, report and financial APIs must use this boundary and these helpers. Future workers must resolve a fresh scope from an authorized acting identity and compare it with the job's stored company; serialized scope objects are not accepted as trusted scopes. No workers or financial endpoints are activated here.

**8. RBAC permissions**

45 canonical keys are added across 13 families:

| Family | Actions after `page.<family>.` |
| --- | --- |
| employees | view, create, edit, deactivate, linkUser |
| employeeDocuments | view, create, verify, archive |
| employeePayrollProfiles | view, edit, viewBank, verifyBank |
| attendance | view, edit, import, approve, lock |
| compensation | view, create, approve |
| advances | view, create, approve, waive |
| payrollAdjustments | view, create, approve |
| payroll | view, calculate, approve, post, reopen, close |
| employeePayments | view, create, prepare, confirm, reverse |
| payrollReports | view, export |
| payrollSettings | view, edit |
| employeeAudit | view |
| myEmployment | view |

No ordinary role receives a default HR grant. The existing Super Admin virtual policy remains unchanged. Administrators configure grants through the existing Roles & Permissions page and existing APIs; no policies are seeded by this phase. Existing allow/deny/inherit precedence remains in force, including denial of an allow override when its role permission is unconfigured.

Use `requireAllPermissions(P.employees.view, P.employeeDocuments.view)` when both grants are required. Passing an array to existing `requirePermission` continues to mean ANY; the HR context endpoint intentionally permits ANY registered HR grant.

**9. HR API contract**

`GET /api/v1/hr/context` accepts no company selectors or query parameters. It returns `Cache-Control: private, no-store` and the established `{ success: true, data: ... }` envelope:

```json
{
  "success": true,
  "data": {
    "company": {
      "id": "<verified-company-object-id>",
      "displayName": "<authorized-company-name>",
      "currency": "INR",
      "timezone": "Asia/Kolkata"
    },
    "modules": {
      "employees": { "implemented": false, "authorized": true }
    },
    "capabilities": {
      "foundation": true,
      "companyVerified": true,
      "databaseConstraintsReady": false,
      "financialWritesEnabled": false,
      "operationStatus": true
    },
    "payrollConfiguration": {
      "available": false,
      "ready": false,
      "contractVersion": 1,
      "missing": ["<required-policy-names>"]
    }
  }
}
```

The real response includes all 13 modules. Every module's `implemented` value is false in Phase 02. Authorization metadata reflects the current effective grants. No ownership evidence, bank details, employee financial information or infrastructure credentials are returned. Unauthenticated requests return 401; unverified company access and missing HR grants return generic 403s.

`GET /api/v1/hr/operations/:namespace/:key` is an authoritative primary/majority status read. It is restricted to the verified company, original actor, and original operation permissions. It returns committed resource references or `status: not_confirmed`. Absence does not establish that an in-flight transaction failed. The key and namespace are redacted from application request logs.

The internal `executeHrOperation` requires an explicit HR permission set, stable key, JSON payload and expected version. The hash binds payload, expected version and target model/ID. It revalidates company/account/permission access, gates on installed constraints and usable transactions, serializes relevant scope records, and commits the resource update, receipt and audit together. Same-key equivalent commands replay the receipt; changed payload/target/actor/grants conflict. Conditional version updates reject stale commands. Transaction callbacks are DB-only and may be retried by MongoDB. Aborted work creates no successful receipt; unknown commits must be reconciled. Error classification uses a finite safe vocabulary rather than driver messages.

**10. Index migration requirements**

Nine reviewed foundation indexes cover verified company ownership/policy namespace, one active binding per User, company/user binding history, operation idempotency/history and company-scoped audit lookups. Five future requirements cover employee codes, optional User links, daily attendance, regular monthly payroll and payment-operation uniqueness. Future indexes are planning metadata only.

From the backend directory, these are offline dry runs and do not load credentials or connect to a database:

```powershell
node scripts/plan-hr-indexes.mjs
node scripts/migrate-hr-indexes.mjs
node scripts/plan-hr-company-bindings.mjs
```

Online inspection is opt-in and read-only:

```powershell
node scripts/plan-hr-indexes.mjs --inspect --database=VERIFIED_DATABASE_NAME
node scripts/plan-hr-company-bindings.mjs --inspect --database=VERIFIED_DATABASE_NAME
```

These online commands were not run against production. Confirm ownership of the four collection names and the database target before review. Preserve the inspected index plan as UTF-8 JSON, review its target, definitions and conflicts, and compute the SHA-256 of the exact saved bytes. Applying indexes requires all of the following arguments:

```powershell
node scripts/migrate-hr-indexes.mjs --apply --database=VERIFIED_DATABASE_NAME --review-reference=APPROVED_REVIEW_REFERENCE --plan=REVIEWED_PLAN_PATH --sha256=REVIEWED_FILE_SHA256
```

The tool verifies the plan's target, source definitions and digest, refuses conflicts, and creates only missing foundation indexes. It never drops, syncs, renames or alters existing indexes. Index creation is not an atomic batch; if one creation fails, inspect again and review the partial result. Never remove a unique constraint to force application. No apply command was executed in this phase.

Each financial helper checks actual installed constraint metadata at the write boundary. Neither a Redis flag nor a previously successful check enables subsequent writes after constraints are removed. The public context always reports financial writes disabled during this foundation phase.

**11. Company-binding migration requirements**

The binding planner accepts an explicitly selected read-only database or `--input=SNAPSHOT_PATH` containing sanitized `users`, `audits`, and `bindings`. It walks creator chains, checks available creation evidence, and flags missing creators, cycles, depth limits, changed business history, inactive accounts, multiple roots sharing a legacy policy name and duplicate active bindings. It emits IDs/reason codes, not email, mobile, passwords or account details.

Every proposed binding requires explicit review, including an apparently unambiguous root. The planner never creates companies, verifies ownership, activates bindings, renames accounts or produces automatically applicable bindings. A reviewer must establish legal/display identity, approved root references, policy namespace, user membership, validity, actor and evidence references before a separately approved provisioning step. Historical financial ownership remains governed by the old modules.

**12. Cache and Redis status**

The new opt-in `useHrContext` hook reuses AccessContext, the existing Axios client, shared QueryClient and protected request lifecycle. It is not mounted globally, so existing navigation starts no new HR network requests. The context display policy permits 15-second TanStack reuse. Legacy private keys are unchanged; HR data keys add the verified Company ID and exact HR grant set to existing user/session/role/permission revision and filter identity.

`hrReadOptions` is the mandatory wrapper for future HR reads. Context changes cancel/remove old HR results, and late signal-ignoring completions cannot publish them. Scope validity also checks the existing session generation, so logout and permission invalidation retire old scope handles. Failed context authorization erases dependent HR queries. No salary, bank, document or context data is persisted to localStorage; no JWT enters keys. The scope registry holds only lifecycle identity metadata, not another copy of server data.

The existing private server-memory cache and Redis source are preserved. Inspection found the distributed Redis implementation but no active import from `responseCache.js`/`server.js`, and no redis dependency in the inspected package manifests. This phase adds no Redis client, dependency, database or distributed financial state and does not silently activate that code. Current HR scope/decisions are authoritative database reads. Context metadata is not reused by the server as authorization. No production Redis diagnostic or performance audit was run. The 20ms warm-navigation stretch goal was not benchmarked or claimed; no additional fetches are introduced on existing pages.

**13. Focused validation**

- New backend HR contract/security/integration coverage: 15 passing tests, including nested integration cases, using temporary replica-set fixtures. Coverage includes unbound Super Admin denial, duplicate legacy policy namespace denial, cross-company resources/linking/aggregates, explicit AND versus legacy OR, sensitive-grant defaults, index gates, same-key concurrency, changed-target conflicts, stale versions, rollback, immutable history, validity/revocation and safe operation status.
- Existing backend registry, role-model and RBAC-management coverage: 14 passing tests. Account APIs retain their existing authorization and response behavior.
- Frontend HR/cache lifecycle coverage and existing native-query coverage: 19 passing tests. Existing sidebar route/access checks passed. The Settings file passed all 42 tests after correcting foundation bulk-selection support; a new test confirms that an individual HR grant remains denied until explicitly selected and confirmed through the existing API.
- Offline index, index-migration and binding planner defaults were exercised. They reported dry-run mode and no applied changes.
- New backend modules passed syntax checks; both repositories passed `git diff --check`.

No full application test suite, full production build, load test or performance benchmark was run. Existing test harness output includes Mongoose deprecation messages and occasional temporary MongoDB shutdown warnings; the listed checks exited successfully. An initial Settings bulk-selection regression was fixed and the complete affected Settings file was rerun successfully.

**14. Existing functionality preserved**

No booking, rental, revenue, payment, wallet, expense or fleet calculation/controller/schema was edited. User/authentication models and account route handlers were not changed. Existing OR permission semantics, JWT/session handling, mobile account contracts, QueryClient defaults, private memory-cache budgets, Redis implementation, CSS, themes, shell layout and implemented navigation order remain intact. New permissions enlarge the existing editor; no second role editor or authentication system was introduced.

**15. Remaining blockers**

No unresolved source implementation blocker remains for Phase 02. Production HR context will correctly deny accounts until reviewed companies and active bindings exist. Financial writes remain unavailable without the reviewed index constraints and transaction capability, and there are no business-feature mutation APIs yet. Employee pages, document handling and later payroll features are deliberately unimplemented.

**16. Owner approvals and decisions**

Required before production onboarding: approve each company identity/root, resolve any shared legacy RBAC namespace, approve account bindings/validity/evidence, confirm collection ownership and database target, and review the exact index migration. New HR role grants require explicit administrator configuration. Before payroll finalization in a later phase, owners must approve the complete configuration contract: monthly cycle, payment date, divisor, weekly offs, leave/half-day handling, unpaid absence and joining/exit proration, incentive and lawful deduction approvals, recovery priority, reviewed statutory applicability and separate/self-approval safeguards. Only INR and Asia/Kolkata are proposed defaults. No statutory rates or arbitrary penalties are activated.

**17. Rollback**

Before any approved database onboarding, revert only this phase's listed source changes using the reviewed patch, preserving other work. Remove the new HR router import/mount and registry additions together; do not leave imports pointing to removed modules. Restore the editor bulk-selection predicate and old query/navigation definitions with the same patch. Do not use a workspace-wide hard reset.

After onboarding or future financial use, a source rollback must retain the HR collections, immutable receipts, audits, bindings and installed uniqueness constraints. If HR grants were configured, remove their keys from role policies and user overrides through the current authorized administration APIs before reverting the registries; retain unrelated grants. This avoids old schema validation rejecting now-unknown keys. Disable HR entry points as required; do not delete history or reverse legacy transactions. Existing financial modules require no data rollback because this phase made no financial entries.

**18. Readiness for Phase 03**

The company, RBAC, operation, audit, configuration, query-scope and migration contracts are ready for Employee Master/Profile implementation. Phase 03 should add independent Employee records and explicit optional User links using these guards. It must not add employee login fields or reinterpret wallets/booking payments. Production enablement remains a separately reviewed activity. No Phase 03 application code was added.
