import mongoose from "mongoose";
import PaymentHistory from "../models/paymentHistory.model.js";
import User from "../models/user.model.js";
import Booking from "../models/booking.model.js";
import ApiError from "../utils/ApiError.js";
import { packedBatches } from "../utils/packedRead.js";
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
const TABS = ["today", "yesterday", "pending", "completed", "all"];
const DATE_BASIS = {
  created: "createdAt",
  payment: "paymentDate",
  collected: "collectedDate",
};
const monthStart = (month) => {
  const [year, monthNumber] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, monthNumber, 1));
  return next.toISOString().slice(0, 10);
};
const fields =
  "bookingId customer vehicle amount paymentMethod paymentBreakdown type note transactionId upiLast4 recordedByName createdBy createdAt paymentDate customPaymentDate paymentTime collectedAmount collectedPhonePe isCollected isPhonePeCollected collectionHistory lastCollectedAt lastCollectedByName source verificationStatus __v";
const viewFields = fields.split(/\s+/).filter((field) => field !== "__v").join(" ");
const fieldProjection = Object.fromEntries(viewFields.split(/\s+/).map((field) => [field, 1]));
// Preserve allocation/audit validation, but do not transfer display snapshots,
// receipt notes or adjustment metadata for every historical summary record.
const summaryFields = "amount type paymentMethod paymentBreakdown collectedAmount collectedPhonePe isCollected isPhonePeCollected createdAt paymentDate customPaymentDate source verificationStatus transactionId collectionHistory.channel collectionHistory.amount collectionHistory.collectedBy collectionHistory.collectedAt collectionHistory._id collectionHistory.verification.verifiedBy collectionHistory.verification.verifiedAt";
const COLLECTION_READ_BATCH_SIZE = 1000;
// A conservative Mongo candidate predicate for the same normalizer used
// below. Include every JS whitespace character, '_' and '-' between letters
// so historical spellings remain eligible. Node still validates every row.
// Mongo uses PCRE, which does not accept JavaScript's \\u escape syntax.
const methodSeparator = "[\\s_\\-\\p{Z}\\x{FEFF}]*";
const digitalMethodPattern = { $regex: `^${methodSeparator}(?:${Object.entries(PAYMENT_METHOD_ALIASES)
  .filter(([, method]) => [...UPI_CHANNELS, "mixed"].includes(method))
  .map(([alias]) => [...alias].join(methodSeparator)).join("|")})${methodSeparator}$`, $options: "i" };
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
  !["undefined", "null", "[object object]"].includes(value.trim().toLowerCase()) ? value.trim() : null;
const optionalDate = (value) =>
  (typeof value === "string" && value.trim() || value instanceof Date) &&
  Number.isFinite(new Date(value).getTime()) ? value : null;
const staffId = (value) => {
  const id = value?._id ?? value;
  return mongoose.isObjectIdOrHexString(id) ? id : null;
};
const optionalReference = (value) => staffId(value) ?? optionalText(value);

