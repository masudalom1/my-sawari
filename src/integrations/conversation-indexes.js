// Lead Conversation storage. Explicit names keep it apart from website data.
export const CONVERSATION_COLLECTION = "vercelLeadConversations";
export const MESSAGE_COLLECTION = "vercelLeadMessages";
export const MESSAGE_EVENT_COLLECTION = "vercelLeadMessageEvents";
export const ACTIVITY_COLLECTION = "vercelLeadActivities";
const text = field => ({ [field]: { $type: "string" } });

export const CONVERSATION_INDEXES = Object.freeze({
  [CONVERSATION_COLLECTION]: [
    // One thread per customer and business number, whichever provider delivered it.
    { key: { businessName: 1, account: 1, phoneNumber: 1 }, name: "unique_conversation_contact", unique: true },
    { key: { businessName: 1, archivedAt: 1, lastMessageAt: -1, _id: -1 }, name: "conversation_inbox" },
    { key: { lead: 1, lastMessageAt: -1 }, name: "conversation_lead" },
    { key: { businessName: 1, phoneNumber: 1 }, name: "conversation_phone" },
  ],
  [MESSAGE_COLLECTION]: [
    { key: { businessName: 1, account: 1, messageKey: 1 }, name: "unique_message_whatsapp_id", unique: true, partialFilterExpression: text("messageKey") },
    { key: { businessName: 1, account: 1, provider: 1, providerRecordId: 1 }, name: "unique_message_provider_record", unique: true, partialFilterExpression: text("providerRecordId") },
    { key: { businessName: 1, account: 1, watiRecordId: 1 }, name: "unique_message_wati_alias", unique: true, partialFilterExpression: text("watiRecordId") },
    { key: { conversation: 1, clientKey: 1 }, name: "unique_message_client_key", unique: true, partialFilterExpression: text("clientKey") },
    { key: { conversation: 1, sentAt: -1, _id: -1 }, name: "message_history" },
    { key: { conversation: 1, createdAt: -1 }, name: "message_unread", partialFilterExpression: { direction: "incoming" } },
    { key: { businessName: 1, localIds: 1 }, name: "message_local_id", partialFilterExpression: { direction: "outgoing" } },
    { key: { status: 1, updatedAt: 1 }, name: "message_pending", partialFilterExpression: { status: "pending" } },
    { key: { "attachment.state": 1, "attachment.nextAttemptAt": 1 }, name: "message_media_pending", partialFilterExpression: { "attachment.state": "pending" } },
    // "none": Hindi, Hinglish and English words are all searched exactly as written.
    { key: { businessName: 1, text: "text" }, name: "message_text", default_language: "none", language_override: "searchLanguage" },
  ],
  [MESSAGE_EVENT_COLLECTION]: [
    { key: { businessName: 1, key: 1 }, name: "unique_message_event", unique: true },
    { key: { businessName: 1, refs: 1 }, name: "message_event_refs" },
  ],
  [ACTIVITY_COLLECTION]: [
    { key: { lead: 1, at: -1, _id: -1 }, name: "activity_timeline" },
    { key: { businessName: 1, ref: 1 }, name: "unique_activity_ref", unique: true, partialFilterExpression: text("ref") },
  ],
});
