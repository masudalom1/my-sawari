# WATI history pagination and compact Conversation workspace

Verified locally on **1 January 2027**. Backend/API parsing, isolated database regressions, the production dashboard build and actual Chrome UI checks pass. **The complete hosted feature is not yet verified:** Render exposes the history route but reports history disabled, and the observed shared full-history job has not finished. No deployment, private environment edit, provider subscription change or customer send was performed by this audit.

## Actual root cause and live response diagnostics

The existing backend requested `page_size=50` from the documented `GET /api/ext/v3/conversations/{target}/messages`. For the exact failing conversation, real read-only requests returned:

| Requested page | HTTP | Actual message_list length | Echoed page_size | Repaired parser |
| --- | --- | ---: | ---: | --- |
| 1 | 200 | 50 | 50 | Accept; continue |
| 2 | 200 | 100 | 50 | Accept; continue |
| 3 | 200 | 59 | 50 | Accept; continue |
| 4 | 200 | 0 | 50 | Accept; finish |
| 5, diagnostic only | 200 | 0 | 50 | Accept; no further pagination needed |

All five responses had the top-level keys `message_list`, `page_number`, `page_size`; page numbers and sizes were numeric and matched the request. The verified Default WhatsApp channel omitted nullable `channel_id`. The target was the actual WATI conversation ID from the durable checkpoint, later privately matched to its existing same-business stored thread, not a contact ID or phone substituted for it. Pages 2 and 3 consisted of outgoing `broadcastMessage` template records with `final_text`, `status_string`, `id`, `created`, `conversation_id`, `event_type`; owner/type are legitimately absent on those records. No repeated IDs were found across these pages.

The parser rejected `message_list.length > config.pageSize`, so the valid 100-record second page raised **“WATI returned unsupported conversation history data.”** Separately, its `length === pageSize` continuation check would terminate too early on an oversized page. Neither the HTTP status, response wrapper, channel mapping, target ID nor authentication caused this failure.

The repaired parser accepts verified oversized pages with a 1,000-event safety cap and the existing 5 MB response limit. It continues when `length >= requested page size`, handles partial/empty final pages, accepts integer numeric strings, and rejects malformed arrays, boolean/array pagination metadata, wrong page/size and wrong channel. Invalid envelopes return an actionable safe error; they do not become fake empty-success pages. Request page size and channel remain fixed.

Sanitized JSON diagnostics are in workspace `.tmp/wati-history-20270101-original-diagnostics.json` and `.tmp/wati-history-20270101-diagnostics.json`. They contain shapes, keys, counts, message-type histograms, nullable-field observations and validation results, not customer text, phone numbers, tokens or completed private callback URLs.

## Skips, messages and recovery

For the originally reported 50-event run, 46 records were customer/template messages and four were ticket events. With three updated messages, its **47 skipped = 43 unchanged + 4 discarded tickets**. A subsequent retry naturally showed all 46 customer/template records unchanged. These are distinct observations of a changing durable job, not 47 invalid customers or a provider authentication failure.

The update now:

- Preserves text, outgoing/broadcast templates, media metadata, interactive replies, reactions, reliable reply IDs, provider IDs and provider timestamps. Unknown message types keep available text and their original type label instead of invalidating the page.
- Stores ticket/other system events as historical `type: system`, `direction: system`; no customer direction, contact timestamp, notification or reply window is invented for them. Their available description is retained, including when an unfamiliar optional detailed-description field is not textual.
- Accepts nullable optional names/metadata and uses a valid provider `created` timestamp when `timestamp` is absent/invalid. A verified existing thread can still resolve when its optional contact ID is null.
- Retains unparseable records, identity conflicts and unresolved/other-channel conversation rows privately in the **existing** `vercelLeadMessageEvents` store, using `status: history_unresolved`, separate refs and minimal recovery context. A record without a usable provider time uses its issue-capture time for the issue, not an invented customer message timestamp. These records are not delivery receipts and are not exposed through a new public endpoint.
- Saves retained issues and the next checkpoint in the same transaction. An issue-storage/message-storage/checkpoint failure leaves the page available for retry. Bad individual records do not discard valid peers on that page.
- Keeps imported/updated/unchanged/identical duplicate/unsupported/system/invalid/conflict counters separate. Unresolved contacts and unchanged/other-channel conversations are counted separately from fetched message events. Unsupported/system counts describe event types and overlap with import/update/unchanged outcomes. Counters represent observations in a run, not unique lifetime customers.
- Preserves an older run's unclassified skipped count as `legacySkipped`; it does not retrospectively invent a breakdown. Failed page-attempt counters remain cumulative when a compatible job resumes.
- Persists the last eight page-identity fingerprints in the checkpoint, rejects repeated earlier pages and retains the existing maximum-page guard. It never advances a checkpoint through a repeated page as if history were complete.
- Resumes matching global/current jobs at their durable page. Legacy single-thread jobs resolve their existing MongoDB conversation ID privately. A current-thread action cannot replace another interrupted global/thread checkpoint; the navbar retry must resume that job first. Concurrency still joins the existing database claim, with majority transactions and heartbeat protection.

