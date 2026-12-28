import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { fetchLeadHistory } from "./lead-sync.service.js";
import { ingestProviderEvent } from "./lead-ingestion.service.js";
import { fetchWatiContacts, importWatiContacts, watiContactDate } from "./wati-bulk-sync.service.js";

const DAY_MS = 86400000, INDIA_OFFSET_MS = 19800000;
const MIN_INTERVAL_MS = 60000, FAILED_INTERVAL_MS = 15000;
const SAVE_BUDGET_MS = 15000;
const MAX_CALL_PAGES = 20, MAX_CONTACT_PAGES = 3;
// Calls can be logged a while after they start; look slightly behind the newest.
const LATE_CALL_MS = 6 * 3600000;

export const autoSyncEnabled = (env = process.env) => String(env.LEAD_AUTO_SYNC_ENABLED ?? "").trim().toLowerCase() !== "false";

const indiaDay = time => new Date(time + INDIA_OFFSET_MS).toISOString().slice(0, 10);
const backlog = new Map(), runs = new Map();

async function unseenCalls({ config, sync, user }, http) {
  const scope = { businessName: user.businessName, kind: "event", provider: config.provider };
  const newest = await LeadEvent.findOne(scope).sort({ eventTimestamp: -1 }).select("eventTimestamp").lean();
  const now = Date.now();
  // Only new activity is automatic. Older history stays an explicit import.
  const from = newest?.eventTimestamp ? Math.max(newest.eventTimestamp.getTime() - LATE_CALL_MS, now - 7 * DAY_MS) : now;
  const range = { from: indiaDay(Math.min(from, now)), to: indiaDay(now), limit: 100 };
  const unseen = new Map();
  let cursor = null;
  for (let page = 0; page < MAX_CALL_PAGES; page++) {
    const { events, pagination } = await fetchLeadHistory(config, sync, { ...range, ...(cursor ? { cursor } : {}) }, http);
    const known = new Set(await LeadEvent.distinct("externalEventId", { ...scope, externalEventId: { $in: events.map(event => event.externalEventId) } }));
    const fresh = events.filter(event => !known.has(event.externalEventId));
    for (const event of fresh) unseen.set(event.externalEventId, event);
    cursor = pagination.cursor;
    // Pages are newest first, so a fully known page means the rest is known too.
    if (!cursor || events.length && !fresh.length) break;
  }
  // Reversed first, so calls within the same second also stay oldest first.
  return [...unseen.values()].reverse().sort((a, b) => a.eventTimestamp.localeCompare(b.eventTimestamp));
}

export async function syncNewCalls(target, { http, budgetMs = SAVE_BUDGET_MS } = {}) {
  const key = `${target.user.businessName}\n${target.config.provider}`;
  const counts = { created: 0, attached: 0, needsReview: 0 };
  const events = backlog.get(key) || await unseenCalls(target, http);
  backlog.delete(key);
  // Oldest first: the latest caller is created last and lists first, and an
  // interrupted run never leaves a hidden gap behind an already saved call.
  const deadline = Date.now() + budgetMs;
  while (events.length) {
    let result;
    try { result = await ingestProviderEvent(events[0], target.user); }
    catch (error) { if (error.statusCode !== 400) throw error; }
    events.shift();
    if (result && !result.replayed) counts[result.review ? "needsReview" : result.created ? "created" : "attached"]++;
    if (events.length && Date.now() >= deadline) { backlog.set(key, events); return { ...counts, partial: true }; }
  }
  return { ...counts, partial: false };
}

export async function syncNewContacts({ sync, user }, { http } = {}) {
  let created = 0;
  // Wati lists recently active contacts first; stop once a page adds nobody.
  for (let pageNumber = 1; pageNumber <= MAX_CONTACT_PAGES; pageNumber++) {
    const { contacts, pagination } = await fetchWatiContacts(sync, { pageNumber }, http);
    const addedAt = contact => watiContactDate(contact?.created)?.date.getTime() || 0;
    const oldestFirst = [...contacts].reverse().sort((a, b) => addedAt(a) - addedAt(b));
    const result = await importWatiContacts(oldestFirst, user, sync, { skipKnownPhones: true });
    created += result.imported;
    if (result.failed) throw new Error("Some Wati contacts could not be saved.");
    if (!result.imported || !pagination.hasMore) break;
  }
  return { created, attached: 0, needsReview: 0, partial: false };
}

// Every open dashboard in a business shares one run and a minimum interval, so
// more viewers never mean more provider requests or competing imports.
export function shareAutoSync(businessName, work) {
  const previous = runs.get(businessName);
  if (previous?.promise) return previous.promise;
  if (previous && !previous.result.partial) {
    const failed = previous.result.providers.some(item => item.state === "failed");
    if (Date.now() - previous.finishedAt < (failed ? FAILED_INTERVAL_MS : MIN_INTERVAL_MS)) {
      return Promise.resolve({ ...previous.result, providers: previous.result.providers.map(item => ({ ...item, created: 0, attached: 0, needsReview: 0 })) });
    }
  }
  const promise = Promise.resolve().then(work).then(result => {
    runs.set(businessName, { result, finishedAt: Date.now() });
    return result;
  }, error => { runs.delete(businessName); throw error; });
  runs.set(businessName, { promise });
  return promise;
}
export const resetAutoSync = () => { runs.clear(); backlog.clear(); };
