import mongoose from "mongoose";
import PaymentHistory from "../models/paymentHistory.model.js";
import User from "../models/user.model.js";
import Booking from "../models/booking.model.js";
import ApiError from "../utils/ApiError.js";
import { packedBatches } from "../utils/packedRead.js";
import { cachedValue } from "../realtime/responseCache.js";
import { isChangeStreamActive, onInvalidate } from "../realtime/changeFeed.js";
import {
  classifyPayment,
  normalizePaymentMethod,
  PAYMENT_RECEIPT_TYPES,
  PAYMENT_METHOD_ALIASES,
} from "../../shared/paymentReporting.mjs";
import {
  toDayKey,
  addDayKeys,
  isValidDayKey,
  dayStartIST,
  dayEndIST,
} from "../utils/revenue.utils.js";

export const UPI_CHANNELS = ["phonepe", "gpay", "razorpay"];
const UPI_RECEIPT_TYPES = [...PAYMENT_RECEIPT_TYPES, "membership"];
const TABS = ["today", "yesterday", "pending", "completed", "all"];
const DATE_BASIS = {
  created: "createdAt",
  payment: "paymentDate",
  collected: "collectedDate",
};
const toTimestampMs = (value) => {
  if (!value) return -Infinity;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : -Infinity;
};
const upiScopeKey = (user) => {
  if (process.env.PAYMENTS_SCOPE_BY_COMPANY !== "true") return "global";
  return String(staffId(user?.company ?? user?.createdBy ?? user?._id) || "");
};
const upiLedgerTopics = () =>
  process.env.PAYMENTS_SCOPE_BY_COMPANY === "true"
    ? ["payments", "users", "bookings"]
    : ["payments", "staff"];
const baseDigitalQuery = () => ({
  type: { $in: UPI_RECEIPT_TYPES },
  $and: [digitalPaymentCandidate],
});
const upiDateMatches = (filter, today, yesterday, { includeTab = true } = {}) => {
  const dateRanges = [];
  if (filter.date) {
    dateRanges.push({ $gte: dayStartIST(filter.date), $lte: dayEndIST(filter.date) });
  } else if (filter.month) {
    dateRanges.push({
      $gte: dayStartIST(`${filter.month}-01`),
      $lt: dayStartIST(monthStart(filter.month)),
    });
  }
  if (includeTab && (filter.tab === "today" || filter.tab === "yesterday")) {
    const tabDay = filter.tab === "today" ? today : yesterday;
    dateRanges.push({ $gte: dayStartIST(tabDay), $lte: dayEndIST(tabDay) });
  }
  if (filter.dateType === "created") {
    return dateRanges.map((range) => ({ createdAt: range }));
  }
  if (filter.dateType === "payment") {
    return dateRanges.map((range) => ({
      // Match Operation App payment-date semantics: customPaymentDate -> paymentDate -> createdAt.
      $or: [
        { customPaymentDate: range },
        { customPaymentDate: null, paymentDate: range },
        { customPaymentDate: null, paymentDate: null, createdAt: range },
      ],
    }));
  }
  return [];
};
const monthStart = (month) => {
  const [year, monthNumber] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, monthNumber, 1));
  return next.toISOString().slice(0, 10);
};
const fields =
  "company bookingId customer vehicle amount paymentMethod paymentBreakdown type note transactionId upiLast4 recordedByName createdBy createdAt updatedAt paymentDate customPaymentDate paymentTime collectedAmount collectedPhonePe isCollected isPhonePeCollected collectionHistory lastCollectedAt lastCollectedBy lastCollectedByName source verificationStatus verificationHistory __v";
const viewFields = fields.split(/\s+/).filter((field) => field !== "__v").join(" ");
const fieldProjection = Object.fromEntries(viewFields.split(/\s+/).map((field) => [field, 1]));
// Preserve allocation and verification totals without transferring display snapshots,
// receipt notes or adjustment metadata for every historical summary record.
const summaryFields = "amount type paymentMethod paymentBreakdown collectedAmount collectedPhonePe isCollected isPhonePeCollected createdAt paymentDate customPaymentDate lastCollectedAt source verificationStatus transactionId collectionHistory.channel collectionHistory.amount collectionHistory.collectedBy collectionHistory.collectedAt collectionHistory._id collectionHistory.verification.verifiedBy collectionHistory.verification.verifiedAt verificationHistory._id verificationHistory.channel verificationHistory.amount verificationHistory.verifiedBy verificationHistory.verifiedAt";
const COLLECTION_READ_BATCH_SIZE = 1000;
// A conservative Mongo candidate predicate for the same normalizer used
// below. Include every JS whitespace character, '_' and '-' between letters
// so historical spellings remain eligible. Node still validates every row.
// Mongo uses PCRE, which does not accept JavaScript's \\u escape syntax.
const methodSeparator = "[\\s_\\-\\p{Z}\\x{FEFF}]*";
const digitalMethodPattern = { $regex: `^${methodSeparator}(?:${Object.entries(PAYMENT_METHOD_ALIASES)
  .filter(([, method]) => [...UPI_CHANNELS, "mixed"].includes(method))
  .map(([alias]) => [...alias].join(methodSeparator)).join("|")})${methodSeparator}$`, $options: "i" };
// The saved breakdown can identify a UPI portion even when a historical method
// label is absent or inconsistent. This is only a candidate selection: the
// shared allocation code still validates amounts and channels before use.
const digitalPaymentCandidate = {
  $or: [
    { paymentMethod: digitalMethodPattern },
    ...["phonePe", ...Object.keys(PAYMENT_METHOD_ALIASES)
      .filter(key => UPI_CHANNELS.includes(PAYMENT_METHOD_ALIASES[key]))]
      .map(key => ({ [`paymentBreakdown.${key}`]: { $exists: true, $nin: [null, 0] } })),
  ],
};
// Retain the deployment-owned scope. Only a saved booking belonging to this
// company can authorize a historical receipt with no company of its own.
// Creator names, verification actors and request data cannot establish ownership.
export async function upiScope(user, { candidate = {}, signal } = {}) {
  if (process.env.PAYMENTS_SCOPE_BY_COMPANY !== "true") return {};
  const owner = staffId(user?.company ?? user?.createdBy ?? user?._id);
  if (!owner) throw new ApiError(403, "A valid company scope is required");
  const company = new mongoose.Types.ObjectId(String(owner));
  const ids = [];
  for await (const batch of packedBatches(PaymentHistory, { ...candidate, company: null }, {
    select: "bookingId", batchSize: COLLECTION_READ_BATCH_SIZE, signal,
  })) {
    const bookingIds = [...new Set(batch.map(row => staffId(row.bookingId)).filter(Boolean).map(String))];
    if (!bookingIds.length) continue;
    const bookings = await Booking.find({ company, _id: { $in: bookingIds } })
      .select("_id").setOptions({ signal }).lean();
    const owned = new Set(bookings.map(booking => String(booking._id)));
    for (const row of batch) {
      const bookingId = staffId(row.bookingId);
      if (bookingId && owned.has(String(bookingId).toLowerCase())) ids.push(row._id);
    }
  }
  return ids.length ? { $or: [{ company }, { company: null, _id: { $in: ids } }] } : { company };
}
const paise = (value) => {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))
    value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return null;
  const result = Math.round(value * 100);
  return Number.isSafeInteger(result) && Math.abs(value * 100 - result) < 0.001
    ? result
    : null;
};

// Optional display metadata is never verification evidence.
const optionalText = (value) => typeof value === "string" && value.trim() &&
  !["undefined", "null", "[object object]", "nan", "invalid date"].includes(value.trim().toLowerCase()) ? value.trim() : null;
const optionalScalarText = (value) => typeof value === "number" && Number.isFinite(value) ? String(value) : optionalText(value);
const optionalDate = (value) => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const date = optionalText(value);
  if (!date || /^\d+$/.test(date) || !Number.isFinite(new Date(date).getTime())) return null;
  const day = /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0];
  return day && !isValidDayKey(day) ? null : date;
};
const staffId = (value) => {
  const id = value?._id ?? value;
  return mongoose.isObjectIdOrHexString(id) ? id : null;
};
const optionalReference = (value) => staffId(value) ?? optionalText(value);
const isRecord = (value) => value !== null && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const customerSnapshot = (value) => isRecord(value) ? {
  ...value, fullName: optionalText(value.fullName), mobileNumber: optionalScalarText(value.mobileNumber),
} : null;
const vehicleSnapshot = (value) => isRecord(value) ? {
  ...value, vehicleId: optionalReference(value.vehicleId), vehicleName: optionalText(value.vehicleName),
  vehicleNumber: optionalScalarText(value.vehicleNumber),
} : null;
const creatorSnapshot = (value) => {
  const id = staffId(value);
  if (!id) return null;
  return isRecord(value) ? { _id: id, fullName: optionalText(value.fullName), username: optionalText(value.username) } : id;
};
const optionalAdjustment = (value) => {
  if (!isRecord(value)) return null;
  const method = (raw) => UPI_CHANNELS.includes(normalizePaymentMethod(raw)) ? normalizePaymentMethod(raw) : null;
  const adjustment = {
    methodFrom: method(value.methodFrom), methodTo: method(value.methodTo),
    paymentDateFrom: optionalDate(value.paymentDateFrom), paymentDateTo: optionalDate(value.paymentDateTo),
    paymentTimeFrom: optionalText(value.paymentTimeFrom), paymentTimeTo: optionalText(value.paymentTimeTo),
  };
  return Object.values(adjustment).some(field => field !== null) ? adjustment : null;
};
const optionalUpiReferences = (value) => {
  if (value == null) return null;
  const references = (Array.isArray(value) ? value : [value]).map(optionalScalarText).filter(value => value !== null);
  return Array.isArray(value) || references.length ? references : null;
};

export function parseUpiQuery(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query))
    throw new ApiError(400, "Invalid UPI filters");
  const allowed = ["tab", "method", "month", "date", "dateType", "search", "page", "limit", "section"];
  if (Object.keys(query).some((key) => !allowed.includes(key)))
    throw new ApiError(400, "Unknown UPI filter");
  const result = {
    tab: "all",
    method: "all",
    month: "",
    date: "",
    dateType: "payment",
    search: "",
    page: "1",
    limit: "25",
    section: "all",
    ...query,
  };
  // Keep earlier clients compatible while the UI exposes exactly five tabs.
  if (result.tab === "verified") result.tab = "completed";
  if (
    Object.values(result).some(
      (value) =>
        typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value),
    ) ||
    !TABS.includes(result.tab) ||
    !["all", "mixed", ...UPI_CHANNELS].includes(result.method) ||
    !["created", "payment", "collected"].includes(result.dateType) ||
    result.search.length > 120 ||
    (result.month && !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(result.month)) ||
    (result.date && !isValidDayKey(result.date)) ||
    (result.month &&
      result.date &&
      !result.date.startsWith(`${result.month}-`)) ||
    !/^[1-9]\d{0,5}$/.test(result.page) ||
    !["25", "50", "100", "all"].includes(result.limit) ||
    !["all", "page", "summary"].includes(result.section)
  ) {
    throw new ApiError(400, "Invalid UPI filters or page size");
  }
  return { ...result, search: result.search.trim(), page: Number(result.page) };
}

