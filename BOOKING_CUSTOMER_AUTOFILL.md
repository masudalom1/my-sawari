# New Booking customer search and auto-fill

## Diagnosis and implementation

The old form used a native datalist of at most 100 recent dashboard phone/name
pairs. It did not query customers as the operator typed, fetch optional profile
fields, or preserve distinct customer identities sharing a number. The old
cross-module `customerLookup.js` utility merges values by phone across unscoped
records, so this feature deliberately does not use or change that utility.

Mobile Number is now the first field, followed by Customer Name, Alternate
Mobile, Occupation, Aadhaar Number and Driving Licence Number. Check Membership
remains beside Mobile Number. The dropdown uses the existing theme tokens,
initials, digit highlighting, keyboard selection and a viewport-positioned portal
outside the scrollable modal. Manual entry and the existing Edit Booking flow
remain available.

Search begins after three normalized digits and a 300 ms debounce. Old searches
and selections are cancelled, including responses from transports that resolve
after cancellation. Changing a selected phone clears only unchanged auto-filled
values; manual edits survive. Fields edited while details load also survive.
Lookup failure does not clear the form or prevent a manual booking.

## APIs and permissions

- `GET /api/v1/bookings/customers/search?mobile=987`: up to ten suggestions,
  each containing only `id`, `source`, `name` and normalized `mobileNumber`.
- `GET /api/v1/bookings/customers/:source/:id`: selected profile; `source` is
  `customer` or `booking`, and `id` must be a real MongoDB ObjectId.

Both routes use existing authentication, Booking Create permission, private
`no-store` responses and a shared 60-lookups/minute/staff limiter. Input is
bounded and validated; query regexes are constructed from digits only. Database
operations have a 1.5-second execution deadline and explicit projections.

Global Customer profiles additionally require existing App Users View permission.
Other booking creators can search only their business's rental snapshots and
verified Customer IDs linked to those records. The existing `fleetReadScope`
boundary is reused, including its existing Super Admin policy. Aadhaar/licence
fields are never returned in suggestions. Selected identity fields additionally
require Booking View permission, and come only from an authorized booking.

Verified Customer name/phone take precedence. Optional details come from the
latest applicable booking through its actual lead/customer relationship. Blank
values in that snapshot stay blank; older identity values are not resurrected.
Bookings without a Customer relationship retain their own lead/booking identity.
Separate Customer IDs sharing a phone stay separate. No customer master is
created or updated by typing, searching, selecting or editing the form.

Exact matches sort before prefixes and substrings. Only bounded result sets leave
MongoDB. Contains searches can scan a phone index; they are protected by minimum
input length, rate limits, projections and execution deadlines. No search engine
or extra normalized-data collection is introduced.

## Booking and membership compatibility

`POST /api/v1/leads/create` accepts an optional `customerId` only for an explicit
verified Customer selection. The backend validates its existence, visibility
and normalized phone inside the booking transaction. It cannot reuse an enquiry
belonging to a different Customer ID. The existing `Lead.customerId` relation is
used; there is no new model or field migration.

Manual bookings omit `customerId` and retain the existing payload and behavior.
The frontend drops the association if the phone changes. User edits apply only
to booking snapshots, never the shared customer master. Idempotent submission,
availability, pricing, payment timestamps, discounts and confirmation dispatch
remain in their existing code paths.

Membership checking is still explicit. Phone changes and customer selection
invalidate old results. No automatic membership check or customer write is
introduced. The existing ambiguity protection still rejects membership/pricing
when multiple Customer records share a number, even after a deliberate selection;
this feature does not choose one person's membership for another.

## Files

Backend created:

- `src/services/bookingCustomerLookup.service.js`
- `src/controllers/bookingCustomerLookup.controller.js`
- `scripts/migrate-booking-customer-indexes.mjs`
- `tests/booking-customer-lookup.test.mjs`
- `tests/booking-customer-privacy.test.mjs`
- `BOOKING_CUSTOMER_AUTOFILL.md`

Backend modified:

