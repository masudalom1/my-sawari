import mongoose from "mongoose";
import { assertHrActor, hrFilter } from "./hrAccess.service.js";
import { exactSum } from "../models/employeeSchema.js";
import { payrollAmounts } from "../models/employeePayroll.model.js";
import { salarySettlement } from "../../shared/payrollMoney.mjs";

const oid = value => new mongoose.Types.ObjectId(String(value));
export function decimalInteger(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/i.exec(String(value || "0"));
  if (!match) throw new RangeError("Invalid paise aggregation");
  const digits = match[2] + (match[3] || ""), scale = Number(match[4] || 0) - (match[3]?.length || 0);
  const numerator = BigInt(`${match[1]}${digits}`), result = scale >= 0 ? numerator * 10n ** BigInt(scale) : numerator / 10n ** BigInt(-scale);
  if (scale < 0 && numerator % (10n ** BigInt(-scale)) !== 0n || result > BigInt(Number.MAX_SAFE_INTEGER) || result < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Invalid or overflowing paise total");
  return Number(result);
}
const decimalPaise = path => ({ $toDecimal: { $toLong: path } });
async function paymentTotal(scope, filter, session) {
  const rows = await mongoose.model("EmployeePayment").aggregate([
    { $match: hrFilter(scope, filter) },
    { $group: { _id: null, amount: { $sum: { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, { $multiply: [decimalPaise("$amountPaise"), -1] }, decimalPaise("$amountPaise")] } } } },
  ]).session(session);
  return decimalInteger(rows[0]?.amount);
}

// Canonical facts: immutable cash payments and recoveries in posted payrolls.
// Nothing here updates a cached balance or creates a finance transaction.
export async function employeeFinancialState(document, scope, { session = null, now = new Date() } = {}) {
  assertHrActor(scope);
  await import("../models/employeeModels.js");
  const employeeId = oid(document.employeeId);
  if (document.constructor.modelName === "EmployeeAdvance") {
    const advanceId = oid(document._id);
    const disbursedAmountPaise = await paymentTotal(scope, { employeeId, advanceId, kind: "advance_disbursement" }, session);
    const cashRepaidPaise = await paymentTotal(scope, { employeeId, advanceId, kind: "advance_repayment" }, session);
    const rows = await mongoose.model("EmployeePayroll").aggregate([
      { $match: hrFilter(scope, { employeeId, status: "posted", "recoveries.advanceId": advanceId }) },
      { $unwind: "$recoveries" }, { $match: { "recoveries.advanceId": advanceId } },
      { $group: { _id: null, amount: { $sum: decimalPaise("$recoveries.amountPaise") } } },
    ]).session(session);
    const recoveredAmountPaise = exactSum([cashRepaidPaise, decimalInteger(rows[0]?.amount)]);
    const reserved = await mongoose.model("EmployeePayroll").aggregate([
      { $match: hrFilter(scope, { employeeId, status: "approved", "recoveries.advanceId": advanceId }) }, { $unwind: "$recoveries" }, { $match: { "recoveries.advanceId": advanceId } }, { $group: { _id: null, amount: { $sum: decimalPaise("$recoveries.amountPaise") } } },
    ]).session(session);
    return { disbursedAmountPaise, recoveredAmountPaise, remainingAmountPaise: exactSum([disbursedAmountPaise, -recoveredAmountPaise]), reservedAmountPaise: decimalInteger(reserved[0]?.amount), settlementAsOf: now };
  }
  if (document.constructor.modelName !== "EmployeePayroll") throw new TypeError("A payroll or advance is required");
  const paidAmountPaise = await paymentTotal(scope, { employeeId, payrollId: oid(document._id), kind: "salary" }, session);
  let amounts = payrollAmounts(document);
  if (document.calculationVersion === "employee-payroll-v1" && document.status === "posted") {
    const { frozenPayrollCalculation } = await import("./payrollCalculation.service.js");
    const full = document.calculationInputs ? document : await document.constructor.findOne(hrFilter(scope, { _id: document._id })).select("+calculationInputs").session(session);
    amounts = frozenPayrollCalculation(full).totals;
  }
  const settlement = salarySettlement(amounts.netPayablePaise, paidAmountPaise, ["approved", "posted"].includes(document.status)), outstandingBalancePaise = settlement.outstandingBalancePaise;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: document.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return { ...settlement, ...(document.status === "voided" && { paymentStatus: "voided" }), overdue: outstandingBalancePaise > 0 && document.dueDate < today, settlementAsOf: now };
}

// Refetch inside one snapshot for a consistent response. Virtuals remain absent
// until explicitly loaded, so an unloaded history never masquerades as zero.
export async function loadEmployeeFinancialState(document, scope, options = {}) {
  assertHrActor(scope);
  const load = async session => {
    const current = await document.constructor.findOne(hrFilter(scope, { _id: document._id })).session(session);
    if (!current) throw new Error("Employee financial resource not found");
    current.$locals.financialState = await employeeFinancialState(current, scope, { ...options, session });
    return current;
  };
  if (options.session) {
    if (!options.session.inTransaction()) throw new Error("A transaction is required for a consistent balance");
    return load(options.session);
  }
  return mongoose.connection.transaction(load, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
}

export async function employeeFinancialHistory(document, scope, { limit = 25, paymentCursor = null, recoveryCursor = null, session = null } = {}) {
  assertHrActor(scope);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid employee history request");
  await import("../models/employeeModels.js");
  const isAdvance = document.constructor.modelName === "EmployeeAdvance";
  if (!isAdvance && document.constructor.modelName !== "EmployeePayroll") throw new TypeError("A payroll or advance is required");
  const cursorFilter = (cursor, field) => {
    if (!cursor) return {};
    const at = new Date(cursor.at);
    if (!mongoose.isObjectIdOrHexString(cursor.id) || !Number.isFinite(at.getTime())) throw new Error("Invalid employee history cursor");
    return { $or: [{ [field]: { $lt: at } }, { [field]: at, _id: { $lt: oid(cursor.id) } }] };
  };
  const filter = { employeeId: document.employeeId, [isAdvance ? "advanceId" : "payrollId"]: document._id, ...cursorFilter(paymentCursor, "paidAt") };
  const payments = await mongoose.model("EmployeePayment").find(hrFilter(scope, filter)).sort({ paidAt: -1, _id: -1 }).limit(limit + 1).session(session).lean();
  const recoveryPayrolls = isAdvance ? await mongoose.model("EmployeePayroll").find(hrFilter(scope, { employeeId: document.employeeId, status: { $in: ["posted", "voided"] }, "recoveries.advanceId": document._id, postedAt: { $type: "date" }, ...cursorFilter(recoveryCursor, "postedAt") }))
    .select("payrollPeriod status postedAt voidedAt recoveries").sort({ postedAt: -1, _id: -1 }).limit(limit + 1).session(session).lean() : [];
  const next = (rows, field) => rows.length > limit ? { at: rows[limit - 1][field].toISOString(), id: String(rows[limit - 1]._id) } : null;
  return { payments: payments.slice(0, limit), recoveryPayrolls: recoveryPayrolls.slice(0, limit), nextPaymentCursor: next(payments, "paidAt"), nextRecoveryCursor: next(recoveryPayrolls, "postedAt") };
}
