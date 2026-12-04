// Website adaptation of the supplied mobile expenseController.js.
// Track Expenses (page.trackExpenses.view): read-only list, summary, meta, details.
// Expenses → Expense (page.expense.*): the signed-in employee's own requests,
// wallet and collected cash — see the second half of this file.
// Finance approval / transfer and wallet top-up / deduction are not website routes.
import mongoose from "mongoose";
import cloudinary from "../config/cloudinary.js";
import Expense, { CATEGORIES, CATEGORY_LIST, CATEGORY_TO_MAIN, MAIN_CATEGORIES, MAIN_CATEGORY_KEYS, PERMISSION_GIVERS, STATUSES, EXPENSE_SOURCES, PAY_TO, PAYOUT_METHODS, PAYEE_TYPES, TRANSFER_METHODS, WALLET_METHODS, Wallet, WalletTransaction, mainOf } from "../models/Expense.js";
import ExpenseCategory from "../models/ExpenseCategory.js";
import User from "../models/user.model.js";
import Vehicle from "../models/vehicle.model.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";

const CATEGORY_LABELS = Object.fromEntries(CATEGORY_LIST.map(c => [c.key, c.label]));
const MAIN_LABELS = Object.fromEntries(MAIN_CATEGORIES.map(c => [c.key, c.label]));
const SORTS = { newest: { expenseAt: -1, createdAt: -1, _id: -1 }, oldest: { expenseAt: 1, createdAt: 1, _id: 1 }, amountDesc: { amount: -1, _id: -1 }, amountAsc: { amount: 1, _id: 1 }, requestedNewest: { createdAt: -1, _id: -1 } };
const QUERY_KEYS = new Set(["page", "limit", "search", "status", "mainCategory", "category", "source", "payTo", "fromDate", "toDate", "sort"]);
const LIST_FIELDS = "_id refNo requestedBy requestedByName category categoryLabel mainCategory mainCategoryLabel subCategory vehicle.id vehicle.number vehicle.name expenseAt amount note permissionFrom.user permissionFrom.name payTo payee.name payee.type source status approvedAmount transferredAmount transferMethod createdAt updatedAt";
const DETAIL_FIELDS = `${LIST_FIELDS} permissionFromCustom payout.method payout.holderName payout.qrUrl payout.mobile payout.accountLast4 payout.ifsc payout.bankName receipt.url approveNote approvedBy approvedAt rejectReason rejectedBy rejectedAt transferRef transferNote transferredBy transferredAt`;
const projection = fields => Object.fromEntries(fields.split(" ").map(key => [key, 1]));
const string = value => typeof value === "string" && value.trim() ? value.trim() : null;
const id = value => mongoose.isObjectIdOrHexString(value) ? String(value) : null;
const normalize = value => value.replace(/\s+/g, " ").trim().toLowerCase();
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Expense has no tenant field. Its required requestedBy relationship is the
// only verified link to the website's businessName tenant. Unresolvable owners
// cannot establish tenant access; SUPER_ADMIN retains the existing global view.
async function readScope(user) {
  if (user.role === "SUPER_ADMIN") return { match: {}, categoryMatch: {} };
  if (!string(user.businessName)) throw new ApiError(403, "Expense access is not configured for this account");
  const users = await User.distinct("_id", { businessName: user.businessName });
  return { match: { requestedBy: { $in: users } }, categoryMatch: { createdBy: { $in: users } } };
}

async function categories(scope) {
  const custom = await ExpenseCategory.find(scope.categoryMatch).select("key kind label labelNormalized mainCategory").sort({ label: 1 }).lean();
  return {
    mains: [...MAIN_CATEGORIES, ...custom.filter(c => c.kind === "main").map(c => ({ key: c.key, label: c.label, aliases: [c.key, c.label], custom: true }))],
    subs: [...CATEGORY_LIST, ...custom.filter(c => c.kind !== "main").map(c => ({ key: c.key, label: c.label, main: c.mainCategory, aliases: [c.key, c.label], custom: true }))],
  };
}

function validateQuery(query) {
  for (const [key, value] of Object.entries(query)) {
    if (!QUERY_KEYS.has(key) || typeof value !== "string" || value.length > (key === "search" ? 100 : 120)) throw new ApiError(400, "Invalid expense query parameter");
  }
  const integer = (key, fallback, maximum) => {
    if (query[key] === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(query[key]) || Number(query[key]) > maximum) throw new ApiError(400, `Invalid ${key}`);
    return Number(query[key]);
  };
  const page = integer("page", 1, 100000);
  const limit = integer("limit", 20, 100);
  const sort = query.sort || "newest";
  if (!Object.hasOwn(SORTS, sort)) throw new ApiError(400, "Invalid expense sort");
  for (const [key, options] of [["status", STATUSES], ["source", EXPENSE_SOURCES], ["payTo", PAY_TO]]) {
    if (query[key] && query[key] !== "all" && !options.includes(query[key])) throw new ApiError(400, `Invalid ${key}`);
  }
  const date = key => {
    const value = query[key];
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400, `Invalid ${key}`);
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new ApiError(400, `Invalid ${key}`);
    return parsed.getTime() - 330 * 60000;
  };
  const from = date("fromDate"), to = date("toDate");
  if (from !== null && to !== null && from > to) throw new ApiError(400, "From date must be before or equal to to date");
  return { page, limit, sort, from, to };
}

async function buildFilter(query, user, { includeStatus = true } = {}) {
  const parsed = validateQuery(query);
  const scope = await readScope(user);
  const clauses = [scope.match];
  for (const key of ["status", "source", "payTo"]) {
    if (key === "status" && !includeStatus) continue;
    if (query[key] && query[key] !== "all") {
      // Source was introduced after the original request workflow.
      clauses.push(key === "source" && query[key] === "request" ? { $or: [{ source: "request" }, { source: null }] } : { [key]: query[key] });
    }
  }
  if (query.mainCategory && query.mainCategory !== "all" || query.category && query.category !== "all" || query.search?.trim()) {
    const catalogue = await categories(scope);
    const resolve = (list, value, field) => {
      const found = list.find(c => c.key === value || normalize(c.label) === normalize(value));
      if (!found) throw new ApiError(400, `Unknown ${field}`);
      return found;
    };
    if (query.mainCategory && query.mainCategory !== "all") {
      const main = resolve(catalogue.mains, query.mainCategory, "mainCategory");
      const aliases = main.aliases || [main.key];
      const subKeys = catalogue.subs.filter(c => aliases.includes(c.main)).flatMap(c => c.aliases || [c.key]);
      clauses.push({ $or: [{ mainCategory: { $in: aliases } }, { mainCategory: null, category: { $in: subKeys } }] });
    }
    if (query.category && query.category !== "all") {
      const exact = catalogue.subs.find(category => category.key === query.category);
      const matches = exact ? [exact] : catalogue.subs.filter(category => normalize(category.label) === normalize(query.category));
      if (!matches.length) throw new ApiError(400, "Unknown category");
      // Labels can recur under distinct mains. Retain every matching stored
      // key; the separate main-category clause applies the actual relationship.
      clauses.push({ category: { $in: matches.flatMap(category => category.aliases || [category.key]) } });
    }
    if (query.search?.trim()) {
      const regex = new RegExp(escapeRegex(query.search.trim()), "i");
      const fields = ["refNo", "requestedByName", "note", "category", "categoryLabel", "mainCategory", "mainCategoryLabel", "subCategory", "payee.name", "permissionFrom.name", "vehicle.number", "vehicle.name"];
      const categoryKeys = catalogue.subs.filter(c => regex.test(c.label)).flatMap(c => c.aliases || [c.key]);
      const mainKeys = catalogue.mains.filter(c => regex.test(c.label)).flatMap(c => c.aliases || [c.key]);
      const legacyMainSubKeys = catalogue.subs.filter(category => mainKeys.includes(category.main)).flatMap(category => category.aliases || [category.key]);
      const requesters = await User.distinct("_id", { ...(user.role === "SUPER_ADMIN" ? {} : { businessName: user.businessName }), fullName: regex });
      clauses.push({ $or: [...fields.map(field => ({ [field]: regex })), { requestedBy: { $in: requesters } }, { category: { $in: categoryKeys } }, { mainCategory: { $in: mainKeys } }, { mainCategory: null, category: { $in: legacyMainSubKeys } }] });
    }
  }
  if (parsed.from !== null || parsed.to !== null) {
    const range = { ...(parsed.from !== null && { $gte: new Date(parsed.from) }), ...(parsed.to !== null && { $lt: new Date(parsed.to + 86400000) }) };
    clauses.push({ $or: [{ expenseAt: range }, { expenseAt: null, createdAt: range }] });
  }
  return { ...parsed, match: { $and: clauses } };
}

