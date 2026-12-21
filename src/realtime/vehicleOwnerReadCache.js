import { createHash } from "node:crypto";
import { onInvalidate, isChangeStreamActive } from "./changeFeed.js";
import { getRedisReadCache } from "./redisReadCache.js";

export const VEHICLE_OWNER_SUMMARY_TTL_MS = 10_000;
const dependencies = ["vehicleOwners", "vehicles", "users", "staff", "permissions", "expenses", "maintenances"];
const summaryFields = ["month", "year", "totalLinkedVehicles", "totalOwnerRecords", "totalCarRent", "totalPayable",
  "totalActualAmountPaid", "totalExpenses", "totalBalance", "totalExtraPayment", "totalExcessDeductionCredit",
  "paidRecords", "unpaidRecords", "partiallyPaidRecords", "overpaidRecords"];

export function vehicleOwnerSummaryKey(req, filter, search, access) {
  const tokenHash = createHash("sha256").update(req.get?.("Authorization") || req.cookies?.accessToken || "").digest("hex");
  return JSON.stringify(["vehicle-owner-summary-v2", String(req.user._id), req.user.role, req.user.businessName,
    req.user.company?._id || req.user.company, req.user.permissionVersion || 0, access.permissionRevision || 0,
    tokenHash, Object.keys(access.effectivePermissions).filter(key => access.effectivePermissions[key] === true).sort(), filter, search]);
}
export function validOwnerSummary(value) {
  try {
    const data = JSON.parse(value);
    return data && Object.keys(data).length === summaryFields.length && summaryFields.every(field =>
      Object.hasOwn(data, field) && typeof data[field] === "number" && Number.isFinite(data[field]) && (field === "totalPayable" || data[field] >= 0));
  } catch { return false; }
}

// Only whitelisted aggregate numbers enter Redis. No list, contact, account,
// detail or write response is eligible. Reuse requires a healthy change stream.
export async function readVehicleOwnerSummary(req, filter, search, access, compute, overrides = {}) {
  let sourcePromise;
  const source = () => sourcePromise ??= Promise.resolve().then(compute).then(data => {
    const text = JSON.stringify(Object.fromEntries(summaryFields.map(field => [field, data[field]])));
    if (!validOwnerSummary(text)) throw new Error("Invalid vehicle owner summary response");
    return text;
  });
  const enabled = overrides.enabled ?? isChangeStreamActive();
  const cache = enabled ? (overrides.cache ?? getRedisReadCache()) : null;
  if (!cache) return { data: JSON.parse(await source()), source: "bypass" };
  try {
    const result = await cache.readThrough(vehicleOwnerSummaryKey(req, filter, search, access), source, {
      maxAgeMs: VEHICLE_OWNER_SUMMARY_TTL_MS, topics: dependencies, validate: validOwnerSummary,
      isCurrent: () => overrides.enabled ?? isChangeStreamActive(),
    });
    if (validOwnerSummary(result.value)) return { data: JSON.parse(result.value), source: result.source };
  } catch { /* Redis failure must preserve the MongoDB result or its original error. */ }
  return { data: JSON.parse(await source()), source: "bypass" };
}

// Post-commit request tracking and external change streams both reach this
// listener. The existing Redis fence is queued synchronously, never awaited by writes.
onInvalidate(topics => {
  if (!topics || topics.some(topic => dependencies.includes(topic))) {
    void getRedisReadCache()?.invalidate(["vehicleOwners"]).catch(() => {});
  }
});
