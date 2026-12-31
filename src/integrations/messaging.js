import axios from "axios";
import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";
import { safeReason } from "./message-content.js";

// Outbound WhatsApp messaging. Credentials are read here, on the server, and are
// never part of a result or an error.
const TIMEOUT_MS = 20_000;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
const value = name => typeof process.env[name] === "string" ? process.env[name].trim() : "";
const array = input => Array.isArray(input) ? input : [];

// `sent` says what is known after a failure: "no" is safe to retry; "unknown"
// means the provider may already have accepted the message.
export class MessagingError extends Error {
  constructor(message, { code = null, sent = "no", optedOut = false } = {}) { super(message); Object.assign(this, { code, sent, optedOut }); }
}

export function messagingConfig(provider) {
  const required = provider === "wati" ? ["WATI_API_URL", "WATI_TENANT_ID", "WATI_API_TOKEN", "WATI_PHONE_NUMBER"]
    : ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_API_VERSION", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_BUSINESS_ACCOUNT_ID"];
  const missing = required.filter(name => !value(name));
  const config = { provider, ready: !missing.length, missing };
  if (provider === "wati") {
    config.account = normalizeLeadPhone(value("WATI_PHONE_NUMBER"));
    config.root = value("WATI_API_URL").replace(/\/+$/, "") + "/" + encodeURIComponent(value("WATI_TENANT_ID"));
    config.token = value("WATI_API_TOKEN").replace(/^Bearer\s+/i, "");
    if (!missing.length && !config.account) Object.assign(config, { ready: false, missing: ["WATI_PHONE_NUMBER"] });
  } else {
    // The number is optional: Meta names it in every webhook.
    config.account = normalizeLeadPhone(value("WHATSAPP_PHONE_NUMBER"));
    config.phoneNumberId = value("WHATSAPP_PHONE_NUMBER_ID"); config.businessAccountId = value("WHATSAPP_BUSINESS_ACCOUNT_ID");
    config.root = `https://graph.facebook.com/${value("WHATSAPP_API_VERSION")}`; config.token = value("WHATSAPP_ACCESS_TOKEN");
    if (!missing.length && (!/^v\d{1,3}\.0$/.test(value("WHATSAPP_API_VERSION")) || ![config.phoneNumberId, config.businessAccountId].every(id => /^\d+$/.test(id)))) Object.assign(config, { ready: false, missing: ["WHATSAPP_API_VERSION"] });
  }
  return config;
}
function ready(provider) {
  const config = messagingConfig(provider);
  if (!config.ready) throw new MessagingError("This WhatsApp account is not connected for sending. Ask an administrator to finish its setup.", { code: "not_configured" });
  return config;
}
const headers = config => ({ Authorization: `Bearer ${config.token}`, Accept: "application/json" });

const META_REASONS = {
  131047: "More than 24 hours have passed since the customer's last message. Send an approved template.",
  131026: "WhatsApp could not deliver to this number. It may not use WhatsApp.",
  131050: "This customer has opted out of these messages.",
  131049: "WhatsApp did not deliver this to protect the customer from too many messages. Try later.",
  130403: "This customer has blocked the business.",
  130429: "Too many messages were sent. Wait a moment and retry.",
  132000: "The template values do not match the approved template.",
  132001: "This template or language is not approved.",
  190: "The WhatsApp access token is no longer valid. Ask an administrator to renew it.",
};
export const providerReason = (code, fallback) => META_REASONS[code] || safeReason(fallback) || "WhatsApp did not accept the message.";

// Only an explicit refusal, or a connection that was never made, proves that
// nothing was sent. A timeout, a dropped connection or a 5xx does not.
export function sendFailure(error) {
  if (error instanceof MessagingError) return error;
  const status = error?.response?.status, detail = error?.response?.data?.error;
  if (status >= 400 && status < 500 && status !== 408) {
    const code = detail?.code ?? status;
    return new MessagingError(status === 401 || status === 403 ? META_REASONS[190].replace("WhatsApp access token", "provider access token")
      : status === 429 ? META_REASONS[130429] : providerReason(code, detail?.error_data?.details || detail?.message || error.response.data?.info || error.response.data?.message),
    { code: String(code), optedOut: code === 131050 });
  }
  if (!status && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(error?.code)) return new MessagingError("The provider could not be reached. Nothing was sent.", { code: "unreachable" });
  return new MessagingError("The provider did not confirm this message. It may have been sent.", { code: "unconfirmed", sent: "unknown" });
}

