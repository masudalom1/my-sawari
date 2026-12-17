import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("attendance APIs preserve company scope, correction history and payroll finality", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js");
  const { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs");
  const { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs");
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const { Employee, EmployeeAttendance: Attendance, EmployeeAttendanceRevision: Revision, EmployeePayroll: Payroll, EmployeePayrollSettings: Settings, EmployeeSalaryStructure: Salary, EmployeePayment: Payment } = await import("../src/models/employeeModels.js");
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js");
  const { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const { resolveHrActor } = await import("../src/services/hrAccess.service.js");
  const { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Attendance A" }), other = await createUserAndLogin(ctx.base, { businessName: "Attendance B" });
  const staff = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Attendance A" });
  async function company(actor) {
    return Company.create({ legalName: actor.user.businessName || (await User.findById(actor.user.id)).businessName, displayName: "Attendance fixture", rbacBusinessName: (await User.findById(actor.user.id)).businessName,
      createdBy: actor.user.id, updatedBy: actor.user.id, legacyOwnership: { status: "verified", rootUserIds: [actor.user.id], verifiedBy: actor.user.id, verifiedAt: new Date(), reviewReference: "fixture" } });
  }
  const a = await company(owner), b = await company(other);
  async function bind(actor, target, root) { const user = await User.findById(actor.user.id); return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 10000), verificationStatus: "verified", evidence: { method: "manual_review", reviewReference: "fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id }); }
  await bind(owner, a, owner); await bind(other, b, other); const staffBinding = await bind(staff, a, owner);
  await Policy.create({ businessName: "Attendance A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  async function grant(...keys) { await Policy.updateOne({ businessName: "Attendance A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } }); }
  for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  const api = client(ctx.base, owner.token), foreign = client(ctx.base, other.token), staffApi = client(ctx.base, staff.token);
  let sequence = 0; const key = () => `attendance-fixture-${String(++sequence).padStart(8, "0")}`;
  async function write(actor, path, body, identity = key()) { const response = await fetch(`${ctx.base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json", "Idempotency-Key": identity }, body: JSON.stringify(body) }); return { status: response.status, json: await response.json() }; }
  async function employee(code, extra = {}, actor = owner) { const result = await write(actor, "/employees", { employeeCode: code, fullName: `Employee ${code}`, mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-12-01", ...extra }); assert.equal(result.status, 201, JSON.stringify(result.json)); return result.json.data.employee.id; }
  const e1 = await employee("A01", { joiningDate: "2026-12-02", leavingDate: "2026-12-10" }), e2 = await employee("A02"), e3 = await employee("A03", { joiningDate: "2026-11-30", leavingDate: "2026-11-30" });
  const foreignId = await employee("B01", {}, other);
  const entry = (employeeId, localDate = "2026-12-02", extra = {}) => ({ employeeId, localDate, expectedVersion: null, status: "present", ...extra });
  async function current(employeeId, date) { return Attendance.findOne({ employeeId, localDate: date }); }

  await t.test("attendance grants are independent of private employee access and scope remains fresh", async () => {
    assert.equal((await client(ctx.base)("GET", "/attendance")).status, 401);
    assert.equal((await staffApi("GET", "/attendance")).status, 403);
    await grant(P.attendance.view);
    const result = await staffApi("GET", "/attendance?from=2026-12-01&to=2026-12-03"); assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.headers.get("cache-control"), "private, no-store"); assert.equal(result.json.data.employees.length, 3);
    assert.equal(result.json.data.employees.find(row => row.id === e1).days[0].status, "not_applicable");
    assert.equal(result.json.data.employees.find(row => row.id === e2).totals.absentDays, 0); assert.equal(result.json.data.employees.find(row => row.id === e2).totals.notMarkedDays, 3);
    assert.equal(result.json.data.employees[0].totals.payableAttendanceDays, null);
    assert.doesNotMatch(JSON.stringify(result.json), /dateOfBirth|bankDetails|salary|documents|currentAddress|mobileNumber/);
    assert.equal((await write(staff, "/attendance/mark", { entries: [entry(e1)] })).status, 403);
    assert.equal((await foreign("GET", `/attendance?employeeId=${e1}&from=2026-12-02&to=2026-12-02`)).json.data.employees.length, 1);
    for (const query of ["company=x", "from=2026-02-30", "from=2026-01-01&to=2026-12-31", "limit=51", "employeeId[$ne]=x"]) assert.equal((await api("GET", `/attendance?${query}`)).status, 400);
  });
  await t.test("marking supports optional clocks and is idempotent, versioned and approval protected", async () => {
    await grant(P.attendance.view, P.attendance.edit);
    const identity = key(), body = { entries: [entry(e1, "2026-12-02", { checkIn: "09:00", checkOut: "17:30", overtimeMinutes: 30, shift: "Day", remarks: "Initial mark" })] };
    const saved = await write(staff, "/attendance/mark", body, identity); assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const row = await current(e1, "2026-12-02"); assert.equal(row.workedMinutes, 510); assert.equal(row.intervals[0].checkIn.toISOString(), "2026-12-02T03:30:00.000Z"); assert.equal(row.approvalStatus, "pending");
    const replay = await write(staff, "/attendance/mark", body, identity); assert.equal(replay.json.data.operation.duplicate, true); assert.equal(await Revision.countDocuments({ attendanceId: row._id }), 1);
    assert.equal((await write(staff, "/attendance/mark", { ...body, approve: true })).status, 403);
    assert.equal((await write(staff, "/attendance/mark", { entries: [entry(e1, "2026-12-02", { expectedVersion: row.version, status: "absent" })] })).status, 400);
    const corrected = await write(staff, "/attendance/mark", { entries: [entry(e1, "2026-12-02", { expectedVersion: row.version, status: "half_day", correctionReason: "Correct recorded attendance" })] }); assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
    assert.equal((await write(staff, "/attendance/mark", { entries: [entry(e1, "2026-12-02", { expectedVersion: row.version, correctionReason: "Stale edit" })] })).status, 409);
    const fresh = await current(e1, "2026-12-02");
    await grant(P.attendance.view, P.attendance.edit, P.attendance.approve, P.employeeAudit.view);
    assert.equal((await write(staff, "/attendance/approve", { entries: [{ employeeId: e1, localDate: "2026-12-02", expectedVersion: fresh.version }] })).status, 200);
    const history = await staffApi("GET", `/attendance/${fresh._id}/history?limit=2`); assert.equal(history.status, 200); assert.equal(history.json.data.events.length, 2); assert.ok(history.json.data.next);
    assert.equal(history.json.data.events[0].after.approvalStatus, "approved"); assert.equal(history.json.data.events[1].correctionReason, "Correct recorded attendance");
    assert.equal((await foreign("GET", `/attendance/${fresh._id}/history`)).status, 200);
    const approved = await current(e1, "2026-12-02");
    await write(staff, "/attendance/mark", { entries: [entry(e1, "2026-12-02", { expectedVersion: approved.version, status: "not_marked", correctionReason: "Clear mistaken attendance" })] });
    assert.equal((await current(e1, "2026-12-02")).approvalStatus, "pending");
  });
  await t.test("batch failures roll back all writes and concurrent missing-day saves cannot duplicate", async () => {
    const before = await Revision.countDocuments({});
    const invalid = await write(owner, "/attendance/mark", { entries: [entry(e2, "2026-12-03"), entry(String(new ctx.mongoose.Types.ObjectId()), "2026-12-03")] }); assert.equal(invalid.status, 404);
    assert.equal(await current(e2, "2026-12-03"), null); assert.equal(await Revision.countDocuments({}), before);
    for (const date of ["2026-12-01", "2026-12-11"]) assert.equal((await write(owner, "/attendance/mark", { entries: [entry(e1, date)] })).status, 409);
    assert.equal((await write(owner, "/attendance/mark", { entries: [entry(e2), entry(e2)] })).status, 400);
    const results = await Promise.all([write(owner, "/attendance/mark", { entries: [entry(e2, "2026-12-03")] }), write(owner, "/attendance/mark", { entries: [entry(e2, "2026-12-03")] })]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.equal(await Attendance.countDocuments({ employeeId: e2, localDate: "2026-12-03" }), 1);
    const index = HR_ALL_INDEXES.find(index => index.name === "hr_shared_attendance_revision_history");
    await ctx.mongoose.connection.db.collection(index.collection).dropIndex(index.name);
    assert.equal((await write(owner, "/attendance/mark", { entries: [entry(e2, "2026-12-04")] })).status, 503);
    assert.equal(await current(e2, "2026-12-04"), null);
    await employee("A04", { joiningDate: "2027-01-01" }); // Existing employee CRUD remains available during the additive index rollout.
    const { collection, key: indexKey, ...options } = index; await ctx.mongoose.connection.db.collection(collection).createIndex(indexKey, options);
  });

  const configuration = { currency: "INR", timezone: "Asia/Kolkata", cycle: "monthly", paymentDue: { dayOfMonth: 5, monthOffset: 1, nonWorkingDayRule: "calendar_day" }, salaryDivisor: { basis: "calendar_days" }, weeklyOff: [0], paidLeave: { approvalRequired: true, paidTypes: ["annual"] }, halfDay: { paidFractionBps: 5000, remainingTreatment: "unpaid" }, unpaidAbsence: "prorate_once", joiningLeavingProration: "inclusive_approved_dates", incentiveApproval: { required: true, policyReference: "fixture" }, lawfulDeductionApproval: { required: true, policyReference: "fixture" }, advanceRecoveryPriority: "oldest_disbursement", statutoryDeductions: { reviewStatus: "approved", reviewReference: "fixture", rules: [] }, approvalWorkflow: { separateApprover: true, preventSelfApproval: true } };
  async function fixture(Model, fields, target = null, actor = owner, permission = P.attendance.edit) {
    const scope = (await resolveHrActor(actor.user.id)).scope, entityId = target?._id || new ctx.mongoose.Types.ObjectId();
    await executeHrOperation({ scope, commandNamespace: "attendance.fixture", idempotencyKey: key(), payload: { id: String(entityId) }, expectedVersion: target?.version || 0, requiredPermissions: [permission], ...(target && { target: { Model, id: entityId } }), audit: { entityType: Model.modelName, entityId, action: "fixture.attendance", changedFields: ["attendance"] },
      execute: async ({ resource, session, operationId }) => { const row = resource || new Model({ createdBy: actor.user.id, _id: entityId }); Object.assign(row, fields, { updatedBy: actor.user.id }, Model === Payment ? { operationId } : {}); await row.save({ session }); return [{ entityType: Model.modelName, entityId }]; } });
    return Model.findById(entityId);
  }
  await grant(P.attendance.view, P.attendance.edit, P.attendance.approve, P.employeeAudit.view, P.payrollSettings.edit, P.compensation.approve, P.payroll.approve);
  const approval = { status: "approved", approvedBy: staff.user.id, approvedAt: new Date(), approvalReference: "fixture" };
  let settings = await fixture(Settings, { revision: 1, effectiveFrom: "2026-11-01", configurationVersion: 1, configuration, changeReason: "Fixture policy" });
  settings = await fixture(Settings, approval, settings, staff, P.payrollSettings.edit);
  let salary = await fixture(Salary, { employeeId: e3, revision: 1, effectiveFrom: "2026-11-01", revisionReason: "Fixture salary", components: [{ code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 300000, proratable: true }] });
  salary = await fixture(Salary, approval, salary, staff, P.compensation.approve);
  await t.test("approved payroll rules produce payable days without assuming absence or unpaid leave", async () => {
    const result = await write(owner, "/attendance/mark", { approve: true, entries: [entry(e2, "2026-12-04", { status: "paid_leave", leaveType: "annual" }), entry(e2, "2026-12-05", { status: "half_day" }), entry(e2, "2026-12-06", { status: "weekly_off" })] }); assert.equal(result.status, 200, JSON.stringify(result.json));
    const records = await api("GET", `/attendance?employeeId=${e2}&from=2026-12-04&to=2026-12-07`);
    assert.equal(records.json.data.policyReady, true); const totals = records.json.data.employees[0].totals;
    assert.equal(totals.payableAttendanceDays, 2.5); assert.equal(totals.absentDays, 0); assert.equal(totals.notMarkedDays, 1); assert.equal(totals.scheduledWorkingDays, 3);
    const summary = await api("GET", `/attendance/summary?employeeId=${e2}&from=2026-12-04&to=2026-12-07`);
    assert.equal(summary.status, 200, JSON.stringify(summary.json)); assert.equal(summary.json.data.metrics.on_leave, 1); assert.equal(summary.json.data.metrics.not_marked, 1); assert.equal(summary.json.data.metrics.totalScheduledEmployees, 3);
  });
  await t.test("corrections invalidate draft payroll and cannot alter approved or paid payroll", async () => {
    assert.equal((await write(owner, "/attendance/mark", { approve: true, entries: [entry(e3, "2026-11-30")] })).status, 200);
    let day = await current(e3, "2026-11-30");
    let payroll = await fixture(Payroll, { employeeId: e3, payrollPeriod: "2026-11", timezone: "Asia/Kolkata", dueDate: "2026-12-05", employeeSnapshot: { employeeCode: "A03", fullName: "Employee A03", role: "Driver", department: "Operations", joiningDate: "2026-11-30", leavingDate: "2026-11-30", employmentType: "full_time" }, settingsId: settings._id, settingsRevision: 1, configurationSnapshot: configuration, calculationVersion: "fixture-v1", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 30, eligibleDays: 1, presentDays: 1, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 10000, workedMinutes: 0, overtimeMinutes: 0, days: [{ attendanceId: day._id, localDate: day.localDate, version: day.version }] }, salaryComponents: [{ structureId: salary._id, code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 300000, amountPaise: 10000, proratable: true, segmentFrom: "2026-11-30", segmentThrough: "2026-11-30", divisorUnitsBps: 300000, payableUnitsBps: 10000 }] });
    const corrected = await write(owner, "/attendance/mark", { approve: true, entries: [entry(e3, "2026-11-30", { expectedVersion: day.version, status: "half_day", correctionReason: "Correct attendance before approval" })] }); assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
    payroll = await Payroll.findById(payroll._id); assert.equal(payroll.calculationInvalidation.reason, "attendance_changed"); assert.equal(payroll.netPayablePaise, 10000); assert.equal(payroll.attendanceSnapshot.presentDays, 1);
    const stale = await api("GET", `/employees/${e3}/profile-data?section=payroll`);
    assert.equal(stale.json.data.items[0].calculationState, "recalculation_required"); assert.equal(stale.json.data.items[0].netPayablePaise, null);
    await assert.rejects(fixture(Payroll, approval, payroll, staff, P.payroll.approve), /recalculate/);
    day = await current(e3, "2026-11-30");
    payroll = await fixture(Payroll, { ...approval, calculationInvalidation: undefined, attendanceSnapshot: { ...payroll.attendanceSnapshot.toObject(), presentDays: 0, halfDays: 1, payableUnitsBps: 5000, days: [{ attendanceId: day._id, localDate: day.localDate, version: day.version }] }, salaryComponents: payroll.salaryComponents.map(line => ({ ...line.toObject(), amountPaise: 5000, payableUnitsBps: 5000 })) }, payroll, staff, P.payroll.approve);
    assert.equal((await write(owner, "/attendance/mark", { entries: [entry(e3, "2026-11-30", { expectedVersion: day.version, correctionReason: "Must not change approved payroll" })] })).status, 409);
    payroll = await fixture(Payroll, { status: "posted", postedBy: owner.user.id, postedAt: new Date() }, payroll);
    await fixture(Payment, { employeeId: e3, kind: "salary", payrollId: payroll._id, amountPaise: 2500, paidAt: new Date(), method: "cash", cashMovement: { source: "manual_voucher", reference: key() }, confirmedBy: owner.user.id, confirmedAt: new Date(), reviewReference: "fixture" });
    const rowBefore = await current(e2, "2026-12-03"), revisionsBefore = await Revision.countDocuments({});
    const failed = await write(owner, "/attendance/mark", { entries: [entry(e2, "2026-12-03", { expectedVersion: rowBefore.version, status: "absent", correctionReason: "Atomic test" }), entry(e3, "2026-11-30", { expectedVersion: day.version, correctionReason: "Locked paid month" })] }); assert.equal(failed.status, 409);
    assert.equal((await current(e2, "2026-12-03")).version, rowBefore.version); assert.equal(await Revision.countDocuments({}), revisionsBefore);
    const result = await api("GET", `/attendance?employeeId=${e3}&from=2026-11-30&to=2026-11-30`); assert.equal(result.json.data.employees[0].days[0].locked, true);
  });
  await t.test("revoked RBAC grants withdraws attendance access immediately", async () => { await grant(); assert.equal((await staffApi("GET", "/attendance")).status, 403); });
});
