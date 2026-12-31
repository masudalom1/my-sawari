import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";
import User from "../models/user.model.js";
import Employee from "../models/employee.model.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { resolveUserPermissions } from "./permissionResolver.js";
import { authCacheGeneration, findBusinessPeople } from "../realtime/authCache.js";
import {
  LEAD_STATUSES, LEAD_SOURCES, LEGACY_LEAD_SOURCES, LEAD_PRIORITIES, CLOSED_LEAD_STATUSES,
  LEAD_RESIDENT_OPTIONS,
  LEAD_FIELD_ALIASES, LEAD_SALES_ROLE, LEAD_MANAGER_ROLES, LEAD_VIEWS,
} from "../../shared/leadManagement.mjs";
import { VERCEL_LEADS_COLLECTION } from "../models/vercelLead.indexes.js";
import { newLeadCondition } from "./leadContacts.service.js";
import { normalizeLeadChoice, normalizeLeadPhone, indiaLeadTime, leadCalendarDays } from "../../shared/leadValidation.mjs";

const TEXT_FIELDS = {
  customerName: 150, vehicleName: 150, conversationSummary: 2000, strategyForClosing: 2000,
  effortsToday: 1000, whatsappMessage: 2000, remarksFeedback: 2000, feedbackBy: 150,
  campaignName: 150, externalContactId: 150,
};
const BOOL_FIELDS = ["whatsappSent", "needsCallAgain", "missedCall", "mondayLead", "longBookingLead", "cabService", "quotationSent"];
const DATE_FIELDS = ["leadDate", "fromDate", "toDate", "nextFollowupDate", "lastContactedDate"];
const CHOICE_FIELDS = ["status", "source", "priority", "residents", "whatsapp", "objections", "nextActionItem", "reasonNotClosedToday", "reasonForDealLoss"];
export const LEAD_EDIT_FIELDS = Object.freeze([
  ...Object.keys(TEXT_FIELDS), ...BOOL_FIELDS, ...DATE_FIELDS, ...CHOICE_FIELDS,
  "vehicleType", "mobileNumber", "leadTime", "leadOwner", "strategyPreparedBy",
  "residentCount", "quotationAmount", "assigned", "detailedConversation",
]);
// One list row, in the shape shared by the list endpoint and live events.
export const LEAD_LIST_FIELDS = Object.freeze("leadId customerName mobileNumber vehicleType vehicleName leadDate leadTime fromDate toDate totalDays residents residency whatsapp source priority status leadOwner nextFollowupDate needsCallAgain missedCall missedCalls lastActivityAt firstContactAt newLeadAt lastIncomingContactAt createdAt updatedAt __v".split(" "));
export const serializeLead = lead => {
  const result = { ...lead, id: String(lead._id), version: lead.__v ?? 0 };
  for (const [alias, field] of Object.entries(LEAD_FIELD_ALIASES)) if (Object.hasOwn(lead, field)) result[alias] = lead[field];
  if (Object.hasOwn(lead, "residents")) {
    result.residents = normalizeLeadChoice("residents", lead.residents) || normalizeLeadChoice("residents", lead.residency);
    if (typeof lead.residents === "number") result.residentCount = lead.residents;
    result.residency = result.residents?.toLowerCase() || null;
  }
  return result;
};

// Accounts whose Employee record reports to this user, directly or through other
// managers. HR records have no business of their own, so accounts are checked.
async function leadTeam(user) {
  let managers = await Employee.distinct("_id", { userId: user._id });
  const seen = new Set(managers.map(String)), accounts = [];
  while (managers.length) {
    const reports = (await Employee.find({ reportingManager: { $in: managers } }).select("_id userId").maxTimeMS(10000).lean()).filter(row => !seen.has(String(row._id)));
    for (const row of reports) { seen.add(String(row._id)); if (row.userId) accounts.push(row.userId); }
    managers = reports.map(row => row._id);
  }
  return accounts.length ? User.distinct("_id", { _id: { $in: accounts }, businessName: user.businessName }) : [];
}

