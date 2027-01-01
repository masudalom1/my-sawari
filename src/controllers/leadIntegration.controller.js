import LeadEvent from "../models/leadIntegrationEvent.model.js";
import ApiError from "../utils/ApiError.js";
import { leadAccess, positiveInteger, objectId, leadManagementScope } from "../services/leadManagement.service.js";
import { LEAD_PROVIDERS, leadIntegrationConfig, publicIntegrationConfig } from "../integrations/config.js";
import { ingestProviderEvent, receiptIndexReady, leadEventIndexesReady, resolveProviderReview } from "../integrations/lead-ingestion.service.js";
import { knowlarityLeads } from "../integrations/knowlarity.adapter.js";
import { metaReceipts, watiReceipts } from "../integrations/message-content.js";
import { applyReceipts } from "../services/leadConversation.service.js";
import { whatsappBusinessLeads, verifyMetaSignature, metaAccount } from "../integrations/whatsapp-business.adapter.js";
import { watiLeads } from "../integrations/wati.adapter.js";
import { equalSecret } from "../integrations/payload.js";
import { leadSyncConfig, publicLeadSyncConfig, fetchLeadHistory, historyRange } from "../integrations/lead-sync.service.js";
import { fetchWatiContacts, importWatiContacts } from "../integrations/wati-bulk-sync.service.js";
import { autoSyncEnabled, autoSyncState, runAutoSync } from "../integrations/auto-sync.service.js";
import { currentSyncJob, startHistorySync, stopHistorySync } from "../integrations/history-sync.service.js";
import { ingestionUser, leadSyncTarget } from "../integrations/sync-target.service.js";
import { isChangeStreamActive, markLeadsChanged } from "../realtime/changeFeed.js";
import { adminIntegrationStatus, leadConnectionConfig, verifyLeadConnection, recordIntegrationHealth, webhookConfigKey, integrationFailure } from "../integrations/lead-status.service.js";
import { watiOperationStatus, bookingCheckKey } from "../integrations/wati-operation-status.js";
import { watiHistoryConfig, verifyHistoryChannel, fetchHistoryConversations, fetchHistoryMessages } from "../integrations/wati-history.client.js";
import { verifyBookingCreatedTemplate } from "../services/wati.service.js";

const adapters = { knowlarity: knowlarityLeads, "knowlarity-new": knowlarityLeads,
  "whatsapp-business": whatsappBusinessLeads, wati: watiLeads };
const queryParams = req => new URL(req.originalUrl, "https://receiver.invalid").searchParams;
export function singleQuery(req, name) {
  const values = queryParams(req).getAll(name);
  return values.length === 1 ? values[0] : null;
}

export function requireLeadReceiver(req, res, next) {
  const config = leadIntegrationConfig(req.params.provider);
  if (!config?.enabled) throw new ApiError(404, "Integration is disabled.");
  if (config.issues.length) throw new ApiError(503, "Integration is not configured.");
  req.leadIntegration = config;
  // This is OUR receiver credential in the configured callback URL, not an
  // undocumented provider signature or an outbound provider API token.
  if (config.provider !== "whatsapp-business" && !equalSecret(singleQuery(req, "token"), config.webhookSecret)) throw new ApiError(401, "Webhook authentication failed.");
  next();
}

