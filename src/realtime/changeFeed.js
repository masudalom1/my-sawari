// Real-time change notifications for the web dashboards.
//
// Detects data changes and tells connected browsers over Socket.IO, so the
// home dashboard no longer has to poll every 30 s. Events carry no data, only
// which kinds of records changed ({ topics: ["bookings", ...] }); the browser
// then re-fetches through the existing HTTP endpoints, so every response,
// rule and permission stays exactly as before.
//
// Change detection, in order of preference:
//   1. MongoDB change stream (replica sets / Atlas). Sees writes made by ANY
//      backend instance, e.g. the mobile app hitting production while this
//      server runs locally.
//   2. Fallback (standalone MongoDB, or while the stream is reconnecting):
//      every successful write request handled by THIS server.
//
// Why here and not in each controller: change-stream events exist only for
// committed writes. A failed write or an aborted transaction (lead.controller
// uses transactions) produces no event, and a transaction's writes are seen
// only after its commit, when readers can already see them. One place also
// covers every mutation path, including writes from other instances.
//
// Exception: a newly created lead is sent as a list row, only to users who may
// read it over REST (see leadEvents.js), so open lists need no re-fetch.
//
// Delivery: authenticated sockets in their server-assigned company room.
//
// The same signal invalidates the response cache (see responseCache.js).

import mongoose from "mongoose";
import { Server } from "socket.io";
import { getRedisReadCache } from "./redisReadCache.js";
import { LEAD_EVENT_COLLECTION } from "../integrations/event-indexes.js";
import { ACTIVITY_COLLECTION, CONVERSATION_COLLECTION, MESSAGE_COLLECTION } from "../integrations/conversation-indexes.js";
import { trustedBrowserOrigin } from "../utils/requestLogging.js";
import { announceActivity, announceLead, announceLeadChange, announceThread, announceTimeline, clearLeadAudience, notifyLeadReaders, startLeadEvents, stopLeadEvents } from "./leadEvents.js";
import {
  DASHBOARD_ROOM,
  applyRooms,
  authenticateSocket,
  clearSocketTimers,
  companyIdForUser,
  revalidateSockets,
  scheduleTokenExpiry,
} from "./socketAuth.js";

// collection name -> topic sent to the browser
const TOPIC_BY_COLLECTION = {
  vercelLeads: "leads",
  employees: "employees",
  employeeAttendance: "attendance",
  employeeAttendanceRevisions: "attendance",
  employeeSalaryStructures: "compensation",
  employeeAdvances: "advances",
  employeeAdjustments: "payrollAdjustments",
  employeePayrolls: "payroll",
  employeePayments: "employeePayments",
  employeePayrollSettings: "payrollSettings",
  employeeAuditLogs: "employeeAudit",
  employeeStatutoryAssessments: "payroll",
  bookings: "bookings",
  handovers: "handovers",
  vehicles: "vehicles",
  vehicleowners: "vehicleOwners",
  maintenances: "maintenances",
  paymenthistories: "payments",
  vehiclereturns: "returns",
  extend_booking: "extensions",
  servicetasks: "serviceTasks",
  refunds: "refunds",
  referralqrs: "qrCodes",
  qrtemplates: "qrTemplates",
  // Shared with the customer app and Operation App; not company-scoped, so
  // changes reach every dashboard (the event carries no membership data).
  memberships: "memberships",
  customers: "memberships",
  // Server-side only (never sent to browsers): names in cached lists
  // ("created by") and re-checking connected accounts.
  users: "users",
  rolepermissions: "permissions",
  // No direct company field: publish only a data-free invalidation globally.
  // Historical ownership is enforced by the existing HTTP read endpoints.
  expenses: "expenses",
  expensecategories: "expenses",
  wallets: "expenses",
  wallettransactions: "expenses",
};
const HR_COLLECTIONS = new Set([
  "employees",
  "employeeAttendance",
  "employeeAttendanceRevisions",
  "employeeSalaryStructures",
  "employeeAdvances",
  "employeeAdjustments",
  "employeePayrolls",
  "employeePayments",
  "employeePayrollSettings",
  "employeeAuditLogs",
  "employeeStatutoryAssessments",
]);
const HR_TOPICS = [
  "employees",
  "attendance",
  "compensation",
  "advances",
  "payrollAdjustments",
  "payroll",
  "employeePayments",
  "payrollSettings",
  "employeeAudit",
  "hrContext",
  "hr-employees:shared-v2",
];
const isHrWrite = (url) =>
  /^\/api\/v1\/(?:employees|attendance|advances|employee-adjustments|payroll|payroll-settings)(?:[/?]|$)/.test(
    url,
  );
