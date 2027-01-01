# Lead Conversation recovery — execution report

Verified on 2026-12-31T11:49:01.491Z. This report distinguishes the tested checkout, the shared configured MongoDB database and the currently deployed Render API. The 409 is resolved; hosted history compatibility and a separately registered callback still require deployment work.

**Deployment handoff:** the owner will deploy the prepared source through the existing Render service. Follow [RENDER_WATI_DEPLOYMENT.md](RENDER_WATI_DEPLOYMENT.md) and the exact `WATI_RENDER_RELEASE.json` file manifest. The import remains stopped; deployment, full-account completion and actual new callback delivery are not yet verified.

## Actual root causes and fixes

1. The four existing conversation collections contained zero documents and only their automatic `_id_` indexes. All **18 required indexes** were missing. `requireStore()` correctly returned HTTP 409 with `SETUP_REQUIRED`; the live Socket.IO connection did not establish storage or WATI readiness.
2. Private history enable/reuse flags were disabled. Contact import alone does not fetch messages. The authorized recovery enabled explicit reuse of the existing leads read token and verified the Default WhatsApp channel by its existing configured phone. No channel ID was invented.
3. A real 50-event history page exposed a second bug: an out-of-transaction heartbeat modified the same job document used by the atomic checkpoint transaction, producing MongoDB code 112. The lease now renews before storage, heartbeat writes pause during the bounded 60-second transaction, and the lease remains 90 seconds. The previously failing page was successfully imported.
4. A slow contacts/call request could block the existing scheduler's history recovery tick. It now keeps one provider run in flight while the same existing timer continues lease recovery. No separate scheduler or queue was introduced.
5. The public deployment is behind the checkout: its new history route is 404 and its integration status omits the history operation. A read-only public check also found 10 rows reported unread while its unread-conversation total was zero and no history metadata was returned. The import was therefore **paused at its durable checkpoint** pending deployment of the tested compatibility fixes.

## Database migration and backup

- API and migration used database **data** from the backend's existing private MONGO_URI. The authenticated local API's returned IDs matched that database; the public API reads the recovered conversations too.
- Before mutation, a snapshot backup captured all four conversation collections, 7,745 ledger documents and the existing job document. Gzip BSON Extended JSON lines preserve BSON types. All checksums, parse checks and record counts passed: **true**.
- Backup directory: `my-sawari/tmp/conversation-recovery-20261231T111500Z/`. Its Windows permissions restrict access to the current user, and Git ignores it. Private environment snapshots are in that directory. No backup contents or credentials were printed.
- Executed `npm run lead:conversations:apply` successfully, then reran it successfully after hardening preflight. No index or collection was dropped. Mongoose autoIndex remains false.
- `npm run lead:conversations:check` uses the same exact readiness rules as the API and now passes. Text fields, compound prefixes, weights, languages, unique/partial constraints and unsafe option drift are checked. Successful readiness is cached briefly per database connection and invalidated on disconnect; a failed check recovers immediately after migration.
- Preflight stops before changing indexes when a named definition conflicts or unique keys contain duplicates. It does not delete conflicting records. Driver permission/failure codes are reported without raw URI/customer data. Partial index-build failures retain completed work for safe diagnosis and rerun.

| Collection | Required index | Verified state |
| --- | --- | --- |
| vercelLeadConversations | unique_conversation_contact | ready |
| vercelLeadConversations | conversation_inbox | ready |
| vercelLeadConversations | conversation_lead | ready |
| vercelLeadConversations | conversation_phone | ready |
| vercelLeadMessages | unique_message_whatsapp_id | ready |
| vercelLeadMessages | unique_message_provider_record | ready |
| vercelLeadMessages | unique_message_wati_alias | ready |
| vercelLeadMessages | unique_message_client_key | ready |
| vercelLeadMessages | message_history | ready |
| vercelLeadMessages | message_unread | ready |
| vercelLeadMessages | message_local_id | ready |
| vercelLeadMessages | message_pending | ready |
| vercelLeadMessages | message_media_pending | ready |
| vercelLeadMessages | message_text | ready |
| vercelLeadMessageEvents | unique_message_event | ready |
| vercelLeadMessageEvents | message_event_refs | ready |
| vercelLeadActivities | activity_timeline | ready |
| vercelLeadActivities | unique_activity_ref | ready |

## Existing-event backfill

The saved event ledger contained **zero eligible incoming-message events**, despite containing contacts/call/import metadata. Backfill was executed and rerun: found **0**, conversations created **0**, copied **0**, present **0**, skipped **0**, failed **0**. There were no skipped backfill records to reconcile.

Backfill now normalizes numbers, verifies business/creator membership and same-business VercelLead links, commits each message and its thread summary together, preserves existing lead links and lead documents, retries thread-creation races, and marks recovered messages historical. It does not reset archive/opt-out state or turn old messages into new unread/socket notifications.

