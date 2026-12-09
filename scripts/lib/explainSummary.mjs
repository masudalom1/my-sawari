// Export plan metadata only, never query predicates or returned documents.
export function explainSummary(explain) {
  const cursor = explain.stages?.find(stage => stage.$cursor)?.$cursor || explain;
  const stats = cursor.executionStats || {}, stages = new Set(), indexes = new Set(), lookups = [];
  const walk = node => {
    if (!node || typeof node !== "object") return;
    if (node.stage) stages.add(node.stage);
    if (node.indexName) indexes.add(node.indexName);
    for (const value of Object.values(node)) walk(value);
  };
  walk(cursor.queryPlanner?.winningPlan);
  const aggregationStages = node => {
    if (!node || typeof node !== "object") return;
    if (node.$sort) stages.add("SORT");
    if (node.$lookup) lookups.push({ collection: node.$lookup.from, nReturned: node.nReturned, documentsExamined: node.totalDocsExamined, keysExamined: node.totalKeysExamined, collectionScans: node.collectionScans, indexes: node.indexesUsed, executionTimeMillisEstimate: node.executionTimeMillisEstimate });
    // Facet branches have their own execution stages (including lookup costs).
    if (node.$facet) for (const branch of Object.values(node.$facet)) aggregationStages(branch);
    if (Array.isArray(node)) for (const stage of node) aggregationStages(stage);
  };
  aggregationStages(explain.stages || []);
  return { executionTimeMillis: stats.executionTimeMillis ?? null, documentsExamined: stats.totalDocsExamined ?? null, keysExamined: stats.totalKeysExamined ?? null, returned: stats.nReturned ?? null, stages: [...stages], indexes: [...indexes], collectionScan: stages.has("COLLSCAN"), blockingSort: stages.has("SORT"), lookups };
}
