import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("shared HR uses existing authentication and exact RBAC without company records or assignments", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const { default: Employee } = await import("../src/models/employee.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const { default: Role } = await import("../src/models/rolePermission.model.js");
  const { default: Operation } = await import("../src/models/hrOperation.model.js");
  const { default: Audit } = await import("../src/models/employeeAuditLog.model.js");
  const { PERMISSIONS: P } = await import("../src/config/rbacPermissions.js");
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js");
  const { hrDuplicatePreflight } = await import("../scripts/lib/hrMigrationPlanning.mjs");
  const { resolveHrActor, hrFilter } = await import("../src/services/hrAccess.service.js");
  const { executeHrOperation } = await import("../src/services/hrOperation.service.js");
  const { employeeSummaryKey, existingEmployeeOperation } = await import("../src/services/employee.service.js");
  const { assertEmployeeAssetKey, employeeAssetKey } = await import("../src/services/employeeAssets.service.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Shared HR A" });
  const other = await createUserAndLogin(ctx.base, { businessName: "Shared HR B" });
  const staff = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Shared HR A" });
  await Role.create({ businessName: "Shared HR A", role: "ADMIN", permissions: {}, updatedBy: owner.user.id });
  const grant = (...keys) => Role.updateOne({ businessName: "Shared HR A", role: "ADMIN" }, { $set: { permissions: Object.fromEntries(keys.map(key => [key, true])) } });
  const a = client(ctx.base, owner.token), b = client(ctx.base, other.token), s = client(ctx.base, staff.token);
  let n = 0; const identity = () => `shared-hr-fixture-${String(++n).padStart(12, "0")}`;
  async function write(actor, method, path, body, { key = identity(), version } = {}) {
    const response = await fetch(ctx.base + path, { method, headers: { Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json",
      "Idempotency-Key": key, ...(version !== undefined && { "If-Match": `"${version}"` }) }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  }
  const fields = code => ({ employeeCode: code, fullName: "Shared HR employee", mobileNumber: "9876543210", joiningDate: "2026-01-01", role: "Driver", department: "Operations", employmentType: "full_time" });
  let id;
  await t.test("401, permission denial, SUPER_ADMIN and additive index gate", async () => {
    assert.equal((await client(ctx.base)("GET", "/employees")).status, 401);
    assert.equal((await s("GET", "/employees")).status, 403);
    assert.equal((await a("GET", "/employees")).status, 200);
    const metadata = await a("GET", "/hr/context");
    assert.equal(metadata.status, 200); assert.equal(metadata.json.data.configuration.timezone, "Asia/Kolkata");
    assert.equal(metadata.json.data.company, undefined); assert.equal(metadata.json.data.capabilities.companyVerified, undefined);
    assert.equal((await write(owner, "POST", "/employees", fields("SH01"))).status, 503);
    for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
    assert.ok(HR_ALL_INDEXES.every(index => !Object.hasOwn(index.key, "company")));
  });
  await t.test("create-only grant works, replays once, and cannot read a directory or private fields", async () => {
    await grant(P.employees.create);
    const key = identity(), result = await write(staff, "POST", "/employees", fields("SH01"), { key });
    assert.equal(result.status, 201, JSON.stringify(result.json)); id = result.json.data.employee.id;
    assert.equal((await Employee.findById(id).lean()).company, undefined);
    const command = { commandNamespace: "employee.create", idempotencyKey: key };
    const staffScope = (await resolveHrActor(staff.user.id)).scope, ownerScope = (await resolveHrActor(owner.user.id)).scope;
    assert.ok(await existingEmployeeOperation({ hrActor: staffScope, employeeCommand: command }));
    assert.equal(await existingEmployeeOperation({ hrActor: ownerScope, employeeCommand: command }), null);
    const statusPath = `/hr/operations/employee.create/${key}`;
    assert.equal((await s("GET", statusPath)).json.data.status, "applied");
    assert.equal((await a("GET", statusPath)).json.data.status, "not_confirmed");
    assert.equal((await write(staff, "POST", "/employees", fields("SH01"), { key })).json.data.operation.duplicate, true);
    assert.equal((await write(staff, "POST", "/employees", { ...fields("SH01"), fullName: "Changed" }, { key })).status, 409);
    assert.equal((await s("GET", "/employees")).status, 403);
    assert.equal((await write(staff, "POST", "/employees", { ...fields("SH02"), dateOfBirth: "1990-01-01" })).status, 403);
    assert.equal(await Operation.countDocuments({ actor: staff.user.id, commandNamespace: "employee.create" }), 1);
    assert.equal(await Operation.countDocuments({ company: { $exists: true } }), 0);
    assert.equal(await Audit.countDocuments({ company: { $exists: true } }), 0);
  });
  await t.test("view grants see the shared historical dataset but never imply salary, bank or document access", async () => {
    await grant(P.employees.view);
    const oldCompany = new ctx.mongoose.Types.ObjectId();
    await Employee.collection.updateOne({ _id: new ctx.mongoose.Types.ObjectId(id) }, { $set: { company: oldCompany } });
    for (const api of [a, b, s]) {
      const result = await api("GET", "/employees"); assert.equal(result.status, 200); assert.equal(result.json.data.employees.length, 1);
      assert.doesNotMatch(JSON.stringify(result.json), /dateOfBirth|bankDetails|salaryStructure|storageKey|company/);
    }
    for (const include of ["private", "bank", "salary", "documents"]) assert.equal((await s("GET", `/employees/${id}?include=${include}`)).status, 403);
    assert.equal((await s("GET", "/payroll")).status, 403);
    assert.equal((await write(staff, "PATCH", `/employees/${id}`, { fullName: "Denied" }, { version: 0 })).status, 403);
    assert.equal((await write(other, "POST", "/employees", fields("SH01"))).status, 409, "employee codes are globally unique");
    assert.equal((await a("GET", "/employees?company=untrusted")).status, 400);
    assert.equal((await a("GET", "/hr/context?company=untrusted")).status, 400);
    const user = await User.findById(staff.user.id); assert.equal(user.role, "ADMIN"); assert.equal(user.company, undefined);
  });
  await t.test("edit-only permission works and linking uses existing active users without granting access", async () => {
    await grant(P.employees.edit);
    let result = await write(staff, "PATCH", `/employees/${id}`, { department: "Shared operations" }, { version: 0 });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal((await write(staff, "PATCH", `/employees/${id}`, { fullName: "Stale" }, { version: 0 })).status, 409);
    assert.equal((await write(staff, "PATCH", `/employees/${id}`, { userId: other.user.id }, { version: result.json.data.employee.version })).status, 403);
    await grant(P.employees.edit, P.employees.linkUser);
    result = await write(staff, "PATCH", `/employees/${id}`, { userId: other.user.id }, { version: result.json.data.employee.version });
    assert.equal(result.status, 200, JSON.stringify(result.json)); assert.equal(result.json.data.employee.userId, other.user.id);
    assert.equal((await User.findById(other.user.id)).role, "SUPER_ADMIN");
    assert.ok(await Audit.countDocuments({ entityId: id }) >= 3);
    const stored = await Employee.collection.findOne({ _id: new ctx.mongoose.Types.ObjectId(id) });
    assert.ok(stored.company instanceof ctx.mongoose.Types.ObjectId, "editing preserves the historical tag without selecting or replacing it");
  });
  await t.test("fresh revocations and blocked accounts still deny access", async () => {
    await grant(); assert.equal((await s("GET", "/employees")).status, 403);
    await User.updateOne({ _id: other.user.id }, { $set: { accountStatus: "BLOCKED" } });
    assert.equal((await b("GET", "/employees")).status, 403);
  });
  await t.test("transactions roll back all records and receipts and forged actor capabilities fail", async () => {
    const scope = (await resolveHrActor(owner.user.id)).scope, entityId = new ctx.mongoose.Types.ObjectId();
    assert.throws(() => hrFilter({ userId: owner.user.id }, {}), error => error.statusCode === 401);
    assert.throws(() => hrFilter(scope, { company: "untrusted" }), /validated/);
    const before = await Operation.countDocuments({});
    await assert.rejects(executeHrOperation({ scope, commandNamespace: "shared.rollback", idempotencyKey: identity(), payload: {}, expectedVersion: 0,
      requiredPermissions: [P.employees.create], audit: { action: "employee.create", entityType: "Employee", entityId, changedFields: ["profile"] },
      execute: async ({ session }) => { await Employee.create([{ ...fields("ROLLBACK"), _id: entityId, createdBy: owner.user.id, updatedBy: owner.user.id }], { session }); throw new Error("Rollback fixture"); } }), /Rollback fixture/);
    assert.equal(await Employee.exists({ _id: entityId }), null); assert.equal(await Operation.countDocuments({}), before);
  });
  await t.test("global duplicate preflight detects cross-tag conflicts without deleting records", async () => {
    const collection = "shared_hr_preflight_fixture";
    await ctx.mongoose.connection.db.collection(collection).insertMany([{ company: "old-a", employeeCode: "DUP" }, { company: "old-b", employeeCode: "DUP" }]);
    const result = await hrDuplicatePreflight(ctx.mongoose.connection.db, [{ collection, name: "fixture_unique", key: { employeeCode: 1 }, unique: true }]);
    assert.equal(result[0].conflictGroupsCapped, 1);
    assert.equal(await ctx.mongoose.connection.db.collection(collection).countDocuments({}), 2);
  });
  await t.test("private assets preserve historical paths and exact employee ownership; cache keys retain auth identity", async () => {
    const key = employeeAssetKey(id, "pdf"); assert.doesNotThrow(() => assertEmployeeAssetKey(key, id));
    assert.doesNotThrow(() => assertEmployeeAssetKey(`my-sawari/hr/${new ctx.mongoose.Types.ObjectId()}/${id}/12345678-1234-1234-1234-123456789012.pdf`, id));
    assert.throws(() => assertEmployeeAssetKey(key, String(new ctx.mongoose.Types.ObjectId())), /storage review/);
    const req = { hrActor: { userId: owner.user.id }, user: { role: "SUPER_ADMIN", permissionVersion: 1 }, get: () => "private-jwt" };
    const first = employeeSummaryKey(req, {}, { effectivePermissions: { [P.employees.view]: true } });
    assert.ok(!first.includes("private-jwt")); assert.ok(first.includes("shared-v2"));
    assert.notEqual(first, employeeSummaryKey({ ...req, get: () => "other-session" }, {}, { effectivePermissions: { [P.employees.view]: true } }));
  });
  await t.test("company selectors cannot enter employee creation, and actors can reuse an independent operation key", async () => {
    for (const field of ["company", "companyId", "companyScope", "companyBinding", "companyUserBinding", "verifiedCompany"]) {
      assert.equal((await write(owner, "POST", "/employees", { ...fields("SH10"), [field]: "untrusted" })).status, 400);
    }
    await grant(P.employees.create);
    const key = identity();
    const first = await write(owner, "POST", "/employees", fields("SH10"), { key });
    const second = await write(staff, "POST", "/employees", fields("SH11"), { key });
    assert.equal(first.status, 201, JSON.stringify(first.json)); assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.notEqual(first.json.data.employee.id, second.json.data.employee.id);
    assert.equal(await Operation.countDocuments({ commandNamespace: "employee.create", idempotencyKey: key }), 2);
    assert.equal((await write(owner, "POST", "/employees", fields("SH10"), { key })).json.data.operation.duplicate, true);
    assert.equal((await write(staff, "POST", "/employees", fields("SH11"), { key })).json.data.operation.duplicate, true);
  });
  assert.equal(await ctx.mongoose.connection.db.collection("companies").countDocuments({}), 0);
  assert.equal(await ctx.mongoose.connection.db.collection("companyUserBindings").countDocuments({}), 0);
});
