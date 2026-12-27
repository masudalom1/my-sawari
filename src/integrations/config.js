import { normalizeLeadPhone } from "../../shared/leadValidation.mjs";

export const LEAD_PROVIDERS = Object.freeze({
  knowlarity: { source: "knowlarity", prefix: "KNOWLARITY" },
  "knowlarity-new": { source: "knowlarity_new", prefix: "KNOWLARITY_NEW" },
  "whatsapp-business": { source: "whatsapp_business", prefix: "WHATSAPP_BUSINESS" },
  wati: { source: "wati", prefix: "WATI" },
});
const value = (env, name) => typeof env[name] === "string" ? env[name].trim() : "";

// Read lazily: disabled/misconfigured providers cannot prevent app startup.
// This object is server-only. HTTP responses use publicIntegrationConfig instead.
export function leadIntegrationConfig(provider, env = process.env) {
  if (!Object.hasOwn(LEAD_PROVIDERS, provider)) return null;
  const { source, prefix } = LEAD_PROVIDERS[provider];
  const enabled = value(env, `${prefix}_ENABLED`).toLowerCase() === "true";
  const config = { provider, source, enabled, issues: [], userId: value(env, "LEAD_INTEGRATION_USER_ID") };
  if (!enabled) return config;
  const required = name => {
    const result = value(env, name);
    if (!result) config.issues.push({ variable: name, problem: "required" });
    return result;
  };
  if (!/^[a-f\d]{24}$/i.test(config.userId)) config.issues.push({ variable: "LEAD_INTEGRATION_USER_ID", problem: "valid_user_id_required" });
  const phone = name => {
    const raw = required(name), normalized = raw ? normalizeLeadPhone(raw) : null;
    if (raw && !normalized) config.issues.push({ variable: name, problem: "invalid_phone_number" });
    return normalized;
  };
  if (provider === "whatsapp-business") {
    config.appSecret = required("WHATSAPP_APP_SECRET");
    config.verifyToken = required("WHATSAPP_WEBHOOK_VERIFY_TOKEN");
    config.phoneNumberId = required("WHATSAPP_PHONE_NUMBER_ID");
    config.businessAccountId = required("WHATSAPP_BUSINESS_ACCOUNT_ID");
    for (const [name, id] of [["WHATSAPP_PHONE_NUMBER_ID", config.phoneNumberId], ["WHATSAPP_BUSINESS_ACCOUNT_ID", config.businessAccountId]]) if (id && !/^\d+$/.test(id)) config.issues.push({ variable: name, problem: "invalid_id" });
  } else {
    config.webhookSecret = required(`${prefix}_WEBHOOK_SECRET`);
    if (config.webhookSecret && config.webhookSecret.length < 32) config.issues.push({ variable: `${prefix}_WEBHOOK_SECRET`, problem: "minimum_32_characters" });
    config.number = phone(provider === "wati" ? "WATI_PHONE_NUMBER" : `${prefix}_NUMBER`);
  }
  return config;
}

export function publicIntegrationConfig(config, env = process.env) {
  const path = `/api/v1/leads/integrations/webhooks/${config.provider}`;
  let callbackUrl = null;
  try {
    const base = new URL(value(env, "APP_BASE_URL"));
    if (base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash && base.pathname === "/") callbackUrl = new URL(path, base).href;
  } catch { /* Relative callback path remains available without a public origin. */ }
  return { provider: config.provider, source: config.source, enabled: config.enabled,
    state: !config.enabled ? "disabled" : config.issues.length ? "not_configured" : "configured",
    issues: config.issues, callbackPath: path, callbackUrl,
    authentication: config.provider === "whatsapp-business" ? "meta_hmac_sha256" : "receiver_url_token",
    liveConnectionVerified: false };
}

export function isLeadWebhookRequest(req) {
  return /^\/api\/v1\/leads\/integrations\/webhooks(?:\/|$)/i.test(String(req.originalUrl || req.url || "").split("?")[0]);
}
