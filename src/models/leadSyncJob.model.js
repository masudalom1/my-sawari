import mongoose from "mongoose";

// The latest call history import of each business (the _id), so its progress
// survives a page reload, a reconnect and a server restart.
const count = () => ({ type: Number, default: 0 });
const schema = new mongoose.Schema({
  _id: String,
  runId: { type: String, required: true },
  leaseToken: String,
  provider: { type: String, required: true },
  source: String,
  kind: String,
  configKey: String,
  checkpoint: mongoose.Schema.Types.Mixed,
  updated: count(), skipped: count(),
  breakdown: { unchanged: count(), duplicates: count(), unsupported: count(), invalid: count(), systemEvents: count(), identityConflicts: count(), unrelatedChannels: count(), unresolvedConversations: count(), unchangedConversations: count(), legacySkipped: count() },
  conversation: { type: mongoose.Schema.Types.ObjectId, ref: "LeadConversation", default: null },
  from: String,
  to: String,
  state: { type: String, enum: ["running", "completed", "stopped", "failed", "queued", "stopping", "cancelled", "partially_completed"], required: true },
  phase: { type: String, enum: ["fetching", "saving"] },
  total: { type: Number, default: null },
  fetched: count(), processed: count(), imported: count(), alreadyProcessed: count(), ignored: count(), failed: count(),
  error: { type: String, default: null },
  stopRequested: { type: Boolean, default: false },
  attempts: count(),
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  startedAt: Date,
  heartbeatAt: Date,
  finishedAt: { type: Date, default: null },
  lastSuccessfulAt: { type: Date, default: null },
}, { collection: "vercelLeadSyncJobs", versionKey: false });

export default mongoose.model("LeadSyncJob", schema);
