import mongoose from "mongoose";
import { discardRemovedOwnerFields } from "../utils/vehicleOwnerRemovedFields.js";
import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { maskVehicleOwnerAccount } from "../utils/vehicleOwnerBank.js";
import { vehicleOwnerInteger, vehicleOwnerPaise, vehicleOwnerRupees, VEHICLE_OWNER_PAYMENT_STATUSES } from "../utils/vehicleOwnerCalculations.js";
import { ownerSearchStages, ownerVehicleCategoryExpression } from "../utils/vehicleOwnerReads.js";
import { readVehicleOwnerSummary } from "../realtime/vehicleOwnerReadCache.js";
import { generateMonthlyOwnerRent, ownerRentScheduleDto, saveOwnerRentSchedule, refreshOwnerRentTerms, reconcileCurrentOwnerRent, currentOwnerRentPeriod, previewOwnerOnboardingRent, vehicleOwnerOnboardingDate } from "../services/vehicleOwnerRent.service.js";
import { calculateOwnerRentSettlement } from "../services/vehicleOwnerRentCalculation.service.js";
import { indianOwnerMobile, validateVehicleOwnerPersonal, VEHICLE_OWNER_PERSONAL_FIELDS } from "../utils/vehicleOwnerPersonal.js";
import { recordOwnerPaidCorrection } from "../services/vehicleOwnerPayment.service.js";
import { isOwnerCommitUnknown, isOwnerDatabaseRetryable } from "../utils/vehicleOwnerDatabaseErrors.js";
import { applyOwnerAgreementEdit, assignOwnerAgreement, ownerAgreementDto, ownerAgreementInput, ownerProfileVisibilityStages, prepareOwnerAgreementEdit } from "../services/vehicleOwnerAgreement.service.js";
import { createHmac } from "node:crypto";
import { fileDigest } from "../services/employeeAssets.service.js";
import { applyOwnerDocuments, cleanupOwnerDocuments, discardOwnerUploads, ownerDocumentDto, ownerDocumentRoot,
  parseOwnerDocumentManifest, readOwnerDocument, stageOwnerDocuments } from "../services/vehicleOwnerDocuments.service.js";

const INPUT_FIELDS = ["vehicleId", ...VEHICLE_OWNER_PERSONAL_FIELDS,
  "onboardingDate", "month", "year", "rate", "carRent", "extraPaidLastMonth", "newExpenseMade", "actualAmountPaid", "remarks",
  "ratePerDay", "applicableDays", "availableDays"];
const BANK_FIELDS = ["accountHolderName", "bankName", "accountNumber", "ifscCode", "branchName", "upiId"];
const RECORD_FIELDS = ["recordKind", "vehicleId", "vehicleName", "registrationNumber", "category", "ownerName", "ownerContactNumber",
  "alternateContactNumber", "ownerAddress", "ownerEmail", "ownerPinCode", "ownerProfileId", "month", "year", "rate", "carRent", "extraPaidLastMonth", "newExpenseMade",
  "payable", "actualAmountPaid", "extraPaymentMade", "expensePlusPaid", "balance", "excessDeductionCredit", "expenseReimbursement", "appliedExpenseDeductions", "finalizedAt", "remarks",
  "ratePerDay", "applicableDays", "availableDays", "paymentStatus", "createdBy",
  "updatedBy", "createdAt", "updatedAt", "generationSource", "generatedFrom", "__v"];
const VEHICLE_FIELDS = "_id vehicleName displayName vehicleNumber category vehicleType type name pricePerDay status isDeleted createdAt onboardingDate";
const QUERY_FIELDS = ["search", "month", "year", "paymentStatus", "vehicleType", "category", "vehicleId", "page", "limit", "sortBy", "sortOrder"];
const SORT_FIELDS = ["period", "updatedAt", "createdAt", "vehicleName", "registrationNumber", "ownerName", "carRent",
  "payable", "actualAmountPaid", "newExpenseMade", "balance", "paymentStatus", "ratePerDay", "month", "year"];
const has = (value, key) => Object.hasOwn(value, key);
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const readOptions = res => ({ maxTimeMS: 15000, ...(res.locals.readSignal && { signal: res.locals.readSignal }) });

