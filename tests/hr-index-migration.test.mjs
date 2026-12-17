import { test } from "node:test";
import assert from "node:assert/strict";
import { HR_ALL_INDEXES, HR_FOUNDATION_INDEXES, planHrIndexes, reviewHrIndexes } from "../src/config/hrIndexes.js";
import { HR_INDEX_PLAN_VERSION, safeHrIndexMetadata, preservedHrCatalogFingerprint, validateReviewedHrPlan, inspectHrIndexDeployment, hrDatabaseTargetFingerprint } from "../scripts/lib/hrIndexDeployment.mjs";
import { hrDuplicateKeyConflict } from "../src/utils/hrDuplicateKey.js";

const plan = () => ({ schemaVersion: HR_INDEX_PLAN_VERSION, mode: "read_only_metadata", database: "fixture", scope: "all", appliesIndexes: false,
  plan: planHrIndexes({}, HR_ALL_INDEXES), targetSha256: "a".repeat(64), preservedCatalogSha256: preservedHrCatalogFingerprint({}), indexReview: [],
  duplicatePreflight: HR_ALL_INDEXES.filter(index => index.unique).map(index => ({ name: index.name, conflictGroupsCapped: 0, capped: false })) });

test("legacy HR company indexes and broader optional-user constraints are reviewed without authorizing drops", () => {
  const inventory = { employees: [
    { name: "legacy_code", key: { company: 1, employeeCode: 1 }, unique: true },
    { name: "legacy_user", key: { userId: 1 }, unique: true },
    { name: "legacy_directory", key: { company: 1, fullName: 1 } },
    { name: "_id_", key: { _id: 1 }, unique: true },
  ], bookings: [{ name: "unrelated", key: { company: 1 }, unique: true }] };
  const review = reviewHrIndexes(inventory);
  assert.equal(review.length, 3); assert.equal(review.filter(index => index.blocksWrites).length, 2);
  assert.ok(review.every(index => index.collection === "employees" && index.action === "preserve_pending_separate_review"));
  const user = HR_ALL_INDEXES.find(index => index.name === "hr_shared_employee_user_unique");
  assert.deepEqual(user.partialFilterExpression, { userId: { $type: "objectId" } });
  assert.deepEqual(reviewHrIndexes({ employees: [{ ...user, name: "equivalent_existing_name" }] }), []);
});

test("reviewed plan validation rejects duplicates, source/target drift and incomplete preflights", () => {
  assert.doesNotThrow(() => validateReviewedHrPlan(plan(), "fixture", "all", HR_ALL_INDEXES));
  const changes = [value => { value.schemaVersion = 1; }, value => { value.database = "other"; }, value => { value.scope = "foundation"; }, value => { value.duplicatePreflight[0].conflictGroupsCapped = 1; }, value => { value.duplicatePreflight.pop(); }, value => { value.plan[0].key = { company: 1 }; }, value => { value.plan[0].action = "review_conflict"; }, value => { delete value.preservedCatalogSha256; }];
  for (const change of changes) { const value = plan(); change(value); assert.throws(() => validateReviewedHrPlan(value, "fixture", "all", HR_ALL_INDEXES)); }
  assert.throws(() => validateReviewedHrPlan(plan(), "fixture", "all", HR_FOUNDATION_INDEXES));
});

test("legacy company dependencies in partial predicates are reported without revealing values", () => {
  const indexes = [
    { name: "legacy_partial", key: { fullName: 1 }, partialFilterExpression: { companyId: "private-company-value" } },
    { name: "legacy_expression", key: { email: 1 }, unique: true, partialFilterExpression: { $expr: { $eq: ["$legacy.company", "private-company-value"] } } },
    { name: "legacy_binding", key: { "legacy.companyUserBinding": 1 } },
  ];
  const review = reviewHrIndexes({ employees: indexes });
  assert.equal(review.length, 3); assert.ok(review.every(index => index.reason === "legacy_company_index"));
  assert.equal(review[0].blocksWrites, false); assert.equal(review[1].blocksWrites, true);
  assert.doesNotMatch(JSON.stringify(review), /private-company-value|partialFilterExpression/);
});

