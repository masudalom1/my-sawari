# Phase 12 index deployment plan - 14 December 2026

No configured or production database was changed in this phase. The checked-in
`schema-index-plan.json` is generated from source models, offline. It does not
prove any index is installed. Prior database evidence in `../phase5-2026-12-09/`
is dated evidence; verify current deployment metadata before making decisions.

## Source and live plans

From the backend directory, generate the complete source plan:

```powershell
node scripts/plan-schema-indexes.mjs --out=docs/performance/phase12-2026-12-14/schema-index-plan.json
```

This default mode does not load dotenv or connect to a database. It imports all
source models with auto-creation/indexing disabled and reports declarations and
shared collections. Identical shared definitions retain all declaring models:
155 source declarations are represented by 154 distinct definitions. User's
stronger unique email/mobile declarations cover the
duplicate ordinary read declarations; do not build weaker replacements.

An operator can inspect an approved target using a read-only metadata account:

```powershell
node scripts/plan-schema-indexes.mjs --inspect --database=VERIFIED_DATABASE --out=schema-index-live-review.json
node scripts/plan-read-indexes.mjs --database=VERIFIED_DATABASE
```

Configure credentials securely; never put them in commands or reports. Verify
both database and deployment. The schema planner has **no apply mode**, reads no
documents and exports no live partial-filter predicates.

| Plan action | Operator handling |
| --- | --- |
| `covered` | Keep the existing index and constraints. |
| `redundant_read_declaration` | Keep the stronger unique declaration; no weaker build. |
| `propose_read_index` | Review real query plans, write cost, disk and replica capacity. |
| `review_constraint_or_special_index` | Separate review of duplicates, uniqueness, partial/sparse membership, TTL expiry and special options. |
| `review_existing_definition` | Resolve drift manually; never automatically replace or drop. |
| `review_missing_collection` | Verify feature provisioning and ownership; do not create an empty collection automatically. |
| `inspect_live_metadata` | Source declaration only; installation is unknown. |

Prefix/reverse coverage applies only to ordinary numeric read definitions.
Constraint/special definitions require matching keys and semantic options. All
live indexes, including undeclared customer-app constraints, remain untouched.
`QRTemplate` and `QrTemplate` share `qrtemplates`; review both declarations.

## Measured read candidates and approval

The existing explicit build manifest now has its prior eight candidates plus:

| Name | Key / purpose |
| --- | --- |
| `read_activity_customer_date_id` | `{customerId:1,createdAt:-1,_id:-1}`: customer timeline and stable sort. |
| `read_activity_mobile_date_id` | `{mobileNumber:1,createdAt:-1,_id:-1}`: null/missing ID with existing unambiguous mobile lookup; phone equality supports the stable sort while the existing ID predicate still filters rows. |
| `read_activity_action_date` | `{action:1,createdAt:-1}`: date-window vehicle-interest analytics. |

These full, non-unique indexes change no business constraints or expiry policy.
The shared `customer_activity` model intentionally declares no indexes. Source
changes do not create any indexes when `autoIndex:false`.

Before production DDL, obtain explicit approval for the exact deployment,
database and indexes. Check current inventory, free disk, replica health/lag,
write volume, maintenance window and DDL privileges. Coordinate shared collection
builds with the customer-app owner. Recheck immediately before
building. An approved **all-manifest** build uses:

```powershell
node scripts/plan-read-indexes.mjs --apply --database=VERIFIED_DATABASE --approved-index-build
```

This applies all missing manifest entries, not just the three new candidates.
For approval of a subset, use separately reviewed exact `createIndex` calls for
that subset instead. The tool checks missing collections/name conflicts first,
skips covered keys and builds sequentially. It never calls `syncIndexes`, drops
indexes, replaces constraints or changes records. Missing schema constraints are
outside this automatic manifest: review historical data before any separately
approved unique, partial or TTL migration.

Monitor disk/CPU, replication lag and write latency after each build. Verify
bounded `executionStats` and authorized API parity; stop further builds on
regression. Added indexes consume storage/cache and add write work. Local
fixtures establish neither production build duration nor capacity. Reverting
application code does not require removal; removing any index needs a separate
dependency/constraint review and approval.

## Connection capacity and readiness

The existing single Mongoose connection keeps min 2/max 50 connections per
server, 10-second selection/connect/queue waits, 45-second socket timeout and
`autoIndex:false`. `server.js` awaits DB connection before `listen`; no migration
or index build runs at startup. No production capacity/concurrency evidence was
provided, so the pool was not enlarged. Budget all replicas/workers, background
tasks, read-preference targets, other clients and monitoring sockets against the
actual Atlas tier. Measure checked-out connections and queue waits before
changing the per-process budget. Keep expensive-report concurrency bounded.

References: [Mongoose production indexes](https://mongoosejs.com/docs/production/indexes.html),
[MongoDB connection pools](https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/connection-pools/),
[MongoDB facet index use](https://www.mongodb.com/docs/manual/reference/operator/aggregation/facet/).
