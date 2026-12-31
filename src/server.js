// Must stay the first import: modules such as config/cloudinary.js and
// services/wati.service.js read process.env while they are being imported.
import "dotenv/config";
import mongoose from "mongoose";
import { validateEnv } from "./config/env.js";
import { getRbacEnforcementMode } from "./config/rbacEnforcement.js";
import app from "./app.js";
import connectDB from "./config/db.js";
import {
  disconnectRealtimeSockets,
  startRealtime,
  stopRealtime,
} from "./realtime/changeFeed.js";
import { closeRedisReadCache } from "./realtime/redisReadCache.js";
import {
  lifecycle,
  createGracefulShutdown,
  shutdownTimeoutMs,
} from "./utils/serverLifecycle.js";
import {
  clearWarmQueue,
  enqueueWarmTask,
} from "./utils/backgroundWarmQueue.js";
import { warmDefaultIntelligenceCache } from "./services/customerIntelligence.service.js";
import { warmUpiLedger } from "./services/upiVerification.service.js";
import { warmCashLedger } from "./controllers/paymentHistory.controller.js";
import {
  warmBookingPaymentsLedger,
  warmFleetDashboardCaches,
} from "./controllers/dashboard.controller.js";
import { warmRevenueReportCache } from "./services/revenueReport.service.js";
import { reportHrConstraintReadiness } from "./services/hrConstraints.service.js";
import { startLeadSync } from "./integrations/lead-sync-scheduler.js";
import { startConversationWorker } from "./services/leadConversation.service.js";
import { startMonthlyOwnerRent } from "./services/vehicleOwnerRent.service.js";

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
    setTimeout(() => {
      Promise.resolve()
        .then(run)
        .catch(() => {})
        .finally(nextWarmup);
    }, 2500).unref();
  };
  nextWarmup();
}

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`RBAC permission enforcement mode: ${rbacEnforcementMode}`);
});

// Socket.IO on the same port: pushes "data changed" events to the dashboards
startRealtime(server);
const stopMonthlyOwnerRent = process.env.NODE_ENV !== "test" ? startMonthlyOwnerRent() : async () => {};
// Fetches new provider leads on the server, whether or not a dashboard is open.
const stopLeadSync = process.env.NODE_ENV !== "test" ? startLeadSync() : async () => {};
// Stores received WhatsApp files and settles sends interrupted by a restart.
const stopConversationWorker = process.env.NODE_ENV !== "test" ? startConversationWorker() : async () => {};

if (process.env.NODE_ENV !== "test") {
  // Serialize background cache warmers after HTTP + Socket.IO are listening so
  // port binding, health checks, and auth requests are never blocked or OOM'd.
  enqueueWarmTask("upi-ledger", () => warmUpiLedger({ autoRewarm: true }), {
    delayMs: 250,
  });
  enqueueWarmTask(
    "fleet-dashboard",
    () => warmFleetDashboardCaches({ autoRewarm: true }),
    { delayMs: 60 },
  );
  enqueueWarmTask("cash-ledger", () => warmCashLedger(), { delayMs: 60 });
  enqueueWarmTask(
    "booking-payments-ledger",
    () => warmBookingPaymentsLedger({ autoRewarm: true }),
    { delayMs: 60 },
  );
  enqueueWarmTask(
    "revenue-report",
    () => warmRevenueReportCache({ autoRewarm: true }),
    { delayMs: 60 },
  );
  enqueueWarmTask(
    "customer-intelligence",
    () => warmDefaultIntelligenceCache(),
    { delayMs: 100 },
  );
}

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

const shutdown = createGracefulShutdown({
  server,
  state: lifecycle,
  timeoutMs: shutdownTimeoutMs(),
  disconnectClients: () => {
    void stopMonthlyOwnerRent();
    void stopLeadSync();
    void stopConversationWorker();
    clearWarmQueue();
    disconnectRealtimeSockets();
  },
  stopRealtime,
  closeCache: closeRedisReadCache,
  closeDatabase: async () => { await stopMonthlyOwnerRent(); await stopLeadSync(); await stopConversationWorker(); await mongoose.connection.close(false); },
});

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