const metaResult = response => {
  const id = response.data?.messages?.[0]?.id;
  if (typeof id !== "string" || !id) throw new MessagingError("The provider did not confirm this message. It may have been sent.", { code: "unconfirmed", sent: "unknown" });
  return { whatsappMessageId: id };
};
const watiResult = response => {
  const data = response.data, receiver = array(data?.receivers)[0];
  if (data?.ok === false || data?.result === false || data?.result === "false" || receiver && (receiver.isValidWhatsAppNumber === false || array(receiver.errors).length)) {
    throw new MessagingError(safeReason(data?.info || (typeof data?.message === "string" ? data.message : null)) || "Wati did not accept the message.", { code: "rejected" });
  }
  if (![true, "success"].includes(data?.result) && data?.ok !== true) throw new MessagingError("The provider did not confirm this message. It may have been sent.", { code: "unconfirmed", sent: "unknown" });
  const id = data.message && typeof data.message === "object" ? data.message.id : null;
  return { ...(typeof id === "string" && id ? { providerRecordId: id.slice(0, 150) } : {}),
    ...(typeof receiver?.localMessageId === "string" ? { localMessageId: receiver.localMessageId.slice(0, 150) } : {}) };
};
const attempt = async run => { try { return await run(); } catch (error) { throw sendFailure(error); } };
const form = (fields, bytes, file) => { const data = new FormData(); for (const [key, item] of Object.entries(fields)) data.append(key, item); data.append("file", new Blob([bytes], { type: file.mimeType }), file.name); return data; };
const mediaKind = mimeType => /^(image|video|audio)\//.exec(mimeType)?.[1] || "document";

// message: { type, text, template, attachment, replyTo }, to: "+<digits>".
export function sendMessage(provider, { to, message, bytes = null, localMessageId }) {
  return attempt(async () => {
    const config = ready(provider), target = to.replace(/^\+/, ""), request = { headers: headers(config), timeout: TIMEOUT_MS, maxRedirects: 0 };
    if (provider === "wati") {
      const channel = config.account.replace(/^\+/, "");
      if (message.type === "template") return watiResult(await axios.post(`${config.root}/api/v2/sendTemplateMessage?whatsappNumber=${target}`,
        { template_name: message.template.name, broadcast_name: `lead_conversation_${localMessageId}`, channel_number: channel,
          parameters: message.template.parameters.map(({ name, value: text }) => ({ name, value: text })) }, request));
      if (message.attachment?.key) return watiResult(await axios.post(`${config.root}/api/v1/sendSessionFile/${target}`, form({}, bytes, message.attachment),
        { ...request, timeout: 60_000, params: { ...(message.text ? { caption: message.text } : {}), channelPhoneNumber: channel } }));
      return watiResult(await axios.post(`${config.root}/api/v1/sendSessionMessage/${target}`, null,
        { ...request, params: { messageText: message.text, channelPhoneNumber: channel, localMessageId, ...(message.replyTo ? { replyContextId: message.replyTo } : {}) } }));
    }
    const body = { messaging_product: "whatsapp", recipient_type: "individual", to: target, ...(message.replyTo ? { context: { message_id: message.replyTo } } : {}) };
    if (message.type === "template") {
      const { name, language, parameters } = message.template, positional = parameters.every(item => /^\d+$/.test(item.name.replace(/^header\./, "")));
      const part = type => parameters.filter(item => item.name.startsWith("header.") === (type === "header"))
        .map(item => ({ type: "text", ...(positional ? {} : { parameter_name: item.name.replace(/^header\./, "") }), text: item.value }));
      const components = ["header", "body"].map(type => ({ type, parameters: part(type) })).filter(item => item.parameters.length);
      Object.assign(body, { type: "template", template: { name, language: { code: language }, ...(components.length ? { components } : {}) } });
    } else if (message.attachment?.key) {
      // An upload that fails has sent nothing, whatever the reason.
      let mediaId;
      try { mediaId = (await axios.post(`${config.root}/${config.phoneNumberId}/media`, form({ messaging_product: "whatsapp", type: message.attachment.mimeType }, bytes, message.attachment), { ...request, timeout: 60_000 })).data?.id; }
      catch (error) { const failure = sendFailure(error); throw failure.sent === "no" ? failure : new MessagingError("The file could not be uploaded to WhatsApp. Nothing was sent.", { code: "upload_failed" }); }
      if (typeof mediaId !== "string") throw new MessagingError("The file could not be uploaded to WhatsApp. Nothing was sent.", { code: "upload_failed" });
      const kind = mediaKind(message.attachment.mimeType);
      Object.assign(body, { type: kind, [kind]: { id: mediaId, ...(message.text && kind !== "audio" ? { caption: message.text } : {}), ...(kind === "document" ? { filename: message.attachment.name } : {}) } });
    } else Object.assign(body, { type: "text", text: { preview_url: false, body: message.text } });
    return metaResult(await axios.post(`${config.root}/${config.phoneNumberId}/messages`, body, request));
  });
}

