import Booking from "../models/booking.model.js";
import Customer from "../models/customer.model.js";
import Handover from "../models/handover.model.js";
import Lead from "../models/lead.model.js";

const LOOKUP_CACHE_TTL_MS = 15000;
const LOOKUP_CACHE_MAX = 500;
const profileLookupCache = new Map();

export function invalidateCustomerLookupCache(mobileNumber) {
  if (!mobileNumber) {
    profileLookupCache.clear();
    return;
  }
  const { sanitized } = getMobileVariants(mobileNumber);
  if (sanitized) profileLookupCache.delete(sanitized);
}

/**
 * Normalizes a customer mobile number into a 10-digit Indian mobile and search variants.
 */
export function getMobileVariants(mobileNumber, fieldPath = "mobileNumber") {
  const raw = String(mobileNumber || "").trim();
  const sanitized = raw
    .replace(/\D/g, "")
    .replace(/^(?:91|0)(?=\d{10}$)/, "");
  const variants = Array.from(
    new Set(
      [
        sanitized,
        raw,
        sanitized ? `+91${sanitized}` : "",
        sanitized ? `91${sanitized}` : "",
        sanitized ? `+91 ${sanitized}` : "",
        sanitized ? `+91-${sanitized}` : "",
        sanitized ? `91-${sanitized}` : "",
        sanitized ? `0${sanitized}` : "",
      ].filter(Boolean),
    ),
  );

  const buildExactOrClauses = (targetField = fieldPath) =>
    variants.length ? [{ [targetField]: { $in: variants } }] : [];

  const buildOrClauses = (targetField = fieldPath, { includeRegex = true } = {}) => {
    const clauses = buildExactOrClauses(targetField);
    if (includeRegex && /^\d{10}$/.test(sanitized)) {
      clauses.push({ [targetField]: { $regex: `${sanitized}$` } });
    }
    return clauses;
  };

  return {
    raw,
    sanitized,
    variants,
    exactOrClauses: buildExactOrClauses(fieldPath),
    orClauses: buildOrClauses(fieldPath),
    buildExactOrClauses,
    buildOrClauses,
  };
}

const cleanText = (val) => String(val || "").trim();

export function normalizeCustomerOrigin(val) {
  const s = cleanText(val).toLowerCase().replace(/[\s_-]+/g, "");
  if (!s) return "";
  if (s === "local") return "local";
  if (s === "northeast" || s === "ne") return "northeast";
  if (s === "outsider" || s === "outside" || s === "other") return "outsider";
  return "";
}

function cleanCustomerName(val) {
  const s = cleanText(val);
  if (!s || s.toLowerCase() === "new customer") return "";
  return s;
}

const cleanAadhaar = (val) => String(val || "").replace(/\D/g, "");
const cleanDrivingLicense = (val) => cleanText(val).toUpperCase();