const ALL_TOPICS = [
  ...new Set(
    Object.entries(TOPIC_BY_COLLECTION)
      .filter(([collection]) => collection !== "rolepermissions")
      .map(([, topic]) => topic),
  ),
];
// Expenses have no company field; scoped API writes signal their own topic.
const RESYNC_TOPICS = [
  ...new Set([...ALL_TOPICS, ...HR_TOPICS, "expenses", "permissions"]),
];
const BROWSER_RESYNC_TOPICS = RESYNC_TOPICS.filter(
  (topic) => topic !== "permissions",
);
const SERVER_ONLY_TOPICS = new Set(["users", "hr-employees:shared-v2"]);
const PERMISSION_USER_FIELDS = new Set([
  "accountStatus",
  "businessName",
  "deletedAt",
  "permissionOverrides",
  "role",
]);

// Write requests that only touch accounts (login, roles, ...)
const ACCOUNT_WRITE_PREFIXES = ["/api/v1/auth"];

import {
  clearTenantResolutionCache,
  resolveRootCompanyId,
} from "./tenantResolution.js";
const EMIT_DEBOUNCE_MS = 50; // bursts of writes (one handover = several) -> one event
const EMIT_MAX_WAIT_MS = 250;
// Bulk imports write leads for minutes. The first change is announced at once,
// later ones share a notice so browsers can finish reading between them.
const LEAD_EMIT_INTERVAL_MS = 2_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

let io = null;
let mode = "off"; // "off" | "changeStream" | "requests"
let generation = 0;
let stream = null;
let stopped = false;
let retryMs = RETRY_MIN_MS;
const seqByCompany = new Map();

const invalidationListeners = new Set();
const changeEventListeners = new Set();
const writeCommittedListeners = new Set();

const pendingTopicsByCompany = new Map();
const pendingGlobalTopics = new Set();
let debounceTimer = null;
let maxWaitTimer = null;
const lastLeadEmitAt = new Map();
const leadTimers = new Map(); // company -> its one trailing lead notice
let supervisorPromise = null;
let retryTimer = null;
let wakeRetry = null;
let beginWhenOpen = null;
const sessionChecks = new Set();
let healthTimer = null, lastStreamResponseAt = 0, resumeToken = null, reportedHealth = null;
const STREAM_STALE_MS = 15000;

// ---------- Public state ----------

// Bumped on every detected change; cached data from an older generation is stale.
export const getGeneration = () => generation;
export const getSequenceForCompany = (companyId) =>
  seqByCompany.get(String(companyId)) || 0;

// Caching is only safe while every write (from every instance) is seen.
export const isChangeStreamActive = () => mode === "changeStream" && mongoose.connection.readyState === 1 &&
  Boolean(stream && !stream.closed && Date.now() - lastStreamResponseAt < STREAM_STALE_MS);

function reportStreamHealth() {
  const reliable = isChangeStreamActive();
  if (reportedHealth === reliable) return;
  reportedHealth = reliable;
  for (const socket of io?.sockets.sockets.values() || []) if (socket.data.companyId)
    socket.emit("realtime:health", { reliable });
}

export const onInvalidate = (fn) => {
  invalidationListeners.add(fn);
  return () => invalidationListeners.delete(fn);
};

export const onChangeEvent = (fn) => {
  changeEventListeners.add(fn);
  return () => changeEventListeners.delete(fn);
};

export const onWriteCommitted = (fn) => {
  writeCommittedListeners.add(fn);
  return () => writeCommittedListeners.delete(fn);
};

// ---------- Change handling ----------