function failure(status, message, code, fieldErrors) {
  const error = new ApiError(status, message);
  error.responseBody = { success: false, message, ...(code && { code }), ...(fieldErrors && { fieldErrors }) };
  return error;
}
function onlyKeys(value, fields) {
  discardRemovedOwnerFields(value);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw failure(400, "Request contains unsupported fields.", "INVALID_INPUT");
  }
}
function id(value, field = "id") {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw failure(400, `Enter a valid ${field}.`, "INVALID_INPUT", { [field]: "Use the existing record's MongoDB id." });
  }
  return new mongoose.Types.ObjectId(value);
}
function integer(value, field, min, max) {
  try { return vehicleOwnerInteger(value, field, min, max); }
  catch { throw failure(400, `${field} must be an integer from ${min} to ${max}.`, "INVALID_INPUT"); }
}
function positiveOwnerRate(value) {
  try { return vehicleOwnerPaise(value) > 0; } catch { return false; }
}
function categoryFilter(query) {
  const values = [query.vehicleType, query.category].filter(value => value !== undefined).map(value => {
    if (typeof value !== "string" || !["car", "bike", "all"].includes(value.toLowerCase())) {
      throw failure(400, "Vehicle type must be car, bike or all.", "INVALID_INPUT");
    }
    return value.toLowerCase();
  }).filter(value => value !== "all");
  if (new Set(values).size > 1) throw failure(400, "Vehicle type filters must agree.", "INVALID_INPUT");
  return values[0];
}
function searchTerm(value) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 100) throw failure(400, "Search must be text of at most 100 characters.", "INVALID_INPUT");
  return value.trim();
}
async function bankAccess(req) {
  const { effectivePermissions: permissions } = await resolveRequestPermissions(req);
  return { view: permissions[PERMISSIONS.vehicleOwners.viewBank] === true, edit: permissions[PERMISSIONS.vehicleOwners.editBank] === true,
    create: permissions[PERMISSIONS.vehicleOwners.create] === true };
}
async function recordFilter(req, res, scope, requirePeriod = false) {
  onlyKeys(req.query, QUERY_FIELDS);
  const filter = { ...scope.records };
  for (const [field, min, max] of [["month", 1, 12], ["year", 1, 9999]]) {
    if (requirePeriod && !has(req.query, field)) throw failure(400, "Select month and year for the summary.", "INVALID_INPUT");
    if (has(req.query, field)) filter[field] = integer(req.query[field], field, min, max);
  }
  // Unconfigured identities remain visible in the existing owner table. They
  // contribute no money or payment status and never enter rent history.
  if (filter.month || filter.year) {
    const period = Object.fromEntries(["month", "year"].filter(field => filter[field]).map(field => [field, filter[field]]));
    delete filter.month; delete filter.year;
    filter.$or = [period, { recordKind: "PROFILE", year: null, month: null }];
  }
  if (has(req.query, "vehicleId")) filter.vehicleId = id(req.query.vehicleId, "vehicleId");
  if (has(req.query, "paymentStatus")) {
    if (!VEHICLE_OWNER_PAYMENT_STATUSES.includes(req.query.paymentStatus)) throw failure(400, "Select a valid payment status.", "INVALID_INPUT");
    filter.paymentStatus = req.query.paymentStatus;
  }
  const category = categoryFilter(req.query);
  if (category) filter.category = category;
  searchTerm(req.query.search); // Validate before any data/cache read.
  return filter;
}
function pagination(query, maxLimit = 100) {
  return { page: integer(query.page ?? 1, "page", 1, 1000000), limit: integer(query.limit ?? 20, "limit", 1, maxLimit) };
}
function sorting(query) {
  const field = query.sortBy ?? "period", order = query.sortOrder ?? "desc";
  if (!SORT_FIELDS.includes(field) || !["asc", "desc"].includes(order)) throw failure(400, "Select a valid sort field and asc/desc order.", "INVALID_INPUT");
  const direction = order === "asc" ? 1 : -1;
  return field === "period" ? { year: direction, month: direction, updatedAt: direction, _id: direction } : { [field]: direction, _id: direction };
}
function vehicleDto(vehicle) {
  if (!vehicle) return null;
  return { _id: String(vehicle._id), vehicleName: vehicle.vehicleName, displayName: vehicle.displayName || "",
    vehicleNumber: vehicle.vehicleNumber, registrationNumber: vehicle.vehicleNumber, category: normalizeVehicleCategory(vehicle),
    vehicleType: vehicle.vehicleType || null, pricePerDay: vehicle.pricePerDay ?? 0, status: vehicle.status,
    isDeleted: vehicle.isDeleted === true, createdAt: vehicle.createdAt || null, onboardingDate: vehicleOwnerOnboardingDate(vehicle) };
}
export function recordDto(record, vehicle, { viewBank = false, list = false, revealBank = false } = {}) {
  const data = Object.fromEntries(RECORD_FIELDS.filter(field => field !== "__v").map(field => [field, record[field]]));
  data._id = String(record._id);
  data.vehicleId = String(record.vehicleId);
  data.version = record.__v ?? 0;
  data.vehicle = vehicleDto(vehicle);
  data.ownerRentPolicyVersion = record.ownerRentTerms?.version || null;
  data.onboardingDate = record.ownerRentTerms?.onboardingDate || vehicleOwnerOnboardingDate(vehicle);
  if (!list) {
    data.hasRecordedRentPayments = Boolean(record.ownerPaymentHistory?.length);
    data.rentBreakdown = record.recordKind === "PROFILE" ? null : calculateOwnerRentSettlement(record).breakdown;
    const { year: currentYear, month: currentMonth } = currentOwnerRentPeriod();
    data.ownerRentUpgradePending = !record.ownerRentTerms && !record.finalizedAt && (record.actualAmountPaid || 0) === 0
      && record.year === currentYear && record.month === currentMonth && Boolean(vehicle?.createdAt) && !vehicle.isDeleted;
  }
  if (!list) Object.assign(data, ownerRentScheduleDto(vehicle, record));
  if (viewBank && !list) {
    data.accountNumber = maskVehicleOwnerAccount(record.accountLast4);
    if (!list) {
      for (const field of BANK_FIELDS.filter(field => field !== "accountNumber")) data[field] = record[field] || "";
      if (revealBank) data.accountNumber = record.toClient({ revealAccount: true }).accountNumber;
    }
  }
  return discardRemovedOwnerFields(data);
}
async function currentVehicle(vehicleId, scope, res) {
  return Vehicle.findOne({ _id: vehicleId, ...scope.records }).select(`${VEHICLE_FIELDS} +ownerRentSchedule`).setOptions(readOptions(res)).lean();
}
async function selectedVehicle(vehicleId, scope) {
  const vehicle = await Vehicle.findOne({ _id: vehicleId, ...scope.records, isDeleted: { $ne: true } }).select(VEHICLE_FIELDS).lean();
  if (!vehicle) throw failure(404, "Vehicle not found.", "VEHICLE_NOT_FOUND");
  return vehicle;
}
function writeInput(req, access, update = false, body = req.body) {
  const metadata = ["clientRequestId", "documents", "documentVersion", "documentConsent", "sourceOwnerId", "rentAgreementId", "rentAgreementVersion"];
  onlyKeys(body, [...INPUT_FIELDS, ...BANK_FIELDS, ...metadata, "automaticMonthlyRent", ...(update ? ["version"] : [])]);
  if (has(body, "automaticMonthlyRent") && typeof body.automaticMonthlyRent !== "boolean") throw failure(400, "Automatic monthly rent must be true or false.", "INVALID_INPUT");
  if (body.automaticMonthlyRent === true && !access.create) throw failure(403, "Enabling automatic rent requires Create vehicle owner permission.", "PERMISSION_DENIED");
  const keys = Object.keys(body).filter(key => !["version", "automaticMonthlyRent", ...metadata].includes(key));
  if (!keys.length && !has(body, "automaticMonthlyRent") && !has(body, "documents")) throw failure(400, "Enter record fields to save.", "INVALID_INPUT");
  if (body.clientRequestId !== undefined && (typeof body.clientRequestId !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.clientRequestId))) throw failure(400, "Invalid save request identifier.", "INVALID_INPUT");
  if (BANK_FIELDS.some(field => has(body, field)) && !access.edit) throw failure(403, "Bank account changes require Edit bank details permission.", "PERMISSION_DENIED");
  return Object.fromEntries(keys.map(key => [key, body[key]]));
}
function assignInput(document, input) {
  const { accountNumber, onboardingDate: _onboardingDate, ...fields } = input;
  document.set(fields);
  if (has(input, "accountNumber")) {
    try { document.setAccountNumber(accountNumber); }
    catch (error) {
      if (error.message.startsWith("Bank encryption is not configured")) throw failure(503, "Bank encryption is not configured. Contact your administrator.", "VEHICLE_OWNER_BANK_UNAVAILABLE");
      throw failure(400, "Enter an account number containing 9–18 digits, or leave it empty to clear it.", "INVALID_INPUT", { accountNumber: "Use a string containing 9–18 digits." });
    }
  }
}

