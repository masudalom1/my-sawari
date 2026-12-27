import { fileURLToPath } from "node:url";
import path from "node:path";
import { VERCEL_LEADS_COLLECTION, VERCEL_LEAD_INDEXES } from "../src/models/vercelLead.indexes.js";

export const LEAD_MANAGEMENT_INDEXES = VERCEL_LEAD_INDEXES;
export async function applyLeadManagementIndexes(db) {
  return db.collection(VERCEL_LEADS_COLLECTION).createIndexes(LEAD_MANAGEMENT_INDEXES);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/migrate-lead-indexes.mjs [--apply]");
  if (!args.includes("--apply")) console.log(JSON.stringify({ mode: "plan", collection: VERCEL_LEADS_COLLECTION, indexes: LEAD_MANAGEMENT_INDEXES }, null, 2));
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
      console.log(await applyLeadManagementIndexes(mongoose.connection.db));
    } finally { await mongoose.disconnect(); }
  }
}
