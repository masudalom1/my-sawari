import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import ApiError from "../utils/ApiError.js";
import { parseIndiaDate } from "../utils/indiaDateRange.js";
import { vehicleOwnerPaise, vehicleOwnerRupees } from "../utils/vehicleOwnerCalculations.js";
import { currentOwnerRentPeriod, generateMonthlyOwnerRent, ownerRentPeriod, refreshOwnerRentTerms, saveOwnerRentSchedule, vehicleOwnerOnboardingDate } from "./vehicleOwnerRent.service.js";

const identity = record => String(record.ownerProfileId || record.generatedFrom || record._id);
const fail = (status, message, code = "INVALID_INPUT", fieldErrors) => {
  const error = new ApiError(status, message);
  error.responseBody = { success: false, message, code, ...(fieldErrors && { fieldErrors }) };
  return error;
};
export function ownerAgreementInput(input) {
  let rate;
  try { rate = vehicleOwnerRupees(vehicleOwnerPaise(input.rate)); if (!(rate > 0)) throw new Error(); }
  catch { throw fail(400, "Enter a positive monthly owner rent with at most two decimal places.", "INVALID_INPUT", { rate: "Enter a positive INR amount with up to two decimal places." }); }
  try { parseIndiaDate(input.onboardingDate, "Onboarding date"); }
  catch { throw fail(400, "Enter a valid onboarding date.", "INVALID_INPUT", { onboardingDate: "Select a valid onboarding date." }); }
  return { rate, onboardingDate: input.onboardingDate };
}
export function assignOwnerAgreement(profile, input, actor) {
  profile.rate = input.rate;
  if (profile.ownerRentTerms?.onboardingDate !== input.onboardingDate) profile.ownerRentTerms = {
    version: 1, onboardingDate: input.onboardingDate, maintenanceDates: [], deductibleMaintenanceDates: [],
    refreshedAt: new Date(), refreshedBy: actor, refreshSource: "AUTHORIZED_ACTION",
  };
}
export async function ownerAgreementSource(record, vehicle, scope, session = null) {
  const root = identity(record);
  const profile = await VehicleOwner.findOne({ vehicleId: record.vehicleId, recordKind: "PROFILE", ...scope.records,
    $or: [{ _id: root }, { ownerProfileId: root }] }).session(session);
  if (profile) return profile;
  if (vehicle?.ownerRentSchedule?.sourceRecordId) {
    const source = await VehicleOwner.findOne({ _id: vehicle.ownerRentSchedule.sourceRecordId, vehicleId: record.vehicleId, ...scope.records }).session(session);
    if (source && identity(source) === root) return source;
  }
  return record;
}
export async function ownerAgreementDto(record, vehicle, scope) {
  const source = await ownerAgreementSource(record, vehicle, scope);
  return { _id: String(source._id), version: source.__v ?? 0, rate: source.rate ?? null, recurring: source.recordKind === "PROFILE" && source.rate > 0,
    onboardingDate: source.ownerRentTerms?.onboardingDate || vehicleOwnerOnboardingDate(vehicle) };
}
export async function prepareOwnerAgreementEdit(record, vehicle, scope, input) {
  const proposed = ownerAgreementInput(input), source = await ownerAgreementSource(record, vehicle, scope);
  if (input.rentAgreementId !== undefined && input.rentAgreementId !== String(source._id)
    || input.rentAgreementVersion !== undefined && input.rentAgreementVersion !== (source.__v ?? 0)) throw fail(409, "The rent agreement changed. Reload before saving.", "EDIT_CONFLICT");
  const changing = proposed.rate !== source.rate || proposed.onboardingDate !== (source.ownerRentTerms?.onboardingDate || vehicleOwnerOnboardingDate(vehicle));
  const schedule = vehicle?.ownerRentSchedule, period = currentOwnerRentPeriod();
  if (changing && schedule?.nextPeriod <= ownerRentPeriod(period.month, period.year)) {
    if (!schedule.enabled) throw fail(409, "Resume and generate pending rent before changing this agreement, so older months retain their agreed rate.", "PENDING_OWNER_RENT");
    const result = await generateMonthlyOwnerRent({ vehicleId: record.vehicleId, scope: scope.records });
    if (result.failed || result.remaining) throw fail(409, "Pending rent is still being generated. Generate Due Rent and retry before changing the agreement.", "PENDING_OWNER_RENT");
  }
  return { ...proposed, sourceId: String(source._id), sourceVersion: source.__v ?? 0, changing };
}

