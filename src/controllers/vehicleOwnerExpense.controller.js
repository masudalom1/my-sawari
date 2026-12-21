import mongoose from "mongoose";
import Expense from "../models/Expense.js";
import Maintenance from "../models/maintenance.model.js";
import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import cloudinary from "../config/cloudinary.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import { readExpenseAsset } from "../services/expenseAttachments.js";
import { markChanged } from "../realtime/changeFeed.js";
import { normalizeOwnerExpense, OWNER_EXPENSE_TYPES, vehicleOwnerExpenseDto as dto } from "../utils/vehicleOwnerExpense.js";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { currentIndiaDate } from "../utils/indiaDateRange.js";
import { vehicleOwnerInteger, vehicleOwnerPaise, vehicleOwnerRupees } from "../utils/vehicleOwnerCalculations.js";
import { isOwnerCommitUnknown } from "../utils/vehicleOwnerDatabaseErrors.js";
import { recordDto } from "./vehicleOwner.controller.js";
import { currentOwnerRentPeriod, readMonthlyOwnerRentBreakdown, vehicleOwnerOnboardingDate, refreshOwnerRentTerms } from "../services/vehicleOwnerRent.service.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { readOwnerPaymentHistory } from "../services/vehicleOwnerPayment.service.js";
import { OWNER_HISTORY_TABS, readVehicleOwnerHistory, readVehicleOwnerSettlementHistory } from "../services/vehicleOwnerHistory.service.js";
import { readOwnerMaintenanceDetails } from "../services/vehicleOwnerMaintenanceHistory.service.js";
import { OWNER_HISTORY_FILTER_KEYS, parseOwnerHistoryFilters } from "../utils/vehicleOwnerHistoryFilters.js";
import { ownerHistoryExportTotals } from "../utils/vehicleOwnerHistoryExport.js";
import User from "../models/user.model.js";
import { ownerAgreementDto } from "../services/vehicleOwnerAgreement.service.js";

const fail = (status, message, field) => {
  const error = new ApiError(status, message);
  error.responseBody = { success: false, message, ...(field && { fieldErrors: { [field]: message } }) };
  return error;
};
const id = value => {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) throw fail(400, "Invalid record identifier.");
  return new mongoose.Types.ObjectId(value);
};
const queryPage = (value, field = "page", fallback = 1, max = 100000) => {
  try { return value === undefined ? fallback : vehicleOwnerInteger(value, field, 1, max); }
  catch { throw fail(400, `Invalid ${field}. Enter a whole number from 1 to ${max}.`, field); }
};
async function context(req, session = null, { requireVehicle = true } = {}) {
  const scope = await fleetReadScope(req.user, "Vehicles Owner", session);
  const owner = await VehicleOwner.findOne({ _id: id(req.params.id), ...scope.records }).session(session).maxTimeMS(15000);
  if (!owner) throw fail(404, "Vehicle owner record not found.");
  const vehicle = await Vehicle.findOne({ _id: owner.vehicleId, ...scope.records, isDeleted: { $ne: true } })
    .select("vehicleName displayName vehicleNumber company category pricePerDay status isDeleted createdAt onboardingDate").session(session).lean().maxTimeMS(15000);
  if (!vehicle && requireVehicle) throw fail(404, "Vehicle is unavailable.");
  return { owner, vehicle, scope };
}
export const authorizeOwnerExpense = asyncHandler(async (req, _res, next) => { await context(req); next(); });

