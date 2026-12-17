# Phase 03: safe HR index migration

The existing `migrate-hr-indexes.mjs`, planner, model audit, native MongoDB inventory, duplicate preflight and additive deployment engine were reused. No second migration implementation or startup migration was added. **No migration was applied to the configured/shared Atlas database in this phase.**

## Commands and behavior

| Command | Database access | Result |
| --- | --- | --- |
| `npm run hr:indexes:plan` | None | Offline model/index plan; no environment credentials loaded. Cannot be applied as a reviewed live plan. |
| `npm run hr:indexes:check -- --database=data` | Read-only | Verifies the explicit target, 12 implemented HR namespaces, actual definitions and all 16 unique preflights. Reports readiness and unresolved conflicts. |
| `npm run hr:indexes:plan -- --database=data --out=NEW_FILE.json` | Read-only | Saves a full UTF-8 live plan with exclusive file creation and its exact SHA-256. Existing files are never overwritten. |
| `npm run hr:indexes:apply -- ...` | Explicitly reviewed additive DDL | Requires database, live plan, reviewed digest and actual approval reference. Creates only missing registered compatible indexes, then verifies installed definitions. |

All npm commands explicitly select the complete `all` scope. The legacy planner remains compatible, including `--inspect --preflight --scope=all --database=data`. Its online mode now always performs duplicate preflight. Direct legacy `--apply` without a scope keeps its foundation default; use the npm command or an explicit scope to avoid ambiguity.

Exit codes:

- **0**: check is ready, plan was produced, or apply verified readiness. An offline plan's successful exit does not establish database readiness.
- **1**: invalid/ambiguous arguments, missing review requirements, target/digest/catalog/source mismatch, unavailable metadata/permissions, pre-apply duplicates, or an index build/verification error.
- **2**: check found unresolved readiness requirements, or additive apply completed with missing/incompatible definitions or a retained blocking legacy constraint. This must not be treated as a successful HR rollout.

Plans expose `ready`, `summary`, `unresolved`, `inventory`, `indexReview` and duplicate counts. A plan command can return 0 while its report has `ready: false`; that is the purpose of planning missing indexes. Non-unique obsolete read indexes are retained as advisory reviews and do not disable writes; unique legacy constraints remain blocking. A ready result never authorizes dropping an advisory index.

## Safeguards

- The native connection uses backend `MONGO_URI`, honors an explicitly selected `DOTENV_CONFIG_PATH`, and preserves host-provided values. The URI's selected database must match `--database`; the script does not silently select another database.
- A credential-free cluster/database fingerprint binds the reviewed plan to its target. A preserved-catalog fingerprint detects unreviewed DDL. Equivalent required indexes can be present under another name, and partial additive deployments can safely resume.
- Compiled Mongoose schemas must match the registered shared definitions; automatic HR DDL and company ownership dependencies are rejected.
- Inspection reads registered HR collection metadata only. Other namespace names are discarded; no unrelated collection/index is changed. Unimplemented HR concepts do not generate speculative migrations.
- Every unique definition gets a bounded duplicate-group count using its actual partial filter. Record values and document IDs are not exported. Optional user links participate only for ObjectIds.
- Apply validates exact plan bytes/digest, source definitions, target and preserved catalog, and repeats duplicate preflight immediately before sequential index creation. Name conflicts or new duplicates stop before creation. A driver build error stops subsequent work; already added compatible indexes are retained for inspection/resume.
- Installed definitions and retained constraints are checked again after creation. A rerun skips equivalent indexes. Unresolved post-installation definitions are named explicitly, and incomplete readiness returns 2.
- Legacy company dependencies are detected in keys, nested paths, partial filters and expression references. Live partial-filter values are represented by hashes; driver messages, credentials, personal data and full stacks are not printed.
- There is no drop, merge, record deletion, collection deletion, `syncIndexes`, global `autoIndex`, or force mode. Index retirement requires a separate approval listing the exact live collection/index and its validated replacement. This tool never performs retirement.

