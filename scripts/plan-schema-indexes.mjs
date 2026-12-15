// Offline by default. Online mode reads index metadata only; there is no DDL
// mode, syncIndexes, autoCreate, document query or mutation in this tool.
import fs from "node:fs/promises";
import mongoose from "mongoose";
import { schemaIndexDeclarations, planSchemaIndexes, indexMetadata } from "./lib/schemaIndexPlan.mjs";
import { planReadIndexes, READ_PERFORMANCE_INDEXES } from "../src/config/readPerformanceIndexes.js";

const args = process.argv.slice(2), inspect = args.includes("--inspect");
const expectedDatabase = args.find(arg => arg.startsWith("--database="))?.slice(11);
const output = args.find(arg => arg.startsWith("--out="))?.slice(6);
if (args.some(arg => arg !== "--inspect" && !arg.startsWith("--database=") && !arg.startsWith("--out="))) throw new Error("Unknown schema-plan argument; this tool never applies indexes");
if (inspect && !expectedDatabase) throw new Error("Online metadata inspection requires --database=<verified target>");
if (!inspect && expectedDatabase) throw new Error("Use --inspect to select a verified database; the default plan is offline");

let client, stage = "load_source_models";
try {
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  const modelsDirectory = new URL("../src/models/", import.meta.url);
  for (const file of (await fs.readdir(modelsDirectory)).filter(file => file.endsWith(".js")).sort()) await import(new URL(file, modelsDirectory));
  const models = Object.values(mongoose.models), declarations = schemaIndexDeclarations(models);
  let inventory = null;
  if (inspect) {
    stage = "inspect_metadata";
    // Deliberately never load local credentials for the default offline mode.
    await import("dotenv/config");
    client = new mongoose.mongo.MongoClient(process.env.MONGO_URI, { maxPoolSize: 2, minPoolSize: 0, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 15000, waitQueueTimeoutMS: 10000 });
    await client.connect();
    const db = client.db();
    if (db.databaseName !== expectedDatabase) throw new Error("Database target mismatch");
    const present = new Set((await db.listCollections({}, { nameOnly: true, maxTimeMS: 5000 }).toArray()).map(row => row.name));
    inventory = {};
    for (const name of new Set([...models.map(model => model.collection.name), ...READ_PERFORMANCE_INDEXES.map(row => row.collection)])) {
      if (present.has(name)) inventory[name] = await db.collection(name).indexes({ maxTimeMS: 5000 });
    }
  }
  const modelInventory = models.map(model => ({ model: model.modelName, collection: model.collection.name, declaredIndexes: model.schema.indexes().length })).sort((a, b) => a.model.localeCompare(b.model));
  const report = { capturedAt: new Date().toISOString(), mode: inspect ? "read_only_metadata" : "offline_source_plan", autoIndex: false, appliesIndexes: false,
    models: modelInventory,
    sharedCollections: [...new Set(modelInventory.map(row => row.collection))].map(collection => ({ collection, models: modelInventory.filter(row => row.collection === collection).map(row => row.model) })).filter(row => row.models.length > 1),
    schemaPlan: planSchemaIndexes(declarations, inventory),
    measuredReadPlan: inventory ? planReadIndexes(inventory).map(row => Object.hasOwn(inventory, row.collection) ? row : { ...row, action: "missing_collection" }) : READ_PERFORMANCE_INDEXES.map(row => ({ ...row, action: "inspect_live_metadata" })),
    // All live indexes, including undeclared constraints, are preserved.
    ...(inventory && { preservedLiveIndexes: Object.fromEntries(Object.entries(inventory).map(([name, indexes]) => [name, indexes.map(indexMetadata)])) }),
  };
  if (output) {
    stage = "write_report";
    await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ reportWritten: true, mode: report.mode, models: models.length, declarations: declarations.length, sharedCollections: report.sharedCollections.length }));
  } else console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error("Schema index plan failed; credentials and live predicates are never logged.", { stage,
    ...(/^[A-Z][A-Z0-9_]{0,63}$/.test(String(error.code || "")) && { code: error.code }) });
  process.exitCode = 1;
} finally { await client?.close(); }
