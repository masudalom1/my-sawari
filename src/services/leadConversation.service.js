import { createHash } from "node:crypto";
import mongoose from "mongoose";
import VercelLead from "../models/vercelLead.model.js";
import LeadRead from "../models/leadRead.model.js";
import Conversation from "../models/leadConversation.model.js";
import Message from "../models/leadMessage.model.js";
import MessageEvent from "../models/leadMessageEvent.model.js";
import ApiError from "../utils/ApiError.js";
import { resolveUserPermissions } from "./permissionResolver.js";
import { conversationStoreReady } from "../integrations/conversation-store.js";
import { messagingConfig, sendMessage, listTemplates, renderTemplate, downloadMedia, providerReason, MessagingError } from "../integrations/messaging.js";
import { leadAccess, leadManagementScope, objectId, escapeRegex, phoneSearch, personNames } from "./leadManagement.service.js";
import { readFloor, markLeadRead } from "./leadNotifications.service.js";
import { recordActivity, recordActivityOnce, actorName, providerName } from "./leadActivity.service.js";
import { mediaStore, mediaKey, checkUpload, sniffFile, fileName } from "./conversationMedia.service.js";
import { announceThread, announceConversationRead } from "../realtime/leadEvents.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";
import { downloadHistoryMedia } from "../integrations/wati-history.client.js";
import { phoneForms } from "./leadContacts.service.js";

export const WINDOW_MS = 24 * 3600000;
const MAX_UNREAD = 100, PAGE = 30, HISTORY_PAGE = 40, STALE_SEND_MS = 3 * 60000, MAX_MEDIA_ATTEMPTS = 8;
export const messageKey = id => typeof id === "string" && id ? createHash("sha256").update(id).digest("hex") : null;
// Always announce committed local writes. The dispatcher deduplicates the
// matching stream event; a stalled stream must never suppress live messages.
const tell = (businessName, conversation, message = null) => announceThread(businessName, String(conversation), message && String(message));
const problem = (status, code, message) => Object.assign(new ApiError(status, message), { responseBody: { success: false, code, message } });

async function requireStore() {
  if (!await conversationStoreReady()) throw problem(409, "SETUP_REQUIRED", "Lead Conversation storage has not been set up yet. Ask an administrator to run its database migration.");
}

// ---------- Saving what providers deliver ----------
const LABELS = { image: "Photo", video: "Video", audio: "Audio", document: "Document", sticker: "Sticker", location: "Location", contacts: "Contact", template: "Template", interactive: "Reply", reaction: "Reaction", unsupported: "Unsupported message" };
const preview = message => (message.type === "text" ? message.text : [LABELS[message.type], message.text || message.attachment?.name].filter(Boolean).join(": "))?.replace(/\s+/g, " ").slice(0, 160) || LABELS[message.type] || "";
const lastOf = message => ({ id: message._id, direction: message.direction, type: message.type, preview: preview(message), status: message.status });
// Only a newer message becomes the one shown in the inbox.
const showLatest = (conversation, message, extra = {}, session = null) => Conversation.bulkWrite([
  { updateOne: { filter: { _id: conversation, lastMessageAt: { $lte: message.sentAt } }, update: { $set: { lastMessageAt: message.sentAt, lastMessage: lastOf(message) } } } },
  { updateOne: { filter: { _id: conversation }, update: { ...extra, $inc: { rev: 1 } } } },
], { session, ordered: true });

// Joins the ingestion transaction, which already holds this customer's phone fence.
export async function recordIncomingMessage({ event, phoneNumber, lead, user, session }) {
  if (!event.account) return null;
  const key = messageKey(event.whatsappMessageId), now = new Date(), contact = { businessName: user.businessName, account: event.account, phoneNumber };
  const identities = [...(key ? [{ messageKey: key }] : []), ...(event.providerRecordId ? [{ provider: event.provider, providerRecordId: event.providerRecordId }, ...(event.provider === "wati" ? [{ watiRecordId: event.providerRecordId }] : [])] : [])];
  if (identities.length) {
    const prior = await Message.findOne({ businessName: user.businessName, account: event.account, $or: identities }).session(session);
    if (prior) {
      // History may know only Wati's record ID. Enrich it when a verified live
      // event supplies the WhatsApp ID, so a later Meta delivery joins it too.
      const ids = { ...(!prior.messageKey && key ? { messageKey: key, whatsappMessageId: event.whatsappMessageId } : {}),
        ...(!prior.providerRecordId && event.providerRecordId && prior.provider === event.provider ? { providerRecordId: event.providerRecordId } : {}),
        ...(event.provider === "wati" && prior.provider !== "wati" && !prior.watiRecordId && event.providerRecordId ? { watiRecordId: event.providerRecordId } : {}) };
      if (Object.keys(ids).length) await Message.updateOne({ _id: prior._id }, { $set: ids, $inc: { rev: 1 } }, { session });
      return null;
    }
  }
  const at = new Date(event.eventTimestamp), content = event.content || { type: event.message ? "text" : "unsupported", text: event.message };
  if (!Number.isFinite(+at) || at.getUTCFullYear() < 2000 || +at > +now + 300000) throw new ApiError(400, "A valid provider message timestamp is required.");
  let conversation = await Conversation.findOne(contact).session(session);
  if (!conversation) [conversation] = await Conversation.create([{ ...contact, company: user._id, provider: event.provider, lead: lead || null, customerName: event.customerName || null, lastMessageAt: at }], { session });
  const linked = lead || conversation.lead;
  const [message] = await Message.create([{ ...content, conversation: conversation._id, businessName: user.businessName, lead: linked, provider: event.provider, account: event.account, direction: "incoming",
    replyTo: event.replyToMessageId, whatsappMessageId: event.whatsappMessageId, ...(key ? { messageKey: key } : {}), ...(event.providerRecordId ? { providerRecordId: event.providerRecordId } : {}),
    senderName: event.customerName, status: "received", sentAt: at }], { session });
  const word = content.type === "text" && content.text?.trim().toLowerCase();
  await showLatest(conversation._id, message, { $max: { lastIncomingAt: at }, $set: { lastIncomingSavedAt: now, archivedAt: null, ...(linked ? { lead: linked } : {}), ...(event.customerName ? { customerName: event.customerName } : {}),
    ...(["stop", "unsubscribe"].includes(word) ? { optedOutAt: at } : ["start", "subscribe"].includes(word) ? { optedOutAt: null } : {}) } }, session);
  return { conversation: conversation._id, message: message._id, media: message.attachment?.state === "pending" };
}
export function announceIncoming(businessName, saved) {
  tell(businessName, saved.conversation, saved.message);
  if (saved.media && process.env.NODE_ENV !== "test") void storeIncomingMedia(saved.message).catch(() => {}); // The worker tries again.
}
// A manager decided which enquiry an unclear message belongs to.
export async function linkReviewedMessage(event, lead, session) {
  const key = messageKey(event.whatsappMessageId), message = key || event.providerRecordId ? await Message.findOneAndUpdate({ businessName: event.businessName, lead: null, direction: "incoming",
    $or: [...(key ? [{ messageKey: key }] : []), ...(event.providerRecordId ? [{ provider: event.provider, providerRecordId: event.providerRecordId }] : [])] }, { $set: { lead }, $inc: { rev: 1 } }, { session }).lean() : null;
  if (message) await Conversation.updateOne({ _id: message.conversation }, { $set: { lead }, $inc: { rev: 1 } }, { session });
  return message?.conversation || null;
}