const verificationDisplay = (row) => {
  const status = row.verified ? "verified" : row.verifiedAmount > 0 && row.remainingAmount > 0 ? "partially_verified" : row.verificationStatus === "failed" ? "failed" : "pending";
  return { ...row, status, displayStatus: status === "verified" ? "Verified" :
    status === "partially_verified" ? "Partially Verified" : status === "failed" ? "Failed" : "Pending" };
};

// An empty legacy subdocument or a display label is collection metadata,
// not a recorded verification. Canonical verification history remains usable
// when its optional historical actor or timestamp is unavailable.
const hasNestedVerification = (entry) => {
  const proof = entry?.verification;
  return proof && typeof proof === "object" && !Array.isArray(proof) &&
    Boolean(staffId(proof.verifiedBy) || optionalDate(proof.verifiedAt));
};

const hasCustomerAppVerifiedSource = (payment) =>
  payment.source === "customer_app" ||
  payment.recordedByName === "Customer App" ||
  (normalizePaymentMethod(payment.paymentMethod) === "razorpay" &&
    /^pay_[A-Za-z0-9]+$/i.test(String(payment.transactionId || "").trim()));

const STALE_SINGLE_CHANNEL_REASONS = new Set([
  "Channel amounts do not equal the payment amount.",
  "Stored payment method conflicts with its breakdown.",
  "Stored method differs from the multiple channels recorded.",
]);

// Align channel sizing with Operation App: single-method UPI receipts use
// payment.amount directly (ignoring stale/mismatched paymentBreakdown), while
// mixed receipts sum the digital breakdown portions.
function upiAllocation(payment) {
  const base = classifyPayment(payment);
  const method = normalizePaymentMethod(payment.paymentMethod);
  if (
    UPI_CHANNELS.includes(method) &&
    base.amountPaise !== null &&
    base.amountPaise > 0
  ) {
    const channels = { cash: 0, phonepe: 0, gpay: 0, razorpay: 0, [method]: base.amountPaise };
    const reviewReasons = base.reviewReasons.filter(
      (reason) => !STALE_SINGLE_CHANNEL_REASONS.has(reason),
    );
    return {
      ...base,
      method,
      channels,
      allocatedPaise: base.amountPaise,
      differencePaise: 0,
      reviewReasons,
      allocationValid: reviewReasons.length === 0,
    };
  }
  return base;
}

const counterCollectedDigitalPaise = (payment, allocation, { canonicalPartial = false } = {}) => {
  const method = normalizePaymentMethod(payment.paymentMethod);
  const digitalTotal = UPI_CHANNELS.reduce((sum, channel) => sum + (allocation.channels[channel] ?? 0), 0);
  if (digitalTotal <= 0) return 0;

  const collectedPhonePe = paise(payment.collectedPhonePe ?? 0) ?? 0;
  const collectedAmount = paise(payment.collectedAmount ?? 0) ?? 0;

  let collected = 0;
  if (method === "mixed") {
    collected = collectedPhonePe > 0
      ? (collectedPhonePe > digitalTotal ? 0 : collectedPhonePe)
      : (payment.isPhonePeCollected === true ? digitalTotal : 0);
  } else if (UPI_CHANNELS.includes(method)) {
    const raw = Math.max(collectedPhonePe, collectedAmount);
    collected = raw > 0
      ? (raw > digitalTotal ? 0 : raw)
      : (payment.isPhonePeCollected === true || payment.isCollected === true ? digitalTotal : 0);
  } else {
    collected = collectedPhonePe > 0
      ? (collectedPhonePe > digitalTotal ? 0 : collectedPhonePe)
      : (payment.isPhonePeCollected === true ? digitalTotal : 0);
  }

  const isGatewayVerified =
    (hasCustomerAppVerifiedSource(payment) && payment.verificationStatus === "verified") ||
    (method === "razorpay" &&
      /^pay_[A-Za-z0-9]+$/i.test(String(payment.transactionId || "").trim()) &&
      !["pending", "rejected", "failed"].includes(payment.verificationStatus));
  if (isGatewayVerified && !canonicalPartial) {
    collected = Math.max(collected, digitalTotal);
  }
  return collected;
};

// Unify Dashboard verificationHistory with Operation App collectionHistory /
// collection counters while ignoring bare schema-default verificationStatus
// values on uncollected Operation App receipts.
function recordedVerifications(payment, allocation) {
  const canonical = Array.isArray(payment.verificationHistory);
  const collectionList = Array.isArray(payment.collectionHistory) ? payment.collectionHistory : [];
  const parseEntry = (entry, fromCanonical) => {
    const channel = normalizePaymentMethod(entry?.channel);
    if (!UPI_CHANNELS.includes(channel)) {
      if (fromCanonical) errors.push("A recorded verification channel is invalid.");
      return null;
    }
    const amount = paise(entry?.amount);
    if (amount === null || amount <= 0) {
      errors.push("A recorded verification amount is invalid.");
      return null;
    }
    const id = optionalReference(entry?._id), key = id?.toString();
    if (key && seen.has(key)) {
      errors.push("A verification event is duplicated.");
      return null;
    }
    if (key) seen.add(key);
    const proof = fromCanonical ? entry : hasNestedVerification(entry) ? entry.verification : null;
    return {
      _id: id,
      channel,
      amount: amount / 100,
      fromCanonical,
      verifiedBy: staffId(fromCanonical ? entry.verifiedBy : proof ? proof.verifiedBy : entry.collectedBy),
      verifiedByName: optionalText(fromCanonical ? entry.verifiedByName : proof ? proof.verifiedByName : entry.collectedByName),
      verifiedAt: optionalDate(fromCanonical ? entry.verifiedAt : proof ? proof.verifiedAt : entry.collectedAt),
      note: optionalText(proof?.note ?? entry.note),
      adjustment: optionalAdjustment(entry.adjustment),
    };
  };

  const events = [], seen = new Set(), errors = [];
  if (payment.verificationHistory != null && !canonical) errors.push("The recorded verification history is invalid.");
  if (canonical) {
    for (const entry of payment.verificationHistory) {
      const event = parseEntry(entry, true);
      if (event) events.push(event);
    }
    const canonicalTotal = events.reduce((sum, event) => sum + paise(event.amount), 0);
    const digitalTotal = UPI_CHANNELS.reduce((sum, ch) => sum + (allocation.channels[ch] ?? 0), 0);
    const canonicalPartial = canonicalTotal > 0 && canonicalTotal < digitalTotal;
    const counterTotal = counterCollectedDigitalPaise(payment, allocation, { canonicalPartial });
    const latestCanonicalMs = events.reduce((max, event) => {
      const ms = event.verifiedAt ? new Date(event.verifiedAt).getTime() : NaN;
      return Number.isFinite(ms) ? Math.max(max, ms) : max;
    }, -Infinity);
    // Only pull Operation App collectionHistory entries added *after* existing
    // canonical audits (or when canonical verificationHistory is empty) so
    // pre-verification collections don't double-count partial audits.
    const extraOpEntries = collectionList.filter((entry) => {
      if (hasNestedVerification(entry)) return false;
      if (events.length === 0) return true;
      if (!Number.isFinite(latestCanonicalMs)) return false;
      const entryMs = entry?.collectedAt ? new Date(entry.collectedAt).getTime() : NaN;
      return Number.isFinite(entryMs) && entryMs > latestCanonicalMs;
    });
    if ((counterTotal > canonicalTotal || events.length === 0) && extraOpEntries.length > 0) {
      for (const entry of extraOpEntries) {
        const event = parseEntry(entry, false);
        if (event) events.push(event);
      }
    }
  } else {
    for (const entry of collectionList) {
      const event = parseEntry(entry, false);
      if (event) events.push(event);
    }
  }
  return { events, errors };
}

function allocateEventsToChannels(payment, allocation, events) {
  const method = normalizePaymentMethod(payment.paymentMethod);
  const channels = Object.fromEntries(UPI_CHANNELS.map((ch) => [ch, allocation.channels[ch] ?? 0]));
  const digitalTotal = UPI_CHANNELS.reduce((sum, ch) => sum + channels[ch], 0);
  const totalEventsPaise = events.reduce((sum, event) => sum + paise(event.amount), 0);

  const byChannel = { phonepe: [], gpay: [], razorpay: [] };
  const assignedPaise = { phonepe: 0, gpay: 0, razorpay: 0 };
  const spillover = [];

  for (const event of events) {
    const amt = paise(event.amount);
    const remainingCap = Math.max(0, channels[event.channel] - assignedPaise[event.channel]);
    const canSpill =
      totalEventsPaise <= digitalTotal &&
      amt > remainingCap &&
      (!event.fromCanonical || Boolean(event.adjustment?.methodTo) || UPI_CHANNELS.includes(method));
    if (canSpill) {
      if (remainingCap > 0) {
        assignedPaise[event.channel] += remainingCap;
        byChannel[event.channel].push({ ...event, amount: remainingCap / 100 });
        spillover.push({ ...event, amount: (amt - remainingCap) / 100 });
      } else {
        spillover.push(event);
      }
      continue;
    }
    assignedPaise[event.channel] += amt;
    byChannel[event.channel].push(event);
  }

  if (spillover.length) {
    const order = UPI_CHANNELS.includes(method)
      ? [method, ...UPI_CHANNELS.filter((ch) => ch !== method)]
      : UPI_CHANNELS;
    for (const event of spillover) {
      let left = paise(event.amount);
      for (const ch of order) {
        if (left <= 0) break;
        const cap = Math.max(0, channels[ch] - assignedPaise[ch]);
        if (cap <= 0) continue;
        const take = Math.min(left, cap);
        assignedPaise[ch] += take;
        byChannel[ch].push({ ...event, channel: ch, amount: take / 100 });
        left -= take;
      }
      if (left > 0) {
        assignedPaise[event.channel] += left;
        byChannel[event.channel].push({ ...event, amount: left / 100 });
      }
    }
  }

  return { byChannel, assignedPaise, digitalTotal };
}