test("index metadata omits live predicates and fingerprints compound-key and constraint changes", () => {
  const raw = { name: "legacy", key: { company: 1, userId: 1 }, unique: true, partialFilterExpression: { company: "private-tenant-value" } };
  const safe = safeHrIndexMetadata(raw);
  assert.equal(safe.partial, true); assert.doesNotMatch(JSON.stringify(safe), /private-tenant-value/);
  const first = preservedHrCatalogFingerprint({ employees: [raw] });
  assert.notEqual(first, preservedHrCatalogFingerprint({ employees: [{ ...raw, key: { userId: 1, company: 1 } }] }));
  assert.notEqual(first, preservedHrCatalogFingerprint({ employees: [{ ...raw, partialFilterExpression: { company: "changed-private-value" } }] }));
  const declared = HR_ALL_INDEXES.filter(index => index.collection === "employees");
  assert.equal(first, preservedHrCatalogFingerprint({ employees: [raw, ...declared] }));
});

test("E11000 responses use safe field-specific 409 errors, including legacy named indexes", () => {
  for (const error of [
    { code: 11000, keyPattern: { employeeCode: 1 }, keyValue: { employeeCode: "private-code" } },
    { code: 11000, indexName: "hr_shared_employee_code_unique", message: "private-code" },
    { code: 11000, message: 'E11000 duplicate key error collection: fixture.employees index: company_1_employeeCode_1 dup key: { employeeCode: "private-code" }' },
  ]) { const conflict = hrDuplicateKeyConflict(error, "employee.create"); assert.equal(conflict.statusCode, 409); assert.equal(conflict.responseBody.code, "EMPLOYEE_CODE_EXISTS"); assert.ok(conflict.responseBody.fieldErrors.employeeCode); assert.doesNotMatch(JSON.stringify(conflict.responseBody), /private-code|keyValue|E11000|fixture/); }
  const user = hrDuplicateKeyConflict({ code: 11000, keyPattern: { company: 1, userId: 1 } }, "employee.update"); assert.equal(user.statusCode, 409); assert.ok(user.responseBody.fieldErrors.userId);
  const unknown = hrDuplicateKeyConflict({ code: 11000, message: "private-value" }, "payroll.calculate"); assert.equal(unknown.statusCode, 409); assert.doesNotMatch(unknown.message, /private-value/);
  assert.equal(hrDuplicateKeyConflict({ code: 50 }, "employee.create"), null);
});

test("metadata inspection supports basic namespace listing and exports only HR names", async () => {
  const db = { databaseName: "fixture", client: { options: { hosts: ["fixture:27017"] } }, collection: () => ({ indexes: async () => [] }), listCollections: (filter, options) => {
    assert.deepEqual(filter, {}); assert.equal(options.nameOnly, true);
    return { toArray: async () => [{ name: "private_unrelated_collection" }] };
  } };
  const report = await inspectHrIndexDeployment(db, HR_FOUNDATION_INDEXES, { preflight: false });
  assert.equal(report.duplicatePreflight, null); assert.equal(report.inventory.hrOperations.exists, false);
  assert.doesNotMatch(JSON.stringify(report), /private_unrelated_collection/);
});

test("database fingerprints reject another cluster with the same database name and exclude credentials", () => {
  const db = options => ({ databaseName: "fixture", client: { options } });
  const first = hrDatabaseTargetFingerprint(db({ srvHost: "cluster-a.invalid", credentials: { username: "private-a", password: "private-b" } }));
  assert.equal(first, hrDatabaseTargetFingerprint(db({ srvHost: "cluster-a.invalid", credentials: { username: "rotated", password: "rotated" } })));
  assert.notEqual(first, hrDatabaseTargetFingerprint(db({ srvHost: "cluster-b.invalid" })));
  assert.notEqual(first, hrDatabaseTargetFingerprint({ databaseName: "other", client: { options: { srvHost: "cluster-a.invalid" } } }));
  assert.doesNotMatch(first, /private/);
});
