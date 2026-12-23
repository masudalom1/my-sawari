import Expense from "../models/Expense.js";
import VehicleOwner from "../models/vehicleOwner.model.js";
import { currentIndiaDate } from "../utils/indiaDateRange.js";
import { vehicleOwnerPaise, vehicleOwnerRupees } from "../utils/vehicleOwnerCalculations.js";
import { hasTeamOwnerAllocation } from "../utils/teamMaintenanceAllocation.js";
import ApiError from "../utils/ApiError.js";
import { calculateOwnerExpenseObligations } from "../utils/vehicleOwnerExpenseObligations.js";

export const ownerExpenseIdentity = owner => String(owner.ownerProfileId || owner.generatedFrom || owner._id);
export const ownerExpenseSettlementSnapshot = record => Object.fromEntries(["payable", "balance", "newExpenseMade", "expenseReimbursement"].map(field => [field, record[field] || 0]));

// Both manual application and confirmed team allocations write the same ledger
// fields and immutable adjustment audit. The caller owns the transaction.
export async function applyExpenseToOwnerSettlement({ expense, settlement, actor, actorName, session, beforeSnapshot }) {
  const metadata = expense.ownerExpense, adjustment = metadata.adjustment;
  if (adjustment.status !== "PENDING") return false;
  // Validate the actual-payment evidence again at the shared ledger boundary.
  // Approval, a stale pending amount or a caller-supplied adjustment is never
  // sufficient to charge rent. Both manual and automatic application use this.
  try {
    const team = hasTeamOwnerAllocation(expense);
    const totalPaise = team ? metadata.totalPaise : vehicleOwnerPaise(expense.amount);
    if (team && metadata.accountingVersion === 2) {
      if (expense.status !== "transferred" || vehicleOwnerPaise(expense.approvedAmount) !== metadata.partsPaise
        || vehicleOwnerPaise(expense.transferredAmount) !== metadata.partsPaise || metadata.companyPaidPaise !== metadata.partsPaise || metadata.ownerPaidPaise !== 0) throw new Error("Unconfirmed Team payment");
    } else if (team && (metadata.paymentState !== "CONFIRMED" || expense.status !== "transferred"
      || vehicleOwnerPaise(expense.approvedAmount) !== totalPaise || vehicleOwnerPaise(expense.transferredAmount) !== metadata.companyPaidPaise
      || metadata.companyPaidPaise !== totalPaise || metadata.ownerPaidPaise !== 0)) throw new Error("Unconfirmed company payment");
    const obligations = calculateOwnerExpenseObligations({ totalPaise, companySharePaise: metadata.companySharePaise,
      ownerSharePaise: metadata.ownerSharePaise, companyPaidPaise: metadata.companyPaidPaise, ownerPaidPaise: metadata.ownerPaidPaise });
    const amount = obligations.recoverableFromOwnerPaise || obligations.reimbursableToOwnerPaise;
    if (!amount || adjustment.amountPaise !== amount || adjustment.kind !== (obligations.recoverableFromOwnerPaise ? "DEDUCTION" : "REIMBURSEMENT")
      || metadata.recoverableFromOwnerPaise !== obligations.recoverableFromOwnerPaise || metadata.reimbursableToOwnerPaise !== obligations.reimbursableToOwnerPaise) {
      throw new Error("Inconsistent adjustment");
    }
  } catch {
    throw new ApiError(409, "The expense adjustment does not match its confirmed payments. Review the expense before applying it.");
  }
  const before = beforeSnapshot || ownerExpenseSettlementSnapshot(settlement), field = adjustment.kind === "DEDUCTION" ? "newExpenseMade" : "expenseReimbursement";
  settlement[field] = vehicleOwnerRupees(vehicleOwnerPaise(settlement[field] || 0, field) + adjustment.amountPaise);
  if (adjustment.kind === "DEDUCTION") settlement.appliedExpenseDeductions = vehicleOwnerRupees(vehicleOwnerPaise(settlement.appliedExpenseDeductions || 0) + adjustment.amountPaise);
  settlement.updatedBy = actor;
  await settlement.save({ session });
  expense.$locals.applyOwnerAdjustment = true;
  expense.$locals.teamOwnerAllocationWrite = true;
  expense.updatedBy = actor;
  expense.ownerExpense.adjustment = { status: "APPLIED", kind: adjustment.kind, amountPaise: adjustment.amountPaise,
    settlementId: settlement._id, appliedBy: actor, appliedByName: actorName, appliedAt: new Date(),
    period: `${settlement.year}-${String(settlement.month).padStart(2, "0")}`, before, after: ownerExpenseSettlementSnapshot(settlement) };
  await expense.save({ session });
  return true;
}

export async function applyConfirmedTeamExpense({ expense, session, settlement, now = new Date() }) {
  if (!(expense.ownerExpense?.adjustment?.amountPaise > 0)) return false;
  if (!hasTeamOwnerAllocation(expense) || expense.ownerExpense.accountingVersion !== 2 && expense.ownerExpense.paymentState !== "CONFIRMED"
    || expense.status !== "transferred" || expense.ownerExpense.adjustment.status !== "PENDING") return false;
  const [year, month] = currentIndiaDate(now).split("-").map(Number), metadata = expense.ownerExpense;
  const target = settlement || await VehicleOwner.findOne({ vehicleId: expense.vehicle.id, year, month,
    recordKind: { $ne: "PROFILE" }, $or: [{ _id: metadata.ownerProfileId }, { ownerProfileId: metadata.ownerProfileId }, { generatedFrom: metadata.ownerProfileId }] }).session(session);
  // Automatic writes never rewrite a paid, finalized or historical snapshot.
  if (!target || target.year !== year || target.month !== month || target.finalizedAt || target.actualAmountPaid > 0 || target.ownerPaymentHistory?.length
    || String(target.vehicleId) !== String(expense.vehicle.id) || ownerExpenseIdentity(target) !== String(metadata.ownerProfileId)) return false;
  return applyExpenseToOwnerSettlement({ expense, settlement: target, session,
    actor: metadata.paymentConfirmedBy, actorName: metadata.paymentConfirmedByName || metadata.allocatedByName });
}

export async function applyPendingTeamExpensesForSettlement(settlement, session, now = new Date()) {
  const rows = await Expense.find({ "vehicle.id": settlement.vehicleId, "ownerExpense.origin": "TEAM_APPROVAL",
    "ownerExpense.ownerProfileId": ownerExpenseIdentity(settlement), $or: [{ "ownerExpense.paymentState": "CONFIRMED" }, { "ownerExpense.accountingVersion": 2, status: "transferred" }], "ownerExpense.adjustment.status": "PENDING" })
    .sort({ _id: 1 }).limit(100).session(session);
  let applied = 0;
  for (const expense of rows) if (await applyConfirmedTeamExpense({ expense, settlement, session, now })) applied++;
  return applied;
}
