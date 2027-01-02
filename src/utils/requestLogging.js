function requestPath(req) {
  return String(req.originalUrl || req.url || req.path || "").split("?")[0];
}

export function isMembershipRequest(req) {
  return /^\/api\/v1\/memberships(?:\/|$)/i.test(requestPath(req));
}

export function isLeadManagementRequest(req) {
  return /^\/api\/v1\/leads\/manage(?:\/|$)/i.test(requestPath(req));
}

export function isLeadConversationRequest(req) {
  return /^\/api\/v1\/leads\/manage\/conversations(?:\/|$)/i.test(requestPath(req));
}

export function isExpenseRequest(req) {
  return /^\/api\/v1\/expenses(?:\/|$)/i.test(requestPath(req));
}

export function isHrRequest(req) {
  return /^\/api\/v1\/(hr|employees|attendance|payroll|payroll-settings|advances|employee-adjustments)(?:\/|$)/i.test(requestPath(req));
}

export function isReturnTrackingRequest(req) {
  return req.query?.view === "tracking" && /^\/api\/v1\/vehicle-return\/(dashboard|details\/[^/]+)\/?$/i.test(requestPath(req));
}

export function isHandoverTrackingRequest(req) {
  return req.query?.view === "tracking" && /^\/api\/v1\/handover\/(list|single\/[^/]+|rentals\/(?:edit\/)?[^/]+(?:\/quote|\/operations\/[^/]+)?)\/?$/i.test(requestPath(req)) ||
    (req.query?.view === "tracking" && req.query?.module === "activeRentals" || req.query?.handoverId !== undefined) && /^\/api\/v1\/vehicles\/available\/?$/i.test(requestPath(req));
}

export function safeRequestLogPath(req) {
  const path = requestPath(req);
  if (/^\/api\/v1\/bookings\/customers(?:\/|$)/i.test(path)) {
    return /\/customers\/search\/?$/i.test(path) ? "/api/v1/bookings/customers/search" : "/api/v1/bookings/customers/:source/:id";
  }
  if (/^\/api\/v1\/leads\/integrations\/webhooks(?:\/|$)/i.test(path)) return "/api/v1/leads/integrations/webhooks/:provider";
  if (isLeadManagementRequest(req)) {
    const suffix = path.replace(/^\/api\/v1\/leads\/manage\/?/i, "").replace(/\/$/, "").toLowerCase();
    if (!suffix || ["stats", "options", "sales-executives", "ingest"].includes(suffix)) return `/api/v1/leads/manage${suffix ? "/" + suffix : ""}`;
    if (isLeadConversationRequest(req)) {
      const action = /\/(messages|files|templates|read|archive|file|retry)$/.exec(suffix)?.[1];
      return `/api/v1/leads/manage/conversations${suffix === "conversations" ? "" : suffix === "conversations/providers" ? "/providers" : `/:id${action ? "/" + action : ""}`}`;
    }
    const action = /^[^/]+\/(followups|contacted|activity)$/.exec(suffix)?.[1];
    return `/api/v1/leads/manage/:id${action ? "/" + action : ""}`;
  }
  if (/^\/api\/v1\/leads\/check(?:\/|$)/i.test(path)) return "/api/v1/leads/check/:phone";
  if (/^\/api\/v1\/employees(?:\/|$)/i.test(path)) return "/api/v1/employees/:resource";
  if (/^\/api\/v1\/attendance(?:\/|$)/i.test(path)) return "/api/v1/attendance/:resource";
  if (isHrRequest(req)) return /\/hr\/context\/?$/i.test(path) ? "/api/v1/hr/context" : "/api/v1/hr/:resource";
  if ((req.query?.module === "activeRentals" || req.query?.handoverId !== undefined) && /^\/api\/v1\/vehicles\/available\/?$/i.test(path)) return "/api/v1/vehicles/available";
  if (isHandoverTrackingRequest(req)) return /\/rentals\//i.test(path) ? "/api/v1/handover/rentals/:id" : /\/single\//i.test(path) ? "/api/v1/handover/single/:id" : "/api/v1/handover/list";
  if (isReturnTrackingRequest(req)) return /\/details\//i.test(path) ? "/api/v1/vehicle-return/details/:handoverId" : "/api/v1/vehicle-return/dashboard";
  if (isExpenseRequest(req)) {
    const suffix = path.replace(/^\/api\/v1\/expenses\/?/i, "").replace(/\/$/, "").toLowerCase();
    return !suffix ? "/api/v1/expenses" : ["meta", "summary", "my", "my/payout", "categories", "wallet/me", "wallet/me/transactions", "vehicles"].includes(suffix) ? `/api/v1/expenses/${suffix}` : "/api/v1/expenses/:id";
  }
  if (!isMembershipRequest(req)) return path;
  const suffix = path.replace(/^\/api\/v1\/memberships\/?/i, "").replace(/\/$/, "").toLowerCase();
  if (!suffix) return "/api/v1/memberships";
  if (["summary", "export", "check", "discount", "customer-lookup"].includes(suffix)) return `/api/v1/memberships/${suffix}`;
  if (/^[^/]+\/(bookings|revoke)$/.test(suffix)) return `/api/v1/memberships/:id/${suffix.split("/")[1]}`;
  return "/api/v1/memberships/:id";
}

export function trustedBrowserOrigin(origin) {
  // Native/server clients do not send Origin. Browser credentials are limited
  // to configured CLIENT_URL origins, including refresh-token requests.
  if (origin === undefined) return true;
  if (typeof origin !== "string" || origin === "null") return false;
  const configured = String(process.env.CLIENT_URL || "").split(",");
  return configured.some((value) => {
    try {
      const cleaned = value.trim().replace(/^["']|["']$/g, "");
      if (!cleaned) return false;
      const url = new URL(cleaned);
      return ["http:", "https:"].includes(url.protocol) && url.origin === origin;
    } catch { return false; }
  });
}