Existing stable-message/WhatsApp/WATI-alias unique indexes remain in force. Delivery states do not regress. History still does not write rental fields, assignments, remarks, lead status, archive/opt-out state, live unread clocks or legacy `leads`. Booking/driver/hand-over notification send functions and credentials were not changed.

## Actual database and import observations

The read-only integrity check at **09:55:36 UTC / 15:25:36 IST** found:

| Check | Observed result |
| --- | --- |
| Existing Lead model | `leads` |
| Fleet VercelLead model | exactly `vercelLeads` |
| Accidental `vercelleads` collection | absent |
| Conversation index readiness | ready; existing 18 definitions retained |
| Same-business conversations / messages | 107 / 2,021 |
| Duplicate conversation / provider-message / WhatsApp identity groups | 0 / 0 / 0 |
| Shared job state | running, global scope; conversation page 2, message page 3 |
| Job fetched / imported / updated / skipped | 1,575 / 803 / 2 / 770 |
| Failed page attempts / current error | 0 / none |
| Retained unresolved contacts | 12 |
| Observed system / unsupported event types | 314 / 13 |

The configured shared job changed from failed to running during this audit. **The audit did not POST a start/resume or alter its checkpoint.** These are observed counts from the existing worker, not insertion counts attributed to automated write tests. All automated synthetic write tests used an isolated in-memory replica set. Live provider/production-DB audit requests were read-only.

The original failing conversation's 100 records on page 2 and 59 on page 3 were all found in MongoDB by stable provider IDs in the later check. Four ticket events on its older first page were still absent at that sample. The running full scan/reconciliation must finish and these earlier discarded event types must be rechecked; **full-account completion is not claimed**. A legacy checkpoint resumed at page 2 correctly does not rewind page 1; a full scan after recovery is appropriate when earlier completed pages predate support for a type. Do not misrepresent an incremental scan as that full reconciliation.

The 12 unresolved contacts are durably tracked, not silently dropped or guessed. They require contact/lead reconciliation before claiming every accessible conversation has been linked/imported. Existing contact import remains separate; no new collection, conversation-fetch credential fallback, booking-token reuse or background queue was added.

## UI changes and actual browser results

The existing navbar contains **Sync WATI / Syncing... / Retry WATI sync** immediately before the independent Live indicator. The existing selected-thread header contains the compact **Sync Current Conversation** icon. The old full-width toolbar is removed. Progress, last successful sync, pages, counters, Stop and actionable errors are available in non-modal overlay details; they do not consume workspace height. Failed jobs show a compact warning; the same permanent global error banner is no longer repeated below both headers.

The shared request guard prevents duplicate clicks across controls. Opening a failed conversation does not automatically restart it from page 1. Popovers have accessible labels, expand state, outside-click/Escape dismissal and restored focus. Mobile action labels remain accessible when visually icon-only; popovers stay within viewport bounds. Existing dark/yellow and light-theme variables, Inbox, Composer and the shared Edit Lead panel remain in use.

Actual Chrome against a dedicated isolated Next/API preview confirmed:

