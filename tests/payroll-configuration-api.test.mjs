import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { payrollPolicyFixture, salaryFixture } from "./helpers/payrollPolicyFixture.mjs";

test("salary and payroll settings APIs enforce reviewed, versioned company history", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js");
  const { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs");
  const { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs");
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const { EmployeeSalaryStructure: Salary, EmployeePayrollSettings: Settings, EmployeePayroll: Payroll, EmployeeAuditLog: Audit } = await import("../src/models/employeeModels.js");
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js");
  const { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const { resolveHrActor } = await import("../src/services/hrAccess.service.js");
  const { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Payroll A" }), foreignOwner = await createUserAndLogin(ctx.base, { businessName: "Payroll B" }), reviewer = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Payroll A" });
  async function company(actor) { return Company.create({ legalName: "Fixture", displayName: "Fixture", rbacBusinessName: (await User.findById(actor.user.id)).businessName, createdBy: actor.user.id, updatedBy: actor.user.id, legacyOwnership: { status: "verified", rootUserIds: [actor.user.id], verifiedBy: actor.user.id, verifiedAt: new Date(), reviewReference: "fixture" } }); }
  const a = await company(owner), b = await company(foreignOwner);
  async function bind(actor, company, root) { const user = await User.findById(actor.user.id); return Binding.create({ company: company._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id }); }
  await bind(owner, a, owner); await bind(foreignOwner, b, foreignOwner); const reviewerBinding = await bind(reviewer, a, owner);
  await Policy.create({ businessName: "Payroll A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  async function grant(...keys) { await Policy.updateOne({ businessName: "Payroll A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } }); }
  for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  const api = client(ctx.base, owner.token), foreign = client(ctx.base, foreignOwner.token), reviewApi = client(ctx.base, reviewer.token);
  let sequence = 0; const key = () => `payroll-policy-${String(++sequence).padStart(12, "0")}`;
  async function write(actor, path, body, { version, identity = key(), method = "POST" } = {}) { const response = await fetch(`${ctx.base}${path}`, { method, headers: { Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json", "Idempotency-Key": identity, ...(version != null && { "If-Match": `"${version}"` }) }, body: JSON.stringify(body) }); return { status: response.status, json: await response.json() }; }
  const created = await write(owner, "/employees", { employeeCode: "P01", fullName: "Payroll employee", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-11-30" }); assert.equal(created.status, 201, JSON.stringify(created.json));
  const employeeId = created.json.data.employee.id, salaryPath = `/employees/${employeeId}/salary-structures`;
  const settingsBody = { effectiveFrom: "2026-11-01", changeReason: "Company reviewed configuration", configuration: payrollPolicyFixture() };
  const salaryBody = { effectiveFrom: "2026-11-30", revisionReason: "Initial salary", components: salaryFixture().components, paymentCycle: "company", overtimeEligible: false, applicableStatutoryCodes: [] };
  let settings, salary;
  await t.test("read and write permissions stay independent and scope cannot be selected by a caller", async () => {
    assert.equal((await client(ctx.base)("GET", "/payroll-settings")).status, 401);
    assert.equal((await reviewApi("GET", "/payroll-settings")).status, 403);
    await grant(P.payrollSettings.view);
    assert.equal((await reviewApi("GET", "/payroll-settings")).status, 200);
    assert.equal((await write(reviewer, "/payroll-settings", settingsBody)).status, 403);
    assert.equal((await api("GET", "/payroll-settings?company=other")).status, 400);
    assert.equal((await foreign("GET", salaryPath)).status, 200);
    assert.equal((await api("GET", `${salaryPath}?limit=51`)).status, 400);
  });
  await t.test("company confirmation, exact types and complete settings are required", async () => {
    for (const change of [body => { body.configuration.statutoryDeductions.companyConfirmed = false; }, body => { body.configuration.salaryDivisor = { basis: "fixed" }; }, body => { body.configuration.halfDay.paidFractionBps = "5000"; }, body => { body.configuration.holidayCalendar = [{ date: "2026-02-30", label: "Invalid" }]; }, body => { body.company = String(b._id); }]) {
      const body = structuredClone(settingsBody); change(body); const result = await write(owner, "/payroll-settings", body); assert.equal(result.status, 400, JSON.stringify(result.json));
    }
    assert.equal(await Settings.countDocuments({}), 0);
  });
  await t.test("draft creation is idempotent, versioned and audited; a different reviewer approves", async () => {
    const identity = key(), result = await write(owner, "/payroll-settings", settingsBody, { identity }); assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal((await write(owner, "/payroll-settings", settingsBody, { identity })).json.data.operation.duplicate, true);
    settings = await Settings.findOne({ revision: 1 });
    assert.equal((await write(owner, `/payroll-settings/${settings.id}/approve`, { approvalReference: "self" }, { version: settings.version })).status, 403);
    assert.equal((await write(owner, "/payroll-settings", settingsBody)).status, 409);
    await grant(P.payrollSettings.view, P.payrollSettings.edit);
    assert.equal((await write(reviewer, `/payroll-settings/${settings.id}/approve`, { approvalReference: "missing payroll grant" }, { version: settings.version })).status, 403);
    await grant(P.payrollSettings.view, P.payrollSettings.edit, P.payroll.approve);
    const approved = await write(reviewer, `/payroll-settings/${settings.id}/approve`, { approvalReference: "company-confirmation" }, { version: settings.version }); assert.equal(approved.status, 200, JSON.stringify(approved.json));
    settings = await Settings.findById(settings.id);
    const history = await api("GET", "/payroll-settings"); assert.equal(history.headers.get("cache-control"), "private, no-store"); assert.equal(history.json.data.readiness.ready, true); assert.equal(history.json.data.effective.id, settings.id);
    assert.equal((await write(owner, `/payroll-settings/${settings.id}`, settingsBody, { version: settings.version, method: "PATCH" })).status, 409);
    assert.equal((await foreign("GET", "/payroll-settings")).json.data.items.length, 1);
    assert.equal(await Audit.countDocuments({ action: /^payrollSettings\./ }), 2);
  });
  await t.test("salary components, terms and approvals preserve employee-scoped history", async () => {
    const bad = { ...salaryBody, components: [{ ...salaryBody.components[0], monthlyAmountPaise: 0.1 }] }; assert.equal((await write(owner, salaryPath, bad)).status, 400);
    const result = await write(owner, salaryPath, salaryBody); assert.equal(result.status, 200, JSON.stringify(result.json)); salary = await Salary.findOne({ employeeId, revision: 1 });
    assert.equal((await write(owner, `${salaryPath}/${salary.id}/approve`, { approvalReference: "self" }, { version: salary.version })).status, 403);
    await grant(P.employees.view, P.compensation.view, P.compensation.approve);
    assert.equal((await write(reviewer, `${salaryPath}/${salary.id}`, salaryBody, { method: "PATCH", version: salary.version })).status, 403);
    assert.equal((await write(reviewer, `${salaryPath}/${salary.id}/approve`, { approvalReference: "salary approved" }, { version: salary.version })).status, 200);
    salary = await Salary.findById(salary.id);
    assert.equal((await write(owner, `${salaryPath}/${salary.id}`, salaryBody, { method: "PATCH", version: salary.version })).status, 409);
    const resultForeign = await write(foreignOwner, `${salaryPath}/${new ctx.mongoose.Types.ObjectId()}/reject`, { approvalReference: "wrong company" }, { version: salary.version }); assert.equal(resultForeign.status, 404);
    const profile = await api("GET", `/employees/${employeeId}`); assert.equal(profile.json.data.employee.salaryStructure, undefined); assert.doesNotMatch(JSON.stringify(profile.json), /monthlyAmountPaise|statutoryDeductions/);
  });
  await t.test("preview reads approved evidence without creating payroll or assuming missing days", async () => {
    const path = `/employees/${employeeId}/salary-preview?period=2026-11`;
    assert.equal((await reviewApi("GET", path)).status, 403);
    let result = await api("GET", path); assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.ready, false); assert.equal(result.json.data.missingDays, 1); assert.equal(result.json.data.grossAmountPaise, null);
    const marked = await write(owner, "/attendance/mark", { approve: true, entries: [{ employeeId, localDate: "2026-11-30", expectedVersion: null, status: "present" }] }); assert.equal(marked.status, 200, JSON.stringify(marked.json));
    result = await api("GET", path); assert.equal(result.json.data.ready, true); assert.equal(result.json.data.grossAmountPaise, 10333); assert.equal(await Payroll.countDocuments({}), 0);
    assert.equal((await api("GET", `/employees/${employeeId}/salary-preview?period=2026-13`)).status, 400);
  });
  await t.test("legacy salary drafts must be reviewed through the current fields before approval", async () => {
    const created = await write(owner, "/employees", { employeeCode: "LEGACY", fullName: "Legacy draft", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-11-30", salaryDraft: { monthlyAmountPaise: 100000, effectiveFrom: "2026-11-30", revisionReason: "Initial legacy shortcut" } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const legacy = await Salary.findOne({ employeeId: created.json.data.employee.id }), path = `/employees/${legacy.employeeId}/salary-structures/${legacy.id}`;
    assert.equal((await write(reviewer, `${path}/approve`, { approvalReference: "Missing review" }, { version: legacy.version })).status, 409);
    assert.equal((await write(owner, path, salaryBody, { method: "PATCH" })).status, 428);
    assert.equal((await write(owner, path, salaryBody, { method: "PATCH", version: legacy.version })).status, 200);
    const reviewed = await Salary.findById(legacy.id); assert.equal(reviewed.contractVersion, 2);
    assert.equal((await write(reviewer, `${path}/approve`, { approvalReference: "Current fields reviewed" }, { version: reviewed.version })).status, 200);
    const events = await api("GET", `/employees/${legacy.employeeId}/history`); assert.ok(events.json.data.events.some(event => event.action === "salary.approve"));
  });
  await t.test("rejected revision slots remain immutable and new revisions allocate the next number", async () => {
    const next = { ...salaryBody, effectiveFrom: "2026-12-01", revisionReason: "Rejected proposed increment" };
    await write(owner, salaryPath, next); let rejected = await Salary.findOne({ employeeId, revision: 2 });
    assert.equal((await write(reviewer, `${salaryPath}/${rejected.id}/reject`, { approvalReference: "Needs revision" }, { version: rejected.version })).status, 200);
    rejected = await Salary.findById(rejected.id);
    assert.equal((await write(owner, `${salaryPath}/${rejected.id}`, next, { method: "PATCH", version: rejected.version })).status, 409);
    const created = await write(owner, salaryPath, { ...next, revisionReason: "Reviewed increment" }); assert.equal(created.status, 200, JSON.stringify(created.json));
    let draft = await Salary.findOne({ employeeId, revision: 3 }); assert.equal(String(draft.supersedes), salary.id);
    assert.equal((await write(owner, `${salaryPath}/${draft.id}`, next, { method: "PATCH", version: draft.version + 1 })).status, 409);
    const approved = await write(reviewer, `${salaryPath}/${draft.id}/approve`, { approvalReference: "Reviewed increment" }, { version: draft.version }); assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal((await Salary.findById(salary.id)).components[0].monthlyAmountPaise, salaryBody.components[0].monthlyAmountPaise);
  });
  await t.test("a salary approval marks affected drafts stale and preserves their snapshots", async () => {
    const scope = (await resolveHrActor(owner.user.id)).scope, payrollId = new ctx.mongoose.Types.ObjectId();
    await executeHrOperation({ scope, commandNamespace: "salary.fixture", idempotencyKey: key(), payload: {}, expectedVersion: 0, requiredPermissions: [P.payroll.calculate], audit: { entityType: "EmployeePayroll", entityId: payrollId, action: "salary.fixture", changedFields: ["salaryStructure"] }, execute: async ({ session }) => {
      const { category, ...component } = salaryBody.components[0];
      const row = new Payroll({ _id: payrollId, employeeId, createdBy: owner.user.id, updatedBy: owner.user.id, payrollPeriod: "2027-01", timezone: "Asia/Kolkata", dueDate: "2027-02-05", employeeSnapshot: { employeeCode: "P01", fullName: "Payroll employee", role: "Driver", department: "Operations", joiningDate: "2026-11-30", employmentType: "full_time" }, settingsId: settings._id, settingsRevision: 1, configurationSnapshot: settings.configuration.toObject(), calculationVersion: "fixture", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 31, eligibleDays: 0, presentDays: 0, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 0, workedMinutes: 0, overtimeMinutes: 0, days: [] }, salaryComponents: [{ structureId: salary._id, ...component, amountPaise: 310000, segmentFrom: "2027-01-01", segmentThrough: "2027-01-31", divisorUnitsBps: 310000, payableUnitsBps: 310000 }] });
      await row.save({ session }); return [{ entityType: "EmployeePayroll", entityId: row._id }]; } });
    const before = await Payroll.findById(payrollId), create = await write(owner, salaryPath, { ...salaryBody, effectiveFrom: "2027-01-16", revisionReason: "Future increment" }); assert.equal(create.status, 200, JSON.stringify(create.json));
    const draft = await Salary.findOne({ employeeId, revision: 4 });
    assert.equal((await write(reviewer, `${salaryPath}/${draft.id}/approve`, { approvalReference: "Future increment approved" }, { version: draft.version })).status, 200);
    const after = await Payroll.findById(payrollId); assert.equal(after.calculationInvalidation.reason, "salary_changed"); assert.deepEqual(after.salaryComponents.toObject(), before.salaryComponents.toObject()); assert.ok(after.version > before.version);
    await grant(P.payrollSettings.view, P.payrollSettings.edit, P.payroll.approve);
    assert.equal((await write(owner, "/payroll-settings", { ...settingsBody, effectiveFrom: "2027-01-01", changeReason: "Future policy" })).status, 200);
    const policy = await Settings.findOne({ revision: 2 }); assert.equal((await write(reviewer, `/payroll-settings/${policy.id}/approve`, { approvalReference: "Future policy approved" }, { version: policy.version })).status, 200);
    assert.equal((await Payroll.findById(payrollId)).calculationInvalidation.reason, "settings_changed");
  });
  await t.test("company timezone mismatches and revoked company access cannot be approved", async () => {
    const body = { ...settingsBody, effectiveFrom: "2027-02-01", configuration: payrollPolicyFixture({ timezone: "UTC" }) }; await write(owner, "/payroll-settings", body);
    const draft = await Settings.findOne({ revision: 3 });
    assert.equal((await write(reviewer, `/payroll-settings/${draft.id}/approve`, { approvalReference: "wrong timezone" }, { version: draft.version })).status, 409);
    await grant(); assert.equal((await reviewApi("GET", "/payroll-settings")).status, 403);
  });
});
