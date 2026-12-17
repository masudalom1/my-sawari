import mongoose from "mongoose";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { employeePermissions, employeeRecord } from "./employee.service.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, onlyKeys } from "./employeeContract.service.js";
import { decimalInteger, employeeFinancialState } from "./employeeBalances.service.js";
import { exactSum } from "../models/employeeSchema.js";
import { payrollAmounts } from "../models/employeePayroll.model.js";
import { salarySettlement } from "../../shared/payrollMoney.mjs";
import "../models/employeeModels.js";
import ApiError from "../utils/ApiError.js";

const sections = { summary: P.employees.view, attendance: P.attendance.view, salary: P.compensation.view,
  payroll: P.payroll.view, advances: P.advances.view, adjustments: P.payrollAdjustments.view, payments: P.employeePayments.view };
const day = (date, timezone) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
const money = path => ({ $toDecimal: { $toLong: path } });
export function profileDataQuery(query, timezone, now = new Date()) {
  onlyKeys(query, ["section", "period", "before", "beforeId", "limit"]);
  if (Object.values(query).some(value => typeof value !== "string") || !Object.hasOwn(sections, query.section || "") || query.period !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(query.period) || query.limit !== undefined && !/^(?:[1-9]|[1-4]\d|50)$/.test(query.limit) || Boolean(query.before) !== Boolean(query.beforeId)) throw new ApiError(400, "Invalid employee profile query");
  const today = day(now, timezone), period = query.period || today.slice(0, 7);
  const end = new Date(`${period}-01T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const through = end.toISOString().slice(0, 10);
  if (query.section === "summary" && (query.before || query.limit)) throw new ApiError(400, "Summary does not accept pagination");
  return { section: query.section, period, from: `${period}-01`, through, asOfDate: through < today ? through : today, limit: Number(query.limit || 25), before: query.before, beforeId: query.beforeId };
}
const aggregate = (Model, stages, session) => Model.aggregate(stages).session(session).option({ maxTimeMS: 5000 });
async function cashTotals(scope, employee, session, ids = null, field = "advanceId") {
  return aggregate(mongoose.model("EmployeePayment"), [
    { $match: hrFilter(scope, { employeeId: employee, ...(ids && { [field]: { $in: ids } }) }) },
    { $group: { _id: { target: ids ? `$${field}` : null, kind: "$kind" }, amount: { $sum: { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, { $multiply: [money("$amountPaise"), -1] }, money("$amountPaise")] } } } },
  ], session);
}
async function recoveries(scope, employee, session, ids = null) {
  return aggregate(mongoose.model("EmployeePayroll"), [
    { $match: hrFilter(scope, { employeeId: employee, status: "posted", ...(ids && { "recoveries.advanceId": { $in: ids } }) }) },
    { $unwind: "$recoveries" }, ...(ids ? [{ $match: { "recoveries.advanceId": { $in: ids } } }] : []),
    { $group: { _id: ids ? "$recoveries.advanceId" : null, amount: { $sum: money("$recoveries.amountPaise") } } },
  ], session);
}
function advanceBalance(cash, recovered, id = null) {
  const amount = kind => decimalInteger(cash.find(row => String(row._id.target) === String(id) && row._id.kind === kind)?.amount);
  const disbursedAmountPaise = amount("advance_disbursement");
  const recoveredAmountPaise = exactSum([amount("advance_repayment"), decimalInteger(recovered.find(row => String(row._id) === String(id))?.amount)]);
  return { disbursedAmountPaise, recoveredAmountPaise, remainingAmountPaise: exactSum([disbursedAmountPaise, -recoveredAmountPaise]) };
}
async function summary(req, employee, query, session, access) {
  const can = permission => access.effectivePermissions[permission] === true, metrics = {};
  const scoped = extra => hrFilter(req.hrActor, { employeeId: employee._id, ...extra });
  if (can(P.compensation.view)) {
    const salary = await mongoose.model("EmployeeSalaryStructure").findOne(scoped({ status: "approved", effectiveFrom: { $lte: query.asOfDate } })).select("components").sort({ effectiveFrom: -1 }).session(session).maxTimeMS(5000);
    metrics.monthlySalaryPaise = salary?.monthlyPayablePaise ?? null;
  }
  if (can(P.attendance.view)) {
    const records = await aggregate(mongoose.model("EmployeeAttendance"), [{ $match: scoped({ localDate: { $gte: query.from, $lte: query.through }, approvalStatus: "approved" }) }, { $group: { _id: "$status", count: { $sum: 1 } } }], session);
    metrics.presentDays = records.find(row => row._id === "present")?.count || 0;
    metrics.absentDays = records.find(row => row._id === "absent")?.count || 0;
    metrics.recordedDays = records.reduce((total, row) => total + row.count, 0);
  }
  if (can(P.advances.view)) metrics.advanceOutstandingPaise = advanceBalance(await cashTotals(req.hrActor, employee._id, session), await recoveries(req.hrActor, employee._id, session)).remainingAmountPaise;
  if (can(P.payrollAdjustments.view)) {
    const totals = await aggregate(mongoose.model("EmployeeAdjustment"), [{ $match: scoped({ payrollPeriod: query.period, approvalStatus: "approved" }) }, { $group: { _id: "$kind", amount: { $sum: { $multiply: [money("$amountPaise"), { $cond: [{ $eq: ["$entryType", "reversal"] }, -1, 1] }] } } } }], session);
    metrics.incentivesPaise = exactSum(totals.filter(row => ["incentive", "bonus"].includes(row._id)).map(row => decimalInteger(row.amount)));
    metrics.deductionsPaise = exactSum(totals.filter(row => ["penalty", "deduction"].includes(row._id)).map(row => decimalInteger(row.amount)));
  }
  if (can(P.payroll.view)) {
    const payroll = await mongoose.model("EmployeePayroll").findOne(scoped({ payrollPeriod: query.period, status: { $in: ["approved", "posted"] } })).session(session).maxTimeMS(5000);
    metrics.netPayablePaise = payroll ? payrollAmounts(payroll).netPayablePaise : null;
    metrics.payrollStatus = payroll?.status || "not_processed";
    if (can(P.employeePayments.view)) {
      const balance = payroll ? await employeeFinancialState(payroll, req.hrActor, { session }) : null;
      metrics.salaryPaidPaise = balance?.paidAmountPaise ?? null;
      metrics.salaryDuePaise = payroll ? balance.outstandingBalancePaise : null;
      metrics.salaryOverpaymentPaise = payroll ? balance.overpaymentAmountPaise : null;
      const { employeeSalaryOutstanding } = await import("./payroll.service.js");
      const outstanding = await employeeSalaryOutstanding(req.hrActor, employee._id, session);
      metrics.totalOutstandingSalaryPaise = outstanding.totalOutstandingSalaryPaise;
      metrics.totalSalaryOverpaymentPaise = outstanding.totalOverpaymentPaise;
    }
  }
  return { metrics, period: query.period, asOfDate: query.asOfDate };
}

// Read each page and its derived settlements in one snapshot. No recalculation,
// cached independent balances, provider calls or financial mutations occur here.
export async function employeeProfileData(req) {
  const query = profileDataQuery(req.query, req.hrConfiguration.timezone);
  const access = await employeePermissions(req, sections[query.section] ? [sections[query.section]] : []);
  return mongoose.connection.transaction(async session => {
    const employee = await employeeRecord(req.hrActor, req.params.id, { session });
    if (query.section === "summary") return summary(req, employee, query, session, access);
    const config = {
      attendance: ["EmployeeAttendance", "localDate", "localDate status approvalStatus workedMinutes overtimeMinutes source leaveType", { localDate: { $gte: query.from, $lte: query.through } }],
      salary: ["EmployeeSalaryStructure", "revision", "revision effectiveFrom components status revisionReason currency", {}],
      payroll: ["EmployeePayroll", "payrollPeriod", "payrollPeriod status dueDate calculationVersion calculationState calculationSourceReady sourceHash calculationInvalidation salaryComponents.type salaryComponents.amountPaise adjustments.kind adjustments.amountPaise adjustments.reversal recoveries.amountPaise statutoryLines.amountPaise attendanceSnapshot.presentDays attendanceSnapshot.absentDays currency", {}],
      advances: ["EmployeeAdvance", "createdAt", "createdAt requestedOn requestedAmountPaise approvedAmountPaise approvalStatus recoveryStartsOn scheduledRecoveryPaise reason", {}],
      adjustments: ["EmployeeAdjustment", "_id", "payrollPeriod kind code amountPaise approvalStatus reason policyReference", { payrollPeriod: query.period }],
      payments: ["EmployeePayment", "paidAt", "paidAt kind amountPaise method payrollId advanceId reversesPaymentId", {}],
    }[query.section];
    const [name, sort, projection, filters] = config;
    if (query.before) {
      const id = employeeId(query.beforeId);
      let value = query.before;
      if (["createdAt", "paidAt"].includes(sort)) { value = new Date(value); if (!Number.isFinite(value.getTime())) throw new ApiError(400, "Invalid profile cursor"); }
      if (sort === "revision") { if (!/^[1-9]\d{0,8}$/.test(value)) throw new ApiError(400, "Invalid profile cursor"); value = Number(value); }
      if (sort === "localDate" && !/^\d{4}-\d{2}-\d{2}$/.test(value) || sort === "payrollPeriod" && !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new ApiError(400, "Invalid profile cursor");
      if (sort === "_id") filters._id = { $lt: id };
      else filters.$or = [{ [sort]: { $lt: value } }, { [sort]: value, _id: { $lt: id } }];
    }
    const rows = await mongoose.model(name).find(hrFilter(req.hrActor, { employeeId: employee._id, ...filters })).select(`employeeId ${projection}`).sort({ [sort]: -1, ...(sort !== "_id" && { _id: -1 }) }).limit(query.limit + 1).session(session).maxTimeMS(5000);
    const page = rows.slice(0, query.limit), items = [];
    const cash = query.section === "advances" && page.length ? await cashTotals(req.hrActor, employee._id, session, page.map(row => row._id)) : [];
    const recovered = query.section === "advances" && page.length ? await recoveries(req.hrActor, employee._id, session, page.map(row => row._id)) : [];
    const payrollCash = query.section === "payroll" && access.effectivePermissions[P.employeePayments.view] && page.length ? await cashTotals(req.hrActor, employee._id, session, page.map(row => row._id), "payrollId") : null;
    for (const row of page) {
      const data = { id: String(row._id) };
      for (const field of projection.split(" ")) if (row[field] !== undefined) data[field] = row[field]?.toObject?.() ?? row[field];
      if (query.section === "salary") data.monthlyPayablePaise = row.monthlyPayablePaise;
      if (query.section === "payroll") {
        Object.assign(data, payrollAmounts(row));
        if (row.calculationVersion === "employee-payroll-v1" && row.status === "draft") {
          const { calculateEmployeePayroll } = await import("./payrollCalculation.service.js");
          const calculation = await calculateEmployeePayroll(req.hrActor, row.employeeId, row.payrollPeriod, session, { excludePayrollId: row._id, timezone: req.hrConfiguration.timezone });
          for (const field of ["grossAmountPaise", "deductionAmountPaise", "netPayablePaise"]) data[field] = calculation.result.totals?.[field] ?? null;
          data.calculationState = calculation.result.state;
        }
        if (!data.calculationState) data.calculationState = row.calculationInvalidation ? "recalculation_required" : row.status === "draft" ? "draft" : "finalized";
        if (row.status === "draft" && row.calculationInvalidation && row.calculationVersion !== "employee-payroll-v1") for (const field of ["grossAmountPaise", "deductionAmountPaise", "netPayablePaise"]) data[field] = null;
        delete data.calculationInvalidation;
        if (payrollCash) {
          data.paidAmountPaise = decimalInteger(payrollCash.find(entry => String(entry._id.target) === String(row._id) && entry._id.kind === "salary")?.amount);
          const finalized = ["approved", "posted"].includes(row.status), balance = salarySettlement(data.netPayablePaise || 0, data.paidAmountPaise, finalized);
          data.outstandingBalancePaise = finalized ? balance.outstandingBalancePaise : null;
          data.overpaymentAmountPaise = finalized ? balance.overpaymentAmountPaise : null;
        }
        // Compact history totals; detailed evidence remains in the stored snapshot.
        data.attendance = { presentDays: row.attendanceSnapshot.presentDays, absentDays: row.attendanceSnapshot.absentDays };
        delete data.attendanceSnapshot;
      }
      if (query.section === "advances") Object.assign(data, advanceBalance(cash, recovered, row._id));
      items.push(data);
    }
    const last = page.at(-1), value = last?.[sort];
    return { items, period: query.period, next: rows.length > query.limit ? { before: value instanceof Date ? value.toISOString() : String(value), beforeId: String(last._id) } : null };
  }, { readConcern: { level: "snapshot" }, readPreference: "primary", maxCommitTimeMS: 5000 });
}
