# WATI Lead Conversation realtime correction — 1 January 2027

The code correction is implemented. Production completion remains gated on the
deployment and genuine approved-contact callback checks below. A connected socket,
configured credentials, or a successful historical read does not prove WATI
webhook delivery.

## Actual diagnosis

Read-only account/deployment checks on 1 January 2027 established:

| Stage | Actual observation |
| --- | --- |
| WATI workspace and number | Dedicated leads credentials can read the account. The phone-verified Default WhatsApp channel matches `WATI_PHONE_NUMBER`. |
| WATI subscription | Exactly one subscription exists. Its status is `Defective`, and its receiver origin/path differs from this module. It was preserved. |
| This module's receiver | Unauthenticated GET returns 401; GET using the private receiver credential returns 405. This proves authentication/method handling, not a received customer callback. |
| Successful WATI callback record | No `lastWebhookAt` was recorded for this module's ingestion actor at the initial inspection. |
| Render API | Authorized inbox/provider reads return 200. The initial runtime still reported history disabled. |
| Render Socket.IO | Authenticated WebSocket connects, but the inspected deployment omitted `reliable` and the new recovery protocol. It cannot verify the corrected source. |
| Local dashboard environment | REST and sockets both use `http://localhost:5000`; that local configuration does not prove the deployed frontend's configuration. |
| Deployed dashboard | `https://dashboard-my-sawari.vercel.app/lead-management/lead-conversation` returns 200. An actual isolated Chrome session authenticated, read the inbox (200) and opened its WebSocket to Render with the correct frontend Origin. No non-read request or message send was made. |
| Deployed REST CORS/auth | Dashboard-origin preflight returns 204 with the exact allowed origin and credentials; authenticated GET is 200, unauthenticated GET is 401. An untrusted origin receives 403 without an allow-origin header. |
| Deployed Socket.IO auth | The dashboard-origin WebSocket subscribes with an authorized token; an unauthenticated handshake is rejected with 401. The current deployment still lacks `reliable`, `leadSeq` and a `realtime:check` acknowledgement. Its visible Live label therefore does not establish callback delivery. |

The proven live interruption is **WATI subscription → this receiver**, before
normalization, MongoDB persistence, or browser rendering. There is no evidence
that a malformed frontend identifier caused that interruption.

There were additional code defects worth correcting:

* Message services suppressed direct post-commit notices whenever a mode flag
  said the change stream was active, without checking recent server responses.
* The backend did not publish the stream-health contract already understood by
  the frontend. A socket handshake could therefore display Live during degraded
  database delivery.
* Thread events had no sequence/reconciliation check for missed events while a
  browser remained connected or backgrounded. Reconnect recovery could reuse an
  HTTP read started before the missed event.
* Lead edits have a separate version from conversation revisions; a later HTTP
  snapshot could replace newer lead details at an equal conversation revision.
* Documented WATI template-sent events use ISO `created`, whereas session events
  use Unix `timestamp`. The previous receipt mapper substituted processing time
  when the Unix timestamp was absent.
* WATI-side sends for a known lead without an existing thread were not stored.
  Outside messages and their inbox/activity updates also needed one transaction.
  Ambiguous sends could be acknowledged and discarded while a template send was
  still awaiting its identity.

## Final event flow

```mermaid
flowchart LR
  W[WATI message/status callback] --> A[Existing receiver authentication]
  A --> N[Existing provider normalization]
  N --> D[MongoDB durable message and conversation updates]
  D --> P[Direct post-commit notification]
  D --> C[Database change stream on each backend instance]
  P --> R[Shared dispatcher: RBAC and duplicate suppression]
  C --> R
  R --> S[Existing authenticated Socket.IO connection]
  S --> U[Versioned message/inbox overlays]
  U --> V[React updates without page reload]
```

All message/conversation/activity storage remains in the existing
`vercelLeadMessages`, `vercelLeadConversations`, `vercelLeadMessageEvents` and
`vercelLeadActivities` collections. Lead operations use `VercelLead` and exactly
`vercelLeads`. The original `Lead`/`leads` collection is untouched.

## Changes

Backend:

* `src/realtime/changeFeed.js`: bounded empty-batch checks, freshness-based stream
  health, authenticated health acknowledgement, resume-after recovery and a
  fresh-stream/resync path for invalid or expired resume positions. No change
  stream is globally disabled. MongoDB still distributes other-instance writes.
  Polling and WebSocket upgrades now share REST's existing `CLIENT_URL` allowlist;
  native/server clients without Origin still use the existing bearer policy.
