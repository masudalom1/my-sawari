import mongoose from "mongoose";
import { ACTIVITY_COLLECTION, CONVERSATION_INDEXES } from "../integrations/conversation-indexes.js";

export const ACTIVITY_CATEGORIES = Object.freeze(["lead", "message", "followup", "note", "assignment"]);
const schema = new mongoose.Schema({
  businessName: { type: String, required: true },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "VercelLead", required: true },
  conversation: { type: mongoose.Schema.Types.ObjectId, ref: "LeadConversation", default: null },
  type: { type: String, required: true, maxlength: 60 },
  category: { type: String, enum: ACTIVITY_CATEGORIES, required: true },
  field: { type: String, default: null },
  oldValue: { type: mongoose.Schema.Types.Mixed, default: null },
  newValue: { type: mongoose.Schema.Types.Mixed, default: null },
  detail: { type: String, maxlength: 2000, default: null },
  // The name is stored too, so history survives renamed or removed accounts.
  actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  actorName: { type: String, required: true, maxlength: 150 },
  source: { type: String, required: true, maxlength: 40 },
  ref: String,
  at: { type: Date, required: true },
}, { timestamps: { createdAt: true, updatedAt: false }, collection: ACTIVITY_COLLECTION, versionKey: false });

// Append-only: history is added, never rewritten.
const refuse = function () { throw new Error("Lead activity is append-only."); };
schema.pre(["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"], refuse);
schema.pre("deleteOne", { document: true, query: false }, refuse);
schema.pre("save", function () { if (!this.isNew) refuse(); });
for (const { key, ...options } of CONVERSATION_INDEXES[ACTIVITY_COLLECTION]) schema.index(key, options);
export default mongoose.model("VercelLeadActivity", schema);
