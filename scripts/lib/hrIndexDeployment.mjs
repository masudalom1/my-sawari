import { createHash } from "node:crypto";
import { HR_ALL_INDEXES, HR_FOUNDATION_INDEXES, planHrIndexes, matchesHrIndex, reviewHrIndexes } from "../../src/config/hrIndexes.js";
import { hrIndexInventory, hrDuplicatePreflight } from "./hrMigrationPlanning.mjs";

export const HR_INDEX_PLAN_VERSION = 2;
export class HrIndexDeploymentError extends Error {
  constructor(reason, message, conflicts = {}) { super(message); this.reason = reason; this.conflicts = conflicts; }
}
const canonical = value => JSON.stringify(value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])) : value);
const digest = value => createHash("sha256").update(canonical(value)).digest("hex");

export function hrDatabaseTargetFingerprint(db) {
  const options = db.client?.options;
  const srvHost = options?.srvHost || null, hosts = srvHost ? [] : (options?.hosts || []).map(host => String(host)).sort();
  if (!db.databaseName || !srvHost && !hosts.length) throw new Error("A verified database target is required");
  // Never hash credentials. This binds review to the configured cluster/DNS
  // target and database while permitting credential rotation for that target.
  return digest({ database: db.databaseName, srvHost, hosts, replicaSet: options.replicaSet || null, loadBalanced: Boolean(options.loadBalanced) });
}

export function safeHrIndexMetadata(index) {
  const constraint = { key: Object.entries(index.key || {}), unique: Boolean(index.unique), sparse: Boolean(index.sparse), hidden: Boolean(index.hidden),
    partialFilterExpression: index.partialFilterExpression || null, collation: index.collation || null, expireAfterSeconds: index.expireAfterSeconds ?? null, prepareUnique: Boolean(index.prepareUnique) };
  return { name: index.name, key: index.key, unique: constraint.unique, sparse: constraint.sparse, hidden: constraint.hidden,
    partial: Boolean(index.partialFilterExpression), hasCollation: Boolean(index.collation),
    ...(index.expireAfterSeconds !== undefined && { expireAfterSeconds: index.expireAfterSeconds }), definitionSha256: digest(constraint) };
}

// Expected HR indexes may be added by a resumed deployment. Every other catalog
// entry must remain exactly as reviewed; predicates are represented by hashes.
export function preservedHrCatalogFingerprint(inventory) {
  const entries = [];
  for (const [collection, indexes] of Object.entries(inventory)) for (const index of indexes) {
    if (index.name === "_id_" && JSON.stringify(index.key) === '{"_id":1}') continue;
    if (HR_ALL_INDEXES.some(required => required.collection === collection && matchesHrIndex(required, index))) continue;
    entries.push({ collection, ...safeHrIndexMetadata(index) });
  }
  return digest(entries.sort((a, b) => `${a.collection}:${a.name}`.localeCompare(`${b.collection}:${b.name}`)));
}

export async function inspectHrIndexDeployment(db, definitions, { preflight = true } = {}) {
  const inventory = await hrIndexInventory(db, definitions);
  const names = [...new Set(definitions.map(index => index.collection))];
  // The configured metadata endpoint rejects a complex name filter. Read only
  // namespace names with its supported command, then retain HR namespaces here.
  const present = new Set((await db.listCollections({}, { nameOnly: true, maxTimeMS: 5000 }).toArray()).map(row => row.name).filter(name => names.includes(name)));
  return { targetSha256: hrDatabaseTargetFingerprint(db), inventory: Object.fromEntries(Object.entries(inventory).map(([collection, indexes]) => [collection, { exists: present.has(collection), indexes: indexes.map(safeHrIndexMetadata) }])),
    preservedCatalogSha256: preservedHrCatalogFingerprint(inventory), indexReview: reviewHrIndexes(inventory),
    plan: planHrIndexes(inventory, definitions), duplicatePreflight: preflight ? await hrDuplicatePreflight(db, definitions) : null };
}

