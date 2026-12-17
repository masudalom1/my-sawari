import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import * as models from "../src/models/employeeModels.js";
import User from "../src/models/user.model.js";
import { LegacyHrCompany as Company, LegacyHrBinding as Binding } from "./helpers/legacy-hr-tags.mjs";

import { resolveHrActor } from "../src/services/hrAccess.service.js";
import { executeHrOperation } from "../src/services/hrOperation.service.js";
import { loadEmployeeFinancialState, employeeFinancialHistory } from "../src/services/employeeBalances.service.js";
import { employeeProfileData } from "../src/services/employeeProfileData.service.js";
import { HR_ALL_INDEXES, HR_FOUNDATION_INDEXES, HR_EMPLOYEE_INDEXES } from "../src/config/hrIndexes.js";
import { HR_PERMISSION_KEYS } from "../shared/hrPermissions.mjs";
import { hrDuplicatePreflight } from "../scripts/lib/hrMigrationPlanning.mjs";

test("employee database constraints and audited financial boundaries on a disposable replica set", async t => {
  // No app, dotenv or production URI is imported or used by this fixture.
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replica.getUri("employee_models_test"), { autoIndex: false, autoCreate: false });
  t.after(async () => { await mongoose.disconnect(); await replica.stop(); });
  let sequence = 0;
  async function account(suffix, businessName) { return User.create({ fullName: `Fixture ${suffix}`, mobileNumber: `98765432${suffix}`, email: `fixture${suffix}@example.test`, password: "fixture-password", role: "SUPER_ADMIN", businessName, accountStatus: "ACTIVE" }); }
  const owner = await account("10", "Employee Test A"), approver = await account("11", "Employee Test A"), foreign = await account("12", "Employee Test B");
  async function company(user) { return Company.create({ legalName: user.businessName, displayName: user.businessName, rbacBusinessName: user.businessName, createdBy: user._id, updatedBy: user._id, legacyOwnership: { status: "verified", rootUserIds: [user._id], verifiedBy: user._id, verifiedAt: new Date(), reviewReference: "test-reviewed" } }); }
  const a = await company(owner), b = await company(foreign);
  async function bind(user, target, root) { return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "test-reviewed", rootUserId: root._id, businessName: user.businessName, legacyCreatedBy: null }, verifiedBy: root._id, verifiedAt: new Date(), createdBy: root._id, updatedBy: root._id }); }
  await bind(owner, a, owner); await bind(approver, a, owner); await bind(foreign, b, foreign);
  const scope = (await resolveHrActor(owner._id)).scope, approvalScope = (await resolveHrActor(approver._id)).scope, otherScope = (await resolveHrActor(foreign._id)).scope;
  const oid = () => new mongoose.Types.ObjectId();
  async function command(Model, actingScope, entityId, execute, expectedVersion = 0, target = false, extra = {}) {
    return executeHrOperation({ scope: actingScope, commandNamespace: "models.fixture", idempotencyKey: `employee-fixture-${String(++sequence).padStart(8, "0")}`, payload: { entityId: String(entityId) }, expectedVersion, requiredPermissions: HR_PERMISSION_KEYS,
      ...(target && { target: { Model, id: entityId } }), audit: { action: "fixture.changed", entityType: Model.modelName, entityId, changedFields: ["profile"] },
      execute: async args => { await execute(args); return [{ entityType: Model.modelName, entityId }]; }, ...extra });
  }
  async function create(Model, fields, actingScope = scope) {
    const entityId = fields._id || oid();
    await command(Model, actingScope, entityId, async ({ session, operationId }) => Model.create([{ ...fields, _id: entityId, createdBy: actingScope.userId, updatedBy: actingScope.userId, ...(Model === models.EmployeePayment && { operationId }) }], { session }));
    return Model.findById(entityId);
  }
  async function change(Model, record, changes, actingScope = scope, extra = {}) {
    const current = await Model.findById(record._id);
    await command(Model, actingScope, record._id, async ({ resource, session }) => { Object.assign(resource, changes, { updatedBy: actingScope.userId }); await resource.save({ session }); }, current.version, true, extra);
    return Model.findById(record._id);
  }
  const employeeFields = code => ({ employeeCode: code, fullName: "Test Employee", mobileNumber: "9876543210", joiningDate: "2026-11-30", role: "Driver", department: "Operations", employmentType: "full_time", employmentStatus: "active" });
  for (const { collection, key, ...options } of HR_FOUNDATION_INDEXES) await mongoose.connection.db.collection(collection).createIndex(key, options);
  await t.test("missing model indexes fail closed without creating records", async () => {
    await assert.rejects(create(models.Employee, employeeFields("E001")), error => error.statusCode === 503);
    assert.equal(await models.Employee.countDocuments({}), 0);
  });
  for (const { collection, key, ...options } of HR_EMPLOYEE_INDEXES) await mongoose.connection.db.collection(collection).createIndex(key, options);
  const employee = await create(models.Employee, employeeFields("E001"));
  const otherEmployee = await create(models.Employee, employeeFields("E900"), otherScope);
  await t.test("employee codes and optional verified account links respect company boundaries", async () => {
    assert.equal(employee.userId, null);
    await change(models.Employee, employee, { leavingDate: null });
    await create(models.Employee, employeeFields("E002"));
    await assert.rejects(create(models.Employee, employeeFields("E001")), error => error.statusCode === 409);
    await create(models.Employee, { ...employeeFields("E003"), userId: foreign._id });
    await create(models.Employee, { ...employeeFields("E004"), userId: owner._id });
    await assert.rejects(create(models.Employee, { ...employeeFields("E005"), userId: owner._id }), error => error.statusCode === 409);
    await change(models.Employee, employee, { reportingManager: otherEmployee._id });
    assert.equal(await models.Employee.countDocuments({}), 5);
  });
  const approval = () => ({ approvedBy: approver._id, approvedAt: new Date(), approvalReference: "test-reviewed" });
  const configuration = { currency: "INR", timezone: "Asia/Kolkata", cycle: "monthly", paymentDue: { dayOfMonth: 5, monthOffset: 1, nonWorkingDayRule: "calendar_day" }, salaryDivisor: { basis: "calendar_days" }, weeklyOff: [0], paidLeave: { approvalRequired: true, paidTypes: [] }, halfDay: { paidFractionBps: 5000, remainingTreatment: "unpaid" }, unpaidAbsence: "prorate_once", joiningLeavingProration: "inclusive_approved_dates", incentiveApproval: { required: true, policyReference: "fixture" }, lawfulDeductionApproval: { required: true, policyReference: "fixture" }, advanceRecoveryPriority: "oldest_disbursement", statutoryDeductions: { reviewStatus: "approved", reviewReference: "fixture", rules: [] }, approvalWorkflow: { separateApprover: true, preventSelfApproval: true } };
  let settings = await create(models.EmployeePayrollSettings, { revision: 1, effectiveFrom: "2026-11-01", configurationVersion: 1, configuration, changeReason: "Initial fixture" });
  settings = await change(models.EmployeePayrollSettings, settings, { status: "approved", ...approval() }, approvalScope);
  let salary = await create(models.EmployeeSalaryStructure, { employeeId: employee._id, revision: 1, effectiveFrom: "2026-11-01", revisionReason: "Initial fixture", components: [{ code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 300000, proratable: true }] });
  salary = await change(models.EmployeeSalaryStructure, salary, { status: "approved", ...approval() }, approvalScope);
  let advance = await create(models.EmployeeAdvance, { employeeId: employee._id, requestedAmountPaise: 5000, requestedOn: "2026-11-30", reason: "Fixture", recoveryStartsOn: "2026-11-30" });
  advance = await change(models.EmployeeAdvance, advance, { approvalStatus: "approved", approvedAmountPaise: 5000, ...approval() }, approvalScope);
  const day = await create(models.EmployeeAttendance, { employeeId: employee._id, localDate: "2026-11-30", status: "present", source: "manual", approvalStatus: "approved", approvedBy: owner._id, approvedAt: new Date() });
  const payment = (kind, amount, reference, extra = {}) => create(models.EmployeePayment, { employeeId: employee._id, kind, amountPaise: amount, ...(kind === "salary" ? { payrollId: payroll._id } : { advanceId: advance._id }), paidAt: new Date(), method: "bank_transfer", cashMovement: { source: "manual_voucher", reference }, confirmedBy: owner._id, confirmedAt: new Date(), reviewReference: "fixture-reviewed", ...extra });
  await payment("advance_disbursement", 5000, "advance-disbursed");
  let payroll = await create(models.EmployeePayroll, { employeeId: employee._id, payrollPeriod: "2026-11", timezone: "Asia/Kolkata", dueDate: "2026-12-05", employeeSnapshot: { employeeCode: "E001", fullName: "Test Employee", role: "Driver", department: "Operations", joiningDate: "2026-11-30", employmentType: "full_time" }, settingsId: settings._id, settingsRevision: 1, configurationSnapshot: configuration, calculationVersion: "fixture-v1", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 30, eligibleDays: 1, presentDays: 1, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 10000, workedMinutes: 0, overtimeMinutes: 0, days: [{ attendanceId: day._id, localDate: day.localDate, version: day.version }] }, salaryComponents: [{ structureId: salary._id, code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 300000, amountPaise: 10000, proratable: true, segmentFrom: "2026-11-30", segmentThrough: "2026-11-30", divisorUnitsBps: 300000, payableUnitsBps: 10000 }], recoveries: [{ advanceId: advance._id, amountPaise: 2000 }] });

  await t.test("daily and monthly uniqueness and revision validation work in MongoDB", async () => {
    await assert.rejects(create(models.EmployeeAttendance, { employeeId: employee._id, localDate: day.localDate, status: "absent", source: "manual" }), error => error.statusCode === 409);
    const { _id, createdAt, updatedAt, version, id, ...copy } = payroll.toObject({ virtuals: false });
    await assert.rejects(create(models.EmployeePayroll, copy), error => error.statusCode === 409);
    const foreignSettings = await create(models.EmployeePayrollSettings, { revision: 5, effectiveFrom: "2027-05-01", configurationVersion: 1, configuration, changeReason: "Unused draft fixture" }, otherScope);
    await assert.rejects(create(models.EmployeePayroll, { ...copy, settingsId: foreignSettings._id }), error => error.statusCode === 409);
    await assert.rejects(create(models.EmployeeSalaryStructure, { employeeId: employee._id, revision: 3, effectiveFrom: "2027-01-01", supersedes: foreignSettings._id, revisionReason: "Invalid reference", components: salary.components.map(component => component.toObject()) }), /reference|unique|changed|missing/i);
    await assert.rejects(change(models.EmployeeSalaryStructure, salary, { revisionReason: "Altered approval" }), /immutable/);
    const badRevision = await create(models.EmployeeSalaryStructure, { employeeId: employee._id, revision: 2, effectiveFrom: "2026-12-01", revisionReason: "Revision", components: salary.components.map(component => component.toObject()) });
    await assert.rejects(change(models.EmployeeSalaryStructure, badRevision, { status: "approved", ...approval() }, approvalScope), /latest approved/);
    await change(models.EmployeeSalaryStructure, badRevision, { supersedes: salary._id });
    await change(models.EmployeeSalaryStructure, badRevision, { status: "approved", ...approval() }, approvalScope);
    assert.equal(await models.EmployeeSalaryStructure.countDocuments({ employeeId: employee._id, status: "approved" }), 2);
  });
  payroll = await change(models.EmployeePayroll, payroll, { status: "approved", ...approval() }, approvalScope);
  payroll = await change(models.EmployeePayroll, payroll, { status: "posted", postedBy: owner._id, postedAt: new Date() });
  await t.test("posted recoveries and cash payments derive balances without duplicated totals", async () => {
    const current = await loadEmployeeFinancialState(advance, scope);
    assert.equal(current.disbursedAmountPaise, 5000); assert.equal(current.recoveredAmountPaise, 2000); assert.equal(current.remainingAmountPaise, 3000);
    const unpaid = await loadEmployeeFinancialState(payroll, scope, { now: new Date("2026-12-10T00:00:00Z") });
    assert.equal(unpaid.netPayablePaise, 8000); assert.equal(unpaid.paymentStatus, "unpaid"); assert.equal(unpaid.$locals.financialState.overdue, true);
    await assert.rejects(payment("salary", 8001, "excess-salary"), /outstanding balance/);
    await assert.rejects(payment("advance_disbursement", 1, "excess-advance"), /approved or recoverable/);
    await assert.rejects(payment("advance_repayment", 3001, "excess-recovery"), /approved or recoverable/);
    await payment("salary", 4000, "salary-partial");
    const partial = await loadEmployeeFinancialState(payroll, scope); assert.equal(partial.paymentStatus, "partially_paid"); assert.equal(partial.outstandingBalancePaise, 4000);
    const competing = await Promise.allSettled([payment("salary", 4000, "salary-final-one"), payment("salary", 4000, "salary-final-two")]);
    assert.equal(competing.filter(item => item.status === "fulfilled").length, 1);
    const paid = await loadEmployeeFinancialState(payroll, scope); assert.equal(paid.paidAmountPaise, 8000); assert.equal(paid.paymentStatus, "paid");
    const raw = await models.EmployeePayroll.collection.findOne({ _id: payroll._id });
    assert.equal(raw.paidAmountPaise, undefined); assert.equal(raw.outstandingBalancePaise, undefined);
  });
  await t.test("immutable payments reverse exactly once; approved snapshots and audits remain intact", async () => {
    const original = await models.EmployeePayment.findOne({ payrollId: payroll._id });
    await assert.rejects(change(models.EmployeePayment, original, { amountPaise: 1 }), /validated transactional/);
    await assert.rejects(payment("salary", 1, "bad-reversal", { reversesPaymentId: original._id }), /exactly offset/);
    await payment("salary", original.amountPaise, "salary-reversal", { reversesPaymentId: original._id });
    await assert.rejects(payment("salary", original.amountPaise, "salary-reversal-twice", { reversesPaymentId: original._id }));
    assert.equal((await loadEmployeeFinancialState(payroll, scope)).outstandingBalancePaise, 4000);
    await assert.rejects(change(models.EmployeeAttendance, day, { status: "absent" }), /immutable/);
    await assert.rejects(change(models.EmployeePayroll, payroll, { salaryComponents: payroll.salaryComponents.map(line => ({ ...line.toObject(), amountPaise: line.amountPaise + 1 })) }), /immutable/);
    await assert.rejects(change(models.Employee, employee, { joiningDate: "2026-11-29" }), /approved payroll/);
    await change(models.Employee, employee, { leavingDate: "2027-01-01" });
    const latest = await models.EmployeeAuditLog.findOne({ entityId: payroll._id }).sort({ createdAt: -1 });
    assert.equal(latest.nextVersion, (await models.EmployeePayroll.findById(payroll._id)).version);
    const history = await employeeFinancialHistory(advance, scope);
    assert.equal(history.payments.length, 1); assert.equal(history.recoveryPayrolls.length, 1);
    const shared = await loadEmployeeFinancialState(advance, otherScope);
    assert.equal(String(shared._id), String(advance._id));
    assert.equal(shared.remainingAmountPaise, (await loadEmployeeFinancialState(advance, scope)).remainingAmountPaise);
  });
  await t.test("profile summaries and payroll history reconcile posted recoveries and salary reversals", async () => {
    const read = section => employeeProfileData({ user: owner, hrActor: scope, hrConfiguration: { timezone: "Asia/Kolkata" }, params: { id: String(employee._id) }, query: { section, period: "2026-11" } });
    const summary = await read("summary");
    assert.equal(summary.metrics.monthlySalaryPaise, 300000); assert.equal(summary.metrics.presentDays, 1);
    assert.equal(summary.metrics.advanceOutstandingPaise, 3000);
    assert.equal(summary.metrics.netPayablePaise, 8000); assert.equal(summary.metrics.salaryPaidPaise, 4000); assert.equal(summary.metrics.salaryDuePaise, 4000);
    const history = await read("payroll"), row = history.items[0];
    assert.equal(row.paidAmountPaise, summary.metrics.salaryPaidPaise); assert.equal(row.outstandingBalancePaise, summary.metrics.salaryDuePaise);
    assert.equal(row.deductionAmountPaise, 2000); assert.equal(row.grossAmountPaise, 10000); assert.equal(row.netPayablePaise, 8000);
    assert.equal(row.salaryComponents, undefined); assert.equal(row.recoveries, undefined);
    assert.equal(row.attendance.presentDays, 1); assert.equal(row.attendanceSnapshot, undefined);
    assert.equal((await read("advances")).items[0].remainingAmountPaise, 3000);
    const payments = await read("payments"); assert.equal(payments.items.filter(item => item.reversesPaymentId).length, 1);
  });
  await t.test("large paise amounts stay exact and validation cannot be disabled", async () => {
    let largeAdvance = await create(models.EmployeeAdvance, { employeeId: employee._id, requestedAmountPaise: Number.MAX_SAFE_INTEGER, requestedOn: "2026-11-30", reason: "Integer boundary fixture" });
    largeAdvance = await change(models.EmployeeAdvance, largeAdvance, { approvalStatus: "approved", approvedAmountPaise: Number.MAX_SAFE_INTEGER, ...approval() }, approvalScope);
    await payment("advance_disbursement", Number.MAX_SAFE_INTEGER, "large-advance", { advanceId: largeAdvance._id });
    await payment("advance_repayment", 1, "large-repayment", { advanceId: largeAdvance._id });
    const state = await loadEmployeeFinancialState(largeAdvance, scope);
    assert.equal(state.disbursedAmountPaise, Number.MAX_SAFE_INTEGER); assert.equal(state.remainingAmountPaise, Number.MAX_SAFE_INTEGER - 1);
    const latest = await models.Employee.findById(employee._id);
    await assert.rejects(command(models.Employee, scope, employee._id, async ({ resource, session }) => { resource.fullName = "Bypass"; await resource.save({ session, validateBeforeSave: false }); }, latest.version, true), /full schema validation/);
    const at = new Date("2026-12-15T00:00:00Z");
    await payment("advance_repayment", 1, "cursor-first", { advanceId: largeAdvance._id, paidAt: at });
    await payment("advance_repayment", 1, "cursor-second", { advanceId: largeAdvance._id, paidAt: at });
    let cursor = null; const seen = new Set();
    do {
      const page = await employeeFinancialHistory(largeAdvance, scope, { limit: 1, paymentCursor: cursor });
      for (const record of page.payments) { assert.equal(seen.has(String(record._id)), false); seen.add(String(record._id)); }
      cursor = page.nextPaymentCursor;
    } while (cursor);
    assert.equal(seen.size, 4);
  });
  await t.test("rollback, dropped constraints and duplicate preflight are safe", async () => {
    const before = await models.EmployeePayment.countDocuments({});
    const entityId = oid();
    await assert.rejects(command(models.EmployeePayment, scope, entityId, async ({ session, operationId }) => {
      await models.EmployeePayment.create([{ _id: entityId, employeeId: employee._id, operationId, kind: "advance_repayment", advanceId: advance._id, amountPaise: 1000, paidAt: new Date(), method: "cash", cashMovement: { source: "manual_voucher", reference: "rolled-back" }, confirmedBy: owner._id, confirmedAt: new Date(), reviewReference: "fixture", createdBy: owner._id, updatedBy: owner._id }], { session });
      throw new Error("intentional fixture rollback");
    }), /fixture rollback/);
    assert.equal(await models.EmployeePayment.countDocuments({}), before);
    assert.equal((await loadEmployeeFinancialState(advance, scope)).remainingAmountPaise, 3000);
    assert.ok((await hrDuplicatePreflight(mongoose.connection.db, HR_ALL_INDEXES)).every(row => row.conflictGroupsCapped === 0));
    await mongoose.connection.db.collection("hr_model_preflight_fixture").insertMany([{ company: a._id, code: "DUPLICATE" }, { company: a._id, code: "DUPLICATE" }]);
    const conflicts = await hrDuplicatePreflight(mongoose.connection.db, [{ collection: "hr_model_preflight_fixture", name: "fixture_unique", key: { company: 1, code: 1 }, unique: true }]);
    assert.equal(conflicts[0].conflictGroupsCapped, 1); assert.equal(conflicts[0].capped, false);
    await mongoose.connection.db.collection("employeeAttendance").dropIndex("hr_shared_attendance_day_unique");
    await assert.rejects(change(models.Employee, employee, { fullName: "Should not change" }), error => error.statusCode === 503);
    assert.equal((await models.Employee.findById(employee._id)).fullName, "Test Employee");
  });
});
