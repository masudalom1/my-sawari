import { randomUUID } from "node:crypto";
import LeadSyncJob from "../models/leadSyncJob.model.js";
import { fetchLeadHistory } from "./lead-sync.service.js";
import { recordIntegrationHealth, integrationFailure } from "./lead-status.service.js";
import { oldestFirst, pause, saveCalls, unsavedCalls } from "./save-calls.service.js";
import { leadSyncTarget } from "./sync-target.service.js";
import { isChangeStreamActive, markLeadsChanged } from "../realtime/changeFeed.js";
import { emitLeadSync } from "../realtime/leadEvents.js";

const PAGE_SIZE = 100, MAX_PAGES = 2000, FETCH_RETRIES = [2000, 5000, 15000];
const HEARTBEAT_MS = 3000, PROGRESS_MS = 500, MAX_ATTEMPTS = 3;
// A running import that stops reporting lost its server.
export const ABANDONED_MS = 90000;

const COUNTS = ["fetched", "processed", "imported", "alreadyProcessed", "ignored", "failed"];
const active = new Map(); // business -> import running on this server
let shuttingDown = false;
const abandoned = () => ({ $lt: new Date(Date.now() - ABANDONED_MS) });

export function publicSyncJob(job) {
  if (!job) return null;
  const lost = job.state === "running" && Date.now() - new Date(job.heartbeatAt).getTime() > ABANDONED_MS;
  return { kind: "history", id: job.runId, provider: job.provider, source: job.source, from: job.from, to: job.to,
    state: lost ? "failed" : job.state, phase: job.phase, total: job.total ?? null,
    ...Object.fromEntries(COUNTS.map(key => [key, job[key] || 0])),
    stopping: job.state === "running" && Boolean(job.stopRequested),
    error: lost ? "The import was interrupted. Start it again to continue; saved calls are kept." : job.error || null,
    startedAt: job.startedAt, finishedAt: job.finishedAt || null };
}
export const currentSyncJob = async businessName => publicSyncJob(active.get(businessName)?.job || await LeadSyncJob.findById(businessName).lean());

