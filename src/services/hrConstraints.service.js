import mongoose from "mongoose";
import { HR_FOUNDATION_INDEXES, HR_ALL_INDEXES, HR_ADJUSTMENT_INDEXES, HR_PAYROLL_ENGINE_INDEXES, HR_PAYROLL_WORKFLOW_INDEXES, planHrIndexes, reviewHrIndexes } from "../config/hrIndexes.js";
import ApiError from "../utils/ApiError.js";

// Authoritative metadata check at the write boundary, never a Redis flag.
export async function hrConstraintReadiness(connection = mongoose.connection, definitions = HR_FOUNDATION_INDEXES, { diagnostics = false } = {}) {
  const inventory = {};
  try {
    await Promise.all([...new Set(definitions.map(index => index.collection))].map(async collection => {
      try { inventory[collection] = await connection.db.collection(collection).indexes({ maxTimeMS: 3000 }); }
      catch (error) { if (error.code === 26) inventory[collection] = []; else throw error; }
    }));
    const missing = planHrIndexes(inventory, definitions).filter(index => index.action !== "present").map(index => index.name);
    if (reviewHrIndexes(inventory).some(index => index.blocksWrites)) missing.push("unreviewed_hr_unique_constraints");
    return { ready: missing.length === 0, missing, ...(diagnostics && {
      // Only declared schema metadata and index options; never index values,
      // raw driver errors, connection strings or live partial predicates.
      expected: definitions,
      actual: Object.fromEntries(Object.entries(inventory).map(([collection, indexes]) => [collection,
        indexes.map(index => ({ name: index.name, key: index.key, unique: Boolean(index.unique),
          sparse: Boolean(index.sparse), hidden: Boolean(index.hidden), partial: Boolean(index.partialFilterExpression),
          hasCollation: Boolean(index.collation), hasExpiry: index.expireAfterSeconds !== undefined }))])),
    }) };
  } catch (error) {
    const verificationFailure = error?.code === 13 ? "index_inspection_forbidden" : error?.code === 50 ? "index_inspection_timeout" : "index_inspection_unavailable";
    return { ready: false, missing: ["verification_unavailable"], ...(diagnostics && { expected: definitions, verificationFailure }) };
  }
}

// Read-only startup visibility. Index deployment stays an explicit reviewed
// operation; the write-boundary checks below always inspect live metadata.
export async function reportHrConstraintReadiness() {
  const result = await hrConstraintReadiness(mongoose.connection, HR_ALL_INDEXES, { diagnostics: true });
  const details = { ready: result.ready, expectedIndexes: HR_ALL_INDEXES.length, missing: result.missing };
  if (result.ready) console.info("[hr-constraints] Ready", details);
  else console.warn("[hr-constraints] Reviewed index deployment required", { ...details,
    expected: result.expected, actual: result.actual, verificationFailure: result.verificationFailure,
    diagnosticCommand: "node scripts/diagnose-employee-create.mjs --inspect-configured" });
}

export async function assertEmployeeModelConstraints(connection = mongoose.connection) {
  const core = HR_ALL_INDEXES.filter(index => index.collection !== "employeeAttendanceRevisions" && !HR_ADJUSTMENT_INDEXES.includes(index) && !HR_PAYROLL_ENGINE_INDEXES.includes(index) && !HR_PAYROLL_WORKFLOW_INDEXES.includes(index) && !["hr_shared_advance_all_history", "hr_shared_advance_disbursement_once"].includes(index.name));
  if (!(await hrConstraintReadiness(connection, core)).ready) throw new ApiError(503, "Employee model writes require reviewed database constraints");
}
export async function assertAdvanceConstraints(connection = mongoose.connection) {
  const definitions = HR_ALL_INDEXES.filter(index => ["hr_shared_advance_all_history", "hr_shared_advance_disbursement_once"].includes(index.name));
  if (!(await hrConstraintReadiness(connection, definitions)).ready) throw new ApiError(503, "Advance commands require the reviewed advance indexes");
}
export async function assertAdjustmentConstraints(connection = mongoose.connection) {
  if (!(await hrConstraintReadiness(connection, HR_ADJUSTMENT_INDEXES)).ready) throw new ApiError(503, "Adjustment commands require the reviewed adjustment indexes");
}
export async function assertPayrollEngineConstraints(connection = mongoose.connection) {
  if (!(await hrConstraintReadiness(connection, HR_PAYROLL_ENGINE_INDEXES)).ready) throw new ApiError(503, "Payroll calculations require reviewed engine indexes");
}
export async function assertPayrollWorkflowConstraints(connection = mongoose.connection) {
  if (!(await hrConstraintReadiness(connection, HR_PAYROLL_WORKFLOW_INDEXES)).ready) throw new ApiError(503, "Payroll corrections require the reviewed history index");
}

export async function assertAttendanceRevisionConstraints(connection = mongoose.connection) {
  const definitions = HR_ALL_INDEXES.filter(index => index.collection === "employeeAttendanceRevisions");
  if (!(await hrConstraintReadiness(connection, definitions)).ready) throw new ApiError(503, "Attendance writes require the reviewed correction-history index");
}

export async function assertHrConstraints(connection = mongoose.connection) {
  if (!(await hrConstraintReadiness(connection)).ready) throw new ApiError(503, "HR writes require reviewed database constraints");
}
