import { test } from "node:test";
import assert from "node:assert/strict";
import { BASIC_FIELDS, basicEmployee, expectedVersion, includePermissions, listingQuery, readIncludes, writeFields, writePermissions } from "../src/services/employeeContract.service.js";
import { PERMISSIONS as P } from "../src/config/rbacPermissions.js";
import { employeeSummaryKey } from "../src/services/employee.service.js";
import { safeRequestLogPath } from "../src/utils/requestLogging.js";
import { assertEmployeeAssetKey, prepareEmployeeFile } from "../src/services/employeeAssets.service.js";
import { profileDataQuery } from "../src/services/employeeProfileData.service.js";

test("salary drafts reject floating point amounts and approval mass assignment", () => {
  const salaryDraft = { monthlyAmountPaise: 2500011, effectiveFrom: "2026-12-01", revisionReason: "Annual review" };
  assert.deepEqual(writeFields({ salaryDraft }).salaryDraft, salaryDraft);
  assert.ok(writePermissions({ salaryDraft }, "update").includes(P.compensation.create));
  assert.ok(writePermissions({ salaryDraft }, "update").includes(P.compensation.view));
  for (const change of [{ monthlyAmountPaise: 1.1 }, { monthlyAmountPaise: Number.MAX_SAFE_INTEGER + 1 }, { monthlyAmountPaise: "25000" }, { monthlyAmountPaise: -1 }, { status: "approved" }, { revision: 9 }, { approvedBy: "actor" }, { revisionReason: " " }, { effectiveFrom: "2026-02-30" }]) assert.throws(() => writeFields({ salaryDraft: { ...salaryDraft, ...change } }), error => error.statusCode === 400);
});

test("profile period defaults use company timezone and reject tenant selectors", () => {
  const result = profileDataQuery({ section: "summary" }, "Asia/Kolkata", new Date("2026-11-30T20:00:00Z"));
  assert.equal(result.period, "2026-12"); assert.equal(result.asOfDate, "2026-12-01");
  assert.equal(profileDataQuery({ section: "attendance", period: "2028-02" }, "UTC").through, "2028-02-29");
  for (const query of [{ section: "salary", company: "foreign" }, { section: "salary", period: "2026-00" }, { section: "salary", limit: "999" }, { section: "salary", before: "1" }, { section: "summary", limit: "25" }, { section: "bank" }, { section: ["salary"] }]) assert.throws(() => profileDataQuery(query, "UTC"), error => error.statusCode === 400);
});

test("employee commands reject mass assignment and separate private write grants", () => {
  for (const body of [{ company: "foreign" }, { password: "secret" }, { permissions: [] }, { profileImage: "https://untrusted.invalid" }, { documents: [] }, { salaryStructure: null }, { $set: { fullName: "Name" } }]) assert.throws(() => writeFields(body), error => error.statusCode === 400);
  assert.ok(BASIC_FIELDS.includes("role")); assert.equal(writeFields({ role: "SUPER_ADMIN" }).role, "SUPER_ADMIN");
  const privatePermissions = writePermissions({ dateOfBirth: "2000-01-01" }, "update"); assert.ok(privatePermissions.includes(P.employeePayrollProfiles.edit));
  const bankPermissions = writePermissions({ bankDetails: null }, "update"); assert.ok(bankPermissions.includes(P.employeePayrollProfiles.viewBank));
  assert.ok(writePermissions({ userId: null }, "update").includes(P.employees.linkUser));
  assert.ok(writePermissions({ employmentStatus: "suspended" }, "status").includes(P.employees.deactivate));
  const form = Object.assign(Object.create(null), { fullName: "Test Employee" }); assert.equal(writeFields(form).fullName, "Test Employee");
});
test("private profile includes require distinct explicit permissions", () => {
  assert.deepEqual(includePermissions(readIncludes({ include: "private,bank,salary,documents" })), [P.employeePayrollProfiles.view, P.employeePayrollProfiles.viewBank, P.compensation.view, P.employeeDocuments.view]);
  for (const query of [{ include: ["private"] }, { include: "bank,bank" }, { include: "password" }, { fields: "bankDetails" }]) assert.throws(() => readIncludes(query));
});
test("employee versions and query filters are bounded and injection-safe", () => {
  assert.equal(expectedVersion('"123"'), 123);
  assert.throws(() => expectedVersion(), error => error.statusCode === 428);
  for (const value of ['W/"1"', "1", '"-1"', '"01"', '"9007199254740992"']) assert.throws(() => expectedVersion(value));
  for (const query of [{ role: { $ne: "Driver" } }, { limit: "101" }, { page: "1000", limit: "100" }, { joiningFrom: "2026-02-30" }, { after: "E001", page: "1" }]) assert.throws(() => listingQuery(query));
  const filter = listingQuery({ q: "Al.*" }).filter;
  assert.equal(filter.$or[0].searchName.test("ALICE"), false); assert.equal(filter.$or[0].searchName.test("AL.*NAME"), true);
});
test("basic DTOs and request logs never copy private employee fields", () => {
  const dto = basicEmployee({ _id: "employee", employeeCode: "E001", fullName: "Test", dateOfBirth: "2000-01-01", bankDetails: { accountNumber: "private" }, documents: [{ storageKey: "private" }], salaryStructure: "private", currentAddress: { line1: "private" }, company: "private" });
  assert.doesNotMatch(JSON.stringify(dto), /dateOfBirth|bankDetails|documents|salaryStructure|currentAddress|company|private/);
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/employees/private-id/documents/private-file?include=bank" }), "/api/v1/employees/:resource");
});
test("summary cache keys bind permission revision, identity, grants and regex values", () => {
  const req = { hrActor: { userId: "user-a" }, user: { role: "ADMIN", permissionVersion: 1 }, get: () => "session-a" }, access = { effectivePermissions: { [P.employees.view]: true } };
  const key = employeeSummaryKey(req, listingQuery({ q: "Alice" }).filter, access);
  assert.notEqual(key, employeeSummaryKey(req, listingQuery({ q: "Bob" }).filter, access));
  assert.notEqual(key, employeeSummaryKey({ ...req, user: { ...req.user, permissionVersion: 2 } }, listingQuery({ q: "Alice" }).filter, access));
  assert.notEqual(key, employeeSummaryKey({ ...req, hrActor: { userId: "user-b" } }, listingQuery({ q: "Alice" }).filter, access));
  assert.notEqual(key, employeeSummaryKey(req, listingQuery({ q: "Alice" }).filter, { effectivePermissions: { ...access.effectivePermissions, [P.employeeDocuments.view]: true } }));
});
test("employee asset validation rejects other employee keys and invalid image contents", async () => {
  const key = "my-sawari/hr/employees/000000000000000000000001/12345678-1234-1234-1234-123456789abc.webp";
  assert.doesNotThrow(() => assertEmployeeAssetKey(key, "000000000000000000000001"));
  assert.throws(() => assertEmployeeAssetKey(key, "000000000000000000000002"));
  await assert.rejects(prepareEmployeeFile({ mimetype: "image/jpeg", buffer: Buffer.from([255, 216, 255, 0]) }), error => error.statusCode === 400);
  await assert.rejects(prepareEmployeeFile({ mimetype: "image/png", buffer: Buffer.from("%PDF-1.4\n%%EOF") }), error => error.statusCode === 400);
  await assert.rejects(prepareEmployeeFile({ mimetype: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF") }, { profile: true }), error => error.statusCode === 400);
});
