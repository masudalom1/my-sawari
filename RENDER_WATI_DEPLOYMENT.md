# WATI backend deployment handoff

**Current combined correction (1 January 2027):** use [WATI_REALTIME_FIX.md](WATI_REALTIME_FIX.md) and `WATI_REALTIME_RELEASE.json` for the tested history plus realtime source, exact public frontend/backend origins, CORS/authentication verification, additive receiver setup and remaining genuine-message acceptance checks. The earlier manifests and deployment observations below are historical snapshots; they do not include the current realtime changes. The currently inspected Render runtime still lacks the recovery protocol, and the existing WATI subscription was preserved.

**1 January 2027 correction:** the oversized broadcast-page parser and compact conversation UI fixes supersede the earlier source snapshot. See [WATI_HISTORY_PAGINATION_FIX.md](WATI_HISTORY_PAGINATION_FIX.md) for the new files, current validation and deployment gates. The public history route now exists but reports `enabled: false`; the 31 December archive/manifest does not contain this correction. Do not use its old checksums to overwrite the newer source.

Prepared 31 December 2026 for the existing Render service at **https://my-sawari.onrender.com**. **Awaiting owner deployment; live feature verification is incomplete.** No commit, push, Render deployment or WATI subscription change was made during this handoff. The real history import remains stopped at its durable checkpoint.

This document is the current deployment procedure. [LEAD_CONVERSATION_RECOVERY.md](LEAD_CONVERSATION_RECOVERY.md) records the database recovery and actual test results; [WATI_HISTORY_SETUP.md](WATI_HISTORY_SETUP.md) explains the implementation and provider permissions.

## 1. Include the complete reviewed source

Use the existing backend repository and linked Render branch. `WATI_RENDER_RELEASE.json` lists every modified/new backend file, its Git status and SHA-256 hashes. Include the new untracked history modules, notification service, readiness script and tests as well as the tracked modifications. No dependency or lockfile changes are required.

An optional secret-free ZIP overlay is provided separately with this handoff. Its paths are relative to the backend repository root. It contains changed/new files and the manifest, **not a complete standalone application**. It was prepared against backend base commit `a4bdb58589436ba0e3d88a06ed099f76993ccb8b`; preserve the rest of the existing repository. Review conflicts if your deployment branch has advanced. The current workspace already contains these files; it does not need the overlay reapplied.

The archive excludes `.env`, backups, MongoDB documents, logs, node_modules, Git metadata and runtime uploads. Never add these to the deployment commit. Do not copy `.env.example` over an existing private `.env` or import it wholesale into Render.

To verify the release files after checkout on Render, run this read-only command from the backend root. It normalizes Git line endings before comparing source hashes and prints only mismatching file paths:

```sh
node --input-type=module -e 'import fs from "node:fs"; import {createHash} from "node:crypto"; const m=JSON.parse(fs.readFileSync("WATI_RENDER_RELEASE.json","utf8")); const bad=m.sourceFiles.concat(m.unchangedBaseFiles).filter(f=>!fs.existsSync(f.path)||createHash("sha256").update(fs.readFileSync(f.path,"utf8").replace(/\r\n/g,"\n")).digest("hex")!==f.sha256Lf).map(f=>f.path); console.log({checked:m.sourceFiles.length+m.unchangedBaseFiles.length,mismatches:bad}); if(bad.length)process.exit(1);'
```

Expected: no mismatches. If the branch has legitimate subsequent changes, review them and rerun applicable checks rather than overwriting them merely to match this snapshot.

