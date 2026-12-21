import { calculateVehicleOwnerAmounts, vehicleOwnerMonthDays, vehicleOwnerPaise, vehicleOwnerRupees, vehicleOwnerRentBreakdown } from "../utils/vehicleOwnerCalculations.js";

// Owner rent only. Vehicle rate/day, available days and revenue continue through
// the existing calculator. Price a rational fraction once, in integer paise;
// rounding the displayed daily rate first would lose money in a full month.
const prorate = (paise, units, divisor) => Number((BigInt(paise) * BigInt(units) + BigInt(Math.floor(divisor / 2))) / BigInt(divisor));
const uniqueDays = (values, eligible) => [...new Set(values || [])].filter(value => eligible.has(value));

export function calculateOwnerRentSettlement(input) {
  const existing = calculateVehicleOwnerAmounts(input), terms = input.ownerRentTerms;
  if (terms?.version !== 1) return { amounts: existing, breakdown: vehicleOwnerRentBreakdown(input) };
  const calendarDays = vehicleOwnerMonthDays(input.month, input.year);
  const monthKey = `${String(input.year).padStart(4, "0")}-${String(input.month).padStart(2, "0")}`;
  const eligible = new Set(Array.from({ length: calendarDays }, (_, index) => `${monthKey}-${String(index + 1).padStart(2, "0")}`)
    .filter(value => value >= terms.onboardingDate));
  const maintenance = uniqueDays(terms.maintenanceDates, eligible), deductible = uniqueDays(terms.deductibleMaintenanceDates, new Set(maintenance));
  const eligibleDays = eligible.size, payableDays = eligibleDays - deductible.length;
  const money = field => vehicleOwnerPaise(input[field] ?? 0, field);
  const monthly = money("rate"), base = prorate(monthly, payableDays, calendarDays), gross = prorate(monthly, eligibleDays, calendarDays);
  const appliedExpenses = money("appliedExpenseDeductions"), expenseTotal = money("newExpenseMade"), reimbursement = money("expenseReimbursement"), paid = money("actualAmountPaid");
  if (appliedExpenses > expenseTotal) throw new RangeError("Applied expenses exceed the saved expense total");
  // Retain the existing one-off carRent override, manual expenses and prior
  // credit as signed manual adjustments, rather than charging them twice.
  const baseAdjustment = money("carRent") - monthly;
  const manualExpenses = expenseTotal - appliedExpenses, priorCredit = money("extraPaidLastMonth");
  const manual = baseAdjustment - manualExpenses - priorCredit;
  const raw = base - appliedExpenses + reimbursement + manual;
  const balance = Math.max(raw - paid, 0), overpaid = Math.max(paid - raw, 0);
  // A zero charge (before onboarding or after approved deductions) is not a
  // recorded payment. Preserve credit/overpayment under the signed formula.
  const paymentStatus = overpaid > 0 ? "OVERPAID" : paid === 0 ? "UNPAID" : balance === 0 ? "PAID" : "PARTIALLY_PAID";
  const amounts = { ...existing, rawPayable: vehicleOwnerRupees(raw), payable: vehicleOwnerRupees(raw),
    balance: vehicleOwnerRupees(balance), extraPaymentMade: vehicleOwnerRupees(overpaid),
    excessDeductionCredit: vehicleOwnerRupees(Math.max(-raw, 0)), paymentStatus };
  return { amounts, breakdown: {
    policy: "PRORATED_OWNER_RENT_V1", dayBasedRentApplied: true, onboardingDate: terms.onboardingDate,
    monthlyContractualRent: vehicleOwnerRupees(monthly), totalCalendarDays: calendarDays,
    eligibleRentDays: eligibleDays, nonEligibleDaysBeforeOnboarding: calendarDays - eligibleDays,
    maintenanceDays: maintenance.length, deductibleMaintenanceDays: deductible.length, finalPayableRentDays: payableDays,
    dailyOwnerRent: vehicleOwnerRupees(monthly) / calendarDays,
    dailyRateFraction: { monthlyRentPaise: monthly, calendarDays },
    grossPayableRent: vehicleOwnerRupees(gross), maintenanceDayDeduction: vehicleOwnerRupees(gross - base),
    basePayableRent: vehicleOwnerRupees(base), recoverableOwnerExpenseAmount: vehicleOwnerRupees(appliedExpenses),
    reimbursementAdjustments: vehicleOwnerRupees(reimbursement), otherApprovedAdjustments: vehicleOwnerRupees(manual),
    signedManualAdjustments: vehicleOwnerRupees(manual), monthlyRentAdjustment: vehicleOwnerRupees(baseAdjustment),
    otherManualDeductions: vehicleOwnerRupees(manualExpenses), priorExtraPaidCredit: vehicleOwnerRupees(priorCredit),
    netPayableRent: amounts.payable, totalPaid: vehicleOwnerRupees(paid), remainingBalance: amounts.balance,
    overpaidAmount: amounts.extraPaymentMade, excessDeductionCredit: amounts.excessDeductionCredit, paymentStatus,
    calculatedAt: terms.refreshedAt,
  } };
}
