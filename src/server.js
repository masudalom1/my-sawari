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
import { reportHrConstraintReadiness } from "./services/hrConstraints.service.js";

validateEnv();
const rbacEnforcementMode = getRbacEnforcementMode();

const PORT = process.env.PORT || 5000;

// Do not accept authenticated dashboard reads while Mongoose is still
// connecting: buffered queries can time out and return 500 during startup.
await connectDB();
void reportHrConstraintReadiness();

// Stagger expensive report groups instead of launching every collection scan
// together while cold authentication is competing for Atlas connections.
if (process.env.NODE_ENV !== "test") {
  const warmups = [
    () => warmFleetDashboardCaches({ autoRewarm: true }),
    () => warmBookingPaymentsLedger({ autoRewarm: true }),
    () => warmRevenueReportCache({ autoRewarm: true }),
    () => warmUpiLedger({ autoRewarm: true }),
    () => warmCashLedger(),
    () => warmDefaultIntelligenceCache(),
  ];
  const nextWarmup = () => {
    const run = warmups.shift();
    if (!run) return;
    setTimeout(() => { Promise.resolve().then(run).catch(() => {}).finally(nextWarmup); }, 2500).unref();
  };
  nextWarmup();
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