async function queryAndMergeRecords({
  sanitized,
  bookingOr,
  handoverOr,
  existingCustomers = null,
}) {
  const [handovers, bookings, leads, customers] = await Promise.all([
    Handover.find({ $or: handoverOr, isDeleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(10)
      .select("customer identity createdAt")
      .lean(),
    Booking.find({ $or: bookingOr, isDeleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(15)
      .select(
        "customerName mobileNumber alternateMobileNumber occupation origin aadhaarNumber drivingLicenseNumber bookingSource createdAt",
      )
      .lean(),
    Lead.find({ $or: bookingOr, isDeleted: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(5)
      .select(
        "customerName mobileNumber booking.alternateMobileNumber booking.occupation booking.aadhaarNumber booking.drivingLicenseNumber createdAt",
      )
      .lean(),
    existingCustomers
      ? Promise.resolve(existingCustomers)
      : Customer.find({ $or: bookingOr })
          .sort({ createdAt: -1 })
          .limit(5)
          .select("customerName mobileNumber createdAt")
          .lean(),
  ]);

  const candidates = [
    ...(handovers || []).map((h) => ({
      source: "handover",
      rank: 3,
      ts: new Date(h.createdAt || 0).getTime() || 0,
      customerName: cleanCustomerName(h.customer?.fullName),
      alternateMobileNumber: cleanText(h.customer?.alternateMobileNumber),
      occupation: cleanText(h.customer?.occupation),
      origin: normalizeCustomerOrigin(h.customer?.origin),
      aadhaarNumber: cleanAadhaar(h.identity?.aadhaarNumber),
      drivingLicenseNumber: cleanDrivingLicense(h.identity?.drivingLicenseNumber),
    })),
    ...(bookings || []).map((b) => ({
      source: "booking",
      rank: 2,
      ts: new Date(b.createdAt || 0).getTime() || 0,
      customerName: cleanCustomerName(b.customerName),
      alternateMobileNumber: cleanText(b.alternateMobileNumber),
      occupation: cleanText(b.occupation),
      origin: normalizeCustomerOrigin(b.origin),
      aadhaarNumber: cleanAadhaar(b.aadhaarNumber),
      drivingLicenseNumber: cleanDrivingLicense(b.drivingLicenseNumber),
    })),
    ...(leads || []).map((l) => ({
      source: "lead",
      rank: 1,
      ts: new Date(l.createdAt || 0).getTime() || 0,
      customerName: cleanCustomerName(l.customerName),
      alternateMobileNumber: cleanText(l.booking?.alternateMobileNumber),
      occupation: cleanText(l.booking?.occupation),
      origin: "",
      aadhaarNumber: cleanAadhaar(l.booking?.aadhaarNumber),
      drivingLicenseNumber: cleanDrivingLicense(l.booking?.drivingLicenseNumber),
    })),
    ...(customers || []).map((c) => ({
      source: "customer",
      rank: 0,
      ts: new Date(c.createdAt || 0).getTime() || 0,
      customerName: cleanCustomerName(c.customerName),
      alternateMobileNumber: "",
      occupation: "",
      origin: "",
      aadhaarNumber: "",
      drivingLicenseNumber: "",
    })),
  ];

  candidates.sort((a, b) => b.ts - a.ts || b.rank - a.rank);

  const pickFirst = (key, validator = Boolean) => {
    for (const item of candidates) {
      const val = item[key];
      if (val && validator(val)) {
        return { value: val, source: item.source };
      }
    }
    return { value: "", source: null };
  };

  const nameMatch = pickFirst("customerName");
  const altMatch = pickFirst("alternateMobileNumber");
  const occMatch = pickFirst("occupation");
  const originMatch = pickFirst("origin");
  const exactAadhaar = pickFirst("aadhaarNumber", (v) => /^\d{12}$/.test(v));
  const aadhaarMatch = exactAadhaar.value ? exactAadhaar : pickFirst("aadhaarNumber");
  const dlMatch = pickFirst("drivingLicenseNumber");

  const profile = {
    customerName: nameMatch.value,
    mobileNumber: sanitized,
    alternateMobileNumber: altMatch.value,
    occupation: occMatch.value,
    origin: originMatch.value,
    aadhaarNumber: aadhaarMatch.value,
    drivingLicenseNumber: dlMatch.value,
  };

  const source =
    aadhaarMatch.source ||
    dlMatch.source ||
    altMatch.source ||
    occMatch.source ||
    originMatch.source ||
    nameMatch.source ||
    null;

  const found = Boolean(
    profile.customerName ||
      profile.alternateMobileNumber ||
      profile.occupation ||
      profile.origin ||
      profile.aadhaarNumber ||
      profile.drivingLicenseNumber,
  );

  return { found, source, profile };
}

/**
 * Looks up the most recent returning customer profile across Handovers, Bookings, Leads, and Customers.
 */
export async function lookupCustomerProfileByMobile(
  rawMobile,
  { existingCustomers = null, bypassCache = false } = {},
) {
  const {
    sanitized,
    variants,
    buildExactOrClauses,
    buildOrClauses,
  } = getMobileVariants(rawMobile);
  const emptyProfile = {
    customerName: "",
    mobileNumber: sanitized,
    alternateMobileNumber: "",
    occupation: "",
    origin: "",
    aadhaarNumber: "",
    drivingLicenseNumber: "",
  };

  if (!/^\d{10}$/.test(sanitized) && variants.length === 0) {
    return { found: false, source: null, profile: emptyProfile };
  }

  if (!bypassCache && /^\d{10}$/.test(sanitized)) {
    const cached = profileLookupCache.get(sanitized);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  let result = await queryAndMergeRecords({
    sanitized,
    bookingOr: buildExactOrClauses("mobileNumber"),
    handoverOr: buildExactOrClauses("customer.mobileNumber"),
    existingCustomers,
  });

  if (!result.found && /^\d{10}$/.test(sanitized)) {
    result = await queryAndMergeRecords({
      sanitized,
      bookingOr: buildOrClauses("mobileNumber", { includeRegex: true }),
      handoverOr: buildOrClauses("customer.mobileNumber", { includeRegex: true }),
      existingCustomers,
    });
  }

  if (/^\d{10}$/.test(sanitized)) {
    if (profileLookupCache.size >= LOOKUP_CACHE_MAX) {
      const oldestKey = profileLookupCache.keys().next().value;
      if (oldestKey) profileLookupCache.delete(oldestKey);
    }
    profileLookupCache.set(sanitized, {
      expiresAt: Date.now() + LOOKUP_CACHE_TTL_MS,
      value: result,
    });
  }

  return result;
}