const resolvedAccess = new WeakMap(), ACCESS_MAX_AGE_MS = 60_000;
// The one place that turns the permissions an Admin configured into lead access.
// REST, live events, notifications and provider sync all use it. Nothing here
// depends on a role name.
export async function leadAccess(user) {
  if (!user?._id) throw new ApiError(401, "Authentication required.");
  if (!user.businessName?.trim()) throw new ApiError(403, "Lead access is not configured for this account.");
  const generation = authCacheGeneration(), known = resolvedAccess.get(user);
  if (known?.generation === generation && Date.now() - known.at < ACCESS_MAX_AGE_MS) return known.access;
  const { effectivePermissions } = await resolveUserPermissions(user);
  const can = action => effectivePermissions[PERMISSIONS.leads[action]] === true, view = can("view");
  const access = { view, create: can("create"), edit: can("edit"), assign: can("assign"), sync: can("sync"),
    all: view && can("viewAll"), unassigned: view && can("viewUnassigned"),
    owners: [user._id, ...(view && !can("viewAll") && can("viewTeam") ? await leadTeam(user) : [])] };
  resolvedAccess.set(user, { generation, at: Date.now(), access });
  return access;
}
export const canSeeLead = (access, lead) => access.all || (lead.leadOwner == null ? access.unassigned
  : access.owners.some(owner => String(owner) === String(lead.leadOwner)));

