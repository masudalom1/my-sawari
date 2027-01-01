import { randomUUID } from "node:crypto";
import axios from "axios";
import Job from "../models/leadSyncJob.model.js";
import Conversation from "../models/leadConversation.model.js";
import ApiError from "../utils/ApiError.js";
import { leadAccess } from "../services/leadManagement.service.js";
import { findConversation } from "../services/leadConversation.service.js";
import { ingestionUser } from "./sync-target.service.js";
import { conversationStoreReady } from "./conversation-store.js";
import { leadEventIndexesReady } from "./lead-ingestion.service.js";
import { watiHistoryConfig, publicWatiHistoryConfig, verifyHistoryChannel, fetchHistoryConversations, fetchHistoryMessages, historyDate, historyChannelKey, historyWorkspace, historyFailure } from "./wati-history.client.js";
import { resolveHistoryConversation, saveHistoryPage, saveHistoryConversationIssue, emptyHistoryBreakdown } from "./wati-history-store.js";
import { emitLeadSync } from "../realtime/leadEvents.js";
import { HISTORY_ACTIVE_STATES, HISTORY_RESUMABLE_STATES, historyLeaseFilter, historyCompletionState, historyJobInterrupted } from "./wati-history-job.js";

const LEASE_MS = 90000, SLICE_PAGES = 20, MAX_PAGES = 10000;
const counts = ["fetched", "processed", "imported", "updated", "skipped", "failed"];
const active = new Map();
let closing = false;
const idOf = (user, config) => `wati-conversations:${user.businessName}:${historyChannelKey(config)}`;
export const publicConversationSync = job => job ? { kind: "wati-conversations", id: job.runId, state: job.state, phase: job.phase,
  scope: job.checkpoint?.single ? "conversation" : "all", conversation: job.conversation ? String(job.conversation) : null, breakdown: job.breakdown || null,
  ...Object.fromEntries(counts.map(key => [key, job[key] || 0])), page: job.checkpoint?.listPage || 1, messagePage: job.checkpoint?.messagePage || 1,
  stopping: job.stopRequested === true && HISTORY_ACTIVE_STATES.includes(job.state), heartbeatAt: job.heartbeatAt || null,
  lastSyncedAt: job.lastSuccessfulAt || (job.state === "completed" ? job.finishedAt : null), startedAt: job.startedAt, finishedAt: job.finishedAt || null, error: job.error || null } : null;

async function targetFor(requester, { requireEnabled = true, verifyChannel = true, http, wait } = {}) {
  if (requester && !(await leadAccess(requester)).sync) throw new ApiError(403, "You do not have permission to synchronize conversation history.");
  const config = watiHistoryConfig();
  if (requireEnabled && (!config.enabled || config.issues.length)) throw new ApiError(503, "WATI history is disabled or missing its dedicated history configuration.");
  const id = process.env.LEAD_INTEGRATION_USER_ID?.trim();
  if (!/^[a-f\d]{24}$/i.test(id || "")) throw new ApiError(503, "The existing integration user is unavailable.");
  const user = await ingestionUser(id, requester?.businessName);
  if (verifyChannel && config.enabled && !config.issues.length && !config.channelId && !config.channelVerified) await verifyHistoryChannel(config, http, wait);
  return { config, user };
}
export async function conversationSyncStatus(requester) {
  const config = watiHistoryConfig();
  const access = await leadAccess(requester);
  if (!access.sync) return { canSync: false, job: null };
  if (!config.enabled || config.issues.length) return { ...publicWatiHistoryConfig(config), canSync: false, job: null };
  const target = await targetFor(requester, { requireEnabled: false, verifyChannel: false });
  // Status/stop must not wait on WATI, its credentials, or channel discovery.
  const job = await Job.findOne({ kind: "wati-conversations", requestedBy: target.user._id }).sort({ startedAt: -1 }).lean();
  // Older single-thread jobs stored only the provider ID in the checkpoint.
  // Resolve it privately so the current-thread Retry can resume that old job.
  if (job?.checkpoint?.single && !job.conversation && job.checkpoint.current?.id) {
    const found = await Conversation.findOne({ businessName: target.user.businessName, "watiHistory.workspace": historyWorkspace(config), "watiHistory.conversationId": job.checkpoint.current.id }).select("_id").lean();
    if (found) { try { await findConversation(requester, String(found._id)); job.conversation = found._id; } catch (error) { if (![403, 404].includes(error.statusCode)) throw error; } }
  }
  return { ...publicWatiHistoryConfig(config), canSync: config.enabled && !config.issues.length, job: publicConversationSync(job) };
}

