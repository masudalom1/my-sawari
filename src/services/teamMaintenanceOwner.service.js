import Vehicle from "../models/vehicle.model.js";
import mongoose from "mongoose";
import VehicleOwner from "../models/vehicleOwner.model.js";
import ApiError from "../utils/ApiError.js";
import { currentIndiaDate, parseIndiaDate } from "../utils/indiaDateRange.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { normalizeTeamMaintenanceAllocation, TEAM_OWNER_ORIGIN, hasTeamOwnerAllocation, isMaintenanceExpense } from "../utils/teamMaintenanceAllocation.js";
import { mainOf } from "../models/Expense.js";
import { ownerExpenseIdentity, applyConfirmedTeamExpense } from "./vehicleOwnerExpenseAdjustment.service.js";
import { reusableExpenseReceipt, expenseReceiptFileName, expenseReceiptUpload } from "./expenseAttachments.js";
import { ownerExpenseSnapshot } from "./vehicleOwnerExpense.service.js";
import { calculateOwnerExpenseObligations } from "../utils/vehicleOwnerExpenseObligations.js";
import { vehicleOwnerPaise } from "../utils/vehicleOwnerCalculations.js";

const ownerFields = "vehicleId company recordKind ownerProfileId generatedFrom ownerName ownerContactNumber rate month year ownerRentTerms.onboardingDate createdAt __v";
const relationshipError = message => new ApiError(409, `${message} Resolve the ownership relationship or choose Company.`);
const startDate = owner => {
  const saved = owner?.ownerRentTerms?.onboardingDate;
  if (saved) { try { parseIndiaDate(saved, "Ownership onboarding date"); return saved; } catch { throw relationshipError("The owner's onboarding date is invalid."); } }
  return owner?.recordKind === "PROFILE" && owner.createdAt && Number.isFinite(+new Date(owner.createdAt)) ? currentIndiaDate(new Date(owner.createdAt)) : null;
};

// A monthly row is an ownership snapshot. A mutable current profile must never
// replace that snapshot merely because its vehicle name happens to match.
export async function resolveTeamMaintenanceOwner({ doc, actor, session = null, lock = false, now = new Date() }) {
  if (!mongoose.isObjectIdOrHexString(doc.vehicle?.id)) throw relationshipError("This expense has no valid vehicle ID.");
  const scope = await fleetReadScope(actor, "Vehicles Owner", session);
  const filter = { _id: doc.vehicle.id, ...scope.records, isDeleted: { $ne: true } };
  const vehicle = lock ? await Vehicle.findOneAndUpdate(filter, { $inc: { ownerAssignmentRevision: 1 } }, { session, returnDocument: "after", timestamps: false }).select("vehicleName displayName vehicleNumber +ownerRentSchedule")
    : await Vehicle.findOne(filter).select("vehicleName displayName vehicleNumber +ownerRentSchedule").session(session);
  if (!vehicle) throw relationshipError("The expense's vehicle is unavailable in your authorized fleet.");
  if (!(vehicle.displayName || vehicle.vehicleName)?.trim() || !vehicle.vehicleNumber?.trim()) throw relationshipError("The saved vehicle name or registration number is missing.");
  const spentAt = doc.expenseAt || doc.createdAt;
  if (!spentAt || !Number.isFinite(+new Date(spentAt))) throw relationshipError("This expense has no valid expense date.");
  const expenseDate = currentIndiaDate(new Date(spentAt)), [year, month] = expenseDate.split("-").map(Number), today = currentIndiaDate(now);
  if (expenseDate > today) throw relationshipError("The expense date is in the future.");
  const monthly = await VehicleOwner.find({ vehicleId: vehicle._id, ...scope.records, year, month, recordKind: { $ne: "PROFILE" } }).select(ownerFields).limit(2).session(session);
  const profiles = await VehicleOwner.find({ vehicleId: vehicle._id, ...scope.records, recordKind: "PROFILE" }).select(ownerFields).limit(2).session(session);
  if (monthly.length > 1 || profiles.length > 1) throw relationshipError("More than one owner relationship matches this vehicle and period.");
  let owner = monthly[0], basis = "MONTHLY_SETTLEMENT";
  const profile = profiles[0], profileStart = profile && startDate(profile);
  if (owner && startDate(owner) > expenseDate) owner = null;
  if (owner && profile && ownerExpenseIdentity(owner) !== ownerExpenseIdentity(profile) && (!profileStart || profileStart <= expenseDate)) {
    throw relationshipError("The monthly ownership snapshot conflicts with this vehicle's owner profile for the expense date.");
  }
  if (!owner) {
    owner = profile; basis = "OWNER_PROFILE";
    if (!owner && vehicle.ownerRentSchedule?.sourceRecordId) {
      owner = await VehicleOwner.findOne({ _id: vehicle.ownerRentSchedule.sourceRecordId, vehicleId: vehicle._id, ...scope.records }).select(ownerFields).session(session);
      basis = "RENT_AGREEMENT";
    }
    if (!owner) throw relationshipError("No vehicle owner is recorded for this expense period.");
    if (basis === "RENT_AGREEMENT" && (!(owner.year > 0 && owner.month >= 1 && owner.month <= 12) || owner.year * 12 + owner.month > year * 12 + month)) {
      throw relationshipError("The rent agreement does not establish ownership for this expense period.");
    }
    const since = startDate(owner), recordedAt = owner.createdAt && Number.isFinite(+new Date(owner.createdAt)) ? currentIndiaDate(new Date(owner.createdAt)) : null;
    if (!since || since > expenseDate) throw relationshipError("This owner relationship does not cover the expense date.");
    if (expenseDate.slice(0, 7) !== today.slice(0, 7) && (!recordedAt || recordedAt > expenseDate)) {
      throw relationshipError("Historical ownership cannot be established from the current owner profile. A saved ownership record for that period is required.");
    }
  }
  if (!owner.ownerName?.trim() || !/^\+?[1-9]\d{7,14}$/.test(owner.ownerContactNumber || "")) throw relationshipError("The owner name or contact number is missing or invalid.");
  const proof = { recordId: String(owner._id), profileId: ownerExpenseIdentity(owner), version: owner.__v ?? 0, expenseDate };
  return { owner, vehicle, expenseDate, summary: { eligible: true, basis, expenseDate, historical: expenseDate.slice(0, 7) !== today.slice(0, 7),
    vehicle: { id: String(vehicle._id), name: vehicle.displayName || vehicle.vehicleName, number: vehicle.vehicleNumber },
    owner: { id: String(owner._id), profileId: proof.profileId, name: owner.ownerName, contactNumber: owner.ownerContactNumber,
      monthlyRent: Number.isFinite(owner.rate) && owner.rate > 0 ? owner.rate : null }, proof } };
}

