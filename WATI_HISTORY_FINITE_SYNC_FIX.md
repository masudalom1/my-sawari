# Finite WATI history and conversation display correction

Prepared 1 January 2027. The source correction and isolated regression tests are
implemented. Actual account-wide completion and the approved-contact live checks
remain separate acceptance gates. Do not interpret successful tests or a Live
indicator as proof that those gates passed.

## Diagnosis

The screenshot's page 12/1 and increasing import counters do not establish a
stalled job. The source does contain an unwanted repeat lifecycle:
`resumeConversationSync()` started another account-wide incremental job whenever
a completed job was more than two minutes old. That job began at conversation
page 1. The existing scheduler calls recovery every minute, so even a successful
import could return to Syncing without a new user request.

Additional defects found:

- Worker recovery renewed a heartbeat without a worker ownership token. A stale
  worker could still match the same run's checkpoint write filter.
- Cancellation was learned after saving a page, rather than before each provider
  request/retry. Status and Stop could also wait for provider channel discovery.
- Repeated message pages were checked, but repeated conversation listing pages
  were not. Only the last eight message page identities were retained.
- History system records could become the inbox's latest message preview.
- Every stored system record occupied a normal visible timeline row.
- Terminal history status relied on polling alone. Late progress could replace
  a newer terminal result in the UI cache.

Incoming direction/content mapping already uses documented WATI ownership and
message text. It was reviewed and covered by tests, rather than inferring
direction from a sender name or flipping all messages. Customer messages remain
left aligned; outgoing agent messages remain right aligned. Live delivery still
requires actual callback and browser verification.

## Changes

Backend files:

- `src/integrations/wati-history-job.js` (new): shared history state and lease
  filters, interruption identity and partial-completion classification.
- `src/integrations/wati-conversation-sync.service.js`: no automatic restart of
  terminal jobs; durable queued slices; heartbeat/lease recovery; token-fenced
  ownership; database-only status and Stop; cancellation checks before/after
  provider calls and retries; repeated listing guards; real terminal states;
  preserved checkpoints/statistics; existing scoped socket progress events.
- `src/integrations/wati-history-store.js`: message/checkpoint transactions use
  the same lease token, so obsolete workers roll back. System events are retained
  while real messages provide previews; old system previews are repaired when
  that conversation is reconciled.
- `src/integrations/wati-history.client.js`: stable listing page fingerprints
  and cancellation propagation without retrying a stopped request.
- `src/models/leadSyncJob.model.js`: optional `leaseToken` and additive history
  states. The existing `vercelLeadSyncJobs` collection and primary key remain.
- `src/services/leadConversation.service.js`: system records are excluded from
  message-based unread counting, including older inconsistently typed records.
- New `tests/wati-history-lifecycle.test.mjs` and
  `tests/wati-history-lifecycle-integration.test.mjs`; existing history/page tests
  now assert cancelled/partial results where appropriate. No tests were deleted.

Dashboard files:

- `lib/leadConversations.mjs`: active/resumable state helpers, stale progress
  rejection, chronological expandable system groups and agent attribution at the
  start of each consecutive agent block.
- `lib/queries/leadConversations.mjs`: status polling only for unfinished jobs.
- `app/lead-management/lead-conversation/_WatiHistoryTools.jsx`: scoped progress
  events update the existing query; terminal results stop animation/polling;
  queued/stopping/partial states are explicit. Completed statistics are kept.
- `app/lead-management/lead-conversation/_Thread.jsx` and `conversation.css`:
  compact keyboard-accessible system-event groups, preserved content, timestamps,
  agent identity, independent scrolling, composer and lead edit panel.
- `tests/lead-conversation.test.mjs`: terminal spinner/no-restart and grouped
  content/identity regressions alongside existing drafts/reconnect coverage.

No environment variables, packages, collections, indexes, credential changes,
booking logic, automatic sends or new polling systems were introduced.
Existing `VercelLead`/`vercelLeads` remains the Fleet lead model/collection.

## Job lifecycle and compatibility

An explicit Sync WATI request starts one job. A worker processes at most 20
provider pages per slice, with one request at a time and the existing deliberate
gap. Queued work retains its full checkpoint for the existing scheduler to claim.
Only one atomic claim wins; each claim has a fresh lease token. A legacy worker
is fenced by a one-time run identity rotation on recovery.

States are `queued`, `running`, `stopping`, `cancelled`, `failed`, `completed` and
`partially_completed`. With no job, the UI displays idle. Legacy `stopped` records
remain readable/resumable. Retained invalid records, identity conflicts or
unresolved contacts produce partial completion; ordinary duplicates, system
records and preserved unsupported messages do not turn a successful traversal
into failure. Partial completion is terminal and keeps reviewable records.

Stop requests cancellation, retains committed messages and checkpoints, and
prevents the next provider request/retry. An already in-flight HTTP request is
bounded by the existing timeout and is checked again before its result is saved.
Stop never disables webhooks or the authenticated Socket.IO connection.

Reconnect recovery rereads affected local REST data; it does not start WATI
history. Explicit incremental history can skip unchanged completed conversations
using provider update metadata. Changed-thread pagination remains complete; no
undocumented newest-first ordering assumption truncates older messages.

## Actual validation

All automated writes used an isolated MongoDB replica set. All automated WATI
requests in the tests were mocked. No fake leads were written to production.

