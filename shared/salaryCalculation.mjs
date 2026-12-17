import { payrollConfigurationReadiness } from "./payrollConfiguration.mjs";
import { attendanceDates } from "./attendanceCalculations.mjs";

export const SALARY_CALCULATION_VERSION = "salary-policy-v2";
const safe = value => { if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < 0n) throw new RangeError("Salary exceeds the exact paise range"); return Number(value); };
export function roundedRatio(numerator, denominator, policy) {
  if (denominator <= 0n || numerator < 0n) throw new RangeError("Invalid salary ratio");
  const increment = BigInt(policy.incrementPaise), divisor = denominator * increment;
  let units = numerator / divisor;
  const remainder = numerator % divisor;
  if (policy.mode !== "floor" && (remainder * 2n > divisor || remainder * 2n === divisor && (policy.mode === "half_up" || units % 2n === 1n))) units++;
  return safe(units * increment);
}
export function roundedSignedRatio(numerator, denominator, policy) {
  if (numerator >= 0n) return roundedRatio(numerator, denominator, policy);
  if (policy.mode !== "floor") return -roundedRatio(-numerator, denominator, policy);
  const divisor = denominator * BigInt(policy.incrementPaise);
  if (divisor <= 0n) throw new RangeError("Invalid salary ratio");
  return -safe(((-numerator + divisor - 1n) / divisor) * BigInt(policy.incrementPaise));
}
export const isScheduledDay = (date, config) => !config.weeklyOff.includes(new Date(`${date}T00:00:00Z`).getUTCDay()) && !config.holidayCalendar.some(day => day.date === date);
export function salaryDueDate(period, paymentDue, config) {
  const date = new Date(`${period}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + paymentDue.monthOffset + 1, 0);
  date.setUTCDate(Math.min(paymentDue.dayOfMonth, date.getUTCDate()));
  if (paymentDue.nonWorkingDayRule === "preceding_working_day") {
    let attempts = 0;
    while (!isScheduledDay(date.toISOString().slice(0, 10), config)) {
      if (++attempts > 366) throw new Error("No working payment date is available in the reviewed calendar");
      date.setUTCDate(date.getUTCDate() - 1);
    }
  }
  return date.toISOString().slice(0, 10);
}

// Read-only salary estimate. This never creates payroll, adjustments, recoveries
// or money movements. Ratios stay BigInt until the selected rounding boundary.
export function calculateSalaryPreview({ period, employee, settings, structures, attendance, engine = false, externalStatutory = [], additionalEarnings = [] }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period || "")) throw new Error("Choose a valid payroll month");
  const first = `${period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const last = end.toISOString().slice(0, 10), dates = attendanceDates(first, last);
  const config = settings?.configuration, blockers = [], financialBlockers = [], notes = engine ? [] : ["Salary estimate excludes incentives, penalties, advance recoveries, overtime earnings and payments."];
  const result = { period, calculationVersion: SALARY_CALCULATION_VERSION, ready: false, settingsId: settings?._id ? String(settings._id) : null, settingsRevision: settings?.revision ?? null, calendarDays: dates.length, segments: [], statutoryDeductions: [], blockers, notes, grossAmountPaise: null, deductionAmountPaise: null, salaryAfterStatutoryPaise: null };
  if (settings?.status !== "approved" || settings?.effectiveFrom > first || config?.policyVersion !== 2 || !payrollConfigurationReadiness(config).ready) { blockers.push("Approve a complete company payroll policy effective by the first day of this month."); return result; }
  const scheduled = dates.filter(date => isScheduledDay(date, config));
  const divisor = config.salaryDivisor.basis === "calendar_days" ? dates.length : config.salaryDivisor.basis === "working_days" ? scheduled.length : config.salaryDivisor.days;
  result.divisorDays = divisor; result.scheduledWorkingDays = scheduled.length; result.timezone = config.timezone;
  if (!divisor) { blockers.push("The selected month has no scheduled working days; review its divisor and calendar."); return result; }
  const salaryHistory = structures.filter(row => row.status === "approved").sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  const records = new Map(attendance.map(row => [row.localDate, row])), segments = new Map(), statutoryCodes = new Set();
  if (records.size !== attendance.length) blockers.push("Duplicate daily attendance needs reconciliation.");
  if (new Set(salaryHistory.map(row => row.effectiveFrom)).size !== salaryHistory.length) blockers.push("Conflicting effective salary revisions need reconciliation.");
  result.attendanceDays = [];
  let eligibleDays = 0, missingDays = 0, unapprovedDays = 0, overtimeMinutes = 0;
  for (const date of dates) {
    if (date < employee.joiningDate || employee.leavingDate && date > employee.leavingDate) continue;
    eligibleDays++;
    const structure = salaryHistory.find(row => row.effectiveFrom <= date);
    if (!structure) { blockers.push(`No approved salary covers ${date}.`); continue; }
    if (structure.contractVersion !== 2) blockers.push(`Salary revision ${structure.revision} needs a review of payment terms, overtime and statutory applicability.`);
    const key = String(structure._id);
    if (!segments.has(key)) segments.set(key, { structure, from: date, through: date, eligibleDays: 0, payableUnitsBps: 0, lossUnitsBps: 0, scheduledDays: 0 });
    const segment = segments.get(key); segment.through = date; segment.eligibleDays++;
    const working = isScheduledDay(date, config); segment.scheduledDays += Number(working);
    for (const code of structure.applicableStatutoryCodes || []) statutoryCodes.add(code);
    const storedRecord = records.get(date), calendarStatus = config.holidayCalendar.some(day => day.date === date) ? "holiday" : "weekly_off";
    const record = storedRecord || (engine && !working ? { status: calendarStatus, approvalStatus: "approved" } : null);
    result.attendanceDays.push({ localDate: date, status: record?.status || "not_marked", source: storedRecord ? "attendance" : record ? "calendar" : "missing", ...(storedRecord && { attendanceId: String(storedRecord._id), version: storedRecord.version }), approvalStatus: record?.approvalStatus || null, workedMinutes: record?.workedMinutes || 0, overtimeMinutes: record?.overtimeMinutes || 0, payableUnitsBps: 0 });
    if (!record || record.status === "not_marked" || record.approvalStatus === "rejected") { missingDays++; continue; }
    if (record.approvalStatus !== "approved" || record.intervals?.some(clock => !clock.checkOut)) { unapprovedDays++; continue; }
    let units = ["present", "weekly_off", "holiday"].includes(record.status) ? 10000 : ["absent", "unpaid_leave"].includes(record.status) ? 0 : null;
    if (record.status === "paid_leave") units = config.paidLeave.paidTypes.includes(record.leaveType) ? 10000 : null;
    if (record.status === "half_day") {
      units = config.halfDay.paidFractionBps;
      if (config.halfDay.remainingTreatment === "approved_leave") units = config.paidLeave.paidTypes.includes(record.leaveType) ? 10000 : null;
    }
    if (units === null) { blockers.push(`Review approved leave eligibility on ${date}.`); continue; }
    result.attendanceDays.at(-1).payableUnitsBps = units;
    if (working && ["weekly_off", "holiday"].includes(record.status) || !working && ["absent", "unpaid_leave", "half_day"].includes(record.status)) blockers.push(`Attendance and the approved work calendar disagree on ${date}.`);
    const counted = config.salaryDivisor.basis !== "working_days" || working;
    if (counted) { segment.payableUnitsBps += units; segment.lossUnitsBps += 10000 - units; }
    if (structure.overtimeEligible) overtimeMinutes += record.overtimeMinutes || 0;
  }
  result.eligibleDays = eligibleDays; result.missingDays = missingDays; result.unapprovedDays = unapprovedDays; result.eligibleOvertimeMinutes = overtimeMinutes;
  if (missingDays) blockers.push(`${missingDays} attendance day(s) are not marked; no absence has been assumed.`);
  if (unapprovedDays) blockers.push(`${unapprovedDays} attendance day(s) need approval or completed clock intervals.`);
  if (!eligibleDays) blockers.push("There are no employment days in this month.");
  const earningsByCode = new Map(); let gross = 0n, deductions = 0n;
  for (const segment of segments.values()) {
    const lines = [];
    for (const component of segment.structure.components) {
      let numerator, denominator;
      if (!component.proratable) { numerator = BigInt(segment.eligibleDays); denominator = BigInt(dates.length); }
      else if (config.salaryDivisor.basis === "fixed") {
        // Employment and revision segments use actual calendar proportions;
        // approved unpaid units reduce pay exactly once at the chosen divisor.
        numerator = BigInt(segment.eligibleDays * divisor * 10000 - segment.lossUnitsBps * dates.length);
        if (numerator < 0n && !engine) numerator = 0n;
        denominator = BigInt(dates.length * divisor * 10000);
      } else { numerator = BigInt(segment.payableUnitsBps); denominator = BigInt(divisor * 10000); }
      const amountPaise = roundedSignedRatio(BigInt(component.monthlyAmountPaise) * numerator, denominator, config.rounding);
      const proratedAmountPaise = roundedRatio(BigInt(component.monthlyAmountPaise) * BigInt(!component.proratable || config.salaryDivisor.basis === "fixed" ? segment.eligibleDays : segment.scheduledDays), BigInt(!component.proratable || config.salaryDivisor.basis === "fixed" ? dates.length : divisor), config.rounding);
      const actualProrated = config.salaryDivisor.basis === "calendar_days" && component.proratable ? roundedRatio(BigInt(component.monthlyAmountPaise) * BigInt(segment.eligibleDays), BigInt(divisor), config.rounding) : proratedAmountPaise;
      if (amountPaise < 0) financialBlockers.push(`Unpaid absence exceeds the prorated ${component.label}; review the fixed divisor and employment segment.`);
      lines.push({ code: component.code, label: component.label, category: component.category, type: component.type, proratable: component.proratable, monthlyAmountPaise: component.monthlyAmountPaise, amountPaise, proratedAmountPaise: actualProrated, absenceDeductionPaise: safe(BigInt(actualProrated) - BigInt(amountPaise)), dailyRate: { numerator: String(component.monthlyAmountPaise), denominator: String(divisor) }, ratio: { numerator: String(numerator), denominator: String(denominator) } });
      if (component.type === "earning") { gross += BigInt(amountPaise); earningsByCode.set(component.code, (earningsByCode.get(component.code) || 0n) + BigInt(amountPaise)); }
      else deductions += BigInt(amountPaise);
    }
    result.segments.push({ structureId: String(segment.structure._id), revision: segment.structure.revision, from: segment.from, through: segment.through, eligibleDays: segment.eligibleDays, scheduledDays: segment.scheduledDays, payableUnitsBps: segment.payableUnitsBps, overtimeEligible: segment.structure.overtimeEligible, components: lines });
  }
  if (engine) for (const line of additionalEarnings) earningsByCode.set(line.code, (earningsByCode.get(line.code) || 0n) + BigInt(line.amountPaise));
  for (const code of [...statutoryCodes].sort()) {
    const rule = config.statutoryDeductions.rules.find(item => item.code === code);
    if (!config.statutoryDeductions.obligations.some(item => item.code === code && item.applicable) || !rule) { blockers.push(`${code} needs company confirmation and a reviewed calculation rule.`); continue; }
    if (rule.method === "external_reviewed") {
      const assessment = externalStatutory.filter(row => row.code === code && row.status === "approved" && row.ruleVersionReference === rule.versionReference && row.payrollPeriod === period).sort((a, b) => b.revision - a.revision)[0];
      if (!engine || !assessment || !Number.isSafeInteger(assessment.amountPaise) || assessment.amountPaise < 0) { blockers.push(`${code} requires an externally reviewed employee/month amount before payroll can be finalized.`); continue; }
      deductions += BigInt(assessment.amountPaise); result.statutoryDeductions.push({ code, method: rule.method, versionReference: rule.versionReference, amountPaise: assessment.amountPaise, assessmentId: String(assessment._id), assessmentRevision: assessment.revision }); continue;
    }
    // A mid-month applicability change needs a company-reviewed monthly amount,
    // rather than silently applying an employee obligation to the whole month.
    if ([...segments.values()].some(segment => !segment.structure.applicableStatutoryCodes?.includes(code))) { blockers.push(`Review ${code} applicability across the salary revision segments.`); continue; }
    let amountPaise, basis;
    if (rule.method === "fixed_monthly") {
      amountPaise = roundedRatio(BigInt(rule.amountPaise) * BigInt(rule.proratable ? eligibleDays : dates.length), BigInt(dates.length), config.rounding);
      basis = { method: rule.method, monthlyAmountPaise: rule.amountPaise, numeratorDays: rule.proratable ? eligibleDays : dates.length, divisorDays: dates.length, rounding: config.rounding };
    }
    else {
      if (rule.baseCodes.some(key => !earningsByCode.has(key))) { blockers.push(`${code} references a salary component missing from this month.`); continue; }
      const base = rule.baseCodes.reduce((sum, key) => sum + earningsByCode.get(key), 0n);
      amountPaise = roundedRatio(base * BigInt(rule.rateBps), 10000n, config.rounding);
      basis = { method: rule.method, baseCodes: rule.baseCodes, baseAmountPaise: safe(base), rateBps: rule.rateBps, rounding: config.rounding };
    }
    basis.beforeCapPaise = amountPaise;
    if (rule.maximumPaise != null) basis.maximumPaise = rule.maximumPaise;
    if (rule.maximumPaise != null) amountPaise = Math.min(amountPaise, rule.maximumPaise);
    deductions += BigInt(amountPaise); result.statutoryDeductions.push({ code, method: rule.method, versionReference: rule.versionReference, amountPaise, basis });
  }
  const schedule = [...segments.values()].at(-1)?.structure;
  result.dueDate = salaryDueDate(period, schedule?.paymentCycle === "monthly" ? schedule.paymentDue : config.paymentDue, config);
  if (result.dueDate < first) blockers.push("The selected payment rule moves the due date before the payroll month; review the payment schedule.");
  result.sourceReady = !blockers.length;
  if (!engine && deductions > gross) financialBlockers.push("Configured deductions exceed this month's salary earnings.");
  result.blockers = [...new Set([...blockers, ...financialBlockers])]; result.ready = !result.blockers.length;
  const signedSafe = value => value < 0n ? -safe(-value) : safe(value);
  if (result.ready || engine && result.sourceReady) { result.grossAmountPaise = signedSafe(gross); result.deductionAmountPaise = signedSafe(deductions); result.salaryAfterStatutoryPaise = signedSafe(gross - deductions); }
  else { for (const segment of result.segments) for (const line of segment.components) line.amountPaise = null; result.statutoryDeductions = []; }
  return result;
}
