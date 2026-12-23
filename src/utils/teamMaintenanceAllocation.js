import ApiError from "./ApiError.js";
import { vehicleOwnerPaise } from "./vehicleOwnerCalculations.js";

export const TEAM_OWNER_ORIGIN = "TEAM_APPROVAL";
export const hasTeamOwnerAllocation = row => row?.ownerExpense?.origin === TEAM_OWNER_ORIGIN;
// The link is committed with approval, so synchronization is already complete
// even while payment or the separate settlement adjustment remains pending.
// Legacy allocations derive the same identity without a database backfill.
export const teamOwnerSourceDto = row => ({ sourceType: "team_expense", sourceExpenseId: String(row._id),
  sourceModule: "Team Expense", sourceExpenseReference: row.ownerExpense?.sourceExpenseReference || row.refNo,
  ownerExpenseId: String(row._id), syncStatus: "synced" });
export const isMaintenanceExpense = (row, legacyMain) => String(row.mainCategory || legacyMain || "").trim().toLowerCase() === "maintenance";
export const ownerExpenseAmount = row => hasTeamOwnerAllocation(row) ? row.ownerExpense.totalPaise / 100 : row.amount;
// Owner-only reads opt in using their existing discriminator. Ordinary expense
// reads keep their original population, including linked team requests.
export function ownerExpenseReadMatch(match) {
  if (match.recordType !== "vehicle_owner") return match;
  const { recordType, $and = [], ...rest } = match;
  return { ...rest, $and: [...$and, { $or: [{ recordType }, { "ownerExpense.origin": TEAM_OWNER_ORIGIN }] }] };
}
export const ownerExpenseAmountExpression = prefix => ({ $cond: [
  { $eq: [`$${prefix}ownerExpense.origin`, TEAM_OWNER_ORIGIN] },
  { $divide: [`$${prefix}ownerExpense.totalPaise`, 100] }, `$${prefix}amount`,
] });

export function normalizeTeamMaintenanceAllocation(value, requestedAmount, approvedAmount) {
  if (value === undefined || value === null) throw new ApiError(400, "Choose Owner, Company or Mix for the maintenance expense");
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !["borneBy", "expenseAmount", "serviceAmount", "ownerShare", "ownerRelationship"].includes(key))) {
    throw new ApiError(400, "Invalid maintenance allocation");
  }
  if (!["company", "owner", "mix"].includes(value.borneBy)) throw new ApiError(400, "Choose Owner, Company or Mix");
  if (value.borneBy === "company") {
    if (Object.keys(value).some(key => key !== "borneBy")) throw new ApiError(400, "Company approval does not accept owner allocation amounts");
    return null;
  }
  if (value.ownerRelationship !== undefined) {
    const proof = value.ownerRelationship;
    if (!proof || typeof proof !== "object" || Array.isArray(proof) || Object.keys(proof).length !== 4
      || !/^[a-f\d]{24}$/i.test(proof.recordId) || !/^[a-f\d]{24}$/i.test(proof.profileId)
      || !Number.isSafeInteger(proof.version) || proof.version < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(proof.expenseDate)) throw new ApiError(400, "Invalid owner relationship confirmation");
  }
  const money = (input, label) => {
    try { const amount = vehicleOwnerPaise(input, label); if (amount > 50_000_000) throw new Error(); return amount; }
    catch { throw new ApiError(400, `${label} must be a nonnegative INR amount with at most two decimals`); }
  };
  const partsPaise = money(requestedAmount, "Original Requested Amount"), servicePaise = money(value.serviceAmount === undefined ? 0 : value.serviceAmount, "Service Amount");
  if (partsPaise <= 0) throw new ApiError(400, "Original Requested Amount must be greater than zero");
  if (value.expenseAmount !== undefined && money(value.expenseAmount, "Expense Amount") !== partsPaise) throw new ApiError(400, "Expense Amount must equal the saved original requested amount");
  const totalPaise = partsPaise + servicePaise;
  if (totalPaise > 50_000_000) throw new ApiError(400, "Total Maintenance Cost cannot exceed INR 500,000");
  if (approvedAmount !== undefined && money(approvedAmount, "Team Approve Amount") !== partsPaise) throw new ApiError(400, "Team Approve Amount must equal the original requested amount; service belongs only to the owner expense");
  if (value.borneBy === "owner" && value.ownerShare !== undefined) throw new ApiError(400, "Owner bears the complete owner maintenance cost");
  const ownerSharePaise = value.borneBy === "owner" ? totalPaise : money(value.ownerShare, "Owner Share");
  if (ownerSharePaise > totalPaise) throw new ApiError(400, "Owner Share cannot exceed the owner maintenance total");
  return { borneBy: value.borneBy, totalPaise, partsPaise, servicePaise, ownerSharePaise, companySharePaise: totalPaise - ownerSharePaise };
}

// Recheck both totals at persistence. Service is an owner cost and never an
// exception to the Team requested-amount cap.
export function validateTeamApprovalAmount(expense, approvedAmount, allocation, legacyMain) {
  if (approvedAmount > expense.amount) throw new ApiError(400, "Cannot approve more than the requested amount");
  if (!allocation) {
    if (approvedAmount > expense.amount) throw new ApiError(400, "Cannot approve more than the requested amount");
    return;
  }
  if (!isMaintenanceExpense(expense, legacyMain) || allocation.origin !== TEAM_OWNER_ORIGIN || !["owner", "mix"].includes(allocation.borneBy)) {
    throw new ApiError(400, "Additional service approval applies only to Owner or Mix Maintenance requests");
  }
  const fields = ["partsPaise", "servicePaise", "totalPaise", "ownerSharePaise", "companySharePaise"];
  if (allocation.accountingVersion !== 2) throw new ApiError(400, "New owner allocations must separate Team and owner expense amounts");
  if (approvedAmount === undefined || fields.some(key => !Number.isSafeInteger(allocation[key]) || allocation[key] < 0 || allocation[key] > 50_000_000)) {
    throw new ApiError(400, "Invalid approved maintenance amounts");
  }
  const expected = normalizeTeamMaintenanceAllocation({ borneBy: allocation.borneBy, expenseAmount: allocation.partsPaise / 100,
    serviceAmount: allocation.servicePaise / 100, ...(allocation.borneBy === "mix" && { ownerShare: allocation.ownerSharePaise / 100 }) }, expense.amount, approvedAmount);
  if (fields.some(key => allocation[key] !== expected[key])) throw new ApiError(400, "The approved maintenance amounts do not match the requested amount and service charge");
}
