import axios from "axios";
import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";
import { parseLeadDate } from "../services/leadManagement.service.js";
import { knowlarityLeads } from "./knowlarity.adapter.js";
import { LEAD_PROVIDERS } from "./config.js";

const DAY_MS = 86400000;

const value = (env, name) => typeof env[name] === "string" ? env[name].trim() : "";
export function leadSyncConfig(provider, env = process.env) {
  const prefix = LEAD_PROVIDERS[provider]?.prefix;
  const supported = Boolean(prefix) && provider !== "whatsapp-business";
  // Wati fetching needs only the account-scoped API URL and token. Receiver settings
  // and historical opt-in flags belong to separate integration flows.
  const enabled = provider === "wati"
    ? Boolean(value(env, "WATI_API_LEADS_URL") || value(env, "WATI_API_LEADS_TOKEN"))
    : supported && value(env, `${prefix}_SYNC_ENABLED`).toLowerCase() === "true";
  const config = { supported, enabled, issues: [] };
  if (!enabled) return config;
  const requireValue = name => {
    const result = value(env, name);
    if (!result) config.issues.push({ variable: name, problem: "required" });
    return result;
  };
  const baseName = provider === "wati" ? "WATI_API_LEADS_URL" : `${prefix}_SYNC_API_BASE_URL`;
  config.baseUrl = requireValue(baseName);
  try {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (provider === "wati" ? !/^\/[\w-]+\/?$/.test(url.pathname) : url.pathname !== "/")) throw new Error();
    config.baseUrl = provider === "wati" ? url.href.replace(/\/+$/, "") : url.origin;
  } catch { if (config.baseUrl) config.issues.push({ variable: baseName, problem: provider === "wati" ? "https_account_api_url_required" : "https_origin_required" }); }
  if (provider === "wati") config.apiToken = requireValue("WATI_API_LEADS_TOKEN");
  else {
    config.apiKey = requireValue(`${prefix}_API_KEY`);
    config.authorization = requireValue(`${prefix}_API_AUTHORIZATION`);
    config.channel = requireValue(`${prefix}_API_CHANNEL`);
    if (config.channel && !["Basic", "Advance", "Premium", "Enterprise"].includes(config.channel)) config.issues.push({ variable: `${prefix}_API_CHANNEL`, problem: "invalid_channel" });
    // Reading history needs no receiver settings. Without a number, every number
    // on the account is read, unless both sources share that same account.
    const rawNumber = value(env, `${prefix}_NUMBER`);
    config.number = rawNumber ? normalizeLeadPhone(rawNumber) : null;
    const other = prefix === "KNOWLARITY" ? "KNOWLARITY_NEW" : "KNOWLARITY";
    const shared = value(env, `${other}_SYNC_ENABLED`).toLowerCase() === "true" && config.apiKey
      && value(env, `${other}_API_KEY`) === config.apiKey && value(env, `${other}_API_AUTHORIZATION`) === config.authorization;
    if (rawNumber && !config.number) config.issues.push({ variable: `${prefix}_NUMBER`, problem: "invalid_phone_number" });
    else if (!rawNumber && shared) config.issues.push({ variable: `${prefix}_NUMBER`, problem: "required_for_shared_account" });
  }
  return config;
}
export const publicLeadSyncConfig = config => ({ supported: config.supported, enabled: config.enabled,
  state: !config.supported ? "unsupported" : !config.enabled ? "disabled" : config.issues.length ? "not_configured" : "configured", issues: config.issues });

