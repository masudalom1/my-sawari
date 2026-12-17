# Phase 06: employee attendance

The existing `/employees/attendance` dashboard route now supports daily,
monthly-grid, employee-wise, calendar and bulk views. It uses the existing fleet
shell, employee styles, light/dark theme variables, permissions and protected HR
query scope. No dependencies, environment files or production records changed.

## API and permissions

| Method and route | Grants in addition to authentication and reviewed company binding |
| --- | --- |
| `GET /api/v1/attendance` | `attendance.view` |
| `GET /api/v1/attendance/summary` | `attendance.view` |
| `POST /api/v1/attendance/mark` | `attendance.view`, `attendance.edit`; also `attendance.approve` if `approve: true` |
| `POST /api/v1/attendance/approve` | `attendance.view`, `attendance.approve` |
| `GET /api/v1/attendance/:id/history` | `attendance.view`, `employeeAudit.view` |

Attendance grants do not imply salary, bank, document or dashboard employee
profile access. Attendance responses project employee name, code, job role,
department and employment dates/status only. A name links to a profile only with
`employees.view`. Company selectors and arbitrary request fields are rejected.
Attendance request bodies, query strings and resource IDs are redacted in logs.

Read parameters: `from`, `to` (ISO local dates), optional `employeeId`, prefix
search `q`, exact `department`, `page`, `limit`. Defaults use company today.
Ranges are limited to 92 inclusive days, pages to 50 employees (UI: 25), and
offsets to 10,000. Daily view selects one day within the range; the monthly grid
shows every date. All-company summary is independent of the employee page.
Multi-day summaries use employee-days, explicitly labelled in the UI.

List response: `{ from, to, dates, timezone, policyReady, scheduleBasis,
payableBasis, employees, pagination }`. Each employee has daily cells and totals;
cells contain eligibility, schedule/lock flags and optional saved record/version.
Summary response uses the same range metadata plus six compact summary metrics.
Reads use a consistent MongoDB snapshot, explicit projections, batched employee
attendance/payroll lookups, indexed company/employee/date predicates and
five-second database query limits. Summary uses one company-scoped aggregate;
there are no per-cell requests. Private responses are not stored in Redis.

## Commands and concurrency

```json
{
  "approve": false,
  "entries": [{
    "employeeId": "000000000000000000000001",
    "localDate": "2026-12-02",
    "expectedVersion": null,
    "status": "present",
    "checkIn": "09:00",
    "checkOut": "17:30",
    "overtimeMinutes": 30,
    "shift": "Day",
    "remarks": "Optional attendance note",
    "source": "manual"
  }]
}
```

Every write requires an `Idempotency-Key`. Commands accept 1–25 distinct employee
dates, also subject to the existing 10 KB canonical HR payload limit. All entries
commit or roll back together with revisions and payroll invalidation. An explicit
null expected version means a missing daily record; an existing record requires
its exact nonnegative integer version. Stale/missing version conflicts fail the
whole batch. The existing company/employee/date unique index remains authoritative.

`mark` accepts eight statuses: present, absent, half_day, paid_leave,
unpaid_leave, weekly_off, holiday and not_marked. Source is manual/import/device;
these labels do not introduce an import/device integration. A saved correction
requires a nonempty `correctionReason`. Leave statuses require `leaveType`.
Normal marks/corrections await approval and clear prior approval metadata unless
an authorized caller explicitly approves them. The approval command accepts only
employee/date/version triples and approves existing pending marked records.

The UI freezes target versions when an editor opens. Pending or uncertain saves
disable editing/closing; receipt reconciliation and exact same-key retry reuse
the original payload. Status-only bulk changes preserve each day's clock times,
worked/overtime minutes, shift, source and remarks. Replacing optional details is
an explicit bulk option. Choosing Not Marked clears worked/clock time without
deleting the authoritative daily record or its correction history.

## Clock time and timezone

Company timezone is authoritative. Its existing model default is Asia/Kolkata;
this phase does not overwrite stored timezone or activate a new payroll policy.
HH:mm input is interpreted on the employee's attendance date in company time.
Integrations may provide ISO timestamps with explicit UTC offsets. Ambiguous or
skipped daylight-saving wall times require offset-bearing timestamps.

Clients may supply `intervals: [{ checkIn, checkOut? }]` instead of a single
check-in/out pair. Up to twelve non-overlapping intervals fit one authoritative
daily record, with at most one final open check-in. Worked minutes are the floor
of total closed interval duration; without intervals, explicit worked minutes are
allowed. Overtime is a whole number within total worked minutes, maximum 1440.
Clocks must belong to the daily local date; exact next-midnight check-out is
allowed through an offset-bearing instant. Overnight work must split at local
midnight. Open clock intervals cannot finalize payroll evidence.

## Counts and payable attendance