function requesterOf(row, users) {
  const requester = users.get(id(row.requestedBy));
  return { id: id(row.requestedBy), name: string(row.requestedByName) || string(requester?.fullName), role: string(requester?.role), found: Boolean(requester) };
}

// Preserve the supplied list contract: raw _id/requestedByName/createdAt fields,
// including its category label aliases. Website-only relationship enrichment
// is additive; the browser adapts this separately from the toClient() detail.
function listRecord(row, users) {
  return {
    ...row,
    category: CATEGORY_TO_MAIN[row.category] ? row.category : row.categoryLabel ?? row.category,
    categoryLabel: row.categoryLabel ?? CATEGORY_LABELS[row.category] ?? row.category,
    mainCategory: MAIN_LABELS[row.mainCategory] ? row.mainCategory : row.mainCategoryLabel ?? row.mainCategory,
    mainCategoryLabel: row.mainCategoryLabel ?? MAIN_LABELS[row.mainCategory ?? mainOf(row.category)] ?? row.mainCategory ?? mainOf(row.category),
    requester: requesterOf(row, users),
  };
}

// totalsOf(): totalAmount = requested, requested = pending, approved =
// toTransfer (approved only), transferred = recorded transfers/settlements.
// Status buckets are disjoint; settled expenses are excluded from Approved.
const amount = { $ifNull: ["$amount", 0] };
const summaryGroup = { $group: {
  _id: null, total: { $sum: 1 }, totalAmount: { $sum: amount },
  ...Object.fromEntries(STATUSES.flatMap(status => [
    [`${status}Count`, { $sum: { $cond: [{ $eq: ["$status", status] }, 1, 0] } }],
    [`${status}Amount`, { $sum: { $cond: [{ $eq: ["$status", status] }, status === "transferred" ? { $ifNull: ["$transferredAmount", 0] } : status === "approved" ? { $ifNull: ["$approvedAmount", 0] } : amount, 0] } }],
  ])),
  missingApprovedAmount: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "approved"] }, { $eq: [{ $ifNull: ["$approvedAmount", null] }, null] }] }, 1, 0] } },
  missingTransferredAmount: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "transferred"] }, { $eq: [{ $ifNull: ["$transferredAmount", null] }, null] }] }, 1, 0] } },
} };
function shapeSummary(row = {}, scope = "filtered") {
  return { total: row.total || 0, totalAmount: row.totalAmount || 0, ...Object.fromEntries(STATUSES.map(status => [status, { count: row[`${status}Count`] || 0, amount: row[`${status}Amount`] || 0 }])), missingApprovedAmount: row.missingApprovedAmount || 0, missingTransferredAmount: row.missingTransferredAmount || 0, scope, generatedAt: new Date().toISOString() };
}

export const getExpenses = asyncHandler(async (req, res) => {
  const query = await buildFilter(req.query, req.user);
  const [facet = { data: [], summary: [] }] = await Expense.aggregate([
    { $match: query.match }, { $sort: SORTS[query.sort] },
    { $facet: { data: [{ $skip: (query.page - 1) * query.limit }, { $limit: query.limit }, { $project: projection(LIST_FIELDS) }], summary: [summaryGroup] } },
  ]).option({ maxTimeMS: 15000 });
  const users = await User.find({ _id: { $in: facet.data.map(row => row.requestedBy).filter(id) } }).select("fullName role").lean();
  const byId = new Map(users.map(user => [String(user._id), user]));
  const summary = shapeSummary(facet.summary[0]);
  res.json({ success: true, data: facet.data.map(row => listRecord(row, byId)), summary, page: query.page, limit: query.limit, total: summary.total, hasMore: query.page * query.limit < summary.total });
});

export const getExpenseSummary = asyncHandler(async (req, res) => {
  // The overview retains the full status breakdown. The list's existing
  // summary and total still describe its status-filtered table records.
  const query = await buildFilter(req.query, req.user, { includeStatus: false });
  const [row] = await Expense.aggregate([{ $match: query.match }, summaryGroup]).option({ maxTimeMS: 15000 });
  res.json({ success: true, data: shapeSummary(row, "filtered_all_statuses") });
});

export const getMeta = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length) throw new ApiError(400, "Metadata does not accept query parameters");
  const scope = await readScope(req.user);
  const catalogue = await categories(scope);
  // The mobile metadata contract uses labels as custom keys and custom-main
  // references. Filters continue to accept both stored keys and those aliases.
  const customMainLabels = new Map(catalogue.mains.filter(main => main.custom).map(main => [main.key, main.label]));
  const mainCategories = catalogue.mains.map(({ key, label, custom }) => ({ key: custom ? label : key, label, ...(custom && { custom: true, aliases: [key, label].filter(string) }) }));
  const categoryList = catalogue.subs.map(({ key, label, main, custom }) => ({ key: custom ? label : key, label, main: customMainLabels.get(main) ?? main, ...(custom && { custom: true, aliases: [key, label].filter(string) }) }));
  res.json({ success: true, data: {
    categories: categoryList.map(category => category.key), categoryList, mainCategories,
    statuses: STATUSES, sources: EXPENSE_SOURCES, payTo: PAY_TO,
    payoutMethods: PAYOUT_METHODS, payeeTypes: PAYEE_TYPES, transferMethods: TRANSFER_METHODS,
    // Supplied mobile metadata used by the employee request form.
    expenseMaxDays: EXPENSE_MAX_DAYS, walletMethods: WALLET_METHODS, permissionGivers: PERMISSION_GIVERS,
    user: { id: req.user._id, name: displayName(req.user), role: req.user.role },
    // Website-only: bank payout details need the mobile backend's EXPENSE_ENC_KEY.
    bankPayoutAvailable: bankPayoutAvailable(),
    // No finance approval, transfer or wallet funding controls on the website.
    canManage: false,
  } });
});