export function upiPaymentRow(payment) {
  const allocation = upiAllocation(payment);
  const method = normalizePaymentMethod(payment.paymentMethod);
  const { events, errors } = recordedVerifications(payment, allocation);
  const canonical = Array.isArray(payment.verificationHistory);
  const canonicalEvents = events.filter((event) => event.fromCanonical);
  const opEvents = events.filter((event) => !event.fromCanonical);
  const digitalTotal = UPI_CHANNELS.reduce((sum, ch) => sum + (allocation.channels[ch] ?? 0), 0);
  const canonicalTotal = canonicalEvents.reduce((sum, event) => sum + paise(event.amount), 0);
  const canonicalPartial = canonical && canonicalTotal > 0 && canonicalTotal < digitalTotal && opEvents.length === 0;
  const counterPaise = counterCollectedDigitalPaise(payment, allocation, { canonicalPartial });

  // For legacy non-canonical collectionHistory where pre-lock retries or
  // post-collection edits pushed sum(collectionHistory) > digitalTotal while
  // counters match <= digitalTotal (e.g. Nigamananda / Ketankumar), keep the
  // counter-backed channel amounts capped at digitalTotal instead of flagging
  // a false over-verified negative balance.
  const eventsTotalRaw = events.reduce((sum, event) => sum + paise(event.amount), 0);
  const legacyCappedByCounter =
    canonicalEvents.length === 0 &&
    eventsTotalRaw > digitalTotal &&
    counterPaise > 0 &&
    counterPaise <= digitalTotal;
  const effectiveEvents = legacyCappedByCounter ? [] : events;

  const { byChannel, assignedPaise } = allocateEventsToChannels(payment, allocation, effectiveEvents);
  if (legacyCappedByCounter) {
    // Retain audit timeline entries for UI history expansion while sizing
    // verified amounts to the counter-backed digital total.
    for (const event of events) {
      const targetChannel = UPI_CHANNELS.includes(method) && (allocation.channels[event.channel] ?? 0) === 0
        ? method
        : event.channel;
      byChannel[targetChannel].push(event);
    }
  }

  const eventsTotalPaise = UPI_CHANNELS.reduce((sum, ch) => sum + assignedPaise[ch], 0);
  const gapPaise = canonicalPartial
    ? 0
    : Math.max(0, Math.min(digitalTotal - eventsTotalPaise, counterPaise - eventsTotalPaise));

  const verifiedPaise = { ...assignedPaise };
  if (gapPaise > 0) {
    let left = gapPaise;
    const order = UPI_CHANNELS.includes(method)
      ? [method, ...UPI_CHANNELS.filter((ch) => ch !== method)]
      : UPI_CHANNELS;
    for (const ch of order) {
      if (left <= 0) break;
      const cap = Math.max(0, (allocation.channels[ch] ?? 0) - verifiedPaise[ch]);
      if (cap <= 0) continue;
      const take = Math.min(left, cap);
      verifiedPaise[ch] += take;
      left -= take;
    }
  }

  const reasons = [...allocation.reviewReasons, ...errors];
  const fallbackName = optionalText(payment.lastCollectedByName);
  const fallbackAt = optionalDate(payment.lastCollectedAt);
  const verification = {};
  for (const channel of UPI_CHANNELS) {
    const amount = allocation.channels[channel] ?? 0;
    const history = byChannel[channel];
    const verified = verifiedPaise[channel];
    if (!Number.isSafeInteger(verified) || verified > amount)
      reasons.push(`Verified ${channel} amount exceeds the payment's channel amount.`);
    const last = history.filter(entry => entry.verifiedAt).reverse().sort((a, b) => new Date(b.verifiedAt) - new Date(a.verifiedAt))[0] ?? history.at(-1);
    const usedFallback = verified > assignedPaise[channel];
    const name = last?.verifiedByName ?? (verified > 0 ? fallbackName : null);
    const collectionDates = (Array.isArray(payment.collectionHistory) ? payment.collectionHistory : [])
      .filter(entry => normalizePaymentMethod(entry?.channel) === channel)
      .map(entry => optionalDate(entry.collectedAt)).filter(Boolean).sort((a, b) => new Date(b) - new Date(a));
    verification[channel] = {
      amount: amount / 100, verifiedAmount: verified / 100, remainingAmount: (amount - verified) / 100,
      verified: allocation.allocationValid && amount > 0 && verified === amount,
      verifiedBy: name, verifiedByLabel: name,
      verifiedAt: last?.verifiedAt ?? (usedFallback || (verified > 0 && amount > 0) ? fallbackAt : null),
      collectedAt: collectionDates[0] ?? (verified > 0 || method === channel ? optionalDate(payment.lastCollectedAt) : null),
      history: history.map(entry => ({ ...entry,
        collectedBy: entry.verifiedBy, collectedByName: entry.verifiedByName, collectedAt: entry.verifiedAt,
      })),
    };
  }
  const portions = Object.values(verification).filter(part => part.amount > 0);
  const total = key => portions.reduce((sum, part) => sum + Math.round(part[key] * 100), 0) / 100;
  const latest = events.filter(entry => entry.verifiedAt).reverse().sort((a, b) => new Date(b.verifiedAt) - new Date(a.verifiedAt))[0] ?? events.at(-1);
  const effectivePaymentDate = optionalDate(payment.customPaymentDate) ?? optionalDate(payment.paymentDate);
  const recordedAt = optionalDate(payment.createdAt);
  const reviewReasons = [...new Set(reasons.map(reason => reason.startsWith("Unsupported breakdown channel:") ? "Unsupported payment breakdown channel." : reason))];
  const valid = allocation.allocationValid && reviewReasons.length === 0 && UPI_RECEIPT_TYPES.includes(payment.type);
  const verifiedTotal = total("verifiedAmount");
  const name = latest?.verifiedByName ?? (verifiedTotal > 0 ? fallbackName : null);
  const publicEvents = events.map(({ fromCanonical: _, ...event }) => event);
  return verificationDisplay({
    _id: payment._id, company: optionalReference(payment.company), bookingId: optionalReference(payment.bookingId),
    customer: customerSnapshot(payment.customer), vehicle: vehicleSnapshot(payment.vehicle), type: optionalText(payment.type),
    note: optionalText(payment.note), source: optionalText(payment.source),
    recordedByName: optionalText(payment.recordedByName), verificationStatus: optionalText(payment.verificationStatus),
    paymentMethod: method || null, recordedPaymentMethod: optionalText(payment.paymentMethod),
    paymentBreakdown: payment.paymentBreakdown ?? null,
    amount: paise(payment.amount) === null ? null : payment.amount,
    transactionId: optionalScalarText(payment.transactionId),
    upiLast4: optionalUpiReferences(payment.upiLast4),
    createdBy: creatorSnapshot(payment.createdBy), createdById: staffId(payment.createdBy),
    createdAt: recordedAt, updatedAt: optionalDate(payment.updatedAt), recordedDay: recordedAt ? toDayKey(recordedAt) : null,
    paymentDate: optionalDate(payment.paymentDate), customPaymentDate: optionalDate(payment.customPaymentDate),
    paymentTime: optionalText(payment.paymentTime), effectivePaymentDate,
    paymentDay: effectivePaymentDate ? toDayKey(effectivePaymentDate) : null,
    verification, verificationHistory: publicEvents, verifiedBy: name, verifiedByLabel: name,
    verifiedById: latest?.verifiedBy ?? (verifiedTotal > 0 ? staffId(payment.lastCollectedBy) : null),
    verifiedAt: latest?.verifiedAt ?? (verifiedTotal > 0 ? fallbackAt : null),
    upiAmount: total("amount"), verifiedAmount: verifiedTotal, remainingAmount: total("remainingAmount"),
    verified: valid && portions.length > 0 && portions.every(part => part.verified),
    canVerify: valid && portions.some(part => part.remainingAmount > 0),
    canChangeMethod: publicEvents.length === 0 && verifiedTotal === 0 && !(payment.collectionHistory?.length) &&
      paise(payment.collectedAmount ?? 0) === 0 && paise(payment.collectedPhonePe ?? 0) === 0 &&
      !payment.isCollected && !payment.isPhonePeCollected,
    reviewReasons,
  });
}


const createSummaryAccumulator = () => ({
  count: 0,
  amount: 0,
  verifiedCount: 0,
  verifiedAmount: 0,
  pendingCount: 0,
  pendingAmount: 0,
  reviewCount: 0,
});

const addSummaryRow = (summary, row) => {
  summary.count += 1;
  summary.amount += Math.round(row.upiAmount * 100);
  if (
    row.visibleChannels.some((channel) => row.verification[channel].verified)
  )
    summary.verifiedCount += 1;
  summary.verifiedAmount += Math.round(row.verifiedAmount * 100);
  if (!row.verified) {
    summary.pendingCount += 1;
    summary.pendingAmount += Math.max(0, Math.round(row.remainingAmount * 100));
  }
  if (row.reviewReasons.length > 0) summary.reviewCount += 1;
};

const finishSummary = (summary) => ({
  count: summary.count,
  amount: summary.amount / 100,
  verified: {
    count: summary.verifiedCount,
    amount: summary.verifiedAmount / 100,
  },
  pending: {
    count: summary.pendingCount,
    amount: summary.pendingAmount / 100,
  },
  reviewCount: summary.reviewCount,
});

const summaryOf = (rows) => {
  const summary = createSummaryAccumulator();
  for (const row of rows) addSummaryRow(summary, row);
  return finishSummary(summary);
};

function scopeToChannels(row, channels) {
  const visibleChannels = channels.filter(
    (channel) => row.verification[channel].amount > 0,
  );
  const parts = visibleChannels.map((channel) => row.verification[channel]);
  const collectedAt = parts
    .map((part) => part.collectedAt)
    .filter((value) => value && Number.isFinite(new Date(value).getTime()))
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] || null;
  const total = (key) =>
    parts.reduce((sum, part) => sum + Math.round(part[key] * 100), 0) / 100;
  return verificationDisplay({
    ...row,
    visibleChannels,
    collectedAt,
    collectedDay: collectedAt ? toDayKey(collectedAt) : null,
    upiAmount: total("amount"),
    verifiedAmount: total("verifiedAmount"),
    remainingAmount: total("remainingAmount"),
    verified: row.reviewReasons.length === 0 && parts.length > 0 && parts.every((part) => part.verified),
    canVerify:
      row.canVerify &&
      parts.some((part) => !part.verified && part.remainingAmount > 0),
  });
}

function withDateBasis(row, dateType) {
  const dateValue = dateType === "created"
    ? row.createdAt
    : dateType === "collected"
      ? row.collectedAt
      : (row.effectivePaymentDate ?? row.createdAt);
  return {
    ...row,
    dateValue,
    dateDay: dateValue && Number.isFinite(new Date(dateValue).getTime())
      ? toDayKey(dateValue)
      : null,
  };
}

function fastScopedSummaryView(row, channels, dateType) {
  let amountPaise = 0;
  let verifiedPaise = 0;
  let remainingPaise = 0;
  let positiveCount = 0;
  let allVerified = true;
  let anyVerified = false;
  let collectedAt = null;
  let collectedMs = -Infinity;
  const matchedChannels = [];
  for (const ch of channels) {
    const part = row.verification[ch];
    if (!(part.amount > 0)) continue;
    positiveCount += 1;
    matchedChannels.push(ch);
    amountPaise += Math.round(part.amount * 100);
    verifiedPaise += Math.round(part.verifiedAmount * 100);
    remainingPaise += Math.round(part.remainingAmount * 100);
    if (part.verified) anyVerified = true;
    else allVerified = false;
    const ms = toTimestampMs(part.collectedAt);
    if (ms > collectedMs) {
      collectedMs = ms;
      collectedAt = part.collectedAt;
    }
  }
  if (amountPaise <= 0) return null;
  const dateValue = dateType === "created"
    ? row.createdAt
    : dateType === "collected"
      ? collectedAt
      : (row.effectivePaymentDate ?? row.createdAt);
  const dateDay = dateType === "created"
    ? row.recordedDay
    : dateType === "collected"
      ? (collectedMs > -Infinity ? toDayKey(collectedMs) : null)
      : (row.effectivePaymentDate ? row.paymentDay : row.recordedDay);
  return {
    visibleChannels: matchedChannels,
    upiAmount: amountPaise / 100,
    verifiedAmount: verifiedPaise / 100,
    remainingAmount: remainingPaise / 100,
    amountPaise,
    verifiedPaise,
    remainingPaise,
    verified: row.reviewReasons.length === 0 && positiveCount > 0 && allVerified,
    anyVerified,
    hasReview: row.reviewReasons.length > 0,
    dateValue,
    dateDay,
    dateMs: toTimestampMs(dateValue),
  };
}