- `src/routes/bookingRoutes.js`: protected static lookup routes before `/:id`.
- `src/controllers/lead.controller.js`: optional validated Customer selection.
- `shared/newBookingValidation.mjs`: optional Customer ID validation.
- `src/utils/requestLogging.js`: redact customer selection identifiers, including
  malformed identifiers that might accidentally contain identity information.

Dashboard created:

- `components/BookingCustomerSearch.jsx`
- `services/bookingCustomers.js`
- `utils/bookingCustomers.mjs`

Dashboard modified:

- `components/NewBookingModal.jsx`
- `app/_DashboardClient.jsx`: remove the redundant recent-customer preload.
- `tests/new-booking-modal.test.mjs`

No credentials, templates, subscriptions, lead-management models, master
customer records, booking notification functions or dependencies were changed.

## Deployment and verification

From the backend directory, inspect the additive index plan:

```powershell
node scripts/migrate-booking-customer-indexes.mjs
```

Apply it through the normal deployment process:

```powershell
node scripts/migrate-booking-customer-indexes.mjs --apply
```

It reuses an existing compatible phone index or creates a nonunique
`customers.mobileNumber` index. It never drops indexes, enforces new phone
uniqueness, copies records or changes documents. Existing Booking company/phone
and company/lead indexes are reused. No new environment variables are needed.
The apply command has only been exercised against an isolated test database.

Deploy the backend before the dashboard, then use the existing `npm start`
services. Older clients and manual booking payloads remain supported.

Automated database writes use only the harness's temporary MongoDB replica sets;
WATI/Cloudinary are mocked. No real messages or production bookings are permitted
for this verification. The local visual preview also blocks external traffic and
writes. Deployment smoke tests against real authorized customer data remain an
owner deployment step.

Actual verification results:

| Check | Result |
| --- | --- |
| Backend lookup, booking fields, membership pricing, confirmation, dashboard windows and real Socket.IO/change-stream regressions | 65 passed, 0 failed, 0 skipped |
| Broad frontend booking form, billing, calendar and dashboard projection regressions | 92 passed, 0 failed |
| Later focused customer auto-fill/selection-ID acceptance | 9 passed, 0 failed |
| Final keyboard error-retry check | 1 passed, 0 failed |
| Customer lookup log-redaction unit checks | 2 passed, 0 failed |
| Real Chrome at 1440×1000 and 390×844, dark/light, fixture API only | All four cases passed; no horizontal overflow or clipped suggestions; selection populated without navigation |
| Backend/utility JavaScript syntax; both Git whitespace checks | Passed |
| Production dashboard build | Passed, exit 0; all 42 static pages generated, including existing dashboard and Lead Management routes |

The focused frontend checks overlap the broad run; they are not additional
unique-test totals. The backend run includes actual isolated database insertion
and update tests and mocked provider confirmation checks. Teardown emitted the
existing MongoDB-memory-server connection-reset warnings; they remain in the
logs and the final run exited 0. An earlier resource-contended run exceeded its
startup allowance; the new fixture's 300-second allowance includes Windows
replica-set/app startup. Production lookup execution deadlines and functional
assertions were not relaxed.

Both repositories lack standalone lint/typecheck scripts, and the backend has no
compilation/build script. The dashboard build uses `npm run build -- --webpack`.
This workstation required process-level `NODE_OPTIONS=--dns-result-order=ipv4first`
for public Google font downloads; the real stylesheet and font binary each
returned HTTP 200. Project font files were not replaced or mocked.
The final build used a source-matched snapshot without private environment
files, leaving the running development build untouched. It retained the existing
`preferredRegion` deprecation warning from the unchanged root layout.

Reproduce the affected backend checks:

```powershell
node --test --test-concurrency=1 tests/booking-customer-lookup.test.mjs tests/booking-customer-privacy.test.mjs tests/new-booking-fields.test.mjs tests/membership-booking-discount.test.mjs tests/booking-whatsapp.test.mjs tests/dashboard-booking-windows.test.mjs tests/realtime.test.mjs
```

From the dashboard checkout:

```powershell
node --test --test-isolation=none tests/new-booking-modal.test.mjs tests/dashboard-bookings.test.mjs tests/booking-billing.test.mjs tests/booking-calendar.test.mjs
npm run build -- --webpack
```