export async function teamMaintenanceOwnerPreview(doc, actor) {
  try { return (await resolveTeamMaintenanceOwner({ doc, actor })).summary; }
  catch (error) { return { eligible: false, message: error instanceof ApiError ? error.message : "Vehicle owner information could not be loaded. Refresh or choose Company." }; }
}

export async function prepareTeamOwnerAllocation({ doc, input, approvedAmount, actor, receipt, session }) {
  if (!isMaintenanceExpense(doc, mainOf(doc.category))) {
    if (input !== undefined) throw new ApiError(400, "Owner allocation applies only to Maintenance requests");
    if (receipt) throw new ApiError(400, "An approval receipt applies only to Owner or Mix maintenance allocation");
    return null;
  }
  const allocation = normalizeTeamMaintenanceAllocation(input, doc.amount, approvedAmount);
  if (!allocation) {
    if (receipt) throw new ApiError(400, "An approval receipt applies only to Owner or Mix maintenance allocation");
    return null;
  }
  if (!isMaintenanceExpense(doc, mainOf(doc.category)) || !doc.vehicle?.id) throw new ApiError(400, "Owner allocation is available only for a vehicle Maintenance request");
  const originalReceipt = reusableExpenseReceipt(doc.receipt) ? { url: doc.receipt.url, publicId: doc.receipt.publicId,
    fileName: expenseReceiptFileName(doc.receipt), mimeType: doc.receipt.mimeType, size: doc.receipt.size } : null;
  if (receipt && !reusableExpenseReceipt(expenseReceiptUpload(receipt))) throw new ApiError(400, "Use a valid JPG, JPEG, PNG or WebP bill / receipt up to 10 MB");
  if (!originalReceipt && !receipt) throw new ApiError(400, "A valid bill / receipt is required for Owner or Mix maintenance allocation. Upload a receipt when the request has none.");
  const { owner, vehicle, expenseDate, summary } = await resolveTeamMaintenanceOwner({ doc, actor, session, lock: true });
  if (input.ownerRelationship && Object.entries(summary.proof).some(([key, value]) => input.ownerRelationship[key] !== value)) throw relationshipError("The vehicle owner relationship changed after this request was opened. Refresh before approval.");
  const prepaid = ["wallet", "cash"].includes(doc.source);
  const paid = prepaid && allocation.servicePaise === 0, now = new Date(), source = doc.toClient();
  const payments = { companyPaidPaise: prepaid ? allocation.partsPaise : 0, ownerPaidPaise: 0 };
  const obligations = calculateOwnerExpenseObligations({ ...allocation, ...payments });
  return { ...allocation, ...ownerExpenseSnapshot(owner, vehicle), accountingVersion: 2, origin: TEAM_OWNER_ORIGIN, sourceExpenseId: doc._id,
    sourceExpenseReference: doc.refNo, sourceCategoryLabel: source.mainCategoryLabel, sourceSubcategoryLabel: source.categoryLabel,
    ownerVersion: owner.__v || 0, expenseType: "maintenance", expenseDate,
    paymentState: paid ? "CONFIRMED" : "AWAITING_PAYMENT", paidBy: payments.companyPaidPaise ? "company" : "pending",
    ...payments, ...obligations,
    hasDowntime: false, rentDeductible: false, maintenanceDays: 0, settlementHandling: "PAYMENT_CONFIRMED",
    allocatedBy: actor._id, allocatedByName: actor.fullName, allocatedAt: now,
    ...(paid && { paymentConfirmedBy: actor._id, paymentConfirmedByName: actor.fullName, paymentConfirmedAt: now }),
    adjustment: { status: allocation.ownerSharePaise ? "PENDING" : "NOT_REQUIRED", amountPaise: obligations.recoverableFromOwnerPaise,
      ...(allocation.ownerSharePaise && { kind: "DEDUCTION", pendingReason: paid ? "NO_OPEN_UNPAID_SETTLEMENT" : "AWAITING_PAYMENT" }) },
    ...(originalReceipt && { requestReceipt: originalReceipt }),
    ...(receipt && { receipt: expenseReceiptUpload(receipt) }) };
}