export function objectId(value, label = "lead ID") {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) throw new ApiError(400, "Invalid " + label + ".");
  return new mongoose.Types.ObjectId(value);
}
export function boundedText(value, field, max, required = false) {
  if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) {
    throw new ApiError(400, field + " must be " + (required ? "non-empty " : "") + "text, up to " + max + " characters.");
  }
  return value.trim();
}
export function parseLeadDate(value, field) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    throw new ApiError(400, "Invalid " + field + ". Use an ISO date with a timezone for times.");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new ApiError(400, "Invalid " + field + ".");
  }
  return date;
}
export function leadInputAliases(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "Invalid lead details.");
  const result = { ...body };
  for (const [alias, field] of Object.entries(LEAD_FIELD_ALIASES)) {
    if (!Object.hasOwn(result, alias)) continue;
    if (Object.hasOwn(result, field) && JSON.stringify(result[field]) !== JSON.stringify(result[alias])) throw new ApiError(400, "Conflicting values for " + alias + ".");
    result[field] = result[alias]; delete result[alias];
  }
  if (Object.hasOwn(result, "residency")) {
    const residents = normalizeLeadChoice("residents", result.residency);
    if (Object.hasOwn(result, "residents") && normalizeLeadChoice("residents", result.residents) !== residents) throw new ApiError(400, "Conflicting resident types.");
    result.residents = residents; delete result.residency;
  }
  return result;
}
const businessPeople = businessName => findBusinessPeople(businessName, () => User.find({ businessName }).select("fullName").lean());
const businessLeads = async user => ({ company: { $in: (await businessPeople(user.businessName)).map(person => person._id) }, isDeleted: false });
// Names for stored references, limited to the business like the leads themselves.
export async function leadPeople(businessName) {
  const people = new Map((await businessPeople(businessName)).map(person => [String(person._id), person]));
  return id => { const person = id && people.get(String(id)); return person ? { _id: person._id, fullName: person.fullName } : null; };
}
// Names by ID. People outside the business, such as a moved colleague, are looked up.
export async function personNames(businessName, ids, session = null) {
  const wanted = [...new Set(ids.filter(Boolean).map(String))];
  if (!wanted.length) return new Map();
  const known = await leadPeople(businessName), names = new Map(), missing = [];
  for (const id of wanted) { const person = known(id); if (person) names.set(id, person.fullName); else missing.push(id); }
  if (missing.length) for (const person of await User.find({ _id: { $in: missing } }).select("fullName").session(session).lean()) names.set(String(person._id), person.fullName);
  return names;
}
export async function leadManagementScope(user) {
  // Without a business leadAccess refuses, so nothing is looked up.
  const [access, scope] = await Promise.all([leadAccess(user), user?.businessName?.trim() ? businessLeads(user) : null]);
  if (access.all) return scope;
  return { ...scope, $and: [{ leadOwner: { $in: access.unassigned ? [...access.owners, null] : access.owners } }] };
}
// Booking a vehicle can continue an open enquiry. That is a booking rule, so it
// does not depend on Lead Management permissions.
export async function bookingEnquiryScope(user) {
  if (!user?._id) throw new ApiError(401, "Authentication required.");
  if (!user.businessName?.trim()) throw new ApiError(403, "Lead access is not configured for this account.");
  return { ...await businessLeads(user), ...(LEAD_MANAGER_ROLES.includes(user.role) ? {} : { $and: [{ leadOwner: user._id }] }) };
}
export function activeLeadExecutives(user) {
  return User.find({ businessName: user.businessName, role: LEAD_SALES_ROLE, accountStatus: "ACTIVE", deletedAt: null })
    .select("_id fullName").sort({ fullName: 1, _id: 1 }).maxTimeMS(10000).lean();
}
export async function validateLeadInput(input, { current = null, scope, ingestion = false, now = new Date() } = {}) {
  const body = leadInputAliases(input);
  const allowed = new Set([...LEAD_EDIT_FIELDS.filter(field => field !== "externalContactId"), ...(current ? ["version"] : []),
    ...(ingestion ? ["externalContactId", "externalLeadId", "eventTime"] : [])]);
  if (Object.keys(body).some(key => !allowed.has(key))) throw new ApiError(400, "Unsupported lead field.");
  // `scope` is the acting user; direct callers without a role are not restricted.
  const access = scope?.role && (!current || body.leadOwner !== undefined) ? await leadAccess(scope) : null;
  if (!current && access && (body.leadOwner == null || body.leadOwner === "") && (!access.assign || !canSeeLead(access, {}))) {
    if (scope.role === LEAD_SALES_ROLE) body.leadOwner = String(scope._id);
    else if (!canSeeLead(access, {})) throw new ApiError(403, "You can see assigned leads only, so you cannot add an unassigned lead. Ask an Admin for wider lead access.");
  }
  const update = {};
  for (const field of LEAD_EDIT_FIELDS) {
    if (body[field] === undefined) continue;
    const value = body[field];
    if (TEXT_FIELDS[field]) update[field] = value == null || value === "" ? null : boundedText(value, field, TEXT_FIELDS[field]) || null;
    else if (BOOL_FIELDS.includes(field)) {
      if (value !== null && typeof value !== "boolean") throw new ApiError(400, field + " must be true, false or null.");
      update[field] = value;
    } else if (DATE_FIELDS.includes(field)) update[field] = parseLeadDate(value, field);
    else if (CHOICE_FIELDS.includes(field)) {
      if (value !== null && typeof value !== "string") throw new ApiError(400, "Invalid " + field + ".");
      update[field] = normalizeLeadChoice(field, value);
      if (field === "source" && (!update[field] || !LEAD_SOURCES.includes(update[field]) && current?.source !== update[field])) throw new ApiError(400, "Select a valid lead source.");
    } else if (field === "mobileNumber") {
      update[field] = normalizeLeadPhone(value);
      if (!update[field]) throw new ApiError(400, "A valid phone number is required.");
    } else if (field === "vehicleType") {
      if (value !== null && !["", "unknown", "car", "bike"].includes(value)) throw new ApiError(400, "Invalid vehicle type.");
      update[field] = ["", "unknown"].includes(value) ? null : value;
    } else if (field === "leadTime") {
      if (value !== null && (typeof value !== "string" || value !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))) throw new ApiError(400, "Invalid lead time.");
      update[field] = value || null;
    } else if (["leadOwner", "strategyPreparedBy"].includes(field)) {
      update[field] = value === null || value === "" ? null : objectId(value, "Sales Executive");
      if (field === "leadOwner" && access && !access.assign) {
        const before = String(current?.leadOwner || ""), after = String(update[field] || "");
        // Without Assign: keep the owner, or take a lead that nobody owns.
        const allowed = current ? after === before || !before && after === String(scope._id) : !after || after === String(scope._id);
        if (!allowed) throw new ApiError(403, "You do not have permission to assign leads to another executive or leave them unassigned.");
      }
      if (update[field] && String(current?.[field] || "") !== String(update[field])) {
        if (!scope?.businessName || !await User.exists({ _id: update[field], businessName: scope.businessName,
          accountStatus: "ACTIVE", deletedAt: null, role: LEAD_SALES_ROLE })) throw new ApiError(400, "Select an active Sales Executive from your business.");
      }
    } else if (field === "assigned") {
      if (value !== null) throw new ApiError(400, "assigned has no confirmed meaning; leave it null.");
      update[field] = null;
    } else if (field === "detailedConversation") {
      const message = value == null || value === "" ? null : boundedText(value, field, 2000) || null;
      if (message) update[field] = [{ message, addedBy: scope._id, createdAt: now }];
    } else {
      if (value === null || value === "") { update[field] = null; continue; }
      if (typeof value !== "number" || !Number.isFinite(value) || value < (field === "residentCount" ? 1 : 0) ||
          value > (field === "residentCount" ? 1000 : 100000000) || field === "residentCount" && !Number.isInteger(value)) throw new ApiError(400, "Invalid " + field + ".");
      update[field] = value;
    }
  }
  if (!current && (!update.mobileNumber || !update.source)) throw new ApiError(400, "Phone number and source are required.");
  if (ingestion) {
    if (!body.eventTime || !String(body.eventTime).includes("T")) throw new ApiError(400, "Provider eventTime with a timezone is required.");
    update.leadDate = parseLeadDate(body.eventTime, "provider event time");
    update.leadTime = indiaLeadTime(update.leadDate);
  } else if (!current) {
    update.leadDate ??= now;
    update.leadTime ??= indiaLeadTime(now);
  }
  const next = { ...(current || {}), ...update };
  if (current?.externalLeadId && update.source && update.source !== current.source) throw new ApiError(400, "The source of an ingested lead cannot be changed.");
  try { if (!current || "fromDate" in update || "toDate" in update) update.totalDays = leadCalendarDays(next.fromDate, next.toDate); }
  catch (error) { throw new ApiError(400, error.message); }
  if ("residents" in update) update.residency = update.residents?.toLowerCase() || null;
  if ("whatsapp" in update) update.whatsappSent = update.whatsapp === "Yes" ? true : update.whatsapp === "No" ? false : null;
  else if ("whatsappSent" in update) update.whatsapp = update.whatsappSent == null ? null : update.whatsappSent ? "Yes" : "No";
  if (CLOSED_LEAD_STATUSES.includes(next.status)) { update.nextFollowupDate = null; update.needsCallAgain = false; update.missedCall = false; }
  if (update.whatsappSent && !current?.whatsappSentAt) update.whatsappSentAt = now;
  if (update.quotationSent && !current?.quotationSentAt) update.quotationSentAt = now;
  if (update.status === "Booking confirmed" && !current?.bookingConfirmedAt) update.bookingConfirmedAt = now;
  return update;
}
export function leadVersion(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new ApiError(400, "A valid lead version is required. Reload the lead.");
  return value;
}
export function positiveInteger(value, fallback, max, label = "pagination") {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value) || Number(value) < 1 || Number(value) > max) {
    throw new ApiError(400, label === "pagination" ? "Invalid pagination." : `Invalid ${label}. Use an integer between 1 and ${max}.`);
  }
  return Number(value);
}
const LIST_QUERY_FIELDS = new Set([
  "page", "limit", "q", "customerName", "phoneNumber", "source", "status", "priority", "leadOwner", "residents",
  "missedCall", "needToCallAgain", "unassigned", "followUpDate", "followUpFrom", "followUpTo", "createdFrom", "createdTo",
  "vehicleType", "view", "from", "to", "sort",
]);
export const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const phoneSearch = value => /^[+\d\s().-]+$/.test(value) && /\d/.test(value)
  ? normalizeLeadPhone(value) || value.replace(/\D/g, "") : value;
