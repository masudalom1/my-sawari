import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { LEAD_PROVIDERS } from "./config.js";
import { fetchLeadHistory } from "./lead-sync.service.js";
import { fetchWatiContacts, importWatiContacts, watiContactDate } from "./wati-bulk-sync.service.js";
import { recordIntegrationHealth, integrationFailure } from "./lead-status.service.js";
import { oldestFirst, saveCalls, unsavedCalls } from "./save-calls.service.js";
import { leadSyncTarget } from "./sync-target.service.js";
import { isChangeStreamActive, markLeadsChanged } from "../realtime/changeFeed.js";
import { emitLeadSync } from "../realtime/leadEvents.js";

const DAY_MS = 86400000, INDIA_OFFSET_MS = 19800000;
const MIN_INTERVAL_MS = 15000;
const MAX_CALL_PAGES = 20, MAX_CONTACT_PAGES = 3;
// Calls can be logged a while after they start; look slightly behind the newest.
const LATE_CALL_MS = 6 * 3600000;

export const autoSyncEnabled = (env = process.env) => String(env.LEAD_AUTO_SYNC_ENABLED ?? "").trim().toLowerCase() !== "false";
const indiaDay = time => new Date(time + INDIA_OFFSET_MS).toISOString().slice(0, 10);

export async function syncNewCalls({ config, sync, user }, { http } = {}) {
  const newest = await LeadEvent.findOne({ businessName: user.businessName, kind: "event", provider: config.provider })
    .sort({ eventTimestamp: -1 }).select("eventTimestamp").lean();
  const now = Date.now();
  // Only new activity is automatic. Older history stays an explicit import.
  const from = newest?.eventTimestamp ? Math.max(newest.eventTimestamp.getTime() - LATE_CALL_MS, now - 7 * DAY_MS) : now;
  const range = { from: indiaDay(Math.min(from, now)), to: indiaDay(now), limit: 100 }, unseen = new Map();
  let cursor = null;
  for (let page = 0; page < MAX_CALL_PAGES; page++) {
    const { events, pagination } = await fetchLeadHistory(config, sync, { ...range, ...(cursor ? { cursor } : {}) }, http);
    const fresh = await unsavedCalls(events, config.provider, user);
    for (const event of fresh) unseen.set(event.externalEventId, event);
    cursor = pagination.cursor;
    // Pages are newest first, so a fully known page means the rest is known too.
    if (!cursor || events.length && !fresh.length) break;
  }
  const { imported, created, retryable } = await saveCalls(oldestFirst([...unseen.values()]), user);
  if (retryable) throw new Error("Some calls could not be saved.");
  return { created, saved: imported };
}

export async function syncNewContacts({ sync, user }, { http } = {}) {
  let created = 0;
  // Wati lists recently active contacts first; stop once a page adds nobody.
  for (let pageNumber = 1; pageNumber <= MAX_CONTACT_PAGES; pageNumber++) {
    const { contacts, pagination } = await fetchWatiContacts(sync, { pageNumber }, http);
    const addedAt = contact => watiContactDate(contact?.created)?.date.getTime() || 0;
    const result = await importWatiContacts([...contacts].reverse().sort((a, b) => addedAt(a) - addedAt(b)), user, sync);
    created += result.imported;
    if (result.failed) throw new Error("Some Wati contacts could not be saved.");
    if (!result.imported || !pagination.hasMore) break;
  }
  return { created, saved: created };
}

const runs = new Map(); // business -> { promise } while running, then { result }
export const resetAutoSync = () => runs.clear();
export const autoSyncState = businessName => runs.get(businessName)?.result || null;

// The schedule and "Sync new leads now" share one run per business, so more
// dashboards never mean more provider requests or competing imports.
// `requester` is the manager who asked, or null for the server's schedule.
export async function runAutoSync(requester = null, { providers = ["knowlarity", "knowlarity-new", "wati"] } = {}) {
  const outcome = [], targets = [];
  const entry = (provider, state, created = 0) => ({ provider, source: LEAD_PROVIDERS[provider].source, state, created });
  for (const provider of providers) {
    try { targets.push(await leadSyncTarget(provider, requester)); }
    catch (error) {
      if (error.statusCode === 403) throw error;
      if (error.statusCode !== 404) outcome.push(entry(provider, "failed"));
    }
  }
  const user = targets[0]?.user;
  const businessName = requester?.businessName || user?.businessName;
  if (!businessName) return { state: "failed", syncedAt: null, providers: outcome };
  const previous = runs.get(businessName);
  if (previous?.promise) return previous.promise;
  if (previous && requester && Date.now() - previous.finishedAt < MIN_INTERVAL_MS) return { ...previous.result, providers: previous.result.providers.map(item => ({ ...item, created: 0 })) };

  const run = async () => {
    let saved = 0;
    // One at a time: a caller saved first is then recognised as a known contact.
    for (const target of targets) {
      const { provider } = target.config;
      try {
        const result = await (provider === "wati" ? syncNewContacts(target) : syncNewCalls(target));
        saved += result.saved;
        outcome.push(entry(provider, "synced", result.created));
        await recordIntegrationHealth(target.config, target.user, { lastSyncAt: new Date() });
      } catch {
        outcome.push(entry(provider, "failed"));
        await recordIntegrationHealth(target.config, target.user, { lastError: integrationFailure("sync", "sync_failed") }).catch(() => {});
      }
    }
    // A run may skip a provider; keep showing that provider's last known result.
    const others = (previous?.result?.providers || []).filter(item => !providers.includes(item.provider)).map(item => ({ ...item, created: 0 }));
    const all = [...outcome, ...others], failed = all.some(item => item.state === "failed");
    const result = { state: failed ? "failed" : "synced", syncedAt: failed ? previous?.result?.syncedAt || null : new Date(), providers: all };
    runs.set(businessName, { result, finishedAt: Date.now() });
    // Without a change stream nothing else announces leads saved in the background.
    if (!isChangeStreamActive() && saved) await markLeadsChanged(user._id);
    if (user) await emitLeadSync(user, failed ? "LEAD_SYNC_FAILED" : "LEAD_SYNC_COMPLETED", { kind: "auto", ...result });
    return result;
  };
  const promise = run();
  runs.set(businessName, { promise, result: previous?.result });
  return promise;
}
