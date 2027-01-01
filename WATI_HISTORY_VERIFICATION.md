# WATI history implementation verification

**Subsequent live recovery:** [LEAD_CONVERSATION_RECOVERY.md](LEAD_CONVERSATION_RECOVERY.md) records the executed database migration, actual history inserts, real-browser verification and final regression results. The read-only production/configuration limitations in this earlier report apply to its timestamp, not to the later recovery work.

Verified on 2026-12-31T10:43:42.744Z.

Implementation, architecture, root causes, configuration, endpoints, deployment and rollback are documented in [WATI_HISTORY_SETUP.md](WATI_HISTORY_SETUP.md). The complete environment template is [.env.example](.env.example).

## Outcome

The existing leads token successfully reads the account's V3 conversations and messages. Explicit leads-credential reuse, verified Default-channel selection, historical pagination, transactional checkpoints, resume/cancel, incremental recovery, media handling, targeted inbox updates and booking notification claims are implemented. Existing booking credentials, driver parameters, manual lead fields and the legacy leads collection were preserved.

Live checks were read-only. The latest sample fetched 100 unique conversation records across 2 checked pages. A selected thread returned 23 events, including 9 ordinary messages, 5 outgoing broadcast templates and 9 ticket events. 14 supported message/template records parsed. Ticket events are excluded. No live database import or customer message send was performed.

Read-only MongoDB verification found an active, authorized integration user and 14079 already imported WATI contacts in its business. The 18 required conversation-store indexes were missing. History enable/reuse flags remain off in the unchanged private environment. Source implementation and isolated tests do not constitute production activation.

## Test results

All automated write tests used temporary MongoDB replica sets; provider HTTP was mocked. The live API probes were separate read-only checks. No test was deleted or disabled.

| Check | Actual result | Evidence |
| --- | --- | --- |
| Nine requested backend WATI/booking/conversation suites | 78 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-final-backend.log) |
| Latest history formats, permissions, checkpoints and notification tests | 6 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-storage-verified.log) |
| Four-provider integration and notification regressions | 22 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-provider-baseline-comparison.log) |
| Same provider/notification tests on original HEAD | 22 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-provider-original-head.log) |
| Seven requested frontend regression suites | 174 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-acceptance-frontend.log) |
| Latest Conversation and administrator status suites | 19 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-ui-verified.log) |
| Latest Lead Management/request-budget/call-import compatibility tests | 85 passed / 0 failed (exit 0) | [Log](../.tmp/wati-history-lead-tools-final.log) |
| Full backend npm test | 1509 passed / 100 failed / 2 skipped (exit 1) | [Log](../.tmp/wati-history-full-backend.log) |
| Full frontend npm test | 1378 passed / 2 failed (exit 1) | [Log](../.tmp/wati-history-full-frontend.log) |
| Original HEAD billing/edit/scope baseline | 1 passed / 8 failed (exit 1) | [Log](../.tmp/wati-history-baseline-regression.log) |
| Original HEAD font baseline | 0 passed / 2 failed (exit 1) | [Log](../.tmp/wati-history-font-baseline.log) |
| Database connection ordering, current source | 0 passed / 1 failed (exit 1) | [Log](../.tmp/wati-history-db-order-current.log) |
| Database connection ordering, original HEAD | 0 passed / 1 failed (exit 1) | [Log](../.tmp/wati-history-db-order-baseline.log) |

The nine backend suites were booking-whatsapp, lead-conversations, lead-integration-status, lead-webhook-events, wati-booking-notification, wati-bulk-sync, wati-fetch-config, wati-history and wati-template. The seven frontend suites were booking-edit-integration, lead-conversation, lead-edit-api, lead-integration-status, lead-management, lead-request-control and new-booking-modal. Final focused reruns cover later small history/permission and call-tool changes; overlapping test counts should not be added together.

The full repository run is not green. Billing/edit/scope failures also reproduce on the untouched original backend snapshot; the baseline rejects stale booking fixtures with 'Payment Date is required.' Both font digest/license failures reproduce using the original Git HEAD assets and tests. Some full-run provider/notification failures did not reproduce in isolated reruns: all 22 tests passed on both current and original sources. Other full-suite failures are listed below for transparency; they have not all been independently classified or fixed as part of this WATI change.

## Production build and static checks

The frontend production build **passed (exit 0)** using the actual npm script with `npm run build -- --webpack`, in an isolated source copy with no private .env files. The final build log is [here](../.tmp/wati-history-build-verified.log). The source snapshot hashes match the working source. The existing preferredRegion deprecation warning remains.

Backend syntax checks passed for 26 changed JavaScript modules/tests. The indexes-only migration plan was checked without connecting to MongoDB. Both repositories passed git diff --check. Neither package defines a lint script or standalone typecheck script; none was invented or suppressed. Next's production build completed its own TypeScript step. No backend build script exists for this Express application.