// ---------- Delivery receipts ----------
const FROM = { sent: ["pending", "unconfirmed", "accepted"], delivered: ["pending", "unconfirmed", "accepted", "sent", "failed"], read: ["pending", "unconfirmed", "accepted", "sent", "failed", "delivered"], failed: ["pending", "unconfirmed", "accepted", "sent"] };
const refsOf = item => [item.whatsappMessageId && `w:${messageKey(item.whatsappMessageId)}`, item.providerRecordId && `r:${item.providerRecordId}`, item.localMessageId && `l:${item.localMessageId}`].filter(Boolean);
const failureOf = failure => ({ code: failure?.code || "provider_failed", message: providerReason(Number(failure?.code), failure?.message) });

async function applyStatus(message, receipt) {
  // A late failure of an earlier attempt says nothing about the current one.
  if (receipt.status === "failed" && receipt.localMessageId && message.localIds?.length && message.localIds.at(-1) !== receipt.localMessageId) return false;
  const set = { status: receipt.status, ...(receipt.status === "failed" ? { failure: failureOf(receipt.failure) } : receipt.status === "sent" ? {} : { [`${receipt.status}At`]: receipt.at }) };
  const ids = { ...(!message.whatsappMessageId && receipt.whatsappMessageId ? { whatsappMessageId: receipt.whatsappMessageId, messageKey: messageKey(receipt.whatsappMessageId) } : {}),
    ...(!message.providerRecordId && receipt.providerRecordId && (!receipt.provider || message.provider === receipt.provider) ? { providerRecordId: receipt.providerRecordId } : {}),
    ...(receipt.provider === "wati" && message.provider !== "wati" && !message.watiRecordId && receipt.providerRecordId ? { watiRecordId: receipt.providerRecordId } : {}) };
  if (Object.keys(ids).length) await Message.updateOne({ _id: message._id }, { $set: ids, $inc: { rev: 1 } }).catch(error => { if (error.code !== 11000) throw error; });
  const updated = await Message.findOneAndUpdate({ _id: message._id, status: { $in: FROM[receipt.status] } }, { $set: set, $inc: { rev: 1 }, ...(receipt.status === "failed" ? {} : { $unset: { failure: 1 } }) }, { returnDocument: "after" }).lean();
  if (!updated) { if (Object.keys(ids).length) tell(message.businessName, message.conversation, message._id); return false; }
  await Conversation.updateOne({ _id: updated.conversation, "lastMessage.id": updated._id }, { $set: { "lastMessage.status": updated.status }, $inc: { rev: 1 } });
  if (receipt.failure?.code === "131050") await Conversation.updateOne({ _id: updated.conversation }, { $set: { optedOutAt: receipt.at } });
  tell(updated.businessName, updated.conversation, updated._id);
  if (updated.lead && receipt.status !== "sent") await recordActivityOnce({ businessName: updated.businessName, lead: updated.lead, conversation: updated.conversation, category: "message", type: `message.${receipt.status}`,
    actorName: providerName(updated.provider), source: updated.provider, at: receipt.at, detail: preview(updated), ref: `status:${updated._id}:${updated.localIds?.length || 0}:${receipt.status}` });
  return true;
}
const storedReceipt = event => ({ status: event.status, at: event.at, failure: event.failure?.message || event.failure?.code ? event.failure : undefined, whatsappMessageId: event.whatsappMessageId, providerRecordId: event.providerRecordId,
  provider: event.provider, localMessageId: event.refs.find(ref => ref.startsWith("l:"))?.slice(2) });

export async function reconcileMessageReceipts(message) {
  const refs = [...refsOf(message), ...(message.localIds || []).map(id => `l:${id}`), ...(message.watiRecordId ? [`r:${message.watiRecordId}`] : [])];
  if (!refs.length) return;
  for (const event of await MessageEvent.find({ businessName: message.businessName, account: message.account, refs: { $in: refs } }).limit(100).lean()) {
    await applyStatus(await Message.findById(message._id).lean(), storedReceipt(event));
  }
}

