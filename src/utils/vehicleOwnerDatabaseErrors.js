const hasLabel = (error, label) => error?.hasErrorLabel?.(label) === true || error?.errorLabels?.includes(label) === true;

// A lost commit acknowledgement does not prove rollback. Retain protected
// receipts so an idempotent retry can return the original committed record.
export const isOwnerCommitUnknown = error => hasLabel(error, "UnknownTransactionCommitResult");
export const isOwnerDatabaseRetryable = error => isOwnerCommitUnknown(error)
  || hasLabel(error, "TransientTransactionError") || hasLabel(error, "RetryableWriteError")
  || [50, 91, 112, 189, 262].includes(error?.code)
  || ["MongoNetworkError", "MongoNetworkTimeoutError", "MongoServerSelectionError", "MongooseServerSelectionError"].includes(error?.name);
