import * as employeeModels from "../../src/models/employeeModels.js";
import HrOperation from "../../src/models/hrOperation.model.js";
import { HR_ALL_INDEXES, assertHrIndexDefinition, matchesHrIndex } from "../../src/config/hrIndexes.js";

// Schema compilation only: no connection, environment loading, model init or
// automatic index creation. This includes all currently implemented HR models.
export const HR_INDEX_MODELS = Object.freeze([...Object.values(employeeModels), HrOperation]);
export function auditHrModelIndexes(models = HR_INDEX_MODELS, definitions = HR_ALL_INDEXES) {
  const issues = [], collections = new Set();
  const rows = models.map(Model => {
    const model = Model.modelName, collection = Model.collection.name, schema = Model.schema;
    const add = (code, index) => issues.push({ model, collection, code, ...(index?.name && { index: index.name }) });
    if (collections.has(collection)) add("duplicate_model_collection");
    collections.add(collection);
    if (schema.options.autoIndex !== false || schema.options.autoCreate !== false) add("automatic_ddl_enabled");
    if (["company", "companyId", "companyScope", "companyBinding", "companyUserBinding", "verifiedCompany"].some(path => schema.path(path))) add("company_schema_field");
    const declared = schema.indexes().map(([key, options]) => ({ key, ...options }));
    const required = definitions.filter(index => index.collection === collection);
    if (!required.length) add("unregistered_hr_collection");
    for (const index of declared) {
      try { assertHrIndexDefinition(schema, index); }
      catch { add("invalid_shared_index_definition", index); }
      if (!required.some(expected => matchesHrIndex(expected, index))) add("unregistered_schema_index", index);
    }
    for (const index of required) {
      const matches = declared.filter(actual => matchesHrIndex(index, actual));
      if (matches.length !== 1) add(matches.length ? "duplicate_schema_index" : "missing_schema_index", index);
    }
    return { model, collection, declaredIndexes: declared.length, requiredIndexes: required.length };
  });
  for (const collection of new Set(definitions.map(index => index.collection))) {
    if (!collections.has(collection)) issues.push({ collection, code: "missing_registered_model" });
  }
  return { ready: issues.length === 0, models: rows, issues };
}

export function assertHrModelIndexes() {
  const audit = auditHrModelIndexes();
  if (!audit.ready) throw new Error("HR schema indexes differ from reviewed shared definitions; run the model index audit");
  return audit;
}
