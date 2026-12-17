import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HR_MODULE_DEFINITIONS, HR_PERMISSION_KEYS } from "../shared/hrPermissions.mjs";
import { RBAC_PERMISSION_KEYS, PERMISSION_ACTIONS } from "../shared/rbacPermissionRegistry.mjs";
import { resolvePermissionDecision } from "../src/config/rbacPermissions.js";
import { planHrIndexes, HR_FOUNDATION_INDEXES, matchesHrIndex } from "../src/config/hrIndexes.js";
import { payrollConfigurationReadiness, assertPayrollFinalizationConfiguration } from "../shared/payrollConfiguration.mjs";
import { USER_ROLES } from "../shared/userRoles.mjs";
import { safeRequestLogPath } from "../src/utils/requestLogging.js";

test("all requested HR grants have synchronized registries and no automatic ordinary-role grant", async () => {
  assert.equal(HR_MODULE_DEFINITIONS.length, 13);
  assert.equal(HR_PERMISSION_KEYS.length, 45);
  const backend = await readFile(new URL("../shared/hrPermissions.mjs", import.meta.url), "utf8");
  const frontend = await readFile(new URL("../../dashboard-my-sawari/app/shared/hrPermissions.mjs", import.meta.url), "utf8");
  assert.equal(backend, frontend);
  const frontCatalog = await import("../../dashboard-my-sawari/app/shared/rbacPermissionRegistry.mjs");
  assert.deepEqual(RBAC_PERMISSION_KEYS, frontCatalog.RBAC_PERMISSION_KEYS);
  assert.deepEqual(PERMISSION_ACTIONS, frontCatalog.PERMISSION_ACTIONS);
  for (const key of HR_PERMISSION_KEYS) {
    assert.ok(RBAC_PERMISSION_KEYS.includes(key));
    for (const role of USER_ROLES.filter(value => value !== "SUPER_ADMIN")) assert.equal(resolvePermissionDecision({}, {}, role, key).allowed, false);
    assert.equal(resolvePermissionDecision({}, {}, "SUPER_ADMIN", key).allowed, true);
  }
  for (const module of HR_MODULE_DEFINITIONS) {
    assert.equal(module.href, null); assert.equal(module.navigation, false);
    for (const action of module.actions) assert.ok(PERMISSION_ACTIONS[action]);
  }
});

test("HR request logs exclude operation identifiers and query values", () => {
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/hr/operations/salary.private/private-operation-key?company=private" }), "/api/v1/hr/:resource");
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/hr/context?company=private" }), "/api/v1/hr/context");
});

test("operation error classifications never copy driver messages or unknown commit outcomes into failed receipts", async () => {
  const { classifyHrOperationError } = await import("../src/services/hrOperation.service.js");
  assert.equal(classifyHrOperationError({ message: "private-connection-string", errorLabels: ["UnknownTransactionCommitResult"] }), "unknown_commit");
  assert.equal(classifyHrOperationError({ code: 11000, message: "private-bank-number" }), "conflict");
  assert.equal(classifyHrOperationError(new Error("private-token")), "internal");
});

test("index plans are additive, enforce uniqueness, and reject weakened/conflicting constraints", () => {
  assert.ok(planHrIndexes().every(index => index.action === "create_after_review"));
  const inventory = Object.groupBy(HR_FOUNDATION_INDEXES, index => index.collection);
  assert.ok(planHrIndexes(inventory).every(index => index.action === "present"));
  const required = HR_FOUNDATION_INDEXES.find(index => index.name === "hr_shared_operation_idempotency");
  assert.equal(matchesHrIndex(required, { ...required, unique: false }), false);
  assert.equal(matchesHrIndex(required, { ...required, partialFilterExpression: { active: true, verificationStatus: "verified" } }), false);
  assert.equal(matchesHrIndex(required, { ...required, hidden: true }), false);
  assert.equal(matchesHrIndex(required, { ...required, collation: { locale: "en" } }), false);
  assert.ok(planHrIndexes({ hrOperations: [{ ...required, unique: false }] }).some(index => index.action === "review_conflict"));
});

test("shared HR realtime covers actual collections without changing legacy expense topics", async () => {
  const { topicsFor, topicsForWriteRequest } = await import("../src/realtime/changeFeed.js");
  for (const collection of ["employees", "employeeAttendance", "employeeAttendanceRevisions", "employeePayrolls", "employeeStatutoryAssessments", "employeePayments"]) {
    const topics = topicsFor({ ns: { coll: collection }, operationType: "update", fullDocument: { bankDetails: "must-not-emit" } });
    assert.ok(topics.includes("employees")); assert.ok(topics.includes("payroll"));
    assert.ok(!JSON.stringify(topics).includes("must-not-emit"));
  }
  assert.ok(topicsForWriteRequest("/api/v1/employees/id/documents").includes("hr-employees:shared-v2"));
  assert.deepEqual(topicsForWriteRequest("/api/v1/expenses/id"), ["expenses"]);
  assert.deepEqual(topicsFor({ ns: { coll: "vehicles" }, operationType: "update" }), ["vehicles"]);
});

test("payroll contract activates no business defaults and blocks incomplete finalization", () => {
  assert.equal(payrollConfigurationReadiness(null).ready, false);
  assert.throws(() => assertPayrollFinalizationConfiguration({ currency: "INR", timezone: "Asia/Kolkata" }), error => error.code === "PAYROLL_CONFIGURATION_INCOMPLETE");
  const reviewed = { currency: "INR", timezone: "Asia/Kolkata", cycle: "monthly", paymentDue: { dayOfMonth: 5, monthOffset: 1, nonWorkingDayRule: "preceding_working_day" }, salaryDivisor: { basis: "calendar_days" }, weeklyOff: [0], paidLeave: { approvalRequired: true, paidTypes: [] }, halfDay: { paidFractionBps: 5000, remainingTreatment: "unpaid" }, unpaidAbsence: "prorate_once", joiningLeavingProration: "inclusive_approved_dates", incentiveApproval: { required: true, policyReference: "fixture" }, lawfulDeductionApproval: { required: true, policyReference: "fixture" }, advanceRecoveryPriority: "oldest_disbursement", statutoryDeductions: { reviewStatus: "approved", reviewReference: "fixture", rules: [] }, approvalWorkflow: { separateApprover: true, preventSelfApproval: true } };
  assert.equal(assertPayrollFinalizationConfiguration(reviewed), true);
  assert.equal(payrollConfigurationReadiness({ ...reviewed, statutoryDeductions: { reviewStatus: "unreviewed", rules: [] } }).ready, false);
});