// Caller owns the transaction. Keep the mutable agreement in the existing
// PROFILE row; monthly SETTLEMENT rows remain immutable financial snapshots.
export async function applyOwnerAgreementEdit({ record, root, vehicle, scope, input, proposal, actor, session }) {
  const locked = await Vehicle.findOneAndUpdate({ _id: record.vehicleId, ...scope.records, isDeleted: { $ne: true } },
    { $inc: { ownerAssignmentRevision: 1 } }, { session, new: true, timestamps: false }).select("+ownerRentSchedule");
  if (!locked) throw fail(404, "Vehicle not found.", "VEHICLE_NOT_FOUND");
  let source = await ownerAgreementSource(record, locked, scope, session);
  if (String(source._id) !== proposal.sourceId || (source.__v ?? 0) !== proposal.sourceVersion) throw fail(409, "The rent agreement changed. Reload before saving.", "EDIT_CONFLICT");
  if (!proposal.changing && source.recordKind !== "PROFILE") return;
  if (locked.ownerRentSchedule) {
    const active = await VehicleOwner.findById(locked.ownerRentSchedule.sourceRecordId).session(session);
    if (active && identity(active) !== identity(record)) throw fail(409, "Open the active owner's record to change this vehicle's agreement.", "OWNER_ALREADY_ASSIGNED");
  }
  if (source.recordKind !== "PROFILE") {
    source = new VehicleOwner({ recordKind: "PROFILE", vehicleId: record.vehicleId, ownerProfileId: identity(record),
      ownerName: record.ownerName, ownerContactNumber: record.ownerContactNumber, createdBy: actor, updatedBy: actor });
    // Preserve the original private bank number while moving the recurring
    // template, without requiring it to pass through the browser.
    const saved = await VehicleOwner.findById(record._id).select("+accountNumberEnc").session(session);
    for (const field of ["alternateContactNumber", "ownerEmail", "ownerAddress", "ownerPinCode", "accountHolderName", "bankName", "branchName", "accountNumberEnc", "accountLast4", "ifscCode", "upiId", "ratePerDay"]) source[field] = saved[field];
  } else if (String(source._id) === String(record._id)) source = record;
  else if (root && String(source._id) === String(root._id)) source = root;
  for (const field of ["ownerName", "ownerContactNumber", "alternateContactNumber", "ownerEmail", "ownerAddress", "ownerPinCode", "accountHolderName", "bankName", "branchName", "ifscCode", "upiId"]) if (Object.hasOwn(input, field)) source[field] = record[field];
  if (Object.hasOwn(input, "accountNumber") && source !== record) { source.accountNumberEnc = record.accountNumberEnc; source.accountLast4 = record.accountLast4; }
  assignOwnerAgreement(source, proposal, actor); source.updatedBy = actor;
  await saveOwnerRentSchedule(source, locked.ownerRentSchedule?.enabled ?? true, actor, session);
  const current = currentOwnerRentPeriod();
  let monthly = await VehicleOwner.findOne({ vehicleId: record.vehicleId, year: current.year, month: current.month, ...scope.records }).session(session);
  if (monthly && identity(monthly) === identity(record) && !monthly.finalizedAt && !monthly.actualAmountPaid && !monthly.ownerPaymentHistory?.length && proposal.changing) {
    if (String(monthly._id) === String(record._id)) monthly = record;
    else if (root && String(monthly._id) === String(root._id)) monthly = root;
    const adjustment = vehicleOwnerPaise(monthly.carRent) - vehicleOwnerPaise(monthly.rate);
    const newBasis = vehicleOwnerPaise(proposal.rate) + adjustment;
    if (newBasis < 0) throw fail(409, "The saved manual rent adjustment exceeds the new rate. Review it in rent management before changing this agreement.", "OWNER_MANUAL_ADJUSTMENT_CONFLICT");
    monthly.rate = proposal.rate; monthly.carRent = vehicleOwnerRupees(newBasis); monthly.updatedBy = actor;
    await refreshOwnerRentTerms(monthly, vehicle, actor, { session, explicit: true, onboardingDate: proposal.onboardingDate });
    if (monthly !== record && monthly !== root) await monthly.save({ session });
  }
  if (source !== record && source !== root) await source.save({ session });
}

// One row per vehicle and selected month. A future/unconfigured profile stays
// visible until a settlement exists; its agreement never counts as a liability.
export function ownerProfileVisibilityStages(month, year) {
  if (!month || !year) return [];
  return [{ $lookup: { from: VehicleOwner.collection.name, let: { vehicle: "$vehicleId", profile: { $eq: ["$recordKind", "PROFILE"] } },
    pipeline: [{ $match: { month: Number(month), year: Number(year), $expr: { $and: ["$$profile", { $eq: ["$vehicleId", "$$vehicle"] }] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: "periodSettlement" } },
    { $match: { "periodSettlement.0": { $exists: false } } }, { $unset: "periodSettlement" }];
}
