import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";

test("employee payload validation preserves optional data, privacy, RBAC and transaction boundaries", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false", EXPENSE_ENC_KEY: "employee-payload-test-encryption-key-only-12345" });
  t.after(() => ctx.stop());
  const { default: Employee } = await import("../src/models/employee.model.js");
  const { default: Salary } = await import("../src/models/employeeSalaryStructure.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const { default: Role } = await import("../src/models/rolePermission.model.js");
  const { default: Operation } = await import("../src/models/hrOperation.model.js");
  const { HR_ALL_INDEXES } = await import("../src/config/hrIndexes.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Payload fixture" });
  const staff = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Payload fixture" });
  await Role.create({ businessName: "Payload fixture", role: "ADMIN", permissions: { "page.employees.create": true, "page.employees.edit": true }, updatedBy: owner.user.id });
  let sequence = 0;
  async function write(body, { id, actor = owner, version } = {}) {
    const response = await fetch(ctx.base + (id ? `/employees/${id}` : "/employees"), { method: id ? "PATCH" : "POST", headers: { Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json", "Idempotency-Key": `payload-fixture-${String(++sequence).padStart(12, "0")}`, ...(version !== undefined && { "If-Match": `"${version}"` }) }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  }
  const fields = employeeCode => ({ employeeCode, fullName: "Payload fixture employee", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-01-01" });
  let first;
  await t.test("invalid input returns field errors before the database constraint guard", async () => {
    const result = await write({ ...fields("INVALID"), userId: "bad-reference", dateOfBirth: "2026-02-30", alternateMobileNumber: "bad-phone" });
    assert.equal(result.status, 400); assert.ok(result.json.fieldErrors.userId); assert.ok(result.json.fieldErrors.dateOfBirth); assert.ok(result.json.fieldErrors.alternateMobileNumber);
    assert.doesNotMatch(JSON.stringify(result.json), /bad-reference|2026-02-30|bad-phone|CastError|stack/);
    assert.equal(await Employee.countDocuments({}), 0); assert.equal(await Operation.countDocuments({}), 0);
    for (const { collection, key, ...options } of HR_ALL_INDEXES) await ctx.mongoose.connection.db.collection(collection).createIndex(key, options);
  });
  await t.test("blank optional fields create several unlinked employees without null uniqueness conflicts", async () => {
    for (const [code, blank] of [["0001", ""], ["0002", null], ["0003", "  "]]) {
      const result = await write({ ...fields(code), userId: blank, linkedUserId: blank, reportingManager: blank, leavingDate: blank, dateOfBirth: blank, alternateMobileNumber: blank, email: blank, currentAddress: {}, permanentAddress: {}, emergencyContact: {}, bankDetails: { accountHolderName: " ", bankName: "", ifsc: "", accountNumber: "" }, documents: [], salaryDraft: null }, { actor: staff });
      assert.equal(result.status, 201, JSON.stringify(result.json)); first ||= result.json.data.employee;
      const row = await Employee.findById(result.json.data.employee.id).select("+documents +bankDetails +dateOfBirth");
      assert.equal(row.userId, null); assert.equal(row.reportingManager, null); assert.equal(row.bankDetails, undefined); assert.equal(row.dateOfBirth, undefined); assert.equal(row.documents.length, 0);
      assert.equal(row.employeeCode, code); assert.equal(row.joiningDate, "2026-01-01"); assert.equal(row.company, undefined);
    }
  });
  await t.test("complete optional data retains exact strings and dates, and empty bank edits keep its encrypted account", async () => {
    const result = await write({ dateOfBirth: " 1990-02-10 ", alternateMobileNumber: " 9876543211 ", email: " PAYLOAD@EXAMPLE.TEST ", currentAddress: { line1: " Fixture street ", city: "", country: " in " }, permanentAddress: { city: "Fixture city" }, emergencyContact: { fullName: "Fixture contact", relationship: "Family", mobileNumber: "9876543212" }, bankDetails: { accountHolderName: "Fixture", bankName: "Fixture bank", ifsc: " sbin0000001 ", accountNumber: " 001234567890 " }, leavingDate: "", reportingManager: "", salaryDraft: { monthlyAmountPaise: 1234567, effectiveFrom: "2026-01-01", revisionReason: "Fixture draft" } }, { id: first.id, version: first.version });
    assert.equal(result.status, 200, JSON.stringify(result.json)); first = result.json.data.employee;
    const before = await Employee.findById(first.id).select("+bankDetails +dateOfBirth +currentAddress +emergencyContact").lean();
    assert.equal(before.dateOfBirth, "1990-02-10"); assert.equal(before.currentAddress.country, "IN"); assert.equal(before.email, "payload@example.test");
    assert.equal(before.bankDetails.accountLast4, "7890"); assert.equal(before.bankDetails.ifsc, "SBIN0000001");
    assert.equal((await Salary.findOne({ employeeId: first.id })).monthlyPayablePaise, 1234567);
    const kept = await write({ fullName: "Updated fixture", bankDetails: {}, documents: null }, { id: first.id, version: first.version });
    assert.equal(kept.status, 200, JSON.stringify(kept.json)); first = kept.json.data.employee;
    const after = await Employee.findById(first.id).select("+bankDetails").lean(); assert.deepEqual(after.bankDetails, before.bankDetails);
    assert.doesNotMatch(JSON.stringify(kept.json), /accountNumber|encryptedAccount|001234567890|dateOfBirth/);
  });
  await t.test("partial sections, invalid dates and nonexistent references fail without writes or receipts", async () => {
    for (const [body, field] of [[{ bankDetails: { bankName: "Fixture bank" } }, "bankDetails.accountNumber"], [{ emergencyContact: { fullName: "Fixture" } }, "emergencyContact.mobileNumber"], [{ reportingManager: String(new ctx.mongoose.Types.ObjectId()) }, "reportingManager"], [{ userId: String(new ctx.mongoose.Types.ObjectId()) }, "userId"], [{ dateOfBirth: "2099-01-01" }, "dateOfBirth"], [{ leavingDate: "2025-01-01" }, "leavingDate"], [{ joiningDate: "2026-01-01T00:00:00Z" }, "joiningDate"], [{ documents: [{ storageKey: "private-document" }] }, "documents"]]) {
      const receipts = await Operation.countDocuments({}), result = await write(body, { id: first.id, version: first.version });
      assert.equal(result.status, 400, JSON.stringify(result.json)); assert.ok(result.json.fieldErrors[field], field);
      assert.equal(await Operation.countDocuments({}), receipts); assert.equal((await Employee.findById(first.id)).version, first.version);
      assert.doesNotMatch(JSON.stringify(result.json), /2099-01-01|2025-01-01|private-document|ciphertext|CastError/);
    }
  });
  await t.test("linkedUserId maps to userId with linking permission and a field-specific duplicate conflict", async () => {
    const denied = await write({ linkedUserId: owner.user.id }, { id: first.id, version: first.version, actor: staff }); assert.equal(denied.status, 403);
    const linked = await write({ linkedUserId: owner.user.id }, { id: first.id, version: first.version }); assert.equal(linked.status, 200); first = linked.json.data.employee;
    const duplicate = await write({ ...fields("LINKDUP"), userId: owner.user.id }); assert.equal(duplicate.status, 409); assert.ok(duplicate.json.fieldErrors.userId);
    assert.equal((await Employee.findById(first.id).lean()).linkedUserId, undefined); assert.equal((await User.findById(owner.user.id)).role, "SUPER_ADMIN");
  });
  await t.test("status changes retain their separate permission and exited statuses require an exit date", async () => {
    assert.equal((await write({ employmentStatus: "active" }, { id: first.id, version: first.version, actor: staff })).status, 403);
    const active = await write({ employmentStatus: "active" }, { id: first.id, version: first.version }); assert.equal(active.status, 200); first = active.json.data.employee;
    const invalid = await write({ employmentStatus: "resigned" }, { id: first.id, version: first.version }); assert.equal(invalid.status, 400); assert.ok(invalid.json.fieldErrors.leavingDate);
    const clear = await write({ userId: "", dateOfBirth: "", alternateMobileNumber: "", currentAddress: {}, emergencyContact: {}, bankDetails: null }, { id: first.id, version: first.version });
    assert.equal(clear.status, 200, JSON.stringify(clear.json)); const row = await Employee.findById(first.id).select("+bankDetails +dateOfBirth +currentAddress +emergencyContact");
    assert.equal(row.userId, null); assert.equal(row.bankDetails, null); assert.equal(row.dateOfBirth, null); assert.equal(row.alternateMobileNumber, null); assert.equal(row.currentAddress, null); assert.equal(row.emergencyContact, null);
  });
  await t.test("secure document uploads accept blank expiry dates and reject invalid provided dates before upload", async () => {
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
    const form = expiry => { const body = new FormData(); body.append("type", "identity_proof"); body.append("expiresOn", expiry); body.append("file", new Blob([pdf], { type: "application/pdf" }), "fixture.pdf"); return body; };
    const current = await Employee.findById(first.id), headers = { Authorization: `Bearer ${owner.token}`, "If-Match": `"${current.version}"`, "Idempotency-Key": "payload-document-blank-expiry-0001" };
    const uploads = ctx.cloudinary.uploads;
    const invalid = await fetch(`${ctx.base}/employees/${first.id}/documents`, { method: "POST", headers, body: form("2026-02-30") });
    assert.equal(invalid.status, 400); assert.ok((await invalid.json()).fieldErrors.documents); assert.equal(ctx.cloudinary.uploads, uploads);
    const valid = await fetch(`${ctx.base}/employees/${first.id}/documents`, { method: "POST", headers, body: form("  ") });
    assert.equal(valid.status, 201, JSON.stringify(await valid.clone().json()));
    const row = await Employee.findById(first.id).select("+documents"); assert.equal(row.documents.length, 1); assert.equal(row.documents[0].expiresOn, undefined);
    assert.equal(ctx.cloudinary.uploads, uploads + 1);
  });
});