- Desktop 1440x1000: workspace starts at **56.30px**, directly beneath the existing navbar, instead of **193.30px**. Workspace height increases by **137px**; no outer page overflow.
- Inbox, messages and Lead fields scroll independently. The composer stays at the bottom; all **38 existing form controls** render.
- Both navbar and current-conversation sync complete through the actual existing API routes. Selected conversation, message draft, scroll position and unsaved Lead values are preserved.
- A new fixture message inserted in the isolated database arrives over the real existing change-stream/Socket.IO path without navigation/reload; the draft and unsaved Lead value remain. This verifies application realtime with a fixture, not real provider callback delivery.
- Mobile 390x844: document width **390px**, chat width **390px**, composer bottom **844px**. The details overlay spans 12px–378px and does not change workspace height.

Before/after/screenshots use clearly named **isolated test customers**, not real customer data or fake production inserts. Workspace artifacts:

- [Before](../.tmp/wati-ui-20270101-before.png)
- [After](../.tmp/wati-ui-20270101-after.png)
- [Details popover](../.tmp/wati-ui-20270101-details.png)
- [Mobile](../.tmp/wati-ui-20270101-mobile.png)
- Browser measurements: `.tmp/wati-ui-20270101-before-browser.json` and `.tmp/wati-ui-20270101-after-browser.json` in the parent workspace.

## Tests and build actually run

| Command / scope | Actual result |
| --- | --- |
| Existing targeted backend storage, conversations, webhooks, contact/config, templates, booking notifications and scheduler tests, plus new page tests | **79 passed, 0 failed**, exit 0. |
| Final history/page recovery rerun after checkpoint refinements | **9 passed, 0 failed**; final nullable/metadata contract rerun **3 passed, 0 failed**. These overlap with the 79; do not add them into a larger unique-test total. |
| Existing dashboard Conversation, Lead Management, request/cache, integration settings and New Booking regressions | **175 passed, 0 failed**, exit 0. |
| Final Conversation UI rerun | **19 passed, 0 failed**; included in the 175 scope. |
| `npm run build -- --webpack` | **exit 0**, all 42 pages generated, isolated source snapshot without private `.env`; production source hashes match. Existing `preferredRegion` deprecation warning remains. |
| Changed backend JS/MJS syntax | **8 files passed** `node --check`. |
| Lint / standalone typecheck / backend compilation | No scripts are defined for these; the Next build ran its own checks. |
| Live WATI reads, exact failing target | HTTP 200; repaired parser accepts pages 1–4 and stops on the empty page. No send endpoint invoked. |
| Changed-source secret scan | **0 configured private credentials found**. |

Logs retain module-format/React-act and MongoMemoryServer teardown warnings; no tests were deleted or errors suppressed. Full unrelated repository suites were not rerun. Earlier broad-run limitations remain in `WATI_HISTORY_VERIFICATION.md`; this report does not claim universal repository success or a live booking-send test.

New tests cover oversized page 2, empty/partial final pages, strict numeric metadata, nullable/unfamiliar fields, supported/unknown/system types, invalid peer retention, duplicates, rollback-safe checkpoints, repeated pages, legacy/current retry, unresolved contacts, interrupted-job protection, navbar placement, compact errors/popovers, Escape/focus, form/draft preservation and system rendering. Existing booking/hand-over idempotency, approved template and driver parameter regressions pass with mocked WATI. Their production source files were unchanged.

## Files changed

Backend modified: `.env.example` (comments only); `src/integrations/wati-history.client.js`; `src/integrations/wati-history-store.js`; `src/integrations/wati-conversation-sync.service.js`; `src/models/leadMessage.model.js`; `src/models/leadMessageEvent.model.js`; `src/models/leadSyncJob.model.js`; `tests/wati-history.test.mjs`; `RENDER_WATI_DEPLOYMENT.md` (superseding-release notice).

Backend created: `tests/wati-history-pages.test.mjs`; this report; `WATI_HISTORY_PAGINATION_RELEASE.json` (reviewable file/checksum manifest). No runtime dependency or lockfile changes.

Dashboard modified: `app/lead-management/lead-conversation/_WatiHistoryTools.jsx`, `_ConversationsClient.jsx`, `_Thread.jsx`, `conversation.css`; `tests/lead-conversation.test.mjs`.

Private `.env`, original Lead/VercelLead definitions, manual Lead form, booking/handover controllers, booking notification service, driver/template service, user roles and WATI subscription definitions were not edited in this task.

## Required deployment and remaining live verification