export async function leadIntegrationStatus(req, res) {
  const configs = Object.keys(LEAD_PROVIDERS).map(provider => leadIntegrationConfig(provider));
  let targetReady = false, indexReady = false;
  const targetId = process.env.LEAD_INTEGRATION_USER_ID?.trim();
  const syncs = new Map(configs.map(({ provider }) => [provider, leadSyncConfig(provider)]));
  if (configs.some(config => config.enabled || config.provider !== "wati" && syncs.get(config.provider).enabled) && /^[a-f\d]{24}$/i.test(targetId || "")) {
    try { await ingestionUser(targetId, req.user.businessName); targetReady = true; }
    catch (error) { if (error.statusCode === 403) throw error; if (error.statusCode !== 503) throw error; }
    if (targetReady) {
      try { indexReady = await leadEventIndexesReady(); }
      catch (error) { if (error.code !== 26) throw error; }
    }
  }
  // Unmatched activity belongs to no lead yet, so only a user who sees all leads may review it.
  const needsReview = !(await leadAccess(req.user)).all ? 0 : await LeadEvent.countDocuments({ kind: "event", businessName: req.user.businessName, status: "needs_review" });
  res.json({ success: true, needsReview, autoSync: autoSyncEnabled() && [...syncs.values()].some(sync => sync.enabled && !sync.issues.length),
    autoSyncState: autoSyncState(req.user.businessName), historySync: await currentSyncJob(req.user.businessName), data: configs.map(config => {
    const status = publicIntegrationConfig(config);
    status.sync = publicLeadSyncConfig(syncs.get(config.provider));
    // History sync works without the callback receiver, but needs the same target.
    if (config.provider !== "wati" && status.sync.state === "configured" && !(targetReady && indexReady)) status.sync.state = targetReady ? "awaiting_index" : "ingestion_user_unavailable";
    if (status.state === "configured") status.state = !targetReady ? "ingestion_user_unavailable" : !indexReady ? "awaiting_index" : "ready";
    return status;
  }) });
}

export async function leadIntegrationAdminStatus(req, res) {
  const targetId = process.env.LEAD_INTEGRATION_USER_ID?.trim();
  let targetUser = null, indexReady = false;
  if (/^[a-f\d]{24}$/i.test(targetId || "")) {
    try { targetUser = await ingestionUser(targetId, req.user.businessName); }
    catch (error) { if (error.statusCode !== 503) throw error; }
    if (targetUser) indexReady = await leadEventIndexesReady();
  }
  const data = await adminIntegrationStatus(req.user, targetUser, { targetReady: Boolean(targetUser), indexReady });
  const wati = data.find(item => item.provider === "wati");
  if (wati) wati.operations = await watiOperationStatus(req.user, targetUser);
  res.json({ success: true, data });
}

export async function testWatiOperation(req, res) {
  if (Object.keys(req.query).length || !req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length || !["history", "booking", "contacts"].includes(req.params.operation)) throw new ApiError(400, "Invalid WATI connection test.");
  const user = await ingestionUser(process.env.LEAD_INTEGRATION_USER_ID, req.user.businessName);
  let key, verified = false, code = null, limited = false;
  if (req.params.operation === "history") {
    const config = watiHistoryConfig(); key = config.key;
    if (!config.enabled || config.issues.length) throw new ApiError(503, "Dedicated WATI history credentials are not configured.");
    try {
      await verifyHistoryChannel(config);
      const page = await fetchHistoryConversations(config, 1);
      const row = page.rows.find(item => item.channel_id === config.channelId && item.channel_type?.toLowerCase() === "whatsapp");
      if (row) await fetchHistoryMessages(config, row.id, 1); else limited = true;
      verified = true;
    } catch (error) { code = error.historyCode || "unavailable"; }
  } else if (req.params.operation === "booking") {
    key = bookingCheckKey(); verified = (await verifyBookingCreatedTemplate()).success;
    if (!verified) code = "template_or_sender_unverified";
  } else {
    const check = leadConnectionConfig("wati", { ...process.env, WATI_CONNECTION_CHECK_ENABLED: "true" });
    if (check.issues.length || !check.baseUrl || !check.apiToken) throw new ApiError(503, "Dedicated WATI contacts credentials are not configured.");
    key = check.key;
    const result = await verifyLeadConnection("wati", check); verified = result.verified; code = result.code || null;
  }
  const provider = req.params.operation === "contacts" ? "wati" : `wati-${req.params.operation}`;
  await recordIntegrationHealth({ provider }, user, { apiConfigKey: key, apiVerified: verified, apiCheckedAt: new Date(), ...(!verified ? { lastError: { operation: "verification", code, at: new Date() } } : {}) });
  res.json({ success: true, data: { verified, code, limitedToConversationList: limited, operation: req.params.operation } });
}

