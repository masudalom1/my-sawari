import { createHmac } from "node:crypto";
import ApiError from "../utils/ApiError.js";
import { equalSecret, objectPayload, providerEventId, providerPhone, providerText, providerMessage, unixEventTime } from "./payload.js";
import { normalizedEvent } from "./normalized-event.js";
import { metaContent } from "./message-content.js";

// The business number, so one number connected to two providers is one inbox thread.
export const metaAccount = metadata => providerPhone(String(metadata?.display_phone_number || "").replace(/[^\d+]/g, "")) ||
  providerPhone(process.env.WHATSAPP_PHONE_NUMBER || "") || `meta:${metadata?.phone_number_id}`;

export function verifyMetaSignature(rawBody, signature, secret) {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== "string" || !/^sha256=[a-f\d]{64}$/i.test(signature) || !secret) return false;
  return equalSecret(signature.toLowerCase(), `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
}

// Meta messages webhook: only incoming messages, never delivery/status events.
export function whatsappBusinessLeads(payload, config) {
  const body = objectPayload(payload);
  if (body.object !== "whatsapp_business_account" || !Array.isArray(body.entry)) throw new ApiError(400, "Invalid WhatsApp webhook envelope.");
  const events = [], ignored = {};
  const skip = reason => { ignored[reason] = (ignored[reason] || 0) + 1; };
  let examined = 0;
  for (const entry of body.entry) {
    objectPayload(entry);
    if (entry.id !== config.businessAccountId) throw new ApiError(403, "Provider account mismatch.");
    if (!Array.isArray(entry.changes)) throw new ApiError(400, "Invalid WhatsApp webhook changes.");
    for (const change of entry.changes) {
      objectPayload(change);
      if (change.field !== "messages") { skip("other_event"); continue; }
      const value = objectPayload(change.value);
      if (value.messages === undefined) { skip("status_or_other_event"); continue; }
      if (!Array.isArray(value.messages)) throw new ApiError(400, "Invalid WhatsApp message batch.");
      if (value.metadata?.phone_number_id !== config.phoneNumberId) throw new ApiError(403, "Provider account mismatch.");
      for (const message of value.messages) {
        if (++examined > 1000) throw new ApiError(400, "Webhook message batch is too large.");
        objectPayload(message);
        const phoneNumber = providerPhone(message.from);
        if (!phoneNumber) { skip("phone_unavailable"); continue; }
        const contact = Array.isArray(value.contacts) ? value.contacts.find(person => person?.wa_id === message.from || message.from_user_id && person?.user_id === message.from_user_id) : null;
        const eventTime = unixEventTime(message.timestamp);
        const text = message.type === "text" ? providerMessage(message.text?.body) : null;
        events.push(normalizedEvent(config, { externalEventId: providerEventId(message.id),
          externalContactId: providerText(message.from_user_id || contact?.user_id || message.from, 150),
          phoneNumber, customerName: providerText(contact?.profile?.name, 150), eventTimestamp: eventTime,
          eventType: "incoming_message", message: text, contactMade: true, account: metaAccount(value.metadata), content: metaContent(message),
          whatsappMessageId: message.id, replyToMessageId: providerText(message.context?.id, 2048) }));
      }
    }
  }
  return { events, ignored };
}