function flushEmit() {
  clearTimeout(debounceTimer);
  clearTimeout(maxWaitTimer);
  debounceTimer = null;
  maxWaitTimer = null;

  const pendingByCompany = new Map(pendingTopicsByCompany);
  pendingTopicsByCompany.clear();
  const globalTopics = new Set(pendingGlobalTopics);
  pendingGlobalTopics.clear();
  if ((!pendingByCompany.size && !globalTopics.size) || !io) return;

  const hasUserChanges =
    globalTopics.has("users") ||
    [...pendingByCompany.values()].some((topics) => topics.has("users"));
  if (hasUserChanges) {
    const check = revalidateSockets(io).catch((err) =>
      console.error("[realtime] session re-check failed:", err.message),
    );
    sessionChecks.add(check);
    check.finally(() => sessionChecks.delete(check));
  }

  const companyIds = new Set(pendingByCompany.keys());
  if (globalTopics.size) {
    for (const socket of io.of("/").sockets.values()) {
      if (socket.data.companyId) companyIds.add(String(socket.data.companyId));
    }
  }

  for (const companyId of companyIds) {
    const topics = new Set([
      ...globalTopics,
      ...(pendingByCompany.get(companyId) || []),
    ]);
    if (topics.has("leads")) {
      const wait = LEAD_EMIT_INTERVAL_MS - (Date.now() - (lastLeadEmitAt.get(companyId) || 0));
      if (wait > 0) {
        topics.delete("leads");
        // Rejoin the normal debounce, so other topics keep their own coalescing.
        if (!leadTimers.has(companyId)) leadTimers.set(companyId, setTimeout(() => {
          leadTimers.delete(companyId);
          scheduleEmit(["leads"], companyId);
        }, wait));
      } else lastLeadEmitAt.set(companyId, Date.now());
    }
    const publicTopics = [...topics].filter(
      (topic) => !SERVER_ONLY_TOPICS.has(topic),
    );
    if (!publicTopics.length) continue;

    const seq = getSequenceForCompany(companyId) + 1;
    seqByCompany.set(companyId, seq);
    console.log(`[realtime] changed #${seq}: ${publicTopics.join(", ")}`);
    io.to(`${DASHBOARD_ROOM}:${companyId}`).emit("dashboard:changed", {
      companyId,
      topics: publicTopics,
      seq,
      at: new Date().toISOString(),
    });
  }
}

function scheduleEmit(topics, companyId) {
  const target = companyId ? String(companyId) : null;
  const destination = target
    ? pendingTopicsByCompany.get(target) || new Set()
    : pendingGlobalTopics;
  for (const topic of topics) destination.add(topic);
  if (target) pendingTopicsByCompany.set(target, destination);
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushEmit, EMIT_DEBOUNCE_MS);
  if (!maxWaitTimer) maxWaitTimer = setTimeout(flushEmit, EMIT_MAX_WAIT_MS);
}

// `topics` names what changed; undefined means "anything may have changed"
// (stream lost or restarted). Listeners that cache only some kinds of data
// (realtime/authCache.js) use it to keep unrelated entries.
function invalidate(topics, meta) {
  generation += 1;
  // Employees decide who is in a manager's team.
  if (!topics || topics.some((topic) => ["users", "permissions", "hr-employees:shared-v2"].includes(topic))) clearLeadAudience();
  if (
    !topics ||
    topics.some(
      (topic) =>
        HR_TOPICS.includes(topic) || ["users", "permissions"].includes(topic),
    )
  ) {
    void getRedisReadCache()
      ?.invalidate(["hr-employees:shared-v2"])
      .catch(() => {});
  }
  for (const fn of invalidationListeners) {
    try {
      fn(topics, meta);
    } catch (err) {
      console.error("[realtime] invalidate listener error:", err);
    }
  }
}

// Something changed: drop cached data now, tell browsers shortly.
export function markChanged(topics = ALL_TOPICS, companyId = null, meta) {
  invalidate(topics, meta);
  scheduleEmit(topics, companyId);
}

// Like markChanged(["leads"]), but reaches every reader of the owner's leads,
// also those in other company rooms.
export function markLeadsChanged(ownerId) {
  invalidate(["leads"]);
  return notifyLeadReaders(ownerId);
}

// A role policy belongs to a business, whose accounts can be in different company
// rooms. Everyone affected must re-check access, not only the Admin's own room.
function announceAccess(businessName, role = null) {
  if (!io || !businessName) return;
  const rooms = new Set();
  for (const { data } of io.of("/").sockets.values())
    if (data.companyId && data.businessName === businessName && (!role || data.role === role)) rooms.add(data.companyId);
  for (const companyId of rooms) scheduleEmit(["permissions"], companyId);
}

