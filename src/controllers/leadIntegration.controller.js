import User from "../models/user.model.js";
import LeadEvent from "../models/leadIntegrationEvent.model.js";
import ApiError from "../utils/ApiError.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { resolveUserPermissions } from "../services/permissionResolver.js";
import { canManageBusinessLeads, positiveInteger, objectId, leadManagementScope } from "../services/leadManagement.service.js";
import { LEAD_PROVIDERS, leadIntegrationConfig, publicIntegrationConfig } from "../integrations/config.js";
import { ingestProviderEvent, receiptIndexReady, leadEventIndexesReady, resolveProviderReview } from "../integrations/lead-ingestion.service.js";
import { knowlarityLeads } from "../integrations/knowlarity.adapter.js";
import { whatsappBusinessLeads, verifyMetaSignature } from "../integrations/whatsapp-business.adapter.js";
import { watiLeads } from "../integrations/wati.adapter.js";
import { equalSecret } from "../integrations/payload.js";
import { leadSyncConfig, publicLeadSyncConfig, fetchLeadHistory } from "../integrations/lead-sync.service.js";
import { fetchWatiContacts, importWatiContacts } from "../integrations/wati-bulk-sync.service.js";
import { autoSyncEnabled, shareAutoSync, syncNewCalls, syncNewContacts } from "../integrations/auto-sync.service.js";
import { markChanged } from "../realtime/changeFeed.js";
import { resolveRootCompanyId } from "../realtime/tenantResolution.js";
import { adminIntegrationStatus, leadConnectionConfig, verifyLeadConnection, recordIntegrationHealth, webhookConfigKey, integrationFailure } from "../integrations/lead-status.service.js";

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

async function ingestionUser(userId, businessName) {
  const user = await User.findById(userId).select("role businessName accountStatus deletedAt permissionOverrides").lean();
  if (businessName && user && user.businessName !== businessName) throw new ApiError(403, "Integration access is restricted to its business.");
  if (!user || user.accountStatus !== "ACTIVE" || user.deletedAt || !user.businessName?.trim() || !canManageBusinessLeads(user)) throw new ApiError(503, "The ingestion user is unavailable.");
  const access = await resolveUserPermissions(user, { fresh: true });
  if (![PERMISSIONS.leads.view, PERMISSIONS.leads.create].every(key => access.effectivePermissions[key] === true)) throw new ApiError(503, "The ingestion user is not authorized.");
  return user;
}