async function removeUploads(req) {
  await Promise.all(Object.values(req.files || {}).flat().filter(file => file.filename).map(file =>
    new Promise(resolve => {
      try { cloudinary.uploader.destroy(file.filename, { resource_type: "image", type: "authenticated", invalidate: true }, () => resolve()); }
      catch { resolve(); }
    })));
  req.files = undefined;
}
export { context as ownerFinancialContext, removeUploads as removeOwnerUploads };
async function assertIdempotencyIndex() {
  let indexes;
  try { indexes = await Expense.collection.indexes({ maxTimeMS: 5000 }); }
  catch (error) { if (error.code !== 26) throw error; indexes = []; }
  if (!indexes.some(index => index.unique && !index.sparse && !index.hidden && !index.collation
    && JSON.stringify(Object.entries(index.key)) === JSON.stringify([["requestedBy", 1], ["clientRequestId", 1]])
    && (!index.partialFilterExpression || index.partialFilterExpression.clientRequestId?.$type === "string" && Object.keys(index.partialFilterExpression).length === 1))) {
    throw fail(503, "Expense duplicate protection is unavailable. Have the existing expense indexes checked before retrying.");
  }
}
function sameRequest(row, input, ownerId, hasReceipt) {
  const expected = { ...input }, actual = row.ownerExpense;
  return String(actual.ownerRecordId) === String(ownerId) && String(row.vehicle.id) === input.vehicleId
    && row.amount === input.totalPaise / 100 && row.note === input.remarks && Boolean(row.receipt?.url) === hasReceipt
    && Object.entries(expected).filter(([key]) => !["vehicleId", "totalPaise", "remarks", "clientRequestId"].includes(key))
      .every(([key, value]) => key === "rentDeductible" ? Boolean(actual[key]) === value : actual[key] === value);
}

export const createOwnerExpense = asyncHandler(async (req, res) => {
  let committed = false;
  try {
    if (Object.keys(req.query).length || req.files?.qr) throw fail(400, "Only an optional bill or receipt is accepted.");
    let input;
    try { input = normalizeOwnerExpense(req.body); }
    catch (error) { throw fail(400, error.message, error.field); }
    if (input.rentDeductible && !(await resolveRequestPermissions(req)).effectivePermissions[PERMISSIONS.vehicleOwners.edit]) {
      throw fail(403, "Owner edit permission is required to approve rent-deductible downtime.", "rentDeductible");
    }
    await assertIdempotencyIndex();
    const match = { recordType: "vehicle_owner", requestedBy: req.user._id, clientRequestId: input.clientRequestId };
    let saved, duplicate = false;
    await Expense.db.transaction(async session => {
      const { owner, vehicle, scope } = await context(req, session);
      saved = await Expense.findOne({ ...match, ...expenseScope(scope) }).session(session);
      if (saved) {
        if (!sameRequest(saved, input, owner._id, Boolean(req.files?.receipt?.[0]))) throw fail(409, "This request identifier was already used for a different expense.");
        duplicate = true; return;
      }
      if (String(owner.vehicleId) !== input.vehicleId) throw fail(409, "The selected vehicle and owner relationship changed. Close and reopen this form.", "vehicleId");
      if (owner.__v !== input.ownerVersion) throw fail(409, "The owner record changed. Close and reopen this form before saving.", "ownerVersion");
      // Cost recording takes a verified owner snapshot. Expense recoveries stay
      // manual; only explicitly approved rent-day changes may refresh an open
      // current-month calculation in this same transaction.
      const receipt = req.files?.receipt?.[0];
      const vehicleName = vehicle.displayName || vehicle.vehicleName;
      const metadata = { ...input, ownerRecordId: owner._id, ownerProfileId: owner.ownerProfileId || owner.generatedFrom || owner._id,
        ownerMonth: owner.month, ownerYear: owner.year,
        company: owner.company, ownerName: owner.ownerName, ownerContactNumber: owner.ownerContactNumber,
        vehicleName, settlementHandling: "MANUAL_REVIEW" };
      for (const key of ["vehicleId", "clientRequestId", "totalPaise", "remarks"]) delete metadata[key];
      saved = new Expense({ recordType: "vehicle_owner", requestedBy: req.user._id, requestedByName: req.user.fullName,
        clientRequestId: input.clientRequestId, category: input.expenseType, categoryLabel: OWNER_EXPENSE_TYPES[input.expenseType],
        mainCategory: "others", vehicle: { id: owner.vehicleId, number: vehicle.vehicleNumber, name: vehicleName.slice(0, 80) },
        amount: input.totalPaise / 100, note: input.remarks, status: "recorded", ownerExpense: metadata,
        ...(receipt && { receipt: { url: receipt.path, publicId: receipt.filename } }) });
      await saved.save({ session });
      if (input.rentDeductible) {
        const { year, month } = currentOwnerRentPeriod();
        const target = await VehicleOwner.findOne({ ...scope.records, ...ledgerIdentity(owner), year, month }).session(session);
        if (target && await refreshOwnerRentTerms(target, vehicle, req.user._id, { session, explicit: true })) {
          target.updatedBy = req.user._id; await target.save({ session });
        }
      }
    });
    committed = true;
    if (duplicate) await removeUploads(req); else req.files = undefined;
    markChanged(["expenses", "vehicleOwners"], saved.ownerExpense.company);
    res.status(duplicate ? 200 : 201).json({ success: true, duplicate, data: dto(saved),
      message: input.rentDeductible ? "Expense recorded. Approved downtime is included in eligible open owner-rent calculations; expense recoveries remain pending manual adjustment."
        : "Vehicle expense recorded for manual settlement review. Rent and payment totals were not changed." });
  } catch (error) {
    if (!committed && !isOwnerCommitUnknown(error)) await removeUploads(req);
    if (error.code === 11000) throw fail(409, "This expense request was already saved. Retry the same request to retrieve it.");
    if (error instanceof mongoose.Error.VersionError) throw fail(409, "The owner record changed. Close and reopen the form.", "ownerVersion");
    throw error;
  }
});

