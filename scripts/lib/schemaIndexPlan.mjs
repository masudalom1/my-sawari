import { isDeepStrictEqual } from "node:util";
import { supportsReadIndex } from "../../src/config/readPerformanceIndexes.js";

const semanticOptions = ["unique", "sparse", "partialFilterExpression", "expireAfterSeconds", "collation", "hidden", "wildcardProjection", "weights", "default_language", "language_override", "textIndexVersion", "2dsphereIndexVersion", "bits", "min", "max", "bucketSize", "storageEngine"];
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && Object.getPrototypeOf(value) === Object.prototype ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const semantics = options => Object.fromEntries(semanticOptions.filter(key => options[key] !== undefined && !(["unique", "sparse", "hidden"].includes(key) && options[key] === false)).map(key => [key, canonical(options[key])]));
const sameKey = (a, b) => isDeepStrictEqual(Object.entries(a), Object.entries(b));
const readOnlyDefinition = row => Object.values(row.key).every(value => value === 1 || value === -1) && Object.keys(semantics(row.options)).length === 0;

export function schemaIndexDeclarations(models) {
  const declarations = new Map();
  for (const model of [...models].sort((a, b) => a.modelName.localeCompare(b.modelName))) {
    for (const [key, options] of model.schema.indexes()) {
      // Ignore legacy build scheduling hints when comparing definitions. Never
      // discard semantic options, uniqueness, partial predicates or TTLs.
      const normalized = { ...options };
      delete normalized.background;
      delete normalized._autoIndex; // Mongoose-internal hint, not a MongoDB DDL option.
      const signature = JSON.stringify([model.collection.name, Object.entries(key), canonical(normalized)]);
      const prior = declarations.get(signature);
      if (prior) prior.declaredBy.push(model.modelName);
      else declarations.set(signature, { collection: model.collection.name, key, options: normalized, declaredBy: [model.modelName] });
    }
  }
  return [...declarations.values()];
}

export function indexMetadata(index) {
  // Never export live partial predicates or index storage-engine configuration.
  return { name: index.name, key: index.key, unique: Boolean(index.unique), sparse: Boolean(index.sparse), hidden: Boolean(index.hidden), partial: Boolean(index.partialFilterExpression), collated: Boolean(index.collation), ...(index.expireAfterSeconds !== undefined && { expireAfterSeconds: index.expireAfterSeconds }) };
}

export function planSchemaIndexes(declarations, inventory = null) {
  return declarations.map(row => {
    const simpleRead = readOnlyDefinition(row);
    // User's inline unique email/mobile declarations already provide their
    // explicit non-unique read indexes. Keep both source declarations visible.
    const stronger = simpleRead && declarations.find(other => other !== row && other.collection === row.collection && other.options.unique && supportsReadIndex({ key: other.key, ...other.options }, row));
    if (stronger) return { ...row, action: "redundant_read_declaration", coveredByDeclaration: stronger.declaredBy, coveredByKey: stronger.key };
    if (!inventory) return { ...row, action: "inspect_live_metadata" };
    if (!Object.hasOwn(inventory, row.collection)) return { ...row, action: "review_missing_collection" };
    const indexes = inventory[row.collection];
    const equivalent = indexes.find(index => simpleRead ? supportsReadIndex(index, row)
      : sameKey(index.key, row.key) && isDeepStrictEqual(semantics(index), semantics(row.options)));
    if (equivalent) return { ...row, action: "covered", coveredBy: equivalent.name };
    const name = row.options.name || Object.entries(row.key).map(([field, direction]) => `${field}_${direction}`).join("_");
    const conflict = indexes.find(index => index.name === name || sameKey(index.key, row.key));
    return { ...row, action: conflict ? "review_existing_definition" : simpleRead ? "propose_read_index" : "review_constraint_or_special_index",
      ...(conflict && { existing: indexMetadata(conflict) }) };
  });
}