// ---------- Write-request tracking ----------
// Always invalidates the cache around writes handled here (so the client that
// made the change reads its own write immediately, without waiting for the
// change stream). Browser events normally come from that stream; expense API
// writes also signal their authenticated room because they have no company field.
// Failed requests (4xx/5xx) never produce an event.
export function topicsForWriteRequest(originalUrl) {
  if (isHrWrite(originalUrl)) return HR_TOPICS;
  if (/^\/api\/v1\/leads\/(?:manage|integrations)(?:[/?]|$)/.test(originalUrl)) return ["leads"];
  // These guarded confirmations update only PaymentHistory. Do not refresh
  // every operational catalog/form after recording one collection.
  if (
    /^\/api\/v1\/dashboard\/payments-history\/(?:cash\/[^/?]+\/collect|upi\/[^/?]+\/verify)\/?(?:[?]|$)/.test(
      originalUrl,
    )
  )
    return ["payments"];
  if (/^\/api\/v1\/expenses(?:[/?]|$)/.test(originalUrl)) return ["expenses"];
  if (/^\/api\/v1\/vehicle-owners(?:[/?]|$)/.test(originalUrl)) return ["vehicleOwners"];
  if (/^\/api\/v1\/vehicles(?:[/?]|$)/.test(originalUrl))
    return ["vehicles", "maintenances", "bookings", "handovers", "returns"];
  if (/^\/api\/v1\/dashboard\/maintenance(?:[/?]|$)/.test(originalUrl))
    return ["maintenances", "vehicles"];
  if (/^\/api\/v1\/memberships(?:[/?]|$)/.test(originalUrl))
    return ["memberships", "payments"];
  if (/^\/api\/v1\/(?:bookings|leads)(?:[/?]|$)/.test(originalUrl))
    return [
      "bookings",
      "handovers",
      "returns",
      "vehicles",
      "payments",
      "refunds",
      "memberships",
    ];
  if (/^\/api\/v1\/(?:handover|vehicle-return)(?:[/?]|$)/.test(originalUrl))
    return [
      "bookings",
      "handovers",
      "returns",
      "vehicles",
      "payments",
      "refunds",
    ];
  if (/^\/api\/v1\/refund-requests(?:[/?]|$)/.test(originalUrl))
    return [
      "refunds",
      "payments",
      "bookings",
      "handovers",
      "returns",
      "vehicles",
    ];
  if (/^\/api\/v1\/qr\/templates(?:[/?]|$)/.test(originalUrl))
    return ["qrTemplates"];
  if (/^\/api\/v1\/qr(?:[/?]|$)/.test(originalUrl)) return ["qrCodes"];
  if (
    /^\/api\/v1\/(?:dashboard\/payments|payments)(?:[/?]|$)/.test(originalUrl)
  )
    return ["payments"];
  // Approval's committed controller/stream events name changed dependencies;
  // a rejection must not evict an unchanged vehicle catalog.
  if (/^\/api\/v1\/extend-booking(?:[/?]|$)/.test(originalUrl))
    return ["extensions"];
  if (/^\/api\/v1\/service(?:[/?]|$)/.test(originalUrl))
    return ["serviceTasks"];
  const isAccountWrite = ACCOUNT_WRITE_PREFIXES.some((p) =>
    originalUrl.startsWith(p),
  );
  const isPermissionWrite =
    /^\/api\/v1\/auth\/roles\/[^/?]+\/permissions(?:[/?]|$)/.test(
      originalUrl,
    ) ||
    /^\/api\/v1\/auth\/employees\/[^/?]+(?:\/(?:role|permissions|status))?(?:[/?]|$)/.test(
      originalUrl,
    );
  // Login/token/password and permission-only changes do not change the names
  // displayed in financial reports. Keep authentication invalidation, without
  // evicting every booking snapshot during ordinary account activity.
  const changesDirectory =
    /^\/api\/v1\/auth\/(?:register|employees(?:\/[^/?]+(?:\/(?:role|status))?)?)\/?(?:[?]|$)/.test(
      originalUrl,
    );
  return isAccountWrite
    ? [
        "users",
        ...(changesDirectory ? ["staff"] : []),
        ...(isPermissionWrite ? ["permissions"] : []),
      ]
    : ALL_TOPICS;
}

