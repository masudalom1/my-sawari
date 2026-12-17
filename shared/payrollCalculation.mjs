import { calculateSalaryPreview } from "./salaryCalculation.mjs";
import { applicableAdvanceRecovery, planAdvanceRecoveries } from "./advanceRecovery.mjs";
import { adjustmentEffect, assertAdjustmentPayrollLimits, deductionPolicyErrors } from "./employeeAdjustments.mjs";
import { exactPaiseSum, payrollAmounts } from "./payrollMoney.mjs";

export const PAYROLL_ENGINE_VERSION = "employee-payroll-v1";
const sorted = rows => [...(rows || [])].sort((a, b) => String(a._id).localeCompare(String(b._id)));
export function canonicalPayrollJson(value) {
  if (value === undefined) return undefined;
  return JSON.stringify(value, (_, entry) => entry && Object.getPrototypeOf(entry) === Object.prototype ? Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))) : entry);
}
// Deterministic: all facts, including the company-local review date, are input.
// No database, current clock, provider, floating point ratios or frontend math.
function calculate(inputs) {
  const { period, employee, settings, asOfDate } = inputs;
  const additionalEarnings = sorted(inputs.adjustments).filter(row => row.approvalStatus === "approved" && row.payrollPeriod === period && String(row.employeeId) === String(employee._id) && !row.eligibilityErrors?.length && adjustmentEffect(row) > 0).map(row => ({ code: row.code, amountPaise: row.amountPaise }));
  const salary = calculateSalaryPreview({ ...inputs, structures: sorted(inputs.structures), attendance: [...(inputs.attendance || [])].sort((a, b) => a.localDate.localeCompare(b.localDate)), engine: true, additionalEarnings });
  const blockers = [...(inputs.sourceBlockers || []), ...salary.blockers], configuration = settings?.configuration;
  const snapshot = { salaryComponents: [], adjustments: [], recoveries: [], statutoryLines: [] };
  const breakdown = [], result = { period, engineVersion: PAYROLL_ENGINE_VERSION, asOfDate, ready: false, state: "review_required", sourceReady: Boolean(salary.sourceReady), blockers, salary, ...snapshot, breakdown, totals: null, disbursementAmountPaise: 0, deductionDeficitPaise: null, deferredAdvanceRecoveryPaise: null };
  for (const segment of salary.segments) for (const component of segment.components) {
    if (component.amountPaise !== null) snapshot.salaryComponents.push({ structureId: segment.structureId, code: component.code, label: component.label, type: component.type, monthlyAmountPaise: component.monthlyAmountPaise, amountPaise: component.amountPaise, proratable: component.proratable, segmentFrom: segment.from, segmentThrough: segment.through, divisorUnitsBps: salary.divisorDays * 10000, payableUnitsBps: segment.payableUnitsBps });
    breakdown.push({ category: component.type === "earning" ? component.category === "base" ? "earned_salary" : "allowance" : "salary_deduction", direction: component.type, code: component.code, label: component.label, amountPaise: component.amountPaise, sourceId: segment.structureId, from: segment.from, through: segment.through, dailyRate: component.dailyRate, ratio: component.ratio, proratedAmountPaise: component.proratedAmountPaise, absenceDeductionPaise: component.absenceDeductionPaise, explanation: component.proratable ? "Monthly component × approved payable ratio, rounded once; absence is already included." : "Calendar employment/revision proration; no attendance deduction." });
  }
  for (const row of sorted(inputs.adjustments)) {
    if (row.approvalStatus !== "approved" || row.payrollPeriod !== period || String(row.employeeId) !== String(employee._id)) continue;
    if (row.eligibilityErrors?.length) { blockers.push(...row.eligibilityErrors); continue; }
    snapshot.adjustments.push({ adjustmentId: String(row._id), code: row.code, kind: row.kind, amountPaise: row.amountPaise, reversal: row.entryType === "reversal" });
    breakdown.push({ category: row.adjustmentType === "overtime" ? "overtime" : row.kind, direction: adjustmentEffect(row) > 0 ? "earning" : "deduction", code: row.code, label: row.reason, amountPaise: row.amountPaise, sourceId: String(row._id), approvalReference: row.approvalReference, reversal: row.entryType === "reversal", explanation: "Exact approved adjustment amount; no second rounding or automatic award." });
  }
  if (!salary.sourceReady) { result.blockers = [...new Set(blockers)].slice(0, 200); return result; }
  if (salary.eligibleOvertimeMinutes > 0 && !inputs.adjustments?.some(row => row.adjustmentType === "overtime" && row.entryType !== "reversal" && row.approvalStatus === "approved" && !row.eligibilityErrors?.length)) blockers.push("Recorded eligible overtime needs a separately approved overtime amount; no rate has been assumed.");
  for (const line of salary.statutoryDeductions) {
    snapshot.statutoryLines.push({ code: line.code, amountPaise: line.amountPaise, method: line.method, ruleVersionReference: line.versionReference, ...(line.assessmentId && { assessmentId: line.assessmentId, assessmentRevision: line.assessmentRevision }) });
    breakdown.push({ category: "statutory", direction: "deduction", label: line.code, code: line.code, amountPaise: line.amountPaise, ruleVersionReference: line.versionReference, sourceId: line.assessmentId || String(settings._id), ...(line.basis && { basis: line.basis }), explanation: line.method === "external_reviewed" ? "Separately approved employee/month assessment." : line.method === "fixed_monthly" ? "Company-reviewed fixed monthly amount with its configured employment proration, rounding and cap." : "Company-reviewed rate applied once to explicitly configured salary and approved earning codes, using the recorded rounding and cap." });
  }
  const beforeRecovery = payrollAmounts(snapshot), advances = sorted(inputs.advances), scheduledRecoveryPaise = exactPaiseSum(advances.map(row => applicableAdvanceRecovery(row, row.facts, period)));
  let combinedCapacity = Number.MAX_SAFE_INTEGER;
  const policy = configuration?.deductionPolicy;
  if (beforeRecovery.deductionAmountPaise > 0 || scheduledRecoveryPaise > 0) {
    if (!policy || deductionPolicyErrors(policy).length) { blockers.push("Confirm the company's wage-period deduction limits and wage-base components before deductions or recovery."); combinedCapacity = 0; }
    else {
      const baseLines = snapshot.salaryComponents.filter(line => line.type === "earning" && policy.wageBaseCodes.includes(line.code));
      if (policy.wageBaseCodes.some(code => !baseLines.some(line => line.code === code)) || baseLines.some(line => line.amountPaise < 0)) { blockers.push("The reviewed deduction wage base is missing or negative."); combinedCapacity = 0; }
      else {
        const base = exactPaiseSum(baseLines.map(line => line.amountPaise)), cap = Number(BigInt(base) * BigInt(policy.maxTotalDeductionBps) / 10000n);
        combinedCapacity = Math.max(0, cap - beforeRecovery.deductionAmountPaise);
        if (beforeRecovery.deductionAmountPaise > cap) blockers.push("Mandatory deductions exceed the company-confirmed wage-period limit; review rather than dropping the excess.");
      }
    }
  }
  if (beforeRecovery.netPayablePaise >= 0) {
    const plan = planAdvanceRecoveries({ advances, period, availableNetPaise: beforeRecovery.netPayablePaise, configuration, maximumRecoveryPaise: combinedCapacity });
    if (plan.lines.length > 100) {
      result.sourceReady = false;
      result.blockers = [...new Set([...blockers, "More than 100 advance recovery lines require a reviewed allocation before this payroll can be materialized."])].slice(0, 200);
      return result;
    }
    blockers.push(...plan.blockers); snapshot.recoveries.push(...plan.lines);
    result.deferredAdvanceRecoveryPaise = scheduledRecoveryPaise - plan.totalRecoveryPaise;
    for (const line of plan.lines) breakdown.push({ category: "advance_recovery", direction: "deduction", code: "ADVANCE_RECOVERY", label: "Scheduled advance recovery", amountPaise: line.amountPaise, sourceId: line.advanceId, explanation: "Current period installment or one-time balance, capped by unreserved debt, salary capacity and approved company limits." });
  } else result.deferredAdvanceRecoveryPaise = scheduledRecoveryPaise;
  const rows = (inputs.adjustments || []).filter(row => snapshot.adjustments.some(line => line.adjustmentId === String(row._id)));
  try { assertAdjustmentPayrollLimits({ ...snapshot, configurationSnapshot: configuration }, rows); } catch (error) { blockers.push(error.message); }
  const totals = payrollAmounts(snapshot);
  if (totals.netPayablePaise < 0) blockers.push("Deductions exceed earnings. The full deficit is retained for review; no negative disbursement is allowed.");
  result.totals = totals; result.deductionDeficitPaise = Math.max(0, -totals.netPayablePaise);
  result.blockers = [...new Set(blockers)].slice(0, 200); result.ready = result.blockers.length === 0; result.state = result.ready ? "ready" : "review_required";
  result.disbursementAmountPaise = result.ready ? Math.max(0, totals.netPayablePaise) : 0;
  return result;
}
export function calculatePayroll(inputs) {
  try { return calculate(inputs); }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { period: inputs.period, engineVersion: PAYROLL_ENGINE_VERSION, asOfDate: inputs.asOfDate, ready: false, state: "review_required", sourceReady: false, blockers: ["Payroll arithmetic exceeds the exact supported range; review the source amounts."], salary: { segments: [], attendanceDays: [], statutoryDeductions: [], blockers: [], notes: [] }, salaryComponents: [], adjustments: [], recoveries: [], statutoryLines: [], breakdown: [], totals: null, disbursementAmountPaise: 0, deductionDeficitPaise: null, deferredAdvanceRecoveryPaise: null };
  }
}
