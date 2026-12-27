import {
  LEAD_SOURCE_OPTIONS, LEGACY_LEAD_SOURCES, LEAD_STATUS_OPTIONS, LEAD_PRIORITY_OPTIONS,
  LEAD_RESIDENT_OPTIONS, LEAD_WHATSAPP_OPTIONS, LEAD_OBJECTIONS, LEAD_NEXT_ACTIONS,
  LEAD_NOT_CLOSING_REASONS, LEAD_LOSS_REASONS,
} from "./leadManagement.mjs";

export const LEAD_TIME_ZONE = "Asia/Kolkata";
export const nullableLeadText = value => typeof value === "string" ? value.trim() || null : value ?? null;

export function normalizeLeadPhone(value) {
  if (typeof value !== "string" || !/^\+?[\d\s().-]+$/.test(value.trim())) return null;
  let digits = value.trim().replace(/[\s().-]/g, "");
  if (digits.startsWith("00")) digits = "+" + digits.slice(2);
  if (digits.startsWith("+")) return /^\+[1-9]\d{6,14}$/.test(digits) ? digits : null;
  if (/^0\d{10}$/.test(digits)) digits = digits.slice(1);
  if (/^[1-9]\d{9}$/.test(digits)) return "+91" + digits;
  if (/^91\d{10}$/.test(digits)) return "+" + digits;
  // Ambiguous national numbers retain their digits instead of inventing a country code.
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}
const choices = {
  source: [...LEAD_SOURCE_OPTIONS, ...LEGACY_LEAD_SOURCES.map(value => [value, value])],
  status: LEAD_STATUS_OPTIONS, priority: LEAD_PRIORITY_OPTIONS,
  residents: LEAD_RESIDENT_OPTIONS, whatsapp: LEAD_WHATSAPP_OPTIONS,
  objections: LEAD_OBJECTIONS, nextActionItem: LEAD_NEXT_ACTIONS,
  reasonNotClosedToday: LEAD_NOT_CLOSING_REASONS, reasonForDealLoss: LEAD_LOSS_REASONS,
};
export function normalizeLeadChoice(field, value) {
  if (value == null || value === "" || typeof value !== "string") return null;
  const input = value.trim().toLowerCase();
  for (const entry of choices[field] || []) {
    const [key, label] = Array.isArray(entry) ? entry : [entry, entry];
    if ([key, label].some(option => option.toLowerCase() === input)) return key;
  }
  return null;
}
export function indiaLeadTime(value = new Date()) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: LEAD_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value));
}
export function indiaLeadDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new RangeError("Invalid rental date.");
  return new Date(date.getTime() + 19800000).toISOString().slice(0, 10);
}
export function leadCalendarDays(from, to) {
  if (from == null || to == null || from === "" || to === "") return null;
  if (new Date(to).getTime() < new Date(from).getTime()) throw new RangeError("To date must be on or after from date.");
  const difference = (Date.parse(indiaLeadDate(to)) - Date.parse(indiaLeadDate(from))) / 86400000;
  return Math.max(1, difference);
}
