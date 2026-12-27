import axios from "axios";
import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";
import { parseLeadDate } from "../services/leadManagement.service.js";
import { knowlarityLeads } from "./knowlarity.adapter.js";
import { normalizedEvent } from "./normalized-event.js";
import { providerText, providerEventId, providerMessage } from "./payload.js";
import { LEAD_PROVIDERS } from "./config.js";

const value = (env, name) => typeof env[name] === "string" ? env[name].trim() : "";
export function leadSyncConfig(provider, env = process.env) {
  const prefix = LEAD_PROVIDERS[provider]?.prefix;
  const supported = Boolean(prefix) && provider !== "whatsapp-business";
  const enabled = supported && value(env, `${prefix}_SYNC_ENABLED`).toLowerCase() === "true";
  const config = { supported, enabled, issues: [] };
  if (!enabled) return config;
  const requireValue = name => {
    const result = value(env, name);
    if (!result) config.issues.push({ variable: name, problem: "required" });
    return result;
  };
  const baseName = `${prefix}_SYNC_API_BASE_URL`;
  config.baseUrl = requireValue(baseName);
  try {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error();
    config.baseUrl = url.origin;
  } catch { if (config.baseUrl) config.issues.push({ variable: baseName, problem: "https_origin_required" }); }
  if (provider === "wati") config.apiToken = requireValue("WATI_API_TOKEN");
  else {
    config.apiKey = requireValue(`${prefix}_API_KEY`);
    config.authorization = requireValue(`${prefix}_API_AUTHORIZATION`);
    config.channel = requireValue(`${prefix}_API_CHANNEL`);
    if (config.channel && !["Basic", "Advance", "Premium", "Enterprise"].includes(config.channel)) config.issues.push({ variable: `${prefix}_API_CHANNEL`, problem: "invalid_channel" });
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
function allowedCursor(url) {
  return [...url.searchParams.keys()].every(key => ["offset", "limit", "call_type", "knowlarity_number", "start_time", "end_time"].includes(key));
}
function isoTimestamp(value) {
  // Wati documents ISO timestamps with seven fractional digits; JS stores ms.
  if (typeof value !== "string") throw new ApiError(502, "Provider returned an invalid event time.");
  return parseLeadDate(value.replace(/(\.\d{3})\d+(?=Z|[+-]\d{2}:\d{2}$)/, "$1"), "provider event time")?.toISOString();
}

// One bounded page per authorized request; no background worker or queue.
export async function fetchLeadHistory(config, sync, body, http = axios) {
  const allowed = config.provider === "wati" ? ["phoneNumber", "page", "limit"] : ["from", "to", "cursor", "limit"];
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw new ApiError(400, "Invalid sync details.");
  const limit = integer(body.limit, 25, 100);
  let url, options, page = 1;
  if (config.provider === "wati") {
    const phone = normalizeLeadPhone(body.phoneNumber);
    if (!phone) throw new ApiError(400, "Enter the customer phone number to sync.");
    page = integer(body.page, 1, 100000);
    // Explicit channel:number targeting avoids a workspace's unrelated default
    // WhatsApp channel. The phone is supplied by the authorized operator.
    const target = `${config.number.replace(/^\+/, "")}:${phone.replace(/^\+/, "")}`;
    url = `${sync.baseUrl}/api/ext/v3/conversations/${encodeURIComponent(target)}/messages`;
    options = { headers: { Authorization: `Bearer ${sync.apiToken}` }, params: { page_number: page, page_size: limit } };
  } else {
    for (const key of ["from", "to"]) if (typeof body[key] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body[key])) throw new ApiError(400, "Choose the call history date range.");
    const start = parseLeadDate(body.from, "from date"), end = parseLeadDate(body.to, "to date");
    if (start > end || end - start > 90 * 86400000) throw new ApiError(400, "Sync a date range of up to 90 days.");
    const path = `/${sync.channel}/v1/account/calllog`;
    url = new URL(path, sync.baseUrl);
    if (body.cursor != null) {
      if (typeof body.cursor !== "string" || body.cursor.length > 2048) throw new ApiError(400, "Invalid history cursor.");
      const next = new URL(body.cursor, url);
      // Follow only provider-issued pagination paths, never another host/path.
      if (next.origin !== sync.baseUrl || next.pathname.replace(/\/$/, "") !== path || next.username || next.password || next.hash || !allowedCursor(next)) throw new ApiError(400, "Invalid history cursor.");
      next.searchParams.set("limit", String(limit));
      next.searchParams.set("call_type", "0");
      next.searchParams.set("knowlarity_number", config.number);
      url = next;
    } else {
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("call_type", "0");
      url.searchParams.set("knowlarity_number", config.number);
    }
    url = url.href;
    options = { headers: { "x-api-key": sync.apiKey, Authorization: sync.authorization, channel: sync.channel,
      start_time: `${body.from} 00:00:00+05:30`, end_time: `${body.to} 23:59:59+05:30` } };
  }
  let data;
  try {
    ({ data } = await http.get(url, { ...options, timeout: 15000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024 }));
  } catch {
    // Axios errors retain headers and URLs with credentials/customer numbers.
    throw new ApiError(502, "Provider history could not be fetched. Check the server configuration and retry.");
  }
  const events = [], ignored = {};
  const skip = reason => { ignored[reason] = (ignored[reason] || 0) + 1; };
  if (config.provider === "wati") {
    if (!data || !Object.hasOwn(data, "message_list") || data.message_list !== null && !Array.isArray(data.message_list)) throw new ApiError(502, "Unsupported Wati history response.");
    const messages = data.message_list || [];
    if (messages.length > limit) throw new ApiError(502, "Unsupported Wati history response.");
    for (const item of messages) {
      if (item?.event_type !== "message" || item.owner === true) { skip("other_event"); continue; }
      if (item.owner !== false) throw new ApiError(502, "Provider did not identify message ownership.");
      const when = isoTimestamp(item.timestamp);
      events.push(normalizedEvent(config, { externalEventId: providerEventId(item.id), providerRecordId: providerText(item.id, 150),
        eventType: "incoming_message", phoneNumber: normalizeLeadPhone(body.phoneNumber), eventTimestamp: when,
        message: item.type === "text" ? providerMessage(item.text) : null, contactMade: true,
        conversationId: providerText(item.conversation_id, 150) }));
    }
    return { events, ignored, pagination: { page, limit, hasMore: messages.length === limit, nextPage: messages.length === limit ? page + 1 : null } };
  }
  if (!data || !Array.isArray(data.objects) || data.objects.length > limit || !data.meta || typeof data.meta !== "object") throw new ApiError(502, "Unsupported Knowlarity history response.");
  for (const item of data.objects) {
    const direction = item?.Call_Type ?? item?.call_type;
    if (direction === true || direction === 1) { skip("outgoing_call"); continue; }
    if (direction !== false && direction !== 0) throw new ApiError(502, "Unsupported Knowlarity call direction.");
    // This is the documented legacy call-log object, compatible with CDR.
    const result = knowlarityLeads({ ...item, type: "CDR", Call_Type: "Incoming",
      caller_id: item.caller_id ?? item.customer_number, dispnumber: item.dispnumber ?? item.knowlarity_number,
      start_time: typeof item.start_time === "string" ? item.start_time.replace(/^(\d{4}-\d{2}-\d{2})(\d{2}:)/, "$1T$2") : item.start_time }, config);
    events.push(...result.events);
    for (const [key, count] of Object.entries(result.ignored)) ignored[key] = (ignored[key] || 0) + count;
  }
  let cursor = null;
  if (data.meta.next) {
    if (typeof data.meta.next !== "string" || data.meta.next.length > 2048) throw new ApiError(502, "Unsupported provider pagination.");
    const next = new URL(data.meta.next, url), expectedPath = `/${sync.channel}/v1/account/calllog`;
    if (next.origin !== sync.baseUrl || next.pathname.replace(/\/$/, "") !== expectedPath || next.username || next.password || next.hash || !allowedCursor(next)) throw new ApiError(502, "Unsupported provider pagination.");
    cursor = next.pathname + next.search;
  }
  return { events, ignored, pagination: { limit, hasMore: Boolean(cursor), cursor } };
}
