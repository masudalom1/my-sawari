// Safe diagnostics: sequential, maxTimeMS-bounded reads; no writes/profiler/DDL.
// Never emits URIs, predicates, IDs, document values, financial totals or keys.
import "dotenv/config";
import fs from "node:fs";
import mongoose from "mongoose";
import { explainSummary } from "./lib/explainSummary.mjs";
const out = process.argv.find(arg => arg.startsWith("--out="))?.slice(6);
if (!out) throw new Error("Provide --out=<local metadata-only JSON file>");
const client = new mongoose.mongo.MongoClient(process.env.MONGO_URI, { maxPoolSize: 2, minPoolSize: 0, serverSelectionTimeoutMS: 10000, socketTimeoutMS: 15000 });
try {
  await client.connect(); const db = client.db();
  const result = { capturedAt: new Date().toISOString(), mode: "configured database; read-only metadata and bounded executionStats; no mutation/index/profiler commands", inventory: [], queries: [] };
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  const present = new Set(collections.map(row => row.name));
  for (const { name } of collections.filter(row => !row.name.startsWith("system."))) {
    try {
      const indexes = (await db.collection(name).indexes()).map(({ name, key, unique, sparse, hidden, partialFilterExpression, expireAfterSeconds }) => ({ name, key, unique: Boolean(unique), sparse: Boolean(sparse), hidden: Boolean(hidden), partial: Boolean(partialFilterExpression), ...(expireAfterSeconds !== undefined && { expireAfterSeconds }) }));
      result.inventory.push({ collection: name, estimatedDocuments: await db.collection(name).estimatedDocumentCount({ maxTimeMS: 3000 }), indexes });
    } catch { result.inventory.push({ collection: name, unavailable: true }); }
  }
  const sample = async (collection, projection) => present.has(collection) ? db.collection(collection).findOne({}, { projection, maxTimeMS: 3000 }) : null;
  const user = await sample("users", { businessName: 1 });
  const customer = await sample("customers", { mobileNumber: 1 });
  const booking = await sample("bookings", { company: 1, vehicleId: 1, fromDate: 1, toDate: 1 });
  const vehicle = await sample("vehicles", { company: 1, vehicleNumber: 1 });
  const handover = await sample("handovers", { company: 1 });
  const wallet = await sample("wallets", { user: 1 });
  const task = await sample("servicetasks", { company: 1 });
  const specs = [
    ["activity-default-page", "apiactivitylogs", {}, { createdAt: -1, _id: -1 }, 25],
    ["app-users-page", "customers", {}, { createdAt: -1, _id: -1 }, 20],
    ...(customer?.mobileNumber ? [["membership-mobile-lookup", "customers", { mobileNumber: customer.mobileNumber }, null, 2]] : []),
    ...(user?.businessName ? [["company-user-directory", "users", { businessName: user.businessName }, null, 0], ["ownership-user-history", "rbacauditlogs", { targetType: "user", targetUser: { $in: [user._id] } }, null, 0]] : []),
    ...(booking?.company && booking.vehicleId && booking.fromDate && booking.toDate ? [["booking-overlap", "bookings", { company: booking.company, vehicleId: booking.vehicleId, status: { $in: ["confirmed", "handover_pending", "vehicle_handover", "active"] }, fromDate: { $lt: booking.toDate }, toDate: { $gt: booking.fromDate } }, null, 20]] : []),
    ...(vehicle?.company && vehicle.vehicleNumber ? [["vehicle-registration", "vehicles", { company: vehicle.company, vehicleNumber: vehicle.vehicleNumber }, null, 1]] : []),
    ...(handover?.company ? [["handover-company-candidates", "handovers", { company: handover.company, isDeleted: { $ne: true } }, null, 20], ["return-handover-lookup", "vehiclereturns", { handover: handover._id, company: handover.company }, null, 1]] : []),
    ...(customer ? [["membership-customer-lookup", "memberships", { customerId: customer._id }, null, 1], ["customer-browsing-activity", "customer_activity", { customerId: customer._id }, { createdAt: -1 }, 20]] : []),
    ...(user ? [["personal-expense-page", "expenses", { requestedBy: user._id }, { createdAt: -1, _id: -1 }, 20], ["custom-expense-categories", "expensecategories", { createdBy: { $in: [user._id] } }, { label: 1 }, 0]] : []),
    ...(wallet?.user ? [["staff-wallet-user", "wallets", { user: wallet.user }, null, 1], ["wallet-user-transactions", "wallettransactions", { user: wallet.user }, { createdAt: -1, _id: -1 }, 21]] : []),
    ...(booking ? [["booking-payment-ledger", "paymenthistories", { bookingId: booking._id }, { createdAt: -1 }, 0], ["booking-extension-requests", "extend_booking", { bookingId: booking._id }, null, 20]] : []),
    ...(task?.company ? [["company-active-service-tasks", "servicetasks", { company: task.company, status: { $in: ["pending", "assigned", "on_the_way", "reached"] } }, { scheduledAt: 1, _id: 1 }, 20]] : []),
  ];
  for (const [query, collection, filter, sort, limit] of specs) {
    if (!present.has(collection)) { result.queries.push({ query, collection, skipped: "collection_missing" }); continue; }
    try {
      let cursor = db.collection(collection).find(filter, { maxTimeMS: 3000 });
      if (sort) cursor = cursor.sort(sort); if (limit) cursor = cursor.limit(limit);
      result.queries.push({ query, collection, ...explainSummary(await cursor.explain("executionStats")) });
    } catch (error) { result.queries.push({ query, collection, unavailable: true, code: Number.isInteger(error.code) ? error.code : null }); }
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ reportWritten: true, collections: result.inventory.length, queryPlans: result.queries.length, failedQueries: result.queries.filter(row => row.unavailable).length }));
} catch { console.error("Read-only audit unavailable; no connection or document details logged."); process.exitCode = 1; }
finally { await client.close(); }