// Someone replied from WATI itself, or a WATI bot did. New threads use only the
// verified business/account and conservative existing lead matching.
async function recordOutsideMessage(receipt, { provider, account, businessName, user }) {
  const { phoneNumber, senderName, ...content } = receipt.sent;
  const contact = { businessName, account, phoneNumber };
  let conversation = await Conversation.findOne(contact).lean();
  if (!conversation && user?.businessName === businessName) {
    // An agent can write from WATI before opening this thread in My Sawari.
    // Reuse one visible active enquiry; ambiguous/no matches stay unassigned.
    const matches = await VercelLead.find({ ...await leadManagementScope(user), mobileNumber: { $in: phoneForms(phoneNumber) }, status: { $nin: CLOSED_LEAD_STATUSES } }).select("_id").limit(2).lean();
    try {
      conversation = await Conversation.findOneAndUpdate(contact, { $setOnInsert: { provider, company: user._id,
        lead: matches.length === 1 ? matches[0]._id : null, lastMessageAt: receipt.at } }, { upsert: true, returnDocument: "after", writeConcern: { w: "majority" } }).lean();
    } catch (error) { if (error.code !== 11000) throw error; conversation = await Conversation.findOne(contact).lean(); }
  }
  if (!conversation) return null;
  if (content.type === "template") {
    // Wati returns a template's ID only in its answer, which this receipt can overtake.
    const ours = await Message.findOne({ conversation: conversation._id, direction: "outgoing", type: "template", "template.name": content.template.name, status: { $in: ["pending", "unconfirmed"] } }).sort({ createdAt: -1 }).lean();
    // A template name is not a message identity. Wait for a stable local,
    // provider or WhatsApp ID instead of attributing an unrelated send to it.
    if (ours) throw new ApiError(503, "Outgoing message identity is still being reconciled. Retry this webhook.");
  }
  const key = messageKey(receipt.whatsappMessageId);
  try {
    let message;
    await mongoose.connection.transaction(async session => {
      [message] = await Message.create([{ ...content, conversation: conversation._id, businessName, lead: conversation.lead, provider, account, direction: "outgoing", senderName: senderName || providerName(provider), status: "sent",
        sentAt: receipt.at, whatsappMessageId: receipt.whatsappMessageId, ...(key ? { messageKey: key } : {}), ...(receipt.providerRecordId ? { providerRecordId: receipt.providerRecordId } : {}), ...(receipt.localMessageId ? { localIds: [receipt.localMessageId] } : {}) }], { session });
      await showLatest(conversation._id, message, {}, session);
      if (conversation.lead) await recordActivity([{ businessName, lead: conversation.lead, conversation: conversation._id, category: "message", type: "message.sent", actorName: message.senderName, source: provider, at: message.sentAt, detail: preview(message), ref: `sent:${message._id}` }], { session });
    }, { writeConcern: { w: "majority" } });
    announceIncoming(businessName, { conversation: conversation._id, message: message._id, media: message.attachment?.state === "pending" });
    return message.toObject();
  } catch (error) { if (error.code !== 11000) throw error; return null; }
}

export async function applyReceipts(receipts, { provider, account, businessName, user }) {
  if (!receipts.length || !account || !businessName || !await conversationStoreReady()) return 0;
  let applied = 0;
  for (const receipt of receipts) {
    const refs = refsOf(receipt);
    try {
      await MessageEvent.create({ businessName, key: `${provider}:${refs[0]}:${receipt.status}`, refs, provider, account, status: receipt.status, failure: receipt.failure, at: receipt.at,
        whatsappMessageId: receipt.whatsappMessageId || undefined, providerRecordId: receipt.providerRecordId || undefined });
    } catch (error) { if (error.code !== 11000) throw error; } // Seen before; applying it again changes nothing.
    const find = [receipt.whatsappMessageId && { messageKey: messageKey(receipt.whatsappMessageId) }, receipt.providerRecordId && { provider, providerRecordId: receipt.providerRecordId }, provider === "wati" && receipt.providerRecordId && { watiRecordId: receipt.providerRecordId }, receipt.localMessageId && { localIds: receipt.localMessageId }].filter(Boolean);
    if (!find.length) continue;
    const message = await Message.findOne({ businessName, account, direction: "outgoing", $or: find }).lean() || receipt.sent && await recordOutsideMessage(receipt, { provider, account, businessName, user });
    if (!message) continue;
    if (await applyStatus(message, { ...receipt, provider })) applied++;
    // Receipts that came first can now be matched through the IDs this one added.
    for (const event of await MessageEvent.find({ businessName, account, refs: { $in: refs }, status: { $ne: receipt.status } }).lean()) await applyStatus(await Message.findById(message._id).lean(), storedReceipt(event));
  }
  return applied;
}

// ---------- Reading ----------
export const LEAD_FIELDS = { leadId: 1, customerName: 1, mobileNumber: 1, source: 1, status: 1, priority: 1, leadOwner: 1, vehicleName: 1, nextFollowupDate: 1, isDeleted: 1, updatedAt: 1, __v: 1 };
const leadRow = (lead, people) => lead && { id: String(lead._id), leadId: lead.leadId || null, customerName: lead.customerName || null, phoneNumber: lead.mobileNumber, source: lead.source, status: lead.status, priority: lead.priority,
  leadOwner: lead.leadOwner ? { _id: String(lead.leadOwner), fullName: people.get(String(lead.leadOwner)) || null } : null, vehicleName: lead.vehicleName || null, nextFollowupDate: lead.nextFollowupDate || null, version: lead.__v ?? 0 };
