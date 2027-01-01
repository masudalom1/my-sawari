// Read-only by default. --apply only adds this module's verified receiver; it
// never updates/deletes another subscription or sends a sample/customer message.
import axios from "axios";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { leadIntegrationConfig } from "../src/integrations/config.js";
import { watiHistoryConfig, verifyHistoryChannel } from "../src/integrations/wati-history.client.js";

const fail = message => Object.assign(new Error(message), { safeSetup: true });
export const WATI_LEAD_WEBHOOK_EVENTS = Object.freeze(["message", "sessionMessageSent_v2", "templateMessageSent_v2", "sentMessageDELIVERED_v2", "sentMessageREAD_v2", "sentMessageREPLIED_v2", "templateMessageFailed", "sessionMessageFailed"]);
const binding = row => ({ id: row.id, channel_id: row.channel_id, channel_type: row.channel_type, url: row.url, status: row.status, event_types: [...(row.event_types || [])].sort() });

export async function configureWatiLeadWebhook({ env = process.env, http = axios, apply = false, verifyDeployment = null } = {}) {
  const receiver = leadIntegrationConfig("wati", env);
  if (!receiver.enabled || receiver.issues.length) throw fail("Enable and configure the existing WATI receiver before registering it.");
  // Explicitly use the leads read/management token, never booking credentials.
  const config = watiHistoryConfig({ ...env, WATI_HISTORY_SYNC_ENABLED: "true", WATI_HISTORY_USE_LEADS_CREDENTIALS: "true" });
  if (config.issues.length) throw fail("The dedicated WATI leads URL/token and WhatsApp number are required.");
  let callback;
  try {
    const base = new URL(env.APP_BASE_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) throw Error();
    callback = new URL("/api/v1/leads/integrations/webhooks/wati", base);
    callback.searchParams.set("token", receiver.webhookSecret);
  } catch { throw fail("APP_BASE_URL must be the public HTTPS backend origin."); }
  try { await verifyHistoryChannel(config, http); }
  catch { throw fail("The configured WATI workspace/WhatsApp channel could not be verified with leads credentials."); }
  const request = { headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json" }, timeout: 15000, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024 };
  const get = async (route, params) => {
    try { return (await http.get(`${config.baseUrl}/api/ext/v3/webhooks${route}`, { ...request, params })).data; }
    catch { throw fail("WATI webhook configuration could not be read. Check webhooks:read and workspace access."); }
  };
  const before = await get("");
  const available = await get("/event-types", { channel_type: "WhatsApp" });
  const quota = await get("/max-quota");
  if (!Array.isArray(before) || !Array.isArray(available) || before.some(row => !row || typeof row.id !== "string" || typeof row.url !== "string" || !Array.isArray(row.event_types))) throw fail("Unsupported WATI webhook configuration response.");
  if (WATI_LEAD_WEBHOOK_EVENTS.some(event => !available.includes(event))) throw fail("Required WhatsApp message/status events are unavailable for this workspace.");
  const matches = rows => rows.filter(row => row.url === callback.href && row.channel_type?.toLowerCase() === "whatsapp" && row.channel_id === config.channelId);
  const current = matches(before);
  const report = { mode: apply ? "apply" : "plan", channelVerified: true, existingSubscriptions: before.length,
    maximumUrls: Number.isSafeInteger(quota?.max_webhooks_count) ? quota.max_webhooks_count : null, receiverRegistered: false, created: 0,
    existingSubscriptionsPreserved: true, realWebhookReceiptVerified: false };
  if (current.length) {
    if (current.length !== 1 || current[0].status !== "Enabled" || WATI_LEAD_WEBHOOK_EVENTS.some(event => !current[0].event_types.includes(event)))
      throw fail("This receiver already has a subscription requiring operator review. No subscription was modified.");
    return { ...report, receiverRegistered: true };
  }
  if (report.maximumUrls !== null && new Set(before.map(row => row.url)).size >= report.maximumUrls) throw fail("WATI receiver URL quota is full. Preserve existing subscriptions and review capacity.");
  if (!apply) return { ...report, additionalReceiverRequired: true, events: WATI_LEAD_WEBHOOK_EVENTS };
  if (!verifyDeployment || !await verifyDeployment(callback)) throw fail("Deploy the tested backend first: authenticated receiver and healthy realtime recovery protocol must be verified before registration.");
  try {
    await http.post(`${config.baseUrl}/api/ext/v3/webhooks`, { channel_type: "WhatsApp", url: callback.href, status: "Enabled",
      accounts: [{ channel_id: config.channelId, event_types: WATI_LEAD_WEBHOOK_EVENTS }] }, request);
  } catch { /* An uncertain write may have succeeded. Re-list once; never blindly retry. */ }
  const after = await get("");
  if (!Array.isArray(after) || before.some(original => !after.some(row => isDeepStrictEqual(binding(original), binding(row)))))
    throw fail("Subscription preservation could not be verified. Inspect WATI before any further configuration request.");
  const added = matches(after);
  if (added.length !== 1 || added[0].status !== "Enabled" || WATI_LEAD_WEBHOOK_EVENTS.some(event => !added[0].event_types?.includes(event)))
    throw fail("New receiver registration is unconfirmed. Check webhooks:create/workspace access and re-list subscriptions before retrying.");
  return { ...report, receiverRegistered: true, created: 1 };
}

async function deployedReceiverReady(callback) {
  const [{ default: mongoose }, { default: jwt }, { io }, { ingestionUser }] = await Promise.all([
    import("mongoose"), import("jsonwebtoken"), import("socket.io-client"), import("../src/integrations/sync-target.service.js")]);
  let socket;
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const user = await ingestionUser(process.env.LEAD_INTEGRATION_USER_ID);
    const token = jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET, { expiresIn: "2m" });
    const response = await fetch(callback, { redirect: "manual", signal: AbortSignal.timeout(20000) });
    await response.body?.cancel();
    if (response.status !== 405) return false; // authenticated GET, POST-only receiver
    return await new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 20000);
      const finish = ready => { clearTimeout(timer); resolve(ready); };
      socket = io(callback.origin, { auth: { token }, transports: ["websocket"], reconnection: false });
      socket.once("connect_error", () => finish(false));
      socket.once("realtime:ready", ready => {
        if (!ready.subscribed || ready.reliable !== true || !Number.isSafeInteger(ready.leadSeq)) return finish(false);
        socket.emit("realtime:check", health => finish(health?.companyId === ready.companyId && health.reliable === true && Number.isSafeInteger(health.leadSeq)));
      });
    });
  } catch { return false; }
  finally { socket?.close(); await mongoose.disconnect(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await import("dotenv/config");
  try {
    const args = process.argv.slice(2);
    if (args.some(arg => arg !== "--apply") || args.length > 1) throw fail("Usage: node scripts/configure-wati-lead-webhook.mjs [--apply]");
    console.log(JSON.stringify(await configureWatiLeadWebhook({ apply: args.includes("--apply"), verifyDeployment: deployedReceiverReady }), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ success: false, message: error.safeSetup ? error.message : "WATI receiver setup could not be verified safely. No credentials were logged." }));
    process.exitCode = 1;
  }
}