// Add Vehicle submits optional owner information in the existing multipart
// request. The vehicle controller wraps both saves in one transaction.
export async function prepareVehicleOwnerInformation(req) {
  if (!has(req.body, "ownerInformation")) return null;
  const { effectivePermissions: permissions } = await resolveRequestPermissions(req);
  if (!permissions[PERMISSIONS.vehicleOwners.view] || !permissions[PERMISSIONS.vehicleOwners.create]) {
    throw failure(403, "Adding owner information requires View and Create vehicle owner permissions.", "PERMISSION_DENIED");
  }
  let body = req.body.ownerInformation;
  if (typeof body === "string") {
    try { if (body.length > 12000) throw new Error(); body = JSON.parse(body); }
    catch { throw failure(400, "Enter valid owner information.", "INVALID_INPUT", { "ownerInformation.ownerName": "Check the owner information." }); }
  }
  onlyKeys(body, [...VEHICLE_OWNER_PERSONAL_FIELDS, ...BANK_FIELDS,
    "ownerSelection", "existingOwnerId", "month", "year", "rate", "automaticMonthlyRent"]);
  const mode = body.ownerSelection ?? "new";
  if (!["new", "existing"].includes(mode) || mode === "new" && body.existingOwnerId) throw failure(400, "Select a valid owner option.", "INVALID_INPUT");
  if (mode === "existing" && (typeof body.existingOwnerId !== "string" || !/^[a-f\d]{24}$/i.test(body.existingOwnerId))) {
    throw failure(400, "Select a saved owner.", "INVALID_INPUT", { "ownerInformation.existingOwnerId": "Select a saved owner." });
  }
  const existingOwnerId = mode === "existing" ? id(body.existingOwnerId, "existingOwnerId") : null;
  const errors = validateVehicleOwnerPersonal(body);
  if (Object.keys(errors).length) throw failure(400, "Check the owner personal information.", "INVALID_INPUT",
    Object.fromEntries(Object.entries(errors).map(([field, message]) => [`ownerInformation.${field}`, message])));
  const access = await bankAccess(req);
  if (!has(body, "rate")) throw failure(400, "Enter the monthly owner rent.", "INVALID_INPUT", { "ownerInformation.rate": "Enter the monthly owner rent." });
  const { ownerSelection: _mode, existingOwnerId: _selected, ...fields } = body;
  const input = writeInput(req, access, false, { ...fields, ownerContactNumber: indianOwnerMobile(body.ownerContactNumber),
    alternateContactNumber: body.alternateContactNumber ? indianOwnerMobile(body.alternateContactNumber) : "" });
  // The agreed monthly rate supplies the first month's rent. Subsequent
  // settlement adjustments remain in the existing Administration form.
  return { ...input, carRent: input.rate, automaticMonthlyRent: body.automaticMonthlyRent, existingOwnerId };
}

export async function createInitialVehicleOwner(req, vehicle, input, session) {
  try {
    const { automaticMonthlyRent, existingOwnerId, ...fields } = input;
    const record = new VehicleOwner({ vehicleId: vehicle._id, createdBy: req.user._id, updatedBy: req.user._id });
    if (existingOwnerId) {
      const scope = await fleetReadScope(req.user, "Vehicles Owner", session);
      const selected = await VehicleOwner.findOne({ _id: existingOwnerId, ...scope.records })
        .select("ownerProfileId generatedFrom").session(session).lean();
      if (!selected) throw failure(404, "The selected owner is unavailable. Choose an existing owner again.", "VEHICLE_OWNER_NOT_FOUND",
        { "ownerInformation.existingOwnerId": "Select an owner you can access." });
      record.ownerProfileId = selected.ownerProfileId || selected.generatedFrom || selected._id;
    } else record.ownerProfileId = record._id;
    assignInput(record, fields);
    record.$session(session);
    await record.validate();
    await refreshOwnerRentTerms(record, vehicle, req.user._id, { session });
    await record.save({ session });
    await saveOwnerRentSchedule(record, automaticMonthlyRent, req.user._id, session);
  } catch (error) {
    if (error instanceof mongoose.Error.ValidationError) {
      throw failure(400, "Check the owner information and monthly rent.", "INVALID_INPUT",
        Object.fromEntries(Object.keys(error.errors).map(field => [`ownerInformation.${field}`, "Enter a valid value; amounts need at most two decimals and contacts need 8-15 digits."])));
    }
    if (error.responseBody?.fieldErrors) error.responseBody.fieldErrors = Object.fromEntries(
      Object.entries(error.responseBody.fieldErrors).map(([field, message]) => [field.startsWith("ownerInformation.") ? field : `ownerInformation.${field}`, message]));
    throw error;
  }
}

