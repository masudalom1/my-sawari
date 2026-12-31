// Creates the Lead Conversation collections and indexes, then copies messages
// already saved in the provider event ledger into conversations. Only adds data:
// no lead, event or existing record is changed. Safe to run again.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CONVERSATION_COLLECTION, CONVERSATION_INDEXES, MESSAGE_COLLECTION } from "../src/integrations/conversation-indexes.js";
import { LEAD_EVENT_COLLECTION } from "../src/integrations/event-indexes.js";
import { normalizeLeadPhone } from "../shared/leadValidation.mjs";

export async function applyConversationIndexes(db) {
  const result = {};
  for (const [name, indexes] of Object.entries(CONVERSATION_INDEXES)) result[name] = await db.collection(name).createIndexes(indexes);
  return result;
}
const ledger = { kind: "event", eventType: "incoming_message", status: { $in: ["processed", "needs_review"] }, reviewReason: { $ne: "conflicting_message_identities" } };
export const backfillAccounts = (env = process.env) => ({ wati: normalizeLeadPhone(env.WATI_PHONE_NUMBER || ""),
  "whatsapp-business": normalizeLeadPhone(env.WHATSAPP_PHONE_NUMBER || "") || (env.WHATSAPP_PHONE_NUMBER_ID ? `meta:${env.WHATSAPP_PHONE_NUMBER_ID}` : null) });

export async function backfillConversations(db, accounts) {
  const conversations = db.collection(CONVERSATION_COLLECTION), messages = db.collection(MESSAGE_COLLECTION), counts = { copied: 0, present: 0, skipped: 0 };
  for await (const event of db.collection(LEAD_EVENT_COLLECTION).find(ledger).sort({ eventTimestamp: 1, _id: 1 })) {
    const account = accounts[event.provider];
    if (!account || !event.phoneNumber || !event.eventTimestamp || !event.createdBy) { counts.skipped++; continue; }
    const { businessName, provider, phoneNumber } = event, at = event.eventTimestamp, saved = event.createdAt || at, now = new Date(), contact = { businessName, account, phoneNumber };
    const messageKey = event.whatsappMessageId ? createHash("sha256").update(event.whatsappMessageId).digest("hex") : null, lead = event.status === "processed" ? event.lead || null : null;
    const identity = [...(messageKey ? [{ messageKey }] : []), ...(event.providerRecordId ? [{ provider, providerRecordId: event.providerRecordId }] : []), { ledgerEvent: event._id }];
    if (await messages.findOne({ businessName, account, $or: identity }, { projection: { _id: 1 } })) { counts.present++; continue; }
    await conversations.updateOne(contact, { $setOnInsert: { company: event.createdBy, provider, lead: null, customerName: null, lastMessageAt: new Date(0), lastMessage: {}, lastIncomingAt: null, lastIncomingSavedAt: null, optedOutAt: null, archivedAt: null, rev: 0, createdAt: now, updatedAt: now } }, { upsert: true });
    const conversation = await conversations.findOne(contact), type = event.message ? "text" : "unsupported";
    const message = { conversation: conversation._id, businessName, lead, provider, account, direction: "incoming", type, text: event.message || null, replyTo: event.replyToMessageId || null, whatsappMessageId: event.whatsappMessageId || null,
      ...(messageKey ? { messageKey } : {}), ...(event.providerRecordId ? { providerRecordId: event.providerRecordId } : {}), ledgerEvent: event._id, sentBy: null, senderName: event.customerName || null, status: "received", sentAt: at, rev: 0, createdAt: saved, updatedAt: saved };
    let insertedId;
    try { ({ insertedId } = await messages.insertOne(message)); }
    catch (error) { if (error.code !== 11000) throw error; counts.present++; continue; } // A live webhook was faster.
    await conversations.updateOne({ _id: conversation._id }, { $max: { lastIncomingAt: at, lastIncomingSavedAt: saved }, $inc: { rev: 1 } });
    await conversations.updateOne({ _id: conversation._id, lastMessageAt: { $lte: at } }, { $set: { lastMessageAt: at, ...(lead ? { lead } : {}), ...(event.customerName ? { customerName: event.customerName } : {}),
      lastMessage: { id: insertedId, direction: "incoming", type, preview: event.message?.replace(/\s+/g, " ").slice(0, 160) || "Unsupported message", status: "received" } } });
    counts.copied++;
  }
  return counts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/migrate-lead-conversations.mjs [--apply]");
  if (!args.includes("--apply")) console.log(JSON.stringify({ mode: "plan", creates: CONVERSATION_INDEXES, then: `copies incoming WhatsApp messages from ${LEAD_EVENT_COLLECTION}` }, null, 2));
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
      console.log(await applyConversationIndexes(mongoose.connection.db));
      console.log(await backfillConversations(mongoose.connection.db, backfillAccounts()));
    } finally { await mongoose.disconnect(); }
  }
}
