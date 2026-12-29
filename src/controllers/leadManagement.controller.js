import mongoose from "mongoose";
import VercelLead from "../models/vercelLead.model.js";
import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { ingestLead } from "../integrations/lead-ingestion.service.js";
import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";
import { normalizeLeadChoice } from "../../shared/leadValidation.mjs";
import {
  boundedText, objectId, leadManagementScope, validateLeadInput, leadVersion,
  positiveInteger, leadListFilter, parseLeadDate, LEAD_EDIT_FIELDS, leadInputAliases,
  activeLeadExecutives, leadListSort, LEAD_CONTACT_ORDER, latestContactRows, indiaLeadDay, LEAD_LIST_FIELDS, serializeLead as serialize,
} from "../services/leadManagement.service.js";
import { leadMarkers, listNotifications, markAllRead, markLeadRead, unreadCounts } from "../services/leadNotifications.service.js";
import User from "../models/user.model.js";
import { announceRead } from "../realtime/leadEvents.js";

const LIST_PROJECTION = Object.fromEntries(LEAD_LIST_FIELDS.map(field => [field, 1]));
const DETAIL_FIELDS = [...LEAD_EDIT_FIELDS.filter(field => field !== "detailedConversation"), "residency", "leadId", "externalLeadId", "totalDays", "missedCalls", "lastFollowupDate", "lastActivityAt", "createdBy", "updatedBy", "createdAt", "updatedAt", "__v"].join(" ");
const stale = () => new ApiError(409, "This lead changed while you were editing. Reload it before saving.");
// Optional stored references are read defensively, without repairing documents
// during GET. Legacy free text must never become a User._id population query.
const userReference = value => mongoose.isObjectIdOrHexString(value) ? value : null;
async function findLead(req, scope) {
  const lead = await VercelLead.findOne({ ...scope, _id: objectId(req.params.id) }).select("-notes -detailedConversation -booking").lean();
  if (!lead) throw new ApiError(404, "Lead not found.");
  return lead;
}

