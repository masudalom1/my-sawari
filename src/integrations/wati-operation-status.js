import { createHash } from "node:crypto";
import Health from "../models/leadIntegrationHealth.model.js";
import Job from "../models/leadSyncJob.model.js";
import { watiHistoryConfig, publicWatiHistoryConfig, historyChannelKey } from "./wati-history.client.js";
import { messagingConfig } from "./messaging.js";

export const bookingCheckKey = (env = process.env) => createHash("sha256").update(JSON.stringify([env.WATI_API_URL, env.WATI_TENANT_ID, env.WATI_API_TOKEN, env.WATI_BOOKING_CONFIRMATION_TEMPLATE_NAME || "booking_confirmation_message_v1"])).digest("hex");
const observed = (row, key) => ({ state: !row || !key || row.apiConfigKey !== key ? "not_tested" : row.apiVerified ? "verified" : "failed", checkedAt: row && key && row.apiConfigKey === key ? row.apiCheckedAt || null : null,
  error: row && key && row.apiConfigKey === key && row.lastError ? { code: row.lastError.code, at: row.lastError.at } : null });
export async function watiOperationStatus(user, actor, env = process.env) {
  const saved = actor ? await Health.findOne({ _id: actor._id, businessName: user.businessName }).lean() : null;
  const history = watiHistoryConfig(env), outbound = messagingConfig("wati");
  const channelKey = historyChannelKey(history);
  const job = channelKey ? await Job.findById(`wati-conversations:${user.businessName}:${channelKey}`).lean() : null;
  return { history: { ...publicWatiHistoryConfig(history), ...observed(saved?.providers?.["wati-history"], history.key),
    configuration: publicWatiHistoryConfig(history).state, canTest: Boolean(actor && history.enabled && !history.issues.length),
    lastSuccessfulSync: job?.lastSuccessfulAt || (job?.state === "completed" ? job.finishedAt : null) },
    outbound: { configured: outbound.ready, missing: outbound.missing },
    booking: { ...observed(saved?.providers?.["wati-booking"], bookingCheckKey(env)), canTest: Boolean(actor && ["WATI_API_URL", "WATI_TENANT_ID", "WATI_API_TOKEN"].every(name => env[name]?.trim())),
      template: env.WATI_BOOKING_CONFIRMATION_TEMPLATE_NAME?.trim() || "booking_confirmation_message_v1" } };
}