export async function testLeadIntegrationConnection(req, res) {
  if (Object.keys(req.query).length || !req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length) throw new ApiError(400, "This connection check accepts no parameters.");
  const config = leadIntegrationConfig(req.params.provider), check = leadConnectionConfig(req.params.provider);
  if (!config?.enabled || !check?.enabled) throw new ApiError(404, "Connection verification is disabled.");
  if (check.issues.length) throw new ApiError(503, "Connection verification is not configured.");
  const user = await ingestionUser(config.userId, req.user.businessName);
  const result = await verifyLeadConnection(config.provider, check);
  const now = new Date();
  await recordIntegrationHealth(config, user, { apiConfigKey: check.key, apiVerified: result.verified, apiCheckedAt: now,
    ...(!result.verified ? { lastError: integrationFailure("verification", result.code) } : {}) });
  res.json({ success: true, data: { provider: config.provider, verified: result.verified, checkedAt: now } });
}

// While the change stream runs it announces saved leads itself, with their data.
// Activity awaiting review is not a lead, so it still needs a notice.
async function announceLeads(user, { created = 0, attached = 0, imported = 0, needsReview = 0 }) {
  if (needsReview || !isChangeStreamActive() && created + attached + imported) await markLeadsChanged(user._id);
}

export async function syncProviderLeads(req, res) {
  if (req.params.provider === "wati") return syncAllWatiLeads(req, res);
  const { config, sync, user } = await leadSyncTarget(req.params.provider, req.user);
  let page;
  try { page = await fetchLeadHistory(config, sync, req.body); }
  catch (error) {
    if (error.statusCode !== 400) await recordIntegrationHealth(config, user, { lastError: integrationFailure("sync", "sync_failed") });
    throw new ApiError(error.statusCode === 400 ? 400 : 502, error instanceof ApiError ? error.message : "Unsupported provider history response.");
  }
  const counts = { created: 0, attached: 0, needsReview: 0, replayed: 0,
    ignored: Object.values(page.ignored).reduce((sum, count) => sum + count, 0) };
  // Oldest within the page first; provider timestamps stay unchanged. One caller's
  // calls stay in order while a few different callers are saved together.
  const callers = new Map();
  for (const event of page.events.sort((a, b) => a.eventTimestamp.localeCompare(b.eventTimestamp))) {
    if (!callers.has(event.phoneNumber)) callers.set(event.phoneNumber, []);
    callers.get(event.phoneNumber).push(event);
  }
  const pending = [...callers.values()];
  const worker = async () => {
    for (let events = pending.shift(); events; events = pending.shift()) for (const event of events) {
      let result;
      try { result = await ingestProviderEvent(event, user); }
      catch (error) {
        if (error.statusCode !== 400) throw error;
        counts.ignored++; continue;
      }
      if (result.replayed) counts.replayed++;
      else if (result.review) counts.needsReview++;
      else if (result.created) counts.created++;
      else if (result.attached) counts.attached++;
    }
  };
  try {
    // Every worker settles before counts are reported or an error is returned.
    const failed = (await Promise.allSettled(Array.from({ length: 5 }, worker))).find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    await recordIntegrationHealth(config, user, { lastSyncAt: new Date() });
  } catch (error) {
    await recordIntegrationHealth(config, user, { lastError: integrationFailure("sync", "sync_failed") });
    throw error;
  } finally {
    await announceLeads(req.user, counts);
  }
  res.json({ success: true, ...counts, pagination: page.pagination });
}