* `src/realtime/leadEvents.js`: bounded per-socket duplicate suppression and
  conversation-event sequence numbers. Every payload still follows the existing
  business and lead visibility checks. Failures signal an authorized REST resync.
* `src/services/leadConversation.service.js`: always announces committed local
  message writes, retains provider time, publishes identity enrichment revisions,
  conservatively creates missing WATI-side threads, and commits outside messages,
  inbox metadata and activity together. A pending ambiguous template identity
  returns 503 for a safe provider retry; it never triggers another customer send.
* `src/integrations/message-content.js`: documented template/session times,
  WhatsApp channel checks and phone-bearing BSUID receipt variants. No processing
  time is invented for an invalid message timestamp.
* `src/controllers/leadIntegration.controller.js`: binds outside messages to the
  existing verified ingestion user and records successful receipt-only callbacks.
* `scripts/configure-wati-lead-webhook.mjs`: read-only plan by default; optional
  guarded creation of one additional receiver. No update/delete/test-message API.
* `tests/lead-realtime-recovery.test.mjs` and
  `tests/wati-webhook-setup.test.mjs`: isolated transaction, outage, deduplication,
  tenant-scope and additive setup regression tests.

Dashboard:

* `services/realtime.js`: conversation sequence checks, bounded health checks on
  the one shared socket, visibility/online recovery, strict payload validation
  with safe REST recovery, and explicit delayed/unauthorized states.
* `lib/useLiveConversations.mjs`: recovers on mounting into an already connected
  shared socket and preserves independent message/conversation/lead revisions.
* `lib/leadConversations.mjs`: prevents stale conversation reads from undoing a
  newer lead version.
* `_ConversationsClient.jsx`: coalesced active-query recovery cancels pre-event
  reads while preserving cached display data. Ordinary message events do not
  fetch the full inbox. Active text searches revalidate their server-side match.
* `_Thread.jsx`: sending configuration is labeled accurately, independently of
  webhook delivery; the compact existing controls/layout are retained.
* `tests/lead-conversation.test.mjs` and `tests/realtime-client.test.mjs`: recovery,
  revision, listener, sequence, draft and unsaved-form coverage.

The preceding pagination fix and its model fields/tests remain part of this
checkout. Deploy those files too; the earlier pagination-only release manifest
does not describe this combined correction.

## Verification

The real Chrome check used **two independent browser contexts**, separate active
agent accounts, the actual Express API, a real isolated MongoDB replica set and
actual Socket.IO/change streams. Provider network calls were mocked; fake writes
were restricted to the isolated database.

It verified incoming bubbles/previews, a new inbox conversation, unread counts,
pending → sent → delivered → read, another agent's outgoing message, direct WATI
template events, duplicate replay, offline/reconnect recovery, preserved manual
source, preserved drafts/unsaved lead fields/selection/scroll, New Messages while
reading older content, and a 390px mobile viewport without horizontal overflow.
Navigation count stayed **1**. Navbar and current-thread history controls remained
in place. The workspace header stayed approximately 56px high.

Measured local propagation: **384ms committed message → visible Chrome bubble**.
The dedicated socket test measured **175ms commit → socket event** in an earlier
isolated run. These are local observations, not external WATI delivery latency
or a production performance guarantee.

Actual command results (1 January 2027):

