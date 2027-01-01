// History jobs share the existing operational collection, not the live inbox.
export const HISTORY_ACTIVE_STATES = ["queued", "running", "stopping"];
export const HISTORY_RESUMABLE_STATES = ["failed", "stopped", "cancelled"];
export const historyLeaseFilter = progress => ({ _id: progress.id ?? progress._id, runId: progress.runId,
  state: { $in: ["running", "stopping"] }, ...(progress.leaseToken ? { leaseToken: progress.leaseToken } : {}) });
export const historyCompletionState = breakdown => ["invalid", "identityConflicts", "unresolvedConversations", "legacySkipped"].some(key => breakdown?.[key] > 0) ? "partially_completed" : "completed";
export const historyJobInterrupted = () => Object.assign(new Error("History worker stopped at its saved checkpoint."), { historyInterrupted: true });