// "Sync new leads now". Joins the server's own schedule; a long run continues on
// the server and reports through LEAD_SYNC_COMPLETED.
export async function syncNewLeads(req, res) {
  if (!autoSyncEnabled()) throw new ApiError(404, "Automatic lead sync is disabled.");
  if (Object.keys(req.query).length || Object.keys(req.body || {}).length) throw new ApiError(400, "Automatic lead sync accepts no parameters.");
  let timer;
  const run = runAutoSync(req.user);
  const result = await Promise.race([run, new Promise(resolve => { timer = setTimeout(resolve, 20000); })]).finally(() => clearTimeout(timer));
  if (!result) run.catch(() => console.error("[lead-sync] Sync could not be completed."));
  res.json({ success: true, partial: !result, ...(result || { state: "syncing", syncedAt: null, providers: [] }) });
}

// Call history is imported on the server. The dashboard only starts, stops and
// watches it; the import continues when the page is closed.
export async function startLeadHistorySync(req, res) {
  const { provider, ...range } = req.body || {};
  if (typeof provider !== "string" || !["knowlarity", "knowlarity-new"].includes(provider) || Object.keys(range).some(key => !["from", "to"].includes(key))) throw new ApiError(400, "Invalid sync details.");
  historyRange(range);
  const { started, job } = await startHistorySync(await leadSyncTarget(provider, req.user), range, req.user);
  res.status(started ? 202 : 200).json({ success: true, started, job });
}
export async function leadHistorySyncStatus(req, res) {
  res.json({ success: true, job: await currentSyncJob(req.user.businessName) });
}
export async function stopLeadHistorySync(req, res) {
  res.json({ success: true, job: await stopHistorySync(req.user.businessName) });
}

// Imports every eligible Wati customer, one page per request, without a phone number.
export async function syncAllWatiLeads(req, res) {
  const { config, sync, user } = await leadSyncTarget("wati", req.user);
  const failure = () => recordIntegrationHealth(config, user, { lastError: integrationFailure("sync", "sync_failed") });
  let page;
  try { page = await fetchWatiContacts(sync, req.body); }
  catch (error) {
    if (![400, 429].includes(error.statusCode)) await failure();
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "Unsupported Wati response.");
  }
  let counts;
  try { counts = await importWatiContacts(page.contacts, user, sync); }
  catch (error) { await failure(); throw error; }
  await announceLeads(req.user, counts);
  if (counts.failed) await failure();
  else if (!page.pagination.hasMore) await recordIntegrationHealth(config, user, { lastSyncAt: new Date() });
  res.json({ success: true, ...counts, pagination: page.pagination });
}

function queryPayload(req) {
  const body = Object.create(null), params = queryParams(req);
  for (const [key, value] of params) {
    if (Object.hasOwn(body, key)) throw new ApiError(400, "Duplicate webhook parameter.");
    body[key] = value;
  }
  return body;
}