function maskPayout(payout) {
  if (!payout) return payout;
  const storedMobile = string(payout.mobile);
  const mobile = storedMobile?.replace(/\D/g, "");
  payout.mobile = mobile && (mobile.length >= 6 || /^[•*xX\s-]+\d{4}$/.test(storedMobile)) ? `••••${mobile.slice(-4)}` : null;
  const account = string(payout.accountNumber);
  payout.accountNumber = account && /\d{4}$/.test(account) ? `••••${account.slice(-4)}` : null;
  return payout;
}

// The wallet records linked to a prepaid expense: the debit made when it was
// recorded and any refund (one each, enforced by the {expense.id, type} index).
// Collected cash has no ledger, so a return of cash can never be confirmed here.
const txRecord = tx => tx ? { refNo: tx.refNo ?? null, amount: round2(tx.amount), balanceAfter: tx.balanceAfter != null ? round2(tx.balanceAfter) : null, at: tx.createdAt ?? null, by: tx.by?.name ?? null } : null;
async function fundingOf(row, userId) {
  const source = row.source ?? "request";
  if (source === "cash") return { source, ledger: false };
  if (source !== "wallet") return null;
  const txs = await WalletTransaction.find({ user: userId, "expense.id": row._id, type: { $in: ["expense", "refund"] } }).sort({ createdAt: 1, _id: 1 }).lean();
  return { source, ledger: true, debit: txRecord(txs.find(tx => tx.type === "expense")), refund: txRecord(txs.find(tx => tx.type === "refund")) };
}

export const getExpenseById = asyncHandler(async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new ApiError(400, "Invalid expense id");
  if (Object.keys(req.query).length) throw new ApiError(400, "Expense details do not accept query parameters");
  // Track Expenses viewers keep their tenant-wide scope. Everyone else reached
  // this route through the Expense grant and may open only their own requests.
  const tracking = req.permission?.key === PERMISSIONS.trackExpenses.view;
  const scope = tracking ? await readScope(req.user) : { match: { requestedBy: req.user._id } };
  const row = await Expense.findOne({ ...scope.match, _id: req.params.id }).select(DETAIL_FIELDS);
  if (!row) throw new ApiError(404, "Expense not found");
  const users = id(row.requestedBy) ? await User.find({ _id: row.requestedBy }).select("fullName role").lean() : [];
  const data = row.toClient({ revealAccount: false });
  const vehicle = row.vehicle;
  data.vehicle = vehicle && (id(vehicle.id) || string(vehicle.number) || string(vehicle.name))
    ? { id: id(vehicle.id), number: string(vehicle.number), name: string(vehicle.name) } : null;
  // Tracking View has no separate permission to reveal payout identifiers.
  // Keep the model/mobile contract intact and mask only this read-only route.
  maskPayout(data.payout);
  res.json({ success: true, data: {
    ...data,
    requester: requesterOf(row, new Map(users.map(user => [String(user._id), user]))),
    updatedAt: row.updatedAt ?? null,
    // Expenses → Expense only: the recorded wallet debit / refund for the owner's
    // own wallet and collected-cash spending. Tracking keeps its existing shape.
    ...(!tracking && { funding: await fundingOf(row, req.user._id) }),
  } });
});

// ═════════════════════════════════════════════════════════════════════════════
// EXPENSES → EXPENSE  (page.expense.view / page.expense.create)
// The signed-in employee's own requests, wallet and collected cash. Ported from
// the supplied controller (createExpense, createExpenseCategory, getMyExpenses,
// getMyLastPayout, getMyWallet, getMyWalletTransactions) with these website changes:
//   • collected cash lives in users.collectionStats, written by the mobile backend
//     and not declared on the website User schema → updates pass strict:false,
//     otherwise Mongoose silently drops the $inc and the cash is never deducted;
//   • bank payout details are refused until EXPENSE_ENC_KEY (shared with the
//     mobile backend) is configured, so finance can always decrypt them;
//   • payout mobile / account numbers are masked in responses, as on Track Expenses;
//   • GET /my is paginated with server-side search;
//   • Mongoose 9: returnDocument "after" instead of the deprecated `new: true`.
// ═════════════════════════════════════════════════════════════════════════════
const EXPENSE_MAX_DAYS = 60; // same as the app
const IST_OFFSET = 330 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const round2 = n => Math.round(n * 100) / 100;
const str = v => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());
const toNumber = v => (v === undefined || v === null || v === "" ? NaN : Number(v));
const formatRupees = n => `₹${round2(n).toLocaleString("en-IN")}`;
const displayName = user => user?.fullName || user?.name || [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.mobileNumber || user?.email || "Unknown";
const me = req => ({ user: req.user._id, name: displayName(req.user) });
const bankPayoutAvailable = () => Boolean(process.env.EXPENSE_ENC_KEY);
const CATEGORY_LABEL = CATEGORY_LABELS;
const MAIN_LABEL = MAIN_LABELS;

/** 400 with field-wise messages, in the supplied controller's { message, errors } shape. */
function fieldError(errors, message = "Please fix the highlighted fields", status = 400) {
  const error = new ApiError(status, message);
  error.responseBody = { success: false, message, ...(errors && { errors }) };
  return error;
}

/** Model validation / cast failures → the same field-wise 400 the app expects. */
function clientError(error) {
  if (error instanceof mongoose.Error.ValidationError) {
    return fieldError(Object.fromEntries(Object.entries(error.errors).map(([key, value]) => [key, value.message])));
  }
  if (error instanceof mongoose.Error.CastError) return new ApiError(400, `Invalid ${error.path}`);
  return error;
}

function onlyQuery(query, allowed) {
  for (const [key, value] of Object.entries(query)) {
    if (!allowed.has(key) || typeof value !== "string" || value.length > (key === "search" ? 100 : 120)) throw new ApiError(400, "Invalid expense query parameter");
  }
}

// ── uploads (multer-storage-cloudinary: file.path = secure URL, file.filename = public_id)
const uploaded = (req, field) => req.files?.[field]?.[0];
function removeUploadedFiles(req, fields = ["qr", "receipt"]) {
  for (const field of fields) {
    const publicId = uploaded(req, field)?.filename;
    if (!publicId) continue;
    delete req.files[field];
    Promise.resolve()
      .then(() => cloudinary.uploader.destroy(publicId, { resource_type: "image" }))
      .catch(() => console.error(`[expense] could not delete an uploaded ${field} image`));
  }
}
/** Never keep orphan photos when a request fails. */
const withUploads = fn => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    removeUploadedFiles(req);
    next(clientError(error));
  }
};
const parseJson = (value, field) => {
  if (value == null || value === "") return undefined;
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { throw fieldError({ [field]: `${field} must be valid JSON` }); }
};

