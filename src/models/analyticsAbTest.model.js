import mongoose from "mongoose";

const variantSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 40 },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: "", trim: true, maxlength: 300 },
    offerCode: { type: String, default: "", trim: true, maxlength: 40 },
    impressions: { type: Number, default: 0, min: 0 },
    clicks: { type: Number, default: 0, min: 0 },
    conversions: { type: Number, default: 0, min: 0 },
    revenue: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const analyticsAbTestSchema = new mongoose.Schema(
  {
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    hypothesis: {
      type: String,
      default: "",
      trim: true,
      maxlength: 400,
    },
    surface: {
      type: String,
      enum: ["offer", "home_design", "recommendation", "notification", "pricing"],
      default: "offer",
    },
    targetSegment: {
      type: String,
      default: "all",
      trim: true,
      maxlength: 60,
    },
    targetOrigin: {
      type: String,
      enum: ["all", "local", "northeast", "outsider"],
      default: "all",
    },
    status: {
      type: String,
      enum: ["draft", "running", "paused", "completed"],
      default: "running",
      index: true,
    },
    variantA: { type: variantSchema, required: true },
    variantB: { type: variantSchema, required: true },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdByName: { type: String, default: "", trim: true },
  },
  {
    timestamps: true,
    collection: "analytics_ab_tests",
  },
);

analyticsAbTestSchema.index({ company: 1, status: 1, createdAt: -1 });

export default mongoose.models.AnalyticsAbTest ||
  mongoose.model("AnalyticsAbTest", analyticsAbTestSchema);