export function trackWriteRequests(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const requestPath = String(req.originalUrl).split("?")[0];
  if (
    req.method === "POST" &&
    /^\/api\/v1\/auth\/refresh(?:-token)?\/?$/i.test(requestPath)
  )
    return next();
  // Rental quotes are authenticated reads carried by POST. They must not
  // invalidate caches or announce a rental/payment change on every keystroke.
  if (
    req.method === "POST" &&
    /^\/api\/v1\/handover\/rentals\/[^/]+\/quote\/?$/i.test(requestPath)
  )
    return next();
  // Conversations send their own events and change no lead.
  if (/^\/api\/v1\/leads\/manage\/conversations(?:\/|$)/i.test(requestPath)) return next();
  // Read markers are personal; no lead changes.
  if (req.method === "POST" && /^\/api\/v1\/leads\/manage\/notifications\/read\/?$/i.test(requestPath)) return next();
  const startedAt = Date.now();
  const topics = topicsForWriteRequest(req.originalUrl);
  invalidate(topics, {
    source: "request",
    phase: "start",
    originalUrl: req.originalUrl,
    method: req.method,
    startedAt,
  });
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    const commitMeta = { source: "request", phase: "commit", originalUrl: req.originalUrl, method: req.method, startedAt };
    // Shared HR invalidations contain topic names only. Every subsequent read
    // authenticates and checks its own existing RBAC permissions.
    if (isHrWrite(req.originalUrl)) {
      markChanged(HR_TOPICS);
      return;
    }
    // Expense ownership uses audited User relationships, not a document company
    // field, so its successful API writes signal the existing authenticated room
    // even while the stream watches other collections. No payout data is emitted.
    if (isChangeStreamActive() && !topics.includes("expenses"))
      invalidate(topics, commitMeta);
    else {
      markChanged(topics, companyIdForUser(req.user), commitMeta);
      if (topics.includes("permissions")) announceAccess(req.user?.businessName);
      if (topics.includes("leads") && req.user) void notifyLeadReaders(req.user._id);
    }
  });
  next();
}

// ---------- Change stream ----------

const STRUCTURAL_EVENTS = ["drop", "rename", "dropDatabase", "invalidate"];

export function topicsFor(change) {
  if (HR_COLLECTIONS.has(change?.ns?.coll)) return HR_TOPICS;
  const topic = TOPIC_BY_COLLECTION[change?.ns?.coll];
  if (topic === "users") {
    if (change.operationType !== "update")
      return [
        "users",
        "permissions",
        "staff",
        ...(change.operationType === "insert" ? [] : ["memberships"]),
      ];
    const updatedFields = change.updateDescription?.updatedFields || {};
    const changedFields = [
      ...(Array.isArray(updatedFields)
        ? updatedFields
        : Object.keys(updatedFields)),
      ...(change.updateDescription?.removedFields || []),
    ];
    const changesAccess = changedFields.some((field) =>
      PERMISSION_USER_FIELDS.has(field.split(".")[0]),
    );
    const changesCreator = changedFields.some((field) =>
      [
        "fullName",
        "name",
        "username",
        "role",
        "accountStatus",
        "deletedAt",
      ].includes(field.split(".")[0]),
    );
    return [
      "users",
      ...(changesAccess ? ["permissions"] : []),
      ...(changesCreator ? ["staff", "memberships"] : []),
    ];
  }
  if (topic) return [topic];
  return STRUCTURAL_EVENTS.includes(change?.operationType) ? ALL_TOPICS : [];
}

function companyIdFromDocument(collection, document) {
  if (!document) return null;
  if (collection === "users") return companyIdForUser(document);
  if (collection === "rolepermissions") return null;
  const companyId = document.company?._id || document.company;
  return companyId ? String(companyId) : null;
}

async function companyIdForChange(change) {
  const collection = change?.ns?.coll;
  let document = change?.fullDocument || change?.fullDocumentBeforeChange;
  if (!document && change?.documentKey?._id && collection) {
    document = await mongoose.connection.db
      .collection(collection)
      .findOne(
        { _id: change.documentKey._id },
        { projection: { company: 1, createdBy: 1, updatedBy: 1, vehicle: 1 } },
      );
  }
  const directCompany = companyIdFromDocument(collection, document);
  if (directCompany) return directCompany;

  if (collection === "maintenances" && document?.vehicle) {
    const vehicle = await mongoose.connection.db
      .collection("vehicles")
      .findOne(
        { _id: document.vehicle?._id || document.vehicle },
        { projection: { company: 1 } },
      );
    return companyIdFromDocument("vehicles", vehicle);
  }

  if (collection === "rolepermissions" && document?.updatedBy) {
    const user = await mongoose.connection.db
      .collection("users")
      .findOne(
        { _id: document.updatedBy },
        { projection: { _id: 1, company: 1, createdBy: 1 } },
      );
    return companyIdForUser(user);
  }

  return null;
}

