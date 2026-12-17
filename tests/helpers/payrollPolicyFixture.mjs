export function payrollPolicyFixture(overrides = {}) {
  return { policyVersion: 2, currency: "INR", timezone: "Asia/Kolkata", cycle: "monthly",
    paymentDue: { dayOfMonth: 5, monthOffset: 1, nonWorkingDayRule: "calendar_day" }, salaryDivisor: { basis: "calendar_days" }, weeklyOff: [0], holidayCalendar: [],
    paidLeave: { approvalRequired: true, paidTypes: ["annual"] }, halfDay: { paidFractionBps: 5000, remainingTreatment: "unpaid" },
    unpaidAbsence: "prorate_once", joiningLeavingProration: "inclusive_approved_dates", fixedDivisorMode: "calendar_proration_then_loss_of_pay",
    rounding: { mode: "half_up", incrementPaise: 1, stage: "segment_component" }, incentiveApproval: { required: true, policyReference: "synthetic-test-policy" }, lawfulDeductionApproval: { required: true, policyReference: "synthetic-test-policy" },
    advanceRecoveryPriority: "oldest_disbursement", advanceRecovery: { maxNetPayBps: 2000, consentRequired: true, insufficientPay: "carry_forward" },
    statutoryDeductions: { reviewStatus: "approved", reviewReference: "synthetic-test-review", companyConfirmed: true, obligations: ["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"].map(code => ({ code, applicable: false })), rules: [] }, approvalWorkflow: { separateApprover: true, preventSelfApproval: true }, ...overrides };
}
export function salaryFixture(overrides = {}) {
  return { _id: "000000000000000000000101", contractVersion: 2, revision: 1, status: "approved", effectiveFrom: "2026-01-01", paymentCycle: "company", overtimeEligible: false, applicableStatutoryCodes: [], components: [{ code: "BASIC", label: "Base", category: "base", type: "earning", monthlyAmountPaise: 310000, proratable: true }], ...overrides };
}
