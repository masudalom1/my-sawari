import { providerPhone, providerText, providerMessage } from "./payload.js";
import ApiError from "../utils/ApiError.js";

const record = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const lines = (...values) => values.filter(value => typeof value === "string" && value.trim()).join("\n").slice(0, 4096) || null;
const MEDIA = ["image", "video", "audio", "document", "sticker"];
const place = value => lines(value.name, value.address, Number.isFinite(Number(value.latitude)) && Number.isFinite(Number(value.longitude))
  ? `https://www.google.com/maps/search/?api=1&query=${Number(value.latitude)},${Number(value.longitude)}` : null);
const pendingMedia = values => ({ state: values.providerRef ? "pending" : "failed", attempts: 0, nextAttemptAt: new Date(), ...values });

// What a customer sent, in one shape for every provider. `message` in the lead
// event ledger still holds plain text only.
export function metaContent(message) {
  const type = message.type, body = record(message[type]);
  if (type === "text") return { type, text: providerMessage(body.body) };
  if (MEDIA.includes(type)) return { type, text: providerText(body.caption, 4096),
    attachment: pendingMedia({ providerRef: providerText(body.id, 150), name: providerText(body.filename, 200), mimeType: providerText(body.mime_type, 100) }) };
  if (type === "location") return { type, text: place(body) };
  if (type === "contacts") return { type, text: lines(...(Array.isArray(message.contacts) ? message.contacts : []).slice(0, 10)
    .map(person => [record(record(person).name).formatted_name, ...(Array.isArray(person?.phones) ? person.phones : []).slice(0, 3).map(item => item?.phone)].filter(Boolean).join(" · "))) };
  if (type === "button") return { type: "interactive", text: lines(body.text) };
  if (type === "interactive") { const reply = record(body.button_reply || body.list_reply); return { type, text: lines(reply.title, reply.description) }; }
  if (type === "reaction") return { type, text: providerText(body.emoji, 20) };
  return { type: "unsupported", text: null };
}

export function watiContent(body) {
  const raw = String(body.type || "").toLowerCase(), type = { voice: "audio", ptt: "audio", file: "document", contact: "contacts", button: "interactive" }[raw] || raw;
  if (type === "text") return { type, text: providerMessage(body.text) };
  if (MEDIA.includes(type)) {
    // `data` names the file on Wati. Only its last part is kept, as a display name;
    // the bytes are always read by message ID, never from a URL in the payload.
    const file = typeof body.data === "string" ? body.data.split(/[?#]/)[0].split(/[\\/=]/).pop() : null;
    return { type, text: providerText(body.text, 4096), attachment: pendingMedia({ providerRef: providerText(body.id, 150), name: providerText(file, 200) }) };
  }
  if (type === "location") return { type, text: lines(providerText(body.text, 2000)) || place(record(body.data)) };
  const reply = record(body.interactiveButtonReply || body.listReply || body.buttonReply);
  if (type === "interactive" || reply.title || reply.text) return { type: "interactive", text: lines(reply.title || reply.text, reply.description) || providerText(body.text, 4096) };
  if (type === "contacts") return { type, text: providerText(body.text, 4096) };
  if (type === "reaction") return { type, text: providerText(body.text, 20) };
  return { type: "unsupported", text: providerText(body.text, 4096) };
}

// Provider error text may repeat the customer's number.
export const safeReason = value => typeof value === "string" ? value.replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]").replace(/https?:\/\/\S+/g, "[link]").trim().slice(0, 300) || null : null;
const seconds = value => { const at = Number(value); return Number.isFinite(at) && at > 0 && at < 1e11 ? new Date(at * 1000) : new Date(); };
const META_STATUS = { sent: "sent", delivered: "delivered", read: "read", played: "read", failed: "failed" };

// Delivery receipts inside a Meta webhook whose signature was already checked.
export function metaReceipts(payload, config) {
  const receipts = [];
  for (const entry of payload.entry) for (const change of entry.changes) {
    const value = change.field === "messages" ? record(change.value) : {};
    if (!Array.isArray(value.statuses) || value.metadata?.phone_number_id !== config.phoneNumberId) continue;
    for (const item of value.statuses.slice(0, 1000)) {
      const status = META_STATUS[item?.status], id = providerText(item?.id, 2048), error = record(item?.errors?.[0]);
      if (!status || !id) continue;
      receipts.push({ status, at: seconds(item.timestamp), whatsappMessageId: id,
        ...(status === "failed" ? { failure: { code: providerText(String(error.code ?? ""), 40), message: safeReason(error.error_data?.details || error.title || error.message) } } : {}) });
    }
  }
  return receipts;
}

const WATI_STATUS = { sessionMessageSent: "sent", templateMessageSent: "sent", sentMessageDELIVERED: "delivered", sentMessageREAD: "read",
  sentMessageREPLIED: "read", templateMessageFailed: "failed", sessionMessageFailed: "failed" };
// Wati names each receipt as its own event. The "_v2" forms carry every message ID.
export function watiReceipts(body, config) {
  const event = String(body.eventType).replace(/_bsuid$/, "").replace(/_v2$/, ""), status = WATI_STATUS[event];
  if (!Object.hasOwn(WATI_STATUS, event)) return [];
  if (body.channelType && body.channelType !== "WhatsApp") return [];
  if (body.channelPhoneNumber && providerPhone(body.channelPhoneNumber) !== config.number) return [];
  const timestamp = typeof body.timestamp === "string" && /^\d{1,12}(?:\.\d{1,7})?$/.test(body.timestamp) || typeof body.timestamp === "number" && Number.isFinite(body.timestamp)
    ? new Date(Number(body.timestamp) * 1000) : null;
  const created = typeof body.created === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)$/.test(body.created) ? new Date(body.created) : null;
  const usable = date => date && Number.isFinite(+date) && date.getUTCFullYear() >= 2000 && +date <= Date.now() + 300000;
  // Template-sent callbacks use created (ISO), unlike session callbacks' Unix
  // timestamp. Processing time is never substituted for missing provider time.
  const at = usable(timestamp) ? timestamp : usable(created) ? created : null;
  const receipt = { status, at, whatsappMessageId: providerText(body.whatsappMessageId, 2048),
    providerRecordId: providerText(body.id, 150), localMessageId: providerText(body.localMessageId, 150) };
  if (!receipt.whatsappMessageId && !receipt.providerRecordId && !receipt.localMessageId) return [];
  if (!at) throw new ApiError(400, "A valid WATI event timestamp or creation time is required.");
  if (status === "failed") receipt.failure = { code: providerText(body.failedCode, 40), message: safeReason(body.failedDetail) };
  // A message a colleague or bot sent from Wati itself belongs in the thread too.
  const phoneNumber = status === "sent" && providerPhone(body.channelPhoneNumber) === config.number ? providerPhone(body.waId) : null;
  if (phoneNumber) receipt.sent = { phoneNumber, senderName: providerText(body.operatorName, 150),
    replyTo: providerText(body.replyContextId, 2048), ...(event === "templateMessageSent"
      ? { type: "template", text: providerText(body.text, 4096), template: { name: providerText(body.templateName, 200) } } : watiContent(body)) };
  return [receipt];
}