export async function leadIntegrationStatus(req, res) {
  if (!canManageBusinessLeads(req.user)) throw new ApiError(403, "Only lead managers can inspect integrations.");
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
  const needsReview = await LeadEvent.countDocuments({ kind: "event", businessName: req.user.businessName, status: "needs_review" });
  res.json({ success: true, needsReview, autoSync: autoSyncEnabled() && [...syncs.values()].some(sync => sync.enabled && !sync.issues.length), data: configs.map(config => {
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
  res.json({ success: true, data: await adminIntegrationStatus(req.user, targetUser, { targetReady: Boolean(targetUser), indexReady }) });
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

async function syncTarget(req, provider) {
  if (!canManageBusinessLeads(req.user)) throw new ApiError(403, "Only lead managers can sync enquiries.");
  const sync = leadSyncConfig(provider);
  if (!sync.enabled) throw new ApiError(404, "History sync is disabled or unsupported for this provider.");
  // Fetching is outbound: it needs no callback number, secret or enable flag.
  const config = { provider, source: LEAD_PROVIDERS[provider].source,
    ...(provider === "wati" ? {} : { number: sync.number, anyNumber: !sync.number }) };
  if (sync.issues.length) throw new ApiError(503, "History sync is not configured.");
  // Reuse any existing application-wide business binding. Wati does not require
  // a receiver account setting; otherwise the authenticated manager owns the import.
  const userId = provider === "wati" ? process.env.LEAD_INTEGRATION_USER_ID?.trim() || req.user._id : process.env.LEAD_INTEGRATION_USER_ID?.trim();
  if (!/^[a-f\d]{24}$/i.test(String(userId || ""))) throw new ApiError(503, "The ingestion user is unavailable.");
  const user = await ingestionUser(userId, req.user.businessName);
  if (!(provider === "wati" ? await receiptIndexReady() : await leadEventIndexesReady())) throw new ApiError(503, "Lead indexes must be deployed before syncing.");
  return { config, sync, user };
}

export async function syncProviderLeads(req, res) {
  if (req.params.provider === "wati") return syncAllWatiLeads(req, res);
  const { config, sync, user } = await syncTarget(req, req.params.provider);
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
    if (counts.created || counts.attached || counts.needsReview) markChanged(["leads"], await resolveRootCompanyId(req.user));
  }
  res.json({ success: true, ...counts, pagination: page.pagination });
}

// Brings in calls and contacts that arrived since the last sync. The dashboard
// calls this while it is open; it uses the same access rules as a manual sync.
export async function syncNewLeads(req, res) {
  if (!canManageBusinessLeads(req.user)) throw new ApiError(403, "Only lead managers can sync enquiries.");
  if (!autoSyncEnabled()) throw new ApiError(404, "Automatic lead sync is disabled.");
  if (Object.keys(req.query).length || Object.keys(req.body || {}).length) throw new ApiError(400, "Automatic lead sync accepts no parameters.");
  const targets = [], providers = [];
  const empty = provider => ({ provider, source: LEAD_PROVIDERS[provider].source, created: 0, attached: 0, needsReview: 0 });
  for (const provider of ["knowlarity", "knowlarity-new", "wati"]) {
    try { targets.push({ provider, ...await syncTarget(req, provider) }); }
    catch (error) {
      if (error.statusCode === 503) providers.push({ ...empty(provider), state: "failed" });
      else if (error.statusCode !== 404) throw error;
    }
  }
  const result = await shareAutoSync(req.user.businessName, async () => {
    const outcome = { partial: false, syncedAt: null, providers: [...providers] };
    // One at a time: a caller saved first is then recognised as a known contact.
    for (const { provider, ...target } of targets) {
      try {
        const { partial, ...counts } = await (provider === "wati" ? syncNewContacts(target) : syncNewCalls(target));
        outcome.partial ||= partial;
        outcome.providers.push({ ...empty(provider), ...counts, state: "synced" });
        if (!partial) await recordIntegrationHealth(target.config, target.user, { lastSyncAt: new Date() });
      } catch {
        outcome.providers.push({ ...empty(provider), state: "failed" });
        // Leads saved before the failure still need to reach open dashboards.
        markChanged(["leads"], await resolveRootCompanyId(req.user));
        await recordIntegrationHealth(target.config, target.user, { lastError: integrationFailure("sync", "sync_failed") });
      }
    }
    if (outcome.providers.some(item => item.created || item.attached || item.needsReview)) markChanged(["leads"], await resolveRootCompanyId(req.user));
    outcome.syncedAt = new Date();
    return outcome;
  });
  res.json({ success: true, ...result });
}

// Imports every eligible Wati customer, one page per request, without a phone number.
export async function syncAllWatiLeads(req, res) {
  const { config, sync, user } = await syncTarget(req, "wati");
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
  if (counts.imported) markChanged(["leads"], await resolveRootCompanyId(req.user));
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
      await recordIntegrationHealth(config, req.user, { lastWebhookConfigKey: webhookConfigKey(config), lastWebhookAt: new Date() });
    } finally {
      if (counts.created || counts.attached || counts.needsReview) markChanged(["leads"], await resolveRootCompanyId(req.user));
    }
  }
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
  if (!canManageBusinessLeads(req.user)) throw new ApiError(403, "Only lead managers can review unmatched activity.");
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
  if (!result.replayed) markChanged(["leads"], await resolveRootCompanyId(req.user));
  res.json({ success: true, ...result });
}