// Personal data only: the picker never downloads accounts or settlements.
// Known identity references collapse recurring monthly rows into one option.
// Unlinked legacy records keep their IDs; names/phones never merge identities.
export const getOwnerProfileOptions = asyncHandler(async (req, res) => {
  onlyKeys(req.query, ["search", "page", "limit"]);
  const { page, limit } = pagination(req.query, 50), search = searchTerm(req.query.search);
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const pattern = new RegExp(escapeRegex(search), "i");
  const rows = await VehicleOwner.aggregate([
    { $match: scope.records },
    { $project: Object.fromEntries(["ownerProfileId", "generatedFrom", "updatedAt", ...VEHICLE_OWNER_PERSONAL_FIELDS].map(field => [field, 1])) },
    { $sort: { updatedAt: -1, _id: -1 } },
    { $group: { _id: { $ifNull: ["$ownerProfileId", { $ifNull: ["$generatedFrom", "$_id"] }] }, record: { $first: "$$ROOT" } } },
    ...(search ? [{ $match: { $or: ["ownerName", "ownerContactNumber", "alternateContactNumber", "ownerEmail"].map(field => ({ [`record.${field}`]: pattern })) } }] : []),
    { $sort: { "record.ownerName": 1, _id: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit + 1 },
    { $project: { _id: "$record._id", ownerProfileId: "$_id", ...Object.fromEntries(VEHICLE_OWNER_PERSONAL_FIELDS.map(field => [field, { $ifNull: [`$record.${field}`, ""] }])) } },
  ]).option(readOptions(res));
  res.json({ success: true, data: rows.slice(0, limit), page, limit, hasMore: rows.length > limit });
});

export const listVehicleOwners = asyncHandler(async (req, res) => {
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const filter = await recordFilter(req, res, scope), { page, limit } = pagination(req.query), sort = sorting(req.query);
  const access = await bankAccess(req);
  const search = searchTerm(req.query.search);
  const searchStages = ownerSearchStages(search, scope, Vehicle.collection.name);
  const visibilityStages = ownerProfileVisibilityStages(req.query.month, req.query.year);
  const projection = [...RECORD_FIELDS, "ownerRentTerms.version", ...(access.view ? ["accountLast4"] : [])];
  const result = searchStages.length || visibilityStages.length ? await VehicleOwner.aggregate([{ $match: filter }, ...visibilityStages, ...searchStages,
    { $facet: { records: [{ $sort: sort }, { $skip: (page - 1) * limit }, { $limit: limit },
      { $project: Object.fromEntries(projection.map(field => [field, 1])) }], count: [{ $count: "total" }] } },
  ]).option(readOptions(res)) : null;
  const [records, total] = result ? [result[0]?.records || [], result[0]?.count[0]?.total || 0] : await Promise.all([
    VehicleOwner.find(filter).select([...RECORD_FIELDS, "ownerRentTerms.version", ...(access.view ? ["accountLast4"] : [])].join(" "))
      .sort(sort).skip((page - 1) * limit).limit(limit).setOptions(readOptions(res)).lean(),
    VehicleOwner.countDocuments(filter).setOptions(readOptions(res)),
  ]);
  const vehicles = records.length ? await Vehicle.find({ _id: { $in: records.map(record => record.vehicleId) }, ...scope.records })
    .select(VEHICLE_FIELDS).setOptions(readOptions(res)).lean() : [];
  const byId = new Map(vehicles.map(vehicle => [String(vehicle._id), vehicle]));
  res.json({ success: true, data: records.map(record => recordDto(record, byId.get(String(record.vehicleId)), { viewBank: access.view, list: true })),
    total, page, limit, pages: Math.ceil(total / limit), hasMore: page * limit < total });
});

export const getVehicleOwnerSummary = asyncHandler(async (req, res) => {
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const filter = await recordFilter(req, res, scope, true);
  pagination(req.query); sorting(req.query); // Validate, but never paginate summary calculations.
  const access = await resolveRequestPermissions(req), search = searchTerm(req.query.search);
  const response = await readVehicleOwnerSummary(req, filter, search, access, async () => {
    const totals = { totalCarRent: "carRent", totalPayable: "payable", totalActualAmountPaid: "actualAmountPaid",
      totalExpenses: "newExpenseMade", totalBalance: "balance", totalExtraPayment: "extraPaymentMade", totalExcessDeductionCredit: "excessDeductionCredit" };
    const statuses = { paidRecords: "PAID", unpaidRecords: "UNPAID", partiallyPaidRecords: "PARTIALLY_PAID", overpaidRecords: "OVERPAID" };
    const group = { _id: null, totalOwnerRecords: { $sum: 1 } };
    for (const [name, field] of Object.entries(totals)) group[name] = { $sum: { $round: [{ $multiply: [{ $toDecimal: { $ifNull: [`$${field}`, 0] } }, 100] }, 0] } };
    for (const [name, status] of Object.entries(statuses)) group[name] = { $sum: { $cond: [{ $eq: ["$paymentStatus", status] }, 1, 0] } };
    const [result] = await VehicleOwner.aggregate([{ $match: filter }, ...ownerProfileVisibilityStages(req.query.month, req.query.year), ...ownerSearchStages(search, scope, Vehicle.collection.name),
      { $group: group }, { $unset: "_id" }]).option(readOptions(res));
    // A single selected month/year plus the required unique vehicle-period index
    // guarantees one row per linked vehicle; no fleet-sized $addToSet is needed.
    const data = { month: Number(req.query.month), year: Number(req.query.year), totalLinkedVehicles: result?.totalOwnerRecords ?? 0,
      totalOwnerRecords: result?.totalOwnerRecords ?? 0 };
    for (const name of Object.keys(totals)) {
      try { data[name] = vehicleOwnerRupees(Number(result?.[name]?.toString() ?? 0), name); }
      catch { throw failure(422, "A summary total exceeds safe INR precision. Narrow the filters.", "SUMMARY_PRECISION_LIMIT"); }
    }
    for (const name of Object.keys(statuses)) data[name] = result?.[name] ?? 0;
    return data;
  });
  res.set("X-Vehicle-Owner-Summary-Cache", response.source);
  res.json({ success: true, data: response.data });
});

export const getVehicleOwner = asyncHandler(async (req, res) => {
  onlyKeys(req.query, ["includeBank"]);
  if (has(req.query, "includeBank") && !["true", "false"].includes(req.query.includeBank)) throw failure(400, "includeBank must be true or false.", "INVALID_INPUT");
  const access = await bankAccess(req), revealBank = req.query.includeBank === "true";
  if (revealBank && !access.view) throw failure(403, "Viewing bank details requires View bank details permission.", "PERMISSION_DENIED");
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const query = VehicleOwner.findOne({ _id: id(req.params.id), ...scope.records });
  if (revealBank) query.select("+accountNumberEnc");
  const record = await query.setOptions(readOptions(res));
  if (!record) throw failure(404, "Vehicle owner record not found.", "VEHICLE_OWNER_NOT_FOUND");
  const vehicle = await currentVehicle(record.vehicleId, scope, res);
  const root = await ownerDocumentRoot(record, scope);
  await cleanupOwnerDocuments(root);
  const data = recordDto(String(root._id) === String(record._id) ? root : record, vehicle, { viewBank: access.view, revealBank });
  // Cleanup may have reloaded the root without the encrypted account selected.
  if (revealBank) data.accountNumber = record.toClient({ revealAccount: true }).accountNumber;
  data.documents = (root.documents || []).filter(document => document.documentType !== "bank" || access.view).map(document => ownerDocumentDto(document, record._id));
  data.documentVersion = root.__v ?? 0;
  data.rentAgreement = await ownerAgreementDto(record, vehicle, scope);
  data.onboardingDate = data.rentAgreement.onboardingDate;
  res.json({ success: true, data });
});

export const authorizeOwnerProfileWrite = asyncHandler(async (req, _res, next) => {
  if (req.params.id) {
    const scope = await fleetReadScope(req.user, "Vehicles Owner");
    if (!await VehicleOwner.exists({ _id: id(req.params.id), ...scope.records })) throw failure(404, "Vehicle owner record not found.", "VEHICLE_OWNER_NOT_FOUND");
  }
  next();
});
export const getOwnerDocument = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const record = await VehicleOwner.findOne({ _id: id(req.params.id), ...scope.records });
  if (!record) throw failure(404, "Owner document not found.", "NOT_FOUND");
  const root = await ownerDocumentRoot(record, scope);
  const document = root.documents?.id(id(req.params.documentId, "documentId"));
  if (!document) throw failure(404, "Owner document not found.", "NOT_FOUND");
  if (document.documentType === "bank" && !(await bankAccess(req)).view) throw failure(403, "Bank documents require View bank details permission.", "PERMISSION_DENIED");
  const bytes = await readOwnerDocument(document, root._id);
  res.set({ "Content-Type": document.mimeType, "Content-Disposition": `attachment; filename="owner-document.${document.mimeType === "application/pdf" ? "pdf" : "webp"}"`,
    "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }).send(bytes);
});
const ownerRequestFingerprint = req => createHmac("sha256", process.env.JWT_ACCESS_SECRET).update(JSON.stringify({ actor: String(req.user._id), body: req.body,
  files: (req.files || []).map(file => ({ name: file.originalname, type: file.mimetype, digest: fileDigest(file.buffer) })) })).digest("hex");

export const createVehicleOwner = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const access = await bankAccess(req), input = writeInput(req, access);
  input.vehicleId = id(input.vehicleId, "vehicleId");
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const vehicle = await selectedVehicle(input.vehicleId, scope);
  const financialRequest = ["month", "year", "carRent", "actualAmountPaid", "newExpenseMade", "extraPaidLastMonth", "ratePerDay", "applicableDays", "availableDays", "automaticMonthlyRent"].some(field => has(req.body, field));
  const agreement = !financialRequest || has(input, "onboardingDate") ? ownerAgreementInput(input) : null;
  if (agreement && financialRequest) throw failure(400, "Save monthly rent and onboarding separately from settlement adjustments.", "INVALID_INPUT");
  const profile = Boolean(agreement) || !["month", "year", "rate", "carRent", "actualAmountPaid", "newExpenseMade", "extraPaidLastMonth", "ratePerDay", "applicableDays", "availableDays", "automaticMonthlyRent"].some(field => has(req.body, field));
  const manifest = parseOwnerDocumentManifest(req.body, req.files);
  if (manifest?.some(item => item._id)) throw failure(400, "New owners cannot link another owner's documents.", "INVALID_INPUT");
  const fingerprint = req.body.clientRequestId ? ownerRequestFingerprint(req) : undefined;
  if (req.body.clientRequestId) {
    const previous = await VehicleOwner.findOne({ vehicleId: input.vehicleId, creationRequestId: req.body.clientRequestId, createdBy: req.user._id, ...scope.records }).select("+creationFingerprint");
    if (previous) {
      if (previous.creationFingerprint !== fingerprint) throw failure(409, "This request was already used for a different owner submission.", "REQUEST_CONFLICT");
      return res.json({ success: true, duplicate: true, data: recordDto(previous, vehicle) });
    }
  }
  const record = new VehicleOwner({ ...(profile && { recordKind: "PROFILE" }), createdBy: req.user._id, updatedBy: req.user._id,
    creationRequestId: req.body.clientRequestId, creationFingerprint: fingerprint });
  assignInput(record, input);
  if (agreement) assignOwnerAgreement(record, agreement, req.user._id);
  if (req.body.sourceOwnerId !== undefined) {
    if (manifest) throw failure(400, "Manage owner documents from Edit Owner.", "INVALID_INPUT");
    if (profile || !positiveOwnerRate(input.rate)) throw failure(400, "Enter a positive contractual rent for the new settlement.", "INVALID_INPUT");
    const source = await VehicleOwner.findOne({ _id: id(req.body.sourceOwnerId, "sourceOwnerId"), vehicleId: input.vehicleId, ...scope.records }).select("+accountNumberEnc");
    if (!source || source.recordKind === "PROFILE") throw failure(409, "Open the existing owner profile to configure its first rent agreement.", "OWNER_SOURCE_CHANGED");
    record.ownerProfileId = source.ownerProfileId || source.generatedFrom || source._id;
    for (const field of [...VEHICLE_OWNER_PERSONAL_FIELDS, "accountHolderName", "bankName", "branchName", "accountNumberEnc", "accountLast4", "ifscCode", "upiId"]) if (!has(input, field) && !(field === "accountNumberEnc" && has(input, "accountNumber")) && !(field === "accountLast4" && has(input, "accountNumber"))) record[field] = source[field];
  }
  if (profile) record.ownerProfileId = record._id;
  const staged = []; let committed = false;
  try {
    await record.validate();
    if (profile && await VehicleOwner.exists({ vehicleId: input.vehicleId })) throw failure(409, "This vehicle already has an owner. Open its existing owner record to edit it.", "OWNER_ALREADY_ASSIGNED", { vehicleId: "This vehicle already has an assigned owner." });
    const documents = await stageOwnerDocuments({ manifest, files: req.files || [], root: record, actor: req.user._id, staged, editBank: access.edit });
    applyOwnerDocuments(record, documents, req.user._id);
    await VehicleOwner.db.transaction(async session => {
      record.$session(session);
      // Both old financial callers and the simplified owner form acquire the
      // same parent write, preventing a cross-period assignment race. Avoid
      // changing operational timestamps or any existing vehicle values.
      const locked = await Vehicle.updateOne({ _id: vehicle._id, ...scope.records, isDeleted: { $ne: true } },
        { $inc: { ownerAssignmentRevision: 1 } }, { session, timestamps: false });
      if (!locked.matchedCount) throw failure(404, "Vehicle is unavailable.", "VEHICLE_NOT_FOUND");
      if (profile && await VehicleOwner.exists({ vehicleId: input.vehicleId }).session(session)) throw failure(409, "This vehicle already has an assigned owner.", "OWNER_ALREADY_ASSIGNED");
      const existingProfile = !profile ? await VehicleOwner.findOne({ vehicleId: input.vehicleId, recordKind: "PROFILE" }).session(session) : null;
      if (existingProfile && (!req.body.sourceOwnerId || !(existingProfile.rate > 0) || String(existingProfile.ownerProfileId || existingProfile._id) !== String(record.ownerProfileId))) throw failure(409, "Configure rent from this vehicle's existing owner profile instead of adding another owner.", "OWNER_ALREADY_ASSIGNED");
      await refreshOwnerRentTerms(record, vehicle, req.user._id, { session });
      await record.save({ session });
      await saveOwnerRentSchedule(record, agreement ? true : req.body.automaticMonthlyRent, req.user._id, session);
    });
    committed = true;
  } catch (error) {
    if (!committed && !isOwnerCommitUnknown(error)) await discardOwnerUploads(staged);
    throw error;
  }
  if (agreement) await generateMonthlyOwnerRent({ vehicleId: record.vehicleId, scope: scope.records });
  const current = await currentVehicle(record.vehicleId, scope, res);
  res.status(201).json({ success: true, data: recordDto(record, current || vehicle, { viewBank: access.view }) });
});

