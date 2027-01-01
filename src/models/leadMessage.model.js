import mongoose from "mongoose";
import { MESSAGE_COLLECTION, CONVERSATION_INDEXES } from "../integrations/conversation-indexes.js";

export const MESSAGE_TYPES = Object.freeze(["text", "image", "video", "audio", "document", "sticker", "location", "contacts", "template", "interactive", "reaction", "system", "unsupported"]);
// "unconfirmed": the provider did not answer, so the message may have been sent.
export const MESSAGE_STATUSES = Object.freeze(["received", "pending", "unconfirmed", "accepted", "sent", "delivered", "read", "failed"]);

const schema = new mongoose.Schema({
  conversation: { type: mongoose.Schema.Types.ObjectId, ref: "LeadConversation", required: true },
  businessName: { type: String, required: true },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "VercelLead", default: null },
  provider: { type: String, enum: ["whatsapp-business", "wati"], required: true },
  account: { type: String, required: true },
  direction: { type: String, enum: ["incoming", "outgoing", "system"], required: true },
  type: { type: String, enum: MESSAGE_TYPES, required: true },
  text: { type: String, maxlength: 65536, default: null },
  template: { name: String, language: String, parameters: [{ _id: false, name: String, value: String }] },
  // Bytes live in private Cloudinary storage; nothing here is a public URL.
  attachment: {
    state: { type: String, enum: ["pending", "stored", "failed"] },
    key: String, providerRef: String, name: String, mimeType: String, size: Number,
    attempts: Number, nextAttemptAt: Date,
  },
  replyTo: { type: String, maxlength: 2048, default: null },
  whatsappMessageId: { type: String, maxlength: 2048, default: null },
  messageKey: String, // sha256 of the WhatsApp ID, shared by every provider
  providerRecordId: { type: String, maxlength: 150 },
  // Secondary WATI identity when the canonical message arrived through Meta.
  watiRecordId: { type: String, maxlength: 150 },
  localIds: { type: [String], default: undefined }, // one per send attempt
  clientKey: String,
  ledgerEvent: mongoose.Schema.Types.ObjectId, // copied from the provider event ledger by the migration
  sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  senderName: { type: String, maxlength: 150, default: null },
  status: { type: String, enum: MESSAGE_STATUSES, required: true },
  failure: { code: String, message: String },
  sentAt: { type: Date, required: true }, // the provider's own time, once known
  deliveredAt: Date, readAt: Date,
  rev: { type: Number, default: 0 },
  historical: { type: Boolean, default: false },
  historyEventType: { type: String, maxlength: 100 },
  historyMessageType: { type: String, maxlength: 100 },
  notification: { identity: String, type: { type: String }, booking: mongoose.Schema.Types.ObjectId, handover: mongoose.Schema.Types.ObjectId },
}, { timestamps: true, collection: MESSAGE_COLLECTION });
for (const { key, ...options } of CONVERSATION_INDEXES[MESSAGE_COLLECTION]) schema.index(key, options);
export default mongoose.model("LeadMessage", schema);
