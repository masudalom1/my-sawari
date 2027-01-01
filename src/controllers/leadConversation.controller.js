import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import VercelLead from "../models/vercelLead.model.js";
import { ACTIVITY_CATEGORIES } from "../models/vercelLeadActivity.model.js";
import { LEAD_PROVIDERS } from "../integrations/config.js";
import { messagingConfig } from "../integrations/messaging.js";
import { leadManagementScope, objectId } from "../services/leadManagement.service.js";
import { unreadCounts } from "../services/leadNotifications.service.js";
import { listActivity, providerName } from "../services/leadActivity.service.js";
import { conversationTemplates, cursorOf, decodeCursor, describeConversation, listConversations, listMessages, openLeadConversation, readMessageFile, retryMessage,
  sendConversationMessage, setConversationArchived, setConversationRead } from "../services/leadConversation.service.js";
import { announceRead } from "../realtime/leadEvents.js";
import { normalizeLeadChoice } from "../../shared/leadValidation.mjs";
import { conversationSyncStatus, startConversationSync, stopConversationSync } from "../integrations/wati-conversation-sync.service.js";

const PROVIDERS = ["whatsapp-business", "wati"].filter(provider => Object.hasOwn(LEAD_PROVIDERS, provider));
function only(input, allowed, label) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) throw new ApiError(400, `Invalid ${label}.`);
  if (label === "query" && Object.values(input).some(value => typeof value !== "string" || value.length > 400)) throw new ApiError(400, "Invalid query.");
  return input;
}
const search = value => { const q = value?.trim() || null; if (q && q.length > 100) throw new ApiError(400, "Search text is too long."); return q; };
const flag = (body, key) => { only(body, [key], "request"); if (typeof body[key] !== "boolean") throw new ApiError(400, `${key} must be true or false.`); return body[key]; };

export const getConversationSync = asyncHandler(async (req, res) => {
  only(req.query, [], "query");
  res.json({ success: true, data: await conversationSyncStatus(req.user) });
});
export const beginConversationSync = asyncHandler(async (req, res) => {
  only(req.query, [], "query");
  const body = only(req.body, ["resume"], "request");
  if (body.resume !== undefined && typeof body.resume !== "boolean") throw new ApiError(400, "resume must be true or false.");
  const { job, started } = await startConversationSync(req.user, { conversation: req.params.id || null, resume: body.resume === true });
  res.status(202).json({ success: true, started, data: job });
});
export const cancelConversationSync = asyncHandler(async (req, res) => {
  only(req.body, [], "request"); only(req.query, [], "query");
  res.json({ success: true, data: await stopConversationSync(req.user) });
});

export const getConversations = asyncHandler(async (req, res) => {
  const { q, archived, read, provider, status, priority, leadOwner, lead, cursor } = only(req.query, ["q", "archived", "read", "provider", "status", "priority", "leadOwner", "lead", "cursor"], "query");
  if (read && !["read", "unread"].includes(read) || provider && !PROVIDERS.includes(provider) || archived && archived !== "true") throw new ApiError(400, "Invalid conversation filter.");
  res.json({ success: true, ...await listConversations(req.user, { q: search(q), archived: archived === "true", read, provider, leadOwner, lead, cursor,
    status: status ? normalizeLeadChoice("status", status) : null, priority: priority ? normalizeLeadChoice("priority", priority) : null }) });
});
export const getMessagingProviders = asyncHandler(async (req, res) => {
  // Names only: which settings are missing is for the integration page.
  res.json({ success: true, data: PROVIDERS.map(id => { const config = messagingConfig(id); return { id, name: providerName(id), connected: config.ready && Boolean(config.account) }; }) });
});
export const startConversation = asyncHandler(async (req, res) => {
  const { lead, provider } = only(req.body, ["lead", "provider"], "request");
  if (!PROVIDERS.includes(provider)) throw new ApiError(400, "Choose a WhatsApp account.");
  res.status(201).json({ success: true, data: await openLeadConversation(req.user, lead, provider) });
});
export const getConversation = asyncHandler(async (req, res) => { res.json({ success: true, data: await describeConversation(req.user, req.params.id) }); });
export const getMessages = asyncHandler(async (req, res) => {
  const { cursor, q } = only(req.query, ["cursor", "q"], "query");
  res.json({ success: true, ...await listMessages(req.user, req.params.id, { cursor, q: search(q) }) });
});
export const sendMessage = asyncHandler(async (req, res) => {
  const input = only(req.body, ["clientKey", "text", "template", "replyTo"], "message");
  const { replayed, message } = await sendConversationMessage(req.user, req.params.id, input);
  res.status(replayed ? 200 : 201).json({ success: true, data: message });
});
export const sendFile = asyncHandler(async (req, res) => {
  const input = only(req.body || {}, ["clientKey", "text", "replyTo"], "message");
  if (!req.file) throw new ApiError(400, "Choose a file to send.");
  const { replayed, message } = await sendConversationMessage(req.user, req.params.id, input, req.file);
  res.status(replayed ? 200 : 201).json({ success: true, data: message });
});
export const resendMessage = asyncHandler(async (req, res) => {
  const { confirmed } = only(req.body || {}, ["confirmed"], "request");
  res.json({ success: true, data: await retryMessage(req.user, req.params.messageId, confirmed === true) });
});
export const getTemplates = asyncHandler(async (req, res) => { res.json({ success: true, data: await conversationTemplates(req.user, req.params.id) }); });
export const markConversation = asyncHandler(async (req, res) => {
  const read = flag(req.body, "read"), { unread, lead } = await setConversationRead(req.user, req.params.id, read);
  if (read && lead) announceRead(req.user._id, String(lead), await unreadCounts(req.user, await leadManagementScope(req.user)));
  res.json({ success: true, unread });
});
export const archiveConversation = asyncHandler(async (req, res) => { res.json({ success: true, data: await setConversationArchived(req.user, req.params.id, flag(req.body, "archived")) }); });

// Only types a browser shows without running anything are shown in place.
const INLINE = /^(image\/(jpeg|png|webp)|video\/(mp4|3gpp)|audio\/(ogg|mpeg|mp4|aac|amr)|application\/pdf)$/;
export const getMessageFile = asyncHandler(async (req, res) => {
  const { bytes, mimeType, name } = await readMessageFile(req.user, req.params.messageId), inline = INLINE.test(mimeType || "");
  res.set({ "Content-Type": inline ? mimeType : "application/octet-stream", "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name || "file").replace(/['()*]/g, escape)}`,
    "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
  res.send(bytes);
});

export const getLeadActivity = asyncHandler(async (req, res) => {
  const { category, cursor } = only(req.query, ["category", "cursor"], "query");
  if (category && !ACTIVITY_CATEGORIES.includes(category)) throw new ApiError(400, "Invalid activity filter.");
  const lead = await VercelLead.findOne({ ...await leadManagementScope(req.user), _id: objectId(req.params.id) }).select("_id").lean();
  if (!lead) throw new ApiError(404, "Lead not found.");
  const { rows, more } = await listActivity(lead._id, req.user.businessName, { category, before: decodeCursor(cursor) }), last = rows.at(-1);
  res.json({ success: true, data: rows.map(row => ({ id: String(row._id), type: row.type, category: row.category, field: row.field, oldValue: row.oldValue, newValue: row.newValue, detail: row.detail,
    actor: row.actor ? String(row.actor) : null, actorName: row.actorName, source: row.source, conversation: row.conversation ? String(row.conversation) : null, at: row.at, savedAt: row.createdAt })), nextCursor: more ? cursorOf(last.at, last._id) : null });
});
