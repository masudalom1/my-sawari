# Simplified owner form and private documents

Implemented in the existing Administration → Vehicles Owner page. Add and Edit
Owner contain five sections: Vehicle Details, Vehicle Rent & Onboarding Details,
Owner Information, Bank Account Information (expanded initially), and Owner Documents. The existing vehicle
search, dialog shell, theme tokens, permissions, storage adapter and query
invalidation are reused.

## Form and financial compatibility

- Required creation fields are `vehicleId`, `ownerName`, `ownerContactNumber`,
  positive monthly `rate` and `onboardingDate`. Personal optional fields are validated and trimmed.
- Removed month/year, credits, expenses, paid totals, daily
  revenue/day inputs, calculation previews, automatic-rent controls and
  financial remarks from Add/Edit Owner.
- Existing financial controls are available through This Month's Payable Rent:
  Configure Rent for an unconfigured owner, Edit Rent Agreement for a saved
  current settlement, and Create Monthly Rent for an existing owner without a
  current settlement. Existing create/edit grants apply.
- New owners are `PROFILE` records in the existing `vehicleowners` collection,
  with contractual `rate` and `ownerRentTerms.onboardingDate`, without a settlement
  period, derived financial totals or payment status. The existing scheduler
  generates eligible monthly settlement snapshots; the agreement is excluded
  from liabilities. See [rent and onboarding integration](vehicle-owner-rent-onboarding.md).
- Previously saved unconfigured profiles remain supported. Configuring a positive
  first rent through their legacy rent-management workflow converts that record
  into a settlement, retaining its identity and documents. Explicit subsequent monthly
  entries retain the canonical owner reference and encrypted bank snapshot.
- Legacy records remain settlements. Their financial fields and APIs remain
  available. Omitted financial inputs are preserved; personal, bank and document
  saves do not reprice historical settlements.
- Existing proration, onboarding, maintenance, manual adjustments, payment audit,
  monthly generation and vehicle revenue calculators are retained.
- Creation uses transactions, the existing unique vehicle/year/month index and
  an internal vehicle assignment revision to serialize concurrent assignment
  requests. A vehicle with an owner must use its existing record.

## Bank information

The existing reversible account encryption is retained, including leading
zeros. Authorized Add/Edit/Details views use the complete original account
string. `viewBank` and `editBank` remain independent. General list responses
contain no bank account fields. `branchName` is optional.

## Document handling

- Optional Aadhaar front/back, PAN, bank document and named additional files.
- Device selection, drag and drop, image previews, PDF filename/icon, authenticated
  preview/download, replacement, removal and upload progress.
- JPG/JPEG, PNG, WEBP and static PDF. The existing private-document
  infrastructure's **5 MB per-file limit** is reused; at most ten documents.
- Actual file signatures and image decoding are checked. Images are normalized
  through the existing bounded image processor. PDFs reject active features,
  encryption, forms, embedded files and unsupported stream encodings.
- Cloudinary authenticated raw storage is reused. Responses contain local
  authenticated document paths, never storage keys or permanent storage URLs.
- Documents belong to the canonical owner record and are referenced across its
  settlement records instead of copied into every month.
- Bank documents additionally require bank-read/bank-edit permission. Users
  without bank-edit permission cannot remove hidden bank documents by saving
  their visible document manifest.
