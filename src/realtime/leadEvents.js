// Live lead events on the existing Socket.IO server.
//
//   NEW_LEAD_RECEIVED   { companyId, lead }  a provider call, message or contact was saved
//   LEAD_CREATED        { companyId, lead }  a lead was added in the dashboard
//   LEAD_CONTACTED      { companyId, lead }  an existing lead's customer called or wrote again
//   LEAD_NOTIFICATION   { companyId, notification }  a call, message or lead for the bell
//   LEAD_NOTIFICATIONS_READ  { companyId, lead, unread }  to the same user's other pages
//   LEAD_CONVERSATION   { companyId, conversation }  an inbox row changed (message, status, owner, ...)
//   LEAD_MESSAGE        { companyId, message }  a WhatsApp message was added or its status changed
//   LEAD_CONVERSATION_REMOVED  { companyId, conversation }  a lead change took it out of this user's reach
//   LEAD_CONVERSATION_READ     { companyId, conversation, unread }  to the same user's other pages
//   LEAD_CONVERSATIONS_CHANGED { companyId }  too many changes at once: re-fetch
//   LEAD_ACTIVITY       { companyId, lead }  the lead's history has a new entry
//   LEAD_SYNC_STARTED / _PROGRESS / _COMPLETED / _FAILED   { companyId, sync }
//
// New leads come from the MongoDB change stream: only committed inserts, from any
// server, each once. A repeated delivery of one call inserts nothing, so it sends
// nothing. Edits keep using "dashboard:changed".
//
// Recipients follow the REST list rules exactly: an active account of the same
// business with leads.view, and only leads inside that user's lead scope. The company
// room alone is not enough: accounts of one business may be registered separately,
// which puts them in different rooms although they share the same lead list.
import User from "../models/user.model.js";
import VercelLead from "../models/vercelLead.model.js";
import { LEAD_LIST_FIELDS, canSeeLead, leadAccess, serializeLead } from "../services/leadManagement.service.js";
import { LEAD_FIELDS, conversationRows, messageRows, unreadFor } from "../services/leadConversation.service.js";
import Conversation from "../models/leadConversation.model.js";
import LeadMessage from "../models/leadMessage.model.js";
import { eventIsNews, eventNotification, hasProviderEvent, isNewLead, leadNotification } from "../services/leadNotifications.service.js";

const FLUSH_MS = 100;
// A bulk contact import inserts hundreds at once; one list re-fetch is cheaper.
const MAX_LEADS_PER_FLUSH = 50;

let io = null, refetch = () => {}, timer = null, version = 0;
const pending = new Map(); // owning user ID -> leads waiting to be sent
const activities = new Map(); // business name -> provider events waiting to be sent
const threads = new Map(); // business name -> conversations, messages and histories that changed
const changedLeads = new Map(); // lead ID -> owning user ID
let threadTimer = null;
const readers = new Map(); // user ID -> verified lead access
let deliveredThreads = new WeakMap();

export function startLeadEvents(server, onRefetch) { io = server; refetch = onRefetch; }
export function stopLeadEvents() { clearTimeout(timer); timer = null; io = null; pending.clear(); activities.clear(); clearTimeout(threadTimer); threadTimer = null; threads.clear(); changedLeads.clear(); deliveredThreads = new WeakMap(); clearLeadAudience(); }
export function clearLeadAudience() { version += 1; readers.clear(); }

async function readerAccess(ids) {
  const missing = [...new Set(ids)].filter(id => !readers.has(id)), found = new Map(ids.map(id => [id, readers.get(id)])), at = version;
  if (missing.length) {
    const users = await User.find({ _id: { $in: missing } }).select("role businessName permissionOverrides accountStatus deletedAt").lean();
    for (const user of users) {
      const access = { businessName: user.businessName?.trim() ? user.businessName : null, view: false };
      if (user.accountStatus === "ACTIVE" && !user.deletedAt && access.businessName) {
        Object.assign(access, await leadAccess(user));
      }
      found.set(String(user._id), access);
      // Access that changed while it was being read is never remembered.
      if (at === version) readers.set(String(user._id), access);
    }
  }
  return found;
}

// Connected sockets that may read leads of this business.
async function leadReaders(businessName) {
  if (!io || !businessName) return [];
  const sockets = [...io.sockets.sockets.values()].filter(socket => socket.data.companyId);
  const access = await readerAccess(sockets.map(socket => socket.data.userId));
  return sockets.map(socket => ({ socket, access: access.get(socket.data.userId) })).filter(({ access: reader }) => reader?.view && reader.businessName === businessName);
}
const businessOf = async ownerId => (await readerAccess([String(ownerId)])).get(String(ownerId))?.businessName;
const askToRefetch = readers => { for (const companyId of new Set(readers.map(({ socket }) => socket.data.companyId))) refetch(companyId); };

