import { test } from "node:test";
import assert from "node:assert/strict";
import { ADJUSTMENT_TYPES, adjustmentEffect, deductionPolicyErrors, assertAdjustmentDeduction, assertAdjustmentPayrollLimits } from "../shared/employeeAdjustments.mjs";
import { payrollAmounts } from "../src/models/employeePayroll.model.js";
import { payrollConfigurationReadiness } from "../shared/payrollConfiguration.mjs";
import { payrollPolicyFixture } from "./helpers/payrollPolicyFixture.mjs";
export const deductionPolicy = () => ({ companyConfirmed: true, jurisdiction: "Synthetic company jurisdiction", legalReviewReference: "Synthetic legal review", wageBaseCodes: ["BASIC"], maxTotalDeductionBps: 5000, maxFineBps: 200, rules: [{ code: "AUTH", kind: "deduction", label: "Synthetic authorized deduction", legalBasis: "Reviewed authority fixture", authorizationReference: "Approved rule fixture", maxPerAdjustmentPaise: 2000, maxPerPeriodPaise: 3000 }] });
const negative = () => ({ kind: "deduction", entryType: "standard", amountPaise: 1500, deductionAuthorization: { policyCode: "AUTH", lawfulConfirmed: true, authorizationReference: "Fixture authorization", employeeNoticeReference: "Notice fixture", employeeResponseReference: "Response fixture" } });
test("adjustment types and reversals produce exact, opposite payroll effects", () => {
  assert.equal(Object.keys(ADJUSTMENT_TYPES).length, 8);
  for (const kind of Object.values(ADJUSTMENT_TYPES)) assert.equal(adjustmentEffect({ kind, entryType: "standard" }), -adjustmentEffect({ kind, entryType: "reversal" }));
  const payroll = { salaryComponents: [{ type: "earning", amountPaise: 10000 }], recoveries: [], adjustments: [{ kind: "bonus", amountPaise: 1000, reversal: true }, { kind: "penalty", amountPaise: 400, reversal: true }] };
  assert.deepEqual(payrollAmounts(payroll), { grossAmountPaise: 10400, deductionAmountPaise: 1000, netPayablePaise: 9400 });
});
test("deductions fail closed without reviewed rules and individual employee process evidence", () => {
  assert.throws(() => assertAdjustmentDeduction(negative(), {}), /company-confirmed/);
  const config = payrollPolicyFixture({ deductionPolicy: deductionPolicy() });
  assert.equal(deductionPolicyErrors(config.deductionPolicy).length, 0); assertAdjustmentDeduction(negative(), config);
  assert.throws(() => assertAdjustmentDeduction({ ...negative(), amountPaise: 2001 }, config), /per-adjustment/);
  assert.throws(() => assertAdjustmentDeduction({ ...negative(), deductionAuthorization: { ...negative().deductionAuthorization, employeeResponseReference: "" } }, config), /employee notice/);
  assert.equal(payrollConfigurationReadiness(payrollPolicyFixture({ deductionPolicy: { ...deductionPolicy(), maxTotalDeductionBps: 5001 } })).ready, false);
  assert.equal(deductionPolicyErrors({ ...deductionPolicy(), maxFineBps: 301 }).length, 1);
});
test("all payroll deductions share the reviewed wage-period cap and exact per-rule limits", () => {
  const payroll = { configurationSnapshot: { deductionPolicy: deductionPolicy() }, salaryComponents: [{ code: "BASIC", type: "earning", amountPaise: 10000 }, { code: "TAX", type: "deduction", amountPaise: 2000 }], recoveries: [{ amountPaise: 1000 }] };
  assertAdjustmentPayrollLimits(payroll, [negative()]);
  assert.throws(() => assertAdjustmentPayrollLimits({ ...payroll, recoveries: [{ amountPaise: 1600 }] }, [negative()]), /Combined/);
  assert.throws(() => assertAdjustmentPayrollLimits({ ...payroll, salaryComponents: [payroll.salaryComponents[0]], recoveries: [] }, [negative(), negative(), negative()]), /wage-period amount/);
  assert.throws(() => assertAdjustmentPayrollLimits({ ...payroll, salaryComponents: [{ code: "OTHER", type: "earning", amountPaise: 10000 }] }, [negative()]), /wage-base/);
});
test("fine totals have their own wage-period ceiling in addition to general deduction limits", () => {
  const policy = deductionPolicy(); policy.rules.push({ ...policy.rules[0], code: "FINE", kind: "penalty" });
  const payroll = { configurationSnapshot: { deductionPolicy: policy }, salaryComponents: [{ code: "BASIC", type: "earning", amountPaise: 10000 }], recoveries: [] };
  const fine = { ...negative(), kind: "penalty", amountPaise: 100, deductionAuthorization: { ...negative().deductionAuthorization, policyCode: "FINE" } };
  assertAdjustmentPayrollLimits(payroll, [fine, fine]);
  assert.throws(() => assertAdjustmentPayrollLimits(payroll, [fine, fine, fine]), /Total fines/);
});
