import VercelLead from "../models/vercelLead.model.js";
import LeadEvent from "../models/leadIntegrationEvent.model.js";
import LeadRead from "../models/leadRead.model.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";
import { indiaLeadDay, listHint, readWithHint } from "./leadManagement.service.js";

// Notifications are read from the saved leads, provider events and follow-up
// dates themselves; only what each user has read is stored.
const HOUR_MS = 3600000;
export const NOTIFICATION_WINDOW_MS = 30 * 24 * HOUR_MS;
// Imported history is saved now but happened long ago: it is not news.
const RECENT_MS = 36 * HOUR_MS;
const MAX_UNREAD = 100; // Counted up to here; the dashboard shows "99+".
const PREVIEW_LENGTH = 160;
const EVENT_SOURCES = ["knowlarity", "knowlarity_new", "whatsapp_business"];
const LEAD_FIELDS = { leadId: 1, customerName: 1, mobileNumber: 1, source: 1, newLeadAt: 1 };

const recent = (happened, saved) => Boolean(happened && saved) && new Date(happened) >= new Date(saved) - RECENT_MS;
const recentExpr = field => ({ $expr: { $gte: [field, { $subtract: ["$createdAt", RECENT_MS] }] } });
// Leads saved together with a provider event are announced by that event.
export const hasProviderEvent = lead => typeof lead.externalLeadId === "string" &&
  (EVENT_SOURCES.includes(lead.source) || lead.source === "wati" && !lead.externalLeadId.startsWith("wati:contact:"));
const withoutProviderEvent = { $or: [{ externalLeadId: null }, { source: { $nin: [...EVENT_SOURCES, "wati"] } }, { source: "wati", externalLeadId: /^wati:contact:/ }] };
const addedBy = (lead, userId) => typeof lead.externalLeadId !== "string" && String(lead.createdBy) === String(userId);
export const isNewLead = (lead, userId) => recent(lead.leadDate, lead.createdAt) && !addedBy(lead, userId);

const about = lead => ({ lead: String(lead._id), leadId: lead.leadId || null, customerName: lead.customerName || null, phoneNumber: lead.mobileNumber || null });
export const eventNotification = (event, lead) => ({ id: `event:${event._id}`,
  type: event.eventType === "incoming_message" ? "message" : event.isMissedCall ? "missed_call"
    : lead.newLeadAt && new Date(lead.newLeadAt).getTime() === new Date(event.eventTimestamp).getTime() ? "lead" : "call",
  ...about(lead), customerName: event.customerName || lead.customerName || null, source: event.source, time: event.eventTimestamp, at: event.createdAt,
  preview: event.eventType === "incoming_message" ? event.message?.slice(0, PREVIEW_LENGTH) || null : null });
export const leadNotification = lead => ({ id: `lead:${lead._id}`, type: "lead", ...about(lead), source: lead.source, time: lead.createdAt, at: lead.createdAt, preview: null });
const followUpNotification = lead => ({ id: `followup:${lead._id}:${lead.nextFollowupDate.getTime()}`, type: "follow_up", ...about(lead), source: lead.source,
  time: lead.nextFollowupDate, at: lead.nextFollowupDate, preview: null });
export const eventIsNews = event => event.kind === "event" && event.status === "processed" && Boolean(event.lead) && recent(event.eventTimestamp, event.createdAt);

const readId = (userId, leadId) => `${userId}:${leadId}`;
export async function readFloor(user, now = Date.now()) {
  const _id = String(user._id);
  let state = await LeadRead.findById(_id).lean();
  if (!state) {
    // First use starts with today's activity instead of everything ever saved.
    try { state = await LeadRead.findOneAndUpdate({ _id }, { $setOnInsert: { at: indiaLeadDay(new Date(now)).start } }, { upsert: true, returnDocument: "after" }).lean(); }
    catch (error) { if (error.code !== 11000) throw error; state = await LeadRead.findById(_id).lean(); }
  }
  return new Date(Math.max(state.at.getTime(), now - NOTIFICATION_WINDOW_MS));
}

// Adds __unread: newer than both "all read" and the last time this lead was opened.
const markUnread = (user, floor, leadField, timeField) => [
  { $set: { __read: { $concat: [`${user._id}:`, { $toString: leadField }] } } },
  { $lookup: { from: LeadRead.collection.name, localField: "__read", foreignField: "_id", as: "__read" } },
  { $set: { __unread: { $gt: [timeField, { $max: [floor, { $first: "$__read.at" }] }] } } },
];
const unread = { $match: { __unread: true } };
// Read state is looked up for the shown rows only, unless it decides which are shown.
const page = (user, floor, timeField, onlyUnread, limit) => onlyUnread ? [...markUnread(user, floor, "$_id", timeField), unread, { $limit: limit }]
  : [{ $limit: limit }, ...markUnread(user, floor, "$_id", timeField)];

