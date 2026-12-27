import { providerEventId, providerText } from "./payload.js";

// Only adapters construct these events; request bodies never become lead updates.
export function normalizedEvent(config, values) {
  return {
    provider: config.provider,
    externalContactId: null,
    eventType: null,
    phoneNumber: null,
    customerName: null,
    eventTimestamp: null,
    message: null,
    callStatus: null,
    callDuration: null,
    isMissedCall: null,
    conversationId: null,
    replyToMessageId: null,
    contactMade: false,
    providerRecordId: null,
    ...values,
    externalEventId: providerEventId(values.externalEventId),
    // WhatsApp IDs can exceed the stored externalLeadId field's length.
    whatsappMessageId: providerText(values.whatsappMessageId, 2048),
  };
}
