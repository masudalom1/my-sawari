import Expense, { mainOf } from "../models/Expense.js";
import { OWNER_EXPENSE_TYPES } from "../utils/vehicleOwnerExpense.js";
import { ownerExpenseIdentity } from "./vehicleOwnerExpenseAdjustment.service.js";
import { expenseReceiptUpload } from "../utils/expenseAttachments.js";
import { validateTeamApprovalAmount } from "../utils/teamMaintenanceAllocation.js";

// Callers authorize and resolve the relationship inside their transaction.
// Both expense entry points retain the same ownership and vehicle snapshot.
export function ownerExpenseSnapshot(owner, vehicle) {
  return { ownerRecordId: owner._id, ownerProfileId: ownerExpenseIdentity(owner),
    ownerMonth: owner.month, ownerYear: owner.year, company: owner.company,
    ownerName: owner.ownerName, ownerContactNumber: owner.ownerContactNumber,
    vehicleName: vehicle.displayName || vehicle.vehicleName, registrationNumber: vehicle.vehicleNumber };
}

// Existing Add Expense recording, extracted without changing its manual
// settlement policy. Team approval uses the same model and snapshot below.
export async function recordOwnerExpense({ owner, vehicle, input, actor, receipt, session }) {
  const metadata = { ...input, ...ownerExpenseSnapshot(owner, vehicle), settlementHandling: "MANUAL_REVIEW" };
  for (const key of ["vehicleId", "clientRequestId", "totalPaise", "remarks"]) delete metadata[key];
  const expense = new Expense({ recordType: "vehicle_owner", requestedBy: actor._id, requestedByName: actor.fullName,
    clientRequestId: input.clientRequestId, category: input.expenseType, categoryLabel: OWNER_EXPENSE_TYPES[input.expenseType],
    mainCategory: "others", vehicle: { id: owner.vehicleId, number: vehicle.vehicleNumber, name: metadata.vehicleName.slice(0, 80) },
    amount: input.totalPaise / 100, note: input.remarks, status: "recorded", ownerExpense: metadata,
    ...(receipt && { receipt: expenseReceiptUpload(receipt) }) });
  return expense.save({ session });
}

// Synchronize owner metadata on the original Team Expense in approval's own
// transaction. Company follows the same conditional approval without metadata.
export async function approveExpenseRecord({ expense, approval, allocation, actor, session }) {
  validateTeamApprovalAmount(expense, approval.approvedAmount, allocation, mainOf(expense.category));
  const set = { ...approval, ...(allocation && { ownerExpense: allocation, updatedBy: actor._id }) };
  return Expense.findOneAndUpdate({ _id: expense._id, amount: expense.amount, status: "requested", ownerExpense: null }, { $set: set },
    { session, returnDocument: "after", runValidators: true, teamOwnerAllocationWrite: Boolean(allocation) });
}