export function summarizeHrIndexInspection(report) {
  const inspected = report.mode === "read_only_metadata";
  const names = report.plan.filter(index => index.unique).map(index => index.name);
  const preflightComplete = Array.isArray(report.duplicatePreflight) &&
    JSON.stringify(report.duplicatePreflight.map(index => index.name)) === JSON.stringify(names);
  const references = action => inspected ? report.plan.filter(index => index.action === action).map(({ collection, name }) => ({ collection, name })) : [];
  const unresolved = {
    missing: references("create_after_review"), incompatible: references("review_conflict"),
    duplicates: (report.duplicatePreflight || []).filter(index => index.conflictGroupsCapped !== 0 || index.capped),
    blockingIndexes: (report.indexReview || []).filter(index => index.blocksWrites),
  };
  return {
    ready: inspected && report.modelAudit?.ready === true && preflightComplete && Object.values(unresolved).every(rows => rows.length === 0),
    verification: inspected ? "live_metadata_and_duplicate_preflight" : "offline_not_inspected",
    summary: { expectedIndexes: report.plan.length, uniqueIndexes: names.length,
      presentIndexes: inspected ? report.plan.filter(index => index.action === "present").length : null,
      existingCollections: inspected ? Object.values(report.inventory).filter(value => value.exists).length : null,
      missingCollections: inspected ? Object.values(report.inventory).filter(value => !value.exists).length : null,
      missingIndexes: inspected ? unresolved.missing.length : null, incompatibleIndexes: inspected ? unresolved.incompatible.length : null,
      duplicateConflicts: unresolved.duplicates.length,
      obsoleteCompanyIndexes: (report.indexReview || []).filter(index => index.reason === "legacy_company_index").length,
      retainedIndexReviews: (report.indexReview || []).length, preflightComplete },
    unresolved,
  };
}

export function validateReviewedHrPlan(reviewed, database, scope, definitions) {
  const source = scope === "all" ? HR_ALL_INDEXES : scope === "foundation" ? HR_FOUNDATION_INDEXES : null;
  if (!source || JSON.stringify(definitions) !== JSON.stringify(source)) throw new Error("Only registered HR index scopes can be deployed");
  const comparable = rows => rows.map(({ action, ...definition }) => definition);
  if (reviewed?.schemaVersion !== HR_INDEX_PLAN_VERSION || reviewed.mode !== "read_only_metadata" || reviewed.database !== database ||
      reviewed.appliesIndexes !== false || reviewed.scope !== scope || !Array.isArray(reviewed.plan) ||
      JSON.stringify(comparable(reviewed.plan)) !== JSON.stringify(definitions) ||
      reviewed.plan.some(row => !["present", "create_after_review"].includes(row.action)) ||
      !/^[a-f0-9]{64}$/.test(reviewed.targetSha256 || "") ||
      !/^[a-f0-9]{64}$/.test(reviewed.preservedCatalogSha256 || "") || !Array.isArray(reviewed.indexReview)) throw new Error("Plan does not match the reviewed source requirements");
  if (!Array.isArray(reviewed.duplicatePreflight) ||
      JSON.stringify(reviewed.duplicatePreflight.map(row => row.name)) !== JSON.stringify(definitions.filter(index => index.unique).map(index => index.name)) ||
      reviewed.duplicatePreflight.some(row => row.conflictGroupsCapped !== 0 || row.capped !== false)) throw new Error("Clean reviewed duplicate preflight required");
}

export async function applyReviewedHrIndexes(db, definitions, reviewed) {
  validateReviewedHrPlan(reviewed, db.databaseName, reviewed.scope, definitions);
  if (hrDatabaseTargetFingerprint(db) !== reviewed.targetSha256) throw new HrIndexDeploymentError("target_changed", "Database target changed; inspect and review again");
  const inventory = await hrIndexInventory(db, definitions), plan = planHrIndexes(inventory, definitions);
  if (preservedHrCatalogFingerprint(inventory) !== reviewed.preservedCatalogSha256) throw new HrIndexDeploymentError("catalog_changed", "Preserved index catalog changed; inspect and review again", {
    inventory: Object.fromEntries(Object.entries(inventory).map(([collection, indexes]) => [collection, indexes.map(safeHrIndexMetadata)])),
  });
  const incompatible = plan.filter(index => index.action === "review_conflict").map(({ collection, name }) => ({ collection, name }));
  if (incompatible.length) throw new HrIndexDeploymentError("incompatible_indexes", "Index name conflict requires a new review", { incompatible });
  const duplicates = (await hrDuplicatePreflight(db, definitions)).filter(row => row.conflictGroupsCapped !== 0 || row.capped);
  if (duplicates.length) throw new HrIndexDeploymentError("duplicate_records", "Duplicate conflicts require a separate reviewed data repair", { duplicates });
  const created = [];
  for (const { action, collection, key, ...options } of plan) {
    if (action !== "create_after_review") continue;
    // This is the only mutation: source-declared additive index creation.
    await db.collection(collection).createIndex(key, options);
    created.push(options.name);
  }
  const installed = await hrIndexInventory(db, definitions), indexReview = reviewHrIndexes(installed);
  const unresolvedIndexes = planHrIndexes(installed, definitions).filter(index => index.action !== "present")
    .map(({ collection, name, action }) => ({ collection, name, action }));
  const indexesPresent = unresolvedIndexes.length === 0;
  return { created, indexesPresent, ready: indexesPresent && !indexReview.some(index => index.blocksWrites), indexReview, unresolvedIndexes };
}
