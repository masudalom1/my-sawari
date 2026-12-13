import mongoose from "mongoose";

const analyticsCampaignLogSchema = new mongoose.Schema(
  {
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    pillar: {
      type: String,
      enum: ["behavioral_marketing", "targeted_advertising", "retention", "cross_sell"],
      default: "behavioral_marketing",
    },
    triggerKey: { type: String, default: "", trim: true, maxlength: 80 },
    targetSegment: { type: String, default: "all", trim: true, maxlength: 80 },
    targetOrigin: {
      type: String,
      enum: ["all", "local", "northeast", "outsider"],
      default: "all",
    },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    message: { type: String, required: true, trim: true, maxlength: 500 },
    promoCode: { type: String, default: "", trim: true, maxlength: 40 },
    channel: {
      type: String,
      enum: ["push_and_log", "log_only", "whatsapp_brief"],
      default: "push_and_log",
    },
    targetedCount: { type: Number, default: 0, min: 0 },
    dispatchedCount: { type: Number, default: 0, min: 0 },
    failedCount: { type: Number, default: 0, min: 0 },
    deliveryStatus: {
      type: String,
      enum: ["dispatched", "queued_local_only", "partial", "failed"],
      default: "queued_local_only",
    },
    targetCustomerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Customer" }],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdByName: { type: String, default: "", trim: true },
  },
  {
    timestamps: true,
    collection: "analytics_campaign_logs",
  },
);

analyticsCampaignLogSchema.index({ company: 1, createdAt: -1 });

export default mongoose.models.AnalyticsCampaignLog ||
  mongoose.model("AnalyticsCampaignLog", analyticsCampaignLogSchema);