function addSummaryValues(acc, scoped) {
  acc.count += 1;
  acc.amount += scoped.amountPaise;
  if (scoped.anyVerified) acc.verifiedCount += 1;
  acc.verifiedAmount += scoped.verifiedPaise;
  if (!scoped.verified) {
    acc.pendingCount += 1;
    acc.pendingAmount += Math.max(0, scoped.remainingPaise);
  }
  if (scoped.hasReview) acc.reviewCount += 1;
}

function matchesSearchWithAmounts(row, upiAmount, remainingAmount, search) {
  return (
    !search ||
    [
      row.customer?.fullName,
      row.customer?.mobileNumber,
      row.vehicle?.vehicleName,
      row.vehicle?.vehicleNumber,
      row._id,
      row.bookingId,
      row.transactionId,
      ...(row.upiLast4 ?? []),
      upiAmount,
      remainingAmount,
    ].some((value) =>
      String(value ?? "")
        .toLowerCase()
        .includes(search),
    )
  );
}

function sortByDateMsDesc(entries, msOf) {
  return entries.sort(
    (a, b) =>
      msOf(b) - msOf(a) ||
      String(b._id ?? b.row?._id).localeCompare(String(a._id ?? a.row?._id)),
  );
}

async function buildUpiLedger(user) {
  const candidate = baseDigitalQuery();
  const scope = await upiScope(user, { candidate });
  const paymentQuery = { ...candidate, ...scope };
  const payments = await PaymentHistory.find(paymentQuery)
    .select(viewFields)
    .lean();

  const entries = payments.map((payment) => {
    const row = scopeToChannels(upiPaymentRow(payment), UPI_CHANNELS);
    const createdMs = toTimestampMs(row.createdAt);
    const effectiveMs = row.effectivePaymentDate ? toTimestampMs(row.effectivePaymentDate) : createdMs;
    const effectivePaymentDay = row.effectivePaymentDate ? row.paymentDay : row.recordedDay;
    return {
      row,
      createdMs,
      effectiveMs,
      effectivePaymentDay,
    };
  });

  const creatorIds = [
    ...new Set(
      entries
        .map((entry) => entry.row.createdBy)
        .filter((id) => mongoose.isObjectIdOrHexString(id))
        .map(String),
    ),
  ];
  const creators = creatorIds.length
    ? await User.find({ _id: { $in: creatorIds } })
        .select("fullName username")
        .lean()
    : [];
  const creatorsById = new Map(
    creators.map((creator) => [String(creator._id), creatorSnapshot(creator)]),
  );

  const byPayment = [...entries].sort(
    (a, b) =>
      b.effectiveMs - a.effectiveMs ||
      String(b.row._id).localeCompare(String(a.row._id)),
  );
  const byCreated = [...entries].sort(
    (a, b) =>
      b.createdMs - a.createdMs ||
      String(b.row._id).localeCompare(String(a.row._id)),
  );

  const ledger = { entries, byPayment, byCreated, creatorsById, viewCache: new Map() };
  // Pre-build initial tabs in memory so first page open serves in microseconds.
  for (const tab of ["all", "pending", "today"]) {
    for (const section of ["page", "summary"]) {
      serveUpiFromLedger(ledger, parseUpiQuery({ tab, method: "all", dateType: "payment", page: "1", limit: "25", section }));
    }
  }
  return ledger;
}

function accumulateSummaryFromRows(entries, filter, today, yesterday, search) {
  const methodKeys = ["all", ...UPI_CHANNELS];
  const methodsToScan = [...new Set([...methodKeys, filter.method])];
  const methodAccumulators = Object.fromEntries(
    methodKeys.map((method) => [method, createSummaryAccumulator()]),
  );
  const statsAccumulators = Object.fromEntries(
    TABS.map((tab) => [tab, createSummaryAccumulator()]),
  );
  const selectedSummary = createSummaryAccumulator();

  for (const entry of entries) {
    const row = entry.row ?? entry;
    for (const method of methodsToScan) {
      if (UPI_CHANNELS.includes(method) && row.verification[method].amount <= 0) continue;
      if (method === "mixed" && row.paymentMethod !== "mixed") continue;
      const channels = UPI_CHANNELS.includes(method) ? [method] : UPI_CHANNELS;
      const baseScoped = fastScopedSummaryView(row, channels, filter.dateType);
      if (
        !baseScoped ||
        !matchesSearchWithAmounts(row, baseScoped.upiAmount, baseScoped.remainingAmount, search)
      ) {
        continue;
      }

      const tabOk = (tab, target) =>
        target &&
        (!filter.month || target.dateDay?.startsWith(`${filter.month}-`)) &&
        (!filter.date || target.dateDay === filter.date) &&
        ((tab !== "today" && tab !== "yesterday") ||
          target.dateDay === (tab === "today" ? today : yesterday));

      if (method === filter.method) {
        for (const tab of TABS) {
          let target = baseScoped;
          if ((tab === "pending" || tab === "completed") && baseScoped.visibleChannels.length > 1) {
            const sub = baseScoped.visibleChannels.filter(
              (ch) => row.verification[ch].verified === (tab === "completed"),
            );
            target = sub.length ? fastScopedSummaryView(row, sub, filter.dateType) : null;
          } else if (tab === "pending") {
            if (!baseScoped.visibleChannels.some((ch) => !row.verification[ch].verified)) target = null;
          } else if (tab === "completed") {
            if (!baseScoped.anyVerified) target = null;
          }
          if (tabOk(tab, target)) addSummaryValues(statsAccumulators[tab], target);
        }
        let selectedTarget = baseScoped;
        if (
          (filter.tab === "pending" || filter.tab === "completed") &&
          baseScoped.visibleChannels.length > 1
        ) {
          const sub = baseScoped.visibleChannels.filter(
            (ch) => row.verification[ch].verified === (filter.tab === "completed"),
          );
          selectedTarget = sub.length ? fastScopedSummaryView(row, sub, filter.dateType) : null;
        } else if (filter.tab === "pending") {
          if (!baseScoped.visibleChannels.some((ch) => !row.verification[ch].verified)) selectedTarget = null;
        } else if (filter.tab === "completed") {
          if (!baseScoped.anyVerified) selectedTarget = null;
        }
        if (tabOk(filter.tab, selectedTarget)) addSummaryValues(selectedSummary, selectedTarget);
      }

      if (methodKeys.includes(method)) {
        let methodTarget = baseScoped;
        if (
          (filter.tab === "pending" || filter.tab === "completed") &&
          baseScoped.visibleChannels.length > 1
        ) {
          const sub = baseScoped.visibleChannels.filter(
            (ch) => row.verification[ch].verified === (filter.tab === "completed"),
          );
          methodTarget = sub.length ? fastScopedSummaryView(row, sub, filter.dateType) : null;
        } else if (filter.tab === "pending") {
          if (!baseScoped.visibleChannels.some((ch) => !row.verification[ch].verified)) methodTarget = null;
        } else if (filter.tab === "completed") {
          if (!baseScoped.anyVerified) methodTarget = null;
        }
        if (tabOk(filter.tab, methodTarget)) addSummaryValues(methodAccumulators[method], methodTarget);
      }
    }
  }

  const summary = finishSummary(selectedSummary);
  const methodTotals = Object.fromEntries(
    methodKeys.map((method) => {
      const total = finishSummary(methodAccumulators[method]);
      return [method, { amount: total.amount, count: total.count }];
    }),
  );
  const stats = Object.fromEntries(
    TABS.map((tab) => [tab, finishSummary(statsAccumulators[tab])]),
  );
  return { summary, methodTotals, stats };
}

