import mongoose from "mongoose";
import Conversation from "../models/leadConversation.model.js";
import Message from "../models/leadMessage.model.js";
import Lead from "../models/vercelLead.model.js";
import Job from "../models/leadSyncJob.model.js";
import { leadManagementScope } from "../services/leadManagement.service.js";
import { lockCustomers } from "../services/leadContacts.service.js";
import { messageKey } from "../services/leadConversation.service.js";
import { recordActivity } from "../services/leadActivity.service.js";
import { announceThread } from "../realtime/leadEvents.js";
import { historyDate, historyMessage, historyFailure } from "./wati-history.client.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";

const forms = phone => [phone, phone.slice(1), ...(/^\+91\d{10}$/.test(phone) ? [phone.slice(3), `0${phone.slice(3)}`] : [])];
const scopeChannel = (row, config) => row && row.channel_type?.toLowerCase() === "whatsapp" && row.channel_id === config.channelId && typeof row.id === "string" && row.id.length <= 150 && row.id && typeof row.contact_id === "string";
export async function resolveHistoryConversation(row, target) {
  const { config, user, channel } = target;
  if (!scopeChannel(row, config)) return null;
  const scope = await leadManagementScope(user);
  const known = await Conversation.findOne({ businessName: user.businessName, "watiHistory.workspace": channel.workspace, "watiHistory.conversationId": row.id, account: channel.account }).lean();
  if (known) return { row, phone: known.phoneNumber, lead: known.lead, scope };
  // Listing results expose a contact ID, not a phone. Resolve it only through
  // existing authorized imported contacts; never guess a number or use a
  // contact ID as a conversation ID. Contact import remains independent.
  const contacts = await Lead.find({ ...scope, source: "wati", externalContactId: row.contact_id }).select("mobileNumber").limit(3).lean();
  const numbers = [...new Set(contacts.map(item => item.mobileNumber).filter(Boolean))];
  if (numbers.length !== 1) return null;
  const phone = numbers[0], candidates = await Lead.collection.find({ ...scope, mobileNumber: { $in: forms(phone) }, status: { $nin: CLOSED_LEAD_STATUSES } }, { projection: { _id: 1 } }).limit(2).toArray();
  return { row, phone, scope, lead: candidates.length === 1 ? candidates[0]._id : null };
}