| Check | Result |
| --- | --- |
| Dashboard conversation, realtime client, Lead Management/request/status and New Booking tests | 185/185 passed; exit 0. |
| Affected backend conversation, recovery and dashboard realtime rerun | 42/42 passed; exit 0, including the provider clock rejection. |
| Final backend origin, recovery, permission, tenant hierarchy and receiver setup run | 20/20 passed; exit 0. Includes allowed/denied browser origins, native clients, authentication, future clocks, stream stall/resume, outside-send atomic rollback and safe webhook retries. |
| Broader 20-file backend regression run | 124/133 passed; exit 1. Eight booking-edit/payment failures also reproduce on unchanged HEAD source in an isolated snapshot (22/30 passed, eight failed). One timing-sensitive maintenance-notification coalescing assertion failed once and passed on the 42-test rerun. This is not an all-green full-suite claim; no tests were removed or suppressed. |
| Dashboard production build | `npm run build -- --webpack` passed; exit 0; 42/42 pages generated. Built from a private-env-free snapshot with the public Render API/socket origins; all seven changed runtime source files match the checkout. The existing `preferredRegion` deprecation warning remains. |
| Backend syntax | All 16 changed/new JavaScript modules passed `node --check`. There is no backend compilation/build script. |
| Read-only production storage check | `npm run lead:conversations:check` passed; all 18 conversation indexes ready. No migration was executed. |
| Read-only data integrity | `Lead.collection.name === "leads"`; `VercelLead.collection.name === "vercelLeads"`; original collection exists; no `vercelleads`. Zero duplicate conversation/provider-message/WhatsApp-message groups in the audited business and zero missing message/conversation revisions. |
| Secret/source protection | Zero configured private secrets found in changed files or built frontend bundles; legacy Lead/VercelLead, booking, handover and notification source anchors unchanged. Private `.env` was not edited. |
| Guarded live receiver setup | Stopped before provider POST because the deployed recovery protocol is absent. A subsequent WATI read confirms the exact original subscription fingerprint is unchanged (one Defective receiver). No subscription was added, deleted, overwritten or disabled. |

The repository has no separate lint or standalone typecheck script. Next's build
ran its internal type step successfully; that is not a standalone typecheck claim.
The eight pre-existing booking test failures are outside this conversation fix
and remain documented rather than changing unrelated booking behavior.

## Deployment and setup

1. Deploy the complete tested backend and dashboard source through the existing
   Render/frontend workflows. No dependency/lockfile changes are required. Use
   the existing `npm ci`/`npm start` backend flow. The tested dashboard build is
   `npm run build -- --webpack`. Do not upload `.env`, private backups, `.tmp`,
   local test databases, browser profiles or customer diagnostic data.
2. Preserve the real server secrets and the current history page size/channel.
   On Render, the receiver needs existing `APP_BASE_URL`, `WATI_ENABLED=true`,
   `WATI_PHONE_NUMBER`, `WATI_WEBHOOK_SECRET`, and `LEAD_INTEGRATION_USER_ID`.
   `APP_BASE_URL` is `https://my-sawari.onrender.com`, without `/api/v1`.
3. Preserve the separate leads credentials `WATI_API_LEADS_URL` and
   `WATI_API_LEADS_TOKEN`. History opt-in remains
   `WATI_HISTORY_SYNC_ENABLED=true` and
   `WATI_HISTORY_USE_LEADS_CREDENTIALS=true`. History enablement is independent of
   receiving live callbacks. No new environment variables were added.
4. For the deployed dashboard, verify build-time
   `NEXT_PUBLIC_API_URL=https://my-sawari.onrender.com/api/v1` and
   `NEXT_PUBLIC_SOCKET_ORIGIN=https://my-sawari.onrender.com`, or the existing
   equivalent HTTP rewrite plus explicit backend socket origin. Keep the
   dashboard origin `https://dashboard-my-sawari.vercel.app` in the existing backend
   `CLIENT_URL` allowlist, preserving all other required origins. Socket.IO
   remains on `/socket.io/` on the same HTTPS backend.
5. This correction adds **no collection/index migration**. Existing conversation
   storage must already be ready. `npm run lead:conversations:check` is read-only.
   If it reports missing indexes, use the existing reviewed additive migration
   workflow in `LEAD_CONVERSATION_RECOVERY.md`; never rename/copy legacy leads.
6. From the validated operator checkout with its existing development/test
   dependencies installed, run:

   ```powershell
   Set-Location D:\Mysawari_Works\Mysawari\my-sawari
   node scripts/configure-wati-lead-webhook.mjs
   node scripts/configure-wati-lead-webhook.mjs --apply
   ```

   The first command is read-only. `--apply` verifies the phone/channel, existing
   subscriptions, event directory, URL quota, authenticated deployed receiver and
   the deployed socket recovery protocol before one create request. It requires
   the existing `socket.io-client` test dependency in the operator checkout; it is
   not a server startup dependency. It uses only the dedicated leads token, never
   booking credentials. Re-running an already complete registration creates
   nothing. After an uncertain create it re-lists instead of blindly retrying.
   A disabled/incomplete existing matching binding is left for operator review.