export function sendingState(conversation, now = Date.now()) {
  const config = messagingConfig(conversation.provider), connected = config.ready && (!config.account || config.account === conversation.account);
  const windowEndsAt = conversation.lastIncomingAt ? new Date(conversation.lastIncomingAt.getTime() + WINDOW_MS) : null;
  return { connected, windowEndsAt, optedOut: Boolean(conversation.optedOutAt), open: Boolean(windowEndsAt && windowEndsAt > now) };
}
const conversationRow = (conversation, lead, people, unread) => ({ id: String(conversation._id), provider: conversation.provider, account: conversation.account, phoneNumber: conversation.phoneNumber,
  customerName: lead?.customerName || conversation.customerName || null, lastMessageAt: conversation.lastMessageAt, lastMessage: conversation.lastMessage?.id ? { ...conversation.lastMessage, id: String(conversation.lastMessage.id) } : null,
  archived: Boolean(conversation.archivedAt), rev: conversation.rev, unread, messaging: sendingState(conversation), lead: leadRow(lead, people),
  history: conversation.watiHistory?.conversationId ? { available: true, lastSyncedAt: conversation.watiHistory.lastSyncedAt || null, complete: conversation.watiHistory.complete === true } : null });

export async function conversationRows(rows, unreadOf) {
  const people = await personNames(rows[0]?.businessName, rows.map(row => row.lead?.leadOwner));
  return rows.map(({ lead, ...conversation }) => conversationRow(conversation, lead, people, unreadOf(conversation)));
}
export async function messageRows(messages, { bookingReferences = false } = {}) {
  const keys = messages.filter(message => message.replyTo).map(message => messageKey(message.replyTo));
  const [people, replies] = await Promise.all([personNames(messages[0]?.businessName, messages.map(message => message.sentBy)),
    keys.length ? Message.find({ businessName: messages[0].businessName, messageKey: { $in: keys }, conversation: { $in: messages.map(message => message.conversation) } }).select("messageKey text type direction attachment.name").lean() : []]);
  const quoted = new Map(replies.map(message => [message.messageKey, message]));
  return messages.map(message => {
    const reply = message.replyTo ? quoted.get(messageKey(message.replyTo)) : null;
    return { id: String(message._id), conversation: String(message.conversation), direction: message.direction, type: message.type, text: message.text, template: message.template?.name || null,
      attachment: message.attachment?.state ? { state: message.attachment.state, name: message.attachment.name || null, mimeType: message.attachment.mimeType || null, size: message.attachment.size || null } : null,
      reply: message.replyTo ? { id: reply ? String(reply._id) : null, direction: reply?.direction || null, preview: reply ? preview(reply) : "Earlier message" } : null,
      provider: message.provider, status: message.status, failure: ["failed", "unconfirmed"].includes(message.status) ? message.failure || null : null,
      notification: message.notification?.type ? { type: message.notification.type, ...(bookingReferences ? { bookingReference: message.notification.booking ? String(message.notification.booking) : null, handoverReference: message.notification.handover ? String(message.notification.handover) : null } : {}) } : null,
      sentBy: message.direction === "outgoing" ? { id: message.sentBy ? String(message.sentBy) : null, name: people.get(String(message.sentBy)) || message.senderName || null } : null,
      canReply: Boolean(message.whatsappMessageId), clientKey: message.clientKey || null, sentAt: message.sentAt, savedAt: message.createdAt, deliveredAt: message.deliveredAt || null, readAt: message.readAt || null, rev: message.rev };
  });
}

const readId = (user, conversation) => `${user}:${conversation}`;
// Unread is personal, as everywhere in Lead Management: messages saved since this
// user last opened the thread, or since they last marked everything as read.
export async function unreadFor(userIds, conversations, floor = null) {
  const ids = conversations.map(item => item._id), counts = new Map();
  if (!ids.length || !userIds.length) return counts;
  const floors = new Map(await Promise.all(userIds.map(async id => [id, floor || await readFloor({ _id: id })])));
  const [reads, messages] = await Promise.all([LeadRead.find({ _id: { $in: userIds.flatMap(user => ids.map(id => readId(user, id))) } }).lean(),
    Message.find({ conversation: { $in: ids }, direction: "incoming", type: { $ne: "system" }, historical: { $ne: true }, createdAt: { $gt: new Date(Math.min(...floors.values())) } }).select("conversation createdAt").sort({ createdAt: -1 }).limit(5000).lean()]);
  const read = new Map(reads.map(row => [row._id, row]));
  for (const user of userIds) for (const id of ids) {
    const state = read.get(readId(user, id)), since = Math.max(floors.get(user), state?.at || 0);
    const count = messages.filter(message => String(message.conversation) === String(id) && message.createdAt > since).length;
    counts.set(readId(user, id), Math.min(MAX_UNREAD, state?.markedUnread ? Math.max(1, count) : count));
  }
  return counts;
}

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
export function decodeCursor(value) {
  if (value === undefined || value === "") return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
    if (Number.isSafeInteger(at) && /^[a-f\d]{24}$/.test(id)) return { at: new Date(at), id: new mongoose.Types.ObjectId(id) };
  } catch { /* Reported below. */ }
  throw new ApiError(400, "Invalid page cursor.");
}
export const cursorOf = (at, id) => encode([at.getTime(), String(id)]);
const older = (field, cursor) => cursor ? [{ $or: [{ [field]: { $lt: cursor.at } }, { [field]: cursor.at, _id: { $lt: cursor.id } }] }] : [];
const leadLookup = scope => [{ $lookup: { from: VercelLead.collection.name, localField: "lead", foreignField: "_id", as: "__lead", pipeline: [{ $match: scope }, { $project: LEAD_FIELDS }] } },
  { $set: { __review: { $eq: [{ $ifNull: ["$lead", null] }, null] }, lead: { $first: "$__lead" } } }];

