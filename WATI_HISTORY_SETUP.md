# WATI conversation history and booking notification protection

**Live recovery update, 31 December 2026:** the configured database has been backed up and migrated, and 1,011 actual WATI messages across 66 conversations have been stored and displayed. The history flags are enabled, but the remaining import is paused at its durable checkpoint until the public Render backend receives the tested history compatibility update. Its new history endpoint still returns 404. The original read-only findings below describe the earlier implementation phase. See [LEAD_CONVERSATION_RECOVERY.md](LEAD_CONVERSATION_RECOVERY.md) for execution results, browser verification and remaining deployment/webhook steps.

**Current deployment procedure:** [RENDER_WATI_DEPLOYMENT.md](RENDER_WATI_DEPLOYMENT.md). The owner will deploy through the existing Render service. The complete backend file manifest is `WATI_RENDER_RELEASE.json`; new untracked source files must be included. Full import and real callback verification remain pending.

Implemented against the existing Express/Mongoose backend and Next.js dashboard. This extends the existing contacts importer, Conversation workspace, event ledger, MongoDB change streams, Socket.IO and TanStack Query. No dependency, database, Redis service, message queue, chat application or lead collection was added.

## Findings and live verification

The contacts importer reads `getContacts`; it does not provide conversation history. The existing message store supported live ingestion and sending but had no V3 history reader, resumable history job or history controls. Booking and contacts credentials already had separate purposes and remain separate.

Read-only checks on **31 December 2026** confirmed:

- Contacts: first page returned 1,000 contacts; pagination reported 14,511 contacts / 15 pages. No contacts were imported by this verification.
- Booking: the existing approved `booking_confirmation_message_v1` template, zero parameters, static media and matching sender verified. No notification was sent. The initial metadata verification took approximately 4.98 seconds.
- Existing leads credentials have access to V3 channels, conversations and messages. The account's Default WhatsApp channel has no connected-channel ID. Its phone matched `WATI_PHONE_NUMBER`. A 50-conversation page and a 50-event history page were fetched. Of those 50 history events, 42 were messages and 8 were ticket events, which are intentionally excluded.
- A later bounded pagination check returned 100 unique conversations across two pages. Its selected complete thread contained 23 events: 9 ordinary messages, 5 outgoing broadcast templates and 9 ticket events. All 14 message/template records parsed. These are samples of a changing live inbox, not a full-account import count.
- This live account omits nullable `channel_id` for Default-channel results and returns Unix-seconds message timestamps, sometimes fractional. It also returns uppercase statuses and outgoing `broadcastMessage` records containing `final_text`, `status_string` and `created`, without `owner` or `type`. These verified formats are handled explicitly; template names are not inferred from message text. Actual conversation IDs, rather than contact IDs, address message history.
- During the earlier read-only phase, no historical database insertion or live browser verification was performed. The subsequent recovery phase performed both; it still sent no customer messages. A full-account history import is a resumable background operation and must not be described as complete until its job finishes.
- The earlier read-only check found all 18 conversation-store indexes absent. The recovery phase has since created and verified them. The two private history enable/reuse flags and the authorized public `APP_BASE_URL` changed; existing credentials remain intact.

The sanitized verification artifacts and full test logs are in the workspace `.tmp` directory. They contain counts and response field names, not tokens, customer names, numbers or message content.

## Configuration and credentials

The complete example is [`.env.example`](.env.example). Credentials remain server-side. Existing booking values must remain unchanged.

For the existing, successfully verified leads credential, add these **non-secret opt-ins** to the private backend environment:

```dotenv
WATI_HISTORY_SYNC_ENABLED=true
WATI_HISTORY_USE_LEADS_CREDENTIALS=true
WATI_HISTORY_PAGE_SIZE=50
```

This mode reads only `WATI_API_LEADS_URL` and `WATI_API_LEADS_TOKEN`. It validates the existing account URL, derives the V3 origin without its tenant path, lists channels and selects the unique WhatsApp channel matching `WATI_PHONE_NUMBER`. Default channels retain their actual null ID. No invented ID, booking-token fallback or automatic legacy-endpoint fallback is used. Leave `WATI_HISTORY_CHANNEL_ID` empty for this account's verified Default channel.

Alternatively, use a dedicated history credential:

