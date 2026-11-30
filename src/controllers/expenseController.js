// Read-only adaptation of the supplied mobile expenseController.js. Reuses its
// models, category aliases, dates, statuses and recorded monetary fields.
import mongoose from "mongoose";
import Expense, { CATEGORY_LIST, CATEGORY_TO_MAIN, MAIN_CATEGORIES, STATUSES, EXPENSE_SOURCES, PAY_TO, PAYOUT_METHODS, PAYEE_TYPES, TRANSFER_METHODS, mainOf } from "../models/Expense.js";
import ExpenseCategory from "../models/ExpenseCategory.js";
import User from "../models/user.model.js";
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
    canManage: false,
  } });
});

export const getExpenseById = asyncHandler(async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new ApiError(400, "Invalid expense id");
  if (Object.keys(req.query).length) throw new ApiError(400, "Expense details do not accept query parameters");
  const scope = await readScope(req.user);
  const row = await Expense.findOne({ ...scope.match, _id: req.params.id }).select(DETAIL_FIELDS);
  if (!row) throw new ApiError(404, "Expense not found");
  const users = id(row.requestedBy) ? await User.find({ _id: row.requestedBy }).select("fullName role").lean() : [];
  const data = row.toClient({ revealAccount: false });
  const vehicle = row.vehicle;
  data.vehicle = vehicle && (id(vehicle.id) || string(vehicle.number) || string(vehicle.name))
    ? { id: id(vehicle.id), number: string(vehicle.number), name: string(vehicle.name) } : null;
  // Tracking View has no separate permission to reveal payout identifiers.
  // Keep the model/mobile contract intact and mask only this read-only route.
  if (data.payout) {
    const storedMobile = string(data.payout.mobile);
    const mobile = storedMobile?.replace(/\D/g, "");
    data.payout.mobile = mobile && (mobile.length >= 6 || /^[•*xX\s-]+\d{4}$/.test(storedMobile)) ? `••••${mobile.slice(-4)}` : null;
    const account = string(data.payout.accountNumber);
    data.payout.accountNumber = account && /\d{4}$/.test(account) ? `••••${account.slice(-4)}` : null;
  }
  res.json({ success: true, data: {
    ...data,
    requester: requesterOf(row, new Map(users.map(user => [String(user._id), user]))),
    updatedAt: row.updatedAt ?? null,
  } });
});
