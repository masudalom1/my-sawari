// Offline by default. Live inspection is read-only; additive DDL requires an
// explicit verified database and --approved-index-build after operator review.
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { VEHICLE_OWNER_COLLECTION, VEHICLE_OWNER_INDEXES, planVehicleOwnerIndexes,
  readVehicleOwnerIndexes, vehicleOwnerIndexMatches } from "../src/config/vehicleOwnerIndexes.js";

export async function inspectVehicleOwnerIndexes(db) {
  const indexes = await readVehicleOwnerIndexes(db);
  // An installed, non-partial unique index already proves period uniqueness.
  // Avoid a full duplicate grouping during routine read-only readiness checks.
  const uniqueReady = indexes.some(index => vehicleOwnerIndexMatches(index, VEHICLE_OWNER_INDEXES[0]));
  const duplicates = indexes.length && !uniqueReady ? await db.collection(VEHICLE_OWNER_COLLECTION).aggregate([
    { $group: { _id: { vehicleId: "$vehicleId", year: "$year", month: "$month" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } }, { $limit: 1 }, { $count: "conflicts" },
  ], { maxTimeMS: 30000, allowDiskUse: true }).toArray() : [];
  const plan = planVehicleOwnerIndexes(indexes);
  return { database: db.databaseName, collection: VEHICLE_OWNER_COLLECTION,
    collectionExists: indexes.length > 0, plan,
    duplicateConflictDetected: duplicates.length > 0,
    ready: plan.every(row => row.action === "covered") && duplicates.length === 0 };
}

export async function applyVehicleOwnerIndexes(db) {
  const before = await inspectVehicleOwnerIndexes(db);
  if (before.duplicateConflictDetected) throw new Error("Duplicate vehicle-period records require a separately reviewed repair; no data was changed");
  if (before.plan.some(row => row.action === "review_conflict")) throw new Error("Existing index definitions conflict; review them before any index build");
  const created = [];
  // Build uniqueness first, then read indexes. Existing differently named
  // equivalents are retained, and interrupted additive builds can be resumed.
  for (const { name, key, unique } of before.plan.filter(row => row.action === "create")) {
    await db.collection(VEHICLE_OWNER_COLLECTION).createIndex(key, { name, ...(unique && { unique }) });
    created.push(name);
  }
  const after = await inspectVehicleOwnerIndexes(db);
  if (!after.ready) throw new Error("VehicleOwner index verification failed");
  return { ...after, created };
}

export async function runVehicleOwnerIndexMigration(args) {
  const modes = args.filter(arg => ["--check", "--dry-run", "--apply"].includes(arg));
  const targets = args.filter(arg => arg.startsWith("--database="));
  if (modes.length > 1 || targets.length > 1 || args.some(arg =>
    !["--check", "--dry-run", "--apply", "--approved-index-build"].includes(arg) && !arg.startsWith("--database="))) {
    throw new Error("Use one mode: --check, --dry-run or --apply, with --database=<verified target>");
  }
  const mode = modes[0], database = targets[0]?.slice(11), approved = args.includes("--approved-index-build");
  if (!mode) {
    if (args.length) throw new Error("Database and approval flags require an explicit mode");
    console.log(JSON.stringify({ mode: "offline_source_plan", collection: VEHICLE_OWNER_COLLECTION, appliesIndexes: false,
      indexes: VEHICLE_OWNER_INDEXES }, null, 2));
    return 0;
  }
  if (!database || !/^[a-zA-Z0-9_-]+$/.test(database)) throw new Error("An explicit valid database target is required");
  if (mode === "--apply" && !approved) throw new Error("Apply requires --approved-index-build after reviewing the read-only plan");
  if (mode !== "--apply" && approved) throw new Error("Approval flag is only valid with --apply");
  const { config } = await import("dotenv");
  config({ quiet: true });
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not configured");
  const client = new mongoose.mongo.MongoClient(process.env.MONGO_URI, {
    maxPoolSize: 2, minPoolSize: 0, serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000, socketTimeoutMS: 45000,
  });
  try {
    await client.connect();
    const db = client.db();
    if (db.databaseName !== database) throw new Error("Connected database does not match the verified target");
    const report = mode === "--apply" ? await applyVehicleOwnerIndexes(db) : await inspectVehicleOwnerIndexes(db);
    console.log(JSON.stringify({ mode: mode === "--apply" ? "approved_additive_build" : "read_only_inspection", ...report }, null, 2));
    return mode === "--check" && !report.ready ? 1 : 0;
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await runVehicleOwnerIndexMigration(process.argv.slice(2)); }
  catch (error) {
    // Never print a driver error containing connection details or record keys.
    const safeMessages = ["Use one mode:", "Database and approval", "An explicit valid", "Apply requires", "Approval flag",
      "MONGO_URI is not configured", "Connected database does not match", "Duplicate vehicle-period", "Existing index definitions", "VehicleOwner index verification"];
    console.error(safeMessages.some(prefix => error.message?.startsWith(prefix)) ? error.message :
      "VehicleOwner index migration failed; check database access and retry the verified target. Credentials and record values are not logged.");
    process.exitCode = 1;
  }
}
