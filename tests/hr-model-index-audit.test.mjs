import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { HR_ALL_INDEXES, HR_FUTURE_INDEX_REQUIREMENTS, assertHrIndexDefinition } from "../src/config/hrIndexes.js";
import { HR_INDEX_MODELS, auditHrModelIndexes } from "../scripts/lib/hrModelIndexes.mjs";

test("all implemented HR model indexes match the deployable catalog without speculative models", () => {
  const audit = auditHrModelIndexes();
  assert.equal(audit.ready, true); assert.deepEqual(audit.issues, []);
  assert.equal(audit.models.length, 12);
  assert.equal(audit.models.reduce((count, model) => count + model.declaredIndexes, 0), HR_ALL_INDEXES.length);
  assert.deepEqual(HR_FUTURE_INDEX_REQUIREMENTS, []);
});

test("ownership in index keys, nested predicates and expression references is rejected", () => {
  const schema = new mongoose.Schema({ employeeCode: String, company: String, companyId: String,
    paymentCycle: String, companyConfirmed: Boolean });
  for (const definition of [
    { key: { company: 1, employeeCode: 1 } },
    { key: { "legacy.companyId": 1 } },
    { key: { employeeCode: 1 }, partialFilterExpression: { $and: [{ companyId: { $exists: true } }] } },
    { key: { employeeCode: 1 }, partialFilterExpression: { $expr: { $eq: ["$company._id", "fixture"] } } },
  ]) assert.throws(() => assertHrIndexDefinition(schema, definition), /company ownership/);
  assert.throws(() => assertHrIndexDefinition(schema, { key: { nonexistentField: 1 } }), /undeclared schema path/);
  // Policy confirmation and inherited payment terms are not ownership fields.
  assert.doesNotThrow(() => assertHrIndexDefinition(schema, { key: { employeeCode: 1 },
    partialFilterExpression: { companyConfirmed: true, paymentCycle: "company" } }));
});

test("schema drift and broader optional-user uniqueness stop deployment planning", () => {
  const employee = HR_INDEX_MODELS.find(Model => Model.modelName === "Employee");
  const schema = employee.schema.clone(); schema.clearIndexes();
  for (const [key, options] of employee.schema.indexes()) schema.index(key,
    options.name === "hr_shared_employee_user_unique" ? { ...options, partialFilterExpression: undefined } : options);
  const models = HR_INDEX_MODELS.map(Model => Model === employee ? { ...Model, modelName: Model.modelName,
    collection: Model.collection, schema } : Model);
  const audit = auditHrModelIndexes(models);
  assert.equal(audit.ready, false);
  assert.ok(audit.issues.some(issue => issue.code === "missing_schema_index" && issue.index === "hr_shared_employee_user_unique"));
  assert.ok(audit.issues.some(issue => issue.code === "unregistered_schema_index"));
});

test("every registered collection needs a model and automatic HR DDL is refused", () => {
  const missing = auditHrModelIndexes(HR_INDEX_MODELS.filter(Model => Model.modelName !== "HrOperation"));
  assert.ok(missing.issues.some(issue => issue.code === "missing_registered_model" && issue.collection === "hrOperations"));
  const model = HR_INDEX_MODELS[0], schema = model.schema.clone(); schema.set("autoIndex", true);
  const audit = auditHrModelIndexes([{ modelName: model.modelName, collection: model.collection, schema }, ...HR_INDEX_MODELS.slice(1)]);
  assert.ok(audit.issues.some(issue => issue.code === "automatic_ddl_enabled"));
});
