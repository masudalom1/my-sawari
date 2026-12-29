// Live lead events on the existing Socket.IO server.
//
//   NEW_LEAD_RECEIVED   { companyId, lead }  a provider call, message or contact was saved
//   LEAD_CREATED        { companyId, lead }  a lead was added in the dashboard
//   LEAD_CONTACTED      { companyId, lead }  an existing lead's customer called or wrote again
//   LEAD_NOTIFICATION   { companyId, notification }  a call, message or lead for the bell
//   LEAD_NOTIFICATIONS_READ  { companyId, lead, unread }  to the same user's other pages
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
import { eventIsNews, eventNotification, hasProviderEvent, isNewLead, leadNotification } from "../services/leadNotifications.service.js";

const FLUSH_MS = 100;
// A bulk contact import inserts hundreds at once; one list re-fetch is cheaper.
const MAX_LEADS_PER_FLUSH = 50;

let io = null, refetch = () => {}, timer = null, version = 0;
const pending = new Map(); // owning user ID -> leads waiting to be sent
const activities = new Map(); // business name -> provider events waiting to be sent
const readers = new Map(); // user ID -> verified lead access

export function startLeadEvents(server, onRefetch) { io = server; refetch = onRefetch; }
export function stopLeadEvents() { clearTimeout(timer); timer = null; io = null; pending.clear(); activities.clear(); clearLeadAudience(); }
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

// Sync progress holds counts only, for users who can start a sync.
export async function emitLeadSync(user, event, sync) {
  if (!io?.sockets.sockets.size) return;
  try {
    for (const { socket, access } of await leadReaders(user.businessName)) if (access.sync && access.create) socket.emit(event, { companyId: socket.data.companyId, sync });
  } catch (error) { console.error("[realtime] lead sync event failed:", error?.name || "Error"); }
}