- Employment dates are inclusive. Before joining/after leaving cells are outside
  employment and contribute no attendance/absence totals.
- Missing records and explicit cleared records are Not Marked. Rejected records
  display as Not Marked; nothing infers absence from a missing date.
- Operational totals count current marks, including pending marks, and show all
  seven marked categories plus Not Marked. Pending approval is explicitly shown.
- Scheduled working days exclude recorded weekly offs/holidays and approved
  workweek offs when no explicit working mark overrides them. Without an approved
  workweek, the labelled fallback is employment dates and recorded offs; no
  weekend/holiday policy is invented.
- Payable attendance uses approved records and the effective approved payroll
  settings for each date. Present, approved weekly off and holiday = one day;
  half day = configured paid fraction; allowed approved paid leave = one day;
  absent, unpaid leave, pending/unmarked = zero. The remaining half is not assumed
  paid. Missing rules, timezone mismatch or an unrecognized paid leave type make
  the payable total unavailable instead of guessing a rate. Integer basis-point
  day units are summed before display conversion.

## Audit and payroll safety

`EmployeeAttendanceRevision` is append-only and records company, employee, daily
record, actor, operation, date, prior/next versions, before/after attendance facts
and correction reason. History is permission-gated and cursor-paginated using
timestamp plus ID. Existing generic HR audit/receipt records remain metadata-only.

Attendance model validation holds the existing employee/company transaction
locks. It rejects inserts and edits anywhere in an approved/posted payroll
period, even if the date is absent from that payroll's evidence. Paid salary
therefore cannot change silently through attendance edits. Reopening payroll is
not introduced in this phase.

In the same transaction, every affected draft payroll receives a
`calculationInvalidation` marker and version bump. This internal update changes
only invalidation metadata, updater/timestamp and version; financial snapshots
are preserved. It avoids reloading/revalidating every payroll reference merely
to mark a draft stale, and runs once per draft per operation. Approval/posting
fails until a later authorized recalculation clears the marker and supplies
current attendance evidence. Profile payroll history labels stale calculations
and suppresses stale financial totals. Attendance mutations/receipt reconciliation
invalidate attendance, employee, audit and HR payroll queries without touching
wallet, expense or booking-payment caches.

## Safe index deployment

One additive, non-unique index is declared, bringing reviewed HR definitions to
40 (the existing daily uniqueness index is unchanged):

```javascript
// New collection; autoCreate/autoIndex remain disabled.
employeeAttendanceRevisions:
  { company: 1, attendanceId: 1, createdAt: -1, _id: -1 }
  name: "hr_attendance_revision_history"
```

No index was deployed and no database was migrated during implementation.
The new revision/index and optional fields do not require rewriting existing
employees, attendance or payroll records. Do not call syncIndexes.

1. Generate an offline plan with `node scripts/plan-hr-indexes.mjs --scope=all`.
   It does not load credentials or connect to a database; its create actions are
   requirements, not a report of the installed production inventory.
2. Before rollout, use the existing planner's explicit `--database=...`,
   `--inspect` and `--preflight` options against the intended reviewed database.
   Review installed definitions, conflicts and duplicate checks. Resolve any
   conflict separately; never automatically drop indexes or repair records.
3. Review and checksum that concrete plan. Apply it only through the existing
   migration script's explicit database, plan, digest, scope and review-reference
   arguments in a controlled deployment. This phase does not execute that step.
4. Confirm all forty reviewed indexes before enabling attendance writes. The
   attendance-specific gate fails closed if its new revision index is missing.
   Existing employee CRUD and other HR writes retain their thirty-nine core
   constraints and remain available during this additive rollout.
5. Deploy the backend and frontend together, verify a bound attendance-only user,
   marking/approval/history and an employee profile. Existing non-HR modules and
   financial adapters are unchanged.

## Verification

Targeted tests cover permissions without private employee grants, company
revocation, date bounds, DST clock conversion, approved policy calculations,
missing/ineligible days, replay/version conflicts, concurrent duplicate saves,
batch rollback, private correction history, dropped-index failure, draft payroll
invalidation, approved/paid payroll locks and retained financial snapshots.
Frontend tests mount the real attendance component with transport fixtures and
check views, locked days, explicit bulk preservation, uncertain command replay
and keyboard focus trapping. Database tests use disposable replica sets only.

Verified results:

- 51 backend tests passed across attendance API/contracts, existing employee
  API/contracts/models, model integration and HR foundation suites.
- 19 employee/attendance frontend component tests passed.
- 48 shared settings, deferred-dialog and API-cache regression tests passed.
- 118 targeted tests passed in total; the full repository suites were not run.
- The isolated Next.js production build passed for the final source, including
  `/employees/attendance`. The existing root preferredRegion warning remains.
- Offline index planning and whitespace/syntax checks passed. No index apply,
  syncIndexes, production data mutation or external financial transaction ran.