Review and commit only the backend files listed in the manifest using your normal workflow, then push to the service's existing linked branch. Check the resulting commit appears in Render's Deploys page. **Restart service** reuses the currently deployed commit; it does not deploy these source changes. Use the linked branch deployment or **Manual Deploy → Deploy latest commit**. [Render deploy documentation](https://render.com/docs/deploys).

The manifest also lists the companion dashboard changes separately. Deploy those through the existing dashboard host if it does not already have the tested history controls. They are not inside the backend ZIP. Do not point the dashboard at localhost in production or put WATI credentials in its environment.

## 2. Preserve the existing Render service

Keep its repository, branch, root directory, custom domains, MongoDB connection, persistent data and unrelated settings. Run commands from the directory containing the backend `package.json`: the backend repository root, or `my-sawari` if this service uses a parent monorepo.

| Setting | Value / action |
| --- | --- |
| Install/build | Existing npm workflow; `npm ci` installs the unchanged lockfile. There is no backend compilation/build script. |
| Start | `npm start` (`node src/server.js`); preserve an equivalent existing start command. |
| Runtime | Verified locally with Node `24.22.3`, npm `11.19.1`. Use a compatible supported Node runtime; do not switch package managers. |
| Health check | Existing `/health/live` must return 200. |
| Port | Keep Render's provided `PORT`; the server already reads it. |
| Error mode | Set `NODE_ENV=production`; retain existing CORS `CLIENT_URL`, authentication and permission configuration. |

Render supports application-specific install/start commands. Do not introduce a Dockerfile, additional service, database, queue or cron job for this release. [Render Express deployment documentation](https://render.com/docs/deploy-node-express-app).

## 3. Configure the backend environment privately

Set these non-secret values on **this existing Render backend service**:

```dotenv
APP_BASE_URL=https://my-sawari.onrender.com
WATI_HISTORY_SYNC_ENABLED=true
WATI_HISTORY_USE_LEADS_CREDENTIALS=true
WATI_HISTORY_PAGE_SIZE=50
NODE_ENV=production
```

Preserve the existing private values below. Confirm the leads account, phone and integration actor are the same ones already verified locally; do not paste their values into source, tickets, screenshots or chat.

| Existing setting | Purpose |
| --- | --- |
| `MONGO_URI` | Existing replica-set/Atlas database; the verified configured database is `data`. Do not select or create another database. |
| `JWT_ACCESS_SECRET` and existing auth settings | Existing application authentication. |
| `WATI_API_LEADS_URL` | Existing tenant-scoped WATI leads URL; the history client derives the V3 origin. |
| `WATI_API_LEADS_TOKEN` | Existing leads token, verified for channel, conversation and message reads. |
| `WATI_PHONE_NUMBER` | Existing sending channel; discovery verifies its actual WATI channel. |
| `LEAD_INTEGRATION_USER_ID` | Existing active user in the intended business with Lead View / View All / Create; operators starting/stopping sync also need Lead Sync. |
| `WATI_ENABLED`, `WATI_WEBHOOK_SECRET` | Preserve the existing receiver flag and secret. They are separate from history credential reuse. |
| `LEAD_AUTO_SYNC_ENABLED` | Preserve the existing setting; it controls existing provider polling. History recovery also uses the existing scheduler. |

For the verified Default WhatsApp channel, the provider channel ID is **null**. With explicit leads-credential reuse, no dedicated history URL, token or channel ID is required. Leave `WATI_HISTORY_CHANNEL_ID` empty for this account. Do not invent an ID or substitute the tenant/phone/contact ID.

**Keep booking `WATI_API_URL`, `WATI_TENANT_ID`, `WATI_API_TOKEN` and `WATI_BOOKING_CONFIRMATION_TEMPLATE_NAME` unchanged.** Keep Cloudinary, driver/handover, Knowlarity, Meta and other working integrations unchanged. The history reader never falls back to the booking token.

Editing the local `.env` does not update Render. In Render's Environment page, change individual keys and apply them with the source deployment. Do not use an environment-only deployment as proof that the new code is running. [Render environment documentation](https://render.com/docs/configure-environment-variables).

## 4. Check migrations on the intended database

The configured shared database was backed up, migrated and verified during recovery. All **18 conversation indexes are ready**. The existing job, messages, contacts and legacy leads must remain in place. These commands run from the backend directory with the service's private environment:

```sh
npm run lead:conversations:check
```

Expected: exit 0 and `ready: true`. This read-only check uses the same exact index definitions as the API. In a Render shell, also verify the model bindings without connecting or writing:

```sh
node --input-type=module -e 'import Lead from "./src/models/lead.model.js"; import VercelLead from "./src/models/vercelLead.model.js"; if (Lead.collection.name !== "leads" || VercelLead.collection.name !== "vercelLeads") process.exit(1); console.log({legacy: Lead.collection.name, fleet: VercelLead.collection.name});'
```

Expected: `legacy: 'leads'`, `fleet: 'vercelLeads'`. No legacy data migration or lead copying is part of this release.

If the check fails, first confirm the database/environment, back it up and inspect the offline index plan:

```sh
node scripts/migrate-lead-conversations.mjs --indexes-only
```

Only if the intended database actually lacks the required definitions, apply the reviewed additive operation, then rerun readiness:

```sh
node scripts/migrate-lead-conversations.mjs --apply --indexes-only
npm run lead:conversations:check
```

This creates required indexes/empty storage where needed; it does not drop indexes, rename collections, copy old leads or insert sample leads. A conflicting index or duplicate key stops preflight for review. Do not drop the conflicting index or delete data automatically.

The full `npm run lead:conversations:apply` additionally backfills eligible saved incoming-message events transactionally as historical records. That backfill already ran successfully here and found **0 eligible events**. It is not needed again merely to deploy this code. Lead model/event migrations are not new requirements for this already-initialized database; do not run unrelated migrations as part of this handoff.

If Render shell access is unavailable, use an authorized trusted environment with the exact same private MongoDB connection to run readiness/migrations. Do not embed production credentials in a command, log, public build step or archive. Retain the existing private recovery backup and normal database backups.

## 5. Verify the deployed API before resuming

Once Render reports the new commit live, use a signed-in authorized administrator's existing dashboard session. Do not share access tokens or raw customer responses. The following are the deployment gates, all relative to `https://my-sawari.onrender.com`:

| Check | Required result |
| --- | --- |
| `GET /health/live` | 200. |
| Unauthenticated `GET /api/v1/leads/manage/conversations` | 401. |
| Authorized `GET /api/v1/leads/manage/conversations/sync/wati` | 200; `data.canSync: true`, enabled/configured history, and the saved stopped job. A 404 means the old/incomplete release is still running. |
| Authorized `GET /api/v1/leads/integrations/admin/status` | 200; the WATI row includes separate `operations.history`, `operations.outbound`, `operations.booking`. |
| Authorized `POST /api/v1/leads/integrations/admin/wati/test/history`, body `{}` | 200 and `data.verified: true`; this only reads channel/list/message metadata. |
| Authorized `POST /api/v1/leads/integrations/admin/wati/test/booking`, body `{}` | 200 and `data.verified: true`; template/sender metadata only, no customer send. |
| Authorized `GET /api/v1/leads/manage/conversations` | 200, stored history metadata present. Historical messages alone do not become newly unread. Reconcile row badges with the unread total. |
| Authorized linked lead detail, with and without `?historyPage=1` | 200, actual `vercelLeads` ID, complete existing form data. |
| Existing inbox UI | Stored messages render, pagination works, Lead details open, existing draft/filter state is preserved, no setup error. |
| Callback GET without receiver authentication | 401. |
| Callback GET with the existing private receiver token | 405 after authentication; GET is unsupported. This is an authentication/method check, not a WATI delivery test. |

The latest previous public check returned **404** for history status and omitted the separate history operation. A healthy old API or an application Socket.IO **Live** label does not pass these gates. Record the deployed commit, time and sanitized results. Ensure production error responses do not contain a non-null stack.

## 6. Resume the existing import after the gates pass

Use **Sync WATI Conversations** in the existing Conversation workspace, or its existing authorized API:

```http
POST /api/v1/leads/manage/conversations/sync/wati
Content-Type: application/json

{"resume":true}
```

The last verified job is **stopped**, conversation page **2**, message page **8**, with **1,447 events fetched, 1,011 messages imported, 0 updated, 449 skipped and 2 earlier failed page attempts**. There are 66 stored conversations. These are partial-account counts, not completion totals. The failed counter preserves pre-fix attempts; the stopped job has no current error.

Keep the same account, credentials and page size to resume that checkpoint. A changed configuration fingerprint starts a fresh scan; stable IDs still prevent duplicate inserts. The existing scheduler continues bounded slices and recovers expired running leases. A stopped job does **not** resume just because the service restarts. No separate worker, temporary recovery daemon or cron job is required.

Wait for actual `state: completed` and a populated `lastSyncedAt` before calling the full-account import complete. Record final counters, inspect actual WATI threads against the deployed inbox, then repeat synchronization and check database uniqueness. Repeated live scans can legitimately find new customer messages; do not promise zero total inserts while the account is receiving traffic. The prior bounded same-page replay twice produced zero new messages and preserved the linked lead.

## 7. Verify a separate callback without changing the existing subscription

There is **one existing Enabled WATI WhatsApp subscription for another receiver**. It was preserved; no create/update/delete was performed. The read-only quota check reported four receiver URLs maximum. Recheck subscriptions, quota and supported event types before configuration.

Only after the deployed code passes the API gates, configure this receiver independently using the documented WATI subscription mechanism:

```text
https://my-sawari.onrender.com/api/v1/leads/integrations/webhooks/wati?token=<private WATI_WEBHOOK_SECRET>
```

Keep the completed secret-bearing URL private. Preserve the original subscription ID, URL, secret, events and Enabled state exactly. Use the actual Default WhatsApp channel ID `null` and only supported incoming-message/outgoing-message/receipt events handled by the existing adapter. Verify the token's subscription-management permissions if registration returns 403; do not borrow booking credentials or rotate working tokens to bypass it. Read subscriptions again after an uncertain create response before retrying, to avoid duplicate receivers.

Use actual permitted incoming WATI activity for the delivery test; do not seed fake production leads or send customer test messages. Verify successful provider delivery, durable message/event storage, stable-identity deduplication, correct business/lead association and an actual inbox update without reload. An API read check, authenticated GET, or application Live indicator does not prove webhook delivery. Confirm the original subscription remains unchanged afterward.

Provider references: [subscriptions](https://docs.wati.io/reference/listwebhooks), [create subscription](https://docs.wati.io/reference/createwebhooks), [event types](https://docs.wati.io/reference/listwebhookeventtypes), [delivery logs](https://docs.wati.io/reference/getwebhooklogs), [quota](https://docs.wati.io/reference/getwebhookmaxquota). These are operational steps; no new subscription is created by deploying this release.

## 8. Verification already executed and rollback

| Verification in this checkout | Actual result |
| --- | --- |
| Backend targeted storage/history/webhook/contact/booking/scheduler regressions | 76 passed, 0 failed; isolated MongoDB write tests. |
| Dashboard targeted conversation/lead/request/settings/booking regressions | 172 passed, 0 failed. |
| Production dashboard build | `npm run build -- --webpack`, exit 0 in an isolated source snapshot; existing `preferredRegion` deprecation warning remains. |
| Backend syntax | 30 changed JS/MJS files passed `node --check`. |
| Lint / standalone typecheck / backend build | No such scripts are defined. The Next production build ran its own checks. |
| Actual configured DB / local API / Chrome | Readiness passed; API 200, stored real messages displayed, 390px layout checked. |
| Hosted latest API / full-account import / new real callback | **Pending deployment and live verification.** |

Full unrelated repository suites were not rerun in the focused recovery; earlier broad-run failures remain documented in [WATI_HISTORY_VERIFICATION.md](WATI_HISTORY_VERIFICATION.md). No full-suite success or live customer-send success is claimed.

If a history-only problem occurs, stop the job with the existing Stop action (`POST /api/v1/leads/manage/conversations/sync/wati/stop`, body `{}`), wait for its safe checkpoint, and set `WATI_HISTORY_SYNC_ENABLED=false`. Existing stored messages and booking credentials remain intact. Prefer this configuration rollback.

Do not drop collections/indexes, erase checkpoints, replay customer notifications or restore the earlier empty conversation snapshot over imported messages. A source rollback must retain the additive Accepted-status/receipt compatibility and durable notification claims, or notification dispatch must be paused and in-flight outcomes reconciled first. Older code does not understand all new notification states. Preserve backups and the original WATI subscription throughout.

After deploying the backend (and companion dashboard if needed), reply **deployed**. The remaining work is actual hosted API verification, checkpoint resume to completion, deployed inbox comparison and independent real callback verification. The feature remains incomplete until those checks succeed.
# Realtime correction — 1 January 2027

For the combined pagination and automatic conversation-update correction, follow
[WATI_REALTIME_FIX.md](WATI_REALTIME_FIX.md). The pagination-only manifest and
older deployment archive do not include this later correction. Preserve all
existing WATI subscriptions and booking credentials.
