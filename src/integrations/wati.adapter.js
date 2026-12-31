import ApiError from "../utils/ApiError.js";
import { objectPayload, providerEventId, providerPhone, providerText, providerMessage, unixEventTime, ignoredEvent } from "./payload.js";
import { normalizedEvent } from "./normalized-event.js";
import { watiContent } from "./message-content.js";

// docs.wati.io/reference/message-received and /message-received-bsuid.
export function watiLeads(payload, config) {
  const body = objectPayload(payload);
  if (typeof body.eventType !== "string" || !body.eventType) throw new ApiError(400, "A webhook event type is required.");
  if (!["message", "message_bsuid"].includes(body.eventType)) return ignoredEvent("other_event");
  if (body.channelType && body.channelType !== "WhatsApp") return ignoredEvent("other_channel");
  if (body.owner === true) return ignoredEvent("outgoing_message");
  if (body.owner !== false) throw new ApiError(400, "Message ownership is required.");
  if (providerPhone(body.channelPhoneNumber) !== config.number) throw new ApiError(403, "Provider account mismatch.");
  if (body.eventType === "message_bsuid" && !providerText(body.bsuid, 150)) throw new ApiError(400, "The Wati contact identifier is required.");
  // Fleet requires an actual phone. A BSUID/username is never a substitute;
  // subscribe to the phone-bearing message event when phone is unavailable.
  const phoneNumber = providerPhone(body.waId);
  if (!phoneNumber) return ignoredEvent("phone_unavailable");
  const eventTime = unixEventTime(body.timestamp);
  const text = body.type === "text" ? providerMessage(body.text) : null;
  return { events: [normalizedEvent(config, { externalEventId: providerEventId(body.whatsappMessageId || body.id),
    externalContactId: providerText(body.bsuid || body.waId, 150), phoneNumber,
    customerName: providerText(body.senderName, 150), eventTimestamp: eventTime,
    eventType: "incoming_message", message: text, contactMade: true,
    conversationId: providerText(body.conversationId, 150), account: config.number, content: watiContent(body),
    providerRecordId: providerText(body.id, 150),
    whatsappMessageId: providerText(body.whatsappMessageId, 2048),
    replyToMessageId: providerText(body.replyContextId, 2048) })], ignored: {} };
}
