import axios from "axios";
import { createHash } from "node:crypto";
import ApiError from "../utils/ApiError.js";
import { providerPhone, providerText } from "./payload.js";
import { watiContent } from "./message-content.js";

const value = (env, key) => typeof env[key] === "string" ? env[key].trim() : "";
const placeholder = input => !input || /^(?:<.*>|YOUR[_ -].*|CHANGE[_ -]?ME|REPLACE[_ -].*)$/i.test(input);
const discoveredChannels = new Map();
const pageInteger = input => typeof input === "number" && Number.isSafeInteger(input) ? input : typeof input === "string" && /^[1-9]\d*$/.test(input) ? Number(input) : NaN;
export function watiHistoryConfig(env = process.env) {
  const enabled = value(env, "WATI_HISTORY_SYNC_ENABLED").toLowerCase() === "true";
  const config = { enabled, issues: [], pageSize: 50 };
  if (!enabled) return config;
  config.useLeadsCredentials = value(env, "WATI_HISTORY_USE_LEADS_CREDENTIALS").toLowerCase() === "true";
  const urlKey = config.useLeadsCredentials ? "WATI_API_LEADS_URL" : "WATI_HISTORY_API_URL";
  const tokenKey = config.useLeadsCredentials ? "WATI_API_LEADS_TOKEN" : "WATI_HISTORY_API_TOKEN";
  for (const [key, field] of [[urlKey, "baseUrl"], [tokenKey, "token"], ["WATI_HISTORY_CHANNEL_ID", "channelId"]]) {
    config[field] = value(env, key);
    if (field === "token") config[field] = config[field].replace(/^(?:Bearer\s+)+/i, "").trim();
    if (placeholder(config[field]) && !(field === "channelId" && config.useLeadsCredentials)) config.issues.push({ variable: key, problem: "required" });
  }
  try {
    const url = new URL(config.baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    if (url.protocol !== "https:" || !url.hostname.endsWith(".wati.io") || url.port || url.username || url.password || url.search || url.hash ||
      (config.useLeadsCredentials ? !/^\/\d+$/.test(path) : Boolean(path))) throw new Error();
    config.baseUrl = url.origin;
    config.workspaceKey = `${url.origin}${config.useLeadsCredentials ? path : ""}`;
  } catch { config.issues.push({ variable: urlKey, problem: config.useLeadsCredentials ? "wati_https_account_url_required" : "wati_https_origin_required" }); }
  if (config.useLeadsCredentials) {
    config.expectedAccount = providerPhone(value(env, "WATI_PHONE_NUMBER"));
    if (!config.expectedAccount) config.issues.push({ variable: "WATI_PHONE_NUMBER", problem: "valid_whatsapp_number_required" });
  }
  if (config.channelId && !/^[a-f\d]{24}$/i.test(config.channelId)) config.issues.push({ variable: "WATI_HISTORY_CHANNEL_ID", problem: "connected_channel_id_required" });
  const size = value(env, "WATI_HISTORY_PAGE_SIZE") || "50";
  if (!/^\d{1,3}$/.test(size) || Number(size) < 1 || Number(size) > 100) config.issues.push({ variable: "WATI_HISTORY_PAGE_SIZE", problem: "integer_1_to_100_required" });
  else config.pageSize = Number(size);
  config.key = createHash("sha256").update(JSON.stringify([config.workspaceKey, config.token, config.channelId, config.expectedAccount, config.pageSize])).digest("hex");
  const discovered = discoveredChannels.get(config.key);
  if (!config.channelId && discovered && Date.now() - discovered.at < 60000) { config.channelId = discovered.id; config.defaultChannel = discovered.id === null; config.channelVerified = true; }
  return config;
}
export const publicWatiHistoryConfig = config => ({ enabled: config.enabled, state: !config.enabled ? "disabled" : config.issues.length ? "not_configured" : "configured", issues: config.issues });
export const historyFailure = (code = "unavailable", retryAfter = null) => Object.assign(new ApiError(code === "rate_limited" ? 429 : 502, {
  authentication_failed: "WATI history authentication was rejected. Check the dedicated history token and workspace.",
  forbidden: "WATI denied history access. Check conversation/channel read scopes, role and workspace access.",
  not_found: "The WATI history endpoint or conversation is unavailable for this account.",
  channel_mismatch: "The configured WATI WhatsApp channel could not be verified for this account.",
  invalid_response: "WATI returned unsupported conversation history data.",
  invalid_page: "WATI returned invalid history pagination or message data. Retry this page; saved history is kept.",
  repeated_page: "WATI repeated an earlier history page. Retry after the provider has stabilized; the checkpoint has not advanced.",
  rate_limited: "WATI history is rate limited. Retry after the provider cooldown.",
}[code] || "WATI history could not be fetched. Check the provider and retry."), { historyCode: code, retryAfter });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// Only fixed read routes are constructed here. No outbound send or provider URL
// from a response is ever executed, and Axios errors never leave this client.
export async function historyGet(config, path, params, http = axios, wait = pause) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { data } = await http.get(`${config.baseUrl}/api/ext/v3/${path}`, { params, headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" }, timeout: 15000, maxRedirects: 0, maxContentLength: 5 * 1024 * 1024 });
      if (!data || typeof data !== "object" || Array.isArray(data) || data.error || data.result === false) throw historyFailure("invalid_response");
      return data;
    } catch (error) {
      if (error.historyCode || error.historyInterrupted) throw error;
      const status = error.response?.status, raw = error.response?.headers?.["retry-after"];
      const cooldown = raw ? (/^\d+(?:\.\d+)?$/.test(String(raw)) ? Number(raw) * 1000 : Math.max(0, Date.parse(raw) - Date.now())) : 0;
      if (attempt < 2 && (!status || status === 429 || status >= 500) && cooldown <= 10000) { await wait(Math.max([1000, 3000][attempt], cooldown || 0)); continue; }
      throw Object.assign(historyFailure(status === 401 ? "authentication_failed" : status === 403 ? "forbidden" : status === 404 ? "not_found" : status === 429 ? "rate_limited" : "unavailable", Number.isFinite(cooldown) && cooldown > 0 ? Math.ceil(cooldown / 1000) : null), { providerStatus: status || null });
    }
  }
}
export async function verifyHistoryChannel(config, http, wait) {
  const matches = [];
  for (let page = 1; page <= 100; page++) {
    const data = await historyGet(config, "channels", { page_number: page, page_size: 100 }, http, wait);
    if (!Array.isArray(data.channels) || data.channels.length > 101) throw historyFailure("invalid_response");
    for (const channel of data.channels) {
      const account = providerPhone(channel?.phone_number);
      if (config.channelId ? channel?.id !== config.channelId : account !== config.expectedAccount) continue;
      const id = channel.id ?? null;
      if (String(channel.channel).toLowerCase() !== "whatsapp" || (id !== null && !/^[a-f\d]{24}$/i.test(id)) || !account || channel.is_sandbox === true || config.expectedAccount && account !== config.expectedAccount || id === null && !config.expectedAccount) throw historyFailure("channel_mismatch");
      if (!matches.some(item => item.id === id)) matches.push({ id, account });
    }
    // The default entry repeats on each page and does not count toward size.
    if (data.channels.filter(item => item?.id).length < 100) break;
  }
  if (matches.length !== 1) throw historyFailure("channel_mismatch");
  config.channelId = matches[0].id;
  config.defaultChannel = config.channelId === null;
  config.channelVerified = true;
  discoveredChannels.set(config.key, { id: config.channelId, at: Date.now() });
  return { account: matches[0].account, workspace: historyWorkspace(config) };
}
export const historyChannelKey = config => config.defaultChannel ? `default:${config.expectedAccount}` : config.channelId;
export const historyWorkspace = config => `${config.workspaceKey || config.baseUrl}|${historyChannelKey(config)}`;
export async function fetchHistoryConversations(config, page, http, wait) {
  const data = await historyGet(config, "conversations", { page_number: page, page_size: config.pageSize, channel_type: "whatsapp", ...(config.channelId ? { channel_id: config.channelId } : {}), channel_scope: "all" }, http, wait);
  if (!Array.isArray(data.conversation_list) || data.conversation_list.length > config.pageSize || data.page_number !== page || data.page_size !== config.pageSize) throw historyFailure("invalid_response");
  // WATI omits nullable channel_id on this account's Default WhatsApp rows.
  // Only the phone-verified Default selection accepts that documented case.
  const fingerprint = data.conversation_list.length ? createHash("sha256").update(JSON.stringify(data.conversation_list.map(row => row?.id).sort())).digest("hex") : null;
  return { rows: data.conversation_list.map(row => config.defaultChannel && row && row.channel_id === undefined ? { ...row, channel_id: null } : row), more: data.conversation_list.length === config.pageSize, fingerprint };
}
export async function fetchHistoryMessages(config, conversation, page, http, wait) {
  const data = await historyGet(config, `conversations/${encodeURIComponent(conversation)}/messages`, { page_number: page, page_size: config.pageSize }, http, wait);
  const channelId = config.defaultChannel && data.channel_id === undefined ? null : data.channel_id;
  // Verified live: a requested 50-item page can contain 100 broadcast records,
  // followed by 59 records, then an empty page. page_size describes the request,
  // not a reliable upper bound on the combined provider event list. Retain a
  // response-size/item safety bound and validate the actual page/channel.
  if (!Array.isArray(data.message_list) || data.message_list.length > 1000 || pageInteger(data.page_number) !== page || pageInteger(data.page_size) !== config.pageSize || channelId !== config.channelId) throw historyFailure(channelId !== config.channelId ? "channel_mismatch" : "invalid_page");
  const fingerprint = data.message_list.length ? createHash("sha256").update(JSON.stringify(data.message_list.map(item => typeof item?.id === "string" ? item.id : item).sort((a, b) => String(a).localeCompare(String(b))))).digest("hex") : null;
  return { rows: data.message_list, more: data.message_list.length >= config.pageSize, fingerprint };
}
export function historyDate(input) {
  // The live V3 account returns Unix seconds (sometimes fractional) in
  // timestamp, alongside an ISO created value. Both are provider UTC times.
  if (typeof input === "string" && /^\d{10}(?:\.\d{1,7})?$/.test(input)) {
    const date = new Date(Number(input) * 1000);
    return Number.isFinite(+date) && date.getUTCFullYear() >= 2000 && +date <= Date.now() + 300000 ? date : null;
  }
  if (typeof input !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.test(input)) return null;
  const date = new Date(input.replace(/(\.\d{3})\d+(?=Z|[+-]\d{2}:\d{2}$)/, "$1"));
  return Number.isFinite(+date) && date.getUTCFullYear() >= 2000 && +date <= Date.now() + 300000 && new Date(`${input.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === input.slice(0, 10) ? date : null;
}
export function historyMessage(item, conversationId) {
  const broadcast = item?.event_type === "broadcastMessage";
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const system = !broadcast && item.event_type !== "message";
  const sentAt = historyDate(item.timestamp) || historyDate(item.created), id = typeof item.id === "string" && item.id.trim().length <= 150 ? providerText(item.id, 150) : null;
  if (!id || !sentAt || !broadcast && !system && typeof item.owner !== "boolean" || item.conversation_id && item.conversation_id !== conversationId) return null;
  if (system) return { type: "system", direction: "system", status: "received", providerRecordId: id, sentAt,
    historyEventType: providerText(item.event_type, 100), text: providerText(item.detailed_event_description, 65536) || providerText(item.event_description, 65536) || providerText(item.text, 65536) };
  // Verified V3 broadcast records carry final_text/status_string/created and
  // omit owner/type. They are outgoing templates; no template name is guessed.
  const content = broadcast ? { type: "template", text: providerText(item.final_text, 65536), template: { name: null } } : watiContent(item);
  if (item.type === "template") Object.assign(content, { type: "template", template: { name: providerText(item.template_name, 200) } });
  const outgoing = broadcast || item.owner, status = providerText(broadcast ? item.status_string : item.status, 30)?.toLowerCase();
  return { ...content, providerRecordId: id, direction: outgoing ? "outgoing" : "incoming", sentAt,
    senderName: providerText(item.operator_name, 150), localIds: typeof item.local_message_id === "string" && item.local_message_id ? [item.local_message_id.slice(0, 150)] : undefined,
    // Some account versions enrich events with WhatsApp/reply IDs. They are
    // optional; a missing ID is never replaced by a contact or conversation ID.
    whatsappMessageId: providerText(item.whatsapp_message_id, 2048), replyTo: providerText(item.reply_context_id, 2048),
    historyEventType: providerText(item.event_type, 100), historyMessageType: providerText(typeof item.type === "string" ? item.type : null, 100),
    status: !outgoing ? "received" : ["sent", "delivered", "read", "failed"].includes(status) ? status : "unconfirmed" };
}

export function historyRecordIssue(item, conversationId) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return "invalid_record";
  if (item.conversation_id && item.conversation_id !== conversationId) return "unrelated_conversation";
  if (typeof item.id !== "string" || !item.id.trim() || item.id.trim().length > 150) return "invalid_identifier";
  if (!historyDate(item.timestamp) && !historyDate(item.created)) return "invalid_timestamp";
  return "invalid_direction";
}

export async function downloadHistoryMedia(message, conversation, http = axios) {
  const config = watiHistoryConfig();
  if (!config.enabled || config.issues.length) throw historyFailure("channel_mismatch");
  if (!config.channelId && !config.channelVerified) await verifyHistoryChannel(config, http);
  if (conversation?.watiHistory?.workspace !== historyWorkspace(config)) throw historyFailure("channel_mismatch");
  const ref = message.attachment?.providerRef;
  if (typeof ref !== "string" || !ref || ref.length > 150) throw historyFailure("invalid_response");
  try {
    const response = await http.get(`${config.baseUrl}/api/ext/v3/conversations/messages/file/${encodeURIComponent(ref)}`, {
      headers: { Authorization: `Bearer ${config.token}` }, timeout: 30000, maxRedirects: 0, maxContentLength: 16 * 1024 * 1024, responseType: "arraybuffer" });
    return Buffer.from(response.data);
  } catch { throw historyFailure("unavailable"); }
}
