// Creates the Lead Conversation collections and indexes, then copies messages
// already saved in the provider event ledger into conversations. Only adds data:
// no lead, event or existing record is changed. Safe to run again.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CONVERSATION_COLLECTION, CONVERSATION_INDEXES, MESSAGE_COLLECTION } from "../src/integrations/conversation-indexes.js";
import { LEAD_EVENT_COLLECTION } from "../src/integrations/event-indexes.js";
import { normalizeLeadPhone } from "../shared/leadValidation.mjs";
import { conversationIndexMatches } from "../src/integrations/conversation-store.js";

export async function applyConversationIndexes(db) {
  // Check every collection before changing any. Never drop a conflicting index
  // or delete duplicates to force a unique constraint through.
  const conflicts = [];
  for (const [name, indexes] of Object.entries(CONVERSATION_INDEXES)) {
    let actual = [];
    try { actual = await db.collection(name).indexes(); }
    catch (error) { if (error.code !== 26) throw error; }
    for (const index of indexes) {
      const stored = actual.find(item => item.name === index.name);
      if (stored && !conversationIndexMatches(stored, index)) conflicts.push({ collection: name, index: index.name, reason: "index_definition_conflict" });
      if (!stored && actual.some(item => conversationIndexMatches({ ...item, name: index.name }, index))) conflicts.push({ collection: name, index: index.name, reason: "equivalent_index_has_different_name" });
      if (!stored && index.unique && actual.length) {
        const [duplicate] = await db.collection(name).aggregate([
          ...(index.partialFilterExpression ? [{ $match: index.partialFilterExpression }] : []),
          { $group: { _id: Object.fromEntries(Object.keys(index.key).map((field, i) => [`field${i}`, `$${field}`])), count: { $sum: 1 } } },
          { $match: { count: { $gt: 1 } } }, { $limit: 1 }, { $project: { _id: 0, count: 1 } },
        ], { maxTimeMS: 30000 }).toArray();
        if (duplicate) conflicts.push({ collection: name, index: index.name, reason: "duplicate_keys_require_review" });
      }
    }
  }
  if (conflicts.length) throw Object.assign(new Error("Conversation index conflicts require review; no indexes or records were changed."), { code: "CONVERSATION_INDEX_CONFLICT", conflicts });
  const result = {};
  for (const [name, indexes] of Object.entries(CONVERSATION_INDEXES)) result[name] = await db.collection(name).createIndexes(indexes);
  return result;
}
const ledger = { kind: "event", eventType: "incoming_message", status: { $in: ["processed", "needs_review"] }, reviewReason: { $ne: "conflicting_message_identities" } };
export const backfillAccounts = (env = process.env) => ({ wati: normalizeLeadPhone(env.WATI_PHONE_NUMBER || ""),
  "whatsapp-business": normalizeLeadPhone(env.WHATSAPP_PHONE_NUMBER || "") || (env.WHATSAPP_PHONE_NUMBER_ID ? `meta:${env.WHATSAPP_PHONE_NUMBER_ID}` : null) });

