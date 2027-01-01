import { autoSyncEnabled, runAutoSync } from "./auto-sync.service.js";
import { closeHistorySync, historySyncIdle, resumeHistorySync } from "./history-sync.service.js";
import { leadSyncConfig } from "./lead-sync.service.js";
import { resumeConversationSync, closeConversationSync } from "./wati-conversation-sync.service.js";

export const LEAD_SYNC_INTERVAL_MS = 60000;
const CALLS = ["knowlarity", "knowlarity-new"];

// Provider webhooks are the immediate path. This schedule also brings in calls
// and contacts whose webhook is not set up or was missed. It never overlaps.
export function startLeadSync({ intervalMs = LEAD_SYNC_INTERVAL_MS, firstDelayMs = 10000, logger = console } = {}) {
  let stopped = false, timer, flight = null, providerFlight = null, round = 0;
  const run = async () => {
    try {
      // A lost import that cannot resume must not hold back new leads.
      await resumeHistorySync().catch(() => logger.error("[lead-sync] An interrupted import could not resume."));
      await resumeConversationSync().catch(() => logger.error("[wati-history] History recovery unavailable; existing lead and booking flows remain active."));
      // Wati answers with 1,000 contacts at a time, so it is asked half as often.
      if (!stopped && !providerFlight && autoSyncEnabled()) {
        const providers = [...CALLS, ...(round++ % 2 ? [] : ["wati"])].filter(provider => leadSyncConfig(provider).enabled);
        // A slow contacts/call request must not block the next history lease
        // recovery tick. Keep one provider run, on the same existing timer.
        if (providers.length) providerFlight = runAutoSync(null, { providers })
          .catch(() => logger.error("[lead-sync] Automatic sync unavailable; it will be retried."))
          .finally(() => { providerFlight = null; });
      }
    } catch { logger.error("[lead-sync] Automatic sync unavailable; it will be retried."); }
    if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref(); }
  };
  const tick = () => { flight = run(); };
  timer = setTimeout(tick, firstDelayMs); timer.unref();
  return async () => {
    stopped = true; clearTimeout(timer); closeHistorySync();
    await flight;
    await providerFlight;
    await closeConversationSync();
    for (let i = 0; i < 50 && !historySyncIdle(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  };
}