async function execute(target, job, { http = axios, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), heartbeatMs = 15000, slicePages = SLICE_PAGES } = {}) {
  const { config, user } = target, filter = historyLeaseFilter(job);
  const pageBudget = Number.isSafeInteger(slicePages) && slicePages >= 1 && slicePages <= 100 ? slicePages : SLICE_PAGES;
  let lost = false, stopped = false, pages = 0, changed = false, listing = null, storing = false, heartbeatFlight = null;
  const control = async () => {
    const current = await Job.findOne(filter).select("stopRequested state").lean();
    if (!current) lost = true;
    else { stopped = current.stopRequested === true || current.state === "stopping"; job.stopRequested = stopped; }
    if (closing || stopped || lost) throw historyJobInterrupted();
  };
  const providerHttp = { get: async (...args) => { await control(); const response = await http.get(...args); await control(); return response; } };
  const providerWait = async ms => { await control(); await wait(ms); await control(); };
  const save = async () => {
    const saved = await Job.findOneAndUpdate(filter, { $set: { checkpoint: job.checkpoint, breakdown: job.breakdown, ...Object.fromEntries(counts.map(key => [key, job[key] || 0])), heartbeatAt: new Date() } }, { returnDocument: "after", writeConcern: { w: "majority" } }).lean();
    if (!saved) lost = true;
    else { stopped = saved.stopRequested === true || saved.state === "stopping"; job.stopRequested = stopped; }
    void emitLeadSync(user, "LEAD_SYNC_PROGRESS", publicConversationSync(job));
  };
  const heartbeat = setInterval(() => {
    if (storing || heartbeatFlight) return;
    heartbeatFlight = Job.updateOne(filter, { $set: { heartbeatAt: new Date() } })
      .then(saved => { if (saved.matchedCount !== 1) lost = true; })
      .catch(() => { lost = true; }).finally(() => { heartbeatFlight = null; });
  }, heartbeatMs); heartbeat.unref();
  job.breakdown = { ...emptyHistoryBreakdown(), ...job.breakdown };
  const store = async action => {
    storing = true;
    try {
      await heartbeatFlight;
      await control();
      const renewed = await Job.updateOne(filter, { $set: { heartbeatAt: new Date() } }, { writeConcern: { w: "majority" } });
      if (renewed.matchedCount !== 1 || lost) throw new Error("history_job_lease_lost");
      return await action();
    } finally { storing = false; }
  };
  const unresolved = async (row, point) => {
    const next = { ...structuredClone(point), current: null, messagePage: 1, messageFingerprints: [], index: point.index + 1 };
    const reason = await store(() => saveHistoryConversationIssue(target, row, { id: job._id, runId: job.runId, leaseToken: job.leaseToken, checkpoint: next }));
    job.breakdown[reason === "unresolved_contact" ? "unresolvedConversations" : "unrelatedChannels"]++;
    Object.assign(point, next); await save();
  };
  let complete = false, error = null;
  try {
    target.channel = await verifyHistoryChannel(config, providerHttp, providerWait);
    while (!closing && !stopped && !lost && pages < pageBudget) {
      await control();
      const point = job.checkpoint;
      if (point.listPage > MAX_PAGES || point.messagePage > MAX_PAGES) throw new Error("history_page_bound");
      let row = point.current;
      if (!row) {
        if (listing?.page !== point.listPage) {
          listing = { ...await fetchHistoryConversations(config, point.listPage, providerHttp, providerWait), page: point.listPage }; pages++;
          if (listing.fingerprint && point.listFingerprints?.includes(listing.fingerprint)) throw historyFailure("repeated_page");
        }
        const listed = listing;
        if (point.index >= listed.rows.length) {
          if (!listed.more) { complete = true; break; }
          point.listFingerprints = [...(point.listFingerprints || []), listed.fingerprint].filter(Boolean);
          point.listPage++; point.index = 0; await save(); continue;
        }
        row = listed.rows[point.index];
        const resolved = await resolveHistoryConversation(row, target);
        const existing = resolved && await Conversation.findOne({ businessName: user.businessName, account: target.channel.account, "watiHistory.conversationId": row.id, "watiHistory.workspace": target.channel.workspace }).lean();
        // Incremental runs revisit messages only on changed threads. A full
        // explicit sync scans all pages and safely reconciles older receipts.
        if (!resolved) { await unresolved(row, point); continue; }
        if (point.incremental && existing?.watiHistory?.complete && historyDate(row.last_updated) && +existing.watiHistory.providerUpdatedAt >= +historyDate(row.last_updated)) {
          job.breakdown.unchangedConversations++; point.index++; await save(); continue;
        }
        point.current = { id: row.id, contact_id: row.contact_id, contact_name: typeof row.contact_name === "string" ? row.contact_name.slice(0, 150) : undefined, channel_type: row.channel_type, channel_id: row.channel_id, last_updated: row.last_updated, started_date: row.started_date };
      }
      const resolved = await resolveHistoryConversation(point.current, target);
      if (!resolved) { await unresolved(point.current, point); if (point.single) { complete = true; break; } continue; }
      const messages = await fetchHistoryMessages(config, point.current.id, point.messagePage, providerHttp, providerWait); pages++;
      if (messages.fingerprint && point.messageFingerprints?.includes(messages.fingerprint)) throw historyFailure("repeated_page");
      const nextPoint = structuredClone(point);
      if (!messages.more) { nextPoint.current = null; nextPoint.messagePage = 1; nextPoint.messageFingerprints = []; nextPoint.index++; }
      else { nextPoint.messagePage++; nextPoint.messageFingerprints = [...(point.messageFingerprints || []), messages.fingerprint].filter(Boolean); }
      // The checkpoint is part of the message transaction. A concurrent lease
      // heartbeat on that same job document invalidates its snapshot, causing
      // long real pages to retry forever. Renew immediately before the bounded
      // transaction and pause heartbeats until it commits (60 s < 90 s lease).
      const saved = await store(() => saveHistoryPage(target, resolved, messages.rows, !messages.more, { id: job._id, runId: job.runId, leaseToken: job.leaseToken, page: point.messagePage, checkpoint: nextPoint }));
      for (const key of ["imported", "updated", "skipped"]) job[key] += saved[key];
      for (const [key, value] of Object.entries(saved.breakdown)) job.breakdown[key] += value;
      job.fetched += messages.rows.length; job.processed += messages.rows.length;
      changed ||= saved.imported > 0 || saved.updated > 0;
      if (!messages.more) {
        Object.assign(point, nextPoint);
        if (point.single) { complete = true; await save(); break; }
      } else Object.assign(point, nextPoint);
      await save();
      // Leave capacity for transactional messages; one history request at a
      // time per business, with a deliberate gap between provider pages.
      await providerWait(1100);
    }
  } catch (failure) {
    if (!failure.historyInterrupted) error = failure;
    // A driver/provider Error can retain credentials and customer content.
    // Record only schema paths and fixed error categories for operations.
    if (error) console.error("[wati-history] Import page failed.", {
      type: ["ValidationError", "CastError", "MongoServerError", "MongoNetworkError", "MongoBulkWriteError", "TypeError", "RangeError"].includes(failure.name) ? failure.name : "HistoryError",
      code: Number.isInteger(failure.code) ? failure.code : failure.historyCode || null,
      fields: Object.keys(failure.errors || {}).filter(key => /^[a-zA-Z0-9_.]+$/.test(key)).slice(0, 20),
    });
  }
  finally { clearInterval(heartbeat); await heartbeatFlight; }
  if (lost || closing) return;
  if (error || stopped || complete) {
    job.state = error ? "failed" : stopped ? "cancelled" : historyCompletionState(job.breakdown);
    job.finishedAt = new Date();
    if (job.state === "completed") job.lastSuccessfulAt = job.finishedAt;
    job.error = error ? error.historyCode ? error.message : "Conversation history could not be completely saved. Retry to resume; saved messages are kept." : null;
    if (error) job.failed++;
    const terminal = await Job.updateOne(filter, { $set: { state: job.state, error: job.error, finishedAt: job.finishedAt, failed: job.failed, checkpoint: job.checkpoint, breakdown: job.breakdown, ...(job.state === "completed" ? { lastSuccessfulAt: job.finishedAt } : {}) } }, { writeConcern: { w: "majority" } });
    if (terminal.matchedCount !== 1) return;
  } else {
    // Yield bounded work. Only the existing scheduler can claim this lease
    // again; another API request joins the same durable job.
    const yielded = await Job.updateOne({ ...filter, stopRequested: { $ne: true } }, { $set: { state: "queued", heartbeatAt: new Date(0) } });
    if (yielded.matchedCount !== 1) {
      const cancelled = await Job.updateOne(filter, { $set: { state: "cancelled", finishedAt: new Date() } });
      if (cancelled.matchedCount !== 1) return;
      job.state = "cancelled";
    } else job.state = "queued";
  }
  void emitLeadSync(user, error ? "LEAD_SYNC_FAILED" : HISTORY_ACTIVE_STATES.includes(job.state) ? "LEAD_SYNC_PROGRESS" : "LEAD_SYNC_COMPLETED", publicConversationSync(job));
  return { changed };
}
function launch(target, job, options) {
  const promise = execute(target, job, options).catch(() => console.error("[wati-history] Job progress could not be stored.")).finally(() => active.delete(job._id));
  active.set(job._id, promise); return promise;
}
export async function startConversationSync(requester, { conversation = null, resume = false, incremental = false } = {}, options = {}) {
  const target = await targetFor(requester, options);
  if (!await conversationStoreReady() || !await leadEventIndexesReady()) throw new ApiError(409, "Existing conversation and event indexes must be deployed first.");
  const { config, user } = target, id = idOf(user, config), now = new Date();
  let current = null, targetConversation = null;
  if (conversation) {
    const { conversation: found } = await findConversation(requester, conversation);
    targetConversation = found._id;
    if (!found.watiHistory?.conversationId || found.watiHistory.workspace !== historyWorkspace(config)) throw new ApiError(409, "Discover this WATI conversation through Sync WATI Conversations first.");
    current = { id: found.watiHistory.conversationId, contact_id: found.watiHistory.contactId, channel_id: config.channelId, channel_type: "whatsapp", contact_name: found.customerName };
  }
  const prior = await Job.findById(id).lean();
  if (conversation && prior?.configKey === config.key && HISTORY_RESUMABLE_STATES.includes(prior.state) &&
    !(prior.checkpoint?.single && (String(prior.conversation) === String(conversation) || prior.checkpoint.current?.id === current?.id))) {
    throw new ApiError(409, "Resume the interrupted WATI sync from the navbar before starting another conversation. Its saved checkpoint has been kept.");
  }
  if (HISTORY_ACTIVE_STATES.includes(prior?.state) && prior.configKey === config.key) return { started: false, job: publicConversationSync(prior) };
  if (HISTORY_ACTIVE_STATES.includes(prior?.state)) {
    if (active.has(id) || Date.now() - +prior.heartbeatAt < LEASE_MS) throw new ApiError(409, "Stop the running history sync before changing its configuration.");
    await Job.updateOne({ _id: id, runId: prior.runId, state: { $in: HISTORY_ACTIVE_STATES } }, { $set: { state: "failed", error: "History configuration changed. Start a fresh sync.", finishedAt: now } });
  }
  const continuing = resume && prior && prior.configKey === config.key && HISTORY_RESUMABLE_STATES.includes(prior.state) && (!conversation || String(prior.conversation) === String(conversation) || prior.checkpoint?.single && prior.checkpoint?.current?.id === current?.id);
  const breakdown = continuing ? { ...emptyHistoryBreakdown(), ...prior.breakdown } : emptyHistoryBreakdown();
  if (continuing && !prior.breakdown) breakdown.legacySkipped = prior.skipped || 0;
  const fields = { kind: "wati-conversations", configKey: config.key, provider: "wati", source: "wati", runId: randomUUID(), leaseToken: randomUUID(), state: "running", phase: "fetching",
    conversation: continuing ? prior.conversation || targetConversation : targetConversation, breakdown,
    checkpoint: continuing ? prior.checkpoint : { listPage: 1, index: 0, messagePage: 1, current, single: Boolean(conversation), incremental },
    ...Object.fromEntries(counts.map(key => [key, continuing ? prior[key] || 0 : 0])), requestedBy: user._id, startedAt: continuing ? prior.startedAt : now, heartbeatAt: now, finishedAt: null, stopRequested: false, error: null };
  let claimed;
  try { claimed = await Job.findOneAndUpdate({ _id: id, state: { $nin: HISTORY_ACTIVE_STATES } }, { $set: fields }, { upsert: true, returnDocument: "after", runValidators: true, writeConcern: { w: "majority" } }).lean(); }
  catch (error) { if (error.code !== 11000) throw error; }
  if (!claimed) return { started: false, job: publicConversationSync(await Job.findById(id).lean()) };
  void emitLeadSync(user, "LEAD_SYNC_STARTED", publicConversationSync(claimed));
  const promise = launch(target, claimed, options);
  return { started: true, job: publicConversationSync(claimed), promise };
}
export async function stopConversationSync(requester) {
  const target = await targetFor(requester, { requireEnabled: false, verifyChannel: false });
  const current = await Job.findOne({ kind: "wati-conversations", requestedBy: target.user._id, state: { $in: HISTORY_ACTIVE_STATES } }).sort({ startedAt: -1 }).lean();
  if (!current) return publicConversationSync(await Job.findOne({ kind: "wati-conversations", requestedBy: target.user._id }).sort({ startedAt: -1 }).lean());
  const queued = current.state === "queued";
  const job = await Job.findOneAndUpdate({ _id: current._id, runId: current.runId, state: { $in: HISTORY_ACTIVE_STATES } }, { $set: { stopRequested: true, state: queued ? "cancelled" : "stopping", ...(queued ? { finishedAt: new Date() } : {}) } }, { returnDocument: "after", writeConcern: { w: "majority" } }).lean();
  return publicConversationSync(job);
}
export async function resumeConversationSync(options = {}) {
  if (closing || !watiHistoryConfig().enabled) return;
  const target = await targetFor(null, { ...options, verifyChannel: false });
  const prior = await Job.findOne({ kind: "wati-conversations", requestedBy: target.user._id, configKey: target.config.key, state: { $in: HISTORY_ACTIVE_STATES } }).sort({ startedAt: -1 }).lean();
  const id = prior?._id;
  if (active.has(id)) return;
  if (!prior || !HISTORY_ACTIVE_STATES.includes(prior.state) || prior.configKey !== target.config.key) return;
  if (prior.state !== "queued" && Date.now() - +prior.heartbeatAt < LEASE_MS) return;
  if (prior.stopRequested || prior.state === "stopping") {
    await Job.updateOne({ _id: id, runId: prior.runId, state: { $in: HISTORY_ACTIVE_STATES }, heartbeatAt: prior.heartbeatAt }, { $set: { state: "cancelled", finishedAt: new Date() } });
    return;
  }
  // Each claim has a new fencing token. Legacy workers are also fenced by a
  // one-time runId rotation; current runs retain their stable public identity.
  const job = await Job.findOneAndUpdate({ _id: id, runId: prior.runId, state: prior.state, configKey: target.config.key, heartbeatAt: prior.heartbeatAt, stopRequested: { $ne: true } },
    { $set: { state: "running", heartbeatAt: new Date(), leaseToken: randomUUID(), ...(!prior.leaseToken ? { runId: randomUUID() } : {}) } }, { returnDocument: "after", writeConcern: { w: "majority" } }).lean();
  if (job) { const promise = launch(target, job, options); return { promise }; }
  // Completed and partially completed jobs stay terminal. Only an explicit
  // user action starts another bounded recovery; live webhooks never need it.
}
export async function closeConversationSync() { closing = true; await Promise.allSettled([...active.values()]); }
