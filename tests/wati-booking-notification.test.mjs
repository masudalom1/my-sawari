import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { applyConversationIndexes } from "../scripts/migrate-lead-conversations.mjs";

test("booking and handover notifications are durable, correlated and never blindly resent", { timeout: 180000 }, async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db;
  await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db); await applyConversationIndexes(db);
  const owner = await createUserAndLogin(ctx.base, { businessName: "Notification fixture fleet" });
  const [{ default: User }, { default: Lead }, { default: Message }, { default: Conversation }, wati, history] = await Promise.all([
    import("../src/models/user.model.js"), import("../src/models/vercelLead.model.js"), import("../src/models/leadMessage.model.js"), import("../src/models/leadConversation.model.js"),
    import("../src/services/wati.service.js"), import("../src/integrations/wati-history-store.js")]);
  const user = await User.findById(owner.user.id), phone = "+919876543210", account = "+919876500000";
  const lead = await Lead.create({ company: user._id, createdBy: user._id, source: "knowlarity", mobileNumber: phone, status: "Booking Confirmed", remarksFeedback: "Preserve booking data" });
  const original = await Lead.collection.findOne({ _id: lead._id });
  const get = axios.get, post = axios.post; t.after(() => { axios.get = get; axios.post = post; });
  let reads = 0, sends = 0, mode = "accepted";
  axios.get = async url => { reads++; return get(url); };
  axios.post = async (url, payload, options) => {
    sends++; assert.match(url, /^https:\/\/wati\.invalid\/test-tenant\/api\/v2\/sendTemplateMessage/);
    assert.equal(options.headers.Authorization, "Bearer test-token");
    if (mode === "timeout") throw Object.assign(new Error("fixture ambiguous timeout"), { code: "ECONNABORTED" });
    if (mode === "receipt-first") {
      const { applyReceipts } = await import("../src/services/leadConversation.service.js");
      await applyReceipts([{ status: "delivered", at: new Date(), localMessageId: `notification-local-${sends}` }], { provider: "wati", account, businessName: user.businessName });
    }
    if (payload.template_name !== "driver_task_assigned") {
      assert.equal(payload.template_name, "booking_confirmation_message_v1"); assert.equal(payload.channel_number, account.slice(1)); assert.deepEqual(payload.parameters, []);
    }
    return { data: { result: true, receivers: [{ localMessageId: `notification-local-${sends}`, isValidWhatsAppNumber: true, errors: [] }] } };
  };
  const eventId = new ctx.mongoose.Types.ObjectId(), context = { user, eventId, event: "booking.created" };
  wati.invalidateBookingMetadata();
  await Promise.all([1, 2, 3].map(() => wati.sendBookingCreatedMessage(phone, context)));
  assert.equal(sends, 1); assert.equal(reads, 2, "one shared template and sender verification"); assert.equal(await Message.countDocuments(), 1);
  assert.equal((await wati.sendBookingCreatedMessage(phone, context)).success, true); assert.equal(sends, 1);
  const saved = await Message.findOne().lean(), thread = await Conversation.findById(saved.conversation).lean();
  assert.equal(saved.status, "accepted"); assert.equal(saved.notification.type, "booking.created"); assert.equal(String(saved.notification.booking), String(eventId));
  assert.equal(saved.localIds[0], "notification-local-1"); assert.equal(String(thread.lead), String(lead._id));

  // A real stable local ID, rather than matching text/time, reconciles history.
  const contactId = "notification-fixture-contact", channelId = "a".repeat(24), conversationId = "b".repeat(24), at = new Date().toISOString();
  await Lead.create({ company: user._id, createdBy: user._id, source: "wati", mobileNumber: phone, externalContactId: contactId });
  const target = { user, config: { channelId }, channel: { account, workspace: `https://live-mt-server.wati.io|${channelId}` } };
  const row = { id: conversationId, contact_id: contactId, channel_type: "whatsapp", channel_id: channelId, last_updated: at };
  const resolved = await history.resolveHistoryConversation(row, target);
  const event = { id: "history-booking-event", conversation_id: conversationId, event_type: "message", type: "template", template_name: "booking_confirmation_message_v1",
    local_message_id: "notification-local-1", owner: true, timestamp: String(Date.now() / 1000), status: "delivered" };
  const imported = await history.saveHistoryPage(target, resolved, [event], true);
  assert.equal(imported.imported, 0); assert.equal(imported.updated, 1); assert.equal(await Message.countDocuments(), 1);
  assert.equal((await Message.findById(saved._id).lean()).status, "delivered");
  await Message.updateOne({ _id: saved._id }, { $set: { status: "read" } });
  await history.saveHistoryPage(target, resolved, [event], true);
  assert.equal((await Message.findById(saved._id).lean()).status, "read", "older status cannot regress read");
  assert.deepEqual(await Lead.collection.findOne({ _id: lead._id }), original);

  await wati.sendBookingConfirmation({ customer: { mobileNumber: phone }, notificationContext: { ...context, event: "handover.completed" } });
  await wati.sendBookingConfirmation({ customer: { mobileNumber: phone }, notificationContext: { ...context, event: "handover.completed" } });
  assert.equal(sends, 2, "handover has its own durable business-event identity");
  mode = "timeout";
  const uncertain = { ...context, eventId: new ctx.mongoose.Types.ObjectId() };
  assert.equal((await wati.sendBookingCreatedMessage(phone, uncertain)).success, false);
  const count = sends;
  assert.equal((await wati.sendBookingCreatedMessage(phone, uncertain)).success, false); assert.equal(sends, count);
  assert.equal(await Message.countDocuments({ status: "unconfirmed" }), 1);
  mode = "receipt-first";
  const early = { ...context, eventId: new ctx.mongoose.Types.ObjectId() };
  await wati.sendBookingCreatedMessage(phone, early);
  assert.equal((await Message.findOne({ "notification.booking": early.eventId })).status, "delivered", "a receipt received before the POST response is reconciled by local ID");
  const afterEarly = sends;
  await wati.sendBookingCreatedMessage(phone, early); assert.equal(sends, afterEarly);
  mode = "accepted";
  assert.equal((await wati.sendDriverAssignedMessage({ assignedTo: { mobileNumber: "9876500123", fullName: "Driver fixture" }, type: "pickup", customerName: "Customer fixture", scheduledAt: new Date(), bookingCode: "B-FIXTURE" })).success, true);
  assert.equal(sends, afterEarly + 1, "existing driver template remains independent of history");
});