export const listOwnerExpenses = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).some(key => !["page", "limit"].includes(key))) throw fail(400, "Unsupported expense query.");
  const page = queryPage(req.query.page), limit = queryPage(req.query.limit, "limit", 20, 100);
  const { owner, scope } = await context(req, null, { requireVehicle: false });
  const rows = await Expense.find({ recordType: "vehicle_owner", "ownerExpense.ownerRecordId": owner._id, ...expenseScope(scope) })
    .sort({ expenseAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).maxTimeMS(15000);
  res.json({ success: true, data: rows.slice(0, limit).map(dto), page, limit, hasMore: rows.length > limit });
});
export const getOwnerExpenseReceipt = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length) throw fail(400, "Receipt reads do not accept query parameters.");
  // Authorize the immutable cost snapshot. The original ledger row can move
  // into a different scope, while its historical receipt must remain with the
  // business that recorded the cost.
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const row = await Expense.findOne({ recordType: "vehicle_owner", _id: id(req.params.expenseId), "ownerExpense.ownerRecordId": id(req.params.id), ...expenseScope(scope) }).maxTimeMS(15000);
  if (!row) throw fail(404, "Expense receipt not found.");
  const asset = await readExpenseAsset(row, "receipt");
  res.set({ "Content-Type": asset.contentType, "X-Content-Type-Options": "nosniff" }).send(asset.bytes);
});

const identity = owner => String(owner.ownerProfileId || owner.generatedFrom || owner._id);
const expenseScope = scope => scope.records.company ? { "ownerExpense.company": scope.records.company } : {};
const expenseIdentity = (owner, scope) => ({ recordType: "vehicle_owner", "vehicle.id": owner.vehicleId, "ownerExpense.ownerProfileId": new mongoose.Types.ObjectId(identity(owner)),
  ...expenseScope(scope) });
// The original row anchors its immutable expense history even after relinking.
// Pending totals and application use the stricter current relationship above.
const expenseHistoryIdentity = (owner, scope) => ({ recordType: "vehicle_owner", ...expenseScope(scope), $or: [
  { "vehicle.id": owner.vehicleId, "ownerExpense.ownerProfileId": new mongoose.Types.ObjectId(identity(owner)) },
  { "ownerExpense.ownerRecordId": owner._id },
] });
const matchesOwnership = (expense, owner) => String(expense.vehicle.id) === String(owner.vehicleId)
  && String(expense.ownerExpense.ownerProfileId) === identity(owner);
const ledgerIdentity = owner => ({ vehicleId: owner.vehicleId, $or: [{ _id: new mongoose.Types.ObjectId(identity(owner)) },
  { ownerProfileId: new mongoose.Types.ObjectId(identity(owner)) }, { generatedFrom: new mongoose.Types.ObjectId(identity(owner)) }] });

