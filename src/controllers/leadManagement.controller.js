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
  activeLeadExecutives, leadListSort, LEAD_CONTACT_ORDER, latestContactRows, indiaLeadDay, LEAD_LIST_FIELDS, serializeLead as serialize, leadPeople, searchHint, readWithHint,
} from "../services/leadManagement.service.js";
import { leadMarkers, listNotifications, markAllRead, markLeadRead, readFloor, unreadCounts } from "../services/leadNotifications.service.js";
import { recordActivity, leadChangeActivities, actorName } from "../services/leadActivity.service.js";
import User from "../models/user.model.js";
import { announceLeadChange, announceRead } from "../realtime/leadEvents.js";
import { isChangeStreamActive } from "../realtime/changeFeed.js";

const LIST_PROJECTION = Object.fromEntries(LEAD_LIST_FIELDS.map(field => [field, 1]));
const DETAIL_FIELDS = [...LEAD_EDIT_FIELDS.filter(field => field !== "detailedConversation"), "residency", "leadId", "externalLeadId", "totalDays", "missedCalls", "lastFollowupDate", "lastActivityAt", "createdBy", "updatedBy", "createdAt", "updatedAt", "__v"].join(" ");
// A change and its audit entries are saved together or not at all.
async function saveWithHistory(req, write, describe) {
  const lead = await mongoose.connection.transaction(async session => {
    const saved = await write(session);
    if (!saved) throw stale();
    const common = { businessName: req.user.businessName, lead: saved._id, actor: req.user._id, actorName: await actorName(req.user, session), source: "dashboard" };
    await recordActivity((await describe(saved, session)).map(item => ({ ...common, ...item })), { session });
    return saved;
  }, { writeConcern: { w: "majority" } });
  if (!isChangeStreamActive()) announceLeadChange(req.user._id, lead._id);
  return lead;
}
// Midnight in India on 1 January 1970: whole days since then are IST calendar days.
const INDIA_EPOCH = new Date(-19800000);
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
  // Manual forms store a calendar date; providers store the full event instant.
  // Compare their IST calendar date and recorded clock time before pagination.
  const hint = searchHint(filter), paged = sort => [{ $sort: sort }, { $skip: (page - 1) * limit }, { $limit: limit }];
  const columns = { $project: { ...LIST_PROJECTION, __own: { $and: [{ $eq: ["$createdBy", req.user._id] }, { $ne: [{ $type: "$externalLeadId" }, "string"] }] } } };
  // Rows are ordered first and only the page's own rows are read in full, so an
  // index can supply the order and no other lead's history leaves the disk.
  const byKeys = (keys, sort) => {
    const found = [{ $match: filter }, { $project: keys }], rows = [...paged(sort),
      { $lookup: { from: VercelLead.collection.name, localField: "_id", foreignField: "_id", as: "lead", pipeline: [columns] } },
      { $unwind: "$lead" }, { $replaceRoot: { newRoot: "$lead" } }];
    // A whole-business search reads every lead, so that one read also counts them.
    return hint ? [...found, { $facet: { rows, total: [{ $count: "count" }] } }] : [...found, ...rows];
  };
  const pipeline = byContact && hint ? byKeys({ createdAt: 1, __contactOrder: LEAD_CONTACT_ORDER }, order) : byContact ? [...latestContactRows(filter, page * limit), ...paged(order), columns]
    : Object.hasOwn(order, "createdAt") ? hint ? byKeys({ createdAt: 1 }, order) : [{ $match: filter }, ...paged(order), columns]
    : !chronological ? byKeys({ nextFollowupDate: 1 }, order)
    : byKeys({
        __day: { $floor: { $divide: [{ $subtract: ["$leadDate", INDIA_EPOCH] }, 86400000] } },
        __time: { $cond: [{ $ne: [{ $ifNull: ["$leadTime", ""] }, ""] }, "$leadTime",
          { $dateToString: { format: "%H:%M", date: "$leadDate", timezone: "Asia/Kolkata", onNull: "" } }] },
      }, { __day: order.leadDate, __time: order.leadTime, _id: order._id });
  const [found, count, floor, person] = await Promise.all([
    readWithHint(hint, options => VercelLead.aggregate(pipeline).allowDiskUse(true).option({ maxTimeMS: 10000, ...options })),
    hint ? null : VercelLead.countDocuments(filter).maxTimeMS(10000),
    readFloor(req.user), leadPeople(req.user.businessName),
  ]);
  const rows = hint ? found[0].rows : found, total = hint ? found[0].total[0]?.count || 0 : count;
  for (const row of rows) row.leadOwner = person(userReference(row.leadOwner));
  res.set("Cache-Control", "no-store");
  const markers = await leadMarkers(req.user, rows, floor);
  res.json({ success: true, data: rows.map(({ __own, ...row }) => ({ ...serialize(row), ...markers.get(String(row._id)) })), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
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
  await saveWithHistory(req, session => VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { isDeleted: true, updatedBy: req.user._id, lastActivityAt: new Date() }, $inc: { __v: 1 },
    $push: { notes: { type: "system", message: "Lead deleted.", addedBy: req.user._id, statusAfterContact: current.status || "" } },
  }, { returnDocument: "after", runValidators: true, session }).select("_id").lean(), () => [{ category: "lead", type: "lead.deleted" }]);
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
  let floor = null; // Reading one lead leaves the "all read" time as it is.
  if (lead) {
    const [found, since] = await Promise.all([VercelLead.exists({ ...scope, _id: lead }), readFloor(req.user)]);
    if (!found) throw new ApiError(404, "Lead not found.");
    await markLeadRead(req.user, lead, since);
    floor = since;
  } else await markAllRead(req.user);
  const unread = await unreadCounts(req.user, scope, { floor }), id = lead && String(lead);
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
  const active = { $not: [{ $in: ["$_id.status", CLOSED_LEAD_STATUSES] }] };
  const pending = { $and: [active, "$_id.scheduled"] };
  const countIf = condition => ({ $sum: { $cond: [condition, "$count", 0] } });
  // The New Leads tab keeps the other filters, so its badge must apply them too.
  const newLeads = VercelLead.countDocuments(leadListFilter({ ...req.query, view: "new" }, scope, now, req.user)).maxTimeMS(10000);
  const [[stats], newCount] = await Promise.all([readWithHint(searchHint(filter), options => VercelLead.aggregate([
    { $match: filter },
    // Leads that count alike are counted together first. The database does that
    // while it reads its index; the cards are then worked out from a few groups.
    { $group: { count: { $sum: 1 }, _id: { status: "$status",
      today: { $and: [{ $gte: ["$createdAt", start] }, { $lt: ["$createdAt", end] }] },
      scheduled: { $ne: [{ $ifNull: ["$nextFollowupDate", null] }, null] },
      late: { $lt: ["$nextFollowupDate", start] },
      missed: { $or: [{ $eq: ["$missedCall", true] },
        { $and: [{ $eq: [{ $ifNull: ["$missedCall", null] }, null] }, { $gt: ["$missedCalls", 0] }] }] } } } },
    { $group: {
      _id: null, totalLeads: { $sum: "$count" },
      todaysLeads: countIf("$_id.today"),
      bookingConfirmed: countIf({ $eq: ["$_id.status", "Booking confirmed"] }),
      pendingFollowUps: countIf(pending),
      overdueFollowUps: countIf({ $and: [pending, "$_id.late"] }),
      missedCalls: countIf({ $and: [active, "$_id.missed"] }),
      dealLost: countIf({ $eq: ["$_id.status", "Deal lost"] }),
    } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: 10000, ...options })), newLeads]);
  res.json({ success: true, data: { ...(stats || { totalLeads: 0, todaysLeads: 0, bookingConfirmed: 0,
    pendingFollowUps: 0, overdueFollowUps: 0, missedCalls: 0, dealLost: 0 }), newLeads: newCount } });
});

