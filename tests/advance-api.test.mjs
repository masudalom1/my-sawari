import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { payrollPolicyFixture } from "./helpers/payrollPolicyFixture.mjs";

test("advance APIs keep disbursement, repayment and salary recovery authoritative and company-scoped", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js"), { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs"), { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs"), { default: Role } = await import("../src/models/rolePermission.model.js");
  const models = await import("../src/models/employeeModels.js"), { EmployeeAdvance: Advance, EmployeePayment: Payment, EmployeePayroll: Payroll, EmployeeSalaryStructure: Salary, EmployeePayrollSettings: Settings, EmployeeAttendance: Attendance } = models;
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js"), { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js"), { resolveHrActor } = await import("../src/services/hrAccess.service.js"), { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Advance A" }), other = await createUserAndLogin(ctx.base, { businessName: "Advance B" }), reviewer = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Advance A" });
  async function company(actor) { return Company.create({ legalName: "Advance fixture", displayName: "Advance fixture", rbacBusinessName: (await User.findById(actor.user.id)).businessName, createdBy: actor.user.id, updatedBy: actor.user.id, legacyOwnership: { status: "verified", rootUserIds: [actor.user.id], verifiedBy: actor.user.id, verifiedAt: new Date(), reviewReference: "fixture" } }); }
  const a = await company(owner), b = await company(other);
  async function bind(actor, target, root) { const user = await User.findById(actor.user.id); return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id }); }
  await bind(owner, a, owner); await bind(other, b, other); const reviewerBinding = await bind(reviewer, a, owner);
  await Role.create({ businessName: "Advance A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  const grant = (...keys) => Role.updateOne({ businessName: "Advance A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } });
  for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  const api = client(ctx.base, owner.token), staffApi = client(ctx.base, reviewer.token), foreign = client(ctx.base, other.token);
  let sequence = 0; const key = () => `advance-fixture-${String(++sequence).padStart(12, "0")}`;
  async function write(actor, path, body, { version, identity = key(), method = "POST", file = null } = {}) {
    let payload = JSON.stringify(body), headers = { Authorization: `Bearer ${actor.token}`, "Idempotency-Key": identity, ...(version != null && { "If-Match": `"${version}"` }) };
    if (file) { payload = new FormData(); payload.append("data", JSON.stringify(body)); payload.append("file", new Blob([file], { type: "application/pdf" }), "proof.pdf"); } else headers["Content-Type"] = "application/json";
    const response = await fetch(`${ctx.base}${path}`, { method, headers, body: payload }); return { status: response.status, json: await response.json() };
  }
  const created = await write(owner, "/employees", { employeeCode: "A01", fullName: "Advance employee", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-01-31" }); assert.equal(created.status, 201, JSON.stringify(created.json));
  const employeeId = created.json.data.employee.id, request = { employeeId, requestedAmountPaise: 20000, requestedOn: "2026-01-31", reason: "Requested advance", preferredPaymentMode: "cash", recoveryType: "installment", recoveryStartPeriod: "2026-01", scheduledRecoveryPaise: 5000, recoveryPriority: 1, recoveryConsent: { confirmed: true, reference: "employee consent fixture" }, remarks: "Fixture" };
  const payment = (amountPaise, ref) => ({ amountPaise, paidOn: "2026-01-31", method: "cash", transactionReference: ref, reviewReference: "Reviewed cash voucher", remarks: "Fixture" });
  let advance, payroll;
  const current = () => Advance.findById(advance._id);
  async function createRequest(extra = {}) { const result = await write(owner, "/advances", { ...request, ...extra }); assert.equal(result.status, 200, JSON.stringify(result.json)); return Advance.findById(result.json.data.operation.resources[0].entityId); }
  async function approve(row) { const result = await write(reviewer, `/advances/${row.id}/approve`, { approvedAmountPaise: row.requestedAmountPaise, approvalReference: "separate review" }, { version: row.version }); assert.equal(result.status, 200, JSON.stringify(result.json)); return Advance.findById(row._id); }
  await t.test("scope, exact grants and safe index gates precede all financial writes", async () => {
    assert.equal((await client(ctx.base)("GET", "/advances")).status, 401); assert.equal((await staffApi("GET", "/advances")).status, 403);
    await grant(P.advances.view); assert.equal((await staffApi("GET", "/advances")).status, 200); assert.equal((await write(reviewer, "/advances", request)).status, 403);
    assert.equal((await api("GET", "/advances?company=other")).status, 400); assert.equal((await api("GET", "/advances?limit=1000")).status, 400);
    const index = HR_ALL_INDEXES.find(row => row.name === "hr_shared_advance_disbursement_once"); await ctx.mongoose.connection.db.collection(index.collection).dropIndex(index.name);
    assert.equal((await write(owner, "/advances", request)).status, 503); assert.equal(await Advance.countDocuments({}), 0);
    const { collection, key: indexKey, ...options } = index; await ctx.mongoose.connection.db.collection(collection).createIndex(indexKey, options);
  });
  await t.test("requests and separate decisions are immutable, validated and idempotent", async () => {
    const identity = key(), result = await write(owner, "/advances", request, { identity }); assert.equal(result.status, 200, JSON.stringify(result.json)); advance = await Advance.findById(result.json.data.operation.resources[0].entityId);
    assert.equal(advance.approvalStatus, "pending"); assert.equal((await write(owner, "/advances", request, { identity })).json.data.operation.duplicate, true);
    assert.equal((await write(owner, `/advances/${advance.id}/approve`, { approvedAmountPaise: 20000, approvalReference: "self" }, { version: advance.version })).status, 403);
    await grant(P.advances.view, P.advances.approve);
    assert.equal((await write(reviewer, `/advances/${advance.id}/approve`, { approvedAmountPaise: 4000, approvalReference: "below installment" }, { version: advance.version })).status, 400);
    assert.equal((await write(other, `/advances/${new ctx.mongoose.Types.ObjectId()}/approve`, { approvedAmountPaise: 20000, approvalReference: "foreign" }, { version: advance.version })).status, 404);
    advance = await approve(advance);
    assert.equal((await write(owner, `/advances/${advance.id}`, request, { method: "PATCH", version: advance.version })).status, 403);
    const rejected = await createRequest({ reason: "Reject this request" }); assert.equal((await write(reviewer, `/advances/${rejected.id}/reject`, { reason: "Not approved" }, { version: rejected.version })).status, 200);
    const cancelled = await createRequest({ recoveryType: "direct_only", recoveryStartPeriod: undefined, scheduledRecoveryPaise: undefined, recoveryConsent: undefined }); assert.equal((await write(reviewer, `/advances/${cancelled.id}/cancel`, { reason: "Withdrawn" }, { version: cancelled.version })).status, 200);
    assert.equal((await api("GET", "/advances?status=rejected")).json.data.pagination.total, 1); assert.equal((await api("GET", "/advances?status=cancelled")).json.data.pagination.total, 1);
  });
  await t.test("approved disbursement records one full payment and a private proof, without an expense", async () => {
    assert.equal((await write(reviewer, `/advances/${advance.id}/disburse`, payment(20000, "ADV-1"), { version: advance.version })).status, 403);
    assert.equal((await write(owner, `/advances/${advance.id}/disburse`, payment(10000, "PARTIAL"), { version: advance.version })).status, 409);
    const identity = key(), proof = Buffer.from("%PDF-1.7\nsynthetic payment proof\n%%EOF\n");
    const result = await write(owner, `/advances/${advance.id}/disburse`, payment(20000, "adv-1"), { version: advance.version, identity, file: proof }); assert.equal(result.status, 200, JSON.stringify(result.json));
    const replay = await write(owner, `/advances/${advance.id}/disburse`, payment(20000, "adv-1"), { version: advance.version, identity, file: proof }); assert.equal(replay.json.data.operation.duplicate, true);
    assert.equal(await Payment.countDocuments({ advanceId: advance._id, kind: "advance_disbursement" }), 1); assert.equal(ctx.cloudinary.uploadOptions.at(-1).type, "authenticated");
    advance = await current(); assert.equal((await write(owner, `/advances/${advance.id}/disburse`, payment(20000, "OTHER-REF"), { version: advance.version })).status, 409);
    assert.equal((await write(reviewer, `/advances/${advance.id}/cancel`, { reason: "Already paid" }, { version: advance.version })).status, 409);
    const visible = await api("GET", `/advances/${advance.id}/history`); assert.ok(visible.json.data.payments[0].proofUrl); assert.doesNotMatch(JSON.stringify(visible.json), /storageKey|res.cloudinary|sha256|bankDetails/);
    const hidden = await staffApi("GET", `/advances/${advance.id}/history`); assert.equal(hidden.json.data.payments[0].proofUrl, undefined); assert.equal(hidden.json.data.payments[0].transactionReference, undefined);
    assert.equal((await foreign("GET", `/advances/${advance.id}`)).status, 200);
    const { default: axios } = await import("axios"); axios.get = async () => ({ data: proof }); const response = await fetch(`${ctx.base}${visible.json.data.payments[0].proofUrl}`, { headers: { Authorization: `Bearer ${owner.token}` } }); assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store"); assert.deepEqual(Buffer.from(await response.arrayBuffer()), proof);
    const { default: Expense, WalletTransaction } = await import("../src/models/Expense.js"); assert.equal(await Expense.countDocuments({}), 0); assert.equal(await WalletTransaction.countDocuments({}), 0);
  });
  await t.test("direct repayments cannot overdraw or reuse a reference and derived lifecycle filters stay accurate", async () => {
    let row = await current(); assert.equal((await write(owner, `/advances/${row.id}/repay`, payment(20001, "TOO-LARGE"), { version: row.version })).status, 409);
    assert.equal((await write(owner, `/advances/${row.id}/repay`, payment(100, "ADV-1"), { version: row.version })).status, 409);
    const list = await api("GET", "/advances?status=disbursed"); assert.equal(list.status, 200, JSON.stringify(list.json)); assert.equal(list.json.data.metrics.remainingAmountPaise, 20000); assert.equal(list.json.data.advances.length, 1);
    const otherRequest = await approve(await createRequest({ requestedAmountPaise: 1000, recoveryType: "one_time", scheduledRecoveryPaise: undefined }));
    const paid = await write(owner, `/advances/${otherRequest.id}/disburse`, payment(1000, "SECOND-DISBURSE"), { version: otherRequest.version }); assert.equal(paid.status, 200, JSON.stringify(paid.json));
    const fresh = await Advance.findById(otherRequest.id), identity = key(), repaid = await write(owner, `/advances/${fresh.id}/repay`, payment(1000, "SECOND-REPAY"), { version: fresh.version, identity }); assert.equal(repaid.status, 200, JSON.stringify(repaid.json));
    assert.equal((await write(owner, `/advances/${fresh.id}/repay`, payment(1000, "SECOND-REPAY"), { version: fresh.version, identity })).json.data.operation.duplicate, true);
    assert.equal((await api("GET", `/advances/${fresh.id}`)).json.data.advance.lifecycle, "fully_recovered");
  });
  let settings, salary, day;
  async function fixture(Model, fields, target = null, actor = owner, permission = P.payroll.calculate) {
    const scope = (await resolveHrActor(actor.user.id)).scope, id = target?._id || new ctx.mongoose.Types.ObjectId();
    await executeHrOperation({ scope, commandNamespace: "advance.fixture", idempotencyKey: key(), payload: { id: String(id) }, expectedVersion: target?.version || 0, requiredPermissions: [permission], ...(target && { target: { Model, id } }), audit: { entityType: Model.modelName, entityId: id, action: "advance.fixture", changedFields: ["advance"] }, execute: async ({ resource, session }) => { const row = resource || new Model({ _id: id, createdBy: actor.user.id }); Object.assign(row, fields, { updatedBy: actor.user.id }); await row.save({ session }); return [{ entityType: Model.modelName, entityId: id }]; } });
    return Model.findById(id);
  }
  await t.test("monthly recovery plans use consent and the applicable installment without consuming debt", async () => {
    const missing = await api("GET", `/advances/recovery-preview?employeeId=${employeeId}&period=2026-01&availableNetPaise=10000`); assert.equal(missing.json.data.ready, false);
    const configuration = payrollPolicyFixture({ advanceRecovery: { maxNetPayBps: 10000, consentRequired: true, insufficientPay: "carry_forward" }, advancePaymentModes: [{ code: "cheque", label: "Company-approved cheque", reviewReference: "company mode fixture" }] });
    settings = await fixture(Settings, { revision: 1, effectiveFrom: "2026-01-01", configurationVersion: 2, configuration, changeReason: "Company policy" });
    await grant(P.advances.view, P.advances.approve, P.payrollSettings.edit, P.compensation.approve, P.payroll.approve, P.payroll.view, P.payroll.calculate);
    const approval = { status: "approved", approvedBy: reviewer.user.id, approvedAt: new Date(), approvalReference: "fixture" };
    settings = await fixture(Settings, approval, settings, reviewer, P.payrollSettings.edit);
    salary = await fixture(Salary, { employeeId, revision: 1, effectiveFrom: "2026-01-31", revisionReason: "Salary", components: [{ code: "BASIC", label: "Base", type: "earning", monthlyAmountPaise: 310000, proratable: true }] }); salary = await fixture(Salary, approval, salary, reviewer, P.compensation.approve);
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId, localDate: "2026-01-31", status: "present", expectedVersion: null }] })).status, 200); day = await Attendance.findOne({ employeeId, localDate: "2026-01-31" });
    const plan = await api("GET", `/advances/recovery-preview?employeeId=${employeeId}&period=2026-01&availableNetPaise=10000`); assert.equal(plan.status, 200, JSON.stringify(plan.json)); assert.equal(plan.json.data.totalRecoveryPaise, 5000);
    assert.equal((await api("GET", `/advances/${advance.id}`)).json.data.advance.remainingAmountPaise, 20000);
    payroll = await fixture(Payroll, { employeeId, payrollPeriod: "2026-01", timezone: "Asia/Kolkata", dueDate: "2026-02-05", employeeSnapshot: { employeeCode: "A01", fullName: "Advance employee", role: "Driver", department: "Operations", joiningDate: "2026-01-31", employmentType: "full_time" }, settingsId: settings._id, settingsRevision: 1, configurationSnapshot: configuration, calculationVersion: "fixture", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 31, eligibleDays: 1, presentDays: 1, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 10000, workedMinutes: 0, overtimeMinutes: 0, days: [{ attendanceId: day._id, localDate: day.localDate, version: day.version }] }, salaryComponents: [{ structureId: salary._id, code: "BASIC", label: "Base", type: "earning", monthlyAmountPaise: 310000, amountPaise: 10000, proratable: true, segmentFrom: "2026-01-31", segmentThrough: "2026-01-31", divisorUnitsBps: 310000, payableUnitsBps: 10000 }] });
    const applied = await write(owner, `/advances/payroll/${payroll.id}/recoveries`, {}, { version: payroll.version }); assert.equal(applied.status, 200, JSON.stringify(applied.json)); payroll = await Payroll.findById(payroll.id); assert.equal(payroll.recoveries[0].amountPaise, 5000);
    const salarySnapshot = payroll.salaryComponents.toObject(), another = await approve(await createRequest({ requestedAmountPaise: 1000, recoveryType: "direct_only", scheduledRecoveryPaise: undefined, recoveryStartPeriod: undefined, recoveryConsent: undefined }));
    assert.equal((await write(owner, `/advances/${another.id}/disburse`, payment(1000, "DRAFT-STALE-DISBURSE"), { version: another.version })).status, 200);
    const anotherFresh = await Advance.findById(another.id); assert.equal((await write(owner, `/advances/${another.id}/repay`, payment(1000, "DRAFT-STALE-REPAY"), { version: anotherFresh.version })).status, 200);
    payroll = await Payroll.findById(payroll.id); assert.equal(payroll.calculationInvalidation.reason, "advance_changed"); assert.deepEqual(payroll.salaryComponents.toObject(), salarySnapshot);
    await assert.rejects(fixture(Payroll, approval, payroll, reviewer, P.payroll.approve), /recalculate/);
    assert.equal((await write(owner, `/advances/payroll/${payroll.id}/recoveries`, {}, { version: payroll.version })).status, 200); payroll = await Payroll.findById(payroll.id); assert.equal(payroll.calculationInvalidation, undefined);
    await assert.rejects(fixture(Payroll, { ...approval, recoveries: [{ advanceId: advance._id, amountPaise: 6000 }] }, payroll, reviewer, P.payroll.approve), /applicable installment/);
    payroll = await fixture(Payroll, approval, payroll, reviewer, P.payroll.approve);
  });
  await t.test("other payment modes need effective company approval and approved unpaid requests can be cancelled", async () => {
    const meta = await api("GET", "/advances/meta?date=2026-01-31&q=Advance"); assert.ok(meta.json.data.paymentModes.some(mode => mode.code === "other:cheque")); assert.equal(meta.json.data.employees[0].id, employeeId);
    const row = await approve(await createRequest({ requestedAmountPaise: 1000, recoveryType: "direct_only", recoveryStartPeriod: undefined, scheduledRecoveryPaise: undefined, recoveryConsent: undefined, preferredPaymentMode: "other", preferredOtherModeCode: "cheque" }));
    const invalid = await write(owner, `/advances/${row.id}/disburse`, { ...payment(1000, "BAD-MODE"), method: "other", otherModeCode: "not_approved" }, { version: row.version }); assert.equal(invalid.status, 400);
    assert.equal((await write(owner, `/advances/${row.id}/disburse`, { ...payment(1000, "CHEQUE-1"), method: "other", otherModeCode: "cheque" }, { version: row.version })).status, 200);
    const fresh = await Advance.findById(row.id); assert.equal((await write(owner, `/advances/${row.id}/repay`, payment(1000, "CHEQUE-REPAY"), { version: fresh.version })).status, 200);
    const cancel = await approve(await createRequest()); assert.equal((await write(reviewer, `/advances/${cancel.id}/cancel`, { reason: "Unused approval" }, { version: cancel.version })).status, 200);
  });
  await t.test("approved recoveries reserve debt; posting and repayments never recover it twice", async () => {
    let row = await current(); assert.equal((await api("GET", `/advances/${row.id}`)).json.data.advance.reservedAmountPaise, 5000);
    assert.equal((await write(owner, `/advances/${row.id}/repay`, payment(16000, "RESERVED-FAIL"), { version: row.version })).status, 409);
    assert.equal((await write(owner, `/advances/${row.id}/repay`, payment(14000, "DIRECT-14000"), { version: row.version })).status, 200);
    payroll = await fixture(Payroll, { status: "posted", postedBy: owner.user.id, postedAt: new Date() }, payroll);
    const plan = await api("GET", `/advances/recovery-preview?employeeId=${employeeId}&period=2026-01&availableNetPaise=10000`); assert.equal(plan.json.data.totalRecoveryPaise, 0);
    assert.equal((await api("GET", `/advances/${row.id}`)).json.data.advance.remainingAmountPaise, 1000); row = await current();
    const contenders = await Promise.all([write(owner, `/advances/${row.id}/repay`, payment(1000, "LAST-A"), { version: row.version }), write(owner, `/advances/${row.id}/repay`, payment(1000, "LAST-B"), { version: row.version })]); assert.deepEqual(contenders.map(result => result.status).sort(), [200, 409]);
    assert.equal((await api("GET", `/advances/${row.id}`)).json.data.advance.lifecycle, "fully_recovered");
    const history = await api("GET", `/advances/${row.id}/history`); assert.equal(history.json.data.recoveries.length, 1); assert.equal(history.json.data.recoveries[0].amountPaise, 5000);
    const profile = await api("GET", `/employees/${employeeId}/profile-data?section=summary&period=2026-01`); assert.equal(profile.json.data.metrics.advanceOutstandingPaise, 0);
    await grant(); assert.equal((await staffApi("GET", "/advances")).status, 403);
  });
});
