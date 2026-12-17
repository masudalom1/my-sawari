// Only fixed labels and explicitly selected primitives reach diagnostic sinks.
// Never spread config/errors: both can contain credentials, URLs and payloads.
export function redisFailureReason(error) {
  if (["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error?.code)) return "client_dependency";
  if (error?.code === "REDIS_CIRCUIT_OPEN") return "circuit_open";
  if (error?.code === "REDIS_NOT_READY" || ["ClientOfflineError", "ClientClosedError"].includes(error?.name)) return "not_ready";
  if (["REDIS_TIMEOUT", "ETIMEDOUT"].includes(error?.code) ||
    ["TimeoutError", "ConnectionTimeoutError", "SocketTimeoutError", "TimeoutReadError", "AbortError"].includes(error?.name)) return "timeout";
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"].includes(error?.code)) return "dns";
  if (["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"].includes(error?.code) ||
    error?.name === "SocketClosedUnexpectedlyError") return "network";
  if (["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"].includes(error?.code) ||
    (typeof error?.code === "string" && /^(ERR_TLS_|ERR_SSL_)/.test(error.code))) return "tls";
  const message = typeof error?.message === "string" ? error.message : "";
  if (["WRONGPASS", "NOAUTH"].includes(error?.code) || /^(WRONGPASS|NOAUTH)\b/i.test(message)) return "authentication";
  if (error?.code === "NOPERM" || /^NOPERM\b/i.test(message)) return "permission";
  return "unknown";
}

const phases = new Set(["client_init", "connect", "recovery_epoch", "ready", "socket", "command"]);
const reasons = new Set(["client_dependency", "timeout", "dns", "network", "tls", "authentication", "permission", "not_ready", "circuit_open", "unknown"]);
const labels = {
  client_dependency: "Redis client dependency unavailable; restore backend dependencies",
  dns: "DNS resolution failure", network: "Network connection failure", tls: "TLS failure",
  authentication: "Authentication failure", permission: "Redis command permission failure",
  not_ready: "Redis not ready", circuit_open: "Circuit breaker open", unknown: "Unclassified Redis failure",
};
const lifecycle = {
  connecting: "[redis] Connecting...",
  ready: "[redis] Connection ready",
  enabled: "[cache] Redis distributed cache enabled",
};
const numeric = (target, key, value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) target[key] = value;
};

export function createRedisDiagnostics({ info = (...args) => console.info(...args),
  warn = (...args) => console.warn(...args), now = Date.now } = {}) {
  // Three fixed event slots, not a request/key/error-message keyed map.
  const lastInfo = new Map();
  const emit = (sink, message, details) => {
    try { details === undefined ? sink(message) : sink(message, details); }
    catch { /* A diagnostic sink must never affect cache fallback or recovery. */ }
  };
  return {
    configuration(config) {
      let tls = false;
      try { tls = config.validUrl === true && new URL(config.url).protocol === "rediss:"; } catch { /* invalid configuration */ }
      const details = { enabled: config.enabled === true, configured: config.validUrl === true, tls };
      numeric(details, "connectTimeoutMs", config.connectTimeoutMs);
      numeric(details, "commandTimeoutMs", config.commandTimeoutMs);
      emit(info, "[redis] Configuration loaded", details);
      if (!config.enabled) emit(info, "[cache] Redis distributed cache disabled");
      else if (!config.validUrl) {
        const missing = typeof config.url !== "string" || !config.url.trim();
        emit(warn, missing ? "[redis] Missing configuration; using memory cache and MongoDB" :
          "[redis] Invalid configuration; using memory cache and MongoDB", {
          reason: missing ? "missing_configuration" : "invalid_configuration",
        });
      }
    },
    lifecycle(event) {
      if (!Object.hasOwn(lifecycle, event)) return;
      const clock = now();
      if (clock - (lastInfo.get(event) ?? -Infinity) < 60_000) return;
      lastInfo.set(event, clock);
      emit(info, lifecycle[event]);
    },
    failure(failure) {
      const phase = phases.has(failure.phase) ? failure.phase : "unknown";
      const reason = reasons.has(failure.reason) ? failure.reason : "unknown";
      const details = { phase, reason };
      if (["error", "end", "eval", "set"].includes(failure.operation)) details.operation = failure.operation;
      for (const key of ["timeoutMs", "elapsedMs"]) numeric(details, key, failure[key]);
      const label = reason === "timeout" ? phase === "connect" ? "Connection timeout" :
        phase === "client_init" ? "Client initialization timeout" :
          phase === "recovery_epoch" ? "Recovery epoch command timeout" :
            phase === "command" ? "Command timeout" : phase === "socket" ? "Socket timeout" : "Redis operation timeout" : labels[reason];
      emit(warn, `[redis] ${label}; using cache fallback`, details);
      const circuit = {};
      numeric(circuit, "retryInMs", failure.retryInMs);
      emit(warn, "[redis] Circuit breaker open", circuit);
    },
  };
}

export const redisDiagnostics = createRedisDiagnostics();
