import mongoose from "mongoose";
import { HR_ALL_INDEXES } from "../src/config/hrIndexes.js";
import { hrConstraintReadiness, assertHrConstraints, assertEmployeeModelConstraints } from "../src/services/hrConstraints.service.js";
import { rentalTransactionCapability } from "../src/services/rentalTransactions.js";
import { hrErrorDiagnostic, markHrStage } from "../src/utils/hrDiagnostics.js";

// Metadata/read-only diagnosis. No app import, employee payloads, authentication
// impersonation, index creation, collection creation or record writes.
const args = process.argv.slice(2);
if (!args.length) {
  console.log(JSON.stringify({ mode: "offline", writes: false,
    usage: "node scripts/diagnose-employee-create.mjs --inspect-configured", expectedIndexes: HR_ALL_INDEXES.length }));
} else if (args.length !== 1 || args[0] !== "--inspect-configured") {
  console.error("Use no arguments for offline mode or --inspect-configured for read-only configured database checks."); process.exitCode = 1;
} else {
  try {
    const { config } = await import("dotenv"); config({ quiet: true });
    if (!process.env.MONGO_URI) throw new Error("Configured database unavailable");
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false,
      maxPoolSize: 2, minPoolSize: 0, monitorCommands: false,
      serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 10000 });
    const foundation = await hrConstraintReadiness();
    const request = {}; let operationGateFailure = null;
    markHrStage(request, "index_constraints");
    try { await assertHrConstraints(); }
    catch (error) { operationGateFailure = hrErrorDiagnostic(request, error, error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500); }
    const all = await hrConstraintReadiness(mongoose.connection, HR_ALL_INDEXES, { diagnostics: true });
    let employeeModelReady = true;
    try { await assertEmployeeModelConstraints(); } catch { employeeModelReady = false; }
    const transactions = await rentalTransactionCapability(mongoose.connection, "hrOperations");
    const hello = await mongoose.connection.db.admin().command({ hello: 1, maxTimeMS: 3000 });
    const recentCreateReceipts = await mongoose.connection.db.collection("hrOperations").countDocuments({
      commandNamespace: "employee.create", status: "applied", completedAt: { $gte: new Date(Date.now() - 3600000) },
    }, { maxTimeMS: 3000 });
    console.log(JSON.stringify({ mode: "configured_read_only", writes: false,
      database: mongoose.connection.db.databaseName, autoIndex: mongoose.connection.config.autoIndex === true,
      foundation, operationGateFailure, employeeModelReady, all,
      transactions: { available: transactions.available,
        topology: hello.msg === "isdbgrid" ? "sharded" : hello.setName ? "replica_set" : "standalone" },
      recentCreateReceiptsLastHour: recentCreateReceipts,
      bankEncryptionConfigured: Boolean(process.env.EXPENSE_ENC_KEY && process.env.EXPENSE_ENC_KEY.length >= 32 && process.env.EXPENSE_ENC_KEY !== "dev-only-expense-key-change-me"),
    }, null, 2));
  } catch {
    // Driver messages can contain credentials, hosts and document values.
    console.error("Read-only employee-create diagnosis failed; no connection details or record values are logged."); process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
