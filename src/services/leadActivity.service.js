import User from "../models/user.model.js";
import Activity from "../models/vercelLeadActivity.model.js";
import { conversationStoreReady } from "../integrations/conversation-store.js";
import { isChangeStreamActive } from "../realtime/changeFeed.js";
import { announceTimeline } from "../realtime/leadEvents.js";
import { personNames } from "./leadManagement.service.js";

const PROVIDER_NAMES = { wati: "WATI", "whatsapp-business": "WhatsApp Business", knowlarity: "Knowlarity", "knowlarity-new": "Knowlarity (New)" };
export const providerName = provider => PROVIDER_NAMES[provider] || provider;
const FIELD_TYPES = { status: "lead.status_changed", priority: "lead.priority_changed", leadOwner: "lead.assigned", detailedConversation: "note.added" };
const FIELD_CATEGORIES = { leadOwner: "assignment", detailedConversation: "note", nextFollowupDate: "followup" };
// Set by the server together with the fields a person actually changed.
const DERIVED = new Set(["residency", "whatsappSent", "whatsappSentAt", "quotationSentAt", "bookingConfirmedAt", "totalDays"]);

export async function actorName(user, session = null) {
  if (user.fullName) return user.fullName;
  return (await User.findById(user._id).select("fullName").session(session).lean())?.fullName || "Team member";
}

// Runs inside the caller's transaction, so a change and its history commit together.
export async function recordActivity(items, { session = null } = {}) {
  if (!items.length || !await conversationStoreReady()) return [];
  const rows = await Activity.create(items.map(item => ({ at: new Date(), ...item })), { session, ordered: true });
  // Without a change stream nothing else tells open pages. Only once it is saved.
  if (!session && !isChangeStreamActive()) for (const row of rows) announceTimeline(row.toObject());
  return rows;
}
// Outside a transaction a repeated event is simply already recorded.
export async function recordActivityOnce(item) {
  try { await recordActivity([item]); return true; }
  catch (error) { if (error.code === 11000) return false; throw error; }
}

// One entry for each changed field, with the value before and after.
export async function leadChangeActivities(current, fields, changed, user, { source = "dashboard", session = null, skip = [] } = {}) {
  const keys = changed.filter(field => !DERIVED.has(field) && !skip.includes(field));
  if (!keys.length) return [];
  const owners = ["leadOwner", "strategyPreparedBy"].filter(field => keys.includes(field)).flatMap(field => [current[field], fields[field]]).filter(Boolean);
  const names = await personNames(user.businessName, owners, session);
  const value = (field, input) => input == null ? null : ["leadOwner", "strategyPreparedBy"].includes(field) ? { id: String(input), name: names.get(String(input)) || "Former team member" } : input;
  const common = { businessName: user.businessName, lead: current._id, actor: user._id, actorName: await actorName(user, session), source };
  return keys.map(field => ({ ...common, field, type: FIELD_TYPES[field] || (FIELD_CATEGORIES[field] === "followup" ? "followup.scheduled" : "lead.updated"), category: FIELD_CATEGORIES[field] || "lead",
    ...(field === "detailedConversation" ? { detail: fields[field]?.at(-1)?.message?.slice(0, 2000) || null }
      : { oldValue: value(field, current[field]), newValue: value(field, fields[field]) }) }));
}

export async function listActivity(leadId, businessName, { category = null, before = null, limit = 30 }) {
  const filter = { lead: leadId, businessName, ...(category ? { category } : {}),
    ...(before ? { $or: [{ at: { $lt: before.at } }, { at: before.at, _id: { $lt: before.id } }] } : {}) };
  const rows = await Activity.find(filter).sort({ at: -1, _id: -1 }).limit(limit + 1).maxTimeMS(10000).lean();
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}
