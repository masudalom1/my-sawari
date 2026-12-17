import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { hrErrorDiagnostic, markHrStage } from "../src/utils/hrDiagnostics.js";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";

test("HR diagnostics never copy messages, values, identifiers or arbitrary stack locations", () => {
  const req = { body: { fullName: "private-person", bankDetails: "private-account" }, headers: { authorization: "private-token" } };
  markHrStage(req, "index_constraints"); markHrStage(req, "private-person");
  const location = fileURLToPath(new URL("../src/services/employee.service.js", import.meta.url)).replaceAll("\\", "/");
  const error = new Error(`private-person\n    at ${location}:777:1\nprivate-account`);
  error.code = "private-account"; error.keyValue = { fullName: "private-person" };
  error.errorLabels = ["private-token", "TransientTransactionError"];
  error.stack = `${error.name}: ${error.message}\n    at save (${location}:90:3)\n    at unknown (C:/private-person/private-account.js:10:1)`;
  const details = hrErrorDiagnostic(req, error, 500);
  assert.doesNotMatch(JSON.stringify(details), /private-person|private-account|private-token|keyValue|777/);
  assert.equal(details.stage, "index_constraints"); assert.equal(details.transaction, "not_started");
  assert.deepEqual(details.frames, [{ file: "src/services/employee.service.js", line: 90, column: 3 }]);
  assert.deepEqual(details.labels, ["TransientTransactionError"]);
  markHrStage(req, "transaction_starting"); assert.equal(hrErrorDiagnostic(req, error, 500).transaction, "unconfirmed");
  markHrStage(req, "committed"); markHrStage(req, "response_read");
  assert.equal(hrErrorDiagnostic(req, error, 500).transaction, "committed");
  assert.equal(hrErrorDiagnostic(req, error, 500).diagnosticId, details.diagnosticId);
});

test("Add Employee missing-index failure is 503 before commit, with correlated sanitized source diagnostics", async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false" }); t.after(() => ctx.stop());
  const actor = await createUserAndLogin(ctx.base, { businessName: "Diagnostic fixture" });
  const captured = [], original = console.error;
  let response, body;
  console.error = (...args) => captured.push(args);
  try {
    response = await fetch(`${ctx.base}/employees`, { method: "POST", headers: {
      Authorization: `Bearer ${actor.token}`, "Content-Type": "application/json", "Idempotency-Key": "diagnostic-fixture-12345678",
    }, body: JSON.stringify({ employeeCode: "DIAG01", fullName: "private-person", mobileNumber: "9876543210",
      joiningDate: "2026-01-01", role: "Driver", department: "Operations", employmentType: "full_time" }) });
    body = await response.json();
  } finally { console.error = original; }
  assert.equal(response.status, 503); assert.equal(body.message, "Internal Server Error");
  assert.match(body.diagnosticId, /^[a-f0-9-]{36}$/); assert.equal(response.headers.get("x-hr-diagnostic-id"), body.diagnosticId);
  const diagnostic = captured.find(args => args[0] === "POST /api/v1/employees/:resource failed")?.[1];
  assert.ok(diagnostic); assert.equal(diagnostic.diagnosticId, body.diagnosticId);
  assert.equal(diagnostic.stage, "index_constraints"); assert.equal(diagnostic.transaction, "not_started");
  assert.equal(diagnostic.errorType, "ApiError"); assert.equal(diagnostic.reason, "HR_OPERATION_CONSTRAINTS_NOT_READY");
  assert.ok(diagnostic.frames.some(frame => frame.file === "src/services/hrConstraints.service.js"));
  assert.ok(diagnostic.frames.some(frame => frame.file === "src/services/hrOperation.service.js"));
  t.diagnostic(JSON.stringify({ status: response.status, errorType: diagnostic.errorType, reason: diagnostic.reason,
    stage: diagnostic.stage, transaction: diagnostic.transaction, frames: diagnostic.frames }));
  assert.equal(body.stack, null);
  assert.doesNotMatch(JSON.stringify(captured), /private-person|9876543210|diagnostic-fixture-12345678|Bearer/);
  for (const name of ["employees", "hrOperations", "employeeAuditLogs"]) assert.equal(await ctx.mongoose.connection.db.collection(name).countDocuments({}), 0);
  const status = await fetch(`${ctx.base}/hr/operations/employee.create/diagnostic-fixture-12345678`, {
    headers: { Authorization: `Bearer ${actor.token}` },
  });
  assert.equal(status.status, 200); assert.equal((await status.json()).data.status, "not_confirmed");
});