export async function listConversations(user, query) {
  await requireStore();
  const [access, scope, floor, marked] = await Promise.all([leadAccess(user), leadManagementScope(user), readFloor(user), query.cursor ? [] : markedUnread(user)]);
  const cursor = decodeCursor(query.cursor);
  const match = { businessName: user.businessName, ...(query.lead ? {} : { archivedAt: query.archived ? { $ne: null } : null }), ...(query.provider ? { provider: query.provider } : {}) };
  const visible = access.all ? { $or: [{ "lead._id": { $exists: true } }, { __review: true }] } : { "lead._id": { $exists: true } };
  const filters = [];
  for (const field of ["status", "priority"]) if (query[field]) filters.push({ [`lead.${field}`]: query[field] });
  if (query.leadOwner) filters.push(query.leadOwner === "unassigned" ? { "lead._id": { $exists: true }, "lead.leadOwner": null } : { "lead.leadOwner": objectId(query.leadOwner, "lead owner") });
  if (query.lead) match.lead = objectId(query.lead);
  if (query.q) {
    const words = { $regex: escapeRegex(query.q), $options: "i" }, digits = { $regex: escapeRegex(phoneSearch(query.q)) };
    // Message text comes from the text index, newest first and bounded.
    const found = await Message.aggregate([{ $match: { businessName: user.businessName, $text: { $search: `"${query.q.replace(/["\\]/g, " ")}"` } } }, { $sort: { sentAt: -1 } }, { $limit: 2000 }, { $group: { _id: "$conversation" } }]).option({ maxTimeMS: 10000 });
    filters.push({ $or: [{ customerName: words }, { "lead.customerName": words }, { "lead.leadId": words }, { phoneNumber: digits }, { _id: { $in: found.map(row => row._id) } }] });
  }
  const readState = [{ $set: { __read: { $concat: [`${user._id}:`, { $toString: "$_id" }] } } }, { $lookup: { from: LeadRead.collection.name, localField: "__read", foreignField: "_id", as: "__read" } },
    { $set: { __unread: { $or: [{ $eq: [{ $first: "$__read.markedUnread" }, true] }, { $gt: ["$lastIncomingSavedAt", { $max: [floor, { $first: "$__read.at" }] }] }] } } }];
  // Reads the inbox in index order and stops as soon as one page is filled.
  const base = [{ $match: match }, { $sort: { lastMessageAt: -1, _id: -1 } }];
  const [rows, [waiting]] = await Promise.all([
    Conversation.aggregate([...base, ...older("lastMessageAt", cursor).map($match => ({ $match })), ...leadLookup(scope), { $match: { $and: [visible, ...filters] } },
      ...(query.read ? [...readState, { $match: { __unread: query.read === "unread" } }] : []), { $limit: PAGE + 1 }]).option({ maxTimeMS: 15000 }),
    cursor ? [null] : Conversation.aggregate([{ $match: { businessName: user.businessName, archivedAt: null, $or: [{ lastIncomingSavedAt: { $gt: floor } }, { _id: { $in: marked } }] } },
      ...readState, { $match: { __unread: true } }, ...leadLookup(scope), { $match: visible }, { $limit: MAX_UNREAD }, { $count: "count" }]).option({ maxTimeMS: 10000 }),
  ]);
  const page = rows.slice(0, PAGE), counts = await unreadFor([String(user._id)], page, floor), last = page.at(-1);
  return { data: await conversationRows(page, item => counts.get(readId(user._id, item._id)) || 0), nextCursor: rows.length > PAGE ? cursorOf(last.lastMessageAt, last._id) : null, ...(cursor ? {} : { unreadConversations: waiting?.count || 0 }) };
}
const markedUnread = async user => (await LeadRead.find({ _id: { $gt: `${user._id}:`, $lt: `${user._id};` }, markedUnread: true }).select("_id").limit(500).lean()).map(row => new mongoose.Types.ObjectId(row._id.split(":")[1]));