- New uploads require an administrator's recorded owner-consent attestation.
  The form requests masked Aadhaar copies with the first eight digits permanently
  redacted. The privacy wording draws on [UIDAI's published handling
  guidance](https://www.uidai.gov.in/images/DosandDon_ts_for_Offline_Verification_Seeking_entities.pdf).
- Document metadata, consent version/actor/time and add/remove audit entries are
  stored privately. General list/history exports exclude identity files and bank
  details. Authorized removal does not require collecting new consent.
- Failed ordinary saves clean staged uploads. Committed replacements queue old
  assets for deletion; failed deletions remain queued and retry on subsequent
  owner-detail access or document saves. Unconfirmed transaction outcomes retain
  assets for verification and same-request retry.

## Additive schema fields

Existing `VehicleOwner`: `recordKind`, `branchName`, private save request
identifier/fingerprint, private embedded `documents`, `documentAudit` and
`documentCleanup`. Month/year and financial defaults are conditional for
unconfigured profiles; legacy settlement requirements remain.

Document entries contain type/name, original filename, private storage key,
MIME type, stored size, digest, uploader, upload time, consent information and
timestamps. Document references are excluded from default serialization.

Existing `Vehicle`: private `ownerAssignmentRevision` used only for transaction
serialization. Operational timestamps and vehicle state are preserved.

No new collection, destructive migration, index replacement, dependency or
configuration variable is required.

## API changes

- `POST /vehicle-owners`: accepts owner identity, monthly rate and onboarding date;
  existing financial submissions remain compatible. Supports request-id replay
  protection and multipart optional documents. Explicit monthly creation may
  reference `sourceOwnerId` to preserve ownership and bank snapshots.
- `PATCH /vehicle-owners/:id`: preserves omitted fields; accepts versioned owner
  and document updates, first positive rent configuration and existing explicit
  financial updates. Replayed personal/document requests are idempotent.
- Multipart writes send a JSON `payload` field and repeated `documents` files.
  The manifest maps new files by upload index and retained documents by ID.
- `GET /vehicle-owners/:id?includeBank=true`: authorized full bank details plus
  scoped document metadata/version. Bank-read permission is required.
- `GET /vehicle-owners/:id/documents/:documentId`: authenticated private bytes,
  record authorization, bank-document authorization, no-store, attachment
  disposition, sandbox CSP and nosniff.
- List/summary reads include unconfigured owners without adding rent liabilities.
  Financial history rejects profile IDs as settlement IDs.

## Frontend files

Under `dashboard-my-sawari/`:

- `app/administration/vehicles-owner/_VehicleOwnerForm.jsx`
- `app/administration/vehicles-owner/_VehicleOwnerDialog.jsx`
- `app/administration/vehicles-owner/_OwnerDocuments.jsx` (new)
- `app/administration/vehicles-owner/_OwnerRentForm.jsx` (new)
- `app/administration/vehicles-owner/_OwnerFinancialActionDialog.jsx`
- `app/administration/vehicles-owner/_OwnerUi.jsx`
- `app/administration/vehicles-owner/vehicles-owner.css`
- `lib/queries/vehicleOwners.mjs`
- `utils/vehicleOwnerProfile.mjs` (new)

The preceding sticky-column change in `_VehiclesOwnerClient.jsx` and the table
CSS is retained: Vehicle sticks left, Actions sticks right, other columns scroll.

## Backend files

Under `my-sawari/`:

- `src/controllers/vehicleOwner.controller.js`
- `src/controllers/vehicleOwnerExpense.controller.js`
- `src/models/vehicleOwner.model.js`
- `src/models/vehicle.model.js`
- `src/models/vehicleOwnerDocument.schema.js` (new embedded schema)
- `src/routes/vehicleOwner.routes.js`
- `src/middlewares/vehicleOwnerDocumentUpload.js` (new)
- `src/services/vehicleOwnerDocuments.service.js` (new)
- `src/services/employeeAssets.service.js` (shared private reader extracted)
- `src/services/vehicleOwnerRent.service.js`
- `src/services/vehicleOwnerHistory.service.js`

## Validation

Integration tests use isolated MongoDB replica sets and controlled storage
adapters. Frontend fixture data exists only under tests.

- 99 frontend acceptance checks: owner UI, inline vehicle-owner information,
  history exports and cache synchronization.
- Responsive Chromium checks at 1440×900, 768×1024, 600×850, 390×844, 320×568
  and 844×390, in both themes. Includes four-section form, expanded bank inputs,
  drag/drop previews, internal scrolling, keyboard dismissal, sticky table
  columns and existing expense/payment/history dialogs.
- Owner API, expense, payment, model, rent, settlement-history, document and
  Add Vehicle compatibility checks; shared employee private-storage checks.
- Production Next.js webpack build, all forty routes.

Test changes: frontend `tests/vehicle-owners-ui.test.mjs`,
`tests/helpers/vehicle-owner-browser.jsx`, `tests/vehicle-owner-dialogs.browser.mjs`;
backend `tests/vehicle-owner-api.test.mjs` and new
`tests/vehicle-owner-profile-documents.test.mjs`.

Remaining implementation blockers: none.
