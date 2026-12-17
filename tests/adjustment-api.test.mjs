import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { payrollPolicyFixture } from "./helpers/payrollPolicyFixture.mjs";

test("adjustment APIs enforce company approval, evidence, payroll limits and controlled corrections", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js"), { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs"), { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs"), { default: Role } = await import("../src/models/rolePermission.model.js");
  const { EmployeeAdjustment: Adjustment, EmployeePayroll: Payroll, EmployeePayrollSettings: Settings, EmployeeSalaryStructure: Salary, EmployeeAttendance: Attendance } = await import("../src/models/employeeModels.js");
  const { HR_ALL_INDEXES, HR_ADJUSTMENT_INDEXES } = await import("../src/config/hrIndexes.js"), { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js"), { resolveHrActor } = await import("../src/services/hrAccess.service.js"), { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Adjustments A" }), reviewer = await createUserAndLogin(ctx.base, { businessName: "Adjustments A", role: "ADMIN" }), other = await createUserAndLogin(ctx.base, { businessName: "Adjustments B" });
  async function company(actor) { return Company.create({ legalName: "Adjustment fixture", displayName: "Adjustment fixture", rbacBusinessName: (await User.findById(actor.user.id)).businessName, createdBy: actor.user.id, updatedBy: actor.user.id, legacyOwnership: { status: "verified", rootUserIds: [actor.user.id], verifiedBy: actor.user.id, verifiedAt: new Date(), reviewReference: "fixture" } }); }
  const a = await company(owner), b = await company(other);
  async function bind(actor, target, root) { const user = await User.findById(actor.user.id); return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id }); }
  await bind(owner, a, owner); const reviewerBinding = await bind(reviewer, a, owner); await bind(other, b, other);
  await Role.create({ businessName: "Adjustments A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  const grant = (...keys) => Role.updateOne({ businessName: "Adjustments A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } });
  for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  let sequence = 0; const key = () => `adjustment-fixture-${String(++sequence).padStart(12, "0")}`;
  const api = client(ctx.base, owner.token), staff = client(ctx.base, reviewer.token), foreign = client(ctx.base, other.token);
  async function write(actor, path, body, { identity = key(), version, method = "POST", file = null } = {}) {
    const headers = { Authorization: `Bearer ${actor.token}`, "Idempotency-Key": identity, ...(version != null && { "If-Match": `"${version}"` }) };
    let payload = JSON.stringify(body); if (file) { payload = new FormData(); payload.append("file", new Blob([file], { type: "application/pdf" }), "evidence.pdf"); } else headers["Content-Type"] = "application/json";
    const res = await fetch(`${ctx.base}${path}`, { method, headers, body: payload }); return { status: res.status, json: await res.json() };
  }
  const created = await write(owner, "/employees", { employeeCode: "AJ01", fullName: "Adjustment employee", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-01-31" }); assert.equal(created.status, 201, JSON.stringify(created.json));
  const employeeId = created.json.data.employee.id, base = { employeeId, adjustmentType: "performance_incentive", amountPaise: 1000, payrollPeriod: "2026-01", adjustmentDate: "2026-01-31", reason: "Synthetic performance award", description: "Test evidence", evidenceReference: "evidence-1", policyReference: "synthetic-test-policy" };
  async function request(extra = {}) { const result = await write(owner, "/employee-adjustments", { ...base, ...extra }); assert.equal(result.status, 200, JSON.stringify(result.json)); return Adjustment.findById(result.json.data.operation.resources[0].entityId); }
  async function approve(row) { const res = await write(reviewer, `/employee-adjustments/${row.id}/approve`, { approvalReference: "independent-review" }, { version: row.version }); assert.equal(res.status, 200, JSON.stringify(res.json)); return Adjustment.findById(row.id); }
  async function fixture(Model, fields, target = null, actor = owner, permission = P.payroll.calculate) {
    const scope = (await resolveHrActor(actor.user.id)).scope, id = target?._id || new ctx.mongoose.Types.ObjectId();
    await executeHrOperation({ scope, commandNamespace: "adjustment.fixture", idempotencyKey: key(), payload: { id: String(id) }, expectedVersion: target?.version || 0, requiredPermissions: [permission], ...(target && { target: { Model, id } }), audit: { entityType: Model.modelName, entityId: id, action: "adjustment.fixture", changedFields: ["adjustment"] }, execute: async ({ resource, session }) => { const row = resource || new Model({ _id: id, createdBy: actor.user.id }); Object.assign(row, fields, { updatedBy: actor.user.id }); await row.save({ session }); return [{ entityType: Model.modelName, entityId: id }]; } }); return Model.findById(id);
  }
  const approval = { status: "approved", approvedBy: reviewer.user.id, approvedAt: new Date(), approvalReference: "fixture" };
  let incentive, settings, payroll;
  await t.test("fresh grants, tenant isolation, compact filters and index gates protect adjustment commands", async () => {
    assert.equal((await client(ctx.base)("GET", "/employee-adjustments")).status, 401); assert.equal((await staff("GET", "/employee-adjustments")).status, 403);
    await grant(P.payrollAdjustments.view); assert.equal((await staff("GET", "/employee-adjustments")).status, 200); assert.equal((await write(reviewer, "/employee-adjustments", base)).status, 403);
    for (const q of ["company=other", "limit=999", "month=2026-13", "from=2026-02-30", "status=paid", "type=damage"]) assert.equal((await api("GET", `/employee-adjustments?${q}`)).status, 400);
    const index = HR_ADJUSTMENT_INDEXES[0]; await ctx.mongoose.connection.db.collection(index.collection).dropIndex(index.name); assert.equal((await write(owner, "/employee-adjustments", base)).status, 503); const { collection, key: indexKey, ...options } = index; await ctx.mongoose.connection.db.collection(collection).createIndex(indexKey, options);
    incentive = await request(); assert.equal((await foreign("GET", `/employee-adjustments/${incentive.id}`)).status, 200);
    const meta = await staff("GET", "/employee-adjustments/meta?q=Adjustment"); assert.equal(meta.json.data.employees[0].id, employeeId); assert.doesNotMatch(JSON.stringify(meta.json), /mobileNumber|bankDetails|dateOfBirth/);
  });
  await t.test("pending edits, evidence and decisions are versioned, private and idempotent", async () => {
    const identity = key(), first = await write(owner, "/employee-adjustments", { ...base, reason: "Replay fixture" }, { identity }); assert.equal((await write(owner, "/employee-adjustments", { ...base, reason: "Replay fixture" }, { identity })).json.data.operation.duplicate, true);
    assert.equal((await write(owner, `/employee-adjustments/${incentive.id}/approve`, { approvalReference: "self" }, { version: incentive.version })).status, 403);
    assert.equal((await write(owner, `/employee-adjustments/${incentive.id}`, { ...base, amountPaise: 1200 }, { method: "PATCH", version: incentive.version })).status, 200); incentive = await Adjustment.findById(incentive.id);
    const proof = Buffer.from("%PDF-1.7\nsynthetic adjustment evidence\n%%EOF\n"), fileKey = key();
    const upload = await write(owner, `/employee-adjustments/${incentive.id}/evidence`, {}, { file: proof, version: incentive.version, identity: fileKey }); assert.equal(upload.status, 200, JSON.stringify(upload.json));
    assert.equal((await write(owner, `/employee-adjustments/${incentive.id}/evidence`, {}, { file: proof, version: incentive.version, identity: fileKey })).json.data.operation.duplicate, true);
    const detail = await api("GET", `/employee-adjustments/${incentive.id}`); assert.ok(detail.json.data.adjustment.evidenceUrl); assert.doesNotMatch(JSON.stringify(detail.json), /storageKey|sha256|res.cloudinary/);
    const { default: axios } = await import("axios"); axios.get = async () => ({ data: proof }); const download = await fetch(`${ctx.base}${detail.json.data.adjustment.evidenceUrl}`, { headers: { Authorization: `Bearer ${owner.token}` } }); assert.equal(download.status, 200); assert.equal(download.headers.get("cache-control"), "private, no-store"); assert.deepEqual(Buffer.from(await download.arrayBuffer()), proof);
    assert.equal((await foreign("GET", detail.json.data.adjustment.evidenceUrl)).status, 200);
    await grant(P.payrollAdjustments.view, P.payrollAdjustments.approve, P.payrollSettings.edit, P.compensation.approve, P.payroll.approve);
    const replayRow = await Adjustment.findById(first.json.data.operation.resources[0].entityId); assert.equal((await write(reviewer, `/employee-adjustments/${replayRow.id}/reject`, { reason: "Not eligible" }, { version: replayRow.version })).status, 200);
  });
  await t.test("approval needs effective company policy and individually authorized deductions", async () => {
    incentive = await Adjustment.findById(incentive.id); assert.equal((await write(reviewer, `/employee-adjustments/${incentive.id}/approve`, { approvalReference: "missing policy" }, { version: incentive.version })).status, 409);
    const config = payrollPolicyFixture({ deductionPolicy: { companyConfirmed: true, jurisdiction: "Synthetic jurisdiction", legalReviewReference: "Legal fixture", wageBaseCodes: ["BASIC"], maxTotalDeductionBps: 3000, maxFineBps: 100, rules: [{ code: "AUTH", kind: "deduction", label: "Authorized fixture", legalBasis: "Fixture authority", authorizationReference: "Rule authority", maxPerAdjustmentPaise: 2000, maxPerPeriodPaise: 3000 }] } });
    settings = await fixture(Settings, { revision: 1, effectiveFrom: "2026-01-01", configurationVersion: 2, configuration: config, changeReason: "Fixture" }); settings = await fixture(Settings, approval, settings, reviewer, P.payrollSettings.edit);
    incentive = await approve(incentive); assert.equal((await write(owner, `/employee-adjustments/${incentive.id}`, base, { method: "PATCH", version: incentive.version })).status, 403);
    assert.equal((await write(owner, "/employee-adjustments", { ...base, adjustmentType: "authorized_deduction" })).status, 400);
    const auth = { policyCode: "AUTH", authorizationReference: "Individual authority", employeeNoticeReference: "Notice", employeeResponseReference: "Response reviewed", lawfulConfirmed: true };
    const invalid = await request({ adjustmentType: "authorized_deduction", amountPaise: 2001, deductionAuthorization: auth }); assert.equal((await write(reviewer, `/employee-adjustments/${invalid.id}/approve`, { approvalReference: "too much" }, { version: invalid.version })).status, 409);
    const deduction = await request({ adjustmentType: "authorized_deduction", amountPaise: 500, deductionAuthorization: auth }); await approve(deduction);
    const bonus = await approve(await request({ adjustmentType: "attendance_bonus", amountPaise: 100 })); assert.equal((await write(reviewer, `/employee-adjustments/${bonus.id}/withdraw`, { reason: "Controlled correction", authorizationReference: "Correction authority" }, { version: bonus.version })).status, 200);
    const overtime = await request({ adjustmentType: "overtime" }); assert.equal((await write(reviewer, `/employee-adjustments/${overtime.id}/approve`, { approvalReference: "not eligible" }, { version: overtime.version })).status, 409);
    const list = await api("GET", "/employee-adjustments?month=2026-01&status=approved"); assert.equal(list.json.data.metrics.incentivesPaise, 1200); assert.equal(list.json.data.metrics.deductionsPaise, 500); assert.equal(list.json.data.metrics.bonusesPaise, 0);
  });
  await t.test("draft payroll application replaces lines, honors caps and never clears attendance invalidation", async () => {
    let salary = await fixture(Salary, { employeeId, revision: 1, effectiveFrom: "2026-01-31", revisionReason: "Salary", components: [{ code: "BASIC", label: "Base", type: "earning", monthlyAmountPaise: 310000, proratable: true }] }); salary = await fixture(Salary, approval, salary, reviewer, P.compensation.approve);
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId, localDate: "2026-01-31", status: "present", expectedVersion: null }] })).status, 200); const day = await Attendance.findOne({ employeeId, localDate: "2026-01-31" });
    payroll = await fixture(Payroll, { employeeId, payrollPeriod: "2026-01", timezone: "Asia/Kolkata", dueDate: "2026-02-05", employeeSnapshot: { employeeCode: "AJ01", fullName: "Adjustment employee", role: "Driver", department: "Operations", joiningDate: "2026-01-31", employmentType: "full_time" }, settingsId: settings._id, settingsRevision: 1, configurationSnapshot: settings.configuration.toObject(), calculationVersion: "fixture", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 31, eligibleDays: 1, presentDays: 1, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 10000, workedMinutes: 0, overtimeMinutes: 0, days: [{ attendanceId: day._id, localDate: day.localDate, version: day.version }] }, salaryComponents: [{ structureId: salary._id, code: "BASIC", label: "Base", type: "earning", monthlyAmountPaise: 310000, amountPaise: 10000, proratable: true, segmentFrom: "2026-01-31", segmentThrough: "2026-01-31", divisorUnitsBps: 310000, payableUnitsBps: 10000 }] });
    await assert.rejects(fixture(Payroll, approval, payroll, reviewer, P.payroll.approve), /include every/);
    const apply = () => write(owner, `/employee-adjustments/payroll/${payroll.id}/apply`, {}, { version: payroll.version });
    assert.equal((await apply()).status, 200); payroll = await Payroll.findById(payroll.id); assert.equal(payroll.adjustments.length, 2); assert.equal(payroll.netPayablePaise, 10700);
    assert.equal((await apply()).status, 200); payroll = await Payroll.findById(payroll.id); assert.equal(payroll.adjustments.length, 2);
    const pending = await request({ amountPaise: 50 }); payroll = await Payroll.findById(payroll.id); assert.equal(payroll.calculationInvalidation.reason, "adjustment_changed");
    assert.equal((await write(reviewer, `/employee-adjustments/${pending.id}/reject`, { reason: "test" }, { version: pending.version })).status, 200); payroll = await Payroll.findById(payroll.id); assert.equal((await apply()).status, 200); payroll = await Payroll.findById(payroll.id);
    payroll = await fixture(Payroll, { calculationInvalidation: { reason: "attendance_changed", at: new Date(), operationId: new ctx.mongoose.Types.ObjectId() } }, payroll); assert.equal((await apply()).status, 409);
    payroll = await fixture(Payroll, { calculationInvalidation: undefined }, payroll);
    payroll = await fixture(Payroll, approval, payroll, reviewer, P.payroll.approve);
    incentive = await Adjustment.findById(incentive.id); assert.equal((await write(reviewer, `/employee-adjustments/${incentive.id}/withdraw`, { reason: "Reserved", authorizationReference: "ref" }, { version: incentive.version })).status, 409);
    assert.equal((await requestResult({ payrollPeriod: "2026-01" })).status, 409);
    payroll = await fixture(Payroll, { status: "posted", postedBy: owner.user.id, postedAt: new Date() }, payroll);
    assert.equal((await api("GET", "/employee-adjustments?applicationStatus=applied")).json.data.pagination.total, 2);
  });
  async function requestResult(extra) { return write(owner, "/employee-adjustments", { ...base, ...extra }); }
  await t.test("posted entries use full, separately approved later-period reversals exactly once", async () => {
    incentive = await Adjustment.findById(incentive.id);
    const auth = { policyCode: "AUTH", authorizationReference: "Overpayment authority", employeeNoticeReference: "Notice", employeeResponseReference: "Response", lawfulConfirmed: true };
    const body = { ...base, amountPaise: incentive.amountPaise, payrollPeriod: "2026-02", adjustmentDate: "2026-02-01", reason: "Full correction", deductionAuthorization: auth };
    assert.equal((await write(owner, `/employee-adjustments/${incentive.id}/reverse`, { ...body, amountPaise: 1 }, { version: incentive.version })).status, 400);
    const result = await write(owner, `/employee-adjustments/${incentive.id}/reverse`, body, { version: incentive.version }); assert.equal(result.status, 200, JSON.stringify(result.json)); let reversal = await Adjustment.findById(result.json.data.operation.resources[0].entityId); assert.equal(reversal.entryType, "reversal");
    assert.equal((await write(owner, `/employee-adjustments/${reversal.id}`, { ...body, reason: "Reviewed full correction" }, { version: reversal.version, method: "PATCH" })).status, 200); reversal = await Adjustment.findById(reversal.id);
    incentive = await Adjustment.findById(incentive.id);
    const competitorResult = await write(owner, `/employee-adjustments/${incentive.id}/reverse`, body, { version: incentive.version }); assert.equal(competitorResult.status, 200, JSON.stringify(competitorResult.json));
    const competitor = await Adjustment.findById(competitorResult.json.data.operation.resources[0].entityId);
    const decisions = await Promise.all([reversal, competitor].map(row => write(reviewer, `/employee-adjustments/${row.id}/approve`, { approvalReference: "Concurrent independent review" }, { version: row.version })));
    assert.deepEqual(decisions.map(result => result.status).sort(), [200, 409]);
    const approvedReversals = await Adjustment.find({ reversesAdjustmentId: incentive._id, approvalStatus: "approved" }); assert.equal(approvedReversals.length, 1); assert.equal(approvedReversals[0].amountPaise, incentive.amountPaise);
    incentive = await Adjustment.findById(incentive.id); assert.equal((await write(owner, `/employee-adjustments/${incentive.id}/reverse`, body, { version: incentive.version })).status, 409);
    await assert.rejects(fixture(Payroll, { status: "voided", voidedBy: owner.user.id, voidedAt: new Date(), voidReason: "Blocked by reversal" }, payroll), /approved adjustment reversals/);
    assert.equal((await api("GET", `/employee-adjustments/${incentive.id}`)).json.data.corrections.length, 2);
    await grant(); assert.equal((await staff("GET", "/employee-adjustments")).status, 403);
  });
});
