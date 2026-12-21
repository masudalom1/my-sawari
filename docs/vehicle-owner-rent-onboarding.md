# Vehicle owner monthly rent and onboarding

Implemented in the existing Administration → Vehicles Owner Add/Edit modal.
The new **Vehicle Rent & Onboarding Details** section follows Vehicle Details
and precedes Owner Information. It contains positive monthly owner rent in INR
(up to two decimal places) and an editable DD/MM/YYYY date with a calendar picker.
The fields share a row above 450 px and stack on smaller screens. Existing bank
and document sections, modal scrolling, sticky header/footer, actions, table
columns and both themes are retained.

## Existing architecture and storage

- `VehicleOwner.rate` is the contractual monthly owner rent. Customer
  `Vehicle.pricePerDay` and the owner table's daily vehicle-revenue fields remain separate.
- The saved business date is the existing `VehicleOwner.ownerRentTerms.onboardingDate`.
  No field was added to Vehicle, and its `createdAt` is never replaced with this date.
- The existing `vehicleowners` collection holds both recurring `PROFILE` agreements
  and monthly `SETTLEMENT` snapshots. A configured profile may now hold a positive
  `rate` and onboarding terms together; it has no settlement period, derived
  payable/paid totals or payment history. Old unconfigured profiles remain valid.
- Monthly records retain the existing canonical `ownerProfileId` and their own
  rate/date snapshots. Private owner documents remain on their original canonical
  record, including when a recurring profile is configured from a legacy settlement.
- Existing vehicle/year/month uniqueness, transactions, assignment locking, save
  request identifiers, financial audit and authorization are reused. No new
  collection, dependency, index migration, destructive migration or API route.

## Dates, generation and financial preservation

Vehicle selection prefers a valid saved owner onboarding date, then a vehicle
onboarding date if present, then vehicle `createdAt` converted to Asia/Kolkata.
Invalid or absent sources leave the field empty and require a manual date. There
is no fallback to today's date. Reselecting the same vehicle preserves manual input.

Saving a new agreement enables the existing server-side monthly schedule from
the onboarding month and runs the existing bounded due-generation service. Its
persisted cursor and background worker continue remaining/future work without
an open browser. Retries and Generate Due Rent preserve existing monthly records;
new agreement generation skips periods before onboarding. Legacy settlement-based
schedules retain their existing behavior.

The existing authoritative owner calculator remains unchanged: inclusive
onboarding, actual calendar days, approved unique deductible maintenance dates,
final amount rounding in paise, and signed manual adjustments. New settlements
snapshot the saved agreement rate/date. Expense recovery and reimbursement still
require the existing authorized manual application; payment recording never
initiates a transfer or marks a generated month paid.

Agreement changes first catch up any due periods using the old source. A paused
or unfinished backlog returns an actionable conflict before changing its terms.
Existing historical, finalized and paid monthly financial snapshots remain
unchanged. An open current month without payments can reconcile to the explicitly
edited agreement while retaining manual rent differences, applied expenses and
reimbursements. Explicitly paused schedules stay paused. Creating a new automatic
agreement requires the existing create grant; existing agreement edits use edit.

## Existing APIs extended

- `POST /api/v1/vehicle-owners`: the period-free Add Owner payload now requires
  positive `rate` and valid `onboardingDate` alongside existing owner/vehicle
  inputs. Saves the recurring agreement and schedules eligible monthly records.
  Existing explicit month/year settlement payloads remain supported.
- `PATCH /api/v1/vehicle-owners/:id`: accepts the agreed `rate` and `onboardingDate`
  together, with record `version` and optional `rentAgreementId` /
  `rentAgreementVersion` concurrency metadata. Settlement adjustments are saved
  separately using the existing financial workflow. Omitted values are preserved.
- `GET /api/v1/vehicle-owners/:id`: includes the editable `rentAgreement` snapshot
  and effective owner onboarding date. Stored monthly breakdowns retain their
  historical calculation terms.
- `GET /api/v1/vehicle-owners/vehicle-options`: supplies vehicle creation/onboarding
  dates and the saved owner date, using a bounded batch query for selected vehicles.
- Existing list/summary APIs show one row per vehicle and selected month, preferring
  its settlement over the recurring profile. Future agreements contribute no
  liability. Existing financial history/current-rent APIs expose saved agreement
  information without substituting a historical rate for a missing current month.

History, maintenance allocation and existing PDF/CSV reports continue reading
stored month-specific calculations. Earlier saved onboarding dates keep preserved
history accessible after an agreement date is moved forward. Existing cache
invalidation refreshes owner lists, totals, histories and date-bearing vehicle
options after confirmed writes; no browser reload is used.

## Frontend files changed for this follow-up

Under `dashboard-my-sawari/`:

- `app/administration/vehicles-owner/_VehicleOwnerForm.jsx`
- `app/administration/vehicles-owner/_OwnerOnboardingDate.jsx` (new)
- `app/administration/vehicles-owner/_VehicleOwnerDialog.jsx`
- `app/administration/vehicles-owner/_OwnerPayableRent.jsx`
- `app/administration/vehicles-owner/_OwnerFinancialActionDialog.jsx`
- `app/administration/vehicles-owner/_OwnerUi.jsx`
- `app/administration/vehicles-owner/_VehiclesOwnerClient.jsx`
- `app/administration/vehicles-owner/vehicles-owner.css`
- `utils/vehicleOwnerProfile.mjs`
- `lib/queries/vehicleOwners.mjs`
- `tests/vehicle-owners-ui.test.mjs`
- `tests/vehicle-owner-sync.test.mjs`
- `tests/vehicle-owner-dialogs.browser.mjs`
- `tests/helpers/vehicle-owner-browser.jsx`

## Backend files changed for this follow-up

Under `my-sawari/`:

- `src/services/vehicleOwnerAgreement.service.js` (new orchestration of existing services)
- `src/services/vehicleOwnerRent.service.js`
- `src/services/vehicleOwnerHistory.service.js`
- `src/services/vehicleOwnerMaintenanceHistory.service.js`
- `src/controllers/vehicleOwner.controller.js`
- `src/controllers/vehicleOwnerExpense.controller.js`
- `src/models/vehicleOwner.model.js` (profile validation; existing fields reused)
- `tests/vehicle-owner-onboarding-agreement.test.mjs` (new)
- `tests/vehicle-owner-api.test.mjs`
- `tests/vehicle-owner-profile-documents.test.mjs`
- This report and `docs/vehicle-owner-profile-documents.md`.

## Verification

- Backend owner regression: 173 tests covered across the complete regression run
  and affected-suite reruns. The affected APIs/history/documents/scheduler group
  passes 55 tests; the expanded agreement suite passes 8, replacing its earlier
  7-test run. The other 117 regression tests passed in the complete run.
- Frontend: 103 owner UI, validation, export and synchronization tests, including
  an affected synchronization rerun after date-bearing options joined invalidation.
- Local Chromium: six viewport sizes (1440×900, 768×1024, 600×850, 390×844,
  320×568, 844×390), both themes; responsive forms, sticky columns/header/footer,
  scrolling, documents, financial/history dialogs, pagination and closing/focus behavior.
- Production Next.js webpack build succeeds for all 40 routes.
- Integration writes used isolated test databases and mocked external storage.
  No production records or environment secrets were accessed or migrated.

No unresolved financial policy or implementation blocker remains for this follow-up.
