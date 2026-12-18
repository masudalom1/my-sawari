import mongoose from "mongoose";
import VehicleOwner from "../models/vehicleOwner.model.js";
import Vehicle from "../models/vehicle.model.js";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { maskVehicleOwnerAccount } from "../utils/vehicleOwnerBank.js";
import { vehicleOwnerInteger, vehicleOwnerRupees, VEHICLE_OWNER_PAYMENT_STATUSES } from "../utils/vehicleOwnerCalculations.js";
import { ownerSearchStages, ownerVehicleCategoryExpression } from "../utils/vehicleOwnerReads.js";
import { readVehicleOwnerSummary } from "../realtime/vehicleOwnerReadCache.js";

const INPUT_FIELDS = ["vehicleId", "ownerName", "ownerContactNumber", "alternateContactNumber", "ownerAddress",
  "month", "year", "rate", "carRent", "extraPaidLastMonth", "newExpenseMade", "actualAmountPaid", "remarks",
  "ratePerDay", "applicableDays", "availableDays"];
const BANK_FIELDS = ["accountHolderName", "bankName", "accountNumber", "ifscCode", "upiId"];
const RECORD_FIELDS = ["vehicleId", "vehicleName", "registrationNumber", "category", "ownerName", "ownerContactNumber",
  "alternateContactNumber", "ownerAddress", "month", "year", "rate", "carRent", "extraPaidLastMonth", "newExpenseMade",
  "payable", "actualAmountPaid", "extraPaymentMade", "expensePlusPaid", "balance", "excessDeductionCredit", "remarks",
  "ratePerDay", "applicableDays", "availableDays", "maxRevenue", "availableCarRevenue", "paymentStatus", "createdBy",
  "updatedBy", "createdAt", "updatedAt", "__v"];
const VEHICLE_FIELDS = "_id vehicleName displayName vehicleNumber category vehicleType type name pricePerDay status isDeleted";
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
  return { view: permissions[PERMISSIONS.vehicleOwners.viewBank] === true, edit: permissions[PERMISSIONS.vehicleOwners.editBank] === true };
}
async function recordFilter(req, res, scope, requirePeriod = false) {
  onlyKeys(req.query, QUERY_FIELDS);
  const filter = { ...scope.records };
  for (const [field, min, max] of [["month", 1, 12], ["year", 1, 9999]]) {
    if (requirePeriod && !has(req.query, field)) throw failure(400, "Select month and year for the summary.", "INVALID_INPUT");
    if (has(req.query, field)) filter[field] = integer(req.query[field], field, min, max);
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
    isDeleted: vehicle.isDeleted === true };
}
function recordDto(record, vehicle, { viewBank = false, list = false, revealBank = false } = {}) {
  const data = Object.fromEntries(RECORD_FIELDS.filter(field => field !== "__v").map(field => [field, record[field]]));
  data._id = String(record._id);
  data.vehicleId = String(record.vehicleId);
  data.version = record.__v ?? 0;
  data.vehicle = vehicleDto(vehicle);
  if (viewBank) {
    data.accountNumber = maskVehicleOwnerAccount(record.accountLast4);
    if (!list) {
      for (const field of BANK_FIELDS.filter(field => field !== "accountNumber")) data[field] = record[field] || "";
      if (revealBank) data.accountNumber = record.toClient({ revealAccount: true }).accountNumber;
    }
  }
  return data;
}
async function currentVehicle(vehicleId, scope, res) {
  return Vehicle.findOne({ _id: vehicleId, ...scope.records }).select(VEHICLE_FIELDS).setOptions(readOptions(res)).lean();
}
async function selectedVehicle(vehicleId, scope) {
  const vehicle = await Vehicle.findOne({ _id: vehicleId, ...scope.records, isDeleted: { $ne: true } }).select(VEHICLE_FIELDS).lean();
  if (!vehicle) throw failure(404, "Vehicle not found.", "VEHICLE_NOT_FOUND");
  return vehicle;
}
function writeInput(req, access, update = false) {
  onlyKeys(req.body, [...INPUT_FIELDS, ...BANK_FIELDS, ...(update ? ["version"] : [])]);
  const keys = Object.keys(req.body).filter(key => key !== "version");
  if (!keys.length) throw failure(400, "Enter record fields to save.", "INVALID_INPUT");
  if (BANK_FIELDS.some(field => has(req.body, field)) && !access.edit) throw failure(403, "Bank account changes require Edit bank details permission.", "PERMISSION_DENIED");
  return Object.fromEntries(keys.map(key => [key, req.body[key]]));
}
function assignInput(document, input) {
  const { accountNumber, ...fields } = input;
  document.set(fields);
  if (has(input, "accountNumber")) {
    try { document.setAccountNumber(accountNumber); }
    catch (error) {
      if (error.message.startsWith("Bank encryption is not configured")) throw failure(503, "Bank encryption is not configured. Contact your administrator.", "VEHICLE_OWNER_BANK_UNAVAILABLE");
      throw failure(400, "Enter an account number containing 9–18 digits, or leave it empty to clear it.", "INVALID_INPUT", { accountNumber: "Use a string containing 9–18 digits." });
    }
  }
}