## Actual WATI import and data safety

| Measure | Actual result |
| --- | ---: |
| Provider history events fetched | 1447 |
| Newly imported real messages/templates | 1011 |
| Existing messages updated | 0 |
| Skipped items | 449 |
| Stored conversations | 66 |
| Stored messages | 1011 |
| Cumulative earlier failed page attempts | 2 |
| Job state | stopped |
| Resume conversation page / message page | 2 / 8 |

These are a **partial-account import**, not a claim that all WATI history has finished. Skipped items include unsupported non-message events, duplicate stable identities and unresolved conversation rows, so this mixed skipped counter is not a separate count of failed customer records. The two failed attempts occurred before the heartbeat correction; their counters remain visible rather than being erased. The stopped job has no current error, and all committed messages remain available.

- Real incoming/outgoing text, templates and supported media metadata were saved with provider timestamps and available delivery/read statuses. No customer message was sent by this recovery.
- One already-stored real provider page was replayed twice through the existing store: first replay imported **0**, second replay imported **0**, lead document unchanged **true**.
- Database duplicate groups: conversations **0**, provider-message identities **0**, common WhatsApp identities **0**.
- VercelLead still uses exactly **vercelLeads**; Original Lead still uses **leads**. No `vercelleads` collection exists. No legacy leads were copied into Fleet storage.
- All **3659 original legacy documents** match their pre-migration fingerprint: **true**. The live collection grew from 3659 to 3660: 1 later ObjectId record appeared during the audit. The full-collection fingerprint therefore changed, but the original subset is unchanged. Recovery and isolated tests do not write the legacy model.
- Booking credential values are unchanged: **true**. Only authorized local configuration keys changed: APP_BASE_URL and the two history enable/reuse flags. Existing user references, manual Lead fields, statuses, assignments and follow-ups are preserved.
- Final configured-secret scan found **0 private secrets in changed source files**. The private environment and backup directory remain Git-ignored.

## API, browser and production verification

- Actual local authenticated inbox, second cursor page, thread detail and message history: **HTTP 200**. Second page returned 30 rows with 0 repeated IDs.
- Actual linked Edit Lead detail, both with and without `?historyPage=1`: **HTTP 200**.
- Actual Read, Unread, Archived and no-match search filters: **HTTP 200**. Invalid cursor: **400**. Unauthenticated inbox: **401**. Isolated tests cover cross-business and assigned-only authorization.
- Actual Chrome against localhost frontend/backend: inbox loaded **true**, setup error **false**, history control present **true**, messages loaded **true**, invalid Lead error **false**, Edit Lead panel controls **38**. HTTP errors: **0**. At a 390px viewport the page width was 390px. Browser authentication stayed in an isolated private profile and was cleared before close. No lead edits or message sends were made.
- Live application connectivity is now labeled separately from WATI synchronization in the tooltip. Setup/permanent errors are not hidden or retried indefinitely. A failed refresh preserves existing inbox rows and exposes Retry. Migration recovery and history completion invalidate the affected queries while preserving drafts and forms.
- Actual protected provider checks: history **200/true**, booking-template/sender metadata **200/true**. These are read-only checks, not a live message-send test.
- Hosted `https://my-sawari.onrender.com`: health **200**, authenticated inbox **200**, new history status **404**, separate history operation exposed **false**. The deployment is not verified as current.

## Test and build results

- Backend final targeted regression: **76/76 passed**, 0 failed. Includes storage readiness/migrations, transactional backfill, history replay/concurrency/checkpoints, slow-page heartbeat behavior, interrupted-job recovery during a held contacts request, all required webhook/WATI/contact tests, booking template/driver parameters and durable notification protection.
- Frontend final targeted regression: **172/172 passed**, 0 failed. Includes Lead Conversation, Lead Management, request/cache control, integration settings and New Booking.
- Production frontend build: **exit 0**, `npm run build -- --webpack`, in an isolated source snapshot without private environment files. Existing preferredRegion deprecation warning remains. The checkout's production source was checked against the snapshot.
- Backend changed-module syntax checks: **30 passed**. Neither repository defines lint or standalone typecheck scripts; the backend has no build script. No scripts were invented or errors suppressed.
- Full repository suites were not rerun in this focused recovery phase. The earlier broad-run failures and baseline comparisons remain documented in [WATI_HISTORY_VERIFICATION.md](WATI_HISTORY_VERIFICATION.md); this report does not claim every unrelated repository test passes.

## WATI webhook status and remaining deployment work

Configured credentials, verified API reads, configured webhook subscriptions and an actual webhook received are separate facts:

