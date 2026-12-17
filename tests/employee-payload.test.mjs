import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { writeFields, writePermissions } from "../src/services/employeeContract.service.js";
import Employee from "../src/models/employee.model.js";
import { employeeSchemaErrorBody } from "../src/utils/employeeValidation.js";
import { employeeFormPayload } from "../../dashboard-my-sawari/utils/employeeManagement.mjs";

const base = () => ({ employeeCode: "0007", fullName: "Payload fixture", mobileNumber: "9876543210", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: "2026-01-01" });
const grants = Object.fromEntries(["employees.linkUser", "employees.deactivate", "employeePayrollProfiles.view", "employeePayrollProfiles.edit", "employeePayrollProfiles.viewBank"].map(key => [`page.${key}`, true]));

test("actual frontend payload and backend contract agree on blank optional fields", async () => {
  const values = { ...base(), reportingManager: "  ", userId: "", leavingDate: "", dateOfBirth: "", alternateMobileNumber: "", email: " ", currentAddress: { line1: " " }, permanentAddress: {}, emergencyContact: { fullName: "", relationship: "", mobileNumber: " " }, bankDetails: { accountHolderName: "", bankName: "", ifsc: "", accountNumber: "" }, documents: [] };
  const payload = employeeFormPayload(values, null, grants), fields = writeFields(payload, { create: true });
  assert.equal(payload.employeeCode, "0007"); assert.equal(fields.joiningDate, "2026-01-01");
  assert.deepEqual(fields, { ...base(), employmentStatus: "onboarding" });
  const actor = new mongoose.Types.ObjectId(), row = new Employee({ ...fields, createdBy: actor, updatedBy: actor });
  await row.validate(); assert.equal(row.userId, null); assert.equal(row.reportingManager, null); assert.equal(row.documents.length, 0);
  assert.doesNotThrow(() => employeeFormPayload({}));
  assert.throws(() => writeFields(employeeFormPayload({}), { create: true }), error => error.responseBody.fieldErrors.employeeCode && error.statusCode === 400);
});

test("direct API blanks are normalized without making optional sections mandatory", () => {
  for (const value of ["", "  ", null]) {
    const fields = writeFields({ ...base(), userId: value, reportingManager: value, leavingDate: value, dateOfBirth: value, alternateMobileNumber: value, email: value, currentAddress: value, permanentAddress: value, emergencyContact: value, bankDetails: value, documents: value, salaryDraft: value }, { create: true });
    assert.deepEqual(fields, { ...base(), employmentStatus: "onboarding" });
  }
  const fields = writeFields({ ...base(), bankDetails: {}, emergencyContact: {}, currentAddress: {}, permanentAddress: {}, salaryDraft: {}, documents: [] }, { create: true });
  assert.deepEqual(fields, { ...base(), employmentStatus: "onboarding" });
  assert.deepEqual(writeFields({ userId: " ", reportingManager: "", leavingDate: "", dateOfBirth: "", alternateMobileNumber: " ", email: "", currentAddress: {}, emergencyContact: {} }), { userId: null, reportingManager: null, leavingDate: null, dateOfBirth: null, alternateMobileNumber: null, email: null, currentAddress: null, emergencyContact: null });
});

test("provided references, partial groups, dates and salaries return safe field errors", () => {
  for (const [change, field] of [[{ userId: "not-an-id" }, "userId"], [{ linkedUserId: "not-an-id" }, "userId"], [{ reportingManager: {} }, "reportingManager"], [{ dateOfBirth: "2026-02-30" }, "dateOfBirth"], [{ leavingDate: "2026-02-01T00:00:00Z" }, "leavingDate"], [{ joiningDate: null }, "joiningDate"], [{ alternateMobileNumber: "bad" }, "alternateMobileNumber"], [{ email: "bad" }, "email"], [{ bankDetails: { bankName: "Fixture" } }, "bankDetails.accountNumber"], [{ emergencyContact: { fullName: "Fixture" } }, "emergencyContact.mobileNumber"], [{ salaryDraft: { monthlyAmountPaise: 1.5, effectiveFrom: "2026-01-01", revisionReason: "Fixture" } }, "salaryDraft.monthlyAmountPaise"], [{ documents: [{ storageKey: "private" }] }, "documents"]]) {
    assert.throws(() => writeFields({ ...base(), ...change }, { create: true }), error => error.statusCode === 400 && Boolean(error.responseBody.fieldErrors[field]));
  }
  const id = new mongoose.Types.ObjectId().toString();
  assert.equal(writeFields({ linkedUserId: ` ${id.toUpperCase()} ` }).userId, id);
  assert.throws(() => writeFields({ linkedUserId: id, userId: new mongoose.Types.ObjectId().toString() }), error => Boolean(error.responseBody.fieldErrors.userId));
  assert.ok(writePermissions(writeFields({ linkedUserId: id }), "update").includes("page.employees.linkUser"));
  assert.ok(writePermissions(writeFields({ employmentStatus: "active" }), "update").includes("page.employees.deactivate"));
  assert.equal(writePermissions(writeFields(base(), { create: true }), "create").includes("page.employees.deactivate"), false);
});

test("model fallback errors preserve paths without leaking employee values or validator internals", async () => {
  const row = new Employee({ ...base(), reportingManager: " ", userId: "", leavingDate: "", dateOfBirth: " ", alternateMobileNumber: " " });
  assert.equal(row.reportingManager, null); assert.equal(row.userId, null); assert.equal(row.leavingDate, null); assert.equal(row.alternateMobileNumber, null);
  row.fullName = "private-person"; row.dateOfBirth = "2026-12-01";
  try { await row.validate(); assert.fail("Expected validation"); }
  catch (error) { const response = employeeSchemaErrorBody(error); assert.ok(response.fieldErrors.dateOfBirth); assert.doesNotMatch(JSON.stringify(response), /private-person|2026-12-01|Path|Cast/); }
  const error = new mongoose.Error.CastError("ObjectId", "private-reference", "reportingManager");
  assert.ok(employeeSchemaErrorBody(error).fieldErrors.reportingManager);
  assert.doesNotMatch(JSON.stringify(employeeSchemaErrorBody(error)), /private-reference|ObjectId/);
});
