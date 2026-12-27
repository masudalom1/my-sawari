import { createHash, timingSafeEqual } from "node:crypto";
import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";

export function objectPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "Invalid provider payload.");
  return value;
}
export function providerEventId(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) throw new ApiError(400, "A provider event identifier is required.");
  const id = value.trim();
  return id.length <= 150 ? id : `sha256:${createHash("sha256").update(id).digest("hex")}`;
}
export const providerText = (value, max = 2000) => typeof value === "string" ? value.trim().slice(0, max) || null : null;
export function providerMessage(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  if (value.length > 65536) throw new ApiError(400, "Provider message exceeds the supported size.");
  return value;
}
export function providerPhone(value) {
  // WhatsApp sender IDs are international digits, not Indian national numbers.
  return typeof value === "string" && /^\+?[1-9]\d{6,14}$/.test(value) ? normalizeLeadPhone(value.startsWith("+") ? value : `+${value}`) : null;
}
export function unixEventTime(value) {
  if (!(typeof value === "string" && /^\d{1,12}$/.test(value) || typeof value === "number" && Number.isSafeInteger(value)) || Number(value) <= 0) throw new ApiError(400, "A provider event timestamp is required.");
  const date = new Date(Number(value) * 1000);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) throw new ApiError(400, "Invalid provider event timestamp.");
  return date.toISOString();
}
export function equalSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected || actual.length > 2048) return false;
  const left = Buffer.from(actual), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
export const ignoredEvent = reason => ({ events: [], ignored: { [reason]: 1 } });