// Tells everyone who can read this business's leads to re-fetch. Holds no data.
export async function notifyLeadReaders(ownerId) {
  if (!io?.sockets.sockets.size) return;
  try { askToRefetch(await leadReaders(await businessOf(ownerId))); }
  catch (error) { console.error("[realtime] lead notice failed:", error?.name || "Error"); }
}

// A list row as the list endpoint returns it, without the personal markers.
const liveRow = document => JSON.parse(JSON.stringify(serializeLead(Object.fromEntries(["_id", ...LEAD_LIST_FIELDS]
  .filter(key => document[key] !== undefined).map(key => [key, document[key]])))));
const mayRead = ({ access }, lead) => canSeeLead(access, lead);
const notifySocket = (socket, notification) => socket.emit("LEAD_NOTIFICATION", { companyId: socket.data.companyId, notification: { ...notification, unread: true } });

async function flush() {
  timer = null;
  const batches = [...pending], events = [...activities]; pending.clear(); activities.clear();
  if (!io?.sockets.sockets.size) return;
  for (const [ownerId, leads] of batches) {
    try {
      const readers = await leadReaders(await businessOf(ownerId));
      if (leads.length > MAX_LEADS_PER_FLUSH) { askToRefetch(readers); continue; }
      for (const document of leads) {
        const lead = liveRow(document);
        const event = typeof document.externalLeadId === "string" ? "NEW_LEAD_RECEIVED" : "LEAD_CREATED";
        for (const reader of readers) {
          if (!mayRead(reader, document)) continue;
          const { socket } = reader, isNew = isNewLead(document, socket.data.userId);
          socket.emit(event, { companyId: socket.data.companyId, lead: { ...lead, isNew, unreadMessages: 0 } });
          if (isNew && !hasProviderEvent(document)) notifySocket(socket, leadNotification(document));
        }
      }
    } catch (error) { console.error("[realtime] lead event failed:", error?.name || "Error"); }
  }
  for (const [businessName, saved] of events) {
    try {
      const readers = await leadReaders(businessName);
      if (!readers.length) continue;
      if (saved.length > MAX_LEADS_PER_FLUSH) { askToRefetch(readers); continue; }
      const leads = new Map((await VercelLead.find({ _id: { $in: saved.map(event => event.lead) }, isDeleted: false })
        .select(["externalLeadId", ...LEAD_LIST_FIELDS].join(" ")).lean()).map(lead => [String(lead._id), lead]));
      for (const event of saved) {
        const lead = leads.get(String(event.lead));
        if (!lead) continue;
        // The contact that created a lead already sent it as NEW_LEAD_RECEIVED.
        const contacted = lead.externalLeadId === event.externalEventId ? null : liveRow(lead);
        for (const reader of readers) {
          if (!mayRead(reader, lead)) continue;
          const { socket } = reader;
          if (contacted) socket.emit("LEAD_CONTACTED", { companyId: socket.data.companyId, lead: contacted });
          notifySocket(socket, eventNotification(event, lead));
        }
      }
    } catch (error) { console.error("[realtime] lead notification failed:", error?.name || "Error"); }
  }
}

export function announceLead(lead) {
  if (!io || lead.isDeleted) return;
  const ownerId = String(lead.company);
  if (!pending.has(ownerId)) pending.set(ownerId, []);
  pending.get(ownerId).push(lead);
  timer ||= setTimeout(flush, FLUSH_MS);
}

// A saved provider call or message. Imported history is not announced.
export function announceActivity(event) {
  if (!io || !eventIsNews(event)) return;
  if (!activities.has(event.businessName)) activities.set(event.businessName, []);
  activities.get(event.businessName).push(event);
  timer ||= setTimeout(flush, FLUSH_MS);
}

// Keeps the same user's other tabs and devices in step.
export function announceRead(userId, lead, unread) {
  for (const socket of io?.sockets.sockets.values() || []) {
    if (socket.data.companyId && socket.data.userId === String(userId)) socket.emit("LEAD_NOTIFICATIONS_READ", { companyId: socket.data.companyId, lead, unread });
  }
}