async function runChangeStream() {
  const db = mongoose.connection.db;
  const pipeline = [
    { $match: { $or: [
      { "ns.coll": { $in: Object.keys(TOPIC_BY_COLLECTION) } },
      { "ns.coll": LEAD_EVENT_COLLECTION, operationType: "insert", "fullDocument.kind": "event" },
      { "ns.coll": { $in: [CONVERSATION_COLLECTION, MESSAGE_COLLECTION] }, operationType: { $in: ["insert", "update", "replace"] } },
      { "ns.coll": ACTIVITY_COLLECTION, operationType: "insert" },
    ] } },
    // Project only tenant-routing references and changed field names. Record
    // contents and customer/payment data are never sent to browsers, except
    // new leads, which leadEvents.js checks against each reader's access.
    {
      $project: {
        ns: 1,
        operationType: 1,
        documentKey: 1,
        "updateDescription.updatedFields": {
          $map: {
            input: {
              $objectToArray: {
                $ifNull: ["$updateDescription.updatedFields", {}],
              },
            },
            as: "field",
            in: "$$field.k",
          },
        },
        "updateDescription.removedFields": 1,
        lead: {
          $cond: [
            { $and: [{ $eq: ["$ns.coll", "vercelLeads"] }, { $eq: ["$operationType", "insert"] }] },
            "$fullDocument",
            "$$REMOVE",
          ],
        },
        activity: { $cond: [{ $eq: ["$ns.coll", LEAD_EVENT_COLLECTION] }, "$fullDocument", "$$REMOVE"] },
        "fullDocument.conversation": 1,
        "fullDocument.historical": 1,
        "fullDocument.lead": 1,
        "fullDocument.company": 1,
        "fullDocument.createdBy": 1,
        "fullDocument.updatedBy": 1,
        "fullDocument.businessName": 1,
        "fullDocument.role": 1,
        "fullDocument._id": 1,
        "fullDocument.vehicle": 1,
        "fullDocumentBeforeChange.company": 1,
        "fullDocumentBeforeChange.createdBy": 1,
        "fullDocumentBeforeChange.updatedBy": 1,
        "fullDocumentBeforeChange.businessName": 1,
        "fullDocumentBeforeChange._id": 1,
        "fullDocumentBeforeChange.vehicle": 1,
      },
    },
  ];

  // First round-trip: throws right away on a standalone server. Fall back
  // cleanly if a deployment does not support fullDocumentBeforeChange.
  let first;
  try {
    stream = db.watch(pipeline, {
      fullDocument: "updateLookup",
      fullDocumentBeforeChange: "whenAvailable",
      maxAwaitTimeMS: 1000,
      ...(resumeToken ? { resumeAfter: resumeToken } : {}),
    });
    first = await stream.tryNext();
  } catch (err) {
    if (
      !/fullDocumentBeforeChange|pre-image|unrecognized field/i.test(
        String(err?.message || ""),
      )
    ) {
      throw err;
    }
    try {
      await stream?.close();
    } catch {
      /* ignore */
    }
    stream = db.watch(pipeline, { fullDocument: "updateLookup", maxAwaitTimeMS: 1000, ...(resumeToken ? { resumeAfter: resumeToken } : {}) });
    first = await stream.tryNext();
  }
  if (stopped) return;

  const wasInactive = mode !== "changeStream";
  mode = "changeStream";
  lastStreamResponseAt = Date.now();
  reportStreamHealth();
  retryMs = RETRY_MIN_MS;
  console.log("[realtime] change stream active");
  // Anything written while the stream was down was not seen: refresh all.
  // Server caches (including auth/permission entries) are dropped in full.
  // Browsers are told to re-read data but not that access changed: their
  // "permissions" handler replaces the open page with the access check, and
  // their permission profile already revalidates on its own bounded schedule.
  if (wasInactive) {
    invalidate(RESYNC_TOPICS, { source: "resync" });
    scheduleEmit(BROWSER_RESYNC_TOPICS, null);
  }
  if (first) {
    await publishChange(first);
    resumeToken = first._id;
  }

  // tryNext returns after an empty server batch too. An idle database is healthy;
  // an unresponsive getMore is not. Never mix iterator and data-event consumers.
  while (!stopped && !stream.closed) {
    const change = await stream.tryNext();
    if (stopped) return;
    lastStreamResponseAt = Date.now();
    if (change) await publishChange(change);
    // Advance only after dispatch. Empty post-batch tokens also survive an idle
    // database without replaying an arbitrarily old oplog position.
    resumeToken = change?._id || stream.resumeToken || resumeToken;
  }
}

