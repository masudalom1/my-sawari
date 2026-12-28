import axios from "axios";
import { createHash } from "node:crypto";
import LeadIntegrationHealth from "../models/leadIntegrationHealth.model.js";
import { LEAD_PROVIDERS, leadIntegrationConfig, publicIntegrationConfig } from "./config.js";
import { leadSyncConfig, publicLeadSyncConfig } from "./lead-sync.service.js";
import { LEAD_SOURCE_OPTIONS } from "../../shared/leadManagement.mjs";

const value = (env, name) => typeof env[name] === "string" ? env[name].trim() : "";
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const webhookConfigKey = config => digest([config.provider, config.userId, config.number, config.phoneNumberId,
  config.businessAccountId, config.appSecret, config.verifyToken, config.webhookSecret]);
export const INTEGRATION_ERRORS = Object.freeze({
  authentication_failed: "API authentication was rejected. Check the server credentials and provider permissions.",
  rate_limited: "The provider rate limit was reached. Retry later.",
  unavailable: "The provider could not be reached. Check the server configuration and retry.",
  invalid_response: "The provider returned an unexpected response. Verify API compatibility and account access.",
  webhook_failed: "An authenticated incoming lead could not be processed. Check receiver readiness and retry delivery.",
  sync_failed: "Lead history could not be synced. Check provider access and receiver readiness.",
});

// A separate opt-in permits read-only checks without enabling history sync.
// Wati uses only its dedicated lead credentials; booking messaging is separate.
export function leadConnectionConfig(provider, env = process.env) {
  const prefix = LEAD_PROVIDERS[provider]?.prefix;
  if (!prefix) return null;
  const enabled = value(env, `${prefix}_CONNECTION_CHECK_ENABLED`).toLowerCase() === "true";
  const config = { supported: true, enabled, issues: [] };
  if (!enabled) return config;
  if (provider === "whatsapp-business") {
    config.apiToken = value(env, "WHATSAPP_ACCESS_TOKEN");
    config.version = value(env, "WHATSAPP_API_VERSION");
    config.phoneNumberId = value(env, "WHATSAPP_PHONE_NUMBER_ID");
    for (const [name, field] of [["WHATSAPP_ACCESS_TOKEN", "apiToken"], ["WHATSAPP_API_VERSION", "version"], ["WHATSAPP_PHONE_NUMBER_ID", "phoneNumberId"]]) {
      if (!config[field]) config.issues.push({ variable: name, problem: "required" });
    }
    if (config.version && !/^v\d{1,3}\.0$/.test(config.version)) config.issues.push({ variable: "WHATSAPP_API_VERSION", problem: "invalid_version" });
    if (config.phoneNumberId && !/^\d+$/.test(config.phoneNumberId)) config.issues.push({ variable: "WHATSAPP_PHONE_NUMBER_ID", problem: "invalid_id" });
  } else Object.assign(config, leadSyncConfig(provider, { ...env, [`${prefix}_SYNC_ENABLED`]: "true" }), { enabled });
  config.key = digest([provider, config.baseUrl, config.apiToken, config.apiKey, config.authorization, config.channel, config.version, config.phoneNumberId]);
  return config;
}

export async function recordIntegrationHealth(config, user, fields) {
  const scope = { _id: user._id, businessName: user.businessName };
  const groups = [
    ["apiCheckedAt", fields.apiCheckedAt, ["apiCheckedAt", "apiConfigKey", "apiVerified"]],
    ["webhookVerifiedAt", fields.webhookVerifiedAt, ["webhookVerifiedAt", "webhookConfigKey"]],
    ["lastWebhookAt", fields.lastWebhookAt, ["lastWebhookAt", "lastWebhookConfigKey"]],
    ["lastSyncAt", fields.lastSyncAt, ["lastSyncAt"]],
    ["lastError.at", fields.lastError?.at, ["lastError"]],
  ];
  for (const [clock, at, keys] of groups) {
    if (!at) continue;
    const path = `providers.${config.provider}`;
    // Different requests may finish their DB writes in a different order. Keep
    // each observation's timestamp, result and configuration proof together.
    const filter = { ...scope, $or: [{ [`${path}.${clock}`]: null }, { [`${path}.${clock}`]: { $lte: at } }] };
    const updates = Object.fromEntries(keys.filter(key => Object.hasOwn(fields, key)).map(key => [`${path}.${key}`, fields[key]]));
    const options = { runValidators: true, writeConcern: { w: "majority" } };
    try {
      await LeadIntegrationHealth.updateOne(filter, { $set: updates, $setOnInsert: { businessName: user.businessName } }, { ...options, upsert: true });
    } catch (error) {
      // A competing insert or a newer observation already owns this user key.
      // Stale observations are ignored; another business is never overwritten.
      if (error.code !== 11000) throw error;
      const result = await LeadIntegrationHealth.updateOne(filter, { $set: updates }, options);
      if (!result.matchedCount && !await LeadIntegrationHealth.exists(scope)) throw error;
    }
  }
}