```dotenv
WATI_HISTORY_SYNC_ENABLED=true
WATI_HISTORY_USE_LEADS_CREDENTIALS=false
WATI_HISTORY_API_URL=https://live-mt-server.wati.io
WATI_HISTORY_API_TOKEN=
WATI_HISTORY_CHANNEL_ID=
WATI_HISTORY_PAGE_SIZE=50
```

The dedicated URL must be the assigned HTTPS WATI origin, without a tenant or API path. In dedicated mode, configure a verified connected WhatsApp channel ID. For the Default-channel account verified above, use explicit leads reuse. Do not substitute a contact ID, phone number or fabricated channel ID. A configuration change is not silently associated with another stored workspace.

History is disabled by default. Missing or invalid history settings disable only history. Page size is 1–100. Tokens have any existing `Bearer` prefix normalized. Placeholder settings, unrelated hosts, URL credentials, query strings, duplicated tenant paths and redirects are rejected. No token or raw provider error is returned to the browser.

WATI dashboard setup:

1. Open the correct workspace's **Developers → API keys & agents**.
2. Prefer a named read-only token with access to the required workspace and channel. The already configured leads token passed the current read checks, so no additional token is currently needed for those reads.
3. Channel discovery accepts the documented `channelsv3:read`, `wati_integration:read` or `api` alternatives. Conversation listing accepts `conversationsv3:read` or `api`; messages also accept `wati_integration:read`. Role, channel, workspace and plan restrictions still apply. A 403 is not necessarily a missing scope.
4. Store credentials privately and restart the backend after changing environment configuration. Never paste them into frontend settings or source code.
5. In the existing administrator integration settings, verify contacts, history and booking metadata independently. These tests make only read requests. Webhook configuration and observed webhook delivery remain separate states.

Existing booking configuration remains `WATI_API_URL`, `WATI_TENANT_ID`, `WATI_API_TOKEN` and `WATI_BOOKING_CONFIRMATION_TEMPLATE_NAME`. Existing `WATI_ENABLED`, `WATI_PHONE_NUMBER` and webhook-secret behavior remains intact. Contact import remains `WATI_API_LEADS_URL` + `WATI_API_LEADS_TOKEN`. History reuse is explicit and never reuses booking credentials.

## Routes and permissions

