import { fileURLToPath } from "node:url";
import path from "node:path";

export async function applyBookingCustomerIndexes(db) {
  const collection = db.collection("customers");
  const indexes = await collection.listIndexes().toArray().catch(error => { if (error.code === 26) return []; throw error; });
  const usable = indexes.find(index => Object.keys(index.key)[0] === "mobileNumber" && index.key.mobileNumber === 1 && !index.partialFilterExpression);
  if (usable) return { collection: "customers", index: usable.name, reused: true };
  const index = await collection.createIndex({ mobileNumber: 1 }, { name: "booking_customer_mobile_lookup" });
  return { collection: "customers", index, reused: false };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/migrate-booking-customer-indexes.mjs [--apply]");
  if (!args.includes("--apply")) console.log(JSON.stringify({ mode: "plan", collection: "customers", index: { mobileNumber: 1 }, unique: false, reuseCompatibleIndex: true, documentChanges: false }));
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
      console.log(JSON.stringify(await applyBookingCustomerIndexes(mongoose.connection.db)));
    } catch { console.error("Booking customer index initialization failed; no indexes or records were removed."); process.exitCode = 1; }
    finally { await mongoose.disconnect(); }
  }
}