export function parseUpiQuery(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query))
    throw new ApiError(400, "Invalid UPI filters");
  const allowed = ["tab", "method", "month", "date", "dateType", "search", "page", "limit", "section"];
  if (Object.keys(query).some((key) => !allowed.includes(key)))
    throw new ApiError(400, "Unknown UPI filter");
  const result = {
    tab: "pending",
    method: "all",
    month: "",
    date: "",
    dateType: "created",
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

export function upiPaymentRow(payment) {
  const allocation = classifyPayment(payment);
  const method = normalizePaymentMethod(payment.paymentMethod);
  const reasons = [...allocation.reviewReasons];
  const audit = Array.isArray(payment.collectionHistory)
    ? payment.collectionHistory
    : [];
  const sums = { cash: 0, phonepe: 0, gpay: 0, razorpay: 0 };
  const verifiedAudit = [];
  const collectionEvidence = [];
  const verifiedSums = { phonepe: 0, gpay: 0, razorpay: 0 };
  // This dashboard displays paymenthistories' saved internal verification
  // status. It does not independently verify Razorpay capture or settlement.
  const gatewayRecorded = method === "razorpay" && payment.source === "customer_app";
  const savedVerified = payment.verificationStatus === "verified";
  const savedAutoVerified = payment.source === "customer_app" && savedVerified;
  // A collection actor/time proves recording, not verification. New Verify
  // events carry explicit proof; legacy events need a saved verification state.
  const recordedVerification = savedVerified || payment.verificationStatus === "partially_verified";
  const explicitVerification = entry => staffId(entry?.verification?.verifiedBy) && optionalDate(entry?.verification?.verifiedAt);
  const verificationEvidence = entry => explicitVerification(entry) || recordedVerification &&
    staffId(entry?.collectedBy) && optionalDate(entry?.collectedAt);
  const hasStaffVerification = audit.some(entry => UPI_CHANNELS.includes(normalizePaymentMethod(entry?.channel)) &&
    paise(entry?.amount) > 0 && verificationEvidence(entry));
  // Keep a legitimate manual partial audit authoritative over a stale full
  // flag. Otherwise the saved verified status needs no optional staff metadata.
  const useSavedStatus = savedVerified && (savedAutoVerified || !hasStaffVerification) &&
    allocation.allocationValid && PAYMENT_RECEIPT_TYPES.includes(payment.type);
  const existingProofIds = new Set(audit.filter(entry => entry?.verification).map(entry => String(entry._id)));
  const seenEvents = new Set();
  for (const entry of audit) {
    const eventId = optionalReference(entry?._id)?.toString();
    if (eventId && seenEvents.has(eventId)) {
      reasons.push("Duplicate collection audit event; reconciliation is required.");
      continue;
    }
    if (eventId) seenEvents.add(eventId);
    const channel = normalizePaymentMethod(entry?.channel || "cash"),
      amount = paise(entry?.amount);
    if (
      !Object.hasOwn(sums, channel) ||
      amount === null ||
      !Number.isSafeInteger(sums[channel] + amount)
    )
      reasons.push("Collection audit contains an invalid entry.");
    else {
      sums[channel] += amount;
      if (UPI_CHANNELS.includes(channel)) {
        if (useSavedStatus && !verificationEvidence(entry)) {
          verifiedAudit.push({ ...entry, collectedBy: savedAutoVerified ? null : entry.collectedBy,
            collectedByName: savedAutoVerified ? "Customer App" : optionalText(entry.collectedByName),
            collectedAt: optionalDate(entry.collectedAt), verificationSource: savedAutoVerified ? "customer_app" : "staff" });
        } else if (verificationEvidence(entry)) {
          verifiedSums[channel] += amount;
          verifiedAudit.push(staffId(entry.verification?.verifiedBy) && optionalDate(entry.verification?.verifiedAt)
            ? { ...entry, recordedByName: entry.collectedByName, recordedAt: entry.collectedAt,
                collectedBy: entry.verification.verifiedBy, collectedByName: entry.verification.verifiedByName,
                collectedAt: entry.verification.verifiedAt, verificationNote: entry.verification.note }
            : entry);
        } else {
          collectionEvidence.push({ ...entry, channel });
          reasons.push(
            !recordedVerification && staffId(entry.collectedBy) && optionalDate(entry.collectedAt)
              ? "Collection is recorded but payment verification is still pending."
              : gatewayRecorded && channel === "razorpay"
                ? "Customer App payment is not marked verified in payment history; review the saved verification status."
                : "UPI verification audit is missing its staff member or timestamp; reconciliation is required.",
          );
        }
      }
    }
  }
  if (useSavedStatus) for (const channel of UPI_CHANNELS)
    verifiedSums[channel] = Math.max(verifiedSums[channel], allocation.channels[channel] ?? 0);
  // Missing optional counters defer to the existing ledger. Explicit counter
  // values still undergo reconciliation, including malformed/negative values.
  const cashRecorded = payment.collectedAmount == null
    ? sums[UPI_CHANNELS.includes(method) ? method : "cash"] : paise(payment.collectedAmount);
  const phoneRecorded = payment.collectedPhonePe == null ? sums.phonepe : paise(payment.collectedPhonePe);
  // A legacy counter never allocates a payment channel. For a pure digital
  // receipt, the valid breakdown/method and absence of PhonePe history identify
  // which channel it describes, even if another legacy counter is absent.
  const legacyDigitalCounter = ["gpay", "razorpay"].includes(method) &&
    allocation.allocationValid && allocation.channels.phonepe === 0 && sums.phonepe === 0;
  const unallocatedSplitCounter = method === "mixed" && allocation.allocationValid &&
    allocation.channels.phonepe === 0 && sums.phonepe === 0 && phoneRecorded > 0;
  const phoneChannelRecorded = legacyDigitalCounter || unallocatedSplitCounter ? 0 : phoneRecorded;
  if (legacyDigitalCounter && phoneRecorded > 0 &&
      Math.max(cashRecorded ?? 0, sums[method]) > 0 &&
      phoneRecorded !== Math.max(cashRecorded ?? 0, sums[method]))
    reasons.push(`Legacy digital collection counter does not match the recorded ${method} collection; reconciliation is required.`);
  if (unallocatedSplitCounter)
    reasons.push("Legacy digital collection counter cannot be assigned to the split payment channels; reconciliation is required.");
  if (cashRecorded === null || phoneRecorded === null)
    reasons.push("Recorded verification amounts are invalid.");
  if (UPI_CHANNELS.includes(method) && sums.cash > 0)
    reasons.push(
      "Digital receipt contains a cash collection audit; reconciliation is required.",
    );
  // Existing Revenue treats a nonempty audit as authoritative. Do not add an
  // event that would hide an older counter-only collection from its totals.
  if (
    method === "mixed" &&
    (cashRecorded !== sums.cash ||
      phoneChannelRecorded !== sums.phonepe ||
      (payment.isCollected && cashRecorded !== allocation.channels.cash))
  )
    reasons.push(
      "Legacy cash or PhonePe totals need reconciliation before UPI verification.",
    );
  const verification = {};
  for (const channel of UPI_CHANNELS) {
    const amount = allocation.channels[channel] ?? 0;
    const stored =
      channel === "phonepe"
        ? phoneChannelRecorded
        : method === channel
          ? legacyDigitalCounter && phoneRecorded !== null && cashRecorded !== null ? Math.max(cashRecorded, phoneRecorded) : cashRecorded
          : sums[channel];
    const recorded = Math.max(sums[channel], stored ?? 0);
    const collectedFlag =
      channel === "phonepe"
        ? payment.isPhonePeCollected ||
          (method === channel && payment.isCollected)
        : method === channel && payment.isCollected;
    if (recorded > amount)
      reasons.push(`Recorded ${channel} amount (${(recorded / 100).toFixed(2)}) exceeds its allocated channel portion (${(amount / 100).toFixed(2)}).`);
    if (
      !useSavedStatus && method === channel &&
      (recorded !== sums[channel] ||
        (channel === "phonepe" && cashRecorded !== phoneRecorded))
    ) {
      reasons.push(
        "Legacy verification totals lack a matching audit trail; reconciliation is required.",
      );
    }
    const verifiedAmount = verifiedSums[channel];
    if (verifiedAmount > amount)
      reasons.push(`Verified ${channel} amount exceeds its allocated channel portion; reconciliation is required.`);
    if (!(gatewayRecorded && channel === "razorpay") && amount > 0 && collectedFlag && verifiedAmount < amount &&
        (verifiedAmount === 0 || verifiedAmount !== recorded))
      reasons.push(
        "Recorded collection is not proof of staff verification; the UPI audit needs reconciliation.",
      );
    const history = verifiedAudit.filter((entry) => normalizePaymentMethod(entry.channel) === channel);
    const lastVerification = history.filter(entry => optionalDate(entry.collectedAt)).sort((a, b) => new Date(b.collectedAt) - new Date(a.collectedAt))[0] ?? history.at(-1);
    const verifiedName = optionalText(lastVerification?.collectedByName) ?? (savedVerified ? optionalText(payment.lastCollectedByName) : null);
    verification[channel] = {
      amount: amount / 100,
      verifiedAmount: verifiedAmount / 100,
      remainingAmount: (amount - verifiedAmount) / 100,
      verified:
        allocation.allocationValid && amount > 0 && verifiedAmount === amount,
      verificationSource: savedAutoVerified && amount > 0 ? "customer_app" : history.length || useSavedStatus && amount > 0 ? "staff" : null,
      verificationMethod: savedAutoVerified && amount > 0 ? "Saved payment verification" : history.length || useSavedStatus && amount > 0 ? "Staff verification" : null,
      verifiedBy: savedAutoVerified && amount > 0 ? null : verifiedName,
      verifiedByLabel: savedAutoVerified && amount > 0 ? "Customer App" : verifiedName,
      verifiedAt: lastVerification?.collectedAt ?? (savedVerified && amount > 0 ? optionalDate(payment.lastCollectedAt) : null),
      history: history.map((entry) => ({
        _id: optionalReference(entry._id),
        amount: entry.amount,
        note: optionalText(entry.note),
        collectedBy: staffId(entry.collectedBy),
        collectedByName: optionalText(entry.collectedByName),
        collectedAt: entry.collectedAt,
        adjustment: entry.adjustment || null,
        recordedByName: optionalText(entry.recordedByName),
        recordedAt: optionalDate(entry.recordedAt),
        verificationNote: optionalText(entry.verificationNote),
        verificationSource: entry.verificationSource || "staff",
      })),
      // Preserve incomplete collection evidence for review without adding it
      // to verifiedAmount or inventing a staff member/date.
      collectionEvidence: collectionEvidence.filter((entry) => entry.channel === channel).map((entry) => ({
        _id: optionalReference(entry._id),
        amount: entry.amount,
        recordedByName: optionalText(entry.collectedByName),
        recordedAt: optionalDate(entry.collectedAt),
        note: optionalText(entry.note),
        source: gatewayRecorded && channel === "razorpay" ? "gateway_collection" : "collection",
        reference: gatewayRecorded && channel === "razorpay" ? optionalText(payment.transactionId) : null,
      })),
    };
  }
  const portions = Object.values(verification).filter(
    (part) => part.amount > 0,
  );
  const latestVerification = portions.flatMap(part => part.history)
    .filter(entry => optionalDate(entry.collectedAt))
    .sort((a, b) => new Date(b.collectedAt) - new Date(a.collectedAt))[0] ?? portions.flatMap(part => part.history).at(-1);
  const effectivePaymentDate = optionalDate(payment.customPaymentDate) ?? optionalDate(payment.paymentDate);
  const recordedAt = optionalDate(payment.createdAt);
  const reviewReasons = [
    ...new Set(
      reasons.map((reason) =>
        reason.startsWith("Unsupported breakdown channel:")
          ? "Unsupported payment breakdown channel."
          : reason,
      ),
    ),
  ];
  // Missing proof blocks a new collection, but a provider-confirmed review of
  // that existing entry can fill the audit without recording its money again.
  const financialReasons = reviewReasons.filter(reason => ![
    "UPI verification audit is missing its staff member or timestamp; reconciliation is required.",
    "Collection is recorded but payment verification is still pending.",
    "Customer App payment is not marked verified in payment history; review the saved verification status.",
    "Recorded collection is not proof of staff verification; the UPI audit needs reconciliation.",
  ].includes(reason));
  for (const part of Object.values(verification)) {
    for (const entry of part.collectionEvidence) {
      entry.canReconcile = allocation.allocationValid && financialReasons.length === 0 &&
        mongoose.isObjectIdOrHexString(entry._id) &&
        !existingProofIds.has(String(entry._id)) && paise(entry.amount) > 0 &&
        paise(entry.amount) <= paise(part.remainingAmount);
    }
  }
  return verificationDisplay({
    _id: payment._id,
    bookingId: optionalReference(payment.bookingId),
    customer: payment.customer ?? null,
    vehicle: payment.vehicle ?? null,
    type: payment.type,
    note: optionalText(payment.note),
    source: optionalText(payment.source),
    recordedByName: optionalText(payment.recordedByName),
    verificationStatus: optionalText(payment.verificationStatus),
    paymentMethod: method,
    amount: paise(payment.amount) === null ? null : payment.amount,
    transactionId: optionalText(payment.transactionId),
    upiLast4: (Array.isArray(payment.upiLast4) ? payment.upiLast4 : [payment.upiLast4])
      .map(value => typeof value === "number" && Number.isFinite(value) ? String(value) : optionalText(value)).filter(Boolean),
    createdBy: payment.createdBy ?? null,
    createdAt: recordedAt,
    recordedDay: recordedAt ? toDayKey(recordedAt) : null,
    paymentDate: optionalDate(payment.paymentDate),
    customPaymentDate: optionalDate(payment.customPaymentDate),
    paymentTime: optionalText(payment.paymentTime) ?? "",
    effectivePaymentDate,
    paymentDay: effectivePaymentDate ? toDayKey(effectivePaymentDate) : null,
    verification,
    verifiedBy: savedAutoVerified ? null : (optionalText(latestVerification?.collectedByName) ?? (savedVerified ? optionalText(payment.lastCollectedByName) : null)),
    verifiedByLabel: savedAutoVerified ? "Customer App" : (optionalText(latestVerification?.collectedByName) ?? (savedVerified ? optionalText(payment.lastCollectedByName) : null)),
    verifiedAt: latestVerification?.collectedAt ?? (savedVerified ? optionalDate(payment.lastCollectedAt) : null),
    verificationMethod: savedAutoVerified ? "Saved payment verification" : latestVerification || useSavedStatus ? "Staff verification" : null,
    upiAmount:
      portions.reduce((sum, part) => sum + Math.round(part.amount * 100), 0) /
      100,
    verifiedAmount:
      portions.reduce(
        (sum, part) => sum + Math.round(part.verifiedAmount * 100),
        0,
      ) / 100,
    remainingAmount:
      portions.reduce(
        (sum, part) => sum + Math.round(part.remainingAmount * 100),
        0,
      ) / 100,
    verified: reviewReasons.length === 0 && portions.length > 0 && portions.every((part) => part.verified),
    canVerify:
      allocation.allocationValid &&
      reviewReasons.length === 0 &&
      portions.some((part) => part.remainingAmount > 0),
    reviewReasons,
    financialReviewReasons: financialReasons,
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
    summary.pendingAmount += Math.round(row.remainingAmount * 100);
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
    .flatMap((part) => part.history)
    .map((entry) => entry.collectedAt)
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
      : row.effectivePaymentDate;
  return {
    ...row,
    dateValue,
    dateDay: dateValue && Number.isFinite(new Date(dateValue).getTime())
      ? toDayKey(dateValue)
      : null,
  };
}

export async function readUpiView(user, query, options = {}) {
  const filter = parseUpiQuery(query);
  if (filter.section === "page") return readUpiPage(user, filter, options.signal);
  const createdAtRange = filter.dateType === "created" && filter.date
    ? { $gte: dayStartIST(filter.date), $lte: dayEndIST(filter.date) }
    : filter.dateType === "created" && filter.month
      ? {
          $gte: dayStartIST(`${filter.month}-01`),
          $lt: dayStartIST(monthStart(filter.month)),
        }
      : null;
  const paymentQuery = {
    type: { $in: PAYMENT_RECEIPT_TYPES },
    paymentMethod: digitalMethodPattern,
    ...(createdAtRange ? { createdAt: createdAtRange } : {}),
  };
  Object.assign(paymentQuery, await upiScope(user, { candidate: paymentQuery, signal: options.signal }));
  if (filter.section === "summary")
    return readUpiSummary(filter, paymentQuery, options.signal);
  const payments = await PaymentHistory.find(paymentQuery)
    .select(viewFields)
    .setOptions({ signal: options.signal }).lean();
  const today = toDayKey(new Date()),
    yesterday = addDayKeys(today, -1);
  const search = filter.search.toLowerCase();
  // Normalize before eligibility filtering so legacy method spellings are
  // not discarded by an exact-match MongoDB paymentMethod query.
  const paymentRows = payments.filter((payment) =>
    [...UPI_CHANNELS, "mixed"].includes(normalizePaymentMethod(payment.paymentMethod)),
  ).map(upiPaymentRow);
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
              ...row.upiLast4,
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
  const rows = selectedRows.sort(
    (a, b) =>
      (b.dateValue ? new Date(b.dateValue).getTime() : -Infinity) -
        (a.dateValue ? new Date(a.dateValue).getTime() : -Infinity) ||
      String(b._id).localeCompare(String(a._id)),
  );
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
    creators.map((creator) => [String(creator._id), creator]),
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
      ...row.upiLast4,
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

  for await (const batch of cursor) {
   for (const payment of batch) {
    const paymentMethod = normalizePaymentMethod(payment.paymentMethod);
    if (![...UPI_CHANNELS, "mixed"].includes(paymentMethod)) continue;
    const row = upiPaymentRow(payment);

    for (const method of methodsToScan) {
      if (UPI_CHANNELS.includes(method) && row.verification[method].amount <= 0) continue;
      if (method === "mixed" && row.paymentMethod !== "mixed") continue;
      const scoped = withDateBasis(
        scopeToChannels(
          row,
          UPI_CHANNELS.includes(method) ? [method] : UPI_CHANNELS,
        ),
        filter.dateType,
      );
      if (
        scoped.upiAmount <= 0 ||
        (method === "mixed" && scoped.paymentMethod !== "mixed") ||
        (UPI_CHANNELS.includes(method) &&
          scoped.verification[method].amount <= 0) ||
        !matchesUpiSearch(scoped, search)
      )
        continue;

      if (method === filter.method) {
        for (const tab of TABS) {
          const tabRow = upiRowForTab(scoped, tab, filter, today, yesterday);
          if (tabRow) addSummaryRow(statsAccumulators[tab], tabRow);
        }
        const selectedRow = upiRowForTab(
          scoped,
          filter.tab,
          filter,
          today,
          yesterday,
        );
        if (selectedRow) addSummaryRow(selectedSummary, selectedRow);
      }

      if (methodKeys.includes(method)) {
        const selectedTabRow = upiRowForTab(
          scoped,
          filter.tab,
          filter,
          today,
          yesterday,
        );
        if (selectedTabRow)
          addSummaryRow(methodAccumulators[method], selectedTabRow);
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
          // Either field can be the effective date on legacy records. This
          // superset is narrowed using the existing precedence below.
          $or: [{ customPaymentDate: range }, { paymentDate: range }],
        }))
      : [];
  const query = {
    type: { $in: PAYMENT_RECEIPT_TYPES },
    paymentMethod: digitalMethodPattern,
    ...(dateMatches.length ? { $and: dateMatches } : {}),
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
              $ifNull: ["$customPaymentDate", "$paymentDate"],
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
    if (!["phonepe", "gpay", "razorpay", "mixed"].includes(normalizePaymentMethod(payment.paymentMethod))) continue;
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
        ...row.upiLast4, row.upiAmount, row.remainingAmount,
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
    ? pageRows.sort(
        (a, b) =>
          (b.dateValue ? new Date(b.dateValue).getTime() : -Infinity) -
            (a.dateValue ? new Date(a.dateValue).getTime() : -Infinity) ||
          String(b._id).localeCompare(String(a._id)),
      ).slice(pageSkip, pageSkip + pageSize)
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
  const creatorsById = new Map(creators.map((creator) => [String(creator._id), creator]));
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
  const candidate = { _id: id, type: { $in: PAYMENT_RECEIPT_TYPES } };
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
    if (paymentDate !== undefined || paymentTime !== undefined || channel !== current.paymentMethod && current.paymentMethod !== "mixed")
      throw new ApiError(400, "Review cannot change the recorded method or payment date");
    const part = current.verification[channel];
    const entry = part.collectionEvidence.find(entry => String(entry._id) === existingCollectionId);
    if (part.verifiedAmount !== expectedVerifiedAmount)
      throw new ApiError(409, "Verification changed. Refresh before reviewing again.");
    if (!entry?.canReconcile || paise(entry.amount) !== paise(amount))
      throw new ApiError(409, "This collection cannot be confirmed safely. Review its allocation and ledger first.");
    const now = new Date();
    const name = optionalText(user.fullName) || optionalText(user.name) || optionalText(user.username);
    const index = payment.collectionHistory.findIndex(entry => String(entry._id) === existingCollectionId);
    const reviewFilter = {
      _id: payment._id,
      ...await upiScope(user, { candidate }),
      // Include the entire evidence and allocation snapshot: two reviews or a
      // concurrent collection must never overwrite each other's audit.
      ...Object.fromEntries(fields.split(/\s+/).filter(key => !["bookingId", "customer", "vehicle", "createdBy", "lastCollectedByName", "lastCollectedAt", "collectionHistory", "note", "recordedByName"].includes(key))
        .map(key => [key, payment[key] === undefined ? { $exists: false } : payment[key]])),
      // Wrap the stored array so Mongoose does not hydrate/default legacy
      // subdocuments while casting the literal used for snapshot equality.
      $expr: { $and: [relationshipGuard, { $eq: [{ $ifNull: ["$collectionHistory", []] }, { $literal: payment.collectionHistory }] }] },
    };
    const saved = await PaymentHistory.findOneAndUpdate(reviewFilter, {
      $set: { verificationStatus: paise(current.verifiedAmount) + paise(amount) === paise(current.upiAmount) ? "verified" : "partially_verified",
        [`collectionHistory.${index}.verification`]: {
        verifiedBy: user._id, verifiedByName: name, verifiedAt: now, note: optionalText(note),
      } },
      $inc: { __v: 1 },
    }, { new: true, runValidators: true }).select(fields).lean();
    if (!saved) throw new ApiError(409, "Payment changed during review. Refresh and try again.");
    const updated = upiPaymentRow(saved).verification[channel];
    return { success: true, data: { paymentId: id, channel, transactionAmount: amount,
      verifiedAmount: updated.verifiedAmount, remainingAmount: updated.remainingAmount,
      verifiedBy: name, verifiedAt: now, existingCollectionId, verificationStatus: saved.verificationStatus,
      payment: upiPaymentRow(saved),
    }, view: null };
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
        [fromKey]: 0,
        [toKey]: (fromAmount + toAmount) / 100,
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
      "This payment needs reconciliation before verification",
    );
  if (paise(amount) > paise(portion.remainingAmount))
    throw new ApiError(400, "Amount exceeds the unverified UPI portion");
  const now = new Date(),
    name = optionalText(user.fullName) || optionalText(user.name) || optionalText(user.username);
  const total = (paise(portion.verifiedAmount) + paise(amount)) / 100;
  const set = { verificationStatus: paise(row.verifiedAmount) + paise(amount) === paise(row.upiAmount) ? "verified" : "partially_verified" };
  if (channel === "phonepe") {
    set.collectedPhonePe = total;
    set.isPhonePeCollected = total === portion.amount;
  }
  if (row.paymentMethod === channel)
    Object.assign(set, {
      collectedAmount: total,
      isCollected: total === portion.amount,
      lastCollectedAt: now,
      lastCollectedBy: user._id,
      lastCollectedByName: name,
    });
  // An eligible pure GPay/Razorpay row with a nonzero PhonePe counter has
  // already passed the exact legacy-mirror checks above. Keep that existing
  // mirror in sync on partial verification, without creating a PhonePe event.
  if (["gpay", "razorpay"].includes(channel) && row.paymentMethod === channel &&
      paise(payment.collectedPhonePe ?? 0) > 0) {
    set.collectedPhonePe = total;
    set.isPhonePeCollected = total === portion.amount;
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
      "paymentMethod",
      "paymentBreakdown",
      "customPaymentDate",
      "paymentDate",
      "paymentTime",
      "source",
      "verificationStatus",
    ].map((key) => [key, stored(payment[key])]),
  );
  const update = { ...changes, ...set };
  const hasAdjustment = Object.keys(adjustment).length > 0;
  const saved = await PaymentHistory.findOneAndUpdate(
    {
      _id: id,
      ...await upiScope(user, { candidate }),
      ...guard,
      $expr: { $and: [relationshipGuard, {
        $eq: [
          { $size: { $ifNull: ["$collectionHistory", []] } },
          (payment.collectionHistory || []).length,
        ],
      }] },
    },
    {
      ...(Object.keys(update).length ? { $set: update } : {}),
      $inc: { __v: 1 },
      $push: {
        collectionHistory: {
          channel,
          amount,
          collectedBy: user._id,
          collectedByName: name,
          collectedAt: now,
          verification: { verifiedBy: user._id, verifiedByName: name, verifiedAt: now, note: optionalText(note) },
          note: note.trim(),
          ...(hasAdjustment ? { adjustment } : {}),
        },
      },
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
