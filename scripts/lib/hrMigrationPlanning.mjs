import mongoose from "mongoose";

export async function withHrDatabase(database, run) {
  if (typeof database !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(database)) throw new Error("An explicit verified database name is required");
  // Credentials load only in explicitly selected online modes, never dry-run.
  const { config } = await import("dotenv"); config({ quiet: true, ...(process.env.DOTENV_CONFIG_PATH && { path: process.env.DOTENV_CONFIG_PATH }) });
  const client = new mongoose.mongo.MongoClient(process.env.MONGO_URI, { maxPoolSize: 2, minPoolSize: 0, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 15000 });
  try {
    await client.connect();
    const db = client.db();
    if (db.databaseName !== database) throw new Error("Database target mismatch");
    return await run(db);
  } finally { await client.close(); }
}

export async function hrIndexInventory(db, definitions) {
  const inventory = {};
  for (const collection of new Set(definitions.map(index => index.collection))) {
    try { inventory[collection] = await db.collection(collection).indexes({ maxTimeMS: 5000 }); }
    catch (error) { if (error.code === 26) inventory[collection] = []; else throw error; }
  }
  return inventory;
}

// Values and document IDs never leave MongoDB. Counts are capped to keep review
// output small; timeout/errors abort the plan instead of declaring it clean.
export async function hrDuplicatePreflight(db, definitions) {
  const result = [];
  for (const definition of definitions.filter(index => index.unique)) {
    const pipeline = [];
    if (definition.partialFilterExpression) pipeline.push({ $match: definition.partialFilterExpression });
    pipeline.push({ $group: { _id: Object.fromEntries(Object.keys(definition.key).map((key, i) => [`k${i}`, { $ifNull: [`$${key}`, null] }])), documents: { $sum: 1 } } },
      { $match: { documents: { $gt: 1 } } }, { $limit: 1000 }, { $count: "groups" });
    const rows = await db.collection(definition.collection).aggregate(pipeline, { maxTimeMS: 30000, allowDiskUse: false, collation: { locale: "simple" } }).toArray();
    result.push({ name: definition.name, conflictGroupsCapped: rows[0]?.groups || 0, capped: rows[0]?.groups === 1000 });
  }
  return result;
}

export function hrScriptError(error = null, stage = null, { setExitCode = true, sink = console.error } = {}) {
  // Driver error messages can include hosts, queries and connection strings.
  const stages = ["arguments", "inspect", "write_report", "reviewed_plan", "apply"];
  const details = { ...(stages.includes(stage) && { stage }), ...(Number.isInteger(error?.code) && { code: error.code }),
    ...(["EACCES", "EPERM", "EEXIST", "ENOENT"].includes(error?.code) && { filesystemCode: error.code }) };
  sink("HR migration tool failed. Check explicit arguments, target and reviewed plan; no credentials or record values are logged.", details);
  if (setExitCode) process.exitCode = 1;
}
