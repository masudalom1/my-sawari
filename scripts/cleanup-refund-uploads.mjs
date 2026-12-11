import "dotenv/config";
import mongoose from "mongoose";
import { cleanupPendingRefundImages } from "../src/services/refundImages.js";
if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
try {
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
  console.log(await cleanupPendingRefundImages());
} finally { await mongoose.disconnect(); }