function serveUpiFromLedger(ledger, filter) {
  const today = toDayKey(new Date());
  const yesterday = addDayKeys(today, -1);
  const search = filter.search.toLowerCase();
  const cacheKey = JSON.stringify([
    filter.section,
    filter.tab,
    filter.method,
    search,
    filter.month,
    filter.date,
    filter.dateType,
    filter.page,
    filter.limit,
    today,
  ]);
  const cachedView = ledger.viewCache?.get(cacheKey);
  if (cachedView) return cachedView;
  const cacheAndReturn = (payload) => {
    if (ledger.viewCache) {
      if (ledger.viewCache.size >= 64) {
        ledger.viewCache.delete(ledger.viewCache.keys().next().value);
      }
      ledger.viewCache.set(cacheKey, payload);
    }
    return payload;
  };

  if (filter.section === "summary") {
    const { summary, methodTotals, stats } = accumulateSummaryFromRows(
      ledger.entries,
      filter,
      today,
      yesterday,
      search,
    );
    const total = summary.count;
    const totalPages =
      filter.limit === "all"
        ? 1
        : Math.max(1, Math.ceil(total / Number(filter.limit)));
    return cacheAndReturn({
      success: true,
      dateType: filter.dateType,
      dateBasis: DATE_BASIS[filter.dateType],
      total,
      summary,
      methodTotals,
      stats: { ...stats, verified: stats.completed },
      pagination: {
        page: 1,
        pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
        total,
        totalPages,
        from: total ? 1 : 0,
        to: filter.limit === "all" ? total : Math.min(total, Number(filter.limit)),
      },
      today,
      yesterday,
    });
  }

  const orderedEntries =
    filter.dateType === "created"
      ? ledger.byCreated
      : filter.dateType === "payment"
        ? ledger.byPayment
        : ledger.entries;

  const isMethodChannelScoped = UPI_CHANNELS.includes(filter.method);
  const channels = isMethodChannelScoped ? [filter.method] : UPI_CHANNELS;
  const skip = filter.limit === "all" ? 0 : (filter.page - 1) * Number(filter.limit);
  const pageSize = filter.limit === "all" ? Infinity : Number(filter.limit);
  const end = filter.limit === "all" ? Infinity : skip + pageSize;
  const needsRuntimeSort = filter.dateType === "collected";
  const matched = [];
  const tailRows = [];
  let total = 0;

  for (const entry of orderedEntries) {
    let row = entry.row;
    if (filter.method === "mixed" && row.paymentMethod !== "mixed") continue;
    if (isMethodChannelScoped && row.verification[filter.method].amount <= 0) continue;

    let scopedRow =
      isMethodChannelScoped &&
      !(row.visibleChannels.length === 1 && row.visibleChannels[0] === filter.method)
        ? scopeToChannels(row, channels)
        : row;
    if (scopedRow.upiAmount <= 0) continue;
    if (search && !matchesSearchWithAmounts(scopedRow, scopedRow.upiAmount, scopedRow.remainingAmount, search)) {
      continue;
    }

    if (filter.tab === "pending" || filter.tab === "completed") {
      const targetVerified = filter.tab === "completed";
      const matchingChannels = scopedRow.visibleChannels.filter(
        (ch) => scopedRow.verification[ch].verified === targetVerified,
      );
      if (!matchingChannels.length) continue;
      if (matchingChannels.length !== scopedRow.visibleChannels.length) {
        scopedRow = scopeToChannels(scopedRow, matchingChannels);
      }
      if (scopedRow.upiAmount <= 0) continue;
    }

    const datedRow =
      filter.dateType === "payment"
        ? {
            ...scopedRow,
            dateValue: scopedRow.effectivePaymentDate ?? scopedRow.createdAt,
            dateDay: entry.effectivePaymentDay,
          }
        : filter.dateType === "created"
          ? {
              ...scopedRow,
              dateValue: scopedRow.createdAt,
              dateDay: scopedRow.recordedDay,
            }
          : withDateBasis(scopedRow, filter.dateType);

    if (
      (filter.month && !datedRow.dateDay?.startsWith(`${filter.month}-`)) ||
      (filter.date && datedRow.dateDay !== filter.date) ||
      (filter.tab === "today" && datedRow.dateDay !== today) ||
      (filter.tab === "yesterday" && datedRow.dateDay !== yesterday)
    ) {
      continue;
    }

    total += 1;
    if (needsRuntimeSort || filter.section === "all" || filter.limit === "all") {
      const sortMs =
        filter.dateType === "payment"
          ? entry.effectiveMs
          : filter.dateType === "created"
            ? entry.createdMs
            : toTimestampMs(datedRow.dateValue);
      matched.push({ row: datedRow, sortMs });
      continue;
    }
    const rank = total - 1;
    if (rank >= skip && rank < end) matched.push({ rank, row: datedRow });
    tailRows.push({ rank, row: datedRow });
    if (tailRows.length > pageSize) tailRows.shift();
  }

  const totalPages =
    filter.limit === "all" ? 1 : Math.max(1, Math.ceil(total / pageSize));
  const page = filter.limit === "all" ? 1 : Math.min(filter.page, totalPages);
  const pageSkip = filter.limit === "all" ? 0 : (page - 1) * pageSize;

  let selectedRows;
  if (needsRuntimeSort) {
    matched.sort(
      (a, b) =>
        b.sortMs - a.sortMs ||
        String(b.row._id).localeCompare(String(a.row._id)),
    );
    selectedRows =
      filter.limit === "all"
        ? matched.map((item) => item.row)
        : matched.slice(pageSkip, pageSkip + pageSize).map((item) => item.row);
  } else if (filter.section === "all" || filter.limit === "all") {
    selectedRows =
      filter.limit === "all"
        ? matched.map((item) => item.row)
        : matched.slice(pageSkip, pageSkip + pageSize).map((item) => item.row);
  } else {
    selectedRows = (page === filter.page ? matched : tailRows)
      .filter(({ rank }) => rank >= pageSkip && rank < pageSkip + pageSize)
      .map(({ row }) => row);
  }

  const visibleData = selectedRows.map((row) => ({
    ...row,
    createdBy: ledger.creatorsById.get(String(row.createdBy)) || null,
  }));
  const dates = new Map();
  for (const row of visibleData) {
    if (!dates.has(row.dateDay)) dates.set(row.dateDay, { date: row.dateDay, payments: [] });
    dates.get(row.dateDay).payments.push(row);
  }
  const groups = [...dates.values()].map((group) => ({
    ...group,
    count: group.payments.length,
    amount: group.payments.reduce((sum, row) => sum + Math.round(row.upiAmount * 100), 0) / 100,
  }));

  if (filter.section === "page") {
    const hasNext = page < totalPages;
    return cacheAndReturn({
      success: true,
      data: visibleData,
      dateType: filter.dateType,
      dateBasis: DATE_BASIS[filter.dateType],
      groups,
      total,
      pagination: {
        page,
        pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
        total,
        totalRecords: total,
        totalPages,
        limit: filter.limit === "all" ? "all" : pageSize,
        from: visibleData.length ? pageSkip + 1 : 0,
        to: visibleData.length ? pageSkip + visibleData.length : 0,
        hasPrevious: page > 1,
        hasNext: filter.limit === "all" ? false : hasNext,
        hasPreviousPage: page > 1,
        hasNextPage: hasNext,
      },
      hasMore: hasNext,
      today,
      yesterday,
    });
  }

  const { summary, methodTotals, stats } = accumulateSummaryFromRows(
    ledger.entries,
    filter,
    today,
    yesterday,
    search,
  );
  return cacheAndReturn({
    success: true,
    data: visibleData,
    dateType: filter.dateType,
    dateBasis: DATE_BASIS[filter.dateType],
    groups,
    total,
    summary,
    methodTotals,
    stats: { ...stats, verified: stats.completed },
    pagination: {
      page,
      pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
      total,
      totalPages,
      from: total ? pageSkip + 1 : 0,
      to: pageSkip + visibleData.length,
    },
    today,
    yesterday,
  });
}

let upiAutoRewarm = false;
let upiRewarmTimer = null;
onInvalidate((topics) => {
  if (!upiAutoRewarm) return;
  const deps = upiLedgerTopics();
  if (topics && !topics.some((t) => deps.includes(t))) return;
  clearTimeout(upiRewarmTimer);
  upiRewarmTimer = setTimeout(() => {
    warmUpiLedger().catch(() => {});
  }, 250);
  upiRewarmTimer.unref?.();
});

export async function warmUpiLedger({ autoRewarm = false } = {}) {
  if (autoRewarm) upiAutoRewarm = true;
  if (
    process.env.DASHBOARD_CACHE === "off" ||
    process.env.PAYMENTS_SCOPE_BY_COMPANY === "true" ||
    !isChangeStreamActive()
  ) {
    return null;
  }
  return cachedValue(
    `upi-ledger-v1:${upiScopeKey({})}`,
    () => buildUpiLedger({}),
    { maxAgeMs: 10 * 60_000, topics: upiLedgerTopics() },
  );
}

export async function readUpiView(user, query, options = {}) {
  const filter = parseUpiQuery(query);
  if (options.signal?.aborted) throw options.signal.reason || new DOMException("Aborted", "AbortError");
  if (process.env.DASHBOARD_CACHE !== "off" && isChangeStreamActive()) {
    const ledger = await cachedValue(
      `upi-ledger-v1:${upiScopeKey(user)}`,
      () => buildUpiLedger(user),
      { maxAgeMs: 10 * 60_000, topics: upiLedgerTopics() },
    );
    if (options.signal?.aborted) throw options.signal.reason || new DOMException("Aborted", "AbortError");
    return serveUpiFromLedger(ledger, filter);
  }
  if (filter.section === "page") return readUpiPage(user, filter, options.signal);
  const today = toDayKey(new Date()),
    yesterday = addDayKeys(today, -1);
  const dateMatches = filter.section === "summary"
    ? upiDateMatches(filter, today, yesterday, { includeTab: false })
    : filter.dateType === "created"
      ? upiDateMatches(filter, today, yesterday, { includeTab: false })
      : [];
  const paymentQuery = {
    type: { $in: UPI_RECEIPT_TYPES },
    $and: [digitalPaymentCandidate, ...dateMatches],
  };
  Object.assign(paymentQuery, await upiScope(user, { candidate: paymentQuery, signal: options.signal }));
  if (filter.section === "summary")
    return readUpiSummary(filter, paymentQuery, options.signal);
  const payments = await PaymentHistory.find(paymentQuery)
    .select(viewFields)
    .setOptions({ signal: options.signal }).lean();
  const search = filter.search.toLowerCase();
  // Normalize before eligibility filtering so legacy method spellings are
  // not discarded by an exact-match MongoDB paymentMethod query.
  const paymentRows = payments.map(upiPaymentRow);
  // Each method is a facet of the same date/search/status selection. Scope
  // mixed receipts to their digital portion before applying channel status.
  const matchesForMethod = (method) =>
    paymentRows
      .map((row) =>
        withDateBasis(
          scopeToChannels(
            row,
            UPI_CHANNELS.includes(method) ? [method] : UPI_CHANNELS,
          ),
          filter.dateType,
        ),
      )
      .filter(
        (row) =>
          row.upiAmount > 0 &&
          (method === "all" ||
            (method === "mixed"
              ? row.paymentMethod === "mixed"
              : row.verification[method].amount > 0)) &&
          (!search ||
            [
              row.customer?.fullName,
              row.customer?.mobileNumber,
              row.vehicle?.vehicleName,
              row.vehicle?.vehicleNumber,
              row._id,
              row.bookingId,
              row.transactionId,
              ...(row.upiLast4 ?? []),
              row.upiAmount,
              row.remainingAmount,
            ].some((value) =>
              String(value ?? "")
                .toLowerCase()
                .includes(search),
            )),
      );
  const forTab = (matches, tab) =>
    matches
      .map((row) =>
        withDateBasis(
          tab === "pending" || tab === "completed"
            ? scopeToChannels(
                row,
                row.visibleChannels.filter(
                  (channel) =>
                    row.verification[channel].verified ===
                    (tab === "completed"),
                ),
              )
            : row,
          filter.dateType,
        ),
      )
      .filter(
        (row) =>
          row.upiAmount > 0 &&
          (!filter.month || row.dateDay?.startsWith(`${filter.month}-`)) &&
          (!filter.date || row.dateDay === filter.date) &&
          ((tab !== "today" && tab !== "yesterday") ||
            row.dateDay === (tab === "today" ? today : yesterday)),
      );
  const methods = Object.fromEntries(
    ["all", ...UPI_CHANNELS].map((method) => [
      method,
      matchesForMethod(method),
    ]),
  );
  const matches = methods[filter.method] || matchesForMethod(filter.method);
  const selectedRows = forTab(matches, filter.tab);
  const methodTotals = Object.fromEntries(
    Object.entries(methods).map(([method, matches]) => {
      const { amount, count } = summaryOf(forTab(matches, filter.tab));
      return [method, { amount, count }];
    }),
  );
  const stats = Object.fromEntries(
    TABS.map((tab) => [tab, summaryOf(forTab(matches, tab))]),
  );
  const rows = selectedRows
    .map((row) => ({
      row,
      ms: toTimestampMs(row.dateValue),
    }))
    .sort(
      (a, b) =>
        b.ms - a.ms ||
        String(b.row._id).localeCompare(String(a.row._id)),
    )
    .map((item) => item.row);
  const totalPages =
    filter.limit === "all"
      ? 1
      : Math.max(1, Math.ceil(rows.length / Number(filter.limit)));
  const page = filter.limit === "all" ? 1 : Math.min(filter.page, totalPages),
    skip = filter.limit === "all" ? 0 : (page - 1) * Number(filter.limit);
  const data =
    filter.limit === "all"
      ? rows
      : rows.slice(skip, skip + Number(filter.limit));
  const creatorIds = [
    ...new Set(
      data
        .map((row) => row.createdBy)
        .filter((id) => mongoose.isObjectIdOrHexString(id))
        .map(String),
    ),
  ];
  const creators = creatorIds.length
    ? await User.find({ _id: { $in: creatorIds } })
        .select("fullName username")
        .setOptions({ signal: options.signal }).lean()
    : [];
  const creatorsById = new Map(
    creators.map((creator) => [String(creator._id), creatorSnapshot(creator)]),
  );
  const visibleData = data.map((row) => ({
    ...row,
    createdBy: creatorsById.get(String(row.createdBy)) || null,
  }));
  const dates = new Map();
  for (const row of visibleData) {
    if (!dates.has(row.dateDay))
      dates.set(row.dateDay, { date: row.dateDay, payments: [] });
    dates.get(row.dateDay).payments.push(row);
  }
  const result = {
    success: true,
    data: visibleData,
    dateType: filter.dateType,
    dateBasis: DATE_BASIS[filter.dateType],
    groups: [...dates.values()].map((group) => ({
      ...group, count: group.payments.length,
      amount: group.payments.reduce((sum, row) => sum + Math.round(row.upiAmount * 100), 0) / 100,
    })),
    total: rows.length,
    summary: summaryOf(rows),
    methodTotals,
    stats: { ...stats, verified: stats.completed },
    pagination: {
      page,
      pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
      total: rows.length,
      totalPages,
      from: rows.length ? skip + 1 : 0,
      to: skip + data.length,
    },
    today,
    yesterday,
  };
  return result;
}