// ---------- WhatsApp conversations ----------
const MAX_THREADS_PER_FLUSH = 50;
// Direct post-commit notices and this instance's change stream share the same
// dispatcher. A second notice of identical persisted state sends nothing.
function emitThread(socket, event, values) {
  const id = values.conversation?.id || values.message?.id || (typeof values.conversation === "string" ? values.conversation : null);
  if (id && ["LEAD_CONVERSATION", "LEAD_MESSAGE", "LEAD_CONVERSATION_REMOVED"].includes(event)) {
    let sent = deliveredThreads.get(socket);
    if (!sent) { sent = new Map(); deliveredThreads.set(socket, sent); }
    const key = `${event}:${id}`, stamp = JSON.stringify(values);
    if (sent.get(key) === stamp) return;
    sent.delete(key); sent.set(key, stamp);
    if (event === "LEAD_CONVERSATION_REMOVED") sent.delete(`LEAD_CONVERSATION:${id}`);
    if (event === "LEAD_CONVERSATION") sent.delete(`LEAD_CONVERSATION_REMOVED:${id}`);
    if (sent.size > 1000) sent.delete(sent.keys().next().value);
  }
  socket.data.leadSequence = (socket.data.leadSequence || 0) + 1;
  socket.emit(event, { companyId: socket.data.companyId, ...values, seq: socket.data.leadSequence });
}
function threadChanges(businessName) {
  if (!threads.has(businessName)) threads.set(businessName, { conversations: new Set(), messages: new Set(), leads: new Set(), histories: new Set() });
  threadTimer ||= setTimeout(flushThreads, FLUSH_MS);
  return threads.get(businessName);
}
export function announceThread(businessName, conversation, message = null) {
  if (!io) return;
  const changes = threadChanges(businessName);
  changes.conversations.add(conversation);
  if (message) changes.messages.add(message);
}
export function announceTimeline({ businessName, lead }) { if (io && lead) threadChanges(businessName).histories.add(String(lead)); }
// An edited, reassigned or deleted lead changes its inbox rows and who may see them.
export function announceLeadChange(ownerId, lead) {
  if (!io || !lead) return;
  changedLeads.set(String(lead), String(ownerId));
  threadTimer ||= setTimeout(flushThreads, FLUSH_MS);
}
export function announceConversationRead(userId, conversation, unread) {
  for (const socket of io?.sockets.sockets.values() || []) {
    if (socket.data.companyId && socket.data.userId === String(userId)) emitThread(socket, "LEAD_CONVERSATION_READ", { conversation, unread });
  }
}
// Rows are read when sent, so every event holds the latest saved state.
async function flushThreads() {
  threadTimer = null;
  const edited = [...changedLeads]; changedLeads.clear();
  try { if (io?.sockets.sockets.size) for (const [lead, owner] of edited) { const business = await businessOf(owner); if (business) threadChanges(business).leads.add(lead); } }
  catch (error) { console.error("[realtime] lead change failed:", error?.name || "Error"); }
  clearTimeout(threadTimer); threadTimer = null;
  const batches = [...threads]; threads.clear();
  if (!io?.sockets.sockets.size) return;
  for (const [businessName, changes] of batches) {
    let readers = [];
    try {
      readers = await leadReaders(businessName);
      if (!readers.length) continue;
      const rows = await Conversation.find({ businessName, $or: [{ _id: { $in: [...changes.conversations] } }, { lead: { $in: [...changes.leads] } }] }).limit(MAX_THREADS_PER_FLUSH + 1).lean();
      if (rows.length > MAX_THREADS_PER_FLUSH) { for (const { socket } of readers) emitThread(socket, "LEAD_CONVERSATIONS_CHANGED", {}); continue; }
      const users = [...new Set(readers.map(({ socket }) => socket.data.userId))];
      const [found, messages, unread] = await Promise.all([
        VercelLead.find({ _id: { $in: [...rows.map(row => row.lead).filter(Boolean), ...changes.histories] }, isDeleted: false }).select(LEAD_FIELDS).lean(),
        LeadMessage.find({ _id: { $in: [...changes.messages] } }).sort({ sentAt: 1, _id: 1 }).lean(), unreadFor(users, rows)]);
      const leads = new Map(found.map(lead => [String(lead._id), lead])), sees = (reader, id) => id ? leads.has(String(id)) && mayRead(reader, leads.get(String(id))) : reader.access.all;
      const [inbox, bubbles] = [await conversationRows(rows.map(row => ({ ...row, lead: leads.get(String(row.lead)) })), () => 0), messages.length ? await messageRows(messages) : []];
      for (const reader of readers) {
        const { socket } = reader, visible = new Set();
        rows.forEach((row, index) => {
          if (sees(reader, row.lead)) {
            visible.add(String(row._id));
            emitThread(socket, "LEAD_CONVERSATION", { conversation: { ...inbox[index], unread: unread.get(`${socket.data.userId}:${row._id}`) || 0 } });
          } else if (changes.leads.has(String(row.lead))) emitThread(socket, "LEAD_CONVERSATION_REMOVED", { conversation: String(row._id) });
        });
        for (const message of bubbles) if (visible.has(message.conversation)) emitThread(socket, "LEAD_MESSAGE", { message });
        for (const lead of changes.histories) if (sees(reader, lead)) emitThread(socket, "LEAD_ACTIVITY", { lead });
      }
    } catch (error) {
      console.error("[realtime] conversation event failed:", error?.name || "Error");
      for (const { socket } of readers) emitThread(socket, "LEAD_CONVERSATIONS_CHANGED", {});
    }
  }
}

// Sync progress holds counts only, for users who can start a sync.
export async function emitLeadSync(user, event, sync) {
  if (!io?.sockets.sockets.size) return;
  try {
    for (const { socket, access } of await leadReaders(user.businessName)) if (access.sync && access.create) socket.emit(event, { companyId: socket.data.companyId, sync });
  } catch (error) { console.error("[realtime] lead sync event failed:", error?.name || "Error"); }
}