// The one access check: a thread is as visible as the lead it belongs to.
export async function findConversation(user, id) {
  await requireStore();
  const [access, scope] = await Promise.all([leadAccess(user), leadManagementScope(user)]);
  const [found] = await Conversation.aggregate([{ $match: { _id: objectId(id, "conversation ID"), businessName: user.businessName } },
    { $lookup: { from: VercelLead.collection.name, localField: "lead", foreignField: "_id", as: "__lead", pipeline: [{ $match: scope }, { $project: LEAD_FIELDS }] } }]);
  const { __lead, ...conversation } = found || {}, lead = conversation.lead ? __lead[0] || null : null;
  if (!found || (conversation.lead ? !lead : !access.all)) throw new ApiError(404, "Conversation not found.");
  return { conversation, lead, access };
}
// Reads that can start before the access check answers. Its refusal is reported
// first, and nothing that was read is used then.
const alongside = read => { const result = read(); result.catch(() => {}); return result; };
export async function describeConversation(user, id) {
  const unread = alongside(async () => unreadFor([String(user._id)], [{ _id: objectId(id) }]));
  const { conversation, lead } = await findConversation(user, id), counts = await unread;
  return (await conversationRows([{ ...conversation, lead }], () => counts.get(readId(user._id, conversation._id)) || 0))[0];
}
export async function listMessages(user, id, { cursor, q }) {
  const limit = q ? 50 : HISTORY_PAGE, reading = alongside(async () => {
    const before = decodeCursor(cursor);
    return Message.find({ conversation: objectId(id), businessName: user.businessName, ...(q ? { text: { $regex: escapeRegex(q), $options: "i" } } : {}), ...(before ? { $and: older("sentAt", before) } : {}) })
      .sort({ sentAt: -1, _id: -1 }).limit(limit + 1).maxTimeMS(10000).lean();
  });
  await findConversation(user, id);
  const rows = await reading;
  const page = rows.slice(0, limit), last = page.at(-1);
  const { effectivePermissions } = await resolveUserPermissions(user);
  return { data: await messageRows(page, { bookingReferences: effectivePermissions["page.bookings.view"] === true }), nextCursor: rows.length > limit ? cursorOf(last.sentAt, last._id) : null };
}
export async function setConversationRead(user, id, read) {
  const reading = alongside(() => readFloor(user));
  const { conversation } = await findConversation(user, id), _id = readId(user._id, conversation._id), floor = await reading;
  await LeadRead.updateOne({ _id }, read ? { $max: { at: new Date() }, $unset: { markedUnread: 1 } } : { $set: { markedUnread: true }, $setOnInsert: { at: new Date(0) } }, { upsert: true });
  if (read && conversation.lead) await markLeadRead(user, conversation.lead, floor); // The bell and lead list follow.
  const unread = (await unreadFor([String(user._id)], [conversation], floor)).get(_id) || 0;
  announceConversationRead(user._id, String(conversation._id), unread);
  return { unread, lead: conversation.lead };
}
export async function setConversationArchived(user, id, archived) {
  const { conversation } = await findConversation(user, id);
  if (Boolean(conversation.archivedAt) !== archived) {
    const changed = await Conversation.updateOne({ _id: conversation._id, archivedAt: conversation.archivedAt }, { $set: { archivedAt: archived ? new Date() : null }, $inc: { rev: 1 } });
    if (changed.modifiedCount && conversation.lead) await recordActivity([{ businessName: user.businessName, lead: conversation.lead, conversation: conversation._id, category: "message", type: archived ? "conversation.archived" : "conversation.reopened", actor: user._id, actorName: await actorName(user), source: "dashboard" }]);
    tell(user.businessName, conversation._id);
  }
  return describeConversation(user, id);
}

// ---------- Sending ----------
const templatesFor = async conversation => { try { return await listTemplates(conversation.provider); } catch (error) { if (error instanceof MessagingError) throw problem(409, "NOT_CONNECTED", error.message); throw error; } };
export async function conversationTemplates(user, id) { return templatesFor((await findConversation(user, id)).conversation); }

function checkPolicy(conversation, isTemplate) {
  const state = sendingState(conversation);
  if (!state.connected) throw problem(409, "NOT_CONNECTED", `${providerName(conversation.provider)} is not connected for sending from this number. Ask an administrator to finish its setup.`);
  if (!isTemplate && !state.open) throw problem(409, "TEMPLATE_REQUIRED", "The 24-hour reply window has closed. Send an approved template to continue.");
  if (isTemplate && state.optedOut) throw problem(409, "OPTED_OUT", "This customer asked not to receive messages. You can reply when they write again.");
}
async function templateContent(conversation, input) {
  const { name, language, parameters = {} } = input || {};
  if (typeof name !== "string" || !parameters || typeof parameters !== "object" || Array.isArray(parameters)) throw new ApiError(400, "Choose a template.");
  const template = (await templatesFor(conversation)).find(item => item.name === name && (item.language === language || language == null));
  if (!template) throw new ApiError(400, "This template is no longer approved. Choose another one.");
  if (!template.sendable) throw new ApiError(400, template.reason);
  const values = template.parameters.map(key => {
    const text = Object.hasOwn(parameters, key) ? parameters[key] : null;
    // WhatsApp refuses template values with line breaks, tabs or long gaps.
    if (typeof text !== "string" || !text.trim() || text.length > 1000 || /[\r\n\t]| {5,}/.test(text)) throw new ApiError(400, `Fill in "${key.replace(/^header\./, "header ")}" on one line, up to 1000 characters.`);
    return { name: key, value: text.trim() };
  });
  return { type: "template", template: { name: template.name, language: template.language, parameters: values }, text: renderTemplate(template, values) };
}

