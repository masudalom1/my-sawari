import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { ingestProviderEvent, leadEventIndexesReady } from "./lead-ingestion.service.js";
import { leadManagementScope } from "../services/leadManagement.service.js";
import ApiError from "../utils/ApiError.js";

const CONCURRENCY = 8, ATTEMPTS = 3, MAX_FAILURES_IN_A_ROW = 5;
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Strictly increasing, so calls saved side by side still list in call order.
let lastSavedAt = 0;
const nextSavedAt = () => new Date(lastSavedAt = Math.max(Date.now(), lastSavedAt + 1));

// Only the provider's own call ID identifies a call; phone numbers never do.
export async function unsavedCalls(events, provider, user) {
  const known = new Set(await LeadEvent.distinct("externalEventId", { businessName: user.businessName, kind: "event", provider,
    externalEventId: { $in: events.map(event => event.externalEventId) } }));
  return events.filter(event => !known.has(event.externalEventId));
}
// Provider pages are newest first. Reversed before sorting, so calls within the
// same second also stay oldest first and the latest caller is saved last.
export const oldestFirst = events => [...events].reverse().sort((a, b) => a.eventTimestamp.localeCompare(b.eventTimestamp));

// Saves calls a few at a time, retrying brief database problems. `created`
// counts the customers those calls added. Every call ends as
// "imported", "alreadyProcessed" (same call ID) or "failed"; none is dropped.
export async function saveCalls(events, user, { onResult = () => {}, shouldStop = () => false, wait = pause } = {}) {
  const counts = { imported: 0, created: 0, alreadyProcessed: 0, failed: 0 }, callers = new Map();
  if (!events.length) return { ...counts, retryable: 0 };
  if (!await leadEventIndexesReady()) throw new ApiError(503, "Lead event indexes must be deployed before ingestion.");
  const scope = await leadManagementScope(user);
  let next = 0, inARow = 0, stopped = null, retryable = 0;
  async function save(event, savedAt) {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await ingestProviderEvent(event, user, { savedAt, scope });
        if (result.created) counts.created++;
        return result.replayed ? "alreadyProcessed" : "imported";
      }
      catch (error) {
        if (error.statusCode === 400) return "failed";
        if (attempt === ATTEMPTS) { retryable++; if (++inARow >= MAX_FAILURES_IN_A_ROW) stopped = error; return "failed"; }
        await wait(attempt * 1000);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < events.length && !stopped && !shouldStop()) {
      const event = events[next++], savedAt = nextSavedAt();
      // One caller's calls stay in order; different callers are saved together.
      const saving = Promise.resolve(callers.get(event.phoneNumber)).then(() => save(event, savedAt));
      callers.set(event.phoneNumber, saving);
      const result = await saving;
      if (result !== "failed") inARow = 0;
      counts[result]++; onResult(result);
    }
  }));
  if (stopped) throw stopped;
  return { ...counts, retryable };
}
