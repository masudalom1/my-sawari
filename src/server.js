// Must stay the first import: modules such as config/cloudinary.js and
// services/wati.service.js read process.env while they are being imported.
import "dotenv/config";
import mongoose from "mongoose";
import { validateEnv } from "./config/env.js";
import { getRbacEnforcementMode } from "./config/rbacEnforcement.js";
import app from "./app.js";
import connectDB from "./config/db.js";
import { startRealtime, stopRealtime } from "./realtime/changeFeed.js";
import { warmDefaultIntelligenceCache } from "./services/customerIntelligence.service.js";
import { warmUpiLedger } from "./services/upiVerification.service.js";
import { warmCashLedger } from "./controllers/paymentHistory.controller.js";
import { warmBookingPaymentsLedger, warmFleetDashboardCaches } from "./controllers/dashboard.controller.js";
import { warmRevenueReportCache } from "./services/revenueReport.service.js";

validateEnv();
const rbacEnforcementMode = getRbacEnforcementMode();

const PORT = process.env.PORT || 5000;

// Do not accept authenticated dashboard reads while Mongoose is still
// connecting: buffered queries can time out and return 500 during startup.
await connectDB();

// Warm default 30-day customer intelligence report silently after startup so first dashboard visit is instant
setTimeout(() => {
  warmDefaultIntelligenceCache().catch(() => {});
}, 2500).unref();

if (process.env.NODE_ENV !== "test") {
  // Enable auto-rewarm synchronously so UPI warming begins as soon as the
  // change stream comes online, then stagger heavy startup warmers so Atlas
  // and server CPU are not saturated simultaneously at boot.
  warmUpiLedger({ autoRewarm: true }).catch(() => {});
  setTimeout(() => {
    warmUpiLedger().catch(() => {});
  }, 400).unref();
  setTimeout(() => {
    warmFleetDashboardCaches({ autoRewarm: true }).catch(() => {});
  }, 800).unref();
  setTimeout(() => {
    warmRevenueReportCache({ autoRewarm: true }).catch(() => {});
  }, 1200).unref();
  setTimeout(() => {
    warmCashLedger().catch(() => {});
    warmBookingPaymentsLedger({ autoRewarm: true }).catch(() => {});
  }, 1600).unref();
}

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`RBAC permission enforcement mode: ${rbacEnforcementMode}`);
});

// Socket.IO on the same port: pushes "data changed" events to the dashboards
startRealtime(server);

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

const shutdown = (signal) => {
  console.log(`${signal} received, shutting down`);
  stopRealtime().catch(() => {});
  server.close(() => {
    mongoose.connection.close(false).finally(() => process.exit(0));
  });
  // Don't hang forever on keep-alive connections.
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