export const getManagedLeads = asyncHandler(async (req, res) => {
  const scope = await leadManagementScope(req.user);
  const page = positiveInteger(req.query.page, 1, 100000);
  const limit = positiveInteger(req.query.limit, 25, 100);
  const filter = leadListFilter(req.query, scope, new Date(), req.user);
  const order = leadListSort(req.query.sort);
  const chronological = Object.hasOwn(order, "leadDate"), byContact = Object.hasOwn(order, "__contactOrder");
  const sort = Object.fromEntries(Object.entries(order).map(([field, direction]) => [
    chronological && field === "leadDate" ? "__leadSortDate" : chronological && field === "leadTime" ? "__leadSortTime" : field, direction,
  ]));
  // Manual forms store a calendar date; providers store the full event instant.
  // Compare their IST calendar date and recorded clock time before pagination.
  const pipeline = [
    ...(byContact ? latestContactRows(filter, page * limit) : [{ $match: filter }]), { $project: { ...LIST_PROJECTION, ...(byContact ? { __contactOrder: 1 } : {}),
      __own: { $and: [{ $eq: ["$createdBy", req.user._id] }, { $ne: [{ $type: "$externalLeadId" }, "string"] }] } } },
    ...(chronological ? [{ $set: {
      __leadSortDate: { $dateToString: { format: "%Y-%m-%d", date: "$leadDate", timezone: "Asia/Kolkata", onNull: "" } },
      __leadSortTime: { $cond: [{ $ne: [{ $ifNull: ["$leadTime", ""] }, ""] }, "$leadTime",
        { $dateToString: { format: "%H:%M", date: "$leadDate", timezone: "Asia/Kolkata", onNull: "" } }] },
    } }] : []),
    { $sort: sort }, { $skip: (page - 1) * limit }, { $limit: limit },
    ...(chronological ? [{ $unset: ["__leadSortDate", "__leadSortTime"] }] : []),
    ...(byContact ? [{ $unset: "__contactOrder" }] : []),
  ];
  const [rows, total] = await Promise.all([
    VercelLead.aggregate(pipeline).allowDiskUse(true).option({ maxTimeMS: 10000 }),
    VercelLead.countDocuments(filter).maxTimeMS(10000),
  ]);
  for (const row of rows) row.leadOwner = userReference(row.leadOwner);
  const visibleRows = await VercelLead.populate(rows, { path: "leadOwner", select: "fullName", match: { businessName: req.user.businessName } });
  res.set("Cache-Control", "no-store");
  const markers = await leadMarkers(req.user, rows);
  res.json({ success: true, data: visibleRows.map(({ __own, ...row }) => ({ ...serialize(row), ...markers.get(String(row._id)) })), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
});

const EXPORT_COLUMNS = [["Lead ID", "leadId"], ["Date", "leadDate"], ["Time", "leadTime"], ["Customer", "customerName"], ["Phone", "mobileNumber"], ["Source", "source"],
  ["Status", "status"], ["Priority", "priority"], ["Lead owner", "leadOwner"], ["Vehicle type", "vehicleType"], ["Vehicle", "vehicleName"], ["From", "fromDate"], ["To", "toDate"],
  ["Next follow-up", "nextFollowupDate"], ["Missed call", "missedCall"], ["Added", "createdAt"]];
const indiaStamp = (value, time) => new Date(value.getTime() + 19800000).toISOString().slice(0, time ? 16 : 10).replace("T", " ");
const csvCell = value => {
  let text = value == null ? "" : value === true ? "Yes" : value === false ? "No" : String(value);
  // Customer text must never run as a spreadsheet formula. Phone numbers keep their "+".
  if (/^[=+\-@\t\r]/.test(text) && !/^\+\d+$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
// The same scope, filters and search as the list, without pagination.
export const exportManagedLeads = asyncHandler(async (req, res) => {
  const { sort, page: _page, limit: _limit, ...query } = req.query;
  const filter = leadListFilter(query, await leadManagementScope(req.user), new Date(), req.user), order = leadListSort(sort);
  const names = new Map((await User.find({ businessName: req.user.businessName }).select("fullName").lean()).map(user => [String(user._id), user.fullName]));
  const rows = VercelLead.collection.aggregate([{ $match: filter },
    { $project: { ...Object.fromEntries(EXPORT_COLUMNS.map(([, field]) => [field, 1])), __contactOrder: LEAD_CONTACT_ORDER } }, { $sort: order }], { maxTimeMS: 60000, allowDiskUse: true });
  try {
    let first = await rows.next(); // A failed query is still a normal error response.
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="leads-${indiaStamp(new Date())}.csv"`, "Cache-Control": "no-store" });
    res.write("\uFEFF" + EXPORT_COLUMNS.map(([label]) => label).join(",") + "\r\n");
    for (let row = first; row && !res.destroyed; row = await rows.next()) {
      const line = EXPORT_COLUMNS.map(([, field]) => csvCell(field === "leadOwner" ? names.get(String(row.leadOwner)) || ""
        : row[field] instanceof Date ? indiaStamp(row[field], ["createdAt", "nextFollowupDate"].includes(field)) : row[field])).join(",") + "\r\n";
      if (!res.write(line)) await new Promise(resolve => { res.once("drain", resolve); res.once("close", resolve); });
    }
    res.end();
  } catch (error) {
    if (!res.headersSent) throw error;
    res.destroy(error); // An incomplete file must not look complete.
  } finally { await rows.close(); }
});

// Archives the lead: it leaves every list and count, and the record is kept.
export const deleteManagedLead = asyncHandler(async (req, res) => {
  const version = leadVersion(req.body?.version), scope = await leadManagementScope(req.user), current = await findLead(req, scope);
  if (version !== (current.__v ?? 0)) throw stale();
  const lead = await VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { isDeleted: true, updatedBy: req.user._id, lastActivityAt: new Date() }, $inc: { __v: 1 },
    $push: { notes: { type: "system", message: "Lead deleted.", addedBy: req.user._id, statusAfterContact: current.status || "" } },
  }, { returnDocument: "after", runValidators: true }).select("_id").lean();
  if (!lead) throw stale();
  res.json({ success: true, message: "Lead deleted." });
});

export const getLeadNotifications = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).some(key => key !== "limit")) throw new ApiError(400, "Invalid notification query parameter.");
  const limit = positiveInteger(req.query.limit, 30, 50, "limit");
  res.json({ success: true, ...await listNotifications(req.user, await leadManagementScope(req.user), limit) });
});

// Read state is personal, so viewing leads is enough to change it.
export const markLeadNotificationsRead = asyncHandler(async (req, res) => {
  const body = req.body, keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length !== 1 || !["lead", "all"].includes(keys[0]) || keys[0] === "all" && body.all !== true) throw new ApiError(400, "Choose one lead or all notifications.");
  const scope = await leadManagementScope(req.user), lead = keys[0] === "lead" ? objectId(body.lead) : null;
  if (lead) {
    if (!await VercelLead.exists({ ...scope, _id: lead })) throw new ApiError(404, "Lead not found.");
    await markLeadRead(req.user, lead);
  } else await markAllRead(req.user);
  const unread = await unreadCounts(req.user, scope), id = lead && String(lead);
  announceRead(req.user._id, id, unread);
  res.json({ success: true, lead: id, unread });
});

export const getLeadManagementOptions = asyncHandler(async (req, res) => {
  await leadManagementScope(req.user);
  const staff = await activeLeadExecutives(req.user);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: { salesExecutives: staff } });
});

export const getLeadSalesExecutives = asyncHandler(async (req, res) => {
  await leadManagementScope(req.user);
  const staff = await activeLeadExecutives(req.user);
  res.json({ success: true, data: staff.map(user => ({ id: String(user._id), displayName: user.fullName })) });
});

export const getManagedLeadStats = asyncHandler(async (req, res) => {
  const scope = await leadManagementScope(req.user);
  const now = new Date();
  const filter = leadListFilter(req.query, scope, now, req.user);
  positiveInteger(req.query.page, 1, 100000);
  positiveInteger(req.query.limit, 25, 100);
  leadListSort(req.query.sort);
  const { start, end } = indiaLeadDay(now);
  const active = { $not: [{ $in: ["$status", CLOSED_LEAD_STATUSES] }] };
  const pending = { $and: [
    active,
    { $ne: [{ $ifNull: ["$nextFollowupDate", null] }, null] },
  ] };
  const countIf = condition => ({ $sum: { $cond: [condition, 1, 0] } });
  // The New Leads tab keeps the other filters, so its badge must apply them too.
  const newLeads = VercelLead.countDocuments(leadListFilter({ ...req.query, view: "new" }, scope, now, req.user)).maxTimeMS(10000);
  const [[stats], newCount] = await Promise.all([VercelLead.aggregate([
    { $match: filter },
    { $group: {
      _id: null, totalLeads: { $sum: 1 },
      todaysLeads: countIf({ $and: [{ $gte: ["$createdAt", start] }, { $lt: ["$createdAt", end] }] }),
      bookingConfirmed: countIf({ $eq: ["$status", "Booking confirmed"] }),
      pendingFollowUps: countIf(pending),
      overdueFollowUps: countIf({ $and: [pending, { $lt: ["$nextFollowupDate", start] }] }),
      missedCalls: countIf({ $and: [active, { $or: [
        { $eq: ["$missedCall", true] },
        { $and: [{ $eq: [{ $ifNull: ["$missedCall", null] }, null] }, { $gt: ["$missedCalls", 0] }] },
      ] }] }),
      dealLost: countIf({ $eq: ["$status", "Deal lost"] }),
    } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: 10000 }), newLeads]);
  res.json({ success: true, data: { ...(stats || { totalLeads: 0, todaysLeads: 0, bookingConfirmed: 0,
    pendingFollowUps: 0, overdueFollowUps: 0, missedCalls: 0, dealLost: 0 }), newLeads: newCount } });
});

export const getManagedLead = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).some(key => key !== "historyPage")) throw new ApiError(400, "Invalid lead detail query parameter. Only historyPage is supported.");
  const page = positiveInteger(req.query.historyPage, 1, 100000, "historyPage");
  const id = objectId(req.params.id);
  const scope = await leadManagementScope(req.user);
  const lead = await VercelLead.findOne({ ...scope, _id: id }).select(DETAIL_FIELDS).lean();
  if (!lead) throw new ApiError(404, "Lead not found.");
  const history = await VercelLead.aggregate([
    { $match: { _id: lead._id, ...scope } },
    { $project: { notes: { $slice: [{ $reverseArray: { $ifNull: ["$notes", []] } }, (page - 1) * 20, 20] }, count: { $size: { $ifNull: ["$notes", []] } },
      legacyConversation: { $cond: [{ $isArray: "$detailedConversation" }, { $slice: ["$detailedConversation", -20] }, []] } } },
  ]);
  const notes = history[0]?.notes || [];
  for (const note of notes) for (const path of ["addedBy", "leadOwnerBefore", "leadOwnerAfter"]) note[path] = userReference(note[path]);
  await VercelLead.populate(notes, ["addedBy", "leadOwnerBefore", "leadOwnerAfter"].map(path => ({
    path, model: "User", select: "fullName", match: { businessName: req.user.businessName },
  })));
  // Keep reference IDs stable while supplying historical names to the editor.
  // Inactive executives stay visible here, but never in new-assignment options.
  lead.leadOwner = userReference(lead.leadOwner);
  lead.strategyPreparedBy = userReference(lead.strategyPreparedBy);
  const people = { leadOwner: lead.leadOwner, strategyPreparedBy: lead.strategyPreparedBy, createdBy: userReference(lead.createdBy), updatedBy: userReference(lead.updatedBy) };
  await VercelLead.populate(people, Object.keys(people).map(path => ({
    path, select: "fullName", match: { businessName: req.user.businessName },
  })));
  const eventFilter = { lead: lead._id, businessName: req.user.businessName, kind: "event", status: "processed" };
  const [integrationActivity, eventCount] = await Promise.all([
    LeadEvent.find(eventFilter).select("provider source eventType eventTimestamp message customerName callStatus callDuration isMissedCall")
      .sort({ eventTimestamp: -1, _id: -1 }).skip((page - 1) * 20).limit(20).lean(),
    LeadEvent.countDocuments(eventFilter),
  ]);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: { ...serialize(lead), leadOwnerName: people.leadOwner?.fullName || null, strategyPreparedByName: people.strategyPreparedBy?.fullName || null,
    createdByName: people.createdBy?.fullName || null, updatedByName: people.updatedBy?.fullName || null, notes, integrationActivity, detailedConversation: history[0]?.legacyConversation || [], legacyConversation: history[0]?.legacyConversation || [], history: { page, pages: Math.max(1, Math.ceil((history[0]?.count || 0) / 20), Math.ceil(eventCount / 20)), total: (history[0]?.count || 0) + eventCount } } });
});

export const createManagedLead = asyncHandler(async (req, res) => {
  await leadManagementScope(req.user);
  const fields = await validateLeadInput(req.body, { scope: req.user });
  const lead = await VercelLead.create({ ...fields, company: req.user._id, createdBy: req.user._id,
    updatedBy: req.user._id, lastActivityAt: new Date(),
    notes: [{ type: "system", message: "Lead created manually.", addedBy: req.user._id,
      ...(fields.leadOwner ? { assignmentChanged: true, leadOwnerBefore: null, leadOwnerAfter: fields.leadOwner } : {}) }] });
  res.status(201).json({ success: true, data: serialize({ _id: lead._id, leadId: lead.leadId, __v: lead.__v }) });
});

export const updateManagedLead = asyncHandler(async (req, res) => {
  const scope = await leadManagementScope(req.user);
  const current = await findLead(req, scope);
  const version = leadVersion(req.body?.version);
  if (version !== (current.__v ?? 0)) throw stale();
  const fields = await validateLeadInput(req.body, { current, scope: req.user });
  const changed = Object.keys(fields).filter(key => JSON.stringify(fields[key] ?? null) !== JSON.stringify(current[key] ?? null));
  if (!changed.length) return res.json({ success: true, data: serialize({ _id: current._id, __v: version }) });
  const { detailedConversation, ...values } = fields;
  const assignment = changed.includes("leadOwner") ? { assignmentChanged: true, leadOwnerBefore: current.leadOwner || null, leadOwnerAfter: fields.leadOwner || null } : {};
  const updated = await VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { ...values, updatedBy: req.user._id, lastActivityAt: new Date() }, $inc: { __v: 1 },
    $push: { notes: { type: "system", message: `Lead updated: ${changed.join(", ")}.`, addedBy: req.user._id, statusAfterContact: fields.status ?? current.status ?? "", ...assignment },
      ...(detailedConversation ? { detailedConversation: { $each: detailedConversation } } : {}) },
  }, { returnDocument: "after", runValidators: true }).select("leadId __v").lean();
  if (!updated) throw stale();
  res.json({ success: true, data: serialize(updated) });
});

export const addManagedFollowup = asyncHandler(async (req, res) => {
  const scope = await leadManagementScope(req.user);
  const current = await findLead(req, scope);
  const body = leadInputAliases(req.body);
  if (!body || Object.keys(body).some(key => !["version", "type", "message", "outcome", "missedCall", "status", "nextFollowupDate", "needsCallAgain", "nextActionItem"].includes(key))) throw new ApiError(400, "Invalid follow-up details.");
  const version = leadVersion(body.version);
  if (version !== (current.__v ?? 0)) throw stale();
  const message = boundedText(body.message, "Follow-up summary", 2000, true);
  const type = body.type || "call";
  if (!["call", "whatsapp", "message", "email", "meeting"].includes(type)) throw new ApiError(400, "Invalid contact type.");
  const outcome = boundedText(body.outcome ?? "", "Outcome", 300);
  if (body.missedCall !== undefined && typeof body.missedCall !== "boolean") throw new ApiError(400, "Invalid missed call value.");
  if (body.missedCall && type !== "call") throw new ApiError(400, "Only calls can be marked missed.");
  const status = body.status === undefined ? current.status : normalizeLeadChoice("status", body.status);
  if (body.needsCallAgain !== undefined && body.needsCallAgain !== null && typeof body.needsCallAgain !== "boolean") throw new ApiError(400, "Invalid call again value.");
  const next = body.nextFollowupDate === undefined ? current.nextFollowupDate || null : parseLeadDate(body.nextFollowupDate, "follow-up date");
  if (body.nextFollowupDate && next <= new Date()) throw new ApiError(400, "Schedule the next follow-up in the future.");
  const now = new Date();
  const fields = { status, lastFollowupDate: now, nextFollowupDate: next, lastActivityAt: now, updatedBy: req.user._id,
    needsCallAgain: body.missedCall ? true : Object.hasOwn(body, "needsCallAgain") ? body.needsCallAgain : false };
  if (!body.missedCall) fields.lastContactedDate = now;
  fields.missedCall = Boolean(body.missedCall);
  if (body.nextActionItem !== undefined) fields.nextActionItem = normalizeLeadChoice("nextActionItem", body.nextActionItem);
  if (CLOSED_LEAD_STATUSES.includes(status)) { fields.nextFollowupDate = null; fields.needsCallAgain = false; fields.missedCall = false; }
  if (status === "Booking confirmed" && !current.bookingConfirmedAt) fields.bookingConfirmedAt = now;
  const lead = await VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: fields, $inc: { __v: 1, ...(body.missedCall ? { missedCalls: 1 } : {}) },
    $push: { notes: { type, message, outcome, missedCall: Boolean(body.missedCall), addedBy: req.user._id,
      nextFollowupDate: fields.nextFollowupDate, statusAfterContact: status, createdAt: now } },
  }, { returnDocument: "after", runValidators: true }).select("__v").lean();
  if (!lead) throw stale();
  res.status(201).json({ success: true, data: serialize(lead) });
});

export const markManagedLeadContacted = asyncHandler(async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "version")) throw new ApiError(400, "Invalid contact confirmation.");
  const scope = await leadManagementScope(req.user), current = await findLead(req, scope);
  const version = leadVersion(body.version);
  if (version !== (current.__v ?? 0)) throw stale();
  const now = new Date();
  // Successful contact completes a due reminder. Future appointments remain.
  const nextFollowupDate = !CLOSED_LEAD_STATUSES.includes(current.status) && current.nextFollowupDate > now ? current.nextFollowupDate : null;
  const lead = await VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { lastContactedDate: now, lastFollowupDate: now, lastActivityAt: now, updatedBy: req.user._id,
      needsCallAgain: false, missedCall: false, nextFollowupDate },
    $inc: { __v: 1 },
    $push: { notes: { type: "call", message: "Customer contacted. Call-again and missed-call reminders resolved.", outcome: "Contacted",
      missedCall: false, addedBy: req.user._id, statusAfterContact: current.status || "", nextFollowupDate, createdAt: now } },
  }, { returnDocument: "after", runValidators: true }).select("leadId __v").lean();
  if (!lead) throw stale();
  res.json({ success: true, data: serialize(lead) });
});

export const ingestManagedLead = asyncHandler(async (req, res) => {
  const result = await ingestLead(req.body, req.user);
  res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
});