export const integrationFailure = (operation, code) => ({ operation, code: Object.hasOwn(INTEGRATION_ERRORS, code) ? code : "unavailable", at: new Date() });

export async function verifyLeadConnection(provider, check, http = axios) {
  let url, headers, params;
  if (provider === "whatsapp-business") {
    url = `https://graph.facebook.com/${check.version}/${check.phoneNumberId}`;
    headers = { Authorization: `Bearer ${check.apiToken}` }; params = { fields: "id" };
  } else if (provider === "wati") {
    url = `${check.baseUrl}/api/v1/getContacts`;
    headers = { Authorization: `Bearer ${check.apiToken}`, Accept: "application/json" }; params = { pageSize: 1, pageNumber: 1 };
  } else {
    url = `${check.baseUrl}/${check.channel}/v1/account/plans`;
    headers = { "x-api-key": check.apiKey, Authorization: check.authorization };
  }
  let response;
  try {
    response = await http.get(url, { headers, params, timeout: 10000, maxRedirects: 0, maxContentLength: 512 * 1024 });
  } catch (error) {
    // Never retain Axios errors: they can contain credentials, URLs and payloads.
    return { verified: false, code: [401, 403].includes(error.response?.status) ? "authentication_failed"
      : error.response?.status === 429 ? "rate_limited" : "unavailable" };
  }
  const data = response.data;
  // Verify the contacts envelope without retaining customer data.
  const valid = response.status === 200 && data && typeof data === "object" && !data.error && data.success !== false
    && (provider === "whatsapp-business" ? data.id === check.phoneNumberId : provider === "wati" ? (data.result === "success" || data.result === true) && Array.isArray(data.contact_list) : Array.isArray(data.objects));
  return valid ? { verified: true } : { verified: false, code: "invalid_response" };
}

export async function adminIntegrationStatus(user, targetUser, { targetReady, indexReady }, env = process.env) {
  const saved = targetUser ? await LeadIntegrationHealth.findOne({ _id: targetUser._id, businessName: user.businessName }).lean() : null;
  const fetchSaved = targetUser ? saved : await LeadIntegrationHealth.findOne({ _id: user._id, businessName: user.businessName }).lean();
  const providers = LEAD_SOURCE_OPTIONS.map(([source]) => Object.keys(LEAD_PROVIDERS).find(provider => LEAD_PROVIDERS[provider].source === source)).filter(Boolean);
  return providers.map(provider => {
    const config = leadIntegrationConfig(provider, env), check = leadConnectionConfig(provider, env), sync = leadSyncConfig(provider, env);
    const observation = (provider === "wati" ? fetchSaved : saved)?.providers?.[provider] || {};
    const receiver = publicIntegrationConfig(config, env);
    const apiCurrent = check.key && observation.apiConfigKey === check.key;
    const deliveryCurrent = config.enabled && observation.lastWebhookConfigKey === webhookConfigKey(config);
    const challengeCurrent = config.enabled && observation.webhookConfigKey === webhookConfigKey(config);
    const enabled = provider === "wati" ? sync.enabled : config.enabled || sync.enabled;
    const issues = provider === "wati" ? sync.issues : enabled ? [...new Map([...config.issues, ...check.issues, ...sync.issues].map(issue => [`${issue.variable}:${issue.problem}`, issue])).values()] : [];
    return { provider, source: config.source, enabled,
      configuration: { state: !enabled ? "disabled" : issues.length ? "not_configured" : "configured", issues },
      receiver: { state: !config.enabled ? "disabled" : config.issues.length ? "not_configured" : !targetReady ? "ingestion_user_unavailable" : !indexReady ? "awaiting_index" : "ready",
        callbackPath: receiver.callbackPath, callbackUrl: receiver.callbackUrl, authentication: receiver.authentication },
      apiAuthentication: { supported: check.supported, enabled: check.enabled,
        canTest: config.enabled && targetReady && check.enabled && !check.issues.length,
        state: !config.enabled || !check.enabled ? "disabled" : check.issues.length ? "not_configured" : !apiCurrent ? "not_tested" : observation.apiVerified ? "verified" : "failed",
        checkedAt: apiCurrent ? observation.apiCheckedAt || null : null },
      webhook: { setup: deliveryCurrent ? "delivery_verified" : challengeCurrent && observation.webhookVerifiedAt ? "challenge_verified" : "not_verified",
        verifiedAt: challengeCurrent ? observation.webhookVerifiedAt || null : null,
        lastSuccessfulReceivedAt: observation.lastWebhookAt || null, currentConfiguration: Boolean(deliveryCurrent) },
      sync: { ...publicLeadSyncConfig(sync), lastSuccessfulAt: observation.lastSyncAt || null },
      lastError: observation.lastError?.code && Object.hasOwn(INTEGRATION_ERRORS, observation.lastError.code) ? {
        operation: observation.lastError.operation, code: observation.lastError.code, at: observation.lastError.at,
        message: INTEGRATION_ERRORS[observation.lastError.code],
      } : null,
    };
  });
}
