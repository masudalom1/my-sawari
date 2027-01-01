// Uses the same connection configuration and exact readiness rules as the API.
import "dotenv/config";
import mongoose from "mongoose";
import { inspectConversationStore } from "../src/integrations/conversation-store.js";

try {
  if (!process.env.MONGO_URI) throw Object.assign(new Error(), { code: "MONGO_URI_REQUIRED" });
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
  const report = await inspectConversationStore(mongoose.connection.db);
  console.log(JSON.stringify({ database: mongoose.connection.name, ...report }, null, 2));
  if (!report.ready) process.exitCode = 1;
} catch (error) {
  // Driver messages may contain server/account details; show only a safe code.
  console.error(JSON.stringify({ ready: false, code: error.code || "DATABASE_CHECK_FAILED" }));
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
