export const LEAD_EVENT_COLLECTION = "vercelLeadIntegrationEvents";
export const LEAD_EVENT_INDEXES = [
  { key: { businessName: 1, provider: 1, externalEventId: 1 }, name: "unique_lead_provider_event", unique: true,
    partialFilterExpression: { kind: "event" } },
  { key: { businessName: 1, canonicalMessageKey: 1 }, name: "unique_lead_whatsapp_message", unique: true,
    partialFilterExpression: { canonicalMessageKey: { $type: "string" } } },
  { key: { businessName: 1, provider: 1, providerRecordId: 1 }, name: "unique_lead_provider_record", unique: true,
    partialFilterExpression: { providerRecordId: { $type: "string" } } },
  // A transaction touches one phone fence before matching. This serializes
  // simultaneous first enquiries without making VercelLead.mobileNumber unique.
  { key: { businessName: 1, phoneNumber: 1 }, name: "unique_lead_phone_fence", unique: true,
    partialFilterExpression: { kind: "phone_fence" } },
  { key: { businessName: 1, provider: 1, conversationId: 1, lead: 1 }, name: "lead_event_conversation" },
  { key: { businessName: 1, phoneNumber: 1, provider: 1, conversationId: 1 }, name: "lead_event_contact_threads" },
  { key: { businessName: 1, status: 1, createdAt: -1 }, name: "lead_event_review" },
  { key: { lead: 1, eventTimestamp: -1, _id: -1 }, name: "lead_event_history" },
];
