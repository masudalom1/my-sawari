import axios from "axios";
import { createHash } from "node:crypto";
import ApiError from "../utils/ApiError.js";
import { providerPhone, providerText } from "./payload.js";
import { watiContent } from "./message-content.js";

const value = (env, key) => typeof env[key] === "string" ? env[key].trim() : "";
const placeholder = input => !input || /^(?:<.*>|YOUR[_ -].*|CHANGE[_ -]?ME|REPLACE[_ -].*)$/i.test(input);
const discoveredChannels = new Map();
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
      if (error.historyCode) throw error;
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
  return { rows: data.conversation_list.map(row => config.defaultChannel && row.channel_id === undefined ? { ...row, channel_id: null } : row), more: data.conversation_list.length === config.pageSize };
}
export async function fetchHistoryMessages(config, conversation, page, http, wait) {
  const data = await historyGet(config, `conversations/${encodeURIComponent(conversation)}/messages`, { page_number: page, page_size: config.pageSize }, http, wait);
  const channelId = config.defaultChannel && data.channel_id === undefined ? null : data.channel_id;
  if (!Array.isArray(data.message_list) || data.message_list.length > config.pageSize || data.page_number !== page || data.page_size !== config.pageSize || channelId !== config.channelId) throw historyFailure(channelId !== config.channelId ? "channel_mismatch" : "invalid_response");
  return { rows: data.message_list, more: data.message_list.length === config.pageSize };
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
  if (!item || !broadcast && item.event_type !== "message") return null;
  const sentAt = historyDate(item.timestamp || item.created), id = providerText(item.id, 150);
  if (!id || !sentAt || !broadcast && typeof item.owner !== "boolean" || item.conversation_id && item.conversation_id !== conversationId) return null;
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
    status: !outgoing ? "received" : ["sent", "delivered", "read", "failed"].includes(status) ? status : "unconfirmed" };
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