All paths below are relative to `/api/v1`. Existing authentication and Lead permissions apply; business scope comes from the authenticated user. The existing active `LEAD_INTEGRATION_USER_ID` must belong to that business and retain the required View / View All / Create permissions. Requesters need the existing Lead Sync permission to start or cancel history. Sales staff cannot bypass assigned-lead visibility.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/leads/manage/conversations/sync/wati` | Configuration/progress available to an authorized reader; initiation capability is server-controlled |
| POST | `/leads/manage/conversations/sync/wati` | Start all-history sync; `{ "resume": true }` resumes an interrupted/failed/stopped compatible job |
| POST | `/leads/manage/conversations/sync/wati/stop` | Request cancellation at a safe page boundary |
| POST | `/leads/manage/conversations/:id/sync/wati` | Sync one discovered conversation using its MongoDB conversation ID |
| POST | `/leads/integrations/admin/wati/test/contacts` | Administrator-only read check |
| POST | `/leads/integrations/admin/wati/test/history` | Administrator-only channel/list/message read check |
| POST | `/leads/integrations/admin/wati/test/booking` | Administrator-only template and sender read check; does not send |

Existing contacts sync, Lead CRUD, conversation/message/media/activity routes, webhook callbacks, booking routes and handover routes retain their URLs and response contracts. Sync bodies accept only a boolean `resume`; connection-test bodies are empty objects. Static sync routes precede document-ID routes. Requests have existing authentication plus explicit permission checks and per-user rate limits.

Upstream reads:

- Contacts: existing tenant-scoped `GET /{tenant}/api/v1/getContacts`.
- Discovery: `GET /api/ext/v3/channels`.
- Conversations: `GET /api/ext/v3/conversations`, `page_number`, `page_size`, `channel_type=whatsapp`, `channel_scope=all`, and the verified connected channel ID when one exists.
- Messages: `GET /api/ext/v3/conversations/{actualConversationId}/messages` with V3 pagination.
- Booking: existing tenant-scoped template/channel reads and `POST /api/v2/sendTemplateMessage` remain unchanged. History never invokes a send endpoint.

No legacy history fetching is enabled: a legacy configuration has not been explicitly verified. There is no guessed fallback between API versions, tenants or credentials.

## Storage, matching and synchronization

- Leads remain exclusively in existing **`vercelLeads`** through `VercelLead`. The history path does not create leads or change the 33 business fields. It resolves provider contact IDs using existing imported WATI contacts within the authorized scope. Run the existing contacts import first when contacts are missing.
- Existing `vercelLeadConversations` gain optional workspace, channel, provider conversation/contact IDs and sync metadata.
- Existing `vercelLeadMessages` gain a historical flag, optional secondary WATI record identity and booking/handover notification metadata. `accepted` distinguishes WATI acceptance from an actual Sent/Delivered/Read receipt.
- Existing `vercelLeadSyncJobs` stores a namespaced job, configuration fingerprint, lease, page/conversation checkpoint, cancellation flag and actual counters. Call-history jobs are kept separate in the same existing model.
- Existing message-event and append-only activity models retain receipt correlation and original historical message times. The original `leads` collection and original `Lead` model are not modified or used by the history path.
- One new partial unique index, **`unique_message_wati_alias`**, protects a secondary WATI record ID when Meta delivered the canonical message first. Existing WhatsApp-ID, provider-record and client-key unique indexes continue to protect primary identities. No unique phone constraint is introduced.

Matching includes authorized business, workspace, verified sending account and normalized customer phone. Exactly one compatible active enquiry can be linked; ambiguous enquiries remain unassigned for review. Existing lead links, sources, assignments, statuses, rental details, remarks, follow-ups, archive state and opt-out state are preserved.

The existing customer transaction fence serializes webhook/history activity. Message data, page counters and the next checkpoint commit in one majority-write transaction. Stable WhatsApp, WATI and local send IDs reconcile repeated deliveries and cross-provider observations; text/time similarity is never used as a message identity. Statuses never regress from Read or Delivered to older provider states.

Jobs fetch at most 20 provider pages per execution slice, one request at a time per business, with a deliberate pause between message pages. The existing scheduler resumes abandoned leases and, after a successful first run, performs incremental checks. It does not launch an initial full import just because a user opens the lead table. Unchanged provider threads are skipped in incremental runs. Explicit full sync can reconcile all available pages. Cancellation stops after the current safe page. Retry/resume preserves saved pages and does not resend customer messages.

Reads have timeouts, response-size limits, no redirects and bounded retry/backoff. Long provider rate limits stop the job with a safe error for later retry. Each pagination request is constructed locally; provider-supplied next-page URLs are never followed with credentials. Provider pages are not snapshots: arrivals or archival can move results. Repeating a full sync safely reconciles shifted records; counts represent the current job's processed observations.

Historical timestamps are preserved in UTC and displayed in IST. Ticket events are excluded. Historical imports do not increment unread counts, reopen archives, reset opt-outs, send notifications, invoke follow-ups, change lead status or open a messaging window using import time. Actual provider incoming times can update the last trustworthy incoming timestamp.

## Dashboard and realtime

The existing three-panel `/lead-management/lead-conversation` layout remains. Existing MongoDB messages render immediately. Controls offer all/current sync, actual counters, stop, last synced and retry. Selecting an incomplete discovered conversation can request missing history in the background. Existing cursor pagination loads older stored messages.

The existing change stream emits updated inbox rows. Historical inserts refresh their stored thread without being replayed as new incoming socket messages. A changed history timestamp causes a targeted active-thread Query refresh, including for readers who cannot initiate sync. Live webhook messages and receipts continue through the existing message events. Drafts, scroll anchoring, filters and unsaved Edit Lead values remain intact. Individual message/history events do not reload the Lead table or booking pages.

Existing server-authorized administrator settings display contacts, history, outbound configuration, template verification, webhook observation and actual sync times separately. Environment presence alone is never called a verified connection.

## Booking safety

`sendBookingCreatedMessage`, `sendBookingConfirmation`, `verifyBookingCreatedTemplate` and `sendDriverAssignedMessage` retain their public behavior and result contracts. Booking and handover controllers pass optional persisted business-event context only after successful persistence/commit, using the saved customer mobile number. Invalid, uncommitted or cancelled bookings do not gain a new send path. A provider failure cannot roll back the committed booking.

The existing exact approved template, language, zero-variable requirement, `mediaFromPC` static media, WABA and enabled matching sender checks remain. No guessed parameters or media URLs were introduced. Driver notification parameters are unchanged. Booking creation and handover remain separate notification events.

With the existing conversation indexes initialized, the existing message store serves as a durable send claim. Its unique client-key identity covers business, sending account, booking/handover ID, event, recipient and template. Concurrent requests for the same event do not issue multiple sends. Ambiguous outcomes stay Unconfirmed, including after interruption; there is no blind retry worker. Local/provider IDs reconcile faster webhooks and later history. A template name alone cannot claim an unrelated outside send. Authorized booking viewers receive associated references; other conversation readers receive only the notification type.

Only successfully verified template/sender metadata is cached, for 30 seconds. Concurrent verification shares one in-flight lookup; explicit connection tests remain fresh. A provider refusal or error invalidates the cache. Isolated tests verify two metadata reads shared by concurrent initial notifications, then no additional metadata read inside the valid cache period. No live end-to-end send latency measurement was performed. The measured read-only initial verification was about 4.98 seconds, not a delivery time.

For installations that have not initialized Conversation storage, existing notifications retain their legacy sending behavior. Durable notification deduplication requires the documented index initialization. Unknown outcomes without provider correlation IDs require an operator to inspect WATI before an explicit retry.

## Deployment and rollback

For this already-migrated installation, follow [the current Render handoff](RENDER_WATI_DEPLOYMENT.md): check readiness first and preserve the stopped job until the hosted API passes its gates. The initialization commands below describe a new or previously uninitialized installation; do not rerun unrelated migrations merely to deploy.

1. Deploy/review the backend and dashboard source changes together. Use the existing Node version and npm lockfiles: `npm ci` in each project.
2. With the intended MongoDB connection configured privately, initialize only the existing storage/index definitions:

   ```sh
   cd my-sawari
   npm run lead:indexes:apply
   npm run lead:events:apply
   node scripts/migrate-lead-conversations.mjs --apply --indexes-only
   ```

   These are idempotent index operations for the existing Vercel Lead models. `--indexes-only` deliberately skips the older event-message backfill; it copies no legacy leads, creates no sample leads and renames/deletes no collection. MongoDB must support transactions/change streams (replica set or Atlas). Inspect the existing `:plan` commands first as required by your release process. The authorized recovery subsequently applied the conversation migration to the configured shared database and verified all 18 indexes; see the execution report for its backup and results.
3. Retain the existing booking/contact/webhook settings and integration user. Privately add the explicit history enable + leads-reuse flags shown above. Restart the backend with the existing deployment process (`npm start` for the Express service).
4. In `dashboard-my-sawari`, run `npm run build -- --webpack` and use the existing Next hosting/start process (`npm start` when self-hosted). The audited production build uses an isolated copy of the same sources; no private `.env` was copied.
5. As an authorized administrator, run the separate read-only history and booking checks. Run the existing contact sync if necessary, then **Sync WATI Conversations** in the existing Conversation workspace. Observe real counts; inspect a stored thread and repeat synchronization to confirm duplicates are skipped in your deployed account.
6. Confirm existing booking, handover and driver workflows through your normal approved test recipient. Do not send test messages to customer numbers. Live message-send testing was not performed here.

To disable only history, set `WATI_HISTORY_SYNC_ENABLED=false` and restart. Existing contacts, verified webhooks and booking credentials remain unchanged. Stop an active history job before changing configuration; saved data remains. Prefer this configuration rollback. Before a backend source rollback, retain the additive Accepted-status/receipt compatibility and durable notification claims, or pause notification dispatch while an operator reconciles in-flight outcomes. Older backend receipt transitions do not understand Accepted records. Keep the additive fields/indexes and saved messages; do not drop data, reset notification identities or relabel unknown outcomes as Failed to force retries.

## Troubleshooting and limits

- **SETUP_REQUIRED:** run `npm run lead:conversations:check` against the API's database to see the exact missing/mismatched definitions, review the additive migration and take a backup before applying it. The configured database now passes this check.
- **History controls absent:** check the two opt-in flags, runtime restart, existing Lead Sync permission and integration-user scope. These flags were enabled in the authorized recovery phase.
- **Long history page repeatedly fails with MongoDB code 112:** heartbeats must not update the job checkpoint document during the message transaction. The implementation now renews before storage and pauses heartbeats for a transaction bounded to 60 seconds, below the 90-second lease.
- **401:** token, workspace or regional host is invalid/expired. **403:** verify scopes, role, channel access and plan. Existing live leads credentials passed these reads on the verification date.
- **Channel mismatch:** verify `WATI_PHONE_NUMBER`, connected-channel ID if applicable, workspace and sandbox state. Default WhatsApp channels do not have a connected-channel ID. Never borrow an Instagram or Messenger channel ID.
- **No messages imported:** import accessible WATI contacts first, inspect skipped/ambiguous matching, and verify real conversation IDs. Non-message ticket events are intentionally skipped.
- **429/outage:** existing saved messages are retained; wait for provider cooldown and retry/resume. No booking credential rotation is necessary for a history-only failure.
- **Archived, opted-out or ambiguous lead:** history preserves that state. Select/link the appropriate enquiry using the existing review workflow instead of forcing a merge.
- **Media:** download remains authenticated through existing private storage, using history-read credentials for historical WATI media. Expired/unavailable media has the existing failure state. Live media downloads and live message sending were not verified.
- Cross-provider reconciliation needs a reliable common identifier. Broadcast records can omit local/WhatsApp IDs. Text/time similarity is never used to claim they are the same message; an operator may need to review records that lack correlation IDs.
- The recovery verified multi-page live import, 1,011 persisted messages and actual local browser display. The remaining full-account import is stopped pending deployment of the latest API. Hosted inbox comparison and real callback delivery are still required before completion.

## Files

New backend files: `src/integrations/wati-history.client.js`, `src/integrations/wati-history-store.js`, `src/integrations/wati-conversation-sync.service.js`, `src/integrations/wati-operation-status.js`, `src/services/bookingNotification.service.js`, `tests/wati-history.test.mjs`, `tests/wati-booking-notification.test.mjs`, and this setup report.

Modified backend files: `.env.example`, `scripts/migrate-lead-conversations.mjs`, `src/config/env.js`, the Lead/Handover/LeadConversation/LeadIntegration controllers, `conversation-indexes.js`, `history-sync.service.js`, `lead-sync-scheduler.js`, the existing Conversation/Message/SyncJob models, `src/realtime/changeFeed.js`, the existing conversation/integration routers, `leadConversation.service.js`, `wati.service.js`, `tests/helpers/harness.mjs`, and `tests/lead-conversations.test.mjs`.

New dashboard file: `app/lead-management/lead-conversation/_WatiHistoryTools.jsx`.

Modified dashboard files: `_ConversationsClient.jsx`, `_Thread.jsx`, `_ConversationUi.jsx` and `conversation.css` in the existing Conversation page; `app/lead-management/_LeadIntegrationTools.jsx` (keeps WATI message-job events out of call-import controls); `app/settings/_LeadIntegrationStatus.jsx`; `lib/queries/leadConversations.mjs`; `lib/useLiveConversations.mjs`; `services/leadConversations.js`; `services/leads.js`; `components/fleetNavigation.mjs` (restores the requested Fleet Dashboard group label); and the existing JSX test loader and Lead Conversation/Management/request-control tests. Manual LeadForm and booking UI components were not modified. Tests now route both relative and alias realtime imports to the same mock, and account for the existing five-second prefetch and its cleanup listener.

## Verified references

- [WATI authentication, credential setup and regional hosts](https://docs.wati.io/reference/authentication)
- [List conversations and channel filtering](https://docs.wati.io/reference/conversations_listconversations)
- [Get conversation messages, pagination and identifiers](https://docs.wati.io/v2.7/reference/conversations_getmessagesbyconversationid)
- [Channel discovery and Default entry](https://docs.wati.io/v2.7/reference/channels_getchannels)

Automated test/build results are recorded in the accompanying verification and recovery reports. The earlier bounded API samples alone do not prove database insertion; the subsequent recovery separately verified actual persisted messages and browser rendering. No full-suite success or completed full-account import is claimed.