export async function backfillConversations(db, accounts, { detailed = false } = {}) {
  const conversations = db.collection(CONVERSATION_COLLECTION), messages = db.collection(MESSAGE_COLLECTION), counts = { copied: 0, present: 0, skipped: 0 };
  const details = { found: 0, conversationsCreated: 0, failed: 0, skippedReasons: {} };
  const skip = reason => { counts.skipped++; details.skippedReasons[reason] = (details.skippedReasons[reason] || 0) + 1; };
  const businesses = new Map();
  for await (const event of db.collection(LEAD_EVENT_COLLECTION).find(ledger).sort({ eventTimestamp: 1, _id: 1 })) {
    details.found++;
    const account = accounts[event.provider];
    const phoneNumber = normalizeLeadPhone(event.phoneNumber), at = new Date(event.eventTimestamp);
    if (!account) { skip("provider_account_unavailable"); continue; }
    if (!phoneNumber) { skip("phone_unavailable"); continue; }
    if (!event.eventTimestamp || !Number.isFinite(+at)) { skip("invalid_event_timestamp"); continue; }
    if (!event.businessName?.trim() || !event.createdBy) { skip("business_association_unavailable"); continue; }
    if (!businesses.has(event.businessName)) businesses.set(event.businessName, await db.collection("users").find({ businessName: event.businessName }, { projection: { _id: 1 } }).toArray());
    const people = businesses.get(event.businessName).map(row => row._id);
    if (!people.some(id => String(id) === String(event.createdBy))) { skip("business_association_mismatch"); continue; }
    const { businessName, provider } = event, saved = event.createdAt || at, now = new Date(), contact = { businessName, account, phoneNumber };
    const messageKey = event.whatsappMessageId ? createHash("sha256").update(event.whatsappMessageId).digest("hex") : null, lead = event.status === "processed" ? event.lead || null : null;
    const identity = [...(messageKey ? [{ messageKey }] : []), ...(event.providerRecordId ? [{ provider, providerRecordId: event.providerRecordId }] : []), { ledgerEvent: event._id }];
    if (await messages.findOne({ businessName, account, $or: identity }, { projection: { _id: 1 } })) { counts.present++; continue; }
    for (let attempt = 0; ; attempt++) {
      const session = db.client.startSession();
      let created = false, copied = false;
      try {
        await session.withTransaction(async () => {
          created = false; copied = false;
          if (await messages.findOne({ businessName, account, $or: identity }, { projection: { _id: 1 }, session })) return;
          const validLead = lead && await db.collection("vercelLeads").findOne({ _id: lead, company: { $in: people }, isDeleted: { $ne: true } }, { projection: { _id: 1 }, session });
          const linked = validLead?._id || null;
          const upsert = await conversations.updateOne(contact, { $setOnInsert: { company: event.createdBy, provider, lead: linked, customerName: event.customerName || null,
            lastMessageAt: new Date(0), lastMessage: {}, lastIncomingAt: null, lastIncomingSavedAt: null, optedOutAt: null, archivedAt: null, rev: 0, createdAt: now, updatedAt: now } }, { upsert: true, session });
          created = upsert.upsertedCount === 1;
          const conversation = await conversations.findOne(contact, { session }), type = event.message ? "text" : "unsupported";
          const message = { conversation: conversation._id, businessName, lead: conversation.lead || linked, provider, account, direction: "incoming", type, text: event.message || null,
            replyTo: event.replyToMessageId || null, whatsappMessageId: event.whatsappMessageId || null, ...(messageKey ? { messageKey } : {}),
            ...(event.providerRecordId ? { providerRecordId: event.providerRecordId } : {}), ledgerEvent: event._id, sentBy: null, senderName: event.customerName || null,
            status: "received", sentAt: at, historical: true, rev: 0, createdAt: saved, updatedAt: saved };
          const { insertedId } = await messages.insertOne(message, { session });
          await conversations.updateOne({ _id: conversation._id }, { $max: { lastIncomingAt: at }, $inc: { rev: 1 } }, { session });
          if (!conversation.lead && linked) await conversations.updateOne({ _id: conversation._id, lead: null }, { $set: { lead: linked } }, { session });
          await conversations.updateOne({ _id: conversation._id, lastMessageAt: { $lte: at } }, { $set: { lastMessageAt: at,
            lastMessage: { id: insertedId, direction: "incoming", type, preview: event.message?.replace(/\s+/g, " ").slice(0, 160) || "Unsupported message", status: "received" } } }, { session });
          copied = true;
        }, { writeConcern: { w: "majority" }, timeoutMS: 60000 });
        if (copied) { counts.copied++; if (created) details.conversationsCreated++; } else counts.present++;
        break;
      } catch (error) {
        // A live webhook may create this thread while we are copying another
        // message. Re-read inside a fresh transaction; never call it a replay
        // until that message's own stable identity actually exists.
        if (error.code === 11000 && attempt < 3) continue;
        details.failed++;
        throw Object.assign(error, { backfillCounts: { ...counts, ...details } });
      } finally { await session.endSession(); }
    }
  }
  return detailed ? { ...counts, ...details } : counts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => !["--apply", "--indexes-only"].includes(arg))) throw new Error("Usage: node scripts/migrate-lead-conversations.mjs [--apply] [--indexes-only]");
  if (!args.includes("--apply")) console.log(JSON.stringify({ mode: "plan", creates: CONVERSATION_INDEXES, then: args.includes("--indexes-only") ? "indexes only; no message backfill" : `copies incoming WhatsApp messages from ${LEAD_EVENT_COLLECTION}` }, null, 2));
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
      console.log(await applyConversationIndexes(mongoose.connection.db));
      if (!args.includes("--indexes-only")) console.log(await backfillConversations(mongoose.connection.db, backfillAccounts(), { detailed: true }));
    } catch (error) {
      console.error(JSON.stringify({ code: error.code || "MIGRATION_FAILED", ...(error.conflicts ? { conflicts: error.conflicts } : {}), message: "Migration did not finish. Existing records and indexes were retained; inspect the read-only check before retrying." }));
      process.exitCode = 1;
    } finally { await mongoose.disconnect(); }
  }
}
