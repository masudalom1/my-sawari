// Read-only deployment check. Never prints credentials, hostnames or records.
import mongoose from "mongoose";
import dotenv from "dotenv";
import { rentalTransactionCapability } from "../src/services/rentalTransactions.js";
dotenv.config({ quiet: true });
try {
  if (!process.env.MONGO_URI) throw new Error("Missing configuration");
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 10000 });
  const capability = await rentalTransactionCapability();
  console.log(JSON.stringify({ check: "rental-transactions", readOnly: true, ...capability }));
  if (!capability.available) process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ check: "rental-transactions", readOnly: true, available: false, reason: "Configured database could not be verified." }));
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