export const updateVehicleOwner = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const access = await bankAccess(req), input = writeInput(req, access, true);
  const version = integer(req.body.version, "version", 0, Number.MAX_SAFE_INTEGER);
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const record = await VehicleOwner.findOne({ _id: id(req.params.id), ...scope.records }).select("+creationRequestId +creationFingerprint");
  if (!record) throw failure(404, "Vehicle owner record not found.", "VEHICLE_OWNER_NOT_FOUND");
  const fingerprint = req.body.clientRequestId ? ownerRequestFingerprint(req) : undefined;
  if (req.body.clientRequestId && record.creationRequestId === req.body.clientRequestId) {
    if (record.creationFingerprint !== fingerprint) throw failure(409, "This request was already used for another save.", "REQUEST_CONFLICT");
    return res.json({ success: true, duplicate: true, data: recordDto(record, await currentVehicle(record.vehicleId, scope, res)) });
  }
  if (version !== record.__v) throw failure(409, "This record has changed. Reload it before saving.", "EDIT_CONFLICT");
  const manifest = parseOwnerDocumentManifest(req.body, req.files);
  let root = manifest ? await ownerDocumentRoot(record, scope) : null;
  if (root && integer(req.body.documentVersion, "documentVersion", 0, Number.MAX_SAFE_INTEGER) !== root.__v) throw failure(409, "Owner documents changed. Reload before editing them.", "EDIT_CONFLICT");
  if (root && String(root._id) === String(record._id)) {
    record.documents = root.documents; record.documentAudit = root.documentAudit; record.documentCleanup = root.documentCleanup; root = record;
  }
  const relink = has(input, "vehicleId") && String(id(input.vehicleId, "vehicleId")) !== String(record.vehicleId);
  if (relink && record.recordKind === "PROFILE" && await VehicleOwner.exists({ vehicleId: input.vehicleId })) throw failure(409, "The selected vehicle already has an assigned owner.", "OWNER_ALREADY_ASSIGNED");
  const previousVehicleId = record.vehicleId;
  const previousPaid = record.actualAmountPaid;
  const vehicle = relink ? await selectedVehicle(id(input.vehicleId, "vehicleId"), scope) : await currentVehicle(record.vehicleId, scope, res);
  const agreementEdit = has(input, "onboardingDate");
  if (agreementEdit && (relink || ["month", "year", "carRent", "newExpenseMade", "extraPaidLastMonth", "actualAmountPaid", "ratePerDay", "applicableDays", "availableDays", "automaticMonthlyRent"].some(field => has(input, field)))) throw failure(400, "Save owner rent and onboarding separately from settlement adjustments.", "INVALID_INPUT");
  const proposal = agreementEdit ? await prepareOwnerAgreementEdit(record, vehicle, scope, { ...input, rentAgreementId: req.body.rentAgreementId, rentAgreementVersion: req.body.rentAgreementVersion }) : null;
  if (proposal?.changing && !vehicle?.ownerRentSchedule && !access.create) throw failure(403, "Create vehicle owner permission is required to enable a new automatic rent agreement.", "PERMISSION_DENIED");
  if (relink && !has(input, "ratePerDay")) input.ratePerDay = vehicle.pricePerDay ?? 0;
  const periodChanged = ["month", "year"].some(field => has(input, field) && String(input[field]) !== String(record[field]));
  if ((relink || periodChanged) && record.ownerPaymentHistory?.length) {
    throw failure(409, "A settlement with recorded payments cannot be moved to another vehicle or period.", "RECORDED_PAYMENTS_LOCKED");
  }
  if ((relink || periodChanged) && (record.appliedExpenseDeductions > 0 || record.expenseReimbursement > 0)) {
    throw failure(409, "A settlement with applied expense adjustments cannot be moved to another vehicle or period.", "APPLIED_ADJUSTMENTS_LOCKED");
  }
  if (periodChanged) {
    if (!has(input, "applicableDays")) record.applicableDays = undefined;
    if (!has(input, "availableDays")) record.availableDays = undefined;
  }
  assignInput(record, agreementEdit ? Object.fromEntries(Object.entries(input).filter(([field]) => !["rate", "onboardingDate"].includes(field))) : input);
  if (!agreementEdit && record.recordKind === "PROFILE" && ["month", "year", "rate", "carRent"].some(field => has(input, field))) {
    if (record.ownerRentTerms?.onboardingDate && record.rate > 0) throw failure(409, "Edit this recurring agreement through Edit Owner. Monthly adjustments belong to the generated settlement.", "OWNER_AGREEMENT_RECORD");
    if (!has(input, "month") || !has(input, "year") || !positiveOwnerRate(input.rate)) throw failure(400, "Set a positive contractual rent and settlement month in rent management.", "INVALID_INPUT");
    record.recordKind = "SETTLEMENT";
    if (!has(input, "carRent")) record.carRent = record.rate;
    for (const field of ["extraPaidLastMonth", "newExpenseMade", "expenseReimbursement", "appliedExpenseDeductions", "actualAmountPaid", "ratePerDay"]) if (record[field] == null) record[field] = field === "ratePerDay" ? vehicle.pricePerDay ?? 0 : 0;
  }
  record.updatedBy = req.user._id;
  if (has(req.body, "automaticMonthlyRent")) record.markModified("updatedBy");
  const staged = []; let committed = false;
  try {
    recordOwnerPaidCorrection(record, req.user, previousPaid);
    await record.validate();
    const documents = root ? await stageOwnerDocuments({ manifest, files: req.files || [], root, actor: req.user._id, staged, editBank: access.edit }) : null;
    await VehicleOwner.db.transaction(async session => {
      record.$session(session);
      if (agreementEdit) await applyOwnerAgreementEdit({ record, root, vehicle, scope, input, proposal, actor: req.user._id, session });
      else await saveOwnerRentSchedule(record, req.body.automaticMonthlyRent, req.user._id, session, { previousVehicleId });
      const financialEdit = ["vehicleId", "month", "year", "rate", "carRent", "newExpenseMade", "extraPaidLastMonth", "actualAmountPaid"].some(field => record.isModified(field));
      if (financialEdit && !agreementEdit) await refreshOwnerRentTerms(record, vehicle, req.user._id, { session, explicit: true });
      if (root) {
        applyOwnerDocuments(root, documents, req.user._id);
        if (root !== record) { root.$session(session); await root.save({ session }); }
      }
      if (req.body.clientRequestId) { record.creationRequestId = req.body.clientRequestId; record.creationFingerprint = fingerprint; }
      await record.save({ session }); // Version checks protect personal and document changes.
    });
    committed = true;
    if (root) await cleanupOwnerDocuments(root);
  } catch (error) {
    if (!committed && !isOwnerCommitUnknown(error)) await discardOwnerUploads(staged);
    throw error;
  }
  if (agreementEdit) await generateMonthlyOwnerRent({ vehicleId: record.vehicleId, scope: scope.records });
  const current = await currentVehicle(record.vehicleId, scope, res);
  res.json({ success: true, data: recordDto(record, current || vehicle, { viewBank: access.view }) });
});