export const getOwnerFinancialHistory = asyncHandler(async (req, res) => {
  if (req.query.view === "maintenance") {
    if (Object.keys(req.query).some(key => !["view", "vehicleId", "maintenanceId", "source", "allocationPage"].includes(key))) throw fail(400, "Unsupported maintenance history query.");
    const vehicleId = id(req.query.vehicleId), maintenanceId = id(req.query.maintenanceId), allocationPage = queryPage(req.query.allocationPage, "allocationPage");
    if (!["maintenance", "expense"].includes(req.query.source)) throw fail(400, "Invalid maintenance source.");
    const { owner, scope } = await context(req, null, { requireVehicle: false });
    if (String(vehicleId) !== String(owner.vehicleId)) throw fail(409, "The selected vehicle changed. Close History and refresh the owner records.");
    return res.json({ success: true, data: await readOwnerMaintenanceDetails({ owner, scope, source: req.query.source, maintenanceId, allocationPage }) });
  }
  if (req.query.view === "settlement") {
    if (Object.keys(req.query).some(key => !["view", "vehicleId", "settlementId", "expensePage", "maintenancePage", "paymentPage"].includes(key))) throw fail(400, "Unsupported settlement history query.");
    const vehicleId = id(req.query.vehicleId), settlementId = id(req.query.settlementId);
    const [expensePage, maintenancePage, paymentPage] = ["expensePage", "maintenancePage", "paymentPage"].map(key => queryPage(req.query[key], key));
    const { owner, scope } = await context(req, null, { requireVehicle: false });
    if (String(vehicleId) !== String(owner.vehicleId)) throw fail(409, "The selected vehicle changed. Close History and refresh the owner records.");
    const { record, ...history } = await readVehicleOwnerSettlementHistory({ owner, scope, settlementId, expensePage, maintenancePage, paymentPage });
    return res.json({ success: true, data: { ...history, settlement: recordDto(record, null) } });
  }
  if (["vehicle", "export"].includes(req.query.view)) {
    const exporting = req.query.view === "export", now = new Date();
    if (Object.keys(req.query).some(key => !["view", "vehicleId", "tab", ...(exporting ? [] : ["page"]), ...OWNER_HISTORY_FILTER_KEYS].includes(key))) throw fail(400, "Unsupported vehicle history query.");
    const page = queryPage(req.query.page), tab = req.query.tab ?? "monthly-rents", vehicleId = id(req.query.vehicleId);
    if (!OWNER_HISTORY_TABS.includes(tab)) throw fail(400, "Invalid history tab.");
    const filters = parseOwnerHistoryFilters(req.query, tab, now);
    const { owner, scope } = await context(req, null, { requireVehicle: false });
    if (String(vehicleId) !== String(owner.vehicleId)) throw fail(409, "The selected vehicle changed. Close History and refresh the owner records.");
    const { current, vehicle, records, ...history } = await readVehicleOwnerHistory({ owner, scope, page, tab, filters, now, exporting });
    if (exporting) {
      const company = await User.findById(owner.company).select("businessName").lean();
      return res.json({ success: true, data: { ...history, reportTotals: ownerHistoryExportTotals(tab, records), vehicleId: String(owner.vehicleId), records: tab === "monthly-rents" ? records.map(row => recordDto(row, null)) : records,
        companyName: company?.businessName || "Business name unavailable", generatedAt: now.toISOString(),
        owner: { name: history.summary.ownerName, contactNumber: history.summary.ownerContactNumber, address: (current || owner).ownerAddress || "", email: (current || owner).ownerEmail || "" } } });
    }
    return res.json({ success: true, data: { ...history, vehicleId: String(owner.vehicleId), currentSettlement: current ? recordDto(current, vehicle) : null,
      records: tab === "monthly-rents" ? records.map(row => recordDto(row, null)) : records } });
  }
  if (Object.keys(req.query).some(key => !["page", "expensePage", "paymentPage", "paymentPeriod"].includes(key))
    || req.query.paymentPeriod !== undefined && !["current", "all"].includes(req.query.paymentPeriod)) throw fail(400, "Unsupported history query.");
  const page = queryPage(req.query.page), expensePage = queryPage(req.query.expensePage, "expensePage"), paymentPage = queryPage(req.query.paymentPage, "paymentPage"), limit = 20;
  const { owner, vehicle, scope } = await context(req, null, { requireVehicle: false }), rentPeriod = currentOwnerRentPeriod();
  const { year, month } = rentPeriod;
  const ledgerFilter = { ...scope.records, ...ledgerIdentity(owner), recordKind: { $ne: "PROFILE" } }, expenseFilter = expenseIdentity(owner, scope);
  const [current, settlements, expenses, totals] = await Promise.all([
    VehicleOwner.findOne({ ...ledgerFilter, year, month }).maxTimeMS(15000),
    VehicleOwner.find(ledgerFilter).sort({ year: -1, month: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).maxTimeMS(15000),
    Expense.find(expenseHistoryIdentity(owner, scope)).sort({ expenseAt: -1, _id: -1 }).skip((expensePage - 1) * limit).limit(limit + 1).maxTimeMS(15000),
    Expense.aggregate([{ $match: expenseFilter }, { $group: { _id: null,
      pendingRecoveryPaise: { $sum: { $cond: [{ $eq: ["$ownerExpense.adjustment.status", "PENDING"] }, "$ownerExpense.recoverableFromOwnerPaise", 0] } },
      pendingReimbursementPaise: { $sum: { $cond: [{ $eq: ["$ownerExpense.adjustment.status", "PENDING"] }, "$ownerExpense.reimbursableToOwnerPaise", 0] } } } }]).option({ maxTimeMS: 15000 }),
  ]);
  const rentBreakdown = current ? await readMonthlyOwnerRentBreakdown({ record: current, vehicle, period: rentPeriod, expenseFilter }) : null;
  const agreement = await ownerAgreementDto(owner, vehicle, scope);
  const ownerContext = { _id: String(owner._id), recordKind: owner.recordKind, version: owner.__v ?? 0, vehicleId: String(owner.vehicleId), vehicleName: vehicle?.displayName || vehicle?.vehicleName || owner.vehicleName,
    registrationNumber: vehicle?.vehicleNumber || owner.registrationNumber, ownerName: (current || owner).ownerName,
    ownerContactNumber: (current || owner).ownerContactNumber, agreedMonthlyRent: agreement.recurring ? agreement.rate : null,
    onboardingDate: rentBreakdown?.onboardingDate || agreement.onboardingDate || vehicleOwnerOnboardingDate(vehicle) };
  const pendingRecoveryPaise = totals[0]?.pendingRecoveryPaise || 0, pendingReimbursementPaise = totals[0]?.pendingReimbursementPaise || 0;
  const paymentHistory = await readOwnerPaymentHistory({ ...ledgerFilter, ...(req.query.paymentPeriod === "all" ? {} : { year, month }) }, paymentPage);
  const firstPayment = current?.ownerPaymentHistory?.[0];
  res.json({ success: true, data: { period: { year, month }, rentPeriod, ownerContext, rentBreakdown,
    currentSettlement: current ? recordDto(current, vehicle) : null, ...paymentHistory, paymentPage,
    openingPaidAmount: current ? vehicleOwnerRupees(firstPayment ? firstPayment.totalPaidBeforePaise : vehicleOwnerPaise(current.actualAmountPaid || 0)) : null,
    pendingRecovery: vehicleOwnerRupees(totals[0]?.pendingRecoveryPaise || 0), pendingReimbursement: vehicleOwnerRupees(totals[0]?.pendingReimbursementPaise || 0),
    pendingNetRecovery: vehicleOwnerRupees(Math.max(pendingRecoveryPaise - pendingReimbursementPaise, 0)),
    pendingNetReimbursement: vehicleOwnerRupees(Math.max(pendingReimbursementPaise - pendingRecoveryPaise, 0)),
    settlements: settlements.slice(0, limit).map(row => recordDto(row, null)),
    expenses: expenses.slice(0, limit).map(row => ({ ...dto(row), matchesCurrentOwnership: matchesOwnership(row, owner) })),
    page, expensePage, hasMoreSettlements: settlements.length > limit, hasMoreExpenses: expenses.length > limit } });
});

export const getOwnerMaintenanceAttachment = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length || !/^(bill|card|image-\d{1,4})$/.test(req.params.kind)) throw fail(400, "Invalid maintenance attachment request.");
  const { owner } = await context(req, null, { requireVehicle: false });
  const row = await Maintenance.findOne({ _id: id(req.params.maintenanceId), vehicle: owner.vehicleId, isDeleted: { $ne: true } }).lean().maxTimeMS(15000);
  if (!row) throw fail(404, "Maintenance attachment not found.");
  const kind = req.params.kind, url = kind === "bill" ? row.completionProof?.billImage : kind === "card" ? row.completionProof?.cardImage : row.images?.[Number(kind.slice(6))];
  const asset = await readExpenseAsset({ receipt: { url } }, "receipt");
  res.set({ "Content-Type": asset.contentType, "X-Content-Type-Options": "nosniff" }).send(asset.bytes);
});