export const listVehicleOwners = asyncHandler(async (req, res) => {
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const filter = await recordFilter(req, res, scope), { page, limit } = pagination(req.query), sort = sorting(req.query);
  const access = await bankAccess(req);
  const search = searchTerm(req.query.search);
  const searchStages = ownerSearchStages(search, scope, Vehicle.collection.name);
  const projection = [...RECORD_FIELDS, ...(access.view ? ["accountLast4"] : [])];
  const result = searchStages.length ? await VehicleOwner.aggregate([{ $match: filter }, ...searchStages,
    { $facet: { records: [{ $sort: sort }, { $skip: (page - 1) * limit }, { $limit: limit },
      { $project: Object.fromEntries(projection.map(field => [field, 1])) }], count: [{ $count: "total" }] } },
  ]).option(readOptions(res)) : null;
  const [records, total] = result ? [result[0]?.records || [], result[0]?.count[0]?.total || 0] : await Promise.all([
    VehicleOwner.find(filter).select([...RECORD_FIELDS, ...(access.view ? ["accountLast4"] : [])].join(" "))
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
    const [result] = await VehicleOwner.aggregate([{ $match: filter }, ...ownerSearchStages(search, scope, Vehicle.collection.name),
      { $group: group }, { $unset: "_id" }]).option(readOptions(res));
    // A single selected month/year plus the required unique vehicle-period index
    // guarantees one row per linked vehicle; no fleet-sized $addToSet is needed.
    const data = { month: filter.month, year: filter.year, totalLinkedVehicles: result?.totalOwnerRecords ?? 0,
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
  res.json({ success: true, data: recordDto(record, vehicle, { viewBank: access.view, revealBank }) });
});

export const createVehicleOwner = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const access = await bankAccess(req), input = writeInput(req, access);
  input.vehicleId = id(input.vehicleId, "vehicleId");
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const vehicle = await selectedVehicle(input.vehicleId, scope);
  const record = new VehicleOwner({ createdBy: req.user._id, updatedBy: req.user._id });
  assignInput(record, input);
  await record.save(); // Includes authoritative snapshots, recalculation and the unique database constraint.
  res.status(201).json({ success: true, data: recordDto(record, vehicle, { viewBank: access.view }) });
});

export const updateVehicleOwner = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const access = await bankAccess(req), input = writeInput(req, access, true);
  const version = integer(req.body.version, "version", 0, Number.MAX_SAFE_INTEGER);
  const scope = await fleetReadScope(req.user, "Vehicles Owner");
  const record = await VehicleOwner.findOne({ _id: id(req.params.id), ...scope.records });
  if (!record) throw failure(404, "Vehicle owner record not found.", "VEHICLE_OWNER_NOT_FOUND");
  if (version !== record.__v) throw failure(409, "This record has changed. Reload it before saving.", "EDIT_CONFLICT");
  const relink = has(input, "vehicleId") && String(id(input.vehicleId, "vehicleId")) !== String(record.vehicleId);
  const vehicle = relink ? await selectedVehicle(id(input.vehicleId, "vehicleId"), scope) : await currentVehicle(record.vehicleId, scope, res);
  if (relink && !has(input, "ratePerDay")) input.ratePerDay = vehicle.pricePerDay ?? 0;
  const periodChanged = ["month", "year"].some(field => has(input, field) && String(input[field]) !== String(record[field]));
  if (periodChanged) {
    if (!has(input, "applicableDays")) record.applicableDays = undefined;
    if (!has(input, "availableDays")) record.availableDays = undefined;
  }
  assignInput(record, input);
  record.updatedBy = req.user._id;
  await record.save(); // Optimistic concurrency atomically checks and increments __v.
  res.json({ success: true, data: recordDto(record, vehicle, { viewBank: access.view }) });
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
  res.json({ success: true, data: rows.slice(0, limit).map(vehicleDto), page, limit, hasMore: rows.length > limit });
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
  }
  const status = mapped.statusCode || mapped.status;
  if (status >= 400 && status < 500 || status === 503 && mapped.responseBody) {
    return res.status(status).json(mapped.responseBody || { success: false, message: mapped.message });
  }
  console.error("VehicleOwner request failed", { statusCode: 500 });
  return res.status(500).json({ success: false, message: "Vehicle owner request could not be completed. Please retry.", code: "VEHICLE_OWNER_SERVER_ERROR" });
}