## Current read-only verification

The new npm check against configured database `data` reports **ready**, with **45/45 indexes present**, **12 existing HR collections**, **16 completed unique preflights**, and **zero missing, incompatible, duplicate or obsolete-company conflicts**. No database apply is currently required.

Evidence: [hr-phase03-index-check-2026-12-17.json](hr-phase03-index-check-2026-12-17.json), SHA-256 `487693726f03cca661ef616323092f962fc50af73a74115e90cfdd6518651804`.

## Exact operator workflow for a future approved deployment

Run from the intended backend host/environment. `data` is the verified local backend's database name; another environment needs its own explicit database and plan. Choose an unused plan filename.

```powershell
Set-Location -LiteralPath 'D:\Mysawari_Works\sawari\my-sawari'
npm run hr:indexes:check -- --database=data
# Exit 2 means inspect the reported requirements; it does not authorize applying.

$hrPlan = 'docs/hr-index-phase03-reviewed-plan.json'
npm run hr:indexes:plan -- --database=data "--out=$hrPlan"
if ($LASTEXITCODE -ne 0) { throw 'Plan creation failed; stop.' }
Get-Content -LiteralPath $hrPlan
```

Review the target fingerprint, model audit, expected/actual definitions, partial filters, duplicate counts, all retained index reviews and intended additions. Preserve the exact plan and the SHA-256 printed when it was saved. Duplicates or incompatible names need separate reviewed resolution; this tool cannot apply such a plan. On a shared production Atlas target, obtain **explicit approval for this exact target, plan and additive change** before the next block. A review-reference flag records that approval; supplying a string does not itself obtain approval.

Only after that approval:

```powershell
$hrReviewedSha256 = (Read-Host 'Approved SHA-256 recorded during plan review').ToLowerInvariant()
if ($hrReviewedSha256 -notmatch '^[a-f0-9]{64}$') { throw 'A reviewed SHA-256 is required.' }
$hrCurrentSha256 = (Get-FileHash -LiteralPath $hrPlan -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hrCurrentSha256 -ne $hrReviewedSha256) { throw 'Plan changed. Obtain a new review; do not replace the approved digest.' }
$hrReviewReference = Read-Host 'Actual approval reference for this target and plan'
if ([string]::IsNullOrWhiteSpace($hrReviewReference)) { throw 'Explicit approval is required.' }

npm run hr:indexes:apply -- --database=data "--plan=$hrPlan" "--sha256=$hrReviewedSha256" "--review-reference=$hrReviewReference"
if ($LASTEXITCODE -ne 0) { throw 'Migration stopped or readiness remains unresolved. Run check and review the retained state.' }
npm run hr:indexes:check -- --database=data
if ($LASTEXITCODE -ne 0) { throw 'Post-deployment readiness is unresolved; do not enable HR writes by bypassing the guard.' }
```

Require `ready: true` and all required definitions present. If apply returns 1 or 2, inspect with check, preserve all records/indexes, and review the current state before resuming. Compatible indexes already added by an interrupted deployment are skipped safely. Never resolve duplicates by automatic deletion/merging, and never retire retained legacy indexes as an implicit part of rerunning this script.

## Verification

**39 distinct focused checks passed, zero failures or skips.** The main suite records 38 passing checks in `.hr-phase03-index-migration-check.log`. A final seven-check engine run in `.hr-phase03-index-resume-check.log` adds one new interruption/resumption case and repeats six existing checks.

Coverage includes offline isolation, explicit target/approval requirements, duplicate and incompatible-index reports, exact hash checks, exclusive plan writes, safe reruns, selected environment loading, catalog drift, company-dependent partial filters, sanitized diagnostics and preservation of unrelated data/indexes. The interruption case preserves two completed indexes and safely installs the remaining 43 using the same reviewed plan. All apply tests use disposable MongoDB and isolated temporary environments; the configured Atlas database was checked read-only. Source syntax, npm command smoke checks and `git diff --check` also pass.