export const generateVehicleOwnerRent = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  onlyKeys(req.body, []);
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const data = await generateMonthlyOwnerRent({ scope: scope.records });
  const refreshed = await reconcileCurrentOwnerRent({ scope: scope.records });
  data.recalculated = refreshed.recalculated; data.failed += refreshed.failed; data.remaining ||= refreshed.remaining;
  res.json({ success: true, data });
});

export const previewVehicleOwnerRent = asyncHandler(async (req, res) => {
  onlyKeys(req.query, ["rate", "month", "year"]);
  const month = integer(req.query.month, "month", 1, 12), year = integer(req.query.year, "year", 1, 9999);
  let rate;
  try { rate = vehicleOwnerRupees(vehicleOwnerPaise(req.query.rate, "rate")); }
  catch { throw failure(400, "Enter a nonnegative monthly rent with at most two decimals.", "INVALID_INPUT", { rate: "Enter a valid monthly vehicle rent." }); }
  res.json({ success: true, data: previewOwnerOnboardingRent({ rate, month, year }) });
});

export const getVehicleOwnerOptions = asyncHandler(async (req, res) => {
  onlyKeys(req.query, ["search", "vehicleType", "category", "page", "limit"]);
  const { page, limit } = pagination(req.query, 50), search = searchTerm(req.query.search), category = categoryFilter(req.query);
  const scope = await fleetReadScope(req.user, "Vehicles Owner"), filter = { ...scope.records, isDeleted: { $ne: true } };
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ vehicleName: pattern }, { displayName: pattern }, { vehicleNumber: pattern }];
  }
  // Keep the explicit category branch indexable. Classify only legacy rows
  // inside MongoDB, before pagination, using the shared fleet rules.
  if (category) filter.$and = [
    ...(filter.$or ? [{ $or: filter.$or }] : []),
    { $or: [{ category }, { category: { $nin: ["car", "bike"] }, $expr: { $eq: [ownerVehicleCategoryExpression(), category] } }] },
  ];
  if (category) delete filter.$or;
  const rows = await Vehicle.find(filter).select(VEHICLE_FIELDS).sort({ vehicleName: 1, _id: 1 })
    .skip((page - 1) * limit).limit(limit + 1).setOptions(readOptions(res)).lean();
  const selected = rows.slice(0, limit);
  const owners = selected.length ? await VehicleOwner.aggregate([{ $match: { vehicleId: { $in: selected.map(vehicle => vehicle._id) }, ...scope.records } },
    { $addFields: { profilePriority: { $cond: [{ $eq: ["$recordKind", "PROFILE"] }, 0, 1] } } },
    { $sort: { profilePriority: 1, year: -1, month: -1, updatedAt: -1, _id: -1 } },
    { $group: { _id: "$vehicleId", onboardingDate: { $first: "$ownerRentTerms.onboardingDate" } } }]).option(readOptions(res)) : [];
  const ownerDates = new Map(owners.map(owner => [String(owner._id), owner.onboardingDate]));
  res.json({ success: true, data: selected.map(vehicle => ({ ...vehicleDto(vehicle), ownerOnboardingDate: ownerDates.get(String(vehicle._id)) || null })), page, limit, hasMore: rows.length > limit });
});

