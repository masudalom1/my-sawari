import mongoose from "mongoose";
import { hrFilter } from "./hrAccess.service.js";
import { decimalInteger } from "./employeeBalances.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";

const money = field => ({ $toDecimal: { $toLong: field } });
export async function advanceFacts(scope, ids, { session = null, period = null, excludePayrollId = null, timezone = "UTC" } = {}) {
  const advanceIds = ids.map(value => new mongoose.Types.ObjectId(String(value))), filter = { advanceId: { $in: advanceIds }, kind: { $in: ["advance_disbursement", "advance_repayment"] } };
  if (!advanceIds.length) return new Map();
  const cash = await mongoose.model("EmployeePayment").aggregate([
    { $match: hrFilter(scope, filter) }, { $group: { _id: { advance: "$advanceId", kind: "$kind" }, amount: { $sum: { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, { $multiply: [money("$amountPaise"), -1] }, money("$amountPaise")] } }, firstPaidAt: { $min: "$paidAt" } } },
  ]).session(session).option({ maxTimeMS: 5000 });
  const recovery = await mongoose.model("EmployeePayroll").aggregate([
    { $match: hrFilter(scope, { status: { $in: ["approved", "posted"] }, "recoveries.advanceId": { $in: advanceIds }, ...(excludePayrollId && { _id: { $ne: new mongoose.Types.ObjectId(String(excludePayrollId)) } }) }) },
    { $unwind: "$recoveries" }, { $match: { "recoveries.advanceId": { $in: advanceIds } } },
    { $group: { _id: { advance: "$recoveries.advanceId", status: "$status", period: "$payrollPeriod" }, amount: { $sum: money("$recoveries.amountPaise") } } },
  ]).session(session).option({ maxTimeMS: 5000 });
  const grouped = rows => { const map = new Map(); for (const row of rows) { const key = String(row._id.advance); if (!map.has(key)) map.set(key, []); map.get(key).push(row); } return map; };
  const cashById = grouped(cash), recoveryById = grouped(recovery);
  return new Map(advanceIds.map(id => {
    const sum = rows => decimalInteger(rows.reduce((value, row) => value + BigInt(decimalInteger(row.amount)), 0n));
    const matches = cashById.get(String(id)) || [], groups = recoveryById.get(String(id)) || [];
    const disbursements = matches.filter(row => row._id.kind === "advance_disbursement"), disbursedAmountPaise = sum(disbursements);
    const recoveredAmountPaise = sum([...matches.filter(row => row._id.kind === "advance_repayment"), ...groups.filter(row => row._id.status === "posted")]);
    const reservedAmountPaise = sum(groups.filter(row => row._id.status === "approved"));
    if (recoveredAmountPaise > disbursedAmountPaise || reservedAmountPaise > disbursedAmountPaise - recoveredAmountPaise) throw new Error("Advance history requires balance reconciliation");
    return [String(id), { disbursedAmountPaise, recoveredAmountPaise, remainingAmountPaise: disbursedAmountPaise - recoveredAmountPaise, reservedAmountPaise, periodRecoveryPaise: sum(groups.filter(row => row._id.period === period)), disbursedOn: disbursements[0]?.firstPaidAt ? companyAttendanceDate(disbursements[0].firstPaidAt, timezone) : null }];
  }));
}

// Employee indexed lookups calculate stage filters before pagination.
// Decimal accumulators avoid MongoDB double-sum loss for large paise histories.
export function advanceBalancePipeline() {
  return [
    { $lookup: { from: "employeePayments", let: { advance: "$_id", employee: "$employeeId" }, pipeline: [
      { $match: { $expr: { $and: [{ $eq: ["$advanceId", "$$advance"] }, { $eq: ["$employeeId", "$$employee"] }] }, kind: { $in: ["advance_disbursement", "advance_repayment"] } } },
      { $group: { _id: "$kind", amount: { $sum: { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, { $multiply: [money("$amountPaise"), -1] }, money("$amountPaise")] } } } },
    ], as: "cash" } },
    { $lookup: { from: "employeePayrolls", let: { advance: "$_id", employee: "$employeeId" }, pipeline: [
      { $match: { status: { $in: ["approved", "posted"] }, $expr: { $and: [{ $eq: ["$employeeId", "$$employee"] }, { $in: ["$$advance", { $ifNull: ["$recoveries.advanceId", []] }] }] } } },
      { $unwind: "$recoveries" }, { $match: { $expr: { $eq: ["$recoveries.advanceId", "$$advance"] } } }, { $group: { _id: "$status", amount: { $sum: money("$recoveries.amountPaise") } } },
    ], as: "recovery" } },
    { $set: { disbursedAmountPaise: { $sum: { $map: { input: "$cash", as: "row", in: { $cond: [{ $eq: ["$$row._id", "advance_disbursement"] }, "$$row.amount", 0] } } } }, recoveredAmountPaise: { $add: [{ $sum: { $map: { input: "$cash", as: "row", in: { $cond: [{ $eq: ["$$row._id", "advance_repayment"] }, "$$row.amount", 0] } } } }, { $sum: { $map: { input: "$recovery", as: "row", in: { $cond: [{ $eq: ["$$row._id", "posted"] }, "$$row.amount", 0] } } } }] }, reservedAmountPaise: { $sum: { $map: { input: "$recovery", as: "row", in: { $cond: [{ $eq: ["$$row._id", "approved"] }, "$$row.amount", 0] } } } } } },
    { $set: { remainingAmountPaise: { $subtract: ["$disbursedAmountPaise", "$recoveredAmountPaise"] } } },
    { $set: { lifecycle: { $switch: { branches: [
      { case: { $in: ["$approvalStatus", ["rejected", "cancelled"]] }, then: "$approvalStatus" },
      { case: { $ne: ["$approvalStatus", "approved"] }, then: "requested" },
      { case: { $eq: ["$disbursedAmountPaise", 0] }, then: "approved" },
      { case: { $eq: ["$remainingAmountPaise", 0] }, then: "fully_recovered" },
      { case: { $gt: ["$recoveredAmountPaise", 0] }, then: "partially_recovered" },
    ], default: "disbursed" } } } }, { $unset: ["cash", "recovery"] },
  ];
}
