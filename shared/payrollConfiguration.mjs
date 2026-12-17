import { deductionPolicyErrors } from "./employeeAdjustments.mjs";
// A contract only. No rate, penalty, pay date, or attendance policy is activated.
export const PAYROLL_CONFIGURATION_VERSION = 2;
export const STATUTORY_CODES = Object.freeze(["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"]);
export const PAYROLL_CONFIGURATION_REQUIREMENTS = Object.freeze([
  "cycle", "paymentDue", "salaryDivisor", "weeklyOff", "paidLeave", "halfDay", "unpaidAbsence",
  "joiningLeavingProration", "incentiveApproval", "lawfulDeductionApproval", "advanceRecoveryPriority",
  "statutoryDeductions", "approvalWorkflow",
]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const approved = value => object(value) && value.required === true && typeof value.policyReference === "string" && value.policyReference.trim().length > 0;
export function payrollConfigurationReadiness(config) {
  const requirements = [...PAYROLL_CONFIGURATION_REQUIREMENTS, ...(config?.policyVersion === 2 ? ["holidayCalendar", "rounding", "fixedDivisorMode", "advanceRecovery"] : [])];
  const missing = requirements.filter(key => config?.[key] === undefined || config[key] === null);
  const invalid = [];
  if (!object(config)) return { ready: false, missing, invalid };
  invalid.push(...deductionPolicyErrors(config.deductionPolicy));
  const checks = {
    cycle: value => value === "monthly",
    paymentDue: value => object(value) && Number.isInteger(value.dayOfMonth) && value.dayOfMonth >= 1 && value.dayOfMonth <= 31 && [0, 1].includes(value.monthOffset) && ["preceding_working_day", "calendar_day"].includes(value.nonWorkingDayRule),
    salaryDivisor: value => object(value) && ["calendar_days", "working_days", "fixed"].includes(value.basis) && (value.basis !== "fixed" || Number.isInteger(value.days) && value.days >= 1 && value.days <= 31),
    weeklyOff: value => Array.isArray(value) && new Set(value).size === value.length && value.every(day => Number.isInteger(day) && day >= 0 && day <= 6),
    paidLeave: value => object(value) && value.approvalRequired === true && Array.isArray(value.paidTypes) && value.paidTypes.every(type => typeof type === "string" && type.length > 0),
    halfDay: value => object(value) && Number.isInteger(value.paidFractionBps) && value.paidFractionBps >= 0 && value.paidFractionBps <= 10000 && ["unpaid", "approved_leave"].includes(value.remainingTreatment),
    unpaidAbsence: value => value === "prorate_once",
    joiningLeavingProration: value => value === "inclusive_approved_dates",
    incentiveApproval: approved,
    lawfulDeductionApproval: approved,
    advanceRecoveryPriority: value => ["oldest_disbursement", "explicit_approved_priority"].includes(value),
    statutoryDeductions: value => object(value) && value.reviewStatus === "approved" && typeof value.reviewReference === "string" && value.reviewReference.trim().length > 0 && Array.isArray(value.rules) && value.rules.every(rule => object(rule) && typeof rule.code === "string" && rule.code.length > 0 && typeof rule.versionReference === "string" && rule.versionReference.length > 0),
    approvalWorkflow: value => object(value) && value.separateApprover === true && value.preventSelfApproval === true,
  };
  for (const key of PAYROLL_CONFIGURATION_REQUIREMENTS) if (!missing.includes(key) && !checks[key](config[key])) invalid.push(key);
  if (config.policyVersion === 2) {
    const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value || "") && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    if (!Array.isArray(config.holidayCalendar) || config.holidayCalendar.length > 60 || new Set(config.holidayCalendar.map(day => day.date)).size !== config.holidayCalendar.length || config.holidayCalendar.some(day => !date(day.date) || !day.label?.trim())) invalid.push("holidayCalendar");
    if (!["half_up", "half_even", "floor"].includes(config.rounding?.mode) || ![1, 100].includes(config.rounding?.incrementPaise) || config.rounding?.stage !== "segment_component") invalid.push("rounding");
    if (config.fixedDivisorMode !== "calendar_proration_then_loss_of_pay") invalid.push("fixedDivisorMode");
    if (!Number.isInteger(config.advanceRecovery?.maxNetPayBps) || config.advanceRecovery.maxNetPayBps < 0 || config.advanceRecovery.maxNetPayBps > 10000 || config.advanceRecovery?.consentRequired !== true || config.advanceRecovery?.insufficientPay !== "carry_forward") invalid.push("advanceRecovery");
    const statutory = config.statutoryDeductions;
    if (statutory?.companyConfirmed !== true || !Array.isArray(statutory?.obligations) || statutory.obligations.length !== STATUTORY_CODES.length || new Set(statutory.obligations.map(rule => rule.code)).size !== STATUTORY_CODES.length || STATUTORY_CODES.some(code => !statutory.obligations.some(rule => rule.code === code && typeof rule.applicable === "boolean"))) invalid.push("statutoryConfirmation");
    if (Array.isArray(statutory?.rules)) for (const rule of statutory.rules) {
      if (!STATUTORY_CODES.includes(rule.code) || !statutory.obligations?.some(item => item.code === rule.code && item.applicable) || !["fixed_monthly", "percentage_of_components", "external_reviewed"].includes(rule.method) ||
        rule.method === "fixed_monthly" && (!Number.isSafeInteger(rule.amountPaise) || rule.amountPaise < 0 || typeof rule.proratable !== "boolean") ||
        rule.method === "percentage_of_components" && (!Number.isInteger(rule.rateBps) || rule.rateBps < 0 || rule.rateBps > 10000 || !Array.isArray(rule.baseCodes) || !rule.baseCodes.length || new Set(rule.baseCodes).size !== rule.baseCodes.length || rule.baseCodes.some(code => !/^[A-Z][A-Z0-9_]{0,63}$/.test(code))) ||
        rule.maximumPaise != null && (!Number.isSafeInteger(rule.maximumPaise) || rule.maximumPaise < 0)) invalid.push(`statutoryRule.${rule.code}`);
    }
    if (Array.isArray(statutory?.rules) && new Set(statutory.rules.map(rule => rule.code)).size !== statutory.rules.length) invalid.push("statutoryRules");
    if (statutory?.obligations?.some(item => item.applicable && !statutory.rules?.some(rule => rule.code === item.code))) invalid.push("statutoryRules");
  }
  if (config.currency !== "INR") invalid.push("currency");
  try { if (!config.timezone) throw new Error(); new Intl.DateTimeFormat("en", { timeZone: config.timezone }); } catch { invalid.push("timezone"); }
  return { ready: !missing.length && !invalid.length, missing, invalid };
}

export function assertPayrollFinalizationConfiguration(config) {
  const result = payrollConfigurationReadiness(config);
  if (!result.ready) throw Object.assign(new Error("Reviewed payroll configuration is incomplete"), { code: "PAYROLL_CONFIGURATION_INCOMPLETE", missing: result.missing, invalid: result.invalid });
  return true;
}
