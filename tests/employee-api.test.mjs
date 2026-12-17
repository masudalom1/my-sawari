import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("employee APIs enforce shared access, field permissions, concurrency and private assets", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false", EXPENSE_ENC_KEY: "employee-test-key-only-never-production-12345" });
  t.after(() => ctx.stop());
  const { default: User } = await import("../src/models/user.model.js");
  const { LegacyHrCompany: Company } = await import("./helpers/legacy-hr-tags.mjs");
  const { LegacyHrBinding: Binding } = await import("./helpers/legacy-hr-tags.mjs");
  const { default: Employee } = await import("../src/models/employee.model.js");
  const { default: Audit } = await import("../src/models/employeeAuditLog.model.js");
  const { default: Policy } = await import("../src/models/rolePermission.model.js");
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js");
  const { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js");
  const a = await createUserAndLogin(ctx.base, { businessName: "Employee API A" }), b = await createUserAndLogin(ctx.base, { businessName: "Employee API B" });
  const staff = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Employee API A" }), unbound = await createUserAndLogin(ctx.base, { businessName: "Employee API A" });
  async function company(owner) {
    const user = await User.findById(owner.user.id);
    return Company.create({ legalName: user.businessName, displayName: user.businessName, rbacBusinessName: user.businessName, createdBy: user._id, updatedBy: user._id,
      legacyOwnership: { status: "verified", rootUserIds: [user._id], verifiedBy: user._id, verifiedAt: new Date(), reviewReference: "api-fixture" } });
  }
  const companyA = await company(a), companyB = await company(b);
  async function bind(account, target, root) {
    const user = await User.findById(account.user.id);
    return Binding.create({ company: target._id, user: user._id, active: true, validFrom: new Date(Date.now() - 1000), verificationStatus: "verified",
      evidence: { method: "manual_review", reviewReference: "api-fixture", rootUserId: root.user.id, businessName: user.businessName, legacyCreatedBy: user.createdBy || null }, verifiedBy: root.user.id, verifiedAt: new Date(), createdBy: root.user.id, updatedBy: root.user.id });
  }
  await bind(a, companyA, a); await bind(b, companyB, b); const staffBinding = await bind(staff, companyA, a);
  await Policy.create({ businessName: "Employee API A", role: "ADMIN", permissions: {}, updatedBy: a.user.id });
  async function grant(...permissions) { await Policy.updateOne({ businessName: "Employee API A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(permissions.map(key => [key, true])) } }); }
  let sequence = 0;
  const key = () => `employee-api-fixture-${String(++sequence).padStart(6, "0")}`;
  async function request(actor, method, path, body, { idempotencyKey = key(), version, ifMatch = true } = {}) {
    const form = body instanceof FormData;
    const response = await fetch(`${ctx.base}${path}`, { method, headers: { Authorization: `Bearer ${actor.token}`, ...(form ? {} : { "Content-Type": "application/json" }), "Idempotency-Key": idempotencyKey, ...(version !== undefined && ifMatch && { "If-Match": `"${version}"` }) }, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, json: await response.json().catch(() => ({})) };
  }
  const owner = client(ctx.base, a.token), other = client(ctx.base, b.token), employeeViewer = client(ctx.base, staff.token);
  const fields = (code, name = "Alice Employee") => ({ employeeCode: code, fullName: name, mobileNumber: "9876543210", joiningDate: "2026-01-01", department: "Operations", role: "Driver", employmentType: "full_time" });
  await t.test("authentication, fresh RBAC and constraint gates run before writes", async () => {
    assert.equal((await client(ctx.base)("GET", "/employees")).status, 401);
    assert.equal((await client(ctx.base, unbound.token)("GET", "/employees")).status, 200);
    assert.equal((await employeeViewer("GET", "/employees")).status, 403);
    const missing = await request(a, "POST", "/employees", fields("E001")); assert.equal(missing.status, 503);
    assert.equal(await Employee.countDocuments({}), 0);
    for (const { collection, key: keys, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(keys, options);
  });
  let id, privateEmployee, foreignId;
  const privateFields = { dateOfBirth: "1990-02-10", currentAddress: { line1: "Private street", city: "Private City", country: "IN" }, emergencyContact: { fullName: "Private Contact", relationship: "Family", mobileNumber: "9876543211" }, bankDetails: { accountHolderName: "Alice", bankName: "Test Bank", ifsc: "SBIN0000001", accountNumber: "123456789012" } };
  await t.test("creation is idempotent, encrypts banking data and never creates or grants an account", async () => {
    const usersBefore = await User.countDocuments({}); const identity = key();
    const body = { ...fields("E001"), ...privateFields, role: "SUPER_ADMIN", userId: staff.user.id };
    const first = await request(a, "POST", "/employees", body, { idempotencyKey: identity });
    assert.equal(first.status, 201, JSON.stringify(first.json)); id = first.json.data.employee.id; privateEmployee = first.json.data.employee;
    assert.equal(first.json.data.employee.employmentStatus, "onboarding");
    assert.doesNotMatch(JSON.stringify(first.json), /Private street|dateOfBirth|accountNumber|encryptedAccount|storageKey/);
    const replay = await request(a, "POST", "/employees", body, { idempotencyKey: identity });
    assert.equal(replay.status, 200); assert.equal(replay.json.data.employee.id, id); assert.equal(replay.json.data.operation.duplicate, true);
    assert.equal((await request(a, "POST", "/employees", { ...body, fullName: "Different" }, { idempotencyKey: identity })).status, 409);
    assert.equal(await User.countDocuments({}), usersBefore); assert.equal((await User.findById(staff.user.id)).role, "ADMIN");
    const access = await employeeViewer("GET", "/auth/permissions/me"); assert.equal(access.json.data.effectivePermissions[P.employees.view], false);
    const raw = await Employee.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(id) });
    assert.equal(raw.bankDetails.accountLast4, "9012"); assert.ok(raw.bankDetails.encryptedAccount.ciphertext);
    assert.doesNotMatch(JSON.stringify(raw.bankDetails), /123456789012/);
    assert.equal((await Employee.findById(id).lean()).dateOfBirth, undefined);
    assert.equal(await Audit.countDocuments({ entityId: id, action: "employee.create" }), 1);
    const foreign = await request(b, "POST", "/employees", fields("E900", "Other Shared Employee")); assert.equal(foreign.status, 201); foreignId = foreign.json.data.employee.id;
    assert.equal((await request(a, "POST", "/employees", fields("e001"))).status, 409);
    assert.equal((await request(a, "PATCH", `/employees/${foreignId}`, { userId: b.user.id }, { version: 0 })).status, 200);
  });
  await t.test("profiles and general user APIs exclude private fields without exact grants", async () => {
    await grant(P.employees.view, P.employees.edit, P.employees.create, P.compensation.approve);
    const { default: Salary } = await import("../src/models/employeeSalaryStructure.model.js");
    const { resolveHrActor } = await import("../src/services/hrAccess.service.js");
    const { executeHrOperation } = await import("../src/services/hrOperation.service.js");
    const salaryId = new ctx.mongoose.Types.ObjectId();
    const salaryScope = (await resolveHrActor(a.user.id)).scope, approvingScope = (await resolveHrActor(staff.user.id)).scope;
    const salaryAudit = { entityType: "EmployeeSalaryStructure", entityId: salaryId, changedFields: ["salaryStructure"], action: "fixture.salary" };
    await executeHrOperation({ scope: salaryScope, commandNamespace: "api.fixture.salary", idempotencyKey: key(), payload: {}, expectedVersion: 0, requiredPermissions: [P.compensation.create], audit: salaryAudit,
      execute: async ({ session }) => { await Salary.create([{ _id: salaryId, employeeId: id, createdBy: a.user.id, updatedBy: a.user.id, revision: 1, effectiveFrom: "2026-01-01", revisionReason: "Fixture", components: [{ code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 1250000, proratable: true }] }], { session }); return [{ entityType: "EmployeeSalaryStructure", entityId: salaryId }]; } });
    await executeHrOperation({ scope: approvingScope, commandNamespace: "api.fixture.salary", idempotencyKey: key(), payload: {}, expectedVersion: 0, requiredPermissions: [P.compensation.approve], target: { Model: Salary, id: salaryId }, audit: salaryAudit,
      execute: async ({ session, resource }) => { Object.assign(resource, { status: "approved", approvedBy: staff.user.id, approvedAt: new Date(), approvalReference: "fixture", updatedBy: staff.user.id }); await resource.save({ session }); return [{ entityType: "EmployeeSalaryStructure", entityId: salaryId }]; } });
    const general = await employeeViewer("GET", `/employees/${id}`);
    assert.equal(general.status, 200); assert.equal(general.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(JSON.stringify(general.json), /dateOfBirth|bankDetails|salaryStructure|documents|currentAddress|Private/);
    for (const include of ["private", "bank", "salary", "documents"]) assert.equal((await employeeViewer("GET", `/employees/${id}?include=${include}`)).status, 403);
    const sensitive = await owner("GET", `/employees/${id}?include=private,bank,salary,documents`);
    assert.equal(sensitive.status, 200); assert.equal(sensitive.json.data.employee.dateOfBirth, privateFields.dateOfBirth); assert.equal(sensitive.json.data.employee.bankDetails.accountLast4, "9012");
    assert.equal(sensitive.json.data.employee.salaryStructure.monthlyPayablePaise, 1250000);
    assert.doesNotMatch(JSON.stringify(sensitive.json), /ciphertext|storageKey|accountNumber|payloadHash/);
    assert.equal((await request(staff, "PATCH", `/employees/${id}`, { dateOfBirth: "1991-02-10" }, { version: general.json.data.employee.version })).status, 403);
    await grant(P.employees.view, P.employees.edit, P.employees.create, P.employeePayrollProfiles.view, P.compensation.view);
    const authorized = await employeeViewer("GET", `/employees/${id}?include=private,salary`); assert.equal(authorized.status, 200); assert.equal(authorized.json.data.employee.salaryStructure.monthlyPayablePaise, 1250000);
    assert.equal((await employeeViewer("GET", `/employees/${id}?include=bank`)).status, 403);
    assert.equal((await employeeViewer("GET", `/employees/${id}`)).json.data.employee.dateOfBirth, undefined);
    await grant(P.employees.view, P.employees.edit, P.employees.create);
    const legacy = await owner("GET", "/auth/employees?view=directory");
    assert.doesNotMatch(JSON.stringify(legacy.json), /dateOfBirth|bankDetails|salaryStructure|currentAddress/);
    for (const path of [`/employees/${foreignId}`, `/employees/${foreignId}/history`]) assert.equal((await owner("GET", path)).status, 200);
    assert.equal((await other("GET", `/employees/${id}`)).status, 200);
    assert.equal((await owner("GET", "/employees/not-an-id")).status, 404);
  });
  await t.test("directory pagination, search and filters are shared and bounded", async () => {
    for (const [code, name, department, role] of [["E002", "Alina Manager", "Operations", "Manager"], ["E003", "Bob Accountant", "Finance", "Accountant"], ["E004", "Charlie Driver", "Transport", "Driver"]]) {
      assert.equal((await request(a, "POST", "/employees", { ...fields(code, name), department, role })).status, 201);
    }
    const page = await owner("GET", "/employees?limit=2"); assert.equal(page.json.data.employees.length, 2); assert.equal(page.json.data.pagination.total, 5);
    assert.ok(page.json.data.employees.every(row => row.fullName !== "Other Tenant"));
    const next = await owner("GET", `/employees?limit=2&after=${page.json.data.pagination.next}`); assert.equal(next.json.data.employees[0].employeeCode, "E003");
    assert.equal((await owner("GET", "/employees?page=2&limit=2")).json.data.employees[0].employeeCode, "E003");
    assert.equal((await owner("GET", "/employees?q=ali")).json.data.pagination.total, 2);
    assert.equal((await owner("GET", "/employees?department=Finance&role=Accountant&employmentStatus=onboarding&joiningFrom=2026-01-01&joiningTo=2026-01-31")).json.data.pagination.total, 1);
    const summary = await owner("GET", "/employees/summary"); assert.equal(summary.json.data.total, 5); assert.equal(summary.headers.get("x-employee-cache"), "bypass");
    assert.equal((await other("GET", "/employees/summary")).json.data.total, 5);
    for (const query of ["company=x", "limit=101", "page=1000&limit=100", "role[$ne]=Driver", "include=bank", "q=.*", "joiningFrom=2026-02-30"]) {
      const response = await owner("GET", `/employees?${query}`); assert.equal(response.status, query === "q=.*" ? 200 : 400, query); if (query === "q=.*") assert.equal(response.json.data.pagination.total, 0);
    }
  });
  await t.test("updates require versions; job roles and status never change dashboard access or delete history", async () => {
    let row = (await owner("GET", `/employees/${id}`)).json.data.employee;
    assert.equal((await request(a, "PATCH", `/employees/${id}`, { fullName: "Updated" })).status, 428);
    assert.equal((await request(a, "PATCH", `/employees/${id}`, { company: companyB._id }, { version: row.version })).status, 400);
    assert.equal((await request(staff, "PATCH", `/employees/${id}`, { userId: null }, { version: row.version })).status, 403);
    const identity = key();
    const updated = await request(a, "PATCH", `/employees/${id}`, { department: "Logistics" }, { version: row.version, idempotencyKey: identity }); assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal((await request(a, "PATCH", `/employees/${id}`, { department: "Logistics" }, { version: row.version, idempotencyKey: identity })).json.data.operation.duplicate, true);
    assert.equal((await request(a, "PATCH", `/employees/${id}`, { department: "Stale" }, { version: row.version })).status, 409);
    row = updated.json.data.employee;
    const blocked = await request(staff, "PATCH", `/employees/${id}/status`, { employmentStatus: "suspended" }, { version: row.version }); assert.equal(blocked.status, 403);
    const active = await request(a, "PATCH", `/employees/${id}/status`, { employmentStatus: "active" }, { version: row.version }); assert.equal(active.status, 200);
    const suspended = await request(a, "PATCH", `/employees/${id}/status`, { employmentStatus: "suspended" }, { version: active.json.data.employee.version }); assert.equal(suspended.status, 200);
    assert.equal((await request(a, "DELETE", `/employees/${id}`)).status, 404);
    assert.ok(await Employee.findById(id)); assert.equal((await User.findById(staff.user.id)).accountStatus, "ACTIVE");
    assert.equal((await employeeViewer("GET", `/employees/${id}/history`)).status, 403);
    const history = await owner("GET", `/employees/${id}/history?limit=2`); assert.equal(history.status, 200); assert.equal(history.json.data.events.length, 2); assert.ok(history.json.data.next);
    assert.doesNotMatch(JSON.stringify(history.json), /Private street|accountNumber|ciphertext|payloadHash|storageKey/);
    await grant(); assert.equal((await employeeViewer("GET", "/employees")).status, 403);
    await grant(P.employees.view, P.employees.edit);
  });

  await t.test("profile tabs isolate tenants and grants, and derive real approved facts", async () => {
    const { resolveHrActor } = await import("../src/services/hrAccess.service.js");
    const { executeHrOperation } = await import("../src/services/hrOperation.service.js");
    const { default: Attendance } = await import("../src/models/employeeAttendance.model.js");
    const { default: Advance } = await import("../src/models/employeeAdvance.model.js");
    const { default: Adjustment } = await import("../src/models/employeeAdjustment.model.js");
    const { default: Payment } = await import("../src/models/employeePayment.model.js");
    async function fixture(Model, fields, permission, actor = a, target = null) {
      const scope = (await resolveHrActor(actor.user.id)).scope;
      const entityId = target?._id || new ctx.mongoose.Types.ObjectId();
      await executeHrOperation({ scope, commandNamespace: "api.fixture.profile", idempotencyKey: key(), payload: { resource: String(entityId) }, expectedVersion: target?.version || 0, requiredPermissions: [permission], ...(target && { target: { Model, id: entityId } }),
        audit: { action: "fixture.profile", entityType: Model.modelName, entityId, changedFields: ["version"] }, execute: async ({ session, resource, operationId }) => {
          const row = resource || new Model({ _id: entityId, employeeId: id, createdBy: actor.user.id });
          Object.assign(row, fields, { updatedBy: actor.user.id }, Model === Payment ? { operationId } : {}); await row.save({ session });
          return [{ entityType: Model.modelName, entityId }];
        } });
      return Model.findById(entityId);
    }
    await fixture(Attendance, { localDate: "2026-12-01", status: "present", source: "manual", approvalStatus: "approved", approvedBy: a.user.id, approvedAt: new Date() }, P.attendance.edit);
    await fixture(Attendance, { localDate: "2026-12-02", status: "absent", source: "manual" }, P.attendance.edit);
    await grant(P.employees.view, P.payrollAdjustments.approve, P.advances.approve);
    let adjustment = await fixture(Adjustment, { payrollPeriod: "2026-12", kind: "incentive", code: "PERFORMANCE", amountPaise: 12345, reason: "Fixture", policyReference: "fixture" }, P.payrollAdjustments.create);
    await fixture(Adjustment, { approvalStatus: "approved", approvedBy: staff.user.id, approvedAt: new Date(), approvalReference: "fixture" }, P.payrollAdjustments.approve, staff, adjustment);
    let advance = await fixture(Advance, { requestedOn: "2026-12-01", requestedAmountPaise: 200000, reason: "Fixture" }, P.advances.create);
    advance = await fixture(Advance, { approvalStatus: "approved", approvedAmountPaise: 200000, approvedBy: staff.user.id, approvedAt: new Date(), approvalReference: "fixture" }, P.advances.approve, staff, advance);
    for (const [kind, amountPaise] of [["advance_disbursement", 200000], ["advance_repayment", 50000]]) await fixture(Payment, { advanceId: advance._id, kind, amountPaise, paidAt: new Date("2026-12-03"), method: "cash", cashMovement: { source: "manual_voucher", reference: key() }, confirmedBy: a.user.id, confirmedAt: new Date(), reviewReference: "fixture" }, P.employeePayments.confirm);
    const summary = await owner("GET", `/employees/${id}/profile-data?section=summary&period=2026-12`);
    assert.equal(summary.status, 200, JSON.stringify(summary.json));
    assert.deepEqual(summary.json.data.metrics, { monthlySalaryPaise: 1250000, presentDays: 1, absentDays: 0, recordedDays: 1, advanceOutstandingPaise: 150000, incentivesPaise: 12345, deductionsPaise: 0, netPayablePaise: null, payrollStatus: "not_processed", salaryPaidPaise: null, salaryDuePaise: null, salaryOverpaymentPaise: null, totalOutstandingSalaryPaise: 0, totalSalaryOverpaymentPaise: 0 });
    const advances = await owner("GET", `/employees/${id}/profile-data?section=advances`);
    assert.equal(advances.json.data.items[0].remainingAmountPaise, 150000);
    for (const section of ["attendance", "salary", "payroll", "advances", "adjustments", "payments"]) {
      const response = await owner("GET", `/employees/${id}/profile-data?section=${section}&period=2026-12&limit=1`);
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.doesNotMatch(JSON.stringify(response.json), /bankDetails|accountNumber|storageKey|cashMovement|encryptedAccount|confirmedBy/);
      assert.equal((await other("GET", `/employees/${id}/profile-data?section=${section}`)).status, 200);
    }
    const first = await owner("GET", `/employees/${id}/profile-data?section=attendance&period=2026-12&limit=1`);
    assert.ok(first.json.data.next);
    const next = await owner("GET", `/employees/${id}/profile-data?section=attendance&period=2026-12&limit=1&before=${first.json.data.next.before}&beforeId=${first.json.data.next.beforeId}`);
    assert.notEqual(first.json.data.items[0].id, next.json.data.items[0].id);
    await grant(P.employees.view);
    assert.deepEqual((await employeeViewer("GET", `/employees/${id}/profile-data?section=summary`)).json.data.metrics, {});
    for (const section of ["attendance", "salary", "payroll", "advances", "adjustments", "payments"]) assert.equal((await employeeViewer("GET", `/employees/${id}/profile-data?section=${section}`)).status, 403);
    for (const query of ["section=salary&company=foreign", "section=salary&period=2026-13", "section=salary&before=1", "section=summary&limit=2", "section=salary&limit=51"]) assert.equal((await owner("GET", `/employees/${id}/profile-data?${query}`)).status, 400);
    await grant(P.employees.view, P.employees.edit);
  });
  await t.test("employee salary input is an atomic draft with exact paise and replay protection", async () => {
    const { default: Salary } = await import("../src/models/employeeSalaryStructure.model.js");
    const salaryDraft = { monthlyAmountPaise: 2500011, effectiveFrom: "2026-12-01", revisionReason: "Initial salary" };
    const denied = await request(staff, "PATCH", `/employees/${id}`, { salaryDraft }, { version: (await Employee.findById(id)).version }); assert.equal(denied.status, 403);
    const identity = key(), body = { ...fields("E005"), salaryDraft };
    const response = await request(a, "POST", "/employees", body, { idempotencyKey: identity });
    assert.equal(response.status, 201, JSON.stringify(response.json)); const employeeId = response.json.data.employee.id;
    const draft = await Salary.findOne({ employeeId }); assert.equal(draft.status, "draft"); assert.equal(draft.monthlyPayablePaise, 2500011); assert.equal(draft.revision, 1);
    assert.equal((await Employee.findById(employeeId).select("+salaryStructure")).salaryStructure, null);
    assert.equal((await request(a, "POST", "/employees", body, { idempotencyKey: identity })).json.data.operation.duplicate, true);
    assert.equal(await Salary.countDocuments({ employeeId }), 1);
    assert.equal((await owner("GET", `/employees/${employeeId}?include=salary`)).json.data.employee.salaryStructure, null);
    const invalid = await request(a, "PATCH", `/employees/${employeeId}`, { fullName: "Must rollback", salaryDraft: { ...salaryDraft, effectiveFrom: "2025-01-01" } }, { version: response.json.data.employee.version });
    assert.equal(invalid.status, 400); assert.equal((await Employee.findById(employeeId)).fullName, body.fullName);
    const duplicate = await request(a, "POST", "/employees", fields("e005")); assert.equal(duplicate.status, 409); assert.equal(duplicate.json.code, "EMPLOYEE_CODE_EXISTS");
    const revised = await request(a, "PATCH", `/employees/${employeeId}`, { salaryDraft: { ...salaryDraft, monthlyAmountPaise: 2600000 } }, { version: response.json.data.employee.version });
    assert.equal(revised.status, 200, JSON.stringify(revised.json)); assert.equal(await Salary.countDocuments({ employeeId }), 1); assert.equal((await Salary.findById(draft._id)).monthlyPayablePaise, 2600000);
    await grant(P.employees.view, P.employees.edit, P.compensation.view, P.compensation.create);
    const otherAuthor = await request(staff, "PATCH", `/employees/${employeeId}`, { fullName: "Must rollback", salaryDraft }, { version: revised.json.data.employee.version });
    assert.equal(otherAuthor.status, 409); assert.match(otherAuthor.json.message, /Only the author/);
    assert.equal((await Employee.findById(employeeId)).fullName, body.fullName);
    await grant(P.employees.view, P.employees.edit);
  });

  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#557799" } }).png().toBuffer();
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const fileForm = (bytes, type, documentType = null) => { const data = new FormData(); data.append("file", new Blob([bytes], { type }), "untrusted-filename"); if (documentType) data.append("type", documentType); return data; };
  const { default: cloudinary } = await import("../src/config/cloudinary.js");
  const { default: axios } = await import("axios");
  const assets = new Map(), originalUpload = cloudinary.uploader.upload_stream, originalGet = axios.get;
  cloudinary.uploader.upload_stream = (options, callback) => {
    const chunks = [], stream = originalUpload(options, (error, result) => { if (!error) assets.set(options.public_id, Buffer.concat(chunks)); callback(error, result); });
    const write = stream._write; stream._write = function (chunk, encoding, done) { chunks.push(Buffer.from(chunk)); return write.call(this, chunk, encoding, done); }; return stream;
  };
  axios.get = async (url, options) => {
    if (String(url).startsWith("https://res.cloudinary.com/test-cloud/raw/authenticated/")) {
      const entry = [...assets].find(([asset]) => String(url).endsWith(asset)); if (!entry) throw new Error("Missing fixture asset");
      assert.equal(options.maxRedirects, 0); return { data: entry[1], headers: { "content-type": "application/octet-stream" } };
    }
    return originalGet(url, options);
  };
  t.after(() => { cloudinary.uploader.upload_stream = originalUpload; axios.get = originalGet; });
  let docId;
  await t.test("uploads validate bytes, use authenticated storage, replay safely and enforce download permissions", async () => {
    let row = (await owner("GET", `/employees/${id}`)).json.data.employee;
    const initialUploads = ctx.cloudinary.uploads;
    assert.equal((await request(staff, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: row.version })).status, 403);
    assert.equal(ctx.cloudinary.uploads, initialUploads);
    assert.equal((await request(a, "POST", `/employees/${new ctx.mongoose.Types.ObjectId()}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: row.version })).status, 404);
    assert.equal((await request(a, "POST", `/employees/${id}/profile-image`, fileForm(Buffer.from("not-an-image"), "image/png"), { version: row.version })).status, 400);
    const photo = await request(a, "POST", `/employees/${id}/profile-image`, fileForm(png, "image/png"), { version: row.version }); assert.equal(photo.status, 201, JSON.stringify(photo.json));
    row = photo.json.data.employee;
    const imageResponse = await fetch(`${ctx.base}${row.profileImage}`, { headers: { Authorization: `Bearer ${staff.token}` } }); assert.equal(imageResponse.status, 200); assert.equal(imageResponse.headers.get("content-type"), "image/webp");
    const identity = key();
    const upload = await request(a, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: row.version, idempotencyKey: identity }); assert.equal(upload.status, 201, JSON.stringify(upload.json));
    const count = ctx.cloudinary.uploads;
    const repeat = await request(a, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: row.version, idempotencyKey: identity }); assert.equal(repeat.status, 200); assert.equal(ctx.cloudinary.uploads, count);
    const changed = await request(a, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "other"), { version: row.version, idempotencyKey: identity }); assert.equal(changed.status, 409);
    const ownVersion = upload.json.data.employee.version;
    const secondActor = await request(b, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: ownVersion, idempotencyKey: identity });
    assert.equal(secondActor.status, 201, JSON.stringify(secondActor.json)); assert.equal(ctx.cloudinary.uploads, count + 1);
    assert.equal((await request(b, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: ownVersion, idempotencyKey: identity })).status, 200);
    assert.equal(ctx.cloudinary.uploads, count + 1);
    const record = (await owner("GET", `/employees/${id}?include=documents`)).json.data.employee.documents[0]; docId = record.id;
    assert.equal(record.mimeType, "application/pdf"); assert.doesNotMatch(JSON.stringify(upload.json), /storageKey|res.cloudinary|ciphertext/);
    for (const options of ctx.cloudinary.uploadOptions) { assert.equal(options.type, "authenticated"); assert.equal(options.resource_type, "raw"); assert.equal(options.overwrite, false); }
    assert.equal((await employeeViewer("GET", `/employees/${id}/documents/${docId}`)).status, 403);
    assert.equal((await other("GET", `/employees/${id}/documents/${docId}`)).status, 200);
    const download = await fetch(`${ctx.base}${record.downloadUrl}`, { headers: { Authorization: `Bearer ${a.token}` } });
    assert.equal(download.status, 200); assert.ok(download.headers.get("content-disposition").startsWith("attachment")); assert.equal(download.headers.get("cache-control"), "private, no-store"); assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdf);
  });
  await t.test("upload rollback removes only the losing private asset and storage failures persist nothing", async () => {
    const row = (await owner("GET", `/employees/${id}`)).json.data.employee;
    const documentsBefore = (await Employee.findById(id).select("+documents")).documents.length;
    const left = fileForm(png, "image/png", "license"), right = fileForm(pdf, "application/pdf", "agreement");
    const results = await Promise.all([request(a, "POST", `/employees/${id}/documents`, left, { version: row.version }), request(a, "POST", `/employees/${id}/documents`, right, { version: row.version })]);
    assert.equal(results.filter(result => result.status === 201).length, 1); assert.equal(results.filter(result => result.status === 409).length, 1);
    assert.equal((await Employee.findById(id).select("+documents")).documents.length, documentsBefore + 1);
    assert.ok(ctx.cloudinary.destroyed.length >= 1); assert.ok(ctx.cloudinary.destroyOptions.every(options => options.type === "authenticated" && options.resource_type === "raw"));
    const next = (await owner("GET", `/employees/${id}`)).json.data.employee;
    ctx.cloudinary.fail = true;
    const failure = await request(a, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: next.version }); ctx.cloudinary.fail = false;
    assert.equal(failure.status, 503); assert.equal((await Employee.findById(id).select("+documents")).documents.length, documentsBefore + 1);
    const transaction = ctx.mongoose.connection.transaction;
    const destroyedBefore = ctx.cloudinary.destroyed.length;
    try {
      ctx.mongoose.connection.transaction = async () => { throw Object.assign(new Error("Fixture unknown commit"), { errorLabels: ["UnknownTransactionCommitResult"] }); };
      const uncertain = await request(a, "POST", `/employees/${id}/documents`, fileForm(pdf, "application/pdf", "identity"), { version: next.version });
      assert.equal(uncertain.status, 503); assert.equal(uncertain.json.code, "EMPLOYEE_OPERATION_UNCONFIRMED");
      assert.equal(ctx.cloudinary.destroyed.length, destroyedBefore);
    } finally { ctx.mongoose.connection.transaction = transaction; }
    await grant();
    assert.equal((await employeeViewer("GET", `/employees/${id}/profile-image`)).status, 403);
  });
});