const integer = (value, fallback, maximum) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ApiError(400, "Invalid sync pagination.");
  return value;
};
const allowedCursor = url => [...url.searchParams.keys()].every(key => ["offset", "limit"].includes(key));
const pageOffset = url => {
  const offset = url.searchParams.get("offset");
  return /^\d{1,9}$/.test(offset || "") ? Number(offset) : null;
};
const nearbyDay = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
export function historyRange(body) {
  for (const key of ["from", "to"]) if (typeof body[key] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body[key])) throw new ApiError(400, "Choose the call history date range.");
  const start = parseLeadDate(body.from, "from date"), end = parseLeadDate(body.to, "to date");
  if (start > end || end - start > 90 * DAY_MS) throw new ApiError(400, "Sync a date range of up to 90 days.");
}
// One bounded page per call.
export async function fetchLeadHistory(config, sync, body, http = axios) {
  if (config.provider === "wati") throw new ApiError(400, "Use the Wati contacts import; message history is not imported.");
  const allowed = ["from", "to", "cursor", "limit"];
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw new ApiError(400, "Invalid sync details.");
  const limit = integer(body.limit, 25, 100);
  historyRange(body);
  const path = `/${sync.channel}/v1/account/calllog`;
  const url = new URL(path, sync.baseUrl);
  let offset = 0;
  if (body.cursor != null) {
    if (typeof body.cursor !== "string" || body.cursor.length > 2048) throw new ApiError(400, "Invalid history cursor.");
    const next = new URL(body.cursor, url);
    // A cursor carries only a position. The host, dates, number and direction are
    // always rebuilt here, so it can never widen or redirect the request.
    if (next.origin !== sync.baseUrl || next.pathname.replace(/\/$/, "") !== path || next.username || next.password || next.hash || !allowedCursor(next)) throw new ApiError(400, "Invalid history cursor.");
    offset = pageOffset(next);
    if (offset === null) throw new ApiError(400, "Invalid history cursor.");
  }
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("call_type", "0");
  if (config.number) url.searchParams.set("knowlarity_number", config.number);
  // The API silently ignores these as headers and returns a whole year. As query
  // values both limits are exclusive, so each sits one second outside the range.
  url.searchParams.set("start_time", `${nearbyDay(body.from, -1)} 23:59:59+05:30`);
  url.searchParams.set("end_time", `${nearbyDay(body.to, 1)} 00:00:00+05:30`);
  const headers = { "x-api-key": sync.apiKey, Authorization: sync.authorization, channel: sync.channel };
  let data;
  try {
    ({ data } = await http.get(url.href, { headers, timeout: 30000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024 }));
  } catch {
    // Axios errors retain headers and URLs with credentials/customer numbers.
    throw new ApiError(502, "Provider history could not be fetched. Check the server configuration and retry.");
  }
  const events = [], ignored = {};
  const skip = reason => { ignored[reason] = (ignored[reason] || 0) + 1; };
  if (!data || !Array.isArray(data.objects) || data.objects.length > limit || !data.meta || typeof data.meta !== "object") throw new ApiError(502, "Unsupported Knowlarity history response.");
  let unreadable = 0;
  for (const item of data.objects) {
    const direction = item?.Call_Type ?? item?.call_type;
    if (direction === true || direction === 1) { skip("outgoing_call"); continue; }
    if (direction !== false && direction !== 0) { unreadable++; continue; }
    // This is the documented legacy call-log object, compatible with CDR.
    let result;
    try { result = knowlarityLeads({ ...item, type: "CDR", Call_Type: "Incoming",
      caller_id: item.caller_id ?? item.customer_number, dispnumber: item.dispnumber ?? item.knowlarity_number,
      start_time: typeof item.start_time === "string" ? item.start_time.replace(/^(\d{4}-\d{2}-\d{2})(\d{2}:)/, "$1T$2") : item.start_time }, config); }
    catch (error) {
      // One unusable record must not block the calls after it.
      if (error.statusCode !== 400) throw error;
      unreadable++; continue;
    }
    events.push(...result.events);
    for (const [key, count] of Object.entries(result.ignored)) ignored[key] = (ignored[key] || 0) + count;
  }
  if (unreadable && unreadable === data.objects.length) throw new ApiError(502, "Unsupported Knowlarity call records.");
  if (unreadable) ignored.unreadable_record = unreadable;
  let cursor = null;
  if (data.meta.next) {
    if (typeof data.meta.next !== "string" || data.meta.next.length > 2048) throw new ApiError(502, "Unsupported provider pagination.");
    // This link names Knowlarity's internal path (/api/kcdr-sr), which rejects our
    // credentials. Use only its position, on the public call log path.
    const nextOffset = pageOffset(new URL(data.meta.next, url));
    if (nextOffset === null || nextOffset <= offset) throw new ApiError(502, "Unsupported provider pagination.");
    cursor = `${path}?offset=${nextOffset}&limit=${limit}`;
  }
  const total = Number.isSafeInteger(data.meta.total_count) && data.meta.total_count >= 0 ? data.meta.total_count : null;
  return { events, ignored, pagination: { limit, hasMore: Boolean(cursor), cursor, total } };
}
