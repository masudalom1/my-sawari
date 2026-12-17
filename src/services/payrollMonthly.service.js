import mongoose from "mongoose";
import Payroll from "../models/employeePayroll.model.js";
import Employee from "../models/employee.model.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, onlyKeys } from "./employeeContract.service.js";
import { validPayrollPeriod } from "./payrollCalculation.service.js";
import { payrollPresentation, payrollReadAccess, payrollRegisterFigures } from "./payroll.service.js";
import { calculateSalaryPreview } from "../../shared/salaryCalculation.mjs";
import { exactPaiseSum, payrollAmounts, salarySettlement } from "../../shared/payrollMoney.mjs";
import { decimalInteger } from "./employeeBalances.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import ApiError from "../utils/ApiError.js";

export async function monthlyPayroll(req) {
  onlyKeys(req.query, ["period", "employeeId", "page", "limit"]);
  const q = req.query, page = Number(q.page || 1), limit = Number(q.limit || 25);
  if (Object.values(q).some(value => typeof value !== "string") || !validPayrollPeriod(q.period) || !Number.isInteger(page) || page < 1 || page > 401 || !Number.isInteger(limit) || limit < 1 || limit > 25) throw new ApiError(400, "Choose a valid payroll month and page");
  const first = `${q.period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const payments = await payrollReadAccess(req), today = companyAttendanceDate(new Date(), req.hrConfiguration.timezone);
  return mongoose.connection.transaction(async session => {
    const employeeFilter = hrFilter(req.hrActor, { joiningDate: { $lte: end.toISOString().slice(0, 10) }, $or: [{ leavingDate: null }, { leavingDate: { $gte: first } }], ...(q.employeeId && { _id: employeeId(q.employeeId) }) });
    const total = await Employee.countDocuments(employeeFilter).session(session).maxTimeMS(5000);
    const employees = await Employee.find(employeeFilter).select("employeeCode fullName").sort({ employeeCode: 1 }).skip((page - 1) * limit).limit(limit).session(session).maxTimeMS(5000).lean();
    const monthFilter = hrFilter(req.hrActor, { payrollPeriod: q.period, ...(q.employeeId && { employeeId: employeeId(q.employeeId) }) });
    const rows = await Payroll.find({ ...monthFilter, employeeId: { $in: employees.map(row => row._id) } }).select("+calculationInputs").session(session).maxTimeMS(5000), byEmployee = new Map(rows.map(row => [String(row.employeeId), row])), register = [];
    for (const employee of employees) {
      const row = byEmployee.get(String(employee._id));
      register.push(row ? await payrollPresentation(row, req.hrActor, session, { timezone: req.hrConfiguration.timezone, payments }) : { id: null, employeeId: String(employee._id), employee: { employeeCode: employee.employeeCode, fullName: employee.fullName }, period: q.period, lifecycle: "not_generated", status: null, calculationState: "not_generated", totals: null, figures: {}, blockers: ["Generate payroll to review salary, attendance and eligibility."] });
    }
    // Aggregate saved authoritative lines only; stale/incomplete drafts are
    // counted explicitly and never shown as a completed company-wide total.
    const projection = Object.fromEntries(["payrollPeriod", "status", "calculationState", "calculationInvalidation", "calculatedAt", "salaryComponents", "adjustments", "recoveries", "statutoryLines", "attendanceSnapshot", "calculationInputs.employee", "calculationInputs.settings", "calculationInputs.structures", "calculationInputs.attendance", "calculationInputs.externalStatutory"].map(key => [key, 1]));
    const monthlyRows = await Payroll.collection.find(monthFilter, { session, projection, maxTimeMS: 5000 }).limit(1001).toArray();
    if (monthlyRows.length > 1000) throw new ApiError(422, "Generate a bounded payroll report before summarizing more than 1000 employees per month");
    const included = [], partial = { generated: monthlyRows.length, reviewRequired: 0, cancelled: 0 }, includedIds = [];
    for (const row of monthlyRows) {
      if (row.status === "voided") { partial.cancelled++; continue; }
      if (row.status === "draft" && (row.calculationState !== "ready" || row.calculationInvalidation || companyAttendanceDate(row.calculatedAt || new Date(0), req.hrConfiguration.timezone) !== today)) { partial.reviewRequired++; continue; }
      // Read compact immutable salary/attendance facts; do not load every
      // employee's advance ledger or adjustment evidence for summary cards.
      // The same salary engine explains absence; totals use approved lines.
      const salary = row.calculationInputs ? calculateSalaryPreview({ ...row.calculationInputs, period: q.period, engine: true }) : null;
      const breakdown = salary?.segments.flatMap(segment => segment.components.map(line => ({ direction: line.type, absenceDeductionPaise: line.absenceDeductionPaise }))) || [];
      const calc = { salary, breakdown, sourceReady: true }, amounts = payrollAmounts(row), figures = payrollRegisterFigures(row, calc);
      included.push({ ...amounts, ...figures, id: String(row._id), status: row.status }); includedIds.push(row._id);
    }
    const sum = field => included.some(row => row[field] == null) ? null : exactPaiseSum(included.map(row => row[field]));
    const summary = { totalEmployees: total, grossEarningsPaise: sum("grossAmountPaise"), attendanceDeductionsPaise: sum("attendanceDeductionsPaise"), incentivesPaise: sum("incentivesPaise"), advanceRecoveryPaise: sum("advanceRecoveryPaise"), netPayablePaise: sum("netPayablePaise"), ...partial, includedPayrolls: included.length, missingPayrolls: Math.max(0, total - monthlyRows.length) };
    if (payments) {
      const cash = includedIds.length ? await mongoose.model("EmployeePayment").aggregate([{ $match: hrFilter(req.hrActor, { payrollId: { $in: includedIds }, kind: "salary" }) }, { $group: { _id: "$payrollId", amount: { $sum: { $multiply: [{ $toDecimal: { $toLong: "$amountPaise" } }, { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, -1, 1] }] } } } }]).session(session).option({ maxTimeMS: 5000 }) : [];
      const paid = new Map(cash.map(row => [String(row._id), decimalInteger(row.amount)])), balances = included.map(row => salarySettlement(row.netPayablePaise, paid.get(row.id) || 0, ["approved", "posted"].includes(row.status)));
      summary.totalPaidPaise = exactPaiseSum(balances.map(row => row.paidAmountPaise)); summary.totalDuePaise = exactPaiseSum(balances.map(row => row.outstandingBalancePaise));
    }
    return { period: q.period, payrolls: register, summary, pagination: { total, page, limit, hasMore: page * limit < total } };
  }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
}