function upiRowForTab(row, tab, filter, today, yesterday) {
  let scoped = row;
  if (tab === "pending" || tab === "completed") {
    scoped = scopeToChannels(
      row,
      row.visibleChannels.filter(
        (channel) =>
          row.verification[channel].verified === (tab === "completed"),
      ),
    );
    scoped = withDateBasis(scoped, filter.dateType);
  }
  if (
    scoped.upiAmount <= 0 ||
    (filter.month && !scoped.dateDay?.startsWith(`${filter.month}-`)) ||
    (filter.date && scoped.dateDay !== filter.date) ||
    (tab === "today" && scoped.dateDay !== today) ||
    (tab === "yesterday" && scoped.dateDay !== yesterday)
  )
    return null;
  return scoped;
}

function matchesUpiSearch(row, search) {
  return (
    !search ||
    [
      row.customer?.fullName,
      row.customer?.mobileNumber,
      row.vehicle?.vehicleName,
      row.vehicle?.vehicleNumber,
      row._id,
      row.bookingId,
      row.transactionId,
      ...(row.upiLast4 ?? []),
      row.upiAmount,
      row.remainingAmount,
    ].some((value) =>
      String(value ?? "")
        .toLowerCase()
        .includes(search),
    )
  );
}

async function readUpiSummary(filter, query, signal) {
  const today = toDayKey(new Date());
  const yesterday = addDayKeys(today, -1);
  const search = filter.search.toLowerCase();
  const methodKeys = ["all", ...UPI_CHANNELS];
  const methodsToScan = [...new Set([...methodKeys, filter.method])];
  const methodAccumulators = Object.fromEntries(
    methodKeys.map((method) => [method, createSummaryAccumulator()]),
  );
  const statsAccumulators = Object.fromEntries(
    TABS.map((tab) => [tab, createSummaryAccumulator()]),
  );
  const selectedSummary = createSummaryAccumulator();
  const cursor = packedBatches(PaymentHistory, query, {
    select: summaryFields + (search ? " bookingId customer.fullName customer.mobileNumber vehicle.vehicleName vehicle.vehicleNumber transactionId upiLast4" : ""),
    batchSize: COLLECTION_READ_BATCH_SIZE,
    signal,
  });

  const tabMatches = (row, baseScoped, tab) => {
    let target = baseScoped;
    if ((tab === "pending" || tab === "completed") && baseScoped.visibleChannels.length > 1) {
      const sub = baseScoped.visibleChannels.filter(
        (ch) => row.verification[ch].verified === (tab === "completed"),
      );
      target = sub.length ? fastScopedSummaryView(row, sub, filter.dateType) : null;
    } else if (tab === "pending") {
      if (!baseScoped.visibleChannels.some((ch) => !row.verification[ch].verified)) return null;
    } else if (tab === "completed") {
      if (!baseScoped.anyVerified) return null;
    }
    if (
      !target ||
      (filter.month && !target.dateDay?.startsWith(`${filter.month}-`)) ||
      (filter.date && target.dateDay !== filter.date) ||
      ((tab === "today" || tab === "yesterday") &&
        target.dateDay !== (tab === "today" ? today : yesterday))
    ) {
      return null;
    }
    return target;
  };

  for await (const batch of cursor) {
    for (const payment of batch) {
      const row = upiPaymentRow(payment);
      for (const method of methodsToScan) {
        if (UPI_CHANNELS.includes(method) && row.verification[method].amount <= 0) continue;
        if (method === "mixed" && row.paymentMethod !== "mixed") continue;
        const channels = UPI_CHANNELS.includes(method) ? [method] : UPI_CHANNELS;
        const baseScoped = fastScopedSummaryView(row, channels, filter.dateType);
        if (
          !baseScoped ||
          !matchesSearchWithAmounts(row, baseScoped.upiAmount, baseScoped.remainingAmount, search)
        ) {
          continue;
        }
        if (method === filter.method) {
          for (const tab of TABS) {
            const tabTarget = tabMatches(row, baseScoped, tab);
            if (tabTarget) addSummaryValues(statsAccumulators[tab], tabTarget);
          }
          const selectedTarget = tabMatches(row, baseScoped, filter.tab);
          if (selectedTarget) addSummaryValues(selectedSummary, selectedTarget);
        }
        if (methodKeys.includes(method)) {
          const methodTarget = tabMatches(row, baseScoped, filter.tab);
          if (methodTarget) addSummaryValues(methodAccumulators[method], methodTarget);
        }
      }
    }
  }
  const summary = finishSummary(selectedSummary);
  const methodTotals = Object.fromEntries(
    methodKeys.map((method) => {
      const total = finishSummary(methodAccumulators[method]);
      return [method, { amount: total.amount, count: total.count }];
    }),
  );
  const stats = Object.fromEntries(
    TABS.map((tab) => [tab, finishSummary(statsAccumulators[tab])]),
  );
  const total = summary.count;
  const totalPages =
    filter.limit === "all"
      ? 1
      : Math.max(1, Math.ceil(total / Number(filter.limit)));
  return {
    success: true,
    dateType: filter.dateType,
    dateBasis: DATE_BASIS[filter.dateType],
    total,
    summary,
    methodTotals,
    stats: { ...stats, verified: stats.completed },
    pagination: {
      page: 1,
      pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
      total,
      totalPages,
      from: total ? 1 : 0,
      to: filter.limit === "all" ? total : Math.min(total, Number(filter.limit)),
    },
    today,
    yesterday,
  };
}

async function readUpiPage(user, filter, signal) {
  const today = toDayKey(new Date());
  const yesterday = addDayKeys(today, -1);
  const dateRanges = [];
  if (filter.date) {
    dateRanges.push({ $gte: dayStartIST(filter.date), $lte: dayEndIST(filter.date) });
  } else if (filter.month) {
    dateRanges.push({
      $gte: dayStartIST(`${filter.month}-01`),
      $lt: dayStartIST(monthStart(filter.month)),
    });
  }
  if (filter.tab === "today" || filter.tab === "yesterday") {
    const tabDay = filter.tab === "today" ? today : yesterday;
    dateRanges.push({ $gte: dayStartIST(tabDay), $lte: dayEndIST(tabDay) });
  }
  const dateMatches = filter.dateType === "created"
    ? dateRanges.map((range) => ({ createdAt: range }))
    : filter.dateType === "payment"
      ? dateRanges.map((range) => ({
          // Match Operation App payment-date semantics: customPaymentDate -> paymentDate -> createdAt.
          $or: [
            { customPaymentDate: range },
            { customPaymentDate: null, paymentDate: range },
            { customPaymentDate: null, paymentDate: null, createdAt: range },
          ],
        }))
      : [];
  const query = {
    type: { $in: UPI_RECEIPT_TYPES },
    $and: [digitalPaymentCandidate, ...dateMatches],
  };
  Object.assign(query, await upiScope(user, { candidate: query, signal }));
  const search = filter.search.toLowerCase();
  const skip = filter.limit === "all" ? 0 : (filter.page - 1) * Number(filter.limit);
  const end = filter.limit === "all" ? Infinity : skip + Number(filter.limit);
  const pageSize = filter.limit === "all" ? Infinity : Number(filter.limit);
  const pageRows = [];
  const tailRows = [];
  let total = 0;
  const needsFullSort = filter.dateType === "collected" || filter.limit === "all";
  const cursor = filter.dateType === "payment"
    ? PaymentHistory.aggregate([
        { $match: query },
        {
          $set: {
            _upiEffectivePaymentDate: {
              $ifNull: ["$customPaymentDate", { $ifNull: ["$paymentDate", "$createdAt"] }],
            },
          },
        },
        { $sort: { _upiEffectivePaymentDate: -1, _id: -1 } },
        { $project: fieldProjection },
      ])
        .option({ signal: signal }).allowDiskUse(true)
        .cursor({ batchSize: COLLECTION_READ_BATCH_SIZE })
    : PaymentHistory.find(query)
        .select(viewFields)
        .sort({ createdAt: -1, _id: -1 })
        .setOptions({ signal: signal }).lean()
        .cursor({ batchSize: COLLECTION_READ_BATCH_SIZE });

  for await (const payment of cursor) {
    let row = upiPaymentRow(payment);
    const channels = filter.method === "all" || filter.method === "mixed"
      ? UPI_CHANNELS
      : [filter.method];
    row = withDateBasis(scopeToChannels(row, channels), filter.dateType);
    if (
      row.upiAmount <= 0 ||
      (filter.method === "mixed" && row.paymentMethod !== "mixed") ||
      (UPI_CHANNELS.includes(filter.method) && row.verification[filter.method].amount <= 0) ||
      (search && ![
        row.customer?.fullName, row.customer?.mobileNumber, row.vehicle?.vehicleName,
        row.vehicle?.vehicleNumber, row._id, row.bookingId, row.transactionId,
        ...(row.upiLast4 ?? []), row.upiAmount, row.remainingAmount,
      ].some((value) => String(value ?? "").toLowerCase().includes(search)))
    ) continue;

    if (filter.tab === "pending" || filter.tab === "completed") {
      row = scopeToChannels(
        row,
        row.visibleChannels.filter(
          (channel) => row.verification[channel].verified === (filter.tab === "completed"),
        ),
      );
      row = withDateBasis(row, filter.dateType);
      if (row.upiAmount <= 0) continue;
    }
    if (
      (filter.month && !row.dateDay?.startsWith(`${filter.month}-`)) ||
      (filter.date && row.dateDay !== filter.date) ||
      (filter.tab === "today" && row.dateDay !== today) ||
      (filter.tab === "yesterday" && row.dateDay !== yesterday)
    ) continue;

    total += 1;
    if (needsFullSort) {
      pageRows.push(row);
      continue;
    }
    const rank = total - 1;
    if (rank >= skip && rank < end) pageRows.push({ rank, row });
    tailRows.push({ rank, row });
    if (tailRows.length > pageSize) tailRows.shift();
  }

  const totalPages = filter.limit === "all"
    ? 1
    : Math.max(1, Math.ceil(total / pageSize));
  const page = filter.limit === "all" ? 1 : Math.min(filter.page, totalPages);
  const pageSkip = filter.limit === "all" ? 0 : (page - 1) * pageSize;
  const selectedRows = needsFullSort
    ? pageRows
        .map((row) => ({ row, ms: toTimestampMs(row.dateValue) }))
        .sort(
          (a, b) =>
            b.ms - a.ms ||
            String(b.row._id).localeCompare(String(a.row._id)),
        )
        .slice(pageSkip, pageSkip + pageSize)
        .map((item) => item.row)
    : (page === filter.page ? pageRows : tailRows)
        .filter(({ rank }) => rank >= pageSkip && rank < pageSkip + pageSize)
        .map(({ row }) => row);
  const hasNext = page < totalPages;
  const visible = selectedRows;
  const creatorIds = [
    ...new Set(
      visible
        .map((row) => row.createdBy)
        .filter((id) => mongoose.isObjectIdOrHexString(id))
        .map(String),
    ),
  ];
  const creators = creatorIds.length
    ? await User.find({ _id: { $in: creatorIds } }).select("fullName username").setOptions({ signal: signal }).lean()
    : [];
  const creatorsById = new Map(creators.map((creator) => [String(creator._id), creatorSnapshot(creator)]));
  const data = visible.map((row) => ({
    ...row,
    createdBy: creatorsById.get(String(row.createdBy)) || null,
  }));
  const dates = new Map();
  for (const row of data) {
    if (!dates.has(row.dateDay)) dates.set(row.dateDay, { date: row.dateDay, payments: [] });
    dates.get(row.dateDay).payments.push(row);
  }
  return {
    success: true,
    data,
    dateType: filter.dateType,
    dateBasis: DATE_BASIS[filter.dateType],
    groups: [...dates.values()].map((group) => ({
      ...group,
      count: group.payments.length,
      amount: group.payments.reduce((sum, row) => sum + Math.round(row.upiAmount * 100), 0) / 100,
    })),
    total,
    pagination: {
      page,
      pageSize: filter.limit === "all" ? "all" : Number(filter.limit),
      total,
      totalRecords: total,
      totalPages,
      limit: filter.limit === "all" ? "all" : pageSize,
      from: data.length ? pageSkip + 1 : 0,
      to: pageSkip + data.length,
      hasPrevious: page > 1,
      hasNext: filter.limit === "all" ? false : hasNext,
      hasPreviousPage: page > 1,
      hasNextPage: hasNext,
    },
    hasMore: hasNext,
    today,
    yesterday,
  };
}

