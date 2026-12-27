import mongoose from "mongoose";
import { LEAD_EVENT_INDEXES, LEAD_EVENT_COLLECTION } from "../integrations/event-indexes.js";

const schema = new mongoose.Schema({
  kind: { type: String, enum: ["event", "phone_fence"], required: true },
  businessName: { type: String, required: true },
  phoneNumber: { type: String, required: true },
  revision: { type: Number, default: 0 },
  provider: { type: String, enum: ["knowlarity", "knowlarity-new", "whatsapp-business", "wati"] },
  source: String,
  externalEventId: { type: String, maxlength: 150 },
  providerRecordId: { type: String, maxlength: 150 },
  externalContactId: { type: String, maxlength: 150, default: null },
  eventType: { type: String, enum: ["incoming_call", "incoming_message"] },
  customerName: { type: String, maxlength: 150, default: null },
  eventTimestamp: Date,
  message: { type: String, maxlength: 65536, default: null },
  callStatus: { type: String, maxlength: 100, default: null },
  callDuration: { type: Number, min: 0, default: null },
  isMissedCall: { type: Boolean, default: null },
  contactMade: { type: Boolean, default: false },
  conversationId: { type: String, maxlength: 150, default: null },
  whatsappMessageId: { type: String, maxlength: 2048, default: null },
  replyToMessageId: { type: String, maxlength: 2048, default: null },
  canonicalMessageKey: String,
  status: { type: String, enum: ["processed", "needs_review", "duplicate", "ignored"] },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "VercelLead", default: null },
  duplicateOf: { type: mongoose.Schema.Types.ObjectId, ref: "LeadIntegrationEvent", default: null },
  candidateLeads: [{ type: mongoose.Schema.Types.ObjectId, ref: "VercelLead" }],
  relatedEvents: [{ type: mongoose.Schema.Types.ObjectId, ref: "LeadIntegrationEvent" }],
  reviewReason: { type: String, default: null },
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  resolvedAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: true, collection: LEAD_EVENT_COLLECTION });
for (const { key, ...options } of LEAD_EVENT_INDEXES) schema.index(key, options);
export default mongoose.model("LeadIntegrationEvent", schema);
