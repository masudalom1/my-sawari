# Owner revenue fields: application-only removal

The Vehicles Owner module no longer displays, calculates, returns or saves
`maxRevenue` / `availableCarRevenue` for new owner records. Rate/Day, monthly
owner rent, onboarding, maintenance, manual adjustments, payments and the
separate Revenue module retain their existing behavior.

## Database boundary

The user's final instruction excludes changes to every existing database,
collection and record. No database cleanup or migration was applied. No cleanup
script is included in this change. **Existing records cleaned: 0.** Previously
stored fields remain stored; normal owner metadata saves do not unset them.
Legacy values are excluded from public owner serialization and UI rendering.

Existing `VehicleOwner` schema definitions/defaults for the two calculated
fields are removed. The schema's existing strict field mapping discards unknown
fields on new documents. Explicit input allowlists and compatibility filtering
discard both obsolete keys and their legacy aliases before processing old
client requests. Existing restrictions on query/bulk/upsert writes remain in
place. No collection, index, API route or dependency was added.

The initial read-only inspection was stopped at the user's database boundary;
no further live database verification or cleanup is required by the final scope.
No automatic cleanup hook remains in the model or background worker.

## UI and calculations

- Removed both table definitions and the corresponding details rows. Following
  the user's subsequent table choice, the table has 17 columns, retaining the
  concurrent narrower Remarks column and omitting Rate/Day from this table only.
  Rate/Day data, validation, editing and details remain available. Widths derive
  from the remaining definitions; obsolete columns reserve no space. Vehicle
  and Actions remain sticky.
- Add/Edit Owner state and submission continue using explicit editable-field
  mappings, without either calculated field. Bank details and owner documents
  are unchanged.
- Removed exclusive rate × day calculations and their product-overflow checks
  from the owner calculators. Individual Rate/Day amount validation remains.
  Payable rent, maintenance allocation, balances and payment statuses use the
  unchanged financial formulas.
- Existing report projections already select public rent/payment/expense fields.
  PDF/CSV tests verify obsolete values cannot enter reports even in stale data.
- Owner query keys include a response-shape revision, so cached old records cannot
  seed the new response shape. Existing mutation/topic invalidation is reused.

## Frontend files

Under `dashboard-my-sawari/`:

- `app/administration/vehicles-owner/_VehiclesOwnerClient.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerDialog.jsx`
- `app/administration/vehicles-owner/vehicles-owner.css`
- `utils/vehicleOwners.mjs`
- `lib/queries/vehicleOwners.mjs`
- `tests/vehicle-owners-ui.test.mjs`
- `tests/vehicle-owner-history-export.test.mjs`
- `tests/vehicle-owner-dialogs.browser.mjs`

## Backend files

Under `my-sawari/`:

- `src/models/vehicleOwner.model.js`
- `src/controllers/vehicleOwner.controller.js`
- `src/routes/vehicleOwner.routes.js`
- `src/utils/vehicleOwnerCalculations.js`
- `src/utils/vehicleOwnerRemovedFields.js` (input/output compatibility only)
- `src/services/vehicleOwnerRentCalculation.service.js` (comment clarification)
- `tests/vehicle-owner-api.test.mjs`
- `tests/vehicle-owner-model.test.mjs`
- `tests/vehicle-owner-calculations.test.mjs`
- `tests/vehicle-owner-expense.test.mjs`
- `tests/vehicle-owner-payable-rent.test.mjs`
- `tests/vehicle-owner-onboarding-agreement.test.mjs`
- `tests/vehicle-owner-profile-documents.test.mjs`
- `tests/vehicle-owner-rent.test.mjs`
- `tests/vehicle-owner-rent-integration.test.mjs`
- This report.

## APIs and historical data

Existing routes and permissions are unchanged. Owner create/update, Add Vehicle
owner input, payment and expense payloads discard obsolete client-supplied fields.
Public owner list/detail/settlement/history response mappings exclude them.
No historical settlement is rewritten, repriced, deleted or migrated by this
change, and no script was run against the configured database to remove data.

Remaining references to the identifiers are intentional compatibility filters,
stale-data fixtures and absence/preservation assertions. They are not schema
fields, form fields or active revenue calculations.

## Verification

- All 175 backend owner regression tests pass, including new-owner persistence,
  legacy-client input compatibility and preservation of existing stored legacy
  values during metadata edits. Rent, onboarding, maintenance, expenses,
  payments, history, exports and scheduling retain their expected results.
- All 104 frontend owner checks pass: 81 owner UI tests plus 23 owner information,
  export and synchronization checks. The final UI run verifies the confirmed
  17-column table and retained View/Edit/three-dot actions.
- The final Next.js webpack production build succeeds for all 40 routes.
- Responsive browser checks pass at 1440×900, 768×1024, 600×850, 390×844,
  320×568 and 844×390 in dark and light themes, including sticky columns,
  owner forms, financial/history dialogs, pagination, focus and closing behavior.
- Database integration tests use newly created isolated temporary databases;
  no configured existing database was modified.
- No cleanup script, migration, background unset operation or destructive data
  change is included. Database cleanup is intentionally outside the final scope.