async function run({ config, sync, user }, job, http, wait) {
  const state = { job, stop: false, lost: false }, filter = { _id: job._id, runId: job.runId };
  active.set(job._id, state);
  let emittedAt = 0;
  const progress = () => {
    if (Date.now() - emittedAt < PROGRESS_MS) return;
    emittedAt = Date.now(); void emitLeadSync(user, "LEAD_SYNC_PROGRESS", publicSyncJob(job));
  };
  const save = extra => LeadSyncJob.findOneAndUpdate(filter, { $set: { ...Object.fromEntries([...COUNTS, "phase", "total"].map(key => [key, job[key]])), heartbeatAt: job.heartbeatAt = new Date(), ...extra } }, { returnDocument: "after" }).lean();
  // Keeps the import claimed, stores progress and picks up a stop request.
  const heartbeat = setInterval(() => {
    save().then(saved => { if (!saved) state.lost = true; else if (saved.stopRequested) state.stop = job.stopRequested = true; }).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref();
  const shouldStop = () => state.stop || state.lost || shuttingDown;
  const fetchPage = async cursor => {
    for (let attempt = 0; ; attempt++) {
      try { return await fetchLeadHistory(config, sync, { from: job.from, to: job.to, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) }, http); }
      catch (error) {
        if (attempt >= FETCH_RETRIES.length || shouldStop()) throw error;
        await wait(FETCH_RETRIES[attempt]);
      }
    }
  };
  let error = null;
  try {
    // Pages arrive newest first. Read them all, then save oldest first, so the
    // newest call is created last and lists at the top.
    const calls = new Map(), seen = new Set();
    let cursor = null, pages = 0;
    do {
      const page = await fetchPage(cursor);
      const ignored = Object.values(page.ignored).reduce((sum, value) => sum + value, 0);
      // A call arriving meanwhile shifts the pages, so one can be listed twice.
      const events = page.events.filter(event => !seen.has(event.externalEventId) && seen.add(event.externalEventId));
      const fresh = await unsavedCalls(events, config.provider, user);
      for (const event of fresh) calls.set(event.externalEventId, event);
      const known = events.length - fresh.length;
      job.total = page.pagination.total; job.fetched += events.length + ignored; job.ignored += ignored;
      job.alreadyProcessed += known; job.processed += known + ignored;
      cursor = page.pagination.cursor; progress();
    } while (cursor && ++pages < MAX_PAGES && !shouldStop());
    if (cursor && !shouldStop()) throw new Error("Too many history pages.");
    if (!shouldStop()) {
      job.phase = "saving";
      await saveCalls(oldestFirst([...calls.values()]), user, { shouldStop, onResult: result => { job[result]++; job.processed++; progress(); } });
    }
  } catch (failure) { error = failure; }
  finally { clearInterval(heartbeat); active.delete(job._id); }
  // Another server took over, or this one is closing: leave the import resumable.
  if (state.lost || shuttingDown) return;
  Object.assign(job, { state: error ? "failed" : state.stop ? "stopped" : "completed", finishedAt: new Date(),
    error: error ? "Call history could not be imported completely. Start it again to continue; saved calls are kept." : null });
  await save({ state: job.state, finishedAt: job.finishedAt, error: job.error }).catch(() => {});
  await recordIntegrationHealth(config, user, error || job.failed ? { lastError: integrationFailure("sync", "sync_failed") } : state.stop ? {} : { lastSyncAt: new Date() }).catch(() => {});
  if (!isChangeStreamActive() && job.imported) await markLeadsChanged(user._id);
  await emitLeadSync(user, error ? "LEAD_SYNC_FAILED" : "LEAD_SYNC_COMPLETED", publicSyncJob(job));
}

async function claim(target, fields, filter, { http, wait = pause, upsert = false } = {}) {
  const businessName = target.user.businessName, now = new Date();
  const fresh = { runId: randomUUID(), state: "running", phase: "fetching", total: null, ...Object.fromEntries(COUNTS.map(key => [key, 0])),
    error: null, stopRequested: false, startedAt: now, heartbeatAt: now, finishedAt: null, ...fields };
  let job;
  try { job = await LeadSyncJob.findOneAndUpdate({ _id: businessName, ...filter }, { $set: fresh }, { returnDocument: "after", upsert, runValidators: true }).lean(); }
  catch (error) { if (error.code !== 11000) throw error; }
  if (!job) return null;
  void emitLeadSync(target.user, "LEAD_SYNC_STARTED", publicSyncJob(job));
  const promise = run(target, job, http, wait).catch(() => console.error("[lead-sync] Import could not record its result."));
  return { job: publicSyncJob(job), promise };
}

// One import per business across all servers. A second request joins the first.
export async function startHistorySync(target, { from, to }, requester, options = {}) {
  const started = await claim(target, { provider: target.config.provider, source: target.config.source, from, to, attempts: 1, requestedBy: requester._id },
    { $or: [{ state: { $ne: "running" } }, { heartbeatAt: abandoned() }] }, { ...options, upsert: true });
  return started ? { started: true, ...started } : { started: false, job: await currentSyncJob(target.user.businessName) };
}

export async function stopHistorySync(businessName) {
  const running = active.get(businessName);
  if (running) running.stop = running.job.stopRequested = true;
  await LeadSyncJob.updateOne({ _id: businessName, state: "running" }, { $set: { stopRequested: true } });
  return currentSyncJob(businessName);
}

// Continues an import whose server restarted; saved calls are recognised by ID.
export async function resumeHistorySync(options = {}) {
  const lost = { kind: { $ne: "wati-conversations" }, state: "running", stopRequested: false, heartbeatAt: abandoned(), attempts: { $lt: MAX_ATTEMPTS } };
  const job = shuttingDown ? null : await LeadSyncJob.findOne(lost).lean();
  if (!job) return null;
  const target = await leadSyncTarget(job.provider);
  if (target.user.businessName !== job._id) return null;
  const { runId, provider, source, from, to, requestedBy, attempts } = job;
  return claim(target, { provider, source, from, to, requestedBy, attempts: attempts + 1 }, { ...lost, runId }, options);
}
export const closeHistorySync = () => { shuttingDown = true; };
export const historySyncIdle = () => active.size === 0;