// ---------- Templates ----------
const placeholders = text => [...new Set([...String(text || "").matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map(match => match[1]))];
const UNSUPPORTED = "This template needs a media, button or carousel value. Send it from the provider's own dashboard.";
export function metaTemplate(item) {
  const part = type => array(item.components).find(component => component?.type === type) || {}, header = part("HEADER"), body = part("BODY");
  const needsMore = ["IMAGE", "VIDEO", "DOCUMENT", "LOCATION"].includes(header.format) || array(item.components).some(component => ["CAROUSEL", "LIMITED_TIME_OFFER"].includes(component?.type)) ||
    array(part("BUTTONS").buttons).some(button => placeholders(button?.url).length || ["COPY_CODE", "OTP", "FLOW"].includes(button?.type));
  return { name: item.name, language: item.language, category: item.category || null, header: header.text || null, body: body.text || "", footer: part("FOOTER").text || null,
    parameters: [...placeholders(header.text).map(name => `header.${name}`), ...placeholders(body.text)], sendable: !needsMore, reason: needsMore ? UNSUPPORTED : null };
}
export function watiTemplate(item) {
  const header = item.header && typeof item.header === "object" ? item.header : {}, kind = String(header.typeString || header.headerTypeString || "").toLowerCase();
  const body = item.bodyOriginal || item.body || "", headerText = header.text || header.headerOriginal || null;
  const buttonValues = placeholders(JSON.stringify(array(item.buttons)));
  const staticMedia = [header.mediaHeaderId, header.link, header.mediaFromPC].some(entry => typeof entry === "string" && entry.trim() && !placeholders(entry).length);
  const needsMore = ["image", "video", "document"].includes(kind) && !staticMedia || array(item.carouselCards).length > 0;
  return { name: item.elementName, language: typeof item.language === "string" ? item.language : item.language?.value || null, category: item.category || null,
    header: headerText, body, footer: item.footer || null, parameters: [...new Set([...placeholders(headerText), ...placeholders(body), ...buttonValues])], sendable: !needsMore, reason: needsMore ? UNSUPPORTED : null };
}
const templateCache = new Map(), TEMPLATE_AGE_MS = 5 * 60_000;
export const clearTemplateCache = () => templateCache.clear();
export async function listTemplates(provider) {
  const config = ready(provider), key = `${provider}:${config.root}:${config.businessAccountId || ""}`, known = templateCache.get(key);
  if (known && Date.now() - known.at < TEMPLATE_AGE_MS) return known.templates;
  const templates = [], request = { headers: headers(config), timeout: TIMEOUT_MS, maxRedirects: 0 };
  try {
    let after;
    for (let page = 1; page <= 10; page++) {
      if (provider === "wati") {
        const { data } = await axios.get(`${config.root}/api/v1/getMessageTemplates`, { ...request, params: { pageSize: 100, pageNumber: page } });
        if (!["success", true].includes(data?.result) || !Array.isArray(data?.messageTemplates)) throw new Error("Unexpected response");
        templates.push(...data.messageTemplates.filter(item => item?.status === "APPROVED" && item.elementName).map(watiTemplate));
        if (data.messageTemplates.length < 100) break;
      } else {
        const { data } = await axios.get(`${config.root}/${config.businessAccountId}/message_templates`, { ...request, params: { fields: "name,language,status,category,components", limit: 100, ...(after ? { after } : {}) } });
        if (!Array.isArray(data?.data)) throw new Error("Unexpected response");
        templates.push(...data.data.filter(item => item?.status === "APPROVED" && item.name).map(metaTemplate));
        after = data.paging?.next && data.paging.cursors?.after;
        if (!after) break;
      }
    }
  } catch { throw new ApiError(502, "Templates could not be loaded from the provider. Please retry."); } // Axios errors hold credentials.
  templates.sort((a, b) => a.name.localeCompare(b.name));
  templateCache.set(key, { at: Date.now(), templates });
  return templates;
}
export const renderTemplate = (template, parameters) => {
  const values = new Map(parameters.map(item => [item.name, item.value]));
  const fill = (text, prefix = "") => text?.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name) => values.get(prefix + name) ?? values.get(name) ?? match);
  return [fill(template.header, "header."), fill(template.body), template.footer].filter(Boolean).join("\n\n").slice(0, 8000);
};

// ---------- Received media ----------
export async function downloadMedia(provider, ref) {
  const config = ready(provider), request = { headers: { Authorization: `Bearer ${config.token}` }, timeout: 60_000, responseType: "arraybuffer", maxContentLength: MAX_FILE_BYTES, maxRedirects: 0 };
  let url;
  if (provider === "wati") url = new URL(`/api/ext/v3/conversations/messages/file/${encodeURIComponent(ref)}`, config.root).href;
  else {
    const { data } = await axios.get(`${config.root}/${encodeURIComponent(ref)}`, { headers: headers(config), timeout: TIMEOUT_MS, maxRedirects: 0, params: { phone_number_id: config.phoneNumberId } });
    url = data?.url;
    // The access token only ever goes to Meta.
    if (!/^https:\/\/([\w-]+\.)*(fbcdn\.net|fbsbx\.com|facebook\.com|whatsapp\.net)\//.test(url || "")) throw new Error("Unexpected media address");
  }
  const response = await axios.get(url, request);
  return Buffer.from(response.data);
}