async function finishSend(message, change) {
  const { status, failure, ...ids } = change, set = { ...ids, status, ...(failure ? { failure } : {}) };
  const save = values => Message.findOneAndUpdate({ _id: message._id, status: { $in: ["pending", "unconfirmed"] } }, { $set: values, $inc: { rev: 1 }, ...(failure ? {} : { $unset: { failure: 1 } }) }, { returnDocument: "after" }).lean();
  let saved;
  try { saved = await save(set); }
  catch (error) { if (error.code !== 11000) throw error; saved = await save({ status, ...(failure ? { failure } : {}) }); }
  if (saved) await Conversation.updateOne({ _id: saved.conversation, "lastMessage.id": saved._id }, { $set: { "lastMessage.status": saved.status }, $inc: { rev: 1 } });
  tell(message.businessName, message.conversation, message._id);
  return saved || Message.findById(message._id).lean(); // A receipt was faster.
}
async function deliver(message, conversation, user, bytes = null) {
  const localMessageId = message.localIds.at(-1), log = (type, detail, ref) => message.lead && recordActivityOnce({ businessName: message.businessName, lead: message.lead, conversation: conversation._id, category: "message", type,
    actor: user._id, actorName: user.fullName || "Team member", source: message.provider, detail, ref: `${ref}:${message._id}:${message.localIds.length}` });
  let saved;
  try {
    if (message.attachment?.key && !bytes) {
      try { bytes = await mediaStore.get(message.attachment.key); } catch { throw new MessagingError("The file could not be read from storage. Nothing was sent.", { code: "storage_unavailable" }); }
    }
    const result = await sendMessage(message.provider, { to: conversation.phoneNumber, message, bytes, localMessageId });
    if (result.localMessageId && result.localMessageId !== localMessageId) await Message.updateOne({ _id: message._id }, { $push: { localIds: result.localMessageId } });
    saved = await finishSend(message, { status: "sent", ...(result.whatsappMessageId ? { whatsappMessageId: result.whatsappMessageId, messageKey: messageKey(result.whatsappMessageId) } : {}), ...(result.providerRecordId ? { providerRecordId: result.providerRecordId } : {}) });
    // Receipts that arrived before this answer were kept; apply them now.
    const refs = refsOf({ ...result, localMessageId: result.localMessageId || localMessageId });
    for (const event of await MessageEvent.find({ businessName: message.businessName, refs: { $in: refs } }).sort({ at: 1 }).lean()) await applyStatus(await Message.findById(message._id).lean(), storedReceipt(event));
    await log("message.sent", preview(message), "sent");
  } catch (error) {
    if (!(error instanceof MessagingError)) throw error;
    if (error.optedOut) await Conversation.updateOne({ _id: conversation._id }, { $set: { optedOutAt: new Date() }, $inc: { rev: 1 } });
    saved = await finishSend(message, { status: error.sent === "unknown" ? "unconfirmed" : "failed", failure: { code: error.code, message: error.message } });
    await log(error.sent === "unknown" ? "message.unconfirmed" : "message.failed", error.message, "failed");
  }
  return (await messageRows([await Message.findById(saved._id).lean()]))[0];
}

export async function sendConversationMessage(user, id, input, file = null) {
  const { conversation } = await findConversation(user, id), { clientKey } = input;
  if (typeof clientKey !== "string" || !/^[\w-]{8,64}$/.test(clientKey)) throw new ApiError(400, "A message key is required.");
  // The same key is the same message: a repeated request never sends twice.
  const known = await Message.findOne({ conversation: conversation._id, clientKey }).lean();
  if (known) return { replayed: true, message: (await messageRows([known]))[0] };
  checkPolicy(conversation, Boolean(input.template));
  let content;
  if (input.template) content = await templateContent(conversation, input.template);
  else {
    const limit = file ? 1024 : 4096, text = typeof input.text === "string" ? input.text.trim() : "";
    if (text.length > limit || !file && !text) throw new ApiError(400, file ? "A caption can have up to 1024 characters." : "Write a message of up to 4096 characters.");
    content = { type: "text", text: text || null };
  }
  let replyTo = null;
  if (input.replyTo) {
    if (file && conversation.provider === "wati") throw new ApiError(400, "Wati cannot send a file as a reply. Remove the reply and send again.");
    replyTo = (await Message.findOne({ _id: objectId(input.replyTo, "message ID"), conversation: conversation._id }).select("whatsappMessageId").lean())?.whatsappMessageId;
    if (!replyTo) throw new ApiError(400, "This message cannot be replied to.");
  }
  if (file) {
    const { kind, extension, ...attachment } = checkUpload(file);
    if (kind === "audio" && content.text) throw new ApiError(400, "WhatsApp does not send text with an audio file. Send the text separately.");
    const key = mediaKey(conversation._id, extension);
    try { await mediaStore.put(key, file.buffer); } catch { throw problem(409, "STORAGE_UNAVAILABLE", "The file could not be stored, so it was not sent. Please retry."); }
    content = { ...content, type: kind, attachment: { ...attachment, key, state: "stored" } };
  }
  const _id = new mongoose.Types.ObjectId();
  let message;
  try {
    message = (await Message.create({ _id, ...content, conversation: conversation._id, businessName: conversation.businessName, lead: conversation.lead, provider: conversation.provider, account: conversation.account, direction: "outgoing",
      replyTo, clientKey, localIds: [`${_id}-1`], sentBy: user._id, status: "pending", sentAt: new Date() })).toObject();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return { replayed: true, message: (await messageRows([await Message.findOne({ conversation: conversation._id, clientKey }).lean()]))[0] };
  }
  await showLatest(conversation._id, message);
  tell(conversation.businessName, conversation._id, message._id);
  return { replayed: false, message: await deliver(message, conversation, { _id: user._id, fullName: await actorName(user) }, file?.buffer) };
}

export async function retryMessage(user, messageId, confirmed) {
  const current = await Message.findOne({ _id: objectId(messageId, "message ID"), businessName: user.businessName, direction: "outgoing" }).lean();
  if (!current) throw new ApiError(404, "Message not found.");
  const { conversation } = await findConversation(user, String(current.conversation));
  if (current.status === "unconfirmed" && !confirmed) throw problem(409, "CONFIRM_RETRY", "This message may already have been sent. Confirm to send it again.");
  if (!["failed", "unconfirmed"].includes(current.status) || !current.clientKey) throw problem(409, "NOT_RETRYABLE", "Only a failed message can be sent again.");
  checkPolicy(conversation, current.type === "template");
  // Only one of several simultaneous retries gets past this change.
  const message = await Message.findOneAndUpdate({ _id: current._id, status: current.status, rev: current.rev }, { $set: { status: "pending" }, $unset: { failure: 1, whatsappMessageId: 1, messageKey: 1, providerRecordId: 1 },
    $push: { localIds: `${current._id}-${(current.localIds?.length || 0) + 1}` }, $inc: { rev: 1 } }, { returnDocument: "after" }).lean();
  if (!message) throw problem(409, "NOT_RETRYABLE", "This message is already being sent.");
  await Conversation.updateOne({ _id: conversation._id, "lastMessage.id": message._id }, { $set: { "lastMessage.status": "pending" }, $inc: { rev: 1 } });
  tell(conversation.businessName, conversation._id, message._id);
  return deliver(message, conversation, { _id: user._id, fullName: await actorName(user) });
}