async function processLeadWebhook(req, res) {
  const config = req.leadIntegration;
  if (req.method === "GET" && config.provider === "whatsapp-business") {
    const challenge = singleQuery(req, "hub.challenge");
    if (singleQuery(req, "hub.mode") !== "subscribe" || !equalSecret(singleQuery(req, "hub.verify_token"), config.verifyToken) || !challenge || !/^\d{1,100}$/.test(challenge)) throw new ApiError(401, "Webhook verification failed.");
    const user = await ingestionUser(config.userId);
    await recordIntegrationHealth(config, user, { webhookConfigKey: webhookConfigKey(config), webhookVerifiedAt: new Date() });
    return res.type("text/plain").send(challenge);
  }
  if (req.method === "GET" && !config.provider.startsWith("knowlarity")) throw new ApiError(405, "Method not allowed.");
  let payload;
  if (req.method === "GET") payload = queryPayload(req);
  else {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(415, "Unsupported webhook content type.");
    if (config.provider === "whatsapp-business" && !verifyMetaSignature(req.body, req.get("X-Hub-Signature-256"), config.appSecret)) throw new ApiError(401, "Webhook authentication failed.");
    if (req.is("application/json")) {
      try { payload = JSON.parse(req.body.toString("utf8")); }
      catch { throw new ApiError(400, "Invalid webhook JSON."); }
    } else if (config.provider.startsWith("knowlarity") && req.is("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(req.body.toString("utf8")); payload = Object.create(null);
      for (const [key, value] of params) { if (Object.hasOwn(payload, key)) throw new ApiError(400, "Duplicate webhook parameter."); payload[key] = value; }
    } else throw new ApiError(415, "Unsupported webhook content type.");
  }
  const { events, ignored } = adapters[config.provider](payload, config);
  const counts = { created: 0, attached: 0, needsReview: 0, replayed: 0, ignored: Object.values(ignored).reduce((sum, count) => sum + count, 0), ignoredReasons: { ...ignored } };
  // Delivery receipts create no lead; they only update messages in conversations.
  const receipts = config.provider === "wati" ? watiReceipts(payload, config) : config.provider === "whatsapp-business" ? metaReceipts(payload, config) : [];
  if (receipts.length) {
    req.user = await ingestionUser(config.userId);
    const metadata = config.provider === "whatsapp-business" && payload.entry.flatMap(entry => entry.changes).find(change => change.value?.statuses)?.value.metadata;
    counts.receipts = await applyReceipts(receipts, { provider: config.provider, account: metadata ? metaAccount(metadata) : config.number, businessName: req.user.businessName, user: req.user });
  }
  if (events.length) {
    req.user = await ingestionUser(config.userId);
    try {
      for (const event of events) {
        const result = await ingestProviderEvent(event, req.user);
        if (result.replayed) counts.replayed++;
        else if (result.review) counts.needsReview++;
        else if (result.created) counts.created++;
        else if (result.attached) counts.attached++;
      }
    } finally {
      await announceLeads(req.user, counts);
    }
  }
  if (events.length || receipts.length) await recordIntegrationHealth(config, req.user, { lastWebhookConfigKey: webhookConfigKey(config), lastWebhookAt: new Date() });
  // Acknowledge only after persistence. Retry after partial failure is safe
  // because completed events are protected by the existing unique index.
  return res.json({ success: true, ...counts });
}

export async function receiveLeadWebhook(req, res) {
  try { return await processLeadWebhook(req, res); }
  catch (error) {
    // Only authenticated, business-bound processing errors enter the status
    // history. Arbitrary unauthenticated requests cannot poison this display.
    if (req.user) await recordIntegrationHealth(req.leadIntegration, req.user, { lastError: integrationFailure("webhook", "webhook_failed") });
    throw error;
  }
}

export async function leadIntegrationReviews(req, res) {
  if (!(await leadAccess(req.user)).all) throw new ApiError(403, "Access to all leads is required to review unmatched activity.");
  if (Object.keys(req.query).some(key => !["page", "limit"].includes(key))) throw new ApiError(400, "Invalid review filter.");
  const page = positiveInteger(req.query.page, 1, 100000), limit = positiveInteger(req.query.limit, 25, 100);
  const filter = { businessName: req.user.businessName, kind: "event", status: "needs_review" };
  const leadScope = await leadManagementScope(req.user);
  const [rows, total] = await Promise.all([
    LeadEvent.find(filter).select("provider source phoneNumber customerName eventTimestamp eventType message callStatus callDuration isMissedCall reviewReason candidateLeads")
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
      .populate({ path: "candidateLeads", match: leadScope, select: "leadId status vehicleName fromDate toDate" }).lean(),
    LeadEvent.countDocuments(filter),
  ]);
  res.json({ success: true, data: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
}

export async function resolveLeadIntegrationReview(req, res) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["leadId", "createNew"].includes(key)) ||
    Boolean(body.leadId) === (body.createNew === true) || body.createNew !== undefined && typeof body.createNew !== "boolean") throw new ApiError(400, "Choose one existing enquiry or create a new enquiry.");
  const targetId = body.leadId ? objectId(body.leadId) : null;
  const result = await resolveProviderReview(objectId(req.params.id, "activity ID"), targetId, req.user);
  if (!result.replayed) await markLeadsChanged(req.user._id);
  res.json({ success: true, ...result });
}
