import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { CONVERSATION_INDEXES } from "../src/integrations/conversation-indexes.js";
import { conversationIndexMatches, conversationStoreReady, inspectConversationStore } from "../src/integrations/conversation-store.js";
import { applyConversationIndexes, backfillConversations } from "../scripts/migrate-lead-conversations.mjs";

test("readiness checks exact text fields, compound keys, language and uniqueness", () => {
  const expected = CONVERSATION_INDEXES.vercelLeadMessages.find(index => index.name === "message_text");
  const actual = { name: expected.name, key: { businessName: 1, _fts: "text", _ftsx: 1 }, weights: { text: 1 }, default_language: "none", language_override: "searchLanguage" };
  assert.equal(conversationIndexMatches(actual, expected), true);
  for (const drift of [{ weights: { other: 1 } }, { key: { _fts: "text", _ftsx: 1 } }, { default_language: "english" }, { language_override: "language" }, { unique: true }, { expireAfterSeconds: 10 }]) {
    assert.equal(conversationIndexMatches({ ...actual, ...drift }, expected), false);
  }
  const unique = CONVERSATION_INDEXES.vercelLeadMessages[0];
  assert.equal(conversationIndexMatches({ ...unique }, unique), true);
  assert.equal(conversationIndexMatches({ ...unique, unique: false }, unique), false);
  assert.equal(conversationIndexMatches({ ...unique, partialFilterExpression: { messageKey: { $exists: true } } }, unique), false);
});

test("migration is additive, reports drift, backfills atomically and survives a database switch", { timeout: 120000 }, async t => {
  // No dotenv/app import: every write targets this ephemeral replica set only.
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  t.after(async () => { await mongoose.disconnect(); await repl.stop(); });
  const uri = repl.getUri();
  await mongoose.connect(uri, { dbName: "conversation_storage_test", autoIndex: false, autoCreate: false });
  const db = mongoose.connection.db;
  const before = await inspectConversationStore(db);
  assert.equal(before.ready, false); assert.equal(before.collections.every(row => !row.exists), true);
  assert.equal(await conversationStoreReady(), false);
  await applyConversationIndexes(db);
  assert.equal((await inspectConversationStore(db)).ready, true);
  assert.equal(await conversationStoreReady(), true);
  const definitions = await db.collection("vercelLeadMessages").indexes();
  await applyConversationIndexes(db);
  assert.deepEqual(await db.collection("vercelLeadMessages").indexes(), definitions);

  const actor = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId(), lead = new mongoose.Types.ObjectId(), at = new Date("2026-01-02T08:00:00Z");
  await db.collection("users").insertMany([{ _id: actor, businessName: "Storage Fleet" }, { _id: other, businessName: "Other Fleet" }]);
  await db.collection("vercelLeads").insertOne({ _id: lead, company: actor, source: "Manual", status: "Negotiation", remarksFeedback: "Keep this", isDeleted: false });
  const originalLead = await db.collection("vercelLeads").findOne({ _id: lead });
  await db.collection("leads").insertOne({ keep: "legacy" });
  const originalLegacy = await db.collection("leads").findOne({});
  const event = { kind: "event", eventType: "incoming_message", status: "processed", provider: "wati", businessName: "Storage Fleet", createdBy: actor, lead,
    phoneNumber: "9876540001", eventTimestamp: at, createdAt: at, whatsappMessageId: "wamid.saved-before-inbox", providerRecordId: "stored-record-1", message: "Saved history" };
  await db.collection("vercelLeadIntegrationEvents").insertMany([event, { ...event, whatsappMessageId: "wamid.invalid-phone", phoneNumber: "invalid" },
    { ...event, whatsappMessageId: "wamid.foreign-actor", createdBy: other }]);
  const restored = await backfillConversations(db, { wati: "+919876500003" }, { detailed: true });
  assert.deepEqual(restored, { copied: 1, present: 0, skipped: 2, found: 3, conversationsCreated: 1, failed: 0, skippedReasons: { phone_unavailable: 1, business_association_mismatch: 1 } });
  assert.equal((await backfillConversations(db, { wati: "+919876500003" }, { detailed: true })).present, 1);
  const thread = await db.collection("vercelLeadConversations").findOne({});
  const message = await db.collection("vercelLeadMessages").findOne({});
  assert.equal(thread.phoneNumber, "+919876540001"); assert.equal(String(thread.lead), String(lead));
  assert.equal(thread.lastIncomingSavedAt, null); assert.equal(message.historical, true); assert.equal(+message.sentAt, +at);
  assert.deepEqual(await db.collection("vercelLeads").findOne({ _id: lead }), originalLead);
  assert.deepEqual(await db.collection("leads").findOne({}), originalLegacy);
  assert.equal(await db.collection("vercelLeadMessages").countDocuments(), 1);

  const conflictDb = mongoose.connection.getClient().db("conflicting_storage_test");
  await conflictDb.collection("vercelLeadMessages").createIndex({ wrong: 1 }, { name: "unique_message_whatsapp_id", unique: true });
  await assert.rejects(applyConversationIndexes(conflictDb), error => error.code === "CONVERSATION_INDEX_CONFLICT");
  assert.equal((await conflictDb.listCollections({ name: "vercelLeadConversations" }).toArray()).length, 0, "preflight fails before creating any other index/collection");
  const duplicateDb = mongoose.connection.getClient().db("duplicate_storage_test");
  await duplicateDb.collection("vercelLeadConversations").insertMany([{ businessName: "A", account: "B", phoneNumber: "C" }, { businessName: "A", account: "B", phoneNumber: "C" }]);
  await assert.rejects(applyConversationIndexes(duplicateDb), error => error.conflicts?.some(row => row.reason === "duplicate_keys_require_review"));
  assert.equal(await duplicateDb.collection("vercelLeadConversations").countDocuments(), 2);
  await mongoose.disconnect();
  assert.equal(await conversationStoreReady(), false);
  await mongoose.connect(uri, { dbName: "different_unmigrated_database", autoIndex: false, autoCreate: false });
  assert.equal(await conversationStoreReady(), false, "a previous connection's positive cache cannot authorize another database");
});