// Opens a lead's thread, or an empty one so an approved template can be sent first.
export async function openLeadConversation(user, leadId, provider) {
  await requireStore();
  const lead = await VercelLead.findOne({ ...await leadManagementScope(user), _id: objectId(leadId) }).select("mobileNumber customerName status").lean();
  if (!lead) throw new ApiError(404, "Lead not found.");
  const config = messagingConfig(provider);
  if (!config.ready || !config.account) throw problem(409, "NOT_CONNECTED", `${providerName(provider)} is not connected for sending. Ask an administrator to finish its setup.`);
  if (!/^\+[1-9]\d{6,14}$/.test(lead.mobileNumber || "")) throw new ApiError(400, "This lead needs a phone number with a country code.");
  const contact = { businessName: user.businessName, account: config.account, phoneNumber: lead.mobileNumber };
  const existing = await Conversation.findOne(contact).lean();
  // Another active enquiry already uses this number: never take its thread away.
  if (existing?.lead && String(existing.lead) !== String(lead._id)) {
    const other = await VercelLead.findOne({ _id: existing.lead }).select("status isDeleted").lean();
    if (other && !other.isDeleted && !CLOSED_LEAD_STATUSES.includes(other.status)) throw problem(409, "LINKED_ELSEWHERE", "This number's conversation belongs to another open lead.");
  }
  const now = new Date();
  const saved = await Conversation.findOneAndUpdate(contact, { $set: { lead: lead._id }, $setOnInsert: { provider, company: user._id, customerName: lead.customerName, lastMessageAt: now }, $inc: { rev: 1 } }, { upsert: true, returnDocument: "after" }).lean();
  tell(user.businessName, saved._id);
  return describeConversation(user, String(saved._id));
}

// ---------- Files ----------
// Meta keeps a received file for days only, so it is copied to our own storage.
export async function storeIncomingMedia(id = null) {
  const now = new Date(), due = { "attachment.state": "pending", "attachment.nextAttemptAt": { $lte: now }, ...(id ? { _id: id } : {}) };
  // The next attempt is booked first: a crash or a second server cannot repeat this one.
  const message = await Message.findOneAndUpdate(due, [{ $set: { "attachment.attempts": { $add: [{ $ifNull: ["$attachment.attempts", 0] }, 1] },
    "attachment.nextAttemptAt": { $add: ["$$NOW", { $multiply: [60000, { $pow: [2, { $ifNull: ["$attachment.attempts", 0] }] }] }] } } }], { returnDocument: "after", updatePipeline: true }).lean();
  if (!message) return null;
  const finish = async values => { const saved = await Message.findOneAndUpdate({ _id: message._id }, { $set: Object.fromEntries(Object.entries(values).map(([key, item]) => [`attachment.${key}`, item])), $inc: { rev: 1 } }, { returnDocument: "after" }).lean(); tell(message.businessName, message.conversation, message._id); return saved; };
  try {
    const bytes = message.historical && message.provider === "wati" ? await downloadHistoryMedia(message, await Conversation.findById(message.conversation).lean()) : await downloadMedia(message.provider, message.attachment.providerRef);
    const found = sniffFile(bytes, message.attachment.name);
    // Unknown content is kept, but only ever offered as a download.
    const [mimeType, extension] = found || ["application/octet-stream", "bin"], key = mediaKey(message.conversation, extension);
    await mediaStore.put(key, bytes);
    return finish({ state: "stored", key, mimeType, size: bytes.length, name: fileName(message.attachment.name || message.type, extension) });
  } catch { return message.attachment.attempts >= MAX_MEDIA_ATTEMPTS ? finish({ state: "failed" }) : message; }
}
export async function readMessageFile(user, messageId) {
  let message = await Message.findOne({ _id: objectId(messageId, "message ID"), businessName: user.businessName, "attachment.state": { $exists: true } }).lean();
  if (!message) throw new ApiError(404, "File not found.");
  await findConversation(user, String(message.conversation));
  if (message.attachment.state === "pending") message = await storeIncomingMedia(message._id) || message;
  if (message.attachment.state !== "stored") throw problem(409, "FILE_UNAVAILABLE", message.attachment.state === "failed" ? "This file is no longer available from the provider." : "This file is still being fetched. Try again in a minute.");
  try { return { bytes: await mediaStore.get(message.attachment.key), ...message.attachment }; }
  catch { throw problem(409, "FILE_UNAVAILABLE", "The file could not be read. Please retry."); }
}

// ---------- Background work ----------
export function startConversationWorker(intervalMs = 30_000) {
  let running = null, stopped = false, timer = null;
  const work = async () => {
    if (!await conversationStoreReady()) return;
    // The server stopped while sending: nobody knows whether it went out.
    for (const message of await Message.find({ status: "pending", updatedAt: { $lt: new Date(Date.now() - STALE_SEND_MS) } }).limit(100).lean()) {
      await finishSend(message, { status: "unconfirmed", failure: { code: "unconfirmed", message: "Sending was interrupted. The message may have been sent." } });
    }
    for (let count = 0; count < 20 && !stopped; count++) if (!await storeIncomingMedia()) break;
  };
  const tick = () => { running = work().catch(error => console.error("[lead-conversation] background work failed:", error?.name || "Error")).finally(() => { if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref(); } }); };
  timer = setTimeout(tick, 5_000); timer.unref();
  return async () => { stopped = true; clearTimeout(timer); await running; };
}