async function publishChange(change) {
  if (stopped) return;
  // Provider calls and messages only feed notifications; the lead they belong to
  // is announced by its own change.
  if (change?.ns?.coll === LEAD_EVENT_COLLECTION) {
    if (change.activity) announceActivity(change.activity);
    return;
  }
  // WhatsApp conversations: rows are read, checked and sent by leadEvents.js.
  const { businessName, conversation, lead: about } = change?.fullDocument || {};
  if ([CONVERSATION_COLLECTION, MESSAGE_COLLECTION, ACTIVITY_COLLECTION].includes(change?.ns?.coll)) {
    if (!businessName) return;
    if (change.ns.coll === ACTIVITY_COLLECTION) announceTimeline({ businessName, lead: about });
    // Imported history refreshes its stored thread, without replaying old
    // messages as fresh incoming socket events.
    else if (change.ns.coll === MESSAGE_COLLECTION) announceThread(businessName, String(conversation), change.fullDocument.historical === true ? null : String(change.documentKey._id));
    else announceThread(businessName, String(change.documentKey._id));
    return;
  }
  if (HR_COLLECTIONS.has(change?.ns?.coll)) {
    markChanged(HR_TOPICS);
    return;
  }
  if (change?.ns?.coll === "users") clearTenantResolutionCache();
  const topics = topicsFor(change);
  const docId =
    change?.documentKey?._id ??
    change?.fullDocument?._id ??
    change?.fullDocumentBeforeChange?._id;
  const detail = {
    source: "changeStream",
    coll: change?.ns?.coll || null,
    operationType: change?.operationType || null,
    documentId: docId ? String(docId) : null,
    structural: STRUCTURAL_EVENTS.includes(change?.operationType),
    topics,
  };
  for (const fn of changeEventListeners) {
    try {
      fn(detail);
    } catch (err) {
      console.error("[realtime] change listener error:", err);
    }
  }
  const globalPaymentTopic =
    topics.includes("payments") &&
    process.env.PAYMENTS_SCOPE_BY_COMPANY !== "true";
  // Memberships and their customer/creator references are shared across apps.
  // Broadcast only an invalidation; each browser re-fetches through its permissions.
  if (topics.includes("memberships"))
    markChanged(["memberships"], null, detail);
  // Task owners and assignees can be different staff in one business. Mobile
  // writes must invalidate both dashboards; events contain no task records.
  if (topics.includes("serviceTasks"))
    markChanged(["serviceTasks"], null, detail);
  if (topics.includes("expenses")) markChanged(["expenses"], null, detail);
  if (globalPaymentTopic) markChanged(["payments"], null, detail);
  const excludedGlobal = new Set([
    "memberships",
    "serviceTasks",
    "expenses",
    ...(globalPaymentTopic ? ["payments"] : []),
  ]);
  const scopedTopics = topics.filter((topic) => !excludedGlobal.has(topic));
  if (scopedTopics.length) {
    const rawCompanyId = await companyIdForChange(change);
    const companyId = rawCompanyId
      ? (await resolveRootCompanyId(rawCompanyId)) || rawCompanyId
      : null;
    if (stopped) return;
    if (change.ns?.coll === "vercelLeads" && rawCompanyId) {
      // Lead readers can be in other rooms than the lead's owner.
      invalidate(scopedTopics, detail);
      if (change.lead) announceLead(change.lead);
      else {
        void notifyLeadReaders(rawCompanyId);
        announceLeadChange(rawCompanyId, docId);
      }
    } else markChanged(scopedTopics, companyId, detail);
    if (change.ns?.coll === "rolepermissions")
      announceAccess(change.fullDocument?.businessName, change.fullDocument?.role);
  }
}

async function superviseChangeStream() {
  while (!stopped) {
    try {
      await runChangeStream();
      if (stopped) return;
      throw new Error("change stream ended");
    } catch (err) {
      if (stopped) return;
      const wasActive = mode === "changeStream";
      mode = "requests";
      reportStreamHealth();
      // Expired/invalid resume positions need a fresh stream and a REST resync.
      // Other interruptions retain the last dispatched position for failover.
      if ([136, 260, 280, 286].includes(err?.code) || ["ChangeStreamHistoryLost", "InvalidResumeToken", "ChangeStreamFatalError"].includes(err?.codeName)) resumeToken = null;
      invalidate(); // cache can no longer be trusted
      if (wasActive) {
        console.warn("[realtime] change stream lost; recovering committed updates.");
      } else {
        console.warn("[realtime] change stream unavailable; using write-request notifications.");
      }
      try {
        await stream?.close();
      } catch {
        // already closed
      }
      stream = null;
      await new Promise((resolve) => {
        wakeRetry = resolve;
        retryTimer = setTimeout(resolve, retryMs);
        retryTimer.unref();
      });
      retryTimer = null;
      wakeRetry = null;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    }
  }
}

