// INR values are stored as rupees, like Vehicle.pricePerDay. All arithmetic
// uses integer paise; the bound also preserves two-decimal JSON round trips.
export const MAX_VEHICLE_OWNER_PAISE = 1_000_000_000_000_000;
export const VEHICLE_OWNER_PAYMENT_STATUSES = Object.freeze([
  "PAID", "UNPAID", "PARTIALLY_PAID", "OVERPAID",
]);

const invalid = (Type, field, message) => Object.assign(new Type(message), { field });

export function vehicleOwnerPaise(value, field = "Amount") {
  if (!["number", "string"].includes(typeof value) ||
      typeof value === "number" && !Number.isFinite(value)) {
    throw invalid(TypeError, field, `${field} must be a finite INR amount`);
  }
  const text = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    throw invalid(RangeError, field, `${field} must be nonnegative with at most two decimal places`);
  }
  const [whole, fraction = ""] = text.split(".");
  const paise = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (paise > BigInt(MAX_VEHICLE_OWNER_PAISE)) throw invalid(RangeError, field, `${field} exceeds safe INR precision`);
  return Number(paise);
}

export function vehicleOwnerRupees(paise, field = "Calculated amount") {
  if (!Number.isSafeInteger(paise) || Math.abs(paise) > MAX_VEHICLE_OWNER_PAISE) {
    throw invalid(RangeError, field, `${field} exceeds safe INR precision`);
  }
  return paise / 100;
}

export function vehicleOwnerInteger(value, field, min, max) {
  // Accept ordinary numeric form strings, but never booleans, null or blanks.
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
    throw invalid(RangeError, field, `${field} must be an integer from ${min} to ${max}`);
  }
  return number;
}

export function vehicleOwnerMonthDays(month, year) {
  month = vehicleOwnerInteger(month, "month", 1, 12);
  year = vehicleOwnerInteger(year, "year", 1, 9999);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function calculateVehicleOwnerAmounts(input) {
  const days = vehicleOwnerMonthDays(input.month, input.year);
  const applicableDays = vehicleOwnerInteger(input.applicableDays === undefined ? days : input.applicableDays,
    "applicableDays", 0, days);
  const availableDays = vehicleOwnerInteger(input.availableDays === undefined ? applicableDays : input.availableDays,
    "availableDays", 0, applicableDays);
  const money = name => vehicleOwnerPaise(input[name] === undefined ? 0 : input[name], name);
  money("rate"); // The agreed rate is independent of the editable carRent.
  const rent = money("carRent"), previous = money("extraPaidLastMonth"), expense = money("newExpenseMade");
  const paid = money("actualAmountPaid"), daily = money("ratePerDay");
  const reimbursement = money("expenseReimbursement");
  const raw = rent + reimbursement - previous - expense;
  const payable = Math.max(raw, 0), extra = Math.max(paid - payable, 0), balance = Math.max(payable - paid, 0);
  const paymentStatus = extra > 0 ? "OVERPAID" : balance === 0 ? "PAID" : paid === 0 ? "UNPAID" : "PARTIALLY_PAID";
  return {
    applicableDays, availableDays,
    rawPayable: vehicleOwnerRupees(raw, "rawPayable"),
    excessDeductionCredit: vehicleOwnerRupees(Math.max(-raw, 0), "excessDeductionCredit"),
    payable: vehicleOwnerRupees(payable), extraPaymentMade: vehicleOwnerRupees(extra),
    expensePlusPaid: vehicleOwnerRupees(expense + paid), balance: vehicleOwnerRupees(balance),
    maxRevenue: vehicleOwnerRupees(daily * applicableDays, "maxRevenue"),
    availableCarRevenue: vehicleOwnerRupees(daily * availableDays, "availableCarRevenue"),
    paymentStatus,
  };
}

// Read-only explanation of the same ledger calculation. The revenue day/rate
// inputs above are deliberately not treated as an owner-rent pricing policy.
export function vehicleOwnerRentBreakdown(input, { onboardingDate = null, maintenanceDays = 0 } = {}) {
  const amounts = calculateVehicleOwnerAmounts(input), days = vehicleOwnerMonthDays(input.month, input.year);
  const monthKey = `${String(input.year).padStart(4, "0")}-${String(input.month).padStart(2, "0")}`;
  const beforeOnboarding = !onboardingDate ? null : onboardingDate < `${monthKey}-01` ? 0
    : onboardingDate > `${monthKey}-${days}` ? days : Number(onboardingDate.slice(-2)) - 1;
  const money = field => vehicleOwnerPaise(input[field] ?? 0, field);
  const appliedExpenses = money("appliedExpenseDeductions"), expenseTotal = money("newExpenseMade");
  if (appliedExpenses > expenseTotal) throw new RangeError("Applied expenses exceed the saved expense total");
  return {
    policy: "FIXED_MONTHLY_MANUAL_ADJUSTMENTS", dayBasedRentApplied: false,
    monthlyContractualRent: vehicleOwnerRupees(money("rate")), totalCalendarDays: days, onboardingDate,
    eligibleRentDays: beforeOnboarding === null ? null : days - beforeOnboarding,
    nonEligibleDaysBeforeOnboarding: beforeOnboarding,
    maintenanceDays: vehicleOwnerInteger(maintenanceDays, "maintenanceDays", 0, days),
    deductibleMaintenanceDays: 0, finalPayableRentDays: null, dailyOwnerRent: null,
    grossPayableRent: vehicleOwnerRupees(money("carRent")), maintenanceDayDeduction: 0,
    recoverableOwnerExpenseAmount: vehicleOwnerRupees(appliedExpenses),
    reimbursementAdjustments: vehicleOwnerRupees(money("expenseReimbursement")), otherApprovedAdjustments: null,
    otherManualDeductions: vehicleOwnerRupees(expenseTotal - appliedExpenses),
    priorExtraPaidCredit: vehicleOwnerRupees(money("extraPaidLastMonth")),
    netPayableRent: amounts.payable, totalPaid: vehicleOwnerRupees(money("actualAmountPaid")),
    remainingBalance: amounts.balance, overpaidAmount: amounts.extraPaymentMade,
    excessDeductionCredit: amounts.excessDeductionCredit, paymentStatus: amounts.paymentStatus,
  };
}
