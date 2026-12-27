import { fileURLToPath } from "node:url";
import path from "node:path";
import { LEAD_EVENT_INDEXES, LEAD_EVENT_COLLECTION } from "../src/integrations/event-indexes.js";

export async function applyLeadEventIndexes(db) {
  return db.collection(LEAD_EVENT_COLLECTION).createIndexes(LEAD_EVENT_INDEXES);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/migrate-lead-event-indexes.mjs [--apply]");
  if (!args.includes("--apply")) console.log(JSON.stringify({ mode: "plan", collection: LEAD_EVENT_COLLECTION, indexes: LEAD_EVENT_INDEXES }, null, 2));
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
      console.log(await applyLeadEventIndexes(mongoose.connection.db));
    } finally { await mongoose.disconnect(); }
  }
}
