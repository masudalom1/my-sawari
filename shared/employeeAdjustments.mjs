export const ADJUSTMENT_TYPES = Object.freeze({ performance_incentive: "incentive", sales_incentive: "incentive", booking_incentive: "incentive", attendance_bonus: "bonus", overtime: "bonus", other_bonus: "bonus", authorized_penalty: "penalty", authorized_deduction: "deduction" });
export const adjustmentEffect = row => (["penalty", "deduction"].includes(row.kind) ? -1 : 1) * (row.entryType === "reversal" ? -1 : 1);
const text = value => typeof value === "string" && Boolean(value.trim());
const money = value => Number.isSafeInteger(value) && value > 0;
export function deductionPolicyErrors(policy) {
  if (!policy) return [];
  const errors = [];
  if (policy.companyConfirmed !== true || !text(policy.jurisdiction) || !text(policy.legalReviewReference)) errors.push("deductionPolicy.review");
  if (!Array.isArray(policy.wageBaseCodes) || !policy.wageBaseCodes.length || policy.wageBaseCodes.length > 50 || new Set(policy.wageBaseCodes).size !== policy.wageBaseCodes.length || policy.wageBaseCodes.some(code => !/^[A-Z][A-Z0-9_]{0,63}$/.test(code))) errors.push("deductionPolicy.wageBaseCodes");
  // Conservative technical ceilings, not a determination of legal applicability.
  // The company's legal review must establish narrower limits and eligible bases.
  if (!Number.isInteger(policy.maxTotalDeductionBps) || policy.maxTotalDeductionBps < 0 || policy.maxTotalDeductionBps > 5000 || !Number.isInteger(policy.maxFineBps) || policy.maxFineBps < 0 || policy.maxFineBps > 300 || policy.maxFineBps > policy.maxTotalDeductionBps) errors.push("deductionPolicy.limits");
  if (!Array.isArray(policy.rules) || policy.rules.length > 20 || new Set(policy.rules.map(rule => rule.code)).size !== policy.rules.length || policy.rules.some(rule => !/^[A-Z][A-Z0-9_]{0,39}$/.test(rule.code) || !["penalty", "deduction"].includes(rule.kind) || !text(rule.label) || !text(rule.legalBasis) || !text(rule.authorizationReference) || !money(rule.maxPerAdjustmentPaise) || !money(rule.maxPerPeriodPaise) || rule.maxPerAdjustmentPaise > rule.maxPerPeriodPaise)) errors.push("deductionPolicy.rules");
  return errors;
}
export function assertAdjustmentDeduction(row, configuration) {
  if (adjustmentEffect(row) > 0) return;
  const policy = configuration?.deductionPolicy, authorization = row.deductionAuthorization;
  if (!policy || deductionPolicyErrors(policy).length) throw new Error("A company-confirmed lawful deduction policy and limits are required");
  const rule = policy.rules.find(rule => rule.code === authorization?.policyCode && rule.kind === (row.kind === "penalty" && row.entryType !== "reversal" ? "penalty" : "deduction"));
  if (!rule || authorization?.lawfulConfirmed !== true || !text(authorization.authorizationReference) || !text(authorization.employeeNoticeReference) || !text(authorization.employeeResponseReference)) throw new Error("Document the lawful policy, individual authorization, employee notice and response review");
  if (row.amountPaise > rule.maxPerAdjustmentPaise) throw new Error("Adjustment exceeds its authorized per-adjustment deduction limit");
  return rule;
}
export function assertAdjustmentPayrollLimits(payroll, rows) {
  const negatives = rows.filter(row => adjustmentEffect(row) < 0);
  if (!negatives.length) return;
  const configuration = payroll.configurationSnapshot, policy = configuration?.deductionPolicy;
  for (const row of negatives) assertAdjustmentDeduction(row, configuration);
  const sum = values => values.reduce((total, value) => total + BigInt(value), 0n);
  const base = sum(payroll.salaryComponents.filter(line => line.type === "earning" && policy.wageBaseCodes.includes(line.code)).map(line => line.amountPaise));
  if (base <= 0n || policy.wageBaseCodes.some(code => !payroll.salaryComponents.some(line => line.type === "earning" && line.code === code))) throw new Error("Reviewed deduction wage-base components are missing from this payroll");
  const allDeductions = sum(payroll.salaryComponents.filter(line => line.type === "deduction").map(line => line.amountPaise)) + sum(negatives.map(row => row.amountPaise)) + sum(payroll.recoveries.map(line => line.amountPaise)) + sum((payroll.statutoryLines || []).map(line => line.amountPaise));
  if (allDeductions > base * BigInt(policy.maxTotalDeductionBps) / 10000n) throw new Error("Combined payroll deductions and advance recoveries exceed the reviewed wage-period limit");
  const fines = negatives.filter(row => row.kind === "penalty" && row.entryType !== "reversal");
  if (sum(fines.map(row => row.amountPaise)) > base * BigInt(policy.maxFineBps) / 10000n) throw new Error("Total fines exceed the reviewed wage-period fine limit");
  for (const rule of policy.rules) if (sum(negatives.filter(row => row.deductionAuthorization.policyCode === rule.code).map(row => row.amountPaise)) > BigInt(rule.maxPerPeriodPaise)) throw new Error("Deductions exceed the policy's wage-period amount limit");
}