// Same format the PaymentHistory pre-save hook writes ("02:30 pm"). Newer ICU
// builds put a narrow no-break space before am/pm; store a plain space.
const IST_TIME = new Intl.DateTimeFormat("en-IN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Kolkata",
});
const formatIstTime = (date) =>
  IST_TIME.format(date).replace(/[  ]/g, " ");
const normalizeTime = (value) =>
  String(value || "")
    .replace(/[\s  ]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^0(\d)/, "$1");
// paymentBreakdown uses camel-cased "phonePe".
const BREAKDOWN_KEY = { phonepe: "phonePe", gpay: "gpay", razorpay: "razorpay" };

// Accepts the date ("YYYY-MM-DD") and 24h time ("HH:mm") the staff member
// entered, interpreted in IST. Both are required together; neither = no edit.
function parsePaymentDateTime(paymentDate, paymentTime) {
  if (paymentDate === undefined && paymentTime === undefined) return null;
  if (
    typeof paymentDate !== "string" ||
    !isValidDayKey(paymentDate) ||
    typeof paymentTime !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(paymentTime)
  )
    throw new ApiError(400, "Enter a valid payment date and time");
  const at = new Date(`${paymentDate}T${paymentTime}:00+05:30`);
  if (!Number.isFinite(at.getTime()))
    throw new ApiError(400, "Enter a valid payment date and time");
  if (at.getTime() > Date.now() + 5 * 60 * 1000)
    throw new ApiError(400, "Payment date and time cannot be in the future");
  return { at, time: formatIstTime(at) };
}

// Collection accounting remains independent of verification eligibility.
// Missing optional collection counters use the schema's established zero.
function recordedCollections(payment) {
  const allocation = upiAllocation(payment), method = normalizePaymentMethod(payment.paymentMethod);
  const totals = { cash: 0, phonepe: 0, gpay: 0, razorpay: 0 };
  const history = Array.isArray(payment.collectionHistory) ? payment.collectionHistory : [];
  for (const entry of history) {
    const channel = normalizePaymentMethod(entry?.channel || "cash"), amount = paise(entry?.amount);
    if (!Object.hasOwn(totals, channel) || amount === null || !Number.isSafeInteger(totals[channel] + amount))
      throw new ApiError(409, "The recorded collection has an invalid channel or amount. Contact your finance administrator.");
    totals[channel] += amount;
  }
  const counter = value => value == null || value === "" ? 0 : paise(value);
  const collected = counter(payment.collectedAmount), phone = counter(payment.collectedPhonePe);
  if (collected === null || phone === null)
    throw new ApiError(409, "The recorded collection amount is invalid. Contact your finance administrator.");
  let unallocatedDigital = 0;
  if (UPI_CHANNELS.includes(method)) {
    totals[method] = Math.max(totals[method], collected, phone);
    if (totals[method] === 0 && (payment.isCollected || payment.isPhonePeCollected)) totals[method] = allocation.channels[method];
  } else {
    if (allocation.channels.cash > 0) totals.cash = Math.max(totals.cash, collected);
    const digitalAmount = UPI_CHANNELS.reduce((sum, channel) => sum + allocation.channels[channel], 0);
    const digitalHistory = UPI_CHANNELS.reduce((sum, channel) => sum + totals[channel], 0);
    const recordedPhonePe = allocation.channels.phonepe > 0 ? Math.min(phone, allocation.channels.phonepe) : 0;
    if (allocation.channels.phonepe > 0) totals.phonepe = Math.max(totals.phonepe, recordedPhonePe);
    const generic = Math.max(allocation.channels.cash > 0 ? 0 : collected, phone);
    const digitalCollected = UPI_CHANNELS.reduce((sum, channel) => sum + totals[channel], 0);
    if (Math.max(digitalHistory, generic, digitalCollected) > digitalAmount)
      throw new ApiError(409, "Recorded digital collection exceeds the payment's UPI amount. Contact your finance administrator.");
    unallocatedDigital = Math.max(0, Math.max(generic, digitalHistory) - digitalCollected);
    for (const ch of UPI_CHANNELS) {
      if (totals[ch] > (allocation.channels[ch] ?? 0)) {
        const overflow = totals[ch] - (allocation.channels[ch] ?? 0);
        totals[ch] = allocation.channels[ch] ?? 0;
        unallocatedDigital += overflow;
      }
    }
  }
  if (totals.cash > (allocation.channels.cash ?? 0) ||
    UPI_CHANNELS.some(channel => totals[channel] > (allocation.channels[channel] ?? 0)))
    throw new ApiError(409, "A recorded collection exceeds the payment's channel amount. Contact your finance administrator.");
  const digitalHistoryExists = history.some((entry) =>
    UPI_CHANNELS.includes(normalizePaymentMethod(entry?.channel)),
  );
  return {
    totals,
    unallocatedDigital,
    counterOnly:
      !digitalHistoryExists &&
      (UPI_CHANNELS.some((ch) => totals[ch] > 0) ||
        unallocatedDigital > 0 ||
        payment.isPhonePeCollected === true ||
        (UPI_CHANNELS.includes(method) && payment.isCollected === true)),
  };
}