1. Deploy **both repositories' current reviewed changes**, including the new backend test/report/manifest files, through the existing hosting workflows. Backend base at audit start was `f78be7f`; use `WATI_HISTORY_PAGINATION_RELEASE.json` for exact file hashes. The 31 December ZIP/manifest predates this correction. No commit/push/deployment was performed here.
2. Preserve the existing MongoDB connection, auth/CORS configuration, booking/driver credentials, callback secret, public origin and original WATI subscription. Set these existing history values on the **Render backend environment**, not merely in the local `.env`:

   ```dotenv
   WATI_HISTORY_SYNC_ENABLED=true
   WATI_HISTORY_USE_LEADS_CREDENTIALS=true
   WATI_HISTORY_PAGE_SIZE=50
   APP_BASE_URL=https://my-sawari.onrender.com
   ```

   Keep existing `WATI_API_LEADS_URL`, `WATI_API_LEADS_TOKEN`, `WATI_PHONE_NUMBER`, `LEAD_INTEGRATION_USER_ID` and independent booking values unchanged. No new credential or environment variable is required. Default channel discovery retains its actual null ID. Use production error mode as in the existing deployment guide.
3. **No new database migration/index is required by this correction.** Optional fields/enum additions use the existing collections and existing uniqueness constraints. Run `npm run lead:conversations:check` against the deployed service's intended database; the configured shared database already passes. Do not drop/recreate indexes, rename/copy collections or seed leads.
4. Coordinate existing workers during deployment. Do not start a competing job or replace its checkpoint. A running lease can recover on the existing scheduler after restart; a deliberately stopped job needs the existing Resume action. Do not change the page size/token/account merely to get past a failed page. If a supported Stop is needed for a coordinated restart, wait for the committed checkpoint.
5. Verify protected hosted `GET /api/v1/leads/manage/conversations/sync/wati` returns **200, enabled true, canSync true** for an authorized operator; the latest check returned **200, enabled false, state disabled**. Its existing job must expose the new `scope`, `conversation` and `breakdown` fields. Verify the deployed source/commit matches the manifest, and `POST /api/v1/leads/integrations/admin/wati/test/history` with `{}` returns `data.verified: true`. This is read-only provider verification, not a test customer message.
6. Inspect the existing job. If interrupted, use `{ "resume": true }` on its existing global/current route. Wait for actual completion and final counters; reconcile retained contact issues. After legacy recovery, run a full scan if earlier pages/types need reconciliation. Repeat stable pages/runs and check uniqueness without interpreting genuinely new live messages as duplicate imports.
7. Compare actual WATI history and the deployed inbox, verify older messages and preserved Edit Lead values, and check actual permitted incoming provider delivery. Keep the original enabled webhook subscription unchanged; this task created/updated/deleted **none**. The isolated Socket.IO test and a Live label alone do not prove a real WATI callback was received.

Until the corrected hosted source/environment, full scan/reconciliation and actual provider inbox are verified, **the feature remains incomplete**. No claim of real customer-send success or completed full-account history is made.

The current backend checkout can be compared to the manifest with this read-only command (Render shell, backend root). It accepts Git line-ending normalization and prints only mismatching file names:

```sh
node --input-type=module -e 'import fs from "node:fs"; import {createHash} from "node:crypto"; const m=JSON.parse(fs.readFileSync("WATI_HISTORY_PAGINATION_RELEASE.json","utf8")); const files=m.backend.files.concat(m.backend.unchangedAnchors); const bad=files.filter(f=>!fs.existsSync(f.path)||createHash("sha256").update(fs.readFileSync(f.path,"utf8").replace(/\r\n/g,"\n")).digest("hex")!==f.sha256Lf).map(f=>f.path); console.log({checked:files.length,mismatches:bad}); if(bad.length)process.exit(1);'
```

Review legitimate subsequent changes instead of overwriting them to force matching hashes. Set the dashboard's existing public API URL to its normal deployed backend as before; do not deploy the isolated preview or its fake test session.

Verified provider references: [messages and pagination](https://docs.wati.io/reference/conversations_getmessagesbyconversationid), [conversation listing/targets/channel scope](https://docs.wati.io/reference/conversations_listconversations). The actual connected-account page sizes above were verified separately from the documentation.
