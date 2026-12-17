import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceStatus, applicableAdvanceRecovery, planAdvanceRecoveries } from "../shared/advanceRecovery.mjs";
import { advanceFields, advancePaymentFields, advanceQuery } from "../src/services/advanceContract.service.js";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { employeeUploadWithLimits } from "../src/middlewares/employeeUpload.middleware.js";
const config = { policyVersion: 2, advanceRecoveryPriority: "oldest_disbursement", advanceRecovery: { maxNetPayBps: 10000, consentRequired: true, insufficientPay: "carry_forward" } };
const facts = extra => ({ disbursedAmountPaise: 100000, recoveredAmountPaise: 20000, remainingAmountPaise: 80000, reservedAmountPaise: 0, periodRecoveryPaise: 0, disbursedOn: "2026-01-31", ...extra });
const advance = extra => ({ _id: "a", contractVersion: 2, approvalStatus: "approved", recoveryType: "installment", recoveryStartPeriod: "2026-02", recoveryPriority: 1, scheduledRecoveryPaise: 10000, recoveryConsent: { confirmed: true, reference: "synthetic consent" }, facts: facts(), ...extra });
test("private payment upload accepts one details field and one proof within bounded multipart limits", async () => {
  const boundary = "advance-proof-fixture", bytes = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="data"\r\n\r\n{"amountPaise":100}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="proof.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nfixture\n%%EOF\n\r\n--${boundary}--\r\n`);
  const req = Readable.from([bytes]); req.headers = { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(bytes.length) }; req.method = "POST";
  await new Promise((resolve, reject) => employeeUploadWithLimits({ fields: 1, fieldSize: 4096, parts: 3 })(req, new EventEmitter(), error => { req.releaseEmployeeUpload?.(); error ? reject(error) : resolve(); }));
  assert.equal(JSON.parse(req.body.data).amountPaise, 100); assert.equal(req.file.mimetype, "application/pdf");
});
test("advance lifecycle is derived from cash and posted recovery facts", () => {
  const a = advance(); assert.equal(advanceStatus({ approvalStatus: "pending" }, facts()), "requested");
  assert.equal(advanceStatus(a, facts({ disbursedAmountPaise: 0 })), "approved"); assert.equal(advanceStatus(a, facts({ recoveredAmountPaise: 0 })), "disbursed");
  assert.equal(advanceStatus(a, facts()), "partially_recovered"); assert.equal(advanceStatus(a, facts({ remainingAmountPaise: 0 })), "fully_recovered"); assert.equal(advanceStatus({ approvalStatus: "cancelled" }, facts()), "cancelled");
});
test("installments apply once per selected period and never exceed unreserved debt", () => {
  const a = advance(); assert.equal(applicableAdvanceRecovery(a, a.facts, "2026-01"), 0); assert.equal(applicableAdvanceRecovery(a, a.facts, "2026-02"), 10000);
  assert.equal(applicableAdvanceRecovery(a, facts({ periodRecoveryPaise: 4000 }), "2026-02"), 6000); assert.equal(applicableAdvanceRecovery(a, facts({ periodRecoveryPaise: 10000 }), "2026-02"), 0);
  assert.equal(applicableAdvanceRecovery(a, facts({ remainingAmountPaise: 3000, reservedAmountPaise: 2000 }), "2026-02"), 1000);
  assert.equal(applicableAdvanceRecovery(a, facts({ disbursedOn: "2026-03-01" }), "2026-02"), 0);
  assert.equal(applicableAdvanceRecovery(advance({ recoveryType: "direct_only" }), a.facts, "2026-02"), 0);
});
test("one-time recovery follows remaining debt and carries only the unpaid balance forward", () => {
  const a = advance({ recoveryType: "one_time" }); let plan = planAdvanceRecoveries({ advances: [a], period: "2026-02", availableNetPaise: 30000, configuration: config }); assert.equal(plan.totalRecoveryPaise, 30000);
  a.facts = facts({ remainingAmountPaise: 50000 }); plan = planAdvanceRecoveries({ advances: [a], period: "2026-03", availableNetPaise: 100000, configuration: config }); assert.equal(plan.totalRecoveryPaise, 50000);
  a.facts = facts({ remainingAmountPaise: 0 }); assert.equal(planAdvanceRecoveries({ advances: [a], period: "2026-04", availableNetPaise: 100000, configuration: config }).totalRecoveryPaise, 0);
});
test("recovery policy, consent, exact caps and priority are respected across multiple advances", () => {
  const a = advance({ _id: "new", recoveryPriority: 1 }), b = advance({ _id: "old", recoveryPriority: 2, facts: facts({ disbursedOn: "2026-01-01" }) });
  let plan = planAdvanceRecoveries({ advances: [a, b], period: "2026-02", availableNetPaise: 30001, configuration: { ...config, advanceRecovery: { ...config.advanceRecovery, maxNetPayBps: 3333 } } }); assert.equal(plan.totalRecoveryPaise, 9999); assert.equal(plan.lines[0].advanceId, "old");
  plan = planAdvanceRecoveries({ advances: [a, b], period: "2026-02", availableNetPaise: 10000, configuration: { ...config, advanceRecoveryPriority: "explicit_approved_priority" } }); assert.equal(plan.lines[0].advanceId, "new");
  assert.equal(planAdvanceRecoveries({ advances: [a], period: "2026-02", availableNetPaise: 10000, configuration: null }).ready, false);
  assert.equal(applicableAdvanceRecovery(advance({ recoveryConsent: { confirmed: false } }), facts(), "2026-02"), 0);
  assert.equal(applicableAdvanceRecovery(advance({ contractVersion: undefined }), facts(), "2026-02"), 0);
});
test("advance contracts reject financial fractions, tenant selectors and mass assignment", () => {
  const body = { employeeId: "000000000000000000000001", requestedAmountPaise: 100000, requestedOn: "2026-01-31", reason: "Reviewed request", preferredPaymentMode: "cash", recoveryType: "installment", recoveryStartPeriod: "2026-02", scheduledRecoveryPaise: 10000, recoveryConsent: { confirmed: true, reference: "consent" } };
  assert.equal(advanceFields(body, "Asia/Kolkata").scheduledRecoveryPaise, 10000);
  for (const extra of [{ company: body.employeeId }, { approvedBy: body.employeeId }, { requestedAmountPaise: 0.1 }, { scheduledRecoveryPaise: 100001 }, { recoveryStartPeriod: "2025-12" }]) assert.throws(() => advanceFields({ ...body, ...extra }, "Asia/Kolkata"));
  assert.throws(() => advanceQuery({ employeeId: { $ne: null } })); assert.throws(() => advanceQuery({ company: "x" }));
  const payment = advancePaymentFields({ amountPaise: 100, method: "upi", paidOn: "2026-02-01", transactionReference: "abc-123", reviewReference: "review" }, "Asia/Kolkata"); assert.equal(payment.transactionReference, "ABC-123");
  assert.throws(() => advancePaymentFields({ ...payment, paidBy: body.employeeId }, "Asia/Kolkata"));
});