export const getManagedLead = asyncHandler(async (req, res) => {
  if (Object.keys(req.query).some(key => key !== "historyPage")) throw new ApiError(400, "Invalid lead detail query parameter. Only historyPage is supported.");
  const page = positiveInteger(req.query.historyPage, 1, 100000, "historyPage");
  const id = objectId(req.params.id);
  const scope = await leadManagementScope(req.user);
  // Read together: each wait for the database costs far more than the reads.
  // Nothing below is used unless the lead itself is visible to this user.
  const eventFilter = { lead: id, businessName: req.user.businessName, kind: "event", status: "processed" };
  const [lead, history, integrationActivity, eventCount, person] = await Promise.all([
    VercelLead.findOne({ ...scope, _id: id }).select(DETAIL_FIELDS).lean(),
    VercelLead.aggregate([
    { $match: { _id: id, ...scope } },
    { $project: { notes: { $slice: [{ $reverseArray: { $ifNull: ["$notes", []] } }, (page - 1) * 20, 20] }, count: { $size: { $ifNull: ["$notes", []] } },
      legacyConversation: { $cond: [{ $isArray: "$detailedConversation" }, { $slice: ["$detailedConversation", -20] }, []] } } },
    ]),
    LeadEvent.find(eventFilter).select("provider source eventType eventTimestamp message customerName callStatus callDuration isMissedCall")
      .sort({ eventTimestamp: -1, _id: -1 }).skip((page - 1) * 20).limit(20).lean(),
    LeadEvent.countDocuments(eventFilter),
    leadPeople(req.user.businessName),
  ]);
  if (!lead) throw new ApiError(404, "Lead not found.");
  const notes = history[0]?.notes || [];
  for (const note of notes) for (const path of ["addedBy", "leadOwnerBefore", "leadOwnerAfter"]) note[path] = person(userReference(note[path]));
  // Keep reference IDs stable while supplying historical names to the editor.
  // Inactive executives stay visible here, but never in new-assignment options.
  lead.leadOwner = userReference(lead.leadOwner);
  lead.strategyPreparedBy = userReference(lead.strategyPreparedBy);
  const people = Object.fromEntries(["leadOwner", "strategyPreparedBy", "createdBy", "updatedBy"].map(path => [path, person(userReference(lead[path]))]));
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: { ...serialize(lead), leadOwnerName: people.leadOwner?.fullName || null, strategyPreparedByName: people.strategyPreparedBy?.fullName || null,
    createdByName: people.createdBy?.fullName || null, updatedByName: people.updatedBy?.fullName || null, notes, integrationActivity, detailedConversation: history[0]?.legacyConversation || [], legacyConversation: history[0]?.legacyConversation || [], history: { page, pages: Math.max(1, Math.ceil((history[0]?.count || 0) / 20), Math.ceil(eventCount / 20)), total: (history[0]?.count || 0) + eventCount } } });
});

