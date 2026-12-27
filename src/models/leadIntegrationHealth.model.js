import mongoose from "mongoose";

const observation = new mongoose.Schema({
  apiConfigKey: String,
  apiVerified: Boolean,
  apiCheckedAt: Date,
  webhookConfigKey: String,
  lastWebhookConfigKey: String,
  webhookVerifiedAt: Date,
  lastWebhookAt: Date,
  lastSyncAt: Date,
  lastError: {
    operation: { type: String, enum: ["verification", "webhook", "sync"] },
    code: String,
    at: Date,
  },
}, { _id: false });

// One operational record per configured ingestion user, using that existing
// ObjectId as the primary key. No credentials, payloads or extra indexes.
const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  businessName: { type: String, required: true },
  providers: { type: Map, of: observation, default: () => new Map() },
}, { timestamps: true, collection: "vercelLeadIntegrationHealth" });
export default mongoose.model("LeadIntegrationHealth", schema);