The private-credential scan found 0 configured secrets in changed backend files. The private .env remains Git-ignored. No dependencies or lockfiles were changed.

## Activation and remaining limits

1. Review/apply the existing Vercel Lead/event indexes and the conversation indexes-only initialization described in the setup guide. This creates no fake leads and performs no historical event backfill.
2. Privately set WATI_HISTORY_SYNC_ENABLED=true and WATI_HISTORY_USE_LEADS_CREDENTIALS=true; leave dedicated history credentials empty in reuse mode and retain the existing booking values. Restart the backend. No new token is currently needed for the verified reads.
3. Verify history in the existing administrator settings, then start Sync WATI Conversations from the existing workspace. Inspect real persisted results and repeat synchronization in the deployed environment.
4. Live full-account history import, live media downloads, live browser display and live message sends have not been tested. Sending requires an approved test recipient; no customer messages were sent by these checks.
5. Cross-provider reconciliation requires reliable shared IDs. Records lacking such IDs are not merged by message text/time. Configuration rollback and additive Accepted-state compatibility are documented in the setup guide.

The application as a whole cannot be certified production-ready while its unrelated full-suite failures remain. The WATI acceptance suites and build results above are the actual verified scope.

## Files created and modified

### my-sawari: created

- `WATI_HISTORY_SETUP.md`
- `WATI_HISTORY_VERIFICATION.md`
- `src/integrations/wati-conversation-sync.service.js`
- `src/integrations/wati-history-store.js`
- `src/integrations/wati-history.client.js`
- `src/integrations/wati-operation-status.js`
- `src/services/bookingNotification.service.js`
- `tests/wati-booking-notification.test.mjs`
- `tests/wati-history.test.mjs`

### my-sawari: modified

- `.env.example`
- `scripts/migrate-lead-conversations.mjs`
- `src/config/env.js`
- `src/controllers/handover.controller.js`
- `src/controllers/lead.controller.js`
- `src/controllers/leadConversation.controller.js`
- `src/controllers/leadIntegration.controller.js`
- `src/integrations/conversation-indexes.js`
- `src/integrations/history-sync.service.js`
- `src/integrations/lead-sync-scheduler.js`
- `src/models/leadConversation.model.js`
- `src/models/leadMessage.model.js`
- `src/models/leadSyncJob.model.js`
- `src/realtime/changeFeed.js`
- `src/routes/leadConversation.routes.js`
- `src/routes/leadIntegration.routes.js`
- `src/services/leadConversation.service.js`
- `src/services/wati.service.js`
- `tests/helpers/harness.mjs`
- `tests/lead-conversations.test.mjs`

### dashboard-my-sawari: created

- `app/lead-management/lead-conversation/_WatiHistoryTools.jsx`

### dashboard-my-sawari: modified

- `app/lead-management/_LeadIntegrationTools.jsx`
- `app/lead-management/lead-conversation/_ConversationUi.jsx`
- `app/lead-management/lead-conversation/_ConversationsClient.jsx`
- `app/lead-management/lead-conversation/_Thread.jsx`
- `app/lead-management/lead-conversation/conversation.css`
- `app/settings/_LeadIntegrationStatus.jsx`
- `components/fleetNavigation.mjs`
- `lib/queries/leadConversations.mjs`
- `lib/useLiveConversations.mjs`
- `services/leadConversations.js`
- `services/leads.js`
- `tests/helpers/jsx-loader.mjs`
- `tests/lead-conversation.test.mjs`
- `tests/lead-management.test.mjs`
- `tests/lead-request-control.test.mjs`

## Full backend failures