| Check | Actual result |
| --- | --- |
| History lifecycle/content unit tests | 6/6 passed |
| Booking/template unit regressions | 19/19 passed |
| Database history lifecycle, existing history/pages, booking API and booking/handover notification regressions | 27/27 passed |
| Conversation component regressions | 24/24 passed |
| Realtime client regressions | 7/7 passed |
| JavaScript syntax and whitespace checks | Passed for inspected changed modules; final checks recorded with release preparation |
| Production dashboard build | Passed, exit 0; all 42 static pages generated, including both Lead Management routes |

The sandbox initially blocked the isolated MongoDB/build subprocesses with
`spawn EPERM`. Normal approval review subsequently permitted the database suite
and production build; the results above are the approved final runs, not the
blocked attempts. The build used a source snapshot without private environment
files and the public Render API/socket origins.
The workspace's earlier out-of-credits review failure prevented the prior live
test launch. That launch sent no WhatsApp message. Automated live sending remains
disabled in the current observers; the user was offered a manual test instead.

The repository has no separate lint or standalone typecheck script. The backend
has no compilation/build script. Do not report unavailable commands as passed.

## Verified hosted observations

On 1 January, read-only deployed checks confirmed the corrected authenticated
socket health/recovery protocol and the expected Render/Vercel REST/socket
origins, authentication and REST CORS behavior.

One additional WATI receiver was registered after the deployment check passed.
Registration verified that every pre-existing binding was unchanged. Subsequent
reads show two subscriptions: the original Defective receiver, preserved as
found, and this module's Enabled receiver with matching private authentication.
Do not register another receiver or overwrite either subscription.

A later read-only production observation at 11:54 UTC (17:24 IST) found a real
successful WATI callback timestamp of 11:51:34 UTC (17:21:34 IST). This proves a
successful callback observation; it is not an approved-contact end-to-end test.
The deployed Render history endpoint reported `enabled: false`, while the
screenshot shows a local running history job. Assess these environments
separately; the observed production status does not prove the local job ended.

Read-only snapshots at 12:01:38 and 12:02:41 UTC (17:31:38 and 17:32:41 IST)
confirmed that the local job was actively advancing on conversation page 14:
the saved conversation index moved from 25 to 27, fetched events from 7,606 to
7,732 and imported messages from 5,632 to 5,758. Updated remained 5, unchanged
observations remained 1,969 and failed page attempts remained 0. Its database
worker lease was present and its heartbeat advanced. There were 87 unresolved
contacts retained for review. These are running-job observations, not final
account totals. No job was started, stopped or reset for this observation.

Two independent authorized Chrome contexts were watching the approved lead on
the real deployed dashboard with Live authenticated sockets and one navigation
per context. Automated sending was disabled. At 12:05 UTC a read-only database
check found zero records for the agreed manual test marker, and neither browser
had displayed it. Pasting the marker into the assistant chat does not establish
a WhatsApp send. Manual outgoing/incoming, delivery/read, cross-session unread
and reconnect acceptance remain pending until actual messages are observed.

Existing booking verification was read-only and successful: exact approved
`booking_confirmation_message_v1`, enabled matching sender and static header.
No real booking, handover, driver notification or booking confirmation was created
to perform that check.

## Deployment and remaining acceptance

1. Deploy the complete current backend and dashboard source together after the
   recorded checks. The old `WATI_REALTIME_RELEASE.json` describes the prior
   deployment, not these later finite-history edits. Use the companion finite
   release manifest `WATI_FINITE_SYNC_RELEASE.json` for current hashes.
2. Preserve all existing environment values and both webhook subscriptions.
   There are no new variables or index migrations. The optional lease token is
   populated on the next legitimate claim; never reset jobs/messages to deploy.
3. Replace all backend instances with the corrected source before resuming the
   historical job. Preserve its existing configuration and page size so Resume
   retains the saved checkpoint. Do not run old worker code alongside new workers.
4. Use the existing status endpoint to identify the actual local/deployed job.
   If unfinished, resume it through the existing scheduler or an authorized
   explicit Resume action. Do not start another import simply on page load.
5. Verify the real job reaches completed or partially completed, saves its
   finished timestamp/counters, stops the spinner and stays terminal over later
   scheduler ticks. Large imports may take time; inspect advancing checkpoints.
6. Use only approved lead `LD17984304838482660` for real messages. Open two
   authorized sessions, send one explicit test reply, receive the marked customer
   response, and observe previews, personal unread counts, delivery/read states,
   reconnect recovery and single persisted identities without page refresh.
   WATI-side outgoing sends need a separate genuine WATI user action.
7. Do not mark live verification complete without the actual observations.

Useful commands from the existing backend checkout (tests mock WATI):

```powershell
node --test --test-concurrency=1 tests/wati-history-lifecycle.test.mjs tests/wati-history-lifecycle-integration.test.mjs tests/wati-history.test.mjs tests/wati-history-pages.test.mjs tests/wati-template.test.mjs tests/booking-whatsapp.test.mjs tests/wati-booking-notification.test.mjs
```

From the dashboard checkout:

```powershell
node --test --test-concurrency=1 tests/lead-conversation.test.mjs tests/realtime-client.test.mjs
npm run build -- --webpack
```

No real account-wide completion totals or approved live propagation measurement
are asserted in this report until those outstanding steps are observed.