export const createManagedLead = asyncHandler(async (req, res) => {
  await leadManagementScope(req.user);
  const fields = await validateLeadInput(req.body, { scope: req.user });
  const lead = await saveWithHistory(req, async session => (await VercelLead.create([{ ...fields, company: req.user._id, createdBy: req.user._id,
    updatedBy: req.user._id, lastActivityAt: new Date(),
    notes: [{ type: "system", message: "Lead created manually.", addedBy: req.user._id,
      ...(fields.leadOwner ? { assignmentChanged: true, leadOwnerBefore: null, leadOwnerAfter: fields.leadOwner } : {}) }] }], { session }))[0], async (saved, session) => [{ category: "lead", type: "lead.created" },
    ...(fields.leadOwner ? await leadChangeActivities({ _id: saved._id }, fields, ["leadOwner"], req.user, { session }) : [])]);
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
  const updated = await saveWithHistory(req, session => VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { ...values, updatedBy: req.user._id, lastActivityAt: new Date() }, $inc: { __v: 1 },
    $push: { notes: { type: "system", message: `Lead updated: ${changed.join(", ")}.`, addedBy: req.user._id, statusAfterContact: fields.status ?? current.status ?? "", ...assignment },
      ...(detailedConversation ? { detailedConversation: { $each: detailedConversation } } : {}) },
  }, { returnDocument: "after", runValidators: true, session }).select("leadId __v").lean(), (saved, session) => leadChangeActivities(current, fields, changed, req.user, { session }));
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
  const changed = ["status", "nextFollowupDate", "nextActionItem"].filter(key => Object.hasOwn(fields, key) && JSON.stringify(fields[key] ?? null) !== JSON.stringify(current[key] ?? null));
  const lead = await saveWithHistory(req, session => VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: fields, $inc: { __v: 1, ...(body.missedCall ? { missedCalls: 1 } : {}) },
    $push: { notes: { type, message, outcome, missedCall: Boolean(body.missedCall), addedBy: req.user._id,
      nextFollowupDate: fields.nextFollowupDate, statusAfterContact: status, createdAt: now } },
  }, { returnDocument: "after", runValidators: true, session }).select("__v").lean(), async (saved, session) => [
    { category: "followup", type: body.missedCall ? "followup.missed_call" : `followup.${type}`, detail: [message, outcome].filter(Boolean).join(" · ").slice(0, 2000) },
    ...await leadChangeActivities(current, fields, changed, req.user, { session })]);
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
  const lead = await saveWithHistory(req, session => VercelLead.findOneAndUpdate({ ...scope, _id: current._id, __v: version }, {
    $set: { lastContactedDate: now, lastFollowupDate: now, lastActivityAt: now, updatedBy: req.user._id,
      needsCallAgain: false, missedCall: false, nextFollowupDate },
    $inc: { __v: 1 },
    $push: { notes: { type: "call", message: "Customer contacted. Call-again and missed-call reminders resolved.", outcome: "Contacted",
      missedCall: false, addedBy: req.user._id, statusAfterContact: current.status || "", nextFollowupDate, createdAt: now } },
  }, { returnDocument: "after", runValidators: true, session }).select("leadId __v").lean(), async (saved, session) => [{ category: "followup", type: "lead.contacted" },
    ...await leadChangeActivities(current, { nextFollowupDate }, String(nextFollowupDate) === String(current.nextFollowupDate ?? null) ? [] : ["nextFollowupDate"], req.user, { session })]);
  res.json({ success: true, data: serialize(lead) });
});

export const ingestManagedLead = asyncHandler(async (req, res) => {
  const result = await ingestLead(req.body, req.user);
  res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
});