7. The public callback path is
   `POST /api/v1/leads/integrations/webhooks/wati`. Its private receiver token is
   assembled from server environment in memory. Do not paste the completed URL
   into reports/chat or log it. Do not delete, re-enable, redirect or change events
   on the pre-existing Defective subscription as part of this operation.
8. The leads token needs the provider's applicable channel-read and
   `webhooks:read` / `webhooks:create` permissions (or applicable existing `api`
   scope), plus its WATI workspace/role/plan access. A 403 is not proof that scope
   alone is missing. Normal session replies retain the existing sender policy and
   24-hour customer-message window.

## Required genuine live acceptance

Only test lead **LD17984304838482660** is authorized to receive a test reply.
Read-only verification found exactly one `vercelLeads` record, one WATI thread,
matching phone/channel, an open reply window and readable provider history.
No customer names, phone numbers, tokens or message bodies are in this report.

After deployment/receiver registration:

1. Verify a fresh authenticated `realtime:ready` contains boolean `reliable` and
   integer `leadSeq`; `realtime:check` must acknowledge the same authorized company.
   Compare deployed files/commit with `WATI_REALTIME_RELEASE.json`, not merely
   a reachable `/health` endpoint.
2. Verify the existing subscription is unchanged and the additional receiver is
   Enabled with the supported incoming/sent/delivery/read/failure events. Preserve
   its URL privately. Subscription registration does not prove real delivery.
3. Have the approved test account send an incoming message to the configured
   business number. Observe the real provider delivery log, durable message,
   inbox/selected-thread update, unread behavior and commit-to-visible timing.
4. Send one plainly labeled test reply from My Sawari to that approved lead only,
   using the normal UI/clientKey policy. Observe another authorized session and
   actual delivered/read callbacks. If the reply window has closed, wait for the
   approved account's incoming message; do not substitute a marketing template.
5. Send a test message from WATI to the same approved contact and verify the
   corresponding sent callback. Disconnect one browser and verify recovery.
   Replay only an already real event if needed; never send provider placeholder
   webhook samples into the production database.

The application cannot impersonate the customer's WhatsApp account. A customer
incoming message and read receipt require that account's participation. Genuine
live tests remain pending until those steps run against the corrected deployment.

## Limits and protections

* Live delivery relies on an enabled, correctly targeted provider subscription.
  No page reload or aggressive provider polling was added. Existing manual/full
  historical reconciliation remains available for provider delivery gaps.
* Delayed historical imports are not replayed as new unread messages. The previous
  oversized-page, quarantine, duplicate identity and checkpoint fixes are retained.
* Ambiguous enquiry matching stays unlinked for authorized review; no customer
  information, employee assignment or enquiry status is guessed.
* A template receipt that races an unidentified pending send remains retryable;
  ambiguous provider timeouts are never automatically resent. Provider retry
  exhaustion requires supported historical reconciliation/operator review.
* Multi-instance message propagation continues through each instance's MongoDB
  database stream; no Redis or external queue was added. Instances must use the
  same intended database and authentication configuration.
* Booking creation, payment/availability logic, booking/handover/driver messages,
  sender credentials and `booking_confirmation_message_v1` were not changed.
  Reconciliation never calls their send functions.

## Verified contracts

Provider event names/payload times and subscription setup were checked against
[WATI Message Received](https://docs.wati.io/reference/message-received),
[Session Message Sent](https://docs.wati.io/reference/session-message-sent),
[Template Message Sent](https://docs.wati.io/reference/template-message-sent),
[Delivered](https://docs.wati.io/reference/sent-message-is-delivered),
[Read](https://docs.wati.io/reference/send-message-is-read),
[List subscriptions](https://docs.wati.io/reference/listwebhooks),
[Create subscriptions](https://docs.wati.io/reference/createwebhooks), and
[Webhook logs](https://docs.wati.io/reference/getwebhooklogs).
The new-contact metadata callback alone contains no customer message text; the
receiver therefore subscribes to `message` for actual content rather than
inventing a bubble from that metadata notification.

The change-stream loop follows the existing MongoDB driver's iterator API with
`fullDocument: updateLookup`, avoiding concurrent iterator/data-event consumers.
See [MongoDB Node driver change streams](https://www.mongodb.com/docs/drivers/node/current/monitoring-and-logging/change-streams/).
