export function exactPaiseSum(values) {
  let total = 0n;
  for (const value of values) { if (!Number.isSafeInteger(value)) throw new RangeError("Money must be exact integer paise"); total += BigInt(value); }
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Paise total exceeds the safe integer range");
  return Number(total);
}
export const adjustmentSign = (kind, reversal = false) => (["penalty", "deduction"].includes(kind) ? -1 : 1) * (reversal ? -1 : 1);
// Snapshot totals are shared by the engine, payroll model, settlement, reports
// and slips. Statutory lines never masquerade as an employee salary component.
export function payrollAmounts(payroll) {
  const earnings = [...(payroll.salaryComponents || []).filter(line => line.type === "earning").map(line => line.amountPaise), ...(payroll.adjustments || []).filter(line => adjustmentSign(line.kind, line.reversal) === 1).map(line => line.amountPaise)];
  const deductions = [...(payroll.salaryComponents || []).filter(line => line.type === "deduction").map(line => line.amountPaise), ...(payroll.adjustments || []).filter(line => adjustmentSign(line.kind, line.reversal) === -1).map(line => line.amountPaise), ...(payroll.recoveries || []).map(line => line.amountPaise), ...(payroll.statutoryLines || []).map(line => line.amountPaise)];
  return { grossAmountPaise: exactPaiseSum(earnings), deductionAmountPaise: exactPaiseSum(deductions), netPayablePaise: exactPaiseSum([...earnings, ...deductions.map(value => -value)]) };
}
export function salarySettlement(netPayablePaise, paidAmountPaise, posted = true) {
  const signedBalancePaise = posted ? exactPaiseSum([netPayablePaise, -paidAmountPaise]) : 0;
  return { paidAmountPaise, signedBalancePaise, outstandingBalancePaise: Math.max(0, signedBalancePaise), overpaymentAmountPaise: posted ? Math.max(0, -signedBalancePaise) : 0,
    paymentStatus: !posted ? "not_posted" : signedBalancePaise < 0 ? "overpaid" : signedBalancePaise === 0 ? "paid" : paidAmountPaise === 0 ? "unpaid" : "partially_paid" };
}