// Local to this router: ordinary errors are actionable, and driver/schema
// messages can never disclose account input, encrypted storage or stack traces.
export function vehicleOwnerErrorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  let mapped = error;
  if (error.code === 11000) mapped = failure(409, "A record already exists for this vehicle, month and year.", "DUPLICATE_VEHICLE_PERIOD");
  else if (error instanceof mongoose.Error.VersionError || error instanceof mongoose.Error.DocumentNotFoundError) {
    mapped = failure(409, "This record has changed. Reload it before saving.", "EDIT_CONFLICT");
  } else if (error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError) {
    const fieldErrors = {};
    for (const field of Object.keys(error.errors || { [error.path]: error })) {
      const safeField = [...INPUT_FIELDS, ...BANK_FIELDS].includes(field) ? field : "record";
      fieldErrors[safeField] = field === "vehicleId" ? "Select an existing vehicle that has not been deleted." :
        field.includes("ContactNumber") ? "Enter a phone number as a string with 8–15 digits and an optional leading plus." :
        field === "ownerName" ? "Enter an owner name of at most 150 characters." :
        field === "accountNumber" ? "Enter a valid account number with configured bank encryption." :
        ["month", "year", "applicableDays", "availableDays"].includes(field) ? "Enter a valid period and days within the selected month; available days cannot exceed applicable days." :
        ["ifscCode", "upiId"].includes(field) ? "Enter a valid value or leave this optional field empty." :
        "Check the value, length and monetary precision. Amounts must be nonnegative with at most two decimal places; calculated totals must remain within safe INR limits.";
    }
    mapped = failure(400, "Check the highlighted record fields.", "INVALID_INPUT", fieldErrors);
  } else if (error.message?.startsWith("VehicleOwner unique index is missing")) {
    mapped = failure(503, "Vehicle owner uniqueness protection is unavailable. Run the approved VehicleOwner index migration.", "VEHICLE_OWNER_INDEX_NOT_READY");
  } else if (isOwnerCommitUnknown(error)) {
    mapped = failure(503, "The save result could not be confirmed. Refresh to verify it, or retry with the same request identifier.", "OWNER_FINANCIAL_COMMIT_UNCONFIRMED");
    res.set("Retry-After", "2");
  } else if (isOwnerDatabaseRetryable(error)) {
    mapped = failure(503, "The database is temporarily unavailable. Refresh and retry. Reuse the same request identifier for financial submissions.", "VEHICLE_OWNER_DATABASE_BUSY");
    res.set("Retry-After", "2");
  }
  const status = mapped.statusCode || mapped.status;
  if (status >= 400 && status < 500 || status === 503 && mapped.responseBody) {
    return res.status(status).json(mapped.responseBody || { success: false, message: mapped.message });
  }
  console.error("VehicleOwner request failed", { statusCode: 500 });
  return res.status(500).json({ success: false, message: "Vehicle owner request could not be completed. Please retry.", code: "VEHICLE_OWNER_SERVER_ERROR" });
}
