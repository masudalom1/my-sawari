import mongoose from "mongoose";
import { CONVERSATION_COLLECTION, CONVERSATION_INDEXES } from "../integrations/conversation-indexes.js";

const schema = new mongoose.Schema({
  businessName: { type: String, required: true },
  company: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  // The messaging provider and business number. Never the lead's own source.
  provider: { type: String, enum: ["whatsapp-business", "wati"], required: true },
  account: { type: String, required: true, maxlength: 40 },
  phoneNumber: { type: String, required: true, maxlength: 20 },
  // null while a manager still has to choose between several enquiries.
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "VercelLead", default: null },
  customerName: { type: String, maxlength: 150, default: null },
  lastMessageAt: { type: Date, required: true },
  lastMessage: {
    id: mongoose.Schema.Types.ObjectId,
    direction: String, type: { type: String }, preview: String, status: String,
  },
  // Provider time of the latest customer message: opens the 24-hour window.
  lastIncomingAt: { type: Date, default: null },
  // When it was saved here: what each user has not read yet.
  lastIncomingSavedAt: { type: Date, default: null },
  optedOutAt: { type: Date, default: null },
  archivedAt: { type: Date, default: null },
  rev: { type: Number, default: 0 },
  watiHistory: {
    workspace: String, channelId: String, conversationId: String, contactId: String,
    lastSyncedAt: Date, providerUpdatedAt: Date, complete: Boolean,
  },
}, { timestamps: true, collection: CONVERSATION_COLLECTION });
for (const { key, ...options } of CONVERSATION_INDEXES[CONVERSATION_COLLECTION]) schema.index(key, options);
export default mongoose.model("LeadConversation", schema);
