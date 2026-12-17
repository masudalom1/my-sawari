import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ApiError from "./ApiError.js";

const requests = new WeakMap();
const stages = new Set(["request_validation", "permission_check", "command_validation", "index_constraints", "transaction_capability", "transaction_starting", "actor_authorization", "receipt_lookup", "employee_save", "salary_save", "draft_refresh", "receipt_save", "audit_save", "committing", "committed", "response_read", "response_serialization"]);
const errorTypes = new Set(["Error", "TypeError", "ReferenceError", "RangeError", "ValidationError", "CastError", "StrictModeError", "VersionError", "MongoServerError", "MongoNetworkError", "MongoServerSelectionError", "MongooseServerSelectionError"]);
const labels = ["UnknownTransactionCommitResult", "TransientTransactionError", "RetryableWriteError"];
const driverCodes = new Set([13, 18, 20, 26, 50, 64, 91, 112, 121, 189, 244, 251, 262, 8000, 11000, 11600, 11602, 13435, 13436]);
const reasons = new Map([
  ["HR writes require reviewed database constraints", "HR_OPERATION_CONSTRAINTS_NOT_READY"],
  ["Employee model writes require reviewed database constraints", "HR_MODEL_CONSTRAINTS_NOT_READY"],
  ["HR writes require verified MongoDB transaction support", "HR_TRANSACTIONS_UNAVAILABLE"],
  ["Bank encryption is not configured", "HR_BANK_ENCRYPTION_UNAVAILABLE"],
]);
const root = fileURLToPath(new URL("../../", import.meta.url)).replaceAll("\\", "/");
const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const framePattern = new RegExp(`(?:${escaped(root)}|${escaped(encodeURI(root))})((?:src|shared|scripts)/[A-Za-z0-9_./-]+\\.(?:js|mjs)):(\\d+):(\\d+)`);

function context(req) {
  if (!requests.has(req)) requests.set(req, { diagnosticId: randomUUID(), stage: "routing_or_authorization", transaction: "not_started" });
  return requests.get(req);
}
export function markHrStage(req, stage) {
  if (!stages.has(stage)) return;
  const value = context(req); value.stage = stage;
  if (stage === "transaction_starting") value.transaction = "unconfirmed";
  if (stage === "committed") value.transaction = "committed";
}

// Never log messages, bodies, headers, record IDs, query/index values or full
// stacks. Keep only existing repository source locations and allowlisted codes.
export function hrErrorDiagnostic(req, error, statusCode) {
  const frames = [];
  const stack = typeof error?.stack === "string" ? error.stack : "", header = `${error?.name}: ${error?.message}`;
  const lines = stack.startsWith(header) ? stack.slice(header.length).split("\n") : stack.split("\n").slice(1);
  for (const line of lines.slice(0, 25)) {
    if (!/^\s+at\s/.test(line)) continue;
    const match = line.replaceAll("\\", "/").match(framePattern);
    if (!match || match[1].split("/").includes("..") || !existsSync(root + match[1])) continue;
    frames.push({ file: match[1], line: Number(match[2]), column: Number(match[3]) });
    if (frames.length === 8) break;
  }
  const details = { ...context(req), statusCode, errorType: error instanceof ApiError ? "ApiError" : errorTypes.has(error?.name) ? error.name : "Error", frames };
  if (error instanceof ApiError && reasons.has(error.message)) details.reason = reasons.get(error.message);
  if (driverCodes.has(error?.code)) details.driverCode = error.code;
  const safeLabels = labels.filter(label => error?.errorLabels?.includes?.(label));
  if (safeLabels.length) details.labels = safeLabels;
  return details;
}