function source(user, scope, floor, now) {
  const read = (model, pipeline, options) => model.aggregate(pipeline).option({ maxTimeMS: 10000, ...options });
  const events = (match, since, onlyUnread, limit) => read(LeadEvent, [
    { $match: { businessName: user.businessName, status: "processed", createdAt: { $gt: since }, kind: "event", ...match } },
    { $sort: { createdAt: -1 } }, { $match: recentExpr("$eventTimestamp") },
    ...(onlyUnread ? [...markUnread(user, floor, "$lead", "$createdAt"), unread] : []),
    { $lookup: { from: VercelLead.collection.name, localField: "lead", foreignField: "_id", as: "__lead", pipeline: [{ $match: scope }, { $project: LEAD_FIELDS }] } },
    { $match: { "__lead.0": { $exists: true } } }, { $limit: limit },
    ...(onlyUnread ? [] : markUnread(user, floor, "$lead", "$createdAt")),
  ]);
  const leads = (since, onlyUnread, limit) => readWithHint(listHint(), options => read(VercelLead, [
    { $match: { $and: [scope, withoutProviderEvent, { $or: [{ externalLeadId: { $type: "string" } }, { createdBy: { $ne: user._id } }] }],
      createdAt: { $gt: since }, leadDate: { $gt: new Date(since - RECENT_MS) } } },
    { $sort: { createdAt: -1, _id: -1 } }, { $match: recentExpr("$leadDate") }, { $project: { ...LEAD_FIELDS, createdAt: 1 } },
    ...page(user, floor, "$createdAt", onlyUnread, limit),
  ], options));
  const followUps = (since, onlyUnread, limit) => read(VercelLead, [
    { $match: { $and: [scope], status: { $nin: CLOSED_LEAD_STATUSES }, nextFollowupDate: { $gt: since, $lte: new Date(now) } } },
    { $sort: { nextFollowupDate: -1 } }, { $project: { ...LEAD_FIELDS, nextFollowupDate: 1 } },
    ...page(user, floor, "$nextFollowupDate", onlyUnread, limit),
  ]);
  return { events, leads, followUps };
}

const MESSAGES = { eventType: "incoming_message" }, CALLS = { eventType: "incoming_call" };
export async function unreadCounts(user, scope, { floor = null, now = Date.now() } = {}) {
  const since = floor || await readFloor(user, now), from = source(user, scope, since, now);
  const [messages, ...others] = (await Promise.all([from.events(MESSAGES, since, true, MAX_UNREAD), from.events(CALLS, since, true, MAX_UNREAD),
    from.leads(since, true, MAX_UNREAD), from.followUps(since, true, MAX_UNREAD)])).map(rows => rows.length);
  return { total: Math.min(MAX_UNREAD, others.reduce((sum, count) => sum + count, messages)), messages };
}

export async function listNotifications(user, scope, limit) {
  const now = Date.now(), floor = await readFloor(user, now), from = source(user, scope, floor, now), window = new Date(now - NOTIFICATION_WINDOW_MS);
  const [messages, calls, leads, followUps, next, counts] = await Promise.all([
    from.events(MESSAGES, window, false, limit), from.events(CALLS, window, false, limit), from.leads(window, false, limit), from.followUps(window, false, limit),
    VercelLead.findOne({ $and: [scope], status: { $nin: CLOSED_LEAD_STATUSES }, nextFollowupDate: { $gt: new Date(now) } }).sort({ nextFollowupDate: 1 }).select("nextFollowupDate").lean(),
    unreadCounts(user, scope, { floor, now }),
  ]);
  const item = (row, notification) => ({ ...notification, unread: row.__unread });
  // Messages keep their own share, so a busy call day cannot push them out.
  const newest = rows => rows.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
  const activity = newest([...calls.map(row => item(row, eventNotification(row, row.__lead[0]))), ...leads.map(row => item(row, leadNotification(row))),
    ...followUps.map(row => item(row, followUpNotification(row)))]).slice(0, limit);
  return { data: newest([...messages.map(row => item(row, eventNotification(row, row.__lead[0]))), ...activity]), unread: counts, nextFollowUpAt: next?.nextFollowupDate || null };
}

// NEW and unread-message markers for one page of the lead list. rows carry __own.
export async function leadMarkers(user, rows, floor) {
  if (!rows.length) return new Map();
  const ids = rows.map(row => row._id);
  const [reads, messages] = await Promise.all([
    LeadRead.find({ _id: { $in: ids.map(id => readId(user._id, id)) } }).lean(),
    LeadEvent.find({ lead: { $in: ids }, businessName: user.businessName, kind: "event", status: "processed", ...MESSAGES, createdAt: { $gt: floor } })
      .select("lead createdAt eventTimestamp").limit(2000).lean(),
  ]);
  const readAt = new Map(reads.map(read => [read._id.split(":")[1], read.at])), since = id => Math.max(floor, readAt.get(String(id)) || 0);
  const counts = new Map();
  for (const { lead, createdAt, eventTimestamp } of messages) if (createdAt > since(lead) && recent(eventTimestamp, createdAt)) counts.set(String(lead), (counts.get(String(lead)) || 0) + 1);
  return new Map(rows.map(row => [String(row._id), { isNew: !row.__own && recent(row.leadDate, row.createdAt) && row.createdAt > since(row._id), unreadMessages: counts.get(String(row._id)) || 0 }]));
}

export async function markLeadRead(user, leadId, floor = null) {
  if (!floor) await readFloor(user);
  await LeadRead.updateOne({ _id: readId(user._id, leadId) }, { $max: { at: new Date() } }, { upsert: true });
}
export async function markAllRead(user) {
  const at = new Date(), _id = String(user._id);
  await LeadRead.updateOne({ _id }, { $max: { at } }, { upsert: true });
  // Covered by the line above. ";" follows ":", so this is exactly this user's leads.
  await LeadRead.deleteMany({ _id: { $gt: `${_id}:`, $lt: `${_id};` }, at: { $lte: at } });
}