- all 17 roles resolve their defaults and enforce user overrides on existing sessions
- open clocks, overlapping intervals and explicit Not Marked obey model validation
- refresh verifies MongoDB identity and preserves cookie/body API compatibility
- suspended, deleted and invalid-role accounts cannot renew an access token
- ₹1,000/day for 2 days with ₹250 FASTag is saved as ₹2,000 rent + ₹250 = ₹2,250
- a same-day booking counts as one rental day and FASTag defaults to zero
- negative or non-numeric FASTag is rejected before anything is saved
- client-sent totals, days, rent and membership discounts are ignored
- editing a booking keeps its FASTag, pricing and single payment record
- server billing totals match the established pricing cases
- calendar booking with a legacy employee company stamp resolves inside its owner's tenant
- Give Refund checks prior refunds, writes one pending request, and replays retries
- New Booking and Add Maintenance use the clicked vehicle _id across the unified fleet
- booking editor fetches employee-owned records and persists flat and nested pricing
- Booking Executive role defaults deny revenue and payment pages while allowing booking creation
- booking edits preserve every payment variant and existing transaction references
- a pre-write booking stats read cannot replace the newer session-scoped snapshot
- employee-registered vehicles are selectable in New Booking across the unified fleet
- activity identity branches and date analytics retain results and existing constraints
- the existing Mongo pool bounds connection waits and applies explicit DNS before connecting
- distributed invalidation starts only after committed controller success and fences its acknowledgement
- failed and unauthorized writes never invalidate request caches
- an unavailable cache cannot turn a successful mutation into an API error
- authenticated read-only POST quotes and membership lookups do not enter the invalidation fence
- optimized read paths preserve legacy customers, expense totals, projection and query cancellation
- RBAC rejects vehicleHandovers.view-only user from OTP, lookup, toll, and handover mutations
- toll calculation returns 0 for bikes and resolves plazas for cars
- full-history imports are invalidated only by the collections they read
- notifications come from saved calls, messages, leads and follow-ups, with read state per user
- all four Fleet providers create, match and deduplicate VercelLead documents without reading legacy collections
- fresh booking (transaction) records a PhonePe advance and links it to the vehicle
- an overlapping booking for the same vehicle is rejected with 409
- double-tapping cash collection records the money once (409 for the loser)
- partial cash collection still works and keeps the remaining balance
- PhonePe verification: invalid id is a 400, double-tap records once
- revenue by vehicle includes the lead-booking advance
- cancelling: confirmed booking can be cancelled once, completed cannot
- maintenance timeline returns only the fields required by calendar and revenue views
- lead count optimization preserves legacy counts and authorization
- database summary is complete and identical to the shared accounting rules for each filter
- new and legacy query names return the same list, total, and summary
- malformed, ambiguous, polluted and unsupported queries return 400
- static report routes and conventional detail aliases do not conflict
- user company fields cannot override the configured reporting company
- an admin with no company membership reads the configured company instead of its own user ID
- list and full summary include uncollected PhonePe as a customer payment
- detail and export use the same configured company without modifying the payment
- both admin roles share the configured target; browser company overrides stay rejected
- missing or invalid company configuration fails closed instead of returning false zero results
- non-admin roles receive 403 on every reporting endpoint, including detail aliases and exports
- database query failures return errors instead of an empty successful report
- details expose the requested read-only payment, snapshots, dates and valid allocations
- collection detail counts each channel once and preserves actor snapshots and event references
- unavailable event histories and deleted actors stay explicit without fabricated dates
- cross-company and missing records share a 404; authentication and ID validation are enforced
- detail and list projections exclude private snapshot fields and actor credentials
- server pages return only the requested records with matching global totals
- newest and oldest use deterministic ID ties without duplicate page records
- amount sorts are numeric and retain deterministic ties
- mixed filters and summary count one receipt and attribute each channel once
- settled amounts and event dates never use a full payment at lastCollectedAt
- date and search filters run on the server with IST boundaries and escaped text
- invalid parameters and unauthorized company selection fail closed
- export streams the same complete filtered scope regardless of page size
- export shares method, collection, date, search and stable sorting with the full report
- export includes table collection fields and safe breakdowns without exposing nested private data
- the requested 16 August mixed payment is one row and one CSV record for booking and handover
- refunds remain labeled table/CSV records but never enter positive channel totals or review flags
- missing, null, dangling and deleted vehicles never remove authorized payments from table, chart or CSV
- handover breakdown, legacy gaps and display dates stay read-only in the createdAt scope
- All, Today, Month and Custom keep table, chart count, search and CSV in the same read-only scope
- todaySummary and cash 'collected today' use IST day boundaries
- legacy configuration cannot bypass saved permissions or revocation on an existing JWT
- RBAC management is tenant-scoped, protected, and enforced on dashboard APIs
- expired JSON reads return one accurate 504, abort their source and never turn late work into success
- read errors distinguish execution timeout and unavailable capacity without changing financial-write failures
- client events cannot join rooms or trigger broadcasts
- schema image uploads persist real metadata, display all image kinds and complete one refund
- protected thumbnail derivatives load only on attachment reads and preserve original saved image metadata
- resource read caches require authorization and retire only affected display snapshots
- planned revenue indexes narrow scoped reads without changing results
- revenue report matches legacy imports, scopes reads, and invalidates successful snapshots
- Smart Leads use company vehicle events, customer-app bookings, permissions, and scoped follow-up history
- group summary aggregates once without search and separately for distinct search counts
- legacy owner receipts remain private to both owner history tabs and never appear in Team or Track details
- cash
- phonepe
- razorpay
- mixed
- mixed without split
- settled payment status survives method-only edits
- legacy customer projection retains latest-phone ordering, defaults, fallbacks, stats and compression
- default personal expense counts reuse exact period groups; additional filters retain a separate complete aggregate
- partitioned and packed reads propagate budgets to every DB command and reject cancellation before querying
- dashboard failures retain the legacy message/error fields with safe details and no retry loop
- /dashboard/bookings/import survives unrelated writes
- a lead added by a colleague is new to others only; imported history is not news
- wati: existing authorized sync shares Vercel matching and webhook idempotency
- protected lead dashboard keeps the existing API shape and permission checks
- a warm protected response cannot bypass another business policy, suspension or revocation