export const applyOwnerExpenseAdjustment = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length || !req.body || Object.keys(req.body).some(key => !["settlementId", "version"].includes(key))) throw fail(400, "Invalid adjustment request.");
  const settlementId = id(req.body.settlementId), expenseId = id(req.params.expenseId);
  if (!Number.isSafeInteger(req.body.version) || req.body.version < 0) throw fail(400, "Reload the settlement before applying an adjustment.");
  let expense, settlement, vehicle, duplicate = false;
  await Expense.db.transaction(async session => {
    const selected = await context(req, session); vehicle = selected.vehicle;
    expense = await Expense.findOne({ ...expenseIdentity(selected.owner, selected.scope), _id: expenseId }).session(session);
    if (!expense) throw fail(404, "Owner expense not found.");
    const adjustment = expense.ownerExpense.adjustment;
    if (adjustment.status === "APPLIED") {
      if (String(adjustment.settlementId) !== String(settlementId)) throw fail(409, "This expense was already applied to another settlement.");
      duplicate = true;
      settlement = await VehicleOwner.findOne({ ...selected.scope.records, ...ledgerIdentity(selected.owner), _id: settlementId }).session(session);
      return;
    }
    if (adjustment.status !== "PENDING") throw fail(409, "This expense has no pending adjustment.");
    const [year, month] = currentIndiaDate().split("-").map(Number);
    settlement = await VehicleOwner.findOne({ ...selected.scope.records, ...ledgerIdentity(selected.owner), _id: settlementId, year, month }).session(session);
    if (!settlement || settlement.finalizedAt) throw fail(409, "Select an open current-month settlement. Historical and finalized settlements are not changed by this action.");
    if (settlement.__v !== req.body.version) throw fail(409, "The settlement changed. Refresh it before applying this adjustment.");
    const snapshot = () => Object.fromEntries(["payable", "balance", "newExpenseMade", "expenseReimbursement"].map(field => [field, settlement[field] || 0]));
    const before = snapshot(), field = adjustment.kind === "DEDUCTION" ? "newExpenseMade" : "expenseReimbursement";
    await refreshOwnerRentTerms(settlement, selected.vehicle, req.user._id, { session, explicit: true });
    settlement[field] = vehicleOwnerRupees(vehicleOwnerPaise(settlement[field] || 0, field) + adjustment.amountPaise, field);
    if (adjustment.kind === "DEDUCTION") settlement.appliedExpenseDeductions = vehicleOwnerRupees(vehicleOwnerPaise(settlement.appliedExpenseDeductions || 0) + adjustment.amountPaise);
    settlement.updatedBy = req.user._id;
    await settlement.save({ session });
    expense.$locals.applyOwnerAdjustment = true;
    expense.updatedBy = req.user._id;
    expense.ownerExpense.adjustment = { status: "APPLIED", kind: adjustment.kind, amountPaise: adjustment.amountPaise,
      settlementId: settlement._id, appliedBy: req.user._id, appliedByName: req.user.fullName, appliedAt: new Date(),
      period: `${year}-${String(month).padStart(2, "0")}`, before, after: snapshot() };
    await expense.save({ session });
  });
  markChanged(["expenses", "vehicleOwners"], expense.ownerExpense.company);
  res.json({ success: true, duplicate, data: { expense: dto(expense), settlement: settlement ? recordDto(settlement, vehicle) : null } });
});