// ---------- Bootstrap ----------

export function startRealtime(httpServer) {
  if (io) return io;
  io = new Server(httpServer, {
    // Reuse REST's configured browser origins for polling and WebSocket
    // upgrades. Native/server clients omit Origin. Every accepted transport
    // must still pass the existing Bearer authentication and role checks.
    cors: { origin: (origin, callback) => callback(null, trustedBrowserOrigin(origin)), credentials: true },
    allowRequest: (request, callback) => callback(null, trustedBrowserOrigin(request.headers.origin)),
  });

  startLeadEvents(io, (companyId) => scheduleEmit(["leads"], companyId));

  io.engine.on("connection_error", (err) => {
    console.warn(`[realtime] transport error: ${err.message}`);
  });

  // Every connection must present a valid token for an active account.
  io.use(authenticateSocket);

  io.on("connection", (socket) => {
    const subscribed = applyRooms(socket);
    scheduleTokenExpiry(socket);
    socket.on("disconnect", () => clearSocketTimers(socket));
    // Rooms remain server-assigned; clients cannot select their audience.
    // `seq` is the last event number; the client resyncs over REST anyway.
    socket.emit("realtime:ready", {
      subscribed,
      companyId: socket.data.companyId,
      seq: getSequenceForCompany(socket.data.companyId),
      reliable: isChangeStreamActive(),
      leadSeq: socket.data.leadSequence || 0,
    });
    // No room selection or customer data. This detects missed thread events on
    // a backgrounded but still connected browser without fetching the inbox.
    socket.on("realtime:check", acknowledge => {
      if (typeof acknowledge !== "function" || !socket.data.companyId) return;
      acknowledge({ companyId: socket.data.companyId, reliable: isChangeStreamActive(),
        seq: getSequenceForCompany(socket.data.companyId), leadSeq: socket.data.leadSequence || 0 });
    });
  });

  mode = "requests";
  stopped = false;
  reportedHealth = null;
  healthTimer = setInterval(() => {
    reportStreamHealth();
    if (mode === "changeStream" && !isChangeStreamActive()) {
      mode = "requests";
      invalidate();
      // Closing an interrupted cursor releases tryNext so the supervisor can
      // reopen it. Same-process committed messages also have a direct notice.
      void stream?.close().catch(() => {});
    }
  }, 2500);
  healthTimer.unref();

  const begin = () => {
    if (stopped) return;
    supervisorPromise = superviseChangeStream().catch((err) =>
      console.error("[realtime] supervisor crashed:", err),
    );
  };
  if (mongoose.connection.readyState === 1) begin();
  else {
    beginWhenOpen = begin;
    mongoose.connection.once("open", begin);
  }

  return io;
}

export function disconnectRealtimeSockets() {
  io?.disconnectSockets(true);
}

export async function stopRealtime() {
  stopped = true;
  mode = "off";
  clearInterval(healthTimer); healthTimer = null;
  lastStreamResponseAt = 0; resumeToken = null; reportedHealth = null;
  invalidate();
  stopLeadEvents();
  clearTimeout(debounceTimer);
  clearTimeout(maxWaitTimer);
  clearTimeout(retryTimer);
  for (const timer of leadTimers.values()) clearTimeout(timer);
  leadTimers.clear();
  lastLeadEmitAt.clear();
  debounceTimer = null;
  maxWaitTimer = null;
  retryTimer = null;
  pendingTopicsByCompany.clear();
  pendingGlobalTopics.clear();
  if (beginWhenOpen) mongoose.connection.off("open", beginWhenOpen);
  beginWhenOpen = null;
  wakeRetry?.();
  wakeRetry = null;
  try {
    await stream?.close();
  } catch {
    // ignore
  }
  await supervisorPromise;
  supervisorPromise = null;
  await Promise.allSettled([...sessionChecks]);
  stream = null;
  // Not io.close(): that would also close the HTTP server, which the caller
  // shuts down itself.
  if (io) {
    io.disconnectSockets(true);
    io.engine.close();
  }
  io = null;
}