export async function verifyUpi(user, id, body = {}) {
  if (!mongoose.isObjectIdOrHexString(id))
    throw new ApiError(400, "Invalid payment ID");
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ApiError(400, "Invalid verification request");
  const {
    channel,
    amount,
    expectedVerifiedAmount,
    expectedMethod,
    existingCollectionId,
    confirmed,
    note = "",
    paymentDate,
    paymentTime,
    view,
  } = body;
  if (view !== undefined) parseUpiQuery(view);
  if (
    Object.keys(body).some(
      (key) =>
        ![
          "channel",
          "amount",
          "expectedVerifiedAmount",
          "expectedMethod",
          "existingCollectionId",
          "confirmed",
          "note",
          "paymentDate",
          "paymentTime",
          "view",
        ].includes(key),
    ) ||
    (existingCollectionId !== undefined && !mongoose.isObjectIdOrHexString(existingCollectionId)) ||
    !UPI_CHANNELS.includes(channel) ||
    (expectedMethod !== undefined &&
      ![...UPI_CHANNELS, "mixed"].includes(expectedMethod)) ||
    confirmed !== true ||
    typeof amount !== "number" ||
    paise(amount) === null ||
    amount <= 0 ||
    typeof expectedVerifiedAmount !== "number" ||
    paise(expectedVerifiedAmount) === null ||
    typeof note !== "string" ||
    note.length > 500
  ) {
    throw new ApiError(
      400,
      "Confirm a valid UPI channel and amount with the current verified balance",
    );
  }
  const when = parsePaymentDateTime(paymentDate, paymentTime);
  const candidate = { _id: id, type: { $in: UPI_RECEIPT_TYPES } };
  const payment = await PaymentHistory.findOne({
    ...candidate, ...await upiScope(user, { candidate }),
  })
    .select(fields)
    .lean();
  if (!payment) throw new ApiError(404, "Payment not found");
  const current = upiPaymentRow(payment);
  // Compare the persisted reference without recasting legacy string IDs.
  const relationshipGuard = { $eq: [{ $ifNull: ["$bookingId", null] }, { $literal: payment.bookingId ?? null }] };
  if (expectedMethod !== undefined && current.paymentMethod !== expectedMethod)
    throw new ApiError(
      409,
      "Payment method changed. Refresh before verifying again.",
    );

  if (existingCollectionId !== undefined) {
    const entry = (payment.collectionHistory || []).find(entry => String(entry._id) === existingCollectionId);
    if (paymentDate !== undefined || paymentTime !== undefined || !entry || normalizePaymentMethod(entry.channel) !== channel)
      throw new ApiError(400, "The recorded collection does not match this verification");
    if (entry.verification || paise(entry.amount) !== paise(amount))
      throw new ApiError(409, "The recorded collection changed. Refresh before verifying again.");
  }

  // ---- Corrections staff make while verifying -----------------------------
  const changes = {};
  const adjustment = {};

  // Method: a single-method UPI receipt can be moved to another UPI channel
  // (e.g. recorded as PhonePe but actually paid by GPay) as long as nothing
  // has been verified or collected on it yet. Mixed receipts keep their split.
  if (
    UPI_CHANNELS.includes(current.paymentMethod) &&
    channel !== current.paymentMethod
  ) {
    const untouched =
      (payment.collectionHistory || []).length === 0 &&
      paise(payment.collectedAmount ?? 0) === 0 &&
      paise(payment.collectedPhonePe ?? 0) === 0 &&
      !payment.isCollected &&
      !payment.isPhonePeCollected;
    if (!untouched)
      throw new ApiError(
        409,
        "The payment method can only be changed before any amount is verified",
      );
    const from = current.paymentMethod;
    changes.paymentMethod = channel;
    if (payment.paymentBreakdown) {
      const fromKey = BREAKDOWN_KEY[from],
        toKey = BREAKDOWN_KEY[channel];
      const fromAmount = paise(payment.paymentBreakdown[fromKey] ?? 0),
        toAmount = paise(payment.paymentBreakdown[toKey] ?? 0);
      if (fromAmount === null || toAmount === null)
        throw new ApiError(
          409,
          "This payment needs reconciliation before its method can change",
        );
      changes.paymentBreakdown = {
        ...payment.paymentBreakdown,
        cash: 0,
        [fromKey]: 0,
        [toKey]: current.upiAmount,
      };
    }
    adjustment.methodFrom = from;
    adjustment.methodTo = channel;
  }

  // Payment date & time: only written when it actually differs.
  if (when) {
    const prevAt = current.effectivePaymentDate
      ? new Date(current.effectivePaymentDate)
      : null;
    const prevTime =
      current.paymentTime || (prevAt ? formatIstTime(prevAt) : "");
    const unchanged =
      prevAt &&
      toDayKey(prevAt) === toDayKey(when.at) &&
      normalizeTime(prevTime) === normalizeTime(when.time);
    if (!unchanged) {
      Object.assign(changes, {
        customPaymentDate: when.at,
        paymentDate: when.at,
        paymentTime: when.time,
      });
      Object.assign(adjustment, {
        paymentDateFrom: prevAt,
        paymentDateTo: when.at,
        paymentTimeFrom: current.paymentTime || "",
        paymentTimeTo: when.time,
      });
    }
  }

  // Re-evaluate eligibility against the receipt as it will be saved.
  const row = Object.keys(changes).length
      ? upiPaymentRow({ ...payment, ...changes })
      : current,
    portion = row.verification[channel];
  if (!portion.amount)
    throw new ApiError(400, "This payment has no amount for that UPI channel");
  if (portion.verified || portion.verifiedAmount !== expectedVerifiedAmount)
    throw new ApiError(
      409,
      "Verification changed. Refresh before verifying again.",
    );
  if (!row.canVerify)
    throw new ApiError(
      409,
      row.reviewReasons.join(" ") || "This payment has no outstanding verification amount",
    );
  if (paise(amount) > paise(portion.remainingAmount))
    throw new ApiError(400, "Amount exceeds the unverified UPI portion");
  const now = new Date(),
    name = optionalText(user.fullName) || optionalText(user.name) || optionalText(user.username);
  const total = (paise(portion.verifiedAmount) + paise(amount)) / 100;
  const collection = recordedCollections({ ...payment, ...changes });
  const collected = collection.totals[channel];
  let collectionDelta = Math.max(0, paise(total) - collected);
  if (collection.unallocatedDigital > 0 && collectionDelta > 0) {
    const recordedDigital = collection.unallocatedDigital + UPI_CHANNELS.reduce((sum, key) => sum + collection.totals[key], 0);
    if (paise(row.verifiedAmount) + paise(amount) > recordedDigital)
      throw new ApiError(409, "This split's existing collection has no channel allocation for additional money. Contact your finance administrator.");
    collectionDelta = 0;
  }
  const collectedTotal = (collected + collectionDelta) / 100;
  if (collectionDelta > 0 && collection.counterOnly && row.paymentMethod === "mixed" && channel !== "phonepe")
    throw new ApiError(409, "This split payment has collection amounts without channel history. Contact your finance administrator before recording another collection.");
  const canonicalHistory = Array.isArray(payment.verificationHistory);
  const verificationEvent = {
    channel, amount, verifiedBy: user._id, verifiedByName: name, verifiedAt: now,
    note: optionalText(note), ...(Object.keys(adjustment).length ? { adjustment } : {}),
  };
  // Append to existing verification history without recasting or rewriting its
  // historical entries. Normalize legacy collection audits and counter-only
  // partial amounts on first use so prior partial progress is never dropped.
  const migratedEvents = [];
  if (!canonicalHistory) {
    const existingEvents = recordedVerifications(payment, upiAllocation(payment)).events;
    for (const entry of existingEvents) {
      migratedEvents.push({
        channel: entry.channel,
        amount: entry.amount,
        verifiedBy: staffId(entry.verifiedBy),
        verifiedByName: entry.verifiedByName ?? null,
        verifiedAt: entry.verifiedAt ?? null,
        note: entry.note ?? null,
        ...(entry.adjustment ? { adjustment: entry.adjustment } : {}),
        ...(staffId(entry._id) ? { _id: staffId(entry._id) } : {}),
      });
    }
    for (const ch of UPI_CHANNELS) {
      const eventSum = existingEvents
        .filter((entry) => entry.channel === ch)
        .reduce((sum, entry) => sum + paise(entry.amount), 0);
      const rowVerified = paise(row.verification[ch]?.verifiedAmount ?? 0) ?? 0;
      if (rowVerified > eventSum) {
        migratedEvents.push({
          channel: ch,
          amount: (rowVerified - eventSum) / 100,
          verifiedBy: staffId(payment.lastCollectedBy),
          verifiedByName: optionalText(payment.lastCollectedByName),
          verifiedAt: optionalDate(payment.lastCollectedAt),
          note: null,
        });
      }
    }
  }
  const set = {
    verificationStatus: paise(row.verifiedAmount) + paise(amount) === paise(row.upiAmount) ? "verified" : "partially_verified",
    ...(!canonicalHistory ? { verificationHistory: [...migratedEvents, verificationEvent] } : {}),
  };
  // Sync digital verification totals into Operation App fields (collectedPhonePe /
  // isPhonePeCollected) as well as single-channel cash/digital mirrors so
  // Operation App and Dashboard stay 100% in sync without altering cash-only
  // split tracking.
  if (collectionDelta > 0) {
    const newTotalDigital =
      UPI_CHANNELS.reduce((sum, ch) => sum + collection.totals[ch], 0) +
      collection.unallocatedDigital +
      collectionDelta;
    const digitalTarget = paise(row.upiAmount);
    const digitalFullyCollected = newTotalDigital >= digitalTarget;
    set.collectedPhonePe = newTotalDigital / 100;
    set.isPhonePeCollected = digitalFullyCollected;
    set.lastCollectedAt = now;
    set.lastCollectedBy = user._id;
    set.lastCollectedByName = name;
    if (row.paymentMethod === channel) {
      Object.assign(set, {
        collectedAmount: newTotalDigital / 100,
        isCollected: digitalFullyCollected,
      });
    } else if (row.paymentMethod === "mixed") {
      const cashPart = paise(payment.paymentBreakdown?.cash ?? 0) ?? 0;
      const cashCollected = Math.max(collection.totals.cash, paise(payment.collectedAmount ?? 0) ?? 0);
      set.isCollected = digitalFullyCollected && cashCollected >= cashPart;
    }
  }

  const stored = (value) => (value === undefined ? { $exists: false } : value);
  // Compare the complete snapshot that determined eligibility. Cash and UPI
  // audit appends bump __v, so concurrent actions cannot overwrite each other.
  const guard = Object.fromEntries(
    [
      "__v",
      "collectedAmount",
      "collectedPhonePe",
      "isCollected",
      "isPhonePeCollected",
      "amount",
      "type",
      "paymentMethod",
      "paymentBreakdown",
    ].map((key) => [key, stored(payment[key])]),
  );
  const update = { ...changes, ...set };
  const hasAdjustment = Object.keys(adjustment).length > 0;
  const push = {
    ...(canonicalHistory ? { verificationHistory: verificationEvent } : {}),
    ...(collectionDelta > 0 && !collection.counterOnly ? { collectionHistory: {
      channel,
      amount: collectionDelta / 100,
      collectedBy: user._id,
      collectedByName: name,
      collectedAt: now,
      verification: { verifiedBy: user._id, verifiedByName: name, verifiedAt: now, note: optionalText(note) },
      note: note.trim(),
      ...(hasAdjustment ? { adjustment } : {}),
    } } : {}),
  };
  if (payment.collectionHistory === null && push.collectionHistory) {
    update.collectionHistory = [push.collectionHistory];
    delete push.collectionHistory;
  }
  const saved = await PaymentHistory.findOneAndUpdate(
    {
      _id: id,
      ...await upiScope(user, { candidate }),
      ...guard,
      $expr: { $and: [relationshipGuard,
        ...["customPaymentDate", "paymentDate", "paymentTime", "verificationStatus"].map(key =>
          ({ $eq: [{ $ifNull: [`$${key}`, null] }, { $literal: payment[key] ?? null }] })),
        { $eq: [{ $ifNull: ["$collectionHistory", []] }, { $literal: payment.collectionHistory || [] }] },
        { $eq: [{ $ifNull: ["$verificationHistory", []] }, { $literal: payment.verificationHistory || [] }] },
      ] },
    },
    {
      ...(Object.keys(update).length ? { $set: update } : {}),
      $inc: { __v: 1 },
      ...(Object.keys(push).length ? { $push: push } : {}),
    },
    { new: true, runValidators: true },
  )
    .select(fields)
    .lean();
  if (!saved)
    throw new ApiError(
      409,
      "Payment changed during verification. Refresh and try again.",
    );
  let updatedView = null;
  if (view !== undefined) {
    try {
      updatedView = await readUpiView(user, view);
    } catch {
      console.error("UPI verification saved; updated view unavailable", {
        paymentId: id,
      });
    }
  }
  return {
    success: true,
    data: {
      paymentId: id,
      channel,
      transactionAmount: amount,
      verifiedAmount: total,
      remainingAmount: (paise(portion.amount) - paise(total)) / 100,
      verifiedBy: name,
      verifiedAt: now,
      verificationStatus: saved.verificationStatus,
      paymentMethod: saved.paymentMethod,
      paymentDate: saved.customPaymentDate || saved.paymentDate || null,
      paymentTime: saved.paymentTime || "",
      adjustment: hasAdjustment ? adjustment : null,
      payment: upiPaymentRow(saved),
    },
    view: updatedView,
  };
}
