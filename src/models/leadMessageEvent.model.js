import mongoose from "mongoose";
import { MESSAGE_EVENT_COLLECTION, CONVERSATION_INDEXES } from "../integrations/conversation-indexes.js";

// Every delivery receipt once. Kept even when its message is not known yet: a
// receipt can overtake the answer to the request that sent the message.
const schema = new mongoose.Schema({
  businessName: { type: String, required: true },
  key: { type: String, required: true },
  refs: { type: [String], required: true },
  provider: String, account: String,
  status: { type: String, enum: ["sent", "delivered", "read", "failed"], required: true },
  failure: { code: String, message: String },
  whatsappMessageId: String, providerRecordId: String,
  at: { type: Date, required: true }, // the provider's time; createdAt is ours
}, { timestamps: { createdAt: true, updatedAt: false }, collection: MESSAGE_EVENT_COLLECTION });
for (const { key, ...options } of CONVERSATION_INDEXES[MESSAGE_EVENT_COLLECTION]) schema.index(key, options);
export default mongoose.model("LeadMessageEvent", schema);