const rank = { pending: 0, unconfirmed: 0, accepted: 0.5, sent: 1, failed: 1, delivered: 2, read: 3 };
const summary = message => ({ id: message._id, direction: message.direction, type: message.type, preview: (message.text || message.attachment?.name || message.type).replace(/\s+/g, " ").slice(0, 160), status: message.status });
// A separate historical path: no live ingestion, lead mutations, opt-out reset,
// archive reset, unread clock, follow-up, notification or send operation.
export async function saveHistoryPage(target, resolved, items, complete, progress = null) {
  const { user, config, channel } = target, { row, phone, scope } = resolved;
  for (let attempt = 0; ; attempt++) {
    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        result = { imported: 0, updated: 0, skipped: 0, conversation: null };
        const checkpoint = async () => {
          if (!progress) return;
          const saved = await Job.updateOne({ _id: progress.id, runId: progress.runId, state: "running" }, {
            $set: { checkpoint: progress.checkpoint, heartbeatAt: new Date() },
            $inc: { fetched: items.length, processed: items.length, imported: result.imported, updated: result.updated, skipped: result.skipped },
          }, { session });
          if (saved.matchedCount !== 1) throw new Error("history_job_lease_lost");
        };
        await lockCustomers([phone], user.businessName, session);
        let conversation = await Conversation.findOne({ businessName: user.businessName, account: channel.account, phoneNumber: phone }).session(session);
        if (conversation?.watiHistory?.workspace && conversation.watiHistory.workspace !== channel.workspace) throw historyFailure("channel_mismatch");
        const incoming = items.map(item => historyMessage(item, row.id)).filter(Boolean);
        const at = incoming.map(item => +item.sentAt).sort((a, b) => b - a)[0] || +historyDate(row.last_updated) || +historyDate(row.started_date);
        if (!at) { result.skipped = items.length; await checkpoint(); return; }
        if (!conversation) [conversation] = await Conversation.create([{ businessName: user.businessName, company: user._id, provider: "wati", account: channel.account, phoneNumber: phone,
          lead: resolved.lead, customerName: typeof row.contact_name === "string" ? row.contact_name.slice(0, 150) : null, lastMessageAt: new Date(at) }], { session });
        if (!conversation.lead && resolved.lead) conversation.lead = resolved.lead;
        if (!conversation.customerName && typeof row.contact_name === "string" && row.contact_name.trim()) conversation.customerName = row.contact_name.trim().slice(0, 150);
        // An existing assigned/closed enquiry link always survives history import.
        const linked = conversation.lead && await Lead.exists({ ...scope, _id: conversation.lead }).session(session) ? conversation.lead : null;
        for (const raw of items) {
          const fields = historyMessage(raw, row.id);
          if (!fields) { result.skipped++; continue; }
          const key = messageKey(fields.whatsappMessageId), identities = [{ provider: "wati", providerRecordId: fields.providerRecordId }, { watiRecordId: fields.providerRecordId },
            ...(key ? [{ messageKey: key }] : []), ...(fields.localIds?.length ? [{ direction: "outgoing", localIds: { $in: fields.localIds } }] : [])];
          let message = await Message.findOne({ businessName: user.businessName, account: channel.account, $or: identities }).session(session);
          if (message) {
            if (String(message.conversation) !== String(conversation._id) || message.direction !== fields.direction) { result.skipped++; continue; }
            let changed = false;
            for (const field of ["whatsappMessageId", "replyTo"]) if (!message[field] && fields[field]) { message[field] = fields[field]; changed = true; }
            const recordField = message.provider === "wati" ? "providerRecordId" : "watiRecordId";
            if (!message[recordField]) { message[recordField] = fields.providerRecordId; changed = true; }
            if (!message.messageKey && key) { message.messageKey = key; changed = true; }
            if (fields.direction === "outgoing" && (rank[fields.status] ?? 0) > (rank[message.status] ?? 0) && fields.status !== "failed" || fields.status === "failed" && ["pending", "unconfirmed", "accepted", "sent"].includes(message.status)) { message.status = fields.status; changed = true; }
            if (changed) { message.rev++; await message.save({ session }); result.updated++; } else result.skipped++;
          } else {
            [message] = await Message.create([{ ...fields, ...(key ? { messageKey: key } : {}), conversation: conversation._id, businessName: user.businessName, lead: linked,
              provider: "wati", account: channel.account, historical: true }], { session });
            result.imported++;
            if (linked) await recordActivity([{ businessName: user.businessName, lead: linked, conversation: conversation._id, category: "message", type: "message.imported",
              actorName: "WATI", source: "wati-history", ref: `history:${message._id}`, at: fields.sentAt, detail: (fields.text || fields.template?.name || fields.type).slice(0, 2000) }], { session });
          }
          if (fields.direction === "incoming" && (!conversation.lastIncomingAt || fields.sentAt > conversation.lastIncomingAt)) conversation.lastIncomingAt = fields.sentAt;
          if (!conversation.lastMessage?.id || String(conversation.lastMessage.id) === String(message._id) || message.sentAt >= conversation.lastMessageAt) { conversation.lastMessageAt = message.sentAt; conversation.lastMessage = summary(message); }
        }
        conversation.watiHistory = { workspace: channel.workspace, channelId: config.channelId, conversationId: row.id, contactId: row.contact_id,
          lastSyncedAt: new Date(), providerUpdatedAt: historyDate(row.last_updated), complete };
        conversation.rev++; await conversation.save({ session }); result.conversation = String(conversation._id);
        // Messages, counters and the next page commit together. A crash cannot
        // advance past unsaved data or lose the count of a committed page.
        await checkpoint();
      }, { writeConcern: { w: "majority" }, timeoutMS: 60000 });
      if (result.conversation) announceThread(user.businessName, result.conversation);
      return result;
    } catch (error) { if (error.code !== 11000 || attempt >= 3) throw error; }
    finally { await session.endSession(); }
  }
}