function filterBoolean(value, label) {
  if (!["true", "false"].includes(value)) throw new ApiError(400, "Invalid " + label + " filter. Use true or false.");
  return value === "true";
}
export function indiaLeadDay(now = new Date()) {
  const day = new Date(now.getTime() + 19800000).toISOString().slice(0, 10);
  const start = new Date(day + "T00:00:00+05:30");
  return { start, end: new Date(start.getTime() + 86400000) };
}
function dateOnly(value, label) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400, "Invalid " + label + ". Use YYYY-MM-DD.");
  parseLeadDate(value, label);
  return parseLeadDate(value + "T00:00:00+05:30", label);
}
function dateRange(from, to, label) {
  const range = {};
  if (from) range.$gte = dateOnly(from, label);
  if (to) range.$lt = new Date(dateOnly(to, label).getTime() + 86400000);
  if (from && to && from > to) throw new ApiError(400, "Invalid " + label + " range.");
  return range;
}
export function missedLeadCondition() {
  // Old leads recorded only a counter. An explicit current result takes precedence.
  return { status: { $nin: CLOSED_LEAD_STATUSES }, $or: [{ missedCall: true }, { missedCall: null, missedCalls: { $gt: 0 } }] };
}
// Leads that never contacted us, such as ones staff just added, take their place
// by the time they were added.
export const LEAD_CONTACT_ORDER = Object.freeze({ $ifNull: ["$lastIncomingContactAt", "$createdAt"] });
// The first `count` leads in that order, and at most as many others. Each half is
// read in index order, so a page does not sort every lead of the business.
export const latestContactRows = (filter, count) => {
  const half = (condition, order) => [{ $match: { ...filter, lastIncomingContactAt: condition } }, { $sort: order }, { $limit: count },
    { $set: { __contactOrder: LEAD_CONTACT_ORDER } }];
  return [...half({ $ne: null }, { lastIncomingContactAt: -1, createdAt: -1, _id: -1 }),
    { $unionWith: { coll: VERCEL_LEADS_COLLECTION, pipeline: half(null, { createdAt: -1, _id: -1 }) } }];
};
// Every lead index starts with the company, so MongoDB tries each of them before
// it answers, which can take far longer than the read itself. Naming the right one
// skips that. Only an index this database really has is named; until that is
// known, MongoDB chooses.
const LIST_INDEX = "lead_management_list", SEARCH_KEYS = new Set(["company", "isDeleted", "$or", "customerName", "mobileNumber"]);
let listIndex = { at: 0, ready: false };
export function listHint() {
  if (Date.now() - listIndex.at > 600_000) {
    listIndex.at = Date.now(); // Checked in the background; no request waits for it.
    mongoose.connection.db.collection(VERCEL_LEADS_COLLECTION).indexExists(LIST_INDEX)
      .then(ready => { listIndex.ready = ready; }, () => { listIndex = { at: 0, ready: false }; });
  }
  return listIndex.ready ? LIST_INDEX : null;
}
// A text search over a whole business reads every lead whichever index is used.
// Narrower searches are left to MongoDB, which may know a better index.
export function searchHint(filter) {
  const keys = Object.keys(filter);
  return keys.some(key => ["$or", "customerName", "mobileNumber"].includes(key)) && keys.every(key => SEARCH_KEYS.has(key)) ? listHint() : null;
}
// Runs `read` with that hint, and again without it if the index has just gone.
export async function readWithHint(hint, read) {
  if (!hint) return read({});
  try { return await read({ hint }); }
  catch (error) {
    if (!/\bhint\b/i.test(error?.message || "")) throw error;
    listIndex = { at: 0, ready: false };
    return read({});
  }
}
export function leadListSort(value = "newest") {
  if (value === "followup" || value === "followup_desc") return { nextFollowupDate: value === "followup" ? 1 : -1, _id: -1 };
  // When the record was added here, unlike the enquiry's own (possibly older) date.
  if (value === "created") return { createdAt: -1, _id: -1 };
  // Whoever contacted us last. See LEAD_CONTACT_ORDER.
  if (value === "contact") return { __contactOrder: -1, createdAt: -1, _id: -1 };
  if (!["newest", "oldest"].includes(value)) throw new ApiError(400, "Invalid lead sort.");
  const direction = value === "oldest" ? 1 : -1;
  return { leadDate: direction, leadTime: direction, _id: direction };
}
export function leadListFilter(query, base, now = new Date(), user = null) {
  for (const [key, value] of Object.entries(query)) {
    if (!LIST_QUERY_FIELDS.has(key) || typeof value !== "string" || value.length > 200) throw new ApiError(400, "Invalid lead query parameter: " + key + ".");
  }
  const filter = { ...base, ...(base.$and ? { $and: [...base.$and] } : {}) };
  const and = condition => { (filter.$and ??= []).push(condition); };
  for (const [key, options] of Object.entries({ status: LEAD_STATUSES, source: [...LEAD_SOURCES, ...LEGACY_LEAD_SOURCES], priority: LEAD_PRIORITIES, residents: LEAD_RESIDENT_OPTIONS })) {
    if (query[key] && query[key] !== "all") {
      const value = normalizeLeadChoice(key, query[key]);
      if (!options.includes(value)) throw new ApiError(400, "Invalid " + key + " filter.");
      filter[key] = value;
    }
  }
  if (query.vehicleType && query.vehicleType !== "all") {
    if (!["car", "bike", "unknown"].includes(query.vehicleType)) throw new ApiError(400, "Invalid vehicle type filter.");
    filter.vehicleType = query.vehicleType === "unknown" ? null : query.vehicleType;
  }
  if (query.leadOwner && query.leadOwner !== "all") and({ leadOwner: query.leadOwner === "unassigned" ? null : objectId(query.leadOwner, "Sales Executive") });
  if (query.unassigned && query.unassigned !== "all") and({ leadOwner: filterBoolean(query.unassigned, "unassigned") ? null : { $ne: null } });
  if (query.customerName) filter.customerName = { $regex: escapeRegex(boundedText(query.customerName, "Customer name", 100)), $options: "i" };
  if (query.phoneNumber) filter.mobileNumber = { $regex: escapeRegex(phoneSearch(boundedText(query.phoneNumber, "Phone number", 50))) };
  if (query.q) {
    const q = boundedText(query.q, "Search", 100);
    filter.$or = ["leadId", "customerName", "mobileNumber", "vehicleName"].map(key => ({ [key]: { $regex: escapeRegex(key === "mobileNumber" ? phoneSearch(q) : q), $options: "i" } }));
  }
  if (query.missedCall && query.missedCall !== "all") and(filterBoolean(query.missedCall, "missed call") ? missedLeadCondition() : { missedCall: false });
  if (query.needToCallAgain && query.needToCallAgain !== "all") filter.needsCallAgain = filterBoolean(query.needToCallAgain, "need to call again");
  if (query.followUpDate && (query.followUpFrom || query.followUpTo)) throw new ApiError(400, "Use a follow-up date or a follow-up range, not both.");
  if (query.followUpDate || query.followUpFrom || query.followUpTo) {
    and({ nextFollowupDate: dateRange(query.followUpDate || query.followUpFrom, query.followUpDate || query.followUpTo, "follow-up date") });
  }
  if (query.createdFrom || query.createdTo) filter.createdAt = dateRange(query.createdFrom, query.createdTo, "creation date");
  const view = query.view || "all";
  if (!LEAD_VIEWS.some(([key]) => key === view)) throw new ApiError(400, "Invalid lead view.");
  if (view === "today") { const { start, end } = indiaLeadDay(now); and({ createdAt: { $gte: start, $lt: end } }); }
  // Without dates: today's New Leads. With dates: the New Leads of those days.
  if (view === "new") {
    const { start, end } = indiaLeadDay(now);
    and(newLeadCondition(query.from || query.to ? dateRange(query.from, query.to, "lead date") : { $gte: start, $lt: end }));
  }
  if (view === "mine") {
    if (!user?._id) throw new ApiError(401, "Authentication required for My Leads.");
    and({ leadOwner: user._id });
  }
  if (view === "unassigned") and({ leadOwner: null });
  if (view === "booked") and({ status: "Booking confirmed" });
  if (view === "lost") and({ status: "Deal lost" });
  if (["due", "overdue", "pending", "call_again"].includes(view)) and({ status: { $nin: CLOSED_LEAD_STATUSES } });
  if (["due", "overdue", "pending"].includes(view)) {
    const { start, end } = indiaLeadDay(now);
    filter.nextFollowupDate = view === "overdue" ? { $lt: start, $ne: null }
      : view === "pending" ? { $ne: null } : { $gte: start, $lt: end };
  }
  if (view === "missed") and(missedLeadCondition());
  if (view === "call_again") filter.needsCallAgain = true;
  if (view !== "new" && (query.from || query.to)) {
    filter.leadDate = dateRange(query.from, query.to, "lead date");
  }
  return filter;
}
