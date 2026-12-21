// Default is read-only. Production apply requires separate operator approval.
import "dotenv/config";
import mongoose from "mongoose";
import { READ_PERFORMANCE_INDEXES, planReadIndexes } from "../src/config/readPerformanceIndexes.js";

const args = process.argv.slice(2), apply = args.includes("--apply");
const expectedDatabase = args.find(arg => arg.startsWith("--database="))?.slice(11);
if (args.some(arg => arg !== "--apply" && arg !== "--approved-index-build" && !arg.startsWith("--database="))) throw new Error("Unknown index-plan argument");
if (apply && (!expectedDatabase || !args.includes("--approved-index-build"))) throw new Error("Apply requires --database=<verified database> and --approved-index-build after deployment approval");
let connection;
try {
  // Native client avoids Mongoose auto-create/index middleware entirely.
  connection = new mongoose.mongo.MongoClient(process.env.MONGO_URI, { maxPoolSize: 2, serverSelectionTimeoutMS: 10000 });
  await connection.connect();
  const db = connection.db();
  if (expectedDatabase && db.databaseName !== expectedDatabase) throw new Error("Connected database does not match the explicit target");
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  const present = new Set(collections.map(row => row.name)), inventory = {};
  for (const name of new Set(READ_PERFORMANCE_INDEXES.map(row => row.collection))) inventory[name] = present.has(name) ? await db.collection(name).indexes() : [];
  const plan = planReadIndexes(inventory).map(row => ({ ...row, action: present.has(row.collection) ? row.action : "missing_collection" }));
  console.log(JSON.stringify({ mode: apply ? "approved_build" : "read_only_plan", plan }, null, 2));
  if (apply) {
    if (plan.some(row => ["name_conflict", "missing_collection"].includes(row.action))) throw new Error("Resolve index conflicts/missing collections before any build");
    for (const row of plan.filter(row => row.action === "create")) {
      // Serialize builds; never syncIndexes(), drop or replace indexes.
      await db.collection(row.collection).createIndex(row.key, { name: row.name });
      console.log(JSON.stringify({ collection: row.collection, index: row.name, created: true }));
    }
  }
} catch {
  console.error("Index planning/build failed. Check database access, explicit target and index conflicts; connection details are not logged.");
  process.exitCode = 1;
} finally { await connection?.close(); }
