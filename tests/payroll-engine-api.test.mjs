import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { payrollPolicyFixture } from "./helpers/payrollPolicyFixture.mjs";
import { attendanceDates } from "../shared/attendanceCalculations.mjs";
import { isScheduledDay } from "../shared/salaryCalculation.mjs";

test("payroll APIs calculate authoritative drafts, freeze approved evidence and settle original periods", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js"), { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs"), { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs"), { default: Role } = await import("../src/models/rolePermission.model.js");
  const models = await import("../src/models/employeeModels.js"), { EmployeePayroll: Payroll, EmployeePayrollSettings: Settings, EmployeeSalaryStructure: Salary, EmployeePayment: Payment, EmployeeAdvance: Advance, EmployeeAdjustment: Adjustment, EmployeeStatutoryAssessment: Assessment } = models;
  const { HR_ALL_INDEXES, HR_PAYROLL_ENGINE_INDEXES } = await import("../src/config/hrIndexes.js"), { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js"), { resolveHrActor } = await import("../src/services/hrAccess.service.js"), { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Payroll engine A" }), reviewer = await createUserAndLogin(ctx.base, { businessName: "Payroll engine A", role: "ADMIN" }), other = await createUserAndLogin(ctx.base, { businessName: "Payroll engine B" });
  async function company(actor) { return Company.create({ legalName: "Payroll fixture", displayName: "Payroll fixture", rbacBusinessName: (await User.findById(actor.user.id)).businessName, createdBy: actor.user.id, updatedBy: actor.user.id, legacyOwnership: { status: "verified", rootUserIds: [actor.user.id], verifiedBy: actor.user.id, verifiedAt: new Date(), reviewReference: "fixture" } }); }
  const a = await company(owner), b = await company(other);
  async function bind(actor, target, root) { const user = await User.findById(actor.user.id); return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id }); }
  await bind(owner, a, owner); const reviewerBinding = await bind(reviewer, a, owner); await bind(other, b, other);
  await Role.create({ businessName: "Payroll engine A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  const grant = (...keys) => Role.updateOne({ businessName: "Payroll engine A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } });
  for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  let sequence = 0; const key = () => `payroll-engine-fixture-${String(++sequence).padStart(12, "0")}`;
  const api = client(ctx.base, owner.token), staff = client(ctx.base, reviewer.token), foreign = client(ctx.base, other.token);
  async function write(actor, path, body, { identity = key(), version, method = "POST" } = {}) { const response = await fetch(`${ctx.base}${path}`, { method, headers: { Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json", "Idempotency-Key": identity, ...(version != null && { "If-Match": `"${version}"` }) }, body: JSON.stringify(body) }); return { status: response.status, json: await response.json() }; }
  async function fixture(Model, fields, target = null, actor = owner, permission = P.payroll.calculate) {
    const scope = (await resolveHrActor(actor.user.id)).scope, id = target?._id || new ctx.mongoose.Types.ObjectId();
    await executeHrOperation({ scope, commandNamespace: "payroll.fixture", idempotencyKey: key(), payload: { id: String(id) }, expectedVersion: target?.version || 0, requiredPermissions: [permission], ...(target && { target: { Model, id } }), audit: { entityType: Model.modelName, entityId: id, action: "payroll.fixture", changedFields: ["payroll"] }, execute: async ({ resource, session, operationId }) => { const row = resource || new Model({ _id: id, createdBy: actor.user.id }); Object.assign(row, fields, { updatedBy: actor.user.id, ...(Model === Payment && { operationId }) }); await row.save({ session }); return [{ entityType: Model.modelName, entityId: id }]; } }); return Model.findById(id).select(Model === Payroll ? "+calculationInputs" : "");
  }
  const approval = { status: "approved", approvedBy: reviewer.user.id, approvedAt: new Date(), approvalReference: "Independent fixture review" };
  const created = await write(owner, "/employees", { employeeCode: "PAY01", fullName: "Payroll employee", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2025-12-31" }); assert.equal(created.status, 201, JSON.stringify(created.json)); const employeeId = created.json.data.employee.id;
  let payroll, settings, salary;
  const config = payrollPolicyFixture({ holidayCalendar: [{ date: "2026-01-01", label: "Paid holiday fixture" }], deductionPolicy: { companyConfirmed: true, jurisdiction: "Synthetic jurisdiction", legalReviewReference: "Fixture legal review", wageBaseCodes: ["BASIC"], maxTotalDeductionBps: 5000, maxFineBps: 100, rules: [{ code: "AUTH", kind: "deduction", label: "Fixture deduction", legalBasis: "Fixture", authorizationReference: "Fixture", maxPerAdjustmentPaise: 100000, maxPerPeriodPaise: 100000 }] }, statutoryDeductions: { reviewStatus: "approved", reviewReference: "Synthetic review", companyConfirmed: true, obligations: ["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"].map(code => ({ code, applicable: ["PF", "TDS"].includes(code) })), rules: [{ code: "PF", method: "fixed_monthly", amountPaise: 3100, proratable: true, versionReference: "Synthetic fixed contribution" }, { code: "TDS", method: "external_reviewed", versionReference: "Synthetic external tax review" }] } });
  async function assess(period, amountPaise) { const created = await write(owner, "/payroll/statutory-assessments", { employeeId, period, code: "TDS", amountPaise, ruleVersionReference: "Synthetic external tax review", reason: "Externally reviewed monthly amount", evidenceReference: "Synthetic assessment evidence" }); assert.equal(created.status, 200, JSON.stringify(created.json)); return Assessment.findById(created.json.data.operation.resources[0].entityId); }
  async function approveAssessment(row) { const result = await write(reviewer, `/payroll/statutory-assessments/${row.id}/approve`, { approvalReference: "Separate monthly review" }, { version: row.version }); assert.equal(result.status, 200, JSON.stringify(result.json)); return Assessment.findById(row.id); }
  async function award(type, amountPaise, extra = {}, employee = employeeId) { const result = await write(owner, "/employee-adjustments", { employeeId: employee, adjustmentType: type, amountPaise, payrollPeriod: "2026-01", adjustmentDate: "2026-01-31", reason: "Reviewed award/deduction", evidenceReference: "Fixture evidence", policyReference: "synthetic-test-policy", ...extra }); assert.equal(result.status, 200, JSON.stringify(result.json)); let row = await Adjustment.findById(result.json.data.operation.resources[0].entityId); const approved = await write(reviewer, `/employee-adjustments/${row.id}/approve`, { approvalReference: "Separate review" }, { version: row.version }); assert.equal(approved.status, 200, JSON.stringify(approved.json)); return Adjustment.findById(row.id); }
  const auth = { policyCode: "AUTH", authorizationReference: "Individual review", employeeNoticeReference: "Notice", employeeResponseReference: "Response", lawfulConfirmed: true };
  await t.test("preview and draft APIs require exact RBAC grants and reject amount/selector injection", async () => {
    assert.equal((await client(ctx.base)("GET", "/payroll")).status, 401); assert.equal((await staff("GET", "/payroll")).status, 403); await grant(P.payroll.view); assert.equal((await staff("GET", "/payroll")).status, 200);
    assert.equal((await staff("GET", `/payroll/preview?employeeId=${employeeId}&period=2026-01`)).status, 403); assert.equal((await api("GET", "/payroll?company=other")).status, 400);
    assert.equal((await write(owner, "/payroll/drafts", { employeeId, period: "2026-01", netPayablePaise: 1 })).status, 400);
    const missing = await api("GET", `/payroll/preview?employeeId=${employeeId}&period=2026-01`); assert.equal(missing.status, 200, JSON.stringify(missing.json)); assert.equal(missing.json.data.calculation.ready, false);
    assert.equal((await foreign("GET", `/payroll/preview?employeeId=${employeeId}&period=2026-01`)).status, 200);
    const index = HR_PAYROLL_ENGINE_INDEXES[0]; await ctx.mongoose.connection.db.collection(index.collection).dropIndex(index.name); assert.equal((await write(owner, "/payroll/drafts", { employeeId, period: "2026-01" })).status, 503); const { collection, key: indexKey, ...options } = index; await ctx.mongoose.connection.db.collection(collection).createIndex(indexKey, options);
  });
  await t.test("approved salary, statutory evidence, adjustments and disbursements feed a single preview", async () => {
    await grant(P.payroll.view, P.payroll.approve, P.payrollSettings.edit, P.compensation.approve, P.payrollAdjustments.view, P.payrollAdjustments.approve, P.advances.view, P.advances.approve);
    settings = await fixture(Settings, { revision: 1, effectiveFrom: "2025-12-01", configurationVersion: 2, configuration: config, changeReason: "Synthetic reviewed policy" }); settings = await fixture(Settings, approval, settings, reviewer, P.payrollSettings.edit);
    salary = await fixture(Salary, { employeeId, revision: 1, effectiveFrom: "2025-12-31", contractVersion: 2, revisionReason: "Synthetic salary", paymentCycle: "company", overtimeEligible: true, applicableStatutoryCodes: ["PF", "TDS"], components: [{ code: "BASIC", label: "Base", category: "base", type: "earning", monthlyAmountPaise: 310000, proratable: true }] }); salary = await fixture(Salary, approval, salary, reviewer, P.compensation.approve);
    const entries = attendanceDates("2026-01-01", "2026-01-31").filter(date => isScheduledDay(date, config)).map(localDate => ({ employeeId, localDate, status: "present", expectedVersion: null }));
    for (let offset = 0; offset < entries.length; offset += 25) { const marked = await write(owner, "/attendance/mark", { approve: true, entries: entries.slice(offset, offset + 25) }); assert.equal(marked.status, 200, JSON.stringify(marked.json)); }
    await award("performance_incentive", 10000); await award("attendance_bonus", 2000); await award("overtime", 1500); await award("authorized_deduction", 5000, { deductionAuthorization: auth });
    for (const [index, amount, type, installment] of [[1, 20000, "installment", 5000], [2, 10000, "one_time", null]]) {
      const result = await write(owner, "/advances", { employeeId, requestedAmountPaise: amount, requestedOn: "2026-01-01", reason: "Approved loan", preferredPaymentMode: "cash", recoveryType: type, recoveryStartPeriod: "2026-01", ...(installment && { scheduledRecoveryPaise: installment }), recoveryPriority: index, recoveryConsent: { confirmed: true, reference: "Employee consent" } }); assert.equal(result.status, 200, JSON.stringify(result.json)); let row = await Advance.findById(result.json.data.operation.resources[0].entityId);
      assert.equal((await write(reviewer, `/advances/${row.id}/approve`, { approvedAmountPaise: amount, approvalReference: "Separate loan review" }, { version: row.version })).status, 200); row = await Advance.findById(row.id);
      assert.equal((await write(owner, `/advances/${row.id}/disburse`, { amountPaise: amount, paidOn: "2026-01-01", method: "cash", transactionReference: `PAY-ADV-${index}`, reviewReference: "Cash completed" }, { version: row.version })).status, 200);
    }
    const identity = key(), result = await write(owner, "/payroll/drafts", { employeeId, period: "2026-01" }, { identity }); assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal((await write(owner, "/payroll/drafts", { employeeId, period: "2026-01" }, { identity })).json.data.operation.duplicate, true);
    payroll = await Payroll.findById(result.json.data.operation.resources[0].entityId).select("+calculationInputs"); assert.equal(payroll.calculationState, "review_required"); assert.equal(payroll.calculationSourceReady, false);
    const assessment = await assess("2026-01", 12345); assert.equal((await write(owner, `/payroll/statutory-assessments/${assessment.id}/approve`, { approvalReference: "Self" }, { version: assessment.version })).status, 403);
    await approveAssessment(assessment); payroll = await Payroll.findById(payroll.id).select("+calculationInputs"); assert.equal(payroll.calculationState, "ready", payroll.calculationErrors.join(" ")); assert.equal(payroll.netPayablePaise, 288055);
    const preview = await api("GET", `/payroll/preview?employeeId=${employeeId}&period=2026-01`); assert.equal(preview.json.data.calculation.totals.netPayablePaise, payroll.netPayablePaise); assert.equal(preview.json.data.calculation.recoveries.length, 2);
    assert.doesNotMatch(JSON.stringify(preview.json), /bankDetails|dateOfBirth|storageKey|calculationInputs/);
  });
  await t.test("source corrections refresh drafts atomically and approval rejects tampered or stale calculation evidence", async () => {
    const day = await models.EmployeeAttendance.findOne({ employeeId, localDate: "2026-01-02" });
    const before = payroll.version; const changed = await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId, localDate: "2026-01-02", status: "absent", expectedVersion: day.version, correctionReason: "Reviewed correction" }] }); assert.equal(changed.status, 200, JSON.stringify(changed.json));
    payroll = await Payroll.findById(payroll.id).select("+calculationInputs"); assert.ok(payroll.version > before); assert.equal(payroll.calculationState, "ready"); assert.equal(payroll.netPayablePaise, 278055); assert.equal(payroll.calculationInvalidation, undefined);
    const wrong = payroll.salaryComponents.map(row => row.toObject()); wrong[0].amountPaise += 100;
    await assert.rejects(fixture(Payroll, { salaryComponents: wrong }, payroll), /authoritative calculation/);
    await assert.rejects(fixture(Payroll, { ...approval, sourceHash: "a".repeat(64) }, payroll, reviewer, P.payroll.approve), /source snapshot/);
    assert.equal((await foreign("GET", `/payroll/${payroll.id}`)).status, 200); const read = await staff("GET", `/payroll/${payroll.id}`); assert.equal(read.status, 200); assert.equal(read.json.data.payroll.settlement, undefined);
    const { default: Audit } = await import("../src/models/employeeAuditLog.model.js"); assert.ok(await Audit.countDocuments({ entityId: payroll._id, action: "payroll.autoRecalculate" }));
    payroll = await fixture(Payroll, approval, payroll, reviewer, P.payroll.approve); payroll = await fixture(Payroll, { status: "posted", postedBy: owner.user.id, postedAt: new Date() }, payroll);
    const frozen = await api("GET", `/payroll/preview?employeeId=${employeeId}&period=2026-01`); assert.equal(frozen.json.data.finalized, true); assert.equal(frozen.json.data.payroll.totals.netPayablePaise, 278055);
  });
  await t.test("excess deductions persist as a blocked review draft and a controlled correction recalculates it", async () => {
    const created = await write(owner, "/employees", { employeeCode: "PAY02", fullName: "Review employee", mobileNumber: "9876543211", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-01-31" }); assert.equal(created.status, 201, JSON.stringify(created.json)); const reviewedEmployee = created.json.data.employee.id;
    let lowSalary = await fixture(Salary, { employeeId: reviewedEmployee, revision: 1, effectiveFrom: "2026-01-31", contractVersion: 2, revisionReason: "Reviewed part-month fixture", paymentCycle: "company", overtimeEligible: false, applicableStatutoryCodes: [], components: [{ code: "BASIC", label: "Base", category: "base", type: "earning", monthlyAmountPaise: 31000, proratable: true }] }); lowSalary = await fixture(Salary, approval, lowSalary, reviewer, P.compensation.approve);
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId: reviewedEmployee, localDate: "2026-01-31", status: "present", expectedVersion: null }] })).status, 200);
    const deduction = await award("authorized_deduction", 2000, { deductionAuthorization: auth }, reviewedEmployee);
    const draft = await write(owner, "/payroll/drafts", { employeeId: reviewedEmployee, period: "2026-01" }); assert.equal(draft.status, 200, JSON.stringify(draft.json)); let row = await Payroll.findById(draft.json.data.operation.resources[0].entityId).select("+calculationInputs");
    assert.equal(row.calculationState, "review_required"); assert.equal(row.netPayablePaise, -1000); assert.equal(row.adjustments[0].amountPaise, 2000);
    const visible = await api("GET", `/payroll/${row.id}`); assert.equal(visible.json.data.payroll.deductionDeficitPaise, 1000); assert.equal(visible.json.data.payroll.disbursementAmountPaise, 0);
    await assert.rejects(fixture(Payroll, approval, row, reviewer, P.payroll.approve), /review-required|review|stale/i);
    assert.equal((await write(reviewer, `/employee-adjustments/${deduction.id}/withdraw`, { reason: "Controlled reviewed correction", authorizationReference: "Correction authority" }, { version: deduction.version })).status, 200); row = await Payroll.findById(row.id).select("+calculationInputs"); assert.equal(row.calculationState, "ready"); assert.equal(row.netPayablePaise, 1000);
  });
  await t.test("partial salary payments and prior dues stay on their original payroll; overpayments never offset another period", async () => {
    const payment = (target, amount, ref) => fixture(Payment, { employeeId, payrollId: target._id, kind: "salary", amountPaise: amount, paidAt: new Date(), method: "cash", cashMovement: { source: "manual_voucher", reference: ref }, confirmedBy: owner.user.id, confirmedAt: new Date(), reviewReference: "Completed voucher" }, null, owner, P.employeePayments.confirm);
    await payment(payroll, 50000, "PAY-PARTIAL-1"); await assert.rejects(payment(payroll, 999999, "OVERPAY-REJECT"), /exceeds/);
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId, localDate: "2025-12-31", status: "present", expectedVersion: null }] })).status, 200); await approveAssessment(await assess("2025-12", 0));
    const draft = await write(owner, "/payroll/drafts", { employeeId, period: "2025-12" }); assert.equal(draft.status, 200, JSON.stringify(draft.json)); let prior = await Payroll.findById(draft.json.data.operation.resources[0].entityId).select("+calculationInputs"); assert.equal(prior.netPayablePaise, 9900); prior = await fixture(Payroll, approval, prior, reviewer, P.payroll.approve); prior = await fixture(Payroll, { status: "posted", postedBy: owner.user.id, postedAt: new Date() }, prior);
    let due = await api("GET", `/payroll/outstanding?employeeId=${employeeId}`); assert.equal(due.json.data.totalOutstandingSalaryPaise, 237955); assert.equal(due.json.data.periods.length, 2);
    // Disposable-DB import fixture: verify visibility of a pre-existing excess
    // payment. Application writes above correctly refuse creating one.
    await Payment.collection.insertOne({ company: a._id, employeeId: new ctx.mongoose.Types.ObjectId(employeeId), payrollId: prior._id, kind: "salary", amountPaise: 20000, confirmedBy: owner.user.id, confirmedAt: new Date(), paidAt: new Date() });
    due = await api("GET", `/payroll/outstanding?employeeId=${employeeId}`); assert.equal(due.json.data.totalOutstandingSalaryPaise, 228055); assert.equal(due.json.data.totalOverpaymentPaise, 10100);
    const january = due.json.data.periods.find(row => row.period === "2026-01"); assert.equal(january.outstandingBalancePaise, 228055); assert.equal(january.paidAmountPaise, 50000); const december = due.json.data.periods.find(row => row.period === "2025-12"); assert.equal(december.overpaymentAmountPaise, 10100); assert.equal(december.outstandingBalancePaise, 0);
    const unchanged = await api("GET", `/payroll/${payroll.id}/breakdown`); assert.equal(unchanged.json.data.payroll.totals.netPayablePaise, 278055); assert.equal(unchanged.json.data.payroll.settlement.outstandingBalancePaise, 228055);
    await grant(); assert.equal((await staff("GET", "/payroll")).status, 403);
  });
  let february = [], secondEmployee;
  const payrollRow = id => Payroll.findById(id).select("+calculationInputs");
  await t.test("monthly generation is scoped, atomic and duplicate-safe and incomplete evidence cannot be submitted", async () => {
    await Binding.updateOne({ _id: reviewerBinding._id }, { $set: { active: true } });
    await grant(P.payroll.view, P.payroll.approve, P.payrollAdjustments.view, P.payrollAdjustments.approve, P.employeePayments.view);
    secondEmployee = await models.Employee.findOne({ employeeCode: "PAY02" });
    assert.equal((await staff("POST", "/payroll/generate", { period: "2026-02", employeeIds: [employeeId] })).status, 403);
    assert.equal((await api("GET", "/payroll/monthly?period=2026-02&company=foreign")).status, 400);
    const before = await Payroll.countDocuments({ payrollPeriod: "2026-02" });
    assert.equal((await write(owner, "/payroll/generate", { period: "2026-02", employeeIds: [employeeId, String(new ctx.mongoose.Types.ObjectId())] })).status, 404);
    assert.equal(await Payroll.countDocuments({ payrollPeriod: "2026-02" }), before);
    const identity = key(), body = { period: "2026-02", employeeIds: [employeeId, secondEmployee.id] };
    const created = await write(owner, "/payroll/generate", body, { identity }); assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal((await write(owner, "/payroll/generate", body, { identity })).json.data.operation.duplicate, true);
    assert.equal((await write(owner, "/payroll/generate", body)).status, 200); assert.equal(await Payroll.countDocuments({ payrollPeriod: "2026-02" }), 2);
    february = await Payroll.find({ payrollPeriod: "2026-02" }).select("+calculationInputs").sort({ employeeId: 1 });
    assert.equal((await write(owner, `/payroll/${february[0].id}/submit`, {}, { version: february[0].version })).status, 409);
    const month = await api("GET", "/payroll/monthly?period=2026-02&limit=1"); assert.equal(month.status, 200, JSON.stringify(month.json)); assert.equal(month.json.data.summary.totalEmployees, 2); assert.equal(month.json.data.pagination.total, 2); assert.equal(month.json.data.summary.reviewRequired, 2);
    const entries = [employeeId, secondEmployee.id].flatMap(employeeId => attendanceDates("2026-02-01", "2026-02-28").filter(date => isScheduledDay(date, config)).map(localDate => ({ employeeId, localDate, status: "present", expectedVersion: null })));
    for (let index = 0; index < entries.length; index += 25) assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: entries.slice(index, index + 25) })).status, 200);
    await approveAssessment(await assess("2026-02", 0));
    february = await Payroll.find({ payrollPeriod: "2026-02" }).select("+calculationInputs").sort({ employeeId: 1 });
    for (const row of february) { assert.equal(row.calculationState, "ready", row.calculationErrors.join(" ")); assert.equal((await write(owner, `/payroll/${row.id}/submit`, {}, { version: row.version })).status, 200); }
  });
  await t.test("pending source changes require resubmission and competing bulk approvals reserve each recovery exactly once", async () => {
    let row = await Payroll.findOne({ employeeId: secondEmployee._id, payrollPeriod: "2026-02" }).select("+calculationInputs");
    const day = await models.EmployeeAttendance.findOne({ employeeId: secondEmployee._id, localDate: "2026-02-02" });
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId: secondEmployee.id, localDate: day.localDate, status: "half_day", expectedVersion: day.version, correctionReason: "Reviewed correction before approval" }] })).status, 200);
    row = await payrollRow(row.id); assert.equal(row.reviewState, "draft"); assert.equal(row.submittedBy, undefined);
    assert.equal((await write(reviewer, `/payroll/${row.id}/approve`, { approvalReference: "Stale pending evidence" }, { version: row.version })).status, 409);
    assert.equal((await write(owner, `/payroll/${row.id}/submit`, {}, { version: row.version })).status, 200);
    february = await Payroll.find({ payrollPeriod: "2026-02" }).select("+calculationInputs").sort({ employeeId: 1 });
    const body = { payrolls: february.map(row => ({ id: row.id, version: row.version })), approvalReference: "Independent batch review" };
    assert.equal((await write(owner, "/payroll/bulk-approve", body)).status, 403);
    const stale = structuredClone(body); stale.payrolls[1].version--;
    assert.equal((await write(reviewer, "/payroll/bulk-approve", stale)).status, 409); assert.equal(await Payroll.countDocuments({ payrollPeriod: "2026-02", status: "approved" }), 0);
    const attempts = await Promise.all([write(reviewer, "/payroll/bulk-approve", body), write(reviewer, "/payroll/bulk-approve", body)]); assert.deepEqual(attempts.map(row => row.status).sort(), [200, 409], JSON.stringify(attempts));
    const main = await Payroll.findOne({ employeeId, payrollPeriod: "2026-02" }).select("+calculationInputs"); assert.equal(main.status, "approved"); assert.equal(main.recoveries.length, 1); assert.equal(main.recoveries[0].amountPaise, 5000);
    const facts = await (await import("../src/services/advanceBalances.service.js")).advanceFacts((await resolveHrActor(owner.user.id)).scope, main.recoveries.map(row => row.advanceId), { period: "2026-02" }); assert.equal(facts.get(String(main.recoveries[0].advanceId)).reservedAmountPaise, 5000);
    assert.equal((await write(owner, `/payroll/${main.id}/recalculate`, {}, { version: main.version })).status, 409);
    const month = await api("GET", "/payroll/monthly?period=2026-02&limit=1"); assert.equal(month.status, 200, JSON.stringify(month.json)); assert.equal(month.json.data.summary.includedPayrolls, 2); assert.equal(month.json.data.summary.totalDuePaise, main.netPayablePaise + (await payrollRow(row.id)).netPayablePaise); assert.equal(month.json.data.summary.advanceRecoveryPaise, 5000);
  });
  await t.test("payment controls use the immutable ledger and slips and corrections preserve the approved calculation", async () => {
    let main = await Payroll.findOne({ employeeId, payrollPeriod: "2026-02" }).select("+calculationInputs"); const frozenHash = main.sourceHash, frozenNet = main.netPayablePaise;
    const paid = { amountPaise: 100, paidOn: "2026-02-28", method: "bank_transfer", transactionReference: "P11-PART-1", reviewReference: "Reviewed completed bank transfer" };
    assert.equal((await write(owner, `/payroll/${main.id}/payments`, paid, { version: main.version })).status, 409);
    assert.equal((await write(owner, `/payroll/${main.id}/post`, {}, { version: main.version })).status, 200); main = await payrollRow(main.id);
    assert.equal((await write(reviewer, `/payroll/${main.id}/payments`, paid, { version: main.version })).status, 403);
    const identity = key(), first = await write(owner, `/payroll/${main.id}/payments`, paid, { version: main.version, identity }); assert.equal(first.status, 200, JSON.stringify(first.json)); assert.equal((await write(owner, `/payroll/${main.id}/payments`, paid, { version: main.version, identity })).json.data.operation.duplicate, true);
    const paymentId = first.json.data.operation.resources.find(row => row.entityType === "EmployeePayment").entityId;
    let detail = await api("GET", `/payroll/${main.id}`); assert.equal(detail.json.data.payroll.lifecycle, "partially_paid"); assert.equal(detail.json.data.payroll.settlement.outstandingBalancePaise, frozenNet - 100); main = await payrollRow(main.id);
    assert.equal((await write(owner, `/payroll/${main.id}/payments`, { ...paid, amountPaise: frozenNet, transactionReference: "P11-EXCESS" }, { version: main.version })).status, 409);
    const rest = { ...paid, amountPaise: frozenNet - 100, transactionReference: "P11-REST" }; assert.equal((await write(owner, `/payroll/${main.id}/payments`, rest, { version: main.version })).status, 200);
    detail = await api("GET", `/payroll/${main.id}`); assert.equal(detail.json.data.payroll.lifecycle, "paid"); main = await payrollRow(main.id);
    assert.equal((await write(owner, `/payroll/${main.id}/cancel`, { reason: "Cannot remove paid liability" }, { version: main.version })).status, 409);
    assert.equal((await write(owner, `/payroll/${main.id}/payments/${paymentId}/reverse`, { ...paid, transactionReference: "P11-REFUND" }, { version: main.version })).status, 200); main = await payrollRow(main.id);
    assert.equal(main.sourceHash, frozenHash); assert.equal(main.netPayablePaise, frozenNet);
    const slip = await api("GET", `/payroll/${main.id}/salary-slip`); assert.equal(slip.status, 200, JSON.stringify(slip.json)); assert.equal(slip.json.data.payroll.totals.netPayablePaise, frozenNet); assert.equal(slip.json.data.payroll.settlement.outstandingBalancePaise, 100);
    assert.equal((await staff("GET", `/payroll/${main.id}/salary-slip`)).status, 403);
    const correction = { employeeId, adjustmentType: "other_bonus", amountPaise: 123, payrollPeriod: "2026-03", adjustmentDate: "2026-03-01", reason: "Reviewed salary correction", evidenceReference: "Correction evidence", policyReference: "synthetic-test-policy" };
    assert.equal((await write(owner, `/payroll/${main.id}/corrections`, { ...correction, payrollPeriod: "2026-02" })).status, 409);
    const corrected = await write(owner, `/payroll/${main.id}/corrections`, correction); assert.equal(corrected.status, 200, JSON.stringify(corrected.json)); const adjustment = await Adjustment.findById(corrected.json.data.operation.resources[0].entityId); assert.equal(String(adjustment.correctsPayrollId), main.id); assert.equal(adjustment.approvalStatus, "pending");
    const history = await api("GET", `/payroll/${main.id}/history`); assert.equal(history.json.data.corrections.length, 1); assert.ok(history.json.data.events.some(row => row.action === "payroll.correctionRequested"));
    const second = await Payroll.findOne({ employeeId: secondEmployee._id, payrollPeriod: "2026-02" }).select("+calculationInputs"); assert.equal((await write(owner, `/payroll/${second.id}/cancel`, { reason: "Reviewed unpaid cancellation" }, { version: second.version })).status, 200); assert.equal((await payrollRow(second.id)).status, "voided");
    await grant(P.payroll.view); const limited = await staff("GET", "/payroll/monthly?period=2026-02"); assert.equal(limited.status, 200); assert.equal(limited.json.data.summary.totalPaidPaise, undefined); assert.ok(limited.json.data.payrolls.every(row => row.settlement === undefined)); assert.equal((await foreign("GET", `/payroll/${main.id}/salary-slip`)).status, 200);
  });
});
