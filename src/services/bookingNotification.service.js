import { createHash } from "node:crypto";
import Conversation from "../models/leadConversation.model.js";
import Message from "../models/leadMessage.model.js";
import Lead from "../models/vercelLead.model.js";
import { conversationStoreReady } from "../integrations/conversation-store.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";
import { leadManagementScope } from "./leadManagement.service.js";
import { announceThread } from "../realtime/leadEvents.js";
import { reconcileMessageReceipts } from "./leadConversation.service.js";

// Reuse the existing message store and its unique conversation/clientKey index.
// No second outbox, queue or automatic retry of an ambiguous send is introduced.
export async function claimBookingNotification(context, mobile, verification) {
  if (!context?.user?._id || !context.user.businessName || !context.eventId || !["booking.created", "handover.completed", "handover.created"].includes(context.event)) return null;
  // Older installations without Conversation enabled retain their existing
  // notification behavior. The status/report identifies that storage prerequisite.
  if (!await conversationStoreReady()) return null;
  const phoneNumber = normalizeLeadPhone(`+${mobile}`), account = normalizeLeadPhone(`+${verification.channelNumber}`);
  const identity = createHash("sha256").update(JSON.stringify([context.user.businessName, account, String(context.eventId), context.event, phoneNumber, verification.template.name])).digest("hex");
  const contact = { businessName: context.user.businessName, account, phoneNumber };
  let conversation = await Conversation.findOne(contact).lean();
  if (!conversation) {
    const scope = await leadManagementScope(context.user);
    const candidates = await Lead.find({ ...scope, mobileNumber: phoneNumber }).select("_id customerName").limit(2).lean();
    try { conversation = await Conversation.create({ ...contact, company: context.user._id, provider: "wati", lead: candidates.length === 1 ? candidates[0]._id : null,
      customerName: candidates.length === 1 ? candidates[0].customerName : null, lastMessageAt: new Date() }); }
    catch (error) { if (error.code !== 11000) throw error; conversation = await Conversation.findOne(contact).lean(); }
  }
  const clientKey = `notification:${identity}`, key = { conversation: conversation._id, clientKey };
  let message;
  try {
    [message] = await Message.create([{ ...key, businessName: context.user.businessName, lead: conversation.lead || null, provider: "wati", account, direction: "outgoing", type: "template", text: null,
      template: { name: verification.template.name, language: verification.template.language, parameters: [] }, status: "pending", sentBy: context.user._id, sentAt: new Date(),
      notification: { identity, type: context.event, ...(context.event === "booking.created" ? { booking: context.eventId } : { handover: context.eventId }) } }], { writeConcern: { w: "majority" } });
    return { message, replayed: false };
  } catch (error) { if (error.code !== 11000) throw error; }
  message = await Message.findOne(key).lean();
  if (!message) throw new Error("notification_claim_unavailable");
  return { message, replayed: true, result: { success: ["accepted", "sent", "delivered", "read"].includes(message.status), deliveryStatus: message.status,
    localMessageId: message.localIds?.at(-1) || null, ...(["failed", "unconfirmed", "pending"].includes(message.status) ? { error: "This notification was already attempted. Reconcile its provider outcome before sending again." } : {}) } };
}
export async function finishBookingNotification(claim, result, { unconfirmed = false } = {}) {
  if (!claim?.message || claim.replayed) return;
  const message = claim.message, receiver = result?.data?.receivers?.[0];
  const local = result?.localMessageId || receiver?.localMessageId;
  const record = result?.data?.message?.id;
  const update = { status: result.success ? "accepted" : unconfirmed ? "unconfirmed" : "failed",
    ...(!result.success ? { failure: { code: unconfirmed ? "unconfirmed" : "rejected", message: unconfirmed ? "Provider acceptance is unknown. Reconcile before retrying." : "WATI did not accept this notification." } } : {}),
    ...(typeof local === "string" ? { localIds: [local.slice(0, 150)] } : {}), ...(typeof record === "string" ? { providerRecordId: record.slice(0, 150) } : {}) };
  // A webhook can arrive before the send response: never regress its status.
  await Message.updateOne({ _id: message._id, status: { $in: ["pending", "unconfirmed"] } }, { $set: update, $inc: { rev: 1 } }, { writeConcern: { w: "majority" } });
  await reconcileMessageReceipts(await Message.findById(message._id).lean());
  const saved = await Message.findById(message._id).lean();
  await Conversation.updateOne({ _id: saved.conversation, lastMessageAt: { $lte: saved.sentAt } }, { $set: { lastMessageAt: saved.sentAt,
    lastMessage: { id: saved._id, direction: "outgoing", type: "template", preview: `Template: ${saved.template.name}`, status: saved.status } }, $inc: { rev: 1 } });
  announceThread(saved.businessName, String(saved.conversation), String(saved._id));
}