// ── dates in India time (server may run in UTC)
function istStartOfDay(date) {
  const t = new Date(date.getTime() + IST_OFFSET);
  t.setUTCHours(0, 0, 0, 0);
  return new Date(t.getTime() - IST_OFFSET);
}
/** period: today | yesterday | month | all | custom (from / to = YYYY-MM-DD, IST). Range on createdAt, like the app. */
function periodRange({ period = "month", from, to }) {
  const now = new Date();
  const today = istStartOfDay(now);
  switch (period) {
    case "today": return { $gte: today };
    case "yesterday": return { $gte: new Date(today.getTime() - DAY), $lt: today };
    case "month": {
      const ist = new Date(now.getTime() + IST_OFFSET);
      return { $gte: new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET) };
    }
    case "custom": {
      const key = /^\d{4}-\d{2}-\d{2}$/;
      const start = new Date(`${from}T00:00:00.000Z`), end = new Date(`${to}T00:00:00.000Z`);
      if (!key.test(from || "") || !key.test(to || "") || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ApiError(400, "Custom period needs from and to (YYYY-MM-DD)");
      if (end < start) throw new ApiError(400, "'from' must be before 'to'");
      return { $gte: new Date(start.getTime() - IST_OFFSET), $lt: new Date(end.getTime() - IST_OFFSET + DAY) };
    }
    case "all": return null;
    default: throw new ApiError(400, "period must be today, yesterday, month, all or custom");
  }
}
/** Optional spent-date range (expenseAt), IST days; either end may be open. */
function spentRange({ spentFrom, spentTo }) {
  if (!spentFrom && !spentTo) return null;
  const day = (value, name) => {
    const start = new Date(`${value}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== value) throw new ApiError(400, `${name} must be a date (YYYY-MM-DD)`);
    return start.getTime() - IST_OFFSET;
  };
  const range = {};
  if (spentFrom) range.$gte = new Date(day(spentFrom, "spentFrom"));
  if (spentTo) range.$lt = new Date(day(spentTo, "spentTo") + DAY);
  if (range.$gte && range.$lt && range.$gte >= range.$lt) throw new ApiError(400, "'spentFrom' must be before 'spentTo'");
  return range;
}
/** expense date & time: empty → now · not in the future · at most EXPENSE_MAX_DAYS back */
function parseExpenseAt(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: new Date() };
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return { error: "Choose a valid expense date & time" };
  if (d.getTime() > Date.now() + 5 * 60 * 1000) return { error: "Expense time can't be in the future" };
  if (d < new Date(istStartOfDay(new Date()).getTime() - EXPENSE_MAX_DAYS * DAY)) return { error: `Only last ${EXPENSE_MAX_DAYS} days allowed` };
  return { value: d };
}
/** "ashadul hussain" → "Ashadul Hussain" (list names keep their exact spelling) */
function cleanPermissionName(raw) {
  const name = str(raw).replace(/\s+/g, " ");
  const known = PERMISSION_GIVERS.find(giver => giver.toLowerCase() === name.toLowerCase());
  return { name: known ?? name, custom: !known };
}

// ── vehicles (Maintenance) — unified fleet: looked up by _id, no company filter
const vehicleTitle = v => v?.vehicleName || [v?.manufacturer, v?.model, v?.variant].filter(Boolean).join(" ") || undefined;
const plain = t => String(t ?? "").replace(/[\s-]/g, "").toUpperCase();
async function findVehicle(vehicleId) {
  if (!str(vehicleId)) return { error: "Select the vehicle" };
  if (!mongoose.isValidObjectId(vehicleId)) return { error: "Invalid vehicle" };
  const v = await Vehicle.findById(vehicleId).select("vehicleNumber vehicleName manufacturer model variant isDeleted").lean();
  if (!v || v.isDeleted) return { error: "This vehicle was removed – pick another one" };
  return { value: { id: v._id, number: v.vehicleNumber, name: vehicleTitle(v) } };
}

// ── collected cash (expense source "cash") — users.collectionStats.cash.amount
async function collectedCashOf(userId, session) {
  const user = await User.findById(userId).select("collectionStats.cash.amount").session(session ?? null).lean();
  return round2(user?.collectionStats?.cash?.amount ?? 0);
}
/** Atomic: succeeds only while the balance covers the amount. */
// Collected cash = users.collectionStats.cash.amount (written by the mobile
// backend; strict: false because the website User schema doesn't declare it).
// Atomic: never goes below zero. Pass the request's session so the deduction
// commits or rolls back with the Expense. (Approval adjustments and rejection
// refunds are finance actions in the mobile backend, not on the website.)
async function takeCollectedCash(userId, value, session) {
  value = round2(value);
  const updated = await User.findOneAndUpdate(
    { _id: userId, "collectionStats.cash.amount": { $gte: value } },
    { $inc: { "collectionStats.cash.amount": -value, "collectionStats.totalAmount": -value, "collectionStats.expenseSpent": value } },
    { returnDocument: "after", projection: { "collectionStats.cash.amount": 1 }, strict: false, session },
  ).lean();
  if (!updated) {
    const have = await collectedCashOf(userId, session);
    throw fieldError({ amount: `Only ${formatRupees(have)} collected cash` }, `Not enough collected cash (you have ${formatRupees(have)})`);
  }
  return round2(updated.collectionStats?.cash?.amount ?? 0);
}
/**
 * Atomic wallet debit (never below zero) and its expense WalletTransaction,
 * both in the caller's session. The transaction record is returned unsaved:
 * the caller saves it after the Expense, once the EXP reference exists.
 */
async function debitWallet({ userId, userName, amount: value, note, expense, by, session }) {
  value = round2(value);
  const wallet = await Wallet.findOneAndUpdate(
    { user: userId, balance: { $gte: value } },
    { $inc: { balance: -value, spent: value }, $set: { lastTxAt: new Date(), ...(userName ? { userName } : {}) } },
    { returnDocument: "after", session },
  );
  if (!wallet) {
    const have = (await Wallet.findOne({ user: userId }).select("balance").session(session ?? null).lean())?.balance ?? 0;
    throw fieldError({ amount: `Only ${formatRupees(have)} in wallet` }, `Not enough money in the wallet (balance ${formatRupees(have)})`);
  }
  const tx = new WalletTransaction({ user: userId, userName, type: "expense", amount: value, balanceAfter: round2(wallet.balance), note, expense, by });
  return { wallet, tx };
}

const customSubFilter = category => ({ $and: [
  { $or: [{ kind: "sub" }, { kind: { $exists: false } }] },
  { $or: [{ key: category }, { labelNormalized: normalize(category) }] },
] });
const customMainFilter = main => ({ kind: "main", $or: [{ key: main }, { labelNormalized: normalize(main) }] });
const ownClient = doc => {
  const data = doc.toClient({ revealAccount: false });
  maskPayout(data.payout);
  return data;
};

// ─────────────────────────────────────────────────────────────
// POST /   (multipart/form-data, optional files "qr" and "receipt")
// body: category, subCategory? (only "other"), amount, note, permissionFrom | permissionFromId,
//       expenseAt?, vehicleId (Maintenance), source? (request | wallet | cash),
//       payTo, payee (JSON), payout (JSON – not for wallet / cash), clientRequestId?
// ─────────────────────────────────────────────────────────────
export const createExpense = withUploads(async (req, res) => {
  const body = req.body || {};
  const source = str(body.source) || "request";
  const fromWallet = source === "wallet";
  const fromCash = source === "cash";
  const prepaid = fromWallet || fromCash; // already paid → no payout details
  const payTo = prepaid ? "other" : str(body.payTo); // wallet / collected cash always went to a shop / person
  const payee = parseJson(body.payee, "payee");
  const payout = parseJson(body.payout, "payout") || {};
  const clientRequestId = str(body.clientRequestId) || undefined;
  if (clientRequestId && clientRequestId.length > 100) throw fieldError({ clientRequestId: "Invalid request id" });

  // Idempotency – the same request sent twice (double click / retry) returns the first one
  if (clientRequestId) {
    const existing = await Expense.findOne({ requestedBy: req.user._id, clientRequestId });
    if (existing) {
      removeUploadedFiles(req);
      return res.status(200).json({ success: true, duplicate: true, data: ownClient(existing) });
    }
  }

  const errors = {};
  if (!EXPENSE_SOURCES.includes(source)) errors.source = "source must be request, wallet or cash";
  const category = str(body.category);
  const amount = round2(toNumber(body.amount));
  const customCategory = CATEGORIES.includes(category) || !category ? null : await ExpenseCategory.findOne(customSubFilter(category)).lean();
  if (!CATEGORIES.includes(category) && !customCategory) errors.category = "Choose a valid category";
  const categoryMainValue = customCategory?.mainCategory ?? mainOf(category);
  const categoryLabel = customCategory?.label ?? CATEGORY_LABEL[category] ?? category;
  const customMain = MAIN_CATEGORY_KEYS.includes(categoryMainValue) ? null : await ExpenseCategory.findOne(customMainFilter(categoryMainValue)).lean();
  const categoryMain = customMain?.label ?? categoryMainValue;
  const categoryKey = customCategory?.label ?? category;
  const categoryMainLabel = MAIN_LABEL[categoryMainValue] ?? customMain?.label ?? categoryMainValue;
  if (category === "other" && str(body.subCategory).length < 2) errors.subCategory = "Write the sub category";
  if (!Number.isFinite(amount) || amount <= 0) errors.amount = "Enter a valid amount";
  let vehicle;
  if ((CATEGORIES.includes(category) || customCategory) && categoryMain === "maintenance") {
    const found = await findVehicle(body.vehicleId);
    if (found.error) errors.vehicleId = found.error;
    else vehicle = found.value;
  }
  const expenseAt = parseExpenseAt(body.expenseAt);
  if (expenseAt.error) errors.expenseAt = expenseAt.error;
  if (str(body.note).length < 3) errors.note = "Add a small note";
  const permission = cleanPermissionName(body.permissionFrom);
  if (!permission.name && !str(body.permissionFromId)) errors.permissionFrom = "Who gave permission?";
  else if (permission.name && permission.name.length < 2) errors.permissionFrom = "Enter the name of who gave permission";
  else if (permission.name.length > 60) errors.permissionFrom = "Name is too long";
  // A permission-giver id must be a real user of the caller's company; its
  // stored name comes from that user, never from the client.
  let permissionUser = null;
  if (!errors.permissionFrom && str(body.permissionFromId)) {
    permissionUser = mongoose.isValidObjectId(body.permissionFromId) && string(req.user.businessName)
      ? await User.findOne({ _id: body.permissionFromId, businessName: req.user.businessName }).select("fullName name mobileNumber email").lean() : null;
    if (!permissionUser) errors.permissionFrom = "Choose a valid person who gave permission";
  }
  if (!PAY_TO.includes(payTo)) errors.payTo = "Who should get this money?";
  if (payTo === "other") {
    if (!PAYEE_TYPES.includes(payee?.type)) errors.payeeType = "Choose who you are paying";
    if (str(payee?.name).length < 2) errors.payeeName = "Enter shop / person name";
  }
  if (fromWallet && Number.isFinite(amount) && amount > 0) {
    // friendly early check (the real check is atomic in debitWallet)
    const balance = (await Wallet.findOne({ user: req.user._id }).select("balance").lean())?.balance ?? 0;
    if (balance <= 0) errors.source = "Your wallet is empty – ask finance to add money";
    else if (amount > balance) errors.amount = `Only ${formatRupees(balance)} in your wallet`;
  }
  if (fromCash && Number.isFinite(amount) && amount > 0) {
    // friendly early check (the real check is atomic in takeCollectedCash)
    const cash = await collectedCashOf(req.user._id);
    if (cash <= 0) errors.source = "You have no collected cash";
    else if (amount > cash) errors.amount = `Only ${formatRupees(cash)} collected cash`;
  }
  const method = prepaid ? "" : str(payout.method);
  if (!prepaid && !PAYOUT_METHODS.includes(method)) errors.method = "Choose payment method";
  if (method === "bank" && !bankPayoutAvailable()) errors.method = "Bank transfer requests can't be sent from the website yet. Choose UPI or cash.";
  if (!prepaid && str(payout.holderName).length < 3) errors.holderName = method === "cash" ? "Enter receiver name" : "Enter account holder name";
  const qrFile = uploaded(req, "qr");
  const receiptFile = uploaded(req, "receipt");
  if (method === "upi_qr" && !qrFile) errors.qr = "Upload the QR code photo";
  if (method === "upi_number" && !/^[6-9]\d{9}$/.test(str(payout.mobile))) errors.mobile = "Enter a valid 10-digit mobile number";
  const accountNumber = str(payout.accountNumber).replace(/\D/g, "");
  const ifsc = str(payout.ifsc).toUpperCase();
  if (method === "bank") {
    if (!/^\d{9,18}$/.test(accountNumber)) errors.accountNumber = "Enter a valid account number (9–18 digits)";
    if (payout.confirmAccount !== undefined && str(payout.confirmAccount).replace(/\D/g, "") !== accountNumber) errors.confirmAccount = "Account numbers do not match";
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) errors.ifsc = "Enter a valid IFSC (e.g. HDFC0001234)";
  }
  if (Object.keys(errors).length) throw fieldError(errors);

  const doc = new Expense({
    clientRequestId,
    requestedBy: req.user._id,
    requestedByName: displayName(req.user),
    category: categoryKey,
    categoryLabel,
    mainCategory: categoryMain,
    mainCategoryLabel: categoryMainLabel,
    subCategory: category === "other" ? str(body.subCategory).slice(0, 40) : undefined,
    vehicle, // only for Maintenance
    amount,
    expenseAt: expenseAt.value,
    note: str(body.note),
    permissionFrom: {
      user: permissionUser?._id,
      name: permission.name || (permissionUser ? displayName(permissionUser) : undefined),
    },
    permissionFromCustom: !!permission.name && permission.custom,
    source,
    payTo,
    payee: payTo === "other" ? { type: payee.type, name: str(payee.name) } : undefined,
    payout: prepaid ? undefined : {
      method,
      holderName: str(payout.holderName),
      qrUrl: method === "upi_qr" ? qrFile.path : undefined,
      qrPublicId: method === "upi_qr" ? qrFile.filename : undefined,
      mobile: method === "upi_number" ? str(payout.mobile) : undefined,
      ifsc: method === "bank" ? ifsc : undefined,
      bankName: method === "bank" ? str(payout.bankName) || undefined : undefined,
    },
    receipt: receiptFile ? { url: receiptFile.path, publicId: receiptFile.filename } : undefined,
  });
  if (method === "bank") doc.setAccountNumber(accountNumber);
  if (method !== "upi_qr") removeUploadedFiles(req, ["qr"]); // a QR sent with another method is not needed

  const duplicateOf = async error => {
    // the same request saved at the same moment by a double click → return that one
    if (error?.code !== 11000 || !clientRequestId) return null;
    return Expense.findOne({ requestedBy: req.user._id, clientRequestId });
  };

  if (!prepaid) {
    try {
      await doc.save();
    } catch (error) {
      const existing = await duplicateOf(error);
      if (!existing) throw error;
      removeUploadedFiles(req);
      return res.status(200).json({ success: true, duplicate: true, data: ownClient(existing) });
    }
    req.files = undefined; // saved – keep the photos
    return res.status(201).json({ success: true, message: "Request sent for approval", data: ownClient(doc) });
  }

  // Wallet / collected cash: the deduction, the Expense and (wallet) its
  // WalletTransaction commit together in one MongoDB transaction, or none of
  // them do. connection.transaction() resets the documents if MongoDB retries.
  await doc.validate();
  try {
    await Expense.db.transaction(async session => {
      if (fromCash) {
        await takeCollectedCash(req.user._id, amount, session);
        await doc.save({ session });
        return;
      }
      const { tx } = await debitWallet({ userId: req.user._id, userName: displayName(req.user), amount, note: str(body.note), expense: { id: doc._id, payeeName: doc.payee?.name }, by: me(req), session });
      doc.walletTx = tx._id;
      await doc.save({ session });
      tx.expense.refNo = doc.refNo;
      await tx.save({ session });
    });
  } catch (error) {
    // Rolled back: nothing was deducted. A double submit that lost the race
    // returns the request that was saved.
    const existing = await duplicateOf(error);
    if (!existing) throw error;
    removeUploadedFiles(req);
    return res.status(200).json({ success: true, duplicate: true, data: ownClient(existing) });
  }
  req.files = undefined; // committed – the photos belong to the saved expense
  const where = fromCash ? "your collected cash" : "your wallet";
  res.status(201).json({ success: true, message: `${formatRupees(amount)} taken from ${where} · sent for approval`, data: ownClient(doc) });
});

// ─────────────────────────────────────────────────────────────
// POST /categories – add / reuse a main category, or a subcategory under mainCategory
// body: { label } for a main category; { label, mainCategory } for a subcategory
// ─────────────────────────────────────────────────────────────
export const createExpenseCategory = asyncHandler(async (req, res) => {
  const label = str(req.body?.label).replace(/\s+/g, " ");
  const mainCategory = str(req.body?.mainCategory);
  if (label.length < 2 || label.length > 60) throw fieldError({ label: "Enter a category name (2–60 characters)" });
  const labelNormalized = label.toLowerCase();
  const isMainCategory = !mainCategory;
  const option = (key, optionLabel, main, custom) => ({ key: custom ? optionLabel : key, label: optionLabel, ...(main ? { main } : {}), custom, kind: main ? "sub" : "main" });
  const reused = data => res.status(200).json({ success: true, reused: true, data });
  let existing;
  let mainCategoryToStore;
  let duplicateFilter = { kind: "main", labelNormalized };

  if (isMainCategory) {
    const existingStatic = MAIN_CATEGORIES.find(item => item.label.toLowerCase() === labelNormalized || item.key.toLowerCase() === labelNormalized);
    if (existingStatic) return reused(option(existingStatic.key, existingStatic.label, null, false));
    existing = await ExpenseCategory.findOne({ kind: "main", labelNormalized }).lean();
  } else {
    const staticMain = MAIN_CATEGORIES.find(item => item.key === mainCategory || normalize(item.label) === normalize(mainCategory));
    const customMain = staticMain ? null : await ExpenseCategory.findOne(customMainFilter(mainCategory)).lean();
    if (!staticMain && !customMain) throw fieldError({ mainCategory: "Choose a valid main category" });
    const parentKey = staticMain?.key ?? customMain.key;
    const parentLabel = staticMain?.key ?? customMain.label;
    mainCategoryToStore = parentLabel;
    const existingStatic = CATEGORY_LIST.find(item => item.main === parentKey && (item.label.toLowerCase() === labelNormalized || item.key.replace(/_/g, " ").toLowerCase() === labelNormalized));
    if (existingStatic) return reused(option(existingStatic.key, existingStatic.label, parentLabel, false));
    duplicateFilter = { mainCategory: parentKey, labelNormalized, $or: [{ kind: "sub" }, { kind: { $exists: false } }] };
    existing = await ExpenseCategory.findOne(duplicateFilter).lean();
    if (existing) existing.mainCategory = parentLabel;
  }
  if (existing) return reused(option(existing.key, existing.label, existing.mainCategory, true));

  if (!isMainCategory) {
    const existingStaticSub = CATEGORY_LIST.find(item => item.label.toLowerCase() === labelNormalized || item.key.replace(/_/g, " ").toLowerCase() === labelNormalized);
    if (existingStaticSub) return reused(option(existingStaticSub.key, existingStaticSub.label, existingStaticSub.main, false));
    const existingCustomSub = await ExpenseCategory.findOne({ labelNormalized, $or: [{ kind: "sub" }, { kind: { $exists: false } }] }).lean();
    if (existingCustomSub) {
      const parent = MAIN_CATEGORIES.find(item => item.key === existingCustomSub.mainCategory) ??
        await ExpenseCategory.findOne({ kind: "main", key: existingCustomSub.mainCategory }).select("label").lean();
      const parentKey = parent && MAIN_CATEGORY_KEYS.includes(parent.key) ? parent.key : parent?.label ?? existingCustomSub.mainCategory;
      return reused(option(existingCustomSub.key, existingCustomSub.label, parentKey, true));
    }
  }

  const key = label;
  const keyConflict = await ExpenseCategory.findOne({ key }).lean();
  if (keyConflict) throw new ApiError(409, `A category with this name already exists under ${keyConflict.mainCategory ?? "another category"}`);
  try {
    const category = await ExpenseCategory.create({ key, kind: isMainCategory ? "main" : "sub", label, labelNormalized, mainCategory: mainCategoryToStore, createdBy: req.user._id });
    return res.status(201).json({ success: true, data: option(category.key, category.label, category.mainCategory, true) });
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await ExpenseCategory.findOne(duplicateFilter).lean();
      if (duplicate) return reused(option(duplicate.key, duplicate.label, duplicate.mainCategory, true));
      const owner = await ExpenseCategory.findOne({ key }).lean();
      if (owner) throw new ApiError(409, `A category with this name already exists under ${owner.mainCategory ?? "another category"}`);
    }
    throw clientError(error);
  }
});

const MY_QUERY_KEYS = new Set(["page", "limit", "search", "period", "from", "to", "payTo", "status", "mainCategory", "category", "vehicleId",
  "source", "method", "minAmount", "maxAmount", "permissionFrom", "spentFrom", "spentTo", "sort"]);
// Validated server-side sort; _id breaks ties so pages never overlap.
const MY_SORTS = {
  latest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  expenseDate: { expenseAt: -1, createdAt: -1, _id: -1 },
  amountHigh: { amount: -1, createdAt: -1, _id: -1 },
  amountLow: { amount: 1, createdAt: -1, _id: -1 },
};
const amountParam = (value, name) => {
  if (value === undefined || value === "") return undefined;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) throw new ApiError(400, `${name} must be an amount in rupees`);
  return Number(value);
};
/**
 * Supplied buildFilter(): period (createdAt = request date, IST) · payTo · main / sub
 * category · vehicle — always the caller's own records. Website additions:
 * source, payout method, amount range, permission giver and spent date (expenseAt).
 */
async function myFilter(query, userId) {
  const base = { requestedBy: userId };
  const created = periodRange(query);
  if (created) base.createdAt = created;
  const filter = { ...base };
  const and = [];
  if (query.payTo && query.payTo !== "all") {
    if (!PAY_TO.includes(query.payTo)) throw new ApiError(400, "payTo must be self, other or all");
    filter.payTo = query.payTo;
  }
  if (query.mainCategory && query.mainCategory !== "all") {
    const main = query.mainCategory;
    if (MAIN_CATEGORY_KEYS.includes(main)) {
      and.push({ $or: [{ mainCategory: main }, { category: { $in: CATEGORIES.filter(c => CATEGORY_TO_MAIN[c] === main) } }] });
    } else {
      const customMain = await ExpenseCategory.findOne(customMainFilter(main)).lean();
      if (!customMain) throw new ApiError(400, "Unknown mainCategory");
      filter.mainCategory = { $in: [main, customMain.key, customMain.label] };
    }
  }
  if (query.category && query.category !== "all") {
    const category = query.category;
    const custom = CATEGORIES.includes(category) ? null : await ExpenseCategory.findOne(customSubFilter(category)).lean();
    if (!CATEGORIES.includes(category) && !custom) throw new ApiError(400, "Unknown category");
    filter.category = custom ? { $in: [category, custom.key, custom.label] } : category;
  }
  if (query.vehicleId && query.vehicleId !== "all") {
    if (!mongoose.isValidObjectId(query.vehicleId)) throw new ApiError(400, "Invalid vehicleId");
    filter["vehicle.id"] = new mongoose.Types.ObjectId(String(query.vehicleId));
  }
  if (query.source && query.source !== "all") {
    if (!EXPENSE_SOURCES.includes(query.source)) throw new ApiError(400, `source must be one of ${EXPENSE_SOURCES.join(", ")}`);
    // Records from before sources existed are payment requests.
    filter.source = query.source === "request" ? { $in: ["request", null] } : query.source;
  }
  if (query.method && query.method !== "all") {
    if (!PAYOUT_METHODS.includes(query.method)) throw new ApiError(400, `method must be one of ${PAYOUT_METHODS.join(", ")}`);
    filter["payout.method"] = query.method;
  }
  const minAmount = amountParam(query.minAmount, "minAmount"), maxAmount = amountParam(query.maxAmount, "maxAmount");
  if (minAmount !== undefined && maxAmount !== undefined && minAmount > maxAmount) throw new ApiError(400, "minAmount can't be more than maxAmount");
  if (minAmount !== undefined || maxAmount !== undefined) filter.amount = { ...(minAmount !== undefined && { $gte: minAmount }), ...(maxAmount !== undefined && { $lte: maxAmount }) };
  const giver = str(query.permissionFrom);
  if (giver) {
    if (giver.length > 80) throw new ApiError(400, "permissionFrom is too long");
    filter["permissionFrom.name"] = new RegExp(`^${escapeRegex(giver)}$`, "i");
  }
  const spent = spentRange(query);
  // Old records have no expenseAt: their spent date is the request date.
  if (spent) and.push({ $or: [{ expenseAt: spent }, { expenseAt: null, createdAt: spent }] });
  const search = str(query.search);
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    const fields = ["refNo", "note", "subCategory", "category", "categoryLabel", "mainCategory", "mainCategoryLabel", "payee.name", "payout.holderName", "permissionFrom.name", "vehicle.number", "vehicle.name"];
    const vehicleNumber = plain(search);
    and.push({ $or: [
      ...fields.map(field => ({ [field]: regex })),
      // "mh12 ab" finds MH12AB1234
      ...(vehicleNumber.length >= 3 ? [{ "vehicle.number": new RegExp(vehicleNumber.split("").map(escapeRegex).join("[\\s-]*"), "i") }] : []),
    ] });
  }
  if (and.length) filter.$and = and;
  if (query.status && query.status !== "all" && !STATUSES.includes(query.status)) throw new ApiError(400, `status must be one of ${STATUSES.join(", ")}`);
  return { base, filter, status: query.status && query.status !== "all" ? query.status : null };
}

// Exact totals for every matching record, computed in the database: no row
// cap, and no rows loaded into memory. One bucket per (payTo, status).
const totalsGroup = { $group: {
  _id: { payTo: "$payTo", status: "$status" },
  count: { $sum: 1 },
  amount: { $sum: { $ifNull: ["$amount", 0] } },
  approvedAmount: { $sum: { $ifNull: ["$approvedAmount", 0] } },
  transferredAmount: { $sum: { $ifNull: ["$transferredAmount", 0] } },
  cut: { $sum: { $subtract: [{ $ifNull: ["$amount", 0] }, { $ifNull: ["$approvedAmount", { $ifNull: ["$amount", 0] }] }] } },
} };

/** totalsOf() for grouped buckets: the same numbers as the app summary cards. */
function totalsOfGroups(groups) {
  const bucket = () => ({ amount: 0, count: 0 });
  const t = { requested: bucket(), pending: bucket(), approved: bucket(), toTransfer: bucket(), transferred: bucket(), rejected: bucket(), cut: 0 };
  const add = (target, amount, count) => { target.amount = round2(target.amount + amount); target.count += count; };
  for (const g of groups) {
    const status = g._id.status;
    add(t.requested, g.amount, g.count);
    if (status === "requested") add(t.pending, g.amount, g.count);
    if (status === "rejected") add(t.rejected, g.amount, g.count);
    if (status === "approved" || status === "transferred") {
      add(t.approved, g.approvedAmount, g.count);
      t.cut = round2(t.cut + g.cut);
    }
    if (status === "approved") add(t.toTransfer, g.approvedAmount, g.count);
    if (status === "transferred") add(t.transferred, g.transferredAmount, g.count);
  }
  return t;
}

// ─────────────────────────────────────────────────────────────
// GET /my?period&from&to&payTo&status&mainCategory&category&vehicleId&search&page&limit
// summary: every record of the period and payTo, all statuses (search,
//   category, vehicle and status narrow the rows only)
// counts: status chips for the rows' other filters (status itself excluded)
// viewTotals: Myself / To others for the same period (the toggle totals)
// Totals are never capped: they cover every matching record, not one page.
// ─────────────────────────────────────────────────────────────
export const getMyExpenses = asyncHandler(async (req, res) => {
  onlyQuery(req.query, MY_QUERY_KEYS);
  const integer = (key, fallback, maximum) => {
    const value = req.query[key];
    if (value === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(value) || Number(value) > maximum) throw new ApiError(400, `Invalid ${key}`);
    return Number(value);
  };
  const page = integer("page", 1, 100000);
  const limit = integer("limit", 20, 100);
  const sortKey = req.query.sort ?? "latest";
  if (!Object.hasOwn(MY_SORTS, sortKey)) throw new ApiError(400, `sort must be one of ${Object.keys(MY_SORTS).join(", ")}`);
  const { base, filter, status } = await myFilter(req.query, req.user._id);
  const rowsFilter = status ? { ...filter, status } : filter;
  const [periodGroups, filteredGroups, rows, [options = {}]] = await Promise.all([
    Expense.aggregate([{ $match: base }, totalsGroup]),
    Expense.aggregate([{ $match: filter }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Expense.find(rowsFilter).sort(MY_SORTS[sortKey]).skip((page - 1) * limit).limit(limit),
    // Filter choices from the employee's own history (all time).
    Expense.aggregate([{ $match: { requestedBy: req.user._id } }, { $facet: {
      vehicles: [{ $match: { "vehicle.id": { $ne: null } } }, { $sort: { createdAt: -1 } }, { $group: { _id: "$vehicle.id", number: { $first: "$vehicle.number" }, name: { $first: "$vehicle.name" } } }, { $sort: { number: 1 } }, { $limit: 200 }],
      permissionFrom: [{ $match: { "permissionFrom.name": { $type: "string", $ne: "" } } }, { $group: { _id: "$permissionFrom.name" } }, { $sort: { _id: 1 } }, { $limit: 200 }],
    } }]),
  ]);
  const byStatus = Object.fromEntries(filteredGroups.map(g => [g._id, g.count]));
  const counts = { all: filteredGroups.reduce((sum, g) => sum + g.count, 0), ...Object.fromEntries(STATUSES.map(s => [s, byStatus[s] ?? 0])) };
  const total = status ? counts[status] : counts.all;
  const payTo = filter.payTo;
  res.json({
    success: true,
    summary: totalsOfGroups(payTo ? periodGroups.filter(g => g._id.payTo === payTo) : periodGroups),
    counts,
    viewTotals: { self: totalsOfGroups(periodGroups.filter(g => g._id.payTo === "self")), other: totalsOfGroups(periodGroups.filter(g => g._id.payTo === "other")) },
    sort: sortKey,
    filterOptions: {
      vehicles: (options.vehicles ?? []).map(v => ({ id: String(v._id), number: v.number ?? null, name: v.name ?? null })),
      permissionFrom: [...new Set([...PERMISSION_GIVERS, ...(options.permissionFrom ?? []).map(g => g._id)])],
    },
    count: rows.length,
    total,
    page,
    limit,
    hasMore: page * limit < total,
    data: rows.map(ownClient),
  });
});

// ─────────────────────────────────────────────────────────────
// GET /vehicles?search&limit – Maintenance vehicle picker for the request form.
// Same rule as createExpense's findVehicle(): any vehicle not removed, no
// company filter (unified fleet). Only what the picker shows is returned.
// ─────────────────────────────────────────────────────────────
export const getExpenseVehicles = asyncHandler(async (req, res) => {
  onlyQuery(req.query, new Set(["search", "limit"]));
  const raw = req.query.limit;
  if (raw !== undefined && (!/^[1-9]\d*$/.test(raw) || Number(raw) > 50)) throw new ApiError(400, "Invalid limit");
  const limit = raw === undefined ? 20 : Number(raw);
  const search = str(req.query.search);
  if (search.length > 60) throw new ApiError(400, "Search is too long");
  const filter = { isDeleted: { $ne: true } };
  if (search) {
    const regex = new RegExp(escapeRegex(search), "i");
    const number = plain(search);
    filter.$or = [
      { vehicleNumber: regex }, { vehicleName: regex }, { manufacturer: regex }, { model: regex },
      ...(number.length >= 2 ? [{ vehicleNumber: new RegExp(number.split("").map(escapeRegex).join("[\\s-]*"), "i") }] : []),
    ];
  }
  const rows = await Vehicle.find(filter).select("vehicleNumber vehicleName manufacturer model variant").sort({ vehicleNumber: 1, _id: 1 }).limit(limit + 1).lean();
  res.json({
    success: true,
    hasMore: rows.length > limit,
    data: rows.slice(0, limit).map(v => ({ id: String(v._id), number: v.vehicleNumber ?? null, name: vehicleTitle(v) ?? null, manufacturer: v.manufacturer ?? null, model: v.model ?? null })),
  });
});

// ─────────────────────────────────────────────────────────────
// GET /my/payout – last details I used for "Myself" (pre-fill the form).
// The account number stays masked on the website: re-enter it for bank transfers.
// ─────────────────────────────────────────────────────────────
export const getMyLastPayout = asyncHandler(async (req, res) => {
  onlyQuery(req.query, new Set());
  const last = await Expense.findOne({ requestedBy: req.user._id, payTo: "self", "payout.method": { $exists: true } }).sort({ createdAt: -1, _id: -1 });
  if (!last) return res.json({ success: true, data: null });
  const payout = last.toClient({ revealAccount: false }).payout;
  // Own UPI mobile is returned in full so the form can be pre-filled.
  if (payout?.accountNumber) payout.accountNumber = `••••${String(payout.accountNumber).slice(-4)}`;
  res.json({ success: true, data: payout });
});

// ─────────────────────────────────────────────────────────────
// WALLET (read-only on the website: top-up and deduction are finance actions)
// ─────────────────────────────────────────────────────────────
const emptyWallet = (userId, userName) => ({ userId, userName, balance: 0, credited: 0, spent: 0, refunded: 0, deducted: 0, lastTopUp: null, lastTxAt: null });
const txLimit = value => {
  if (value === undefined) return 50;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 200) throw new ApiError(400, "Invalid limit");
  return Number(value);
};

// GET /wallet/me – my balance + lifetime totals; collectedCash = customer cash I can spend
export const getMyWallet = asyncHandler(async (req, res) => {
  onlyQuery(req.query, new Set());
  const [wallet, collectedCash] = await Promise.all([Wallet.findOne({ user: req.user._id }), collectedCashOf(req.user._id)]);
  res.json({ success: true, data: { ...(wallet ? wallet.toClient() : emptyWallet(req.user._id, displayName(req.user))), collectedCash } });
});

// GET /wallet/me/transactions?limit=50&before=<ISO date>&beforeId=<id>&direction=in|out
// My money in / out, newest first. `before` alone keeps the original contract;
// with `beforeId` (nextCursor) records sharing the boundary timestamp are not
// skipped. `direction` filters before pagination: in = topup + refund,
// out = expense + deduct.
const TX_DIRECTIONS = { in: ["topup", "refund"], out: ["expense", "deduct"] };
export const getMyWalletTransactions = asyncHandler(async (req, res) => {
  onlyQuery(req.query, new Set(["limit", "before", "beforeId", "direction"]));
  const limit = txLimit(req.query.limit);
  const filter = { user: req.user._id };
  const { before: rawBefore, beforeId, direction } = req.query;
  if (direction !== undefined) {
    if (!TX_DIRECTIONS[direction]) throw new ApiError(400, "Invalid direction");
    filter.type = { $in: TX_DIRECTIONS[direction] };
  }
  if (beforeId !== undefined && (rawBefore === undefined || !mongoose.isObjectIdOrHexString(beforeId))) throw new ApiError(400, "Invalid beforeId");
  if (rawBefore !== undefined) {
    const before = typeof rawBefore === "string" ? new Date(rawBefore) : new Date(NaN);
    if (Number.isNaN(before.getTime())) throw new ApiError(400, "Invalid before");
    if (beforeId === undefined) filter.createdAt = { $lt: before };
    else filter.$or = [{ createdAt: { $lt: before } }, { createdAt: before, _id: { $lt: new mongoose.Types.ObjectId(beforeId) } }];
  }
  const [wallet, rows, collectedCash] = await Promise.all([
    Wallet.findOne({ user: req.user._id }),
    WalletTransaction.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1),
    collectedCashOf(req.user._id),
  ]);
  const list = rows.slice(0, limit);
  const last = list.at(-1);
  const hasMore = rows.length > limit;
  res.json({
    success: true,
    wallet: { ...(wallet ? wallet.toClient() : emptyWallet(req.user._id, displayName(req.user))), collectedCash },
    count: list.length,
    hasMore,
    nextCursor: hasMore && last?.createdAt ? { before: last.createdAt.toISOString(), beforeId: String(last._id) } : null,
    data: list.map(tx => tx.toClient()),
  });
});