export async function confirmTeamOwnerPayment(doc, actor, session) {
  if (!hasTeamOwnerAllocation(doc)) return;
  const metadata = doc.ownerExpense;
  if (metadata.accountingVersion === 2) {
    const paid = vehicleOwnerPaise(doc.transferredAmount);
    if (doc.status !== "transferred" || paid !== metadata.partsPaise || vehicleOwnerPaise(doc.approvedAmount) !== paid) throw new ApiError(409, "Team payment must match only the approved Team expense");
    metadata.companyPaidPaise = paid; metadata.ownerPaidPaise = 0; metadata.paidBy = "company";
    metadata.paymentState = paid === metadata.totalPaise ? "CONFIRMED" : "AWAITING_PAYMENT";
    metadata.paymentConfirmedBy = actor._id; metadata.paymentConfirmedByName = actor.fullName; metadata.paymentConfirmedAt = doc.transferredAt;
    Object.assign(metadata, calculateOwnerExpenseObligations({ totalPaise: metadata.totalPaise, companySharePaise: metadata.companySharePaise,
      ownerSharePaise: metadata.ownerSharePaise, companyPaidPaise: paid, ownerPaidPaise: 0 }));
    if (metadata.adjustment.status !== "APPLIED") metadata.adjustment = { status: metadata.recoverableFromOwnerPaise || metadata.ownerSharePaise && paid < metadata.totalPaise ? "PENDING" : "NOT_REQUIRED",
      amountPaise: metadata.recoverableFromOwnerPaise, ...(metadata.ownerSharePaise && { kind: "DEDUCTION", pendingReason: metadata.recoverableFromOwnerPaise ? "NO_OPEN_UNPAID_SETTLEMENT" : "AWAITING_PAYMENT" }) };
    doc.$locals.teamOwnerAllocationWrite = true; doc.updatedBy = actor._id; await doc.save({ session });
    await applyConfirmedTeamExpense({ expense: doc, session }); return;
  }
  let companyPaidPaise;
  try { companyPaidPaise = vehicleOwnerPaise(doc.transferredAmount); } catch { /* Reject missing or imprecise payment evidence below. */ }
  if (doc.status !== "transferred" || companyPaidPaise !== metadata.totalPaise) throw new ApiError(409, "The confirmed payment does not match the maintenance allocation");
  if (metadata.paymentState !== "CONFIRMED") {
    if (metadata.companyPaidPaise !== (metadata.prepaidAmountPaise || 0) || metadata.ownerPaidPaise !== 0
      || metadata.prepaidAmountPaise && metadata.servicePaymentPaise !== 0) throw new ApiError(409, "The previously recorded expense funding changed. Review the payment before confirming it.");
    const obligations = calculateOwnerExpenseObligations({ totalPaise: metadata.totalPaise,
      companySharePaise: metadata.companySharePaise, ownerSharePaise: metadata.ownerSharePaise, companyPaidPaise, ownerPaidPaise: 0 });
    metadata.paymentState = "CONFIRMED"; metadata.paidBy = "company";
    metadata.companyPaidPaise = companyPaidPaise; metadata.ownerPaidPaise = 0;
    if (metadata.prepaidAmountPaise) metadata.servicePaymentPaise = metadata.servicePaise;
    Object.assign(metadata, obligations);
    metadata.paymentConfirmedBy = actor._id; metadata.paymentConfirmedByName = actor.fullName; metadata.paymentConfirmedAt = doc.transferredAt;
    metadata.adjustment = { status: obligations.recoverableFromOwnerPaise ? "PENDING" : "NOT_REQUIRED", amountPaise: obligations.recoverableFromOwnerPaise,
      ...(obligations.recoverableFromOwnerPaise && { kind: "DEDUCTION", pendingReason: "NO_OPEN_UNPAID_SETTLEMENT" }) };
    doc.$locals.teamOwnerAllocationWrite = true; doc.updatedBy = actor._id;
    await doc.save({ session });
  }
  await applyConfirmedTeamExpense({ expense: doc, session });
}