- Leads credentials and history read permissions: verified. Booking credentials: independent and verified read-only.
- Existing WATI subscription: **one Enabled WhatsApp subscription**, unchanged. Its receiver has a different origin/path from this Fleet callback. Read-only quota check reports **4 distinct receiver URLs maximum**. No WATI POST, PUT or DELETE subscription request was made.
- The public Fleet receiver exists: missing authentication returns **401**; the configured private token passes authentication and an unsupported GET returns **405**. This does not establish that a real WATI event reached it or that the latest source is deployed.
- A new callback was not registered against an outdated deployment. No real incoming webhook delivery to this module is claimed. Booking, handover, driver and existing webhook behavior were not repurposed.
- No Render deployment credential, Render/GitHub CLI, connected Render tool, or repository deployment workflow was available. Deployment was requested separately; no public code release was performed.

Deployment sequence:

1. Deploy the reviewed backend changes through the existing Render service workflow, preserving its start command and existing MongoDB/booking credentials. Set the server-side values below on Render too; editing the local private .env does not update Render:

```dotenv
APP_BASE_URL=https://my-sawari.onrender.com
WATI_HISTORY_SYNC_ENABLED=true
WATI_HISTORY_USE_LEADS_CREDENTIALS=true
WATI_HISTORY_PAGE_SIZE=50
```

Reuse its existing WATI_API_LEADS_URL, WATI_API_LEADS_TOKEN and WATI_PHONE_NUMBER for the verified account. Keep booking WATI_API_URL/TENANT_ID/API_TOKEN unchanged. Do not put credentials in frontend variables or chat. Ensure production error handling is enabled; the currently deployed missing-route response includes a stack field.

2. On the deployed service, run `npm run lead:conversations:check`. The shared configured database is already migrated. If a different database is selected, review the plan and take a backup before `npm run lead:conversations:apply`; do not copy or drop collections. Verify public history status returns 200, the protected history connection check passes, historical metadata is returned and imported history is not marked newly unread.
3. Resume the stopped job using the existing **Sync WATI Conversations** button. It sends resume=true. With the same configuration it resumes from conversation page 2, message page 8. A changed token/workspace fingerprint starts a fresh scan whose stable IDs still prevent duplicate inserts. The existing scheduler continues bounded work; no temporary recovery process is required.
4. Independently register a new WATI receiver only after the deployed implementation is verified. Preserve the existing subscription ID, URL, events, secret and Enabled state. The new receiver is `https://my-sawari.onrender.com/api/v1/leads/integrations/webhooks/wati?token=<private WATI_WEBHOOK_SECRET>`. Never publish the completed secret-bearing URL.
5. Use the documented V3 subscription API and the live event-types directory. For this verified Default WhatsApp account, channel_id is **null**, not a phone/tenant/contact ID. Select only supported incoming-message, outgoing-message and receipt events handled by the existing adapter. Read subscriptions before any uncertain retry so creation is not duplicated. Do not overwrite the unrelated subscription.
6. Verify an actual permitted incoming event is durably stored, matches its lead, appears through the existing Socket.IO/change stream, and renders without reload. Do not send test customer messages or seed fake production leads. This final live webhook verification remains pending.

## Files created in this recovery phase

- scripts/check-lead-conversations.mjs
- tests/lead-conversation-storage.test.mjs
- tests/lead-sync-scheduler.test.mjs
- LEAD_CONVERSATION_RECOVERY.md

## Existing files modified in this recovery phase

Backend: package.json; scripts/migrate-lead-conversations.mjs; src/integrations/conversation-store.js; src/integrations/lead-sync-scheduler.js; src/integrations/wati-conversation-sync.service.js; src/integrations/wati-history-store.js; tests/lead-conversations.test.mjs; tests/wati-history.test.mjs; WATI_HISTORY_SETUP.md; WATI_HISTORY_VERIFICATION.md. The private ignored .env changed only the three authorized keys above. History files that were already untracked at the start were preserved and updated, not recreated as a parallel implementation.

Frontend: app/lead-management/lead-conversation/_ConversationsClient.jsx; app/lead-management/lead-conversation/_Inbox.jsx; tests/lead-conversation.test.mjs. Existing dark/yellow styles and the shared Edit Lead form remain in use.

Temporary operational scripts and sanitized evidence are under the workspace .tmp directory; private backups stay under ignored backend tmp. Prior uncommitted work, original Lead/VercelLead model definitions and unrelated booking/payment/vehicle workflows were retained. No dependencies were added.

## Verified provider references

- [List conversations](https://docs.wati.io/reference/conversations_listconversations)
- [Get messages](https://docs.wati.io/reference/conversations_getmessagesbyconversationid)
- [Get channels](https://docs.wati.io/v2.7/reference/channels_getchannels)
- [List webhook subscriptions](https://docs.wati.io/reference/listwebhooks)
- [Create webhook subscriptions](https://docs.wati.io/reference/createwebhooks)
- [Webhook URL quota](https://docs.wati.io/reference/getwebhookmaxquota)
- [Webhook setup and migration](https://docs.wati.io/reference/introduction-1)
