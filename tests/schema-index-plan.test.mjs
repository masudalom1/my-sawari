import { test } from "node:test";
import assert from "node:assert/strict";
import { schemaIndexDeclarations, planSchemaIndexes, indexMetadata } from "../scripts/lib/schemaIndexPlan.mjs";

const declaration = (key, options = {}) => ({ collection: "fixtures", key, options, declaredBy: ["Fixture"] });
const plan = (row, indexes) => planSchemaIndexes([row], { fixtures: indexes })[0];

test("schema planning is offline until given inventory and never weakens constraints", () => {
  const unique = declaration({ tenant: 1, request: 1 }, { unique: true, partialFilterExpression: { request: { $type: "string" } }, name: "idempotency" });
  assert.equal(planSchemaIndexes([unique])[0].action, "inspect_live_metadata");
  assert.equal(planSchemaIndexes([unique], {})[0].action, "review_missing_collection");
  assert.equal(plan(unique, []).action, "review_constraint_or_special_index");
  assert.equal(plan(unique, [{ name: "idempotency", key: unique.key }]).action, "review_existing_definition");
  assert.equal(plan(unique, [{ key: unique.key, name: "existing", unique: true, partialFilterExpression: { request: { $type: "string" } } }]).action, "covered");
  // A stronger prefix constraint is not the same uniqueness contract.
  assert.equal(plan(unique, [{ key: { tenant: 1 }, name: "tenant", unique: true }]).action, "review_constraint_or_special_index");
  assert.equal(plan(declaration({ expiresAt: 1 }, { expireAfterSeconds: 3600 }), [{ key: { expiresAt: 1 }, name: "ttl", expireAfterSeconds: 60 }]).action, "review_existing_definition");
  assert.equal(plan(declaration({ expiresAt: 1 }, { expireAfterSeconds: 3600 }), [{ key: { expiresAt: 1 }, name: "ttl", expireAfterSeconds: 3600 }]).action, "covered");
  assert.equal(plan(declaration({ email: 1 }, { unique: true }), [{ key: { email: 1 }, name: "email", unique: true, sparse: true }]).action, "review_existing_definition");
});

test("ordinary read coverage accepts reverse prefixes without mistaking partial indexes for full coverage", () => {
  const row = declaration({ tenant: 1, createdAt: -1 });
  assert.equal(plan(row, [{ key: { tenant: -1, createdAt: 1, _id: -1 }, name: "reverse" }]).action, "covered");
  for (const options of [{ sparse: true }, { hidden: true }, { partialFilterExpression: { active: true } }, { collation: { locale: "en" } }]) {
    assert.equal(plan(row, [{ key: row.key, name: "existing", ...options }]).action, "review_existing_definition");
  }
});

test("source duplicate read declarations retain the unique definition and shared model ownership", () => {
  const model = (modelName, indexes) => ({ modelName, collection: { name: "fixtures" }, schema: { indexes: () => indexes } });
  const models = [model("User", [[{ email: 1 }, { unique: true, background: true, _autoIndex: false }], [{ email: 1 }, {}]]), model("Shared", [[{ email: 1 }, { unique: true }]])];
  const rows = schemaIndexDeclarations(models);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find(row => row.options.unique).declaredBy, ["Shared", "User"]);
  const result = planSchemaIndexes(rows, { fixtures: [] });
  assert.equal(result.find(row => row.options.unique).action, "review_constraint_or_special_index");
  assert.equal(result.find(row => !row.options.unique).action, "redundant_read_declaration");
  assert.equal(models[0].schema.indexes()[0][1].background, true);
  assert.equal(Object.hasOwn(rows[0].options, "_autoIndex"), false);
});

test("exported live metadata omits predicates while preserving constraint and TTL facts", () => {
  const metadata = indexMetadata({ name: "external", key: { tenant: 1 }, unique: true, partialFilterExpression: { tenant: "private fixture" }, expireAfterSeconds: 60, storageEngine: { private: "fixture" } });
  assert.equal(metadata.partial, true); assert.equal(metadata.unique, true); assert.equal(metadata.expireAfterSeconds, 60);
  assert.equal(JSON.stringify(metadata).includes("private"), false);
});
