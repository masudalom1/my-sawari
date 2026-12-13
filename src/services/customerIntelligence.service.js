import axios from "axios";
import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";
import Booking from "../models/booking.model.js";
import Customer from "../models/customer.model.js";
import CustomerActivity from "../models/customerActivity.model.js";
import ExtendBooking from "../models/extendBooking.model.js";
import Handover from "../models/handover.model.js";
import Membership from "../models/membership.model.js";
import RefundRequest from "../models/refundRequest.model.js";
import User from "../models/user.model.js";
import Vehicle from "../models/vehicle.model.js";
import AnalyticsAbTest from "../models/analyticsAbTest.model.js";
import AnalyticsCampaignLog from "../models/analyticsCampaignLog.model.js";
import {
  BookingHold,
  CustomerAppLead,
  CustomerDevice,
  NotificationCampaign,
  Offer,
  OfferClaim,
  OtpAudit,
  Referral,
  Review,
  SecurityEvent,
  SecurityIncident,
} from "../models/customerIntelligenceModels.js";
import { currentIndiaDate, resolveIndiaDateRange, shiftIndiaDate } from "../utils/indiaDateRange.js";
import {
  buildCustomerIntelligenceReport,
  evaluateAbTestVariantPair,
  normalizeMobile,
  normalizeOrigin,
} from "./customerIntelligenceEngine.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_FRESH_MS = 60_000;
const CACHE_STALE_MS = 10 * 60_000;
const reportCache = new Map();
const inFlightLoads = new Map();

export function clearIntelligenceCache() {
  reportCache.clear();
}

function getCacheEntry(key) {
  const entry = reportCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.storedAt;
  if (age > CACHE_STALE_MS) {
    reportCache.delete(key);
    return null;
  }
  return { data: entry.data, isStale: age > CACHE_FRESH_MS };
}

function setCacheEntry(key, data) {
  reportCache.set(key, { data, storedAt: Date.now() });
  if (reportCache.size > 24) {
    const oldest = reportCache.keys().next().value;
    if (oldest) reportCache.delete(oldest);
  }
}

/**
 * Runs promise-returning task factories with a strict concurrency cap so shared
 * MongoDB Atlas clusters never suffer CPU/connection-pool saturation spikes.
 */
async function runPooled(tasks, concurrency = 3) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx]();
    }
  });
  await Promise.all(workers);
  return results;
}

function isMongoAuthorizationError(error) {
  return (
    error?.code === 13 ||
    error?.code === 18 ||
    ["Unauthorized", "AuthenticationFailed"].includes(error?.codeName) ||
    /not authorized|unauthorized/i.test(error?.message || "")
  );
}

function isCollectionMissing(error) {
  return (
    error?.code === 26 ||
    error?.codeName === "NamespaceNotFound" ||
    /collection .* does not exist|ns does not exist/i.test(error?.message || "")
  );
}

export function resolveCompanyId(user) {
  const scope =
    user?.company?._id ||
    user?.company ||
    user?.createdBy?._id ||
    user?.createdBy ||
    user?._id;
  return mongoose.isObjectIdOrHexString(scope)
    ? new mongoose.Types.ObjectId(scope)
    : null;
}

function companyScopeFilter(user, companyId) {
  return user?.role === "SUPER_ADMIN" ? {} : { company: companyId };
}

async function safeQuery(label, promiseFactory, availabilityMap) {
  try {
    const data = await promiseFactory();
    const len = Array.isArray(data) ? data.length : data ? 1 : 0;
    availabilityMap[label] = { status: len ? "available" : "empty", count: len };
    return data;
  } catch (error) {
    if (isCollectionMissing(error)) {
      availabilityMap[label] = { status: "unavailable", reason: "collection_missing" };
      return [];
    }
    if (isMongoAuthorizationError(error)) {
      availabilityMap[label] = { status: "denied", reason: "read_denied" };
      return [];
    }
    availabilityMap[label] = { status: "unavailable", reason: "query_error" };
    return [];
  }
}

function parseRange(query = {}) {
  if (query.from === undefined && query.to === undefined) {
    const today = currentIndiaDate();
    const from = shiftIndiaDate(today, -29);
    return resolveIndiaDateRange({ from, to: today });
  }
  const range = resolveIndiaDateRange(query);
  const days = (range.endExclusive.getTime() - range.start.getTime()) / DAY_MS;
  if (days > 366) {
    throw new ApiError(400, "Reporting range cannot exceed 366 days");
  }
  return range;
}

function expandMobileVariants(customers) {
  const variants = new Set();
  for (const c of customers) {
    const m = normalizeMobile(c.mobileNumber);
    if (!m) continue;
    variants.add(m);
    variants.add(`+91${m}`);
    variants.add(`91${m}`);
    variants.add(`0${m}`);
  }
  return [...variants];
}

async function loadFastActivitySummary(rangeStart, rangeEndExclusive) {
  const [actionRows, customerActionRows, guestSessionRows, recentFeed, timeSlotRows, viewCarRows] =
    await runPooled(
      [
        () =>
          CustomerActivity.aggregate([
            { $group: { _id: "$action", count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 20 },
          ]),
        () =>
          CustomerActivity.aggregate([
            { $match: { customerId: { $ne: null } } },
            { $group: { _id: { a: "$action", c: "$customerId" }, count: { $sum: 1 }, lastAt: { $max: "$createdAt" } } },
          ]),
        () =>
          CustomerActivity.aggregate([
            { $match: { customerId: null, sessionId: { $type: "string", $ne: "" } } },
            { $group: { _id: "$sessionId", count: { $sum: 1 }, lastAt: { $max: "$createdAt" }, firstAt: { $min: "$createdAt" } } },
            { $sort: { lastAt: -1 } },
            { $limit: 200 },
          ]),
        () =>
          CustomerActivity.find({})
            .sort({ _id: -1 })
            .limit(120)
            .select("customerId mobileNumber sessionId action screen details.carName details.vehicleName details.carId details.vehicleId details.destination details.locationName details.query details.amount createdAt")
            .lean(),
        () =>
          CustomerActivity.aggregate([
            {
              $group: {
                _id: {
                  wd: { $dayOfWeek: { date: "$createdAt", timezone: "Asia/Kolkata" } },
                  hr: { $hour: { date: "$createdAt", timezone: "Asia/Kolkata" } },
                },
                count: { $sum: 1 },
              },
            },
          ]),
        () =>
          CustomerActivity.aggregate([
            { $match: { action: { $in: ["view_car", "click_car", "trip_search", "view_destination", "search_query"] } } },
            {
              $group: {
                _id: {
                  a: "$action",
                  c: "$customerId",
                  vid: { $ifNull: ["$details.vehicleId", "$details.carId"] },
                  car: "$details.carName",
                  dest: { $ifNull: ["$details.destination", { $ifNull: ["$details.locationName", "$details.query"] }] },
                },
                count: { $sum: 1 },
                lastAt: { $max: "$createdAt" },
              },
            },
          ]),
      ],
      3,
    );

  const actionCounts = (actionRows || [])
    .filter((r) => r._id && !String(r._id).startsWith("sent_"))
    .map((r) => ({ action: r._id, count: r.count }));
  const totalEvents = actionCounts.reduce((s, r) => s + r.count, 0);

  // Funnel actor stages across window
  const windowActors = {
    active: new Set(),
    searched: new Set(),
    viewedCar: new Set(),
    checkout: new Set(),
  };

  const virtualActivities = [];
  for (const row of customerActionRows || []) {
    const action = row._id?.a;
    if (!action || String(action).startsWith("sent_")) continue;
    const cid = row._id?.c;
    const lastAt = row.lastAt;
    virtualActivities.push({
      customerId: cid,
      action,
      createdAt: lastAt,
      _aggCount: row.count,
    });
    if (lastAt && new Date(lastAt) >= rangeStart && new Date(lastAt) < rangeEndExclusive) {
      const k = `c:${cid}`;
      if (["APP_OPENED", "view_screen", "search_query", "trip_search", "view_car", "click_car", "select_dates", "initiate_checkout"].includes(action)) windowActors.active.add(k);
      if (["search_query", "trip_search", "select_dates", "select_location", "apply_filter"].includes(action)) windowActors.searched.add(k);
      if (["view_car", "click_car"].includes(action)) windowActors.viewedCar.add(k);
      if (["initiate_checkout", "payment_started", "check_availability"].includes(action)) windowActors.checkout.add(k);
    }
  }

  for (const g of guestSessionRows || []) {
    virtualActivities.push({
      customerId: null,
      sessionId: g._id,
      action: "APP_OPENED",
      createdAt: g.lastAt,
      _aggCount: g.count,
    });
    if (g.lastAt && new Date(g.lastAt) >= rangeStart && new Date(g.lastAt) < rangeEndExclusive) {
      windowActors.active.add(`s:${g._id}`);
    }
  }

  const viewsByVehicle = {};
  for (const row of viewCarRows || []) {
    const a = row._id?.a;
    if (!a) continue;
    if (["view_car", "click_car"].includes(a)) {
      const vid = row._id?.vid ? String(row._id.vid) : null;
      if (vid) viewsByVehicle[vid] = (viewsByVehicle[vid] || 0) + (row.count || 1);
      if (row._id?.c && (row._id?.vid || row._id?.car)) {
        virtualActivities.push({
          customerId: row._id.c,
          action: a,
          details: { vehicleId: row._id.vid, carName: row._id.car },
          createdAt: row.lastAt,
          _aggCount: row.count,
        });
      }
    } else if (row._id?.dest) {
      virtualActivities.push({
        customerId: row._id?.c || null,
        action: a,
        details: { destination: row._id.dest, query: row._id.dest },
        createdAt: row.lastAt,
        _aggCount: row.count,
      });
    }
  }

  // Combine virtual aggregated records with recent raw docs (for live feed)
  const seenRecentIds = new Set();
  const combinedActivities = [];
  for (const r of recentFeed || []) {
    seenRecentIds.add(String(r._id));
    combinedActivities.push(r);
  }
  for (const va of virtualActivities) {
    combinedActivities.push(va);
  }

  return {
    activities: combinedActivities,
    activityAggregates: {
      totalEvents,
      totalGuestSessions: (guestSessionRows || []).length,
      actionCounts: actionCounts.slice(0, 12),
      viewsByVehicle,
      byTimeSlot: timeSlotRows || [],
      funnelUnique: {
        active: windowActors.active.size,
        searched: windowActors.searched.size,
        viewedCar: windowActors.viewedCar.size,
        checkout: windowActors.checkout.size,
      },
    },
  };
}

async function loadBookingFleetRollups(scopeFilter, rangeStart, rangeEndExclusive) {
  const baseMatch = { ...scopeFilter, isDeleted: { $ne: true } };
  const validMatch = { ...baseMatch, status: { $ne: "cancelled" } };

  const [totalsRows, byVehicleRows, byMonthRows, byTimeSlotRows, byDestinationRows, cancelReasonRows] =
    await runPooled(
      [
        () =>
          Booking.aggregate([
            { $match: baseMatch },
            {
              $group: {
                _id: null,
                validCount: { $sum: { $cond: [{ $ne: ["$status", "cancelled"] }, 1, 0] } },
                cancelledCount: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
                validRev: {
                  $sum: {
                    $cond: [
                      { $ne: ["$status", "cancelled"] },
                      { $ifNull: ["$payment.totalAmount", { $ifNull: ["$quotationAmount", 0] }] },
                      0,
                    ],
                  },
                },
                appCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$bookingSource", "customer_app"] }] }, 1, 0] } },
                appRev: {
                  $sum: {
                    $cond: [
                      { $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$bookingSource", "customer_app"] }] },
                      { $ifNull: ["$payment.totalAmount", { $ifNull: ["$quotationAmount", 0] }] },
                      0,
                    ],
                  },
                },
                operationCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$bookingSource", "operation_app"] }] }, 1, 0] } },
                dashboardCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$bookingSource", "dashboard"] }] }, 1, 0] } },
                driverModeCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$driverMode", "With Driver"] }] }, 1, 0] } },
                pickupDropCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $eq: ["$pickupDropRequired", true] }] }, 1, 0] } },
                multiDayCount: { $sum: { $cond: [{ $and: [{ $ne: ["$status", "cancelled"] }, { $gte: ["$totalDays", 3] }] }, 1, 0] } },
                windowConfirmedCount: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $ne: ["$status", "cancelled"] },
                          { $gte: ["$createdAt", rangeStart] },
                          { $lt: ["$createdAt", rangeEndExclusive] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
              },
            },
          ]),
        () =>
          Booking.aggregate([
            { $match: validMatch },
            {
              $group: {
                _id: "$vehicleId",
                bookings: { $sum: 1 },
                rev: { $sum: { $ifNull: ["$payment.totalAmount", { $ifNull: ["$quotationAmount", 0] }] } },
                days: { $sum: { $max: [1, { $ifNull: ["$totalDays", 1] }] } },
                disc: { $sum: { $ifNull: ["$payment.discountAmount", { $ifNull: ["$discountAmount", 0] }] } },
                windowBookings: {
                  $sum: { $cond: [{ $and: [{ $gte: ["$createdAt", rangeStart] }, { $lt: ["$createdAt", rangeEndExclusive] }] }, 1, 0] },
                },
                windowDays: {
                  $sum: {
                    $cond: [
                      { $and: [{ $gte: ["$createdAt", rangeStart] }, { $lt: ["$createdAt", rangeEndExclusive] }] },
                      { $max: [1, { $ifNull: ["$totalDays", 1] }] },
                      0,
                    ],
                  },
                },
              },
            },
          ]),
        () =>
          Booking.aggregate([
            { $match: validMatch },
            {
              $group: {
                _id: { m: { $dateToString: { format: "%Y-%m", date: { $ifNull: ["$fromDate", "$createdAt"] }, timezone: "Asia/Kolkata" } } },
                bookings: { $sum: 1 },
                rev: { $sum: { $ifNull: ["$payment.totalAmount", { $ifNull: ["$quotationAmount", 0] }] } },
              },
            },
            { $sort: { "_id.m": -1 } },
            { $limit: 12 },
          ]),
        () =>
          Booking.aggregate([
            { $match: validMatch },
            {
              $group: {
                _id: {
                  wd: { $dayOfWeek: { date: { $ifNull: ["$fromDate", "$createdAt"] }, timezone: "Asia/Kolkata" } },
                  hr: { $hour: { date: { $ifNull: ["$fromDate", "$createdAt"] }, timezone: "Asia/Kolkata" } },
                },
                count: { $sum: 1 },
              },
            },
          ]),
        () =>
          Booking.aggregate([
            { $match: { ...validMatch, destination: { $type: "string", $ne: "" } } },
            {
              $group: {
                _id: { $toLower: "$destination" },
                name: { $first: "$destination" },
                bookings: { $sum: 1 },
                rev: { $sum: { $ifNull: ["$payment.totalAmount", { $ifNull: ["$quotationAmount", 0] }] } },
                pickupCharges: { $sum: { $ifNull: ["$pickup.charge", 0] } },
              },
            },
            { $sort: { bookings: -1 } },
            { $limit: 15 },
          ]),
        () =>
          Booking.aggregate([
            { $match: { ...baseMatch, status: "cancelled" } },
            { $group: { _id: { $ifNull: ["$cancellationReason", "Reason not specified"] }, count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 6 },
          ]),
      ],
      3,
    );

  return {
    totals: totalsRows?.[0] || null,
    byVehicle: byVehicleRows || [],
    byMonth: byMonthRows || [],
    byTimeSlot: byTimeSlotRows || [],
    byDestination: byDestinationRows || [],
    cancellationReasons: cancelReasonRows || [],
  };
}

async function loadIntelligenceDatasets(user, range) {
  const companyId = resolveCompanyId(user);
  if (!companyId) {
    throw new ApiError(403, "Company scope could not be verified");
  }
  const scopeFilter = companyScopeFilter(user, companyId);
  const availability = {};
  const activitySince = new Date(Math.min(range.start.getTime(), Date.now() - 90 * DAY_MS));

  // Wave 1: Customers & Fleet Vehicles (needed to filter customerBookings cleanly!)
  const [customers, vehicles] = await runPooled(
    [
      () =>
        safeQuery(
          "customers",
          () =>
            Customer.find({})
              .select("customerName mobileNumber email status kycStatus walletBalance sawariCash signupIp membershipId referredBy lastActiveAt createdAt")
              .sort({ _id: -1 })
              .limit(3000)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "vehicles",
          () =>
            Vehicle.find({ ...scopeFilter, isDeleted: { $ne: true } })
              .select("vehicleName displayName vehicleNumber category vehicleType fuelType transmission pricePerDay status")
              .lean(),
          availability,
        ),
    ],
    2,
  );

  const customerIds = customers.map((c) => c._id);
  const customerMobileVariants = expandMobileVariants(customers);

  // Wave 2: Fast Rollups & App-Customer-Only Bookings (capped pool = 3 to keep Atlas blazing fast!)
  const [
    customerBookings,
    bookingFleetRollups,
    activityData,
    securityEventSummaryRows,
    devices,
    holds,
    handovers,
    memberships,
    offers,
    offerClaims,
    reviews,
    referrals,
    refunds,
    extensions,
    securityIncidents,
    otpAudits,
    customerAppLeads,
    notificationCampaigns,
    abTests,
    campaignLogs,
  ] = await runPooled(
    [
      () =>
        safeQuery(
          "bookings",
          () =>
            customerIds.length === 0
              ? Promise.resolve([])
              : Booking.find({
                  ...scopeFilter,
                  isDeleted: { $ne: true },
                  $or: [
                    { customerId: { $in: customerIds } },
                    { customer: { $in: customerIds } },
                    { bookedByCustomerId: { $in: customerIds } },
                    ...(customerMobileVariants.length ? [{ mobileNumber: { $in: customerMobileVariants } }] : []),
                  ],
                })
                  .select("customerId customer bookedByCustomerId mobileNumber origin vehicleId vehicleName status bookingSource destination tripType driverMode totalDays fromDate pickupDropRequired pickup.location pickup.charge cancellationReason payment.totalAmount payment.totalCollected payment.bookingAmountPaid payment.discountAmount discountAmount quotationAmount bookingAmount createdAt")
                  .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "bookingFleetRollups",
          () => loadBookingFleetRollups(scopeFilter, range.start, range.endExclusive),
          availability,
        ),
      () =>
        safeQuery(
          "customerActivity",
          () => loadFastActivitySummary(range.start, range.endExclusive),
          availability,
        ),
      () =>
        safeQuery(
          "securityEvents",
          () =>
            SecurityEvent.aggregate([
              {
                $group: {
                  _id: {
                    userId: "$userId",
                    actorId: "$actorId",
                    actorPhone: "$actorPhone",
                    severity: "$severity",
                    status: "$status",
                    deviceIdentifierHash: "$deviceIdentifierHash",
                  },
                  count: { $sum: 1 },
                },
              },
            ]),
          availability,
        ),
      () =>
        safeQuery(
          "customerDevices",
          () => CustomerDevice.find({}).select("customerId guestSessionId deviceType expoPushToken createdAt").lean(),
          availability,
        ),
      () =>
        safeQuery(
          "bookingHolds",
          () =>
            BookingHold.find({})
              .select("vehicleId customerId mobileNumber vehicleName totalDays tripType destination status amounts.totalAmount payment.totalAmount createdAt holdExpiresAt")
              .sort({ _id: -1 })
              .limit(500)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "handovers",
          () =>
            Handover.find({
              ...scopeFilter,
              "customer.origin": { $exists: true, $nin: ["", null] },
            })
              .select("customer.mobileNumber customer.origin createdAt")
              .sort({ _id: -1 })
              .limit(1000)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "memberships",
          () => Membership.find({}).select("customerId plan activatedAt expiresAt totalSaved revokedAt createdAt").lean(),
          availability,
        ),
      () =>
        safeQuery(
          "offers",
          () =>
            Offer.find({})
              .select("type title code active offerStatus applicableType applicableCategories customerEligibility usedCount analytics createdAt expiryDate")
              .sort({ _id: -1 })
              .limit(100)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "offerClaims",
          () => OfferClaim.find({}).select("offerId customerId customerMobile couponCode vehicleId status claimedAt redeemedAt").limit(500).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "reviews",
          () => Review.find({}).select("userId carId rating placeVisited bookingId createdAt").limit(500).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "referrals",
          () => Referral.find({}).select("referrerId referredId referredMobile status commissionAmount createdAt").limit(500).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "refunds",
          () => RefundRequest.find(scopeFilter).select("customerId customerMobile amount source status createdAt").limit(500).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "extensions",
          () => ExtendBooking.find({}).select("customerId mobileNumber bookingId vehicleId additionalDays additionalAmount status createdAt").limit(500).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "securityIncidents",
          () =>
            SecurityIncident.find({})
              .select("incidentId title incidentType severity status affectedAccounts evidenceSummary lastObservedAt")
              .sort({ lastObservedAt: -1 })
              .limit(100)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "otpAudits",
          () => OtpAudit.find({ createdAt: { $gte: activitySince } }).select("phoneHash action ipAddress deviceId createdAt").limit(300).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "customerAppLeads",
          () => CustomerAppLead.find({}).select("mobileNumber customerName vehicleId vehicleName status totalAmount lastPageVisited createdAt").sort({ _id: -1 }).limit(300).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "notificationCampaigns",
          () => NotificationCampaign.find({}).select("title targetAudience targetOrigins matchedCustomerCount promoCode stats approvalStatus createdAt").sort({ _id: -1 }).limit(80).lean(),
          availability,
        ),
      () => safeQuery("abTests", () => AnalyticsAbTest.find(scopeFilter).sort({ _id: -1 }).limit(50).lean(), availability),
      () => safeQuery("campaignLogs", () => AnalyticsCampaignLog.find(scopeFilter).sort({ _id: -1 }).limit(50).lean(), availability),
    ],
    3,
  );

  // Convert grouped security events into compact synthetic rows + open summary
  const securityEvents = [];
  let securityOpenCount = 0;
  for (const row of securityEventSummaryRows || []) {
    if (row._id?.status === "OPEN") securityOpenCount += Number(row.count) || 0;
    if (row._id?.userId || row._id?.actorId || row._id?.actorPhone) {
      securityEvents.push({
        userId: row._id.userId,
        actorId: row._id.actorId,
        actorPhone: row._id.actorPhone,
        severity: row._id.severity,
        status: row._id.status,
        deviceIdentifierHash: row._id.deviceIdentifierHash,
      });
    }
  }

  return {
    companyId,
    availability,
    datasets: {
      customers,
      activities: activityData?.activities || [],
      activityAggregates: activityData?.activityAggregates || null,
      devices,
      bookings: customerBookings || [],
      bookingFleetRollups: bookingFleetRollups && !Array.isArray(bookingFleetRollups) ? bookingFleetRollups : null,
      holds,
      handovers,
      vehicles,
      memberships,
      offers,
      offerClaims,
      reviews,
      referrals,
      refunds,
      extensions,
      securityEvents,
      securityEventAggregates: { openCount: securityOpenCount },
      securityIncidents,
      otpAudits,
      customerAppLeads,
      notificationCampaigns,
      abTests,
      campaignLogs,
    },
  };
}

async function computeAndCacheReport(user, range, cacheKey) {
  if (inFlightLoads.has(cacheKey)) {
    return inFlightLoads.get(cacheKey);
  }
  const promise = (async () => {
    try {
      const { availability, datasets } = await loadIntelligenceDatasets(user, range);
      const report = buildCustomerIntelligenceReport({
        ...datasets,
        rangeStart: range.start,
        rangeEnd: new Date(range.endExclusive.getTime() - 1),
        availability,
      });
      const sliced = {
        ...report,
        customerDirectory: report.customerDirectory.slice(0, 150),
        guestInstalls: report.guestInstalls.slice(0, 100),
      };
      setCacheEntry(cacheKey, sliced);
      return sliced;
    } finally {
      inFlightLoads.delete(cacheKey);
    }
  })();
  inFlightLoads.set(cacheKey, promise);
  return promise;
}

export async function getIntelligenceSuite(user, query = {}) {
  const range = parseRange(query);
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");

  const cacheKey = `${user?.role === "SUPER_ADMIN" ? "ALL" : String(companyId)}:${range.from}:${range.to}`;
  const forceRefresh = query.refresh === "1" || query.refresh === "true";
  if (!forceRefresh) {
    const cached = getCacheEntry(cacheKey);
    if (cached) {
      if (cached.isStale) {
        // Stale-while-revalidate: serve immediately and quietly refresh in background
        computeAndCacheReport(user, range, cacheKey).catch(() => {});
      }
      return cached.data;
    }
  }

  return computeAndCacheReport(user, range, cacheKey);
}

/**
 * Warms default 30-day SUPER_ADMIN intelligence cache silently after server boot
 * so first dashboard view opens instantaneously (<10ms).
 */
export async function warmDefaultIntelligenceCache() {
  try {
    const admin = await User.findOne({ role: "SUPER_ADMIN", accountStatus: "ACTIVE", deletedAt: null })
      .select("_id company createdBy role")
      .lean();
    if (!admin) return;
    await getIntelligenceSuite(admin, {});
  } catch {
    // Non-fatal background warm-up
  }
}

export async function getIntelligenceDirectory(user, query = {}) {
  const report = await getIntelligenceSuite(user, query);

  const actorType = query.actorType === "guest" ? "guest" : "registered";
  const segmentFilter = typeof query.segment === "string" ? query.segment.trim().toLowerCase() : "all";
  const originFilter = typeof query.origin === "string" ? query.origin.trim().toLowerCase() : "all";
  const search = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
  const sortBy = typeof query.sortBy === "string" ? query.sortBy : "lastActive";
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 25, 1), 100);

  let rows = actorType === "guest" ? [...report.guestInstalls] : [...report.customerDirectory];

  if (segmentFilter && segmentFilter !== "all") {
    rows = rows.filter((r) => r.segment === segmentFilter);
  }
  if (actorType !== "guest" && originFilter && originFilter !== "all") {
    rows = rows.filter((r) => r.origin === originFilter);
  }
  if (search) {
    rows = rows.filter(
      (r) =>
        String(r.name || "").toLowerCase().includes(search) ||
        String(r.mobile || "").toLowerCase().includes(search) ||
        String(r.preferredVehicle || "").toLowerCase().includes(search) ||
        String(r.topDestination || "").toLowerCase().includes(search),
    );
  }

  const sorters = {
    lastActive: (a, b) => new Date(b.lastActiveAt || 0).getTime() - new Date(a.lastActiveAt || 0).getTime(),
    spend: (a, b) => (b.totalSpend || 0) - (a.totalSpend || 0),
    intent: (a, b) => (b.intentScore || 0) - (a.intentScore || 0),
    churn: (a, b) => (b.churnScore || 0) - (a.churnScore || 0),
    fraud: (a, b) => (b.fraudScore || 0) - (a.fraudScore || 0),
    activity: (a, b) => (b.activityTotal || 0) - (a.activityTotal || 0),
  };
  rows.sort(sorters[sortBy] || sorters.lastActive);

  const total = rows.length;
  const skip = (page - 1) * limit;
  return {
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    actorType,
    summary: {
      totalRegistered: report.customerDirectory.length,
      totalGuests: report.guestInstalls.length,
      totalInstalls: report.customerDirectory.length + report.guestInstalls.length,
      segments: report.segmentation.segments,
    },
    data: rows.slice(skip, skip + limit),
  };
}

export async function getGlobalActivityExplorer(user, query = {}) {
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");

  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 40, 1), 100);
  const skip = (page - 1) * limit;
  const actionFilter = typeof query.action === "string" ? query.action.trim() : "";
  const actorType = typeof query.actorType === "string" ? query.actorType.trim() : "all";
  const search = typeof query.q === "string" ? query.q.trim() : "";

  const filter = {};
  if (actionFilter && actionFilter !== "all") {
    filter.action = actionFilter;
  }
  if (actorType === "registered") {
    filter.customerId = { $ne: null };
  } else if (actorType === "guest") {
    filter.customerId = null;
  }
  if (query.from && query.to) {
    const range = resolveIndiaDateRange({ from: query.from, to: query.to });
    filter.createdAt = { $gte: range.start, $lt: range.endExclusive };
  }
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    filter.$or = [
      { mobileNumber: regex },
      { sessionId: regex },
      { screen: regex },
      { "details.carName": regex },
      { "details.query": regex },
      { "details.destination": regex },
      { "details.locationName": regex },
    ];
  }

  try {
    const [events, total, actionFacets] = await Promise.all([
      CustomerActivity.find(filter)
        .select("customerId mobileNumber sessionId action screen details createdAt")
        .sort({ _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CustomerActivity.countDocuments(filter),
      CustomerActivity.aggregate([
        { $group: { _id: "$action", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 20 },
      ]),
    ]);

    const visibleEvents = events.filter((e) => !String(e.action || "").startsWith("sent_"));
    const customerIds = [
      ...new Set(visibleEvents.map((e) => (e.customerId ? String(e.customerId) : null)).filter(Boolean)),
    ];
    const customers = customerIds.length
      ? await Customer.find({ _id: { $in: customerIds } })
          .select("customerName mobileNumber")
          .lean()
      : [];
    const custMap = new Map(customers.map((c) => [String(c._id), c]));

    const rows = visibleEvents.map((e) => {
      const c = e.customerId ? custMap.get(String(e.customerId)) : null;
      return {
        id: String(e._id),
        actorType: c ? "registered" : "guest",
        customerId: c ? String(c._id) : e.customerId ? String(e.customerId) : null,
        customerName: c?.customerName || (e.sessionId ? `Guest (${e.sessionId.slice(-6)})` : "App User"),
        mobile: c?.mobileNumber || normalizeMobile(e.mobileNumber) || "",
        sessionId: e.sessionId || "",
        action: e.action || "",
        screen: e.screen || "",
        details: e.details || {},
        createdAt: e.createdAt,
      };
    });

    return {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      actions: actionFacets
        .filter((f) => f._id && !String(f._id).startsWith("sent_"))
        .map((f) => ({ action: f._id, count: f.count })),
      data: rows,
    };
  } catch (error) {
    if (isCollectionMissing(error) || isMongoAuthorizationError(error)) {
      return { page, limit, total: 0, totalPages: 1, actions: [], data: [] };
    }
    throw error;
  }
}

export async function getSingleAppUserIntelligence(user, id) {
  if (!mongoose.isObjectIdOrHexString(id)) {
    throw new ApiError(400, "Invalid customer id");
  }
  const customer = await Customer.findById(id)
    .select("customerName mobileNumber email status kycStatus walletBalance sawariCash signupIp membershipId referredBy lastActiveAt createdAt")
    .lean();
  if (!customer) {
    throw new ApiError(404, "Customer not found");
  }

  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");
  const scopeFilter = companyScopeFilter(user, companyId);

  const mobile = normalizeMobile(customer.mobileNumber);
  const mobileForms = mobile ? [mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`] : [];
  const availability = {};

  const activityQuery = {
    $or: [
      { customerId: customer._id },
      ...(mobileForms.length ? [{ customerId: null, mobileNumber: { $in: mobileForms } }] : []),
    ],
  };
  const bookingFilter = {
    ...scopeFilter,
    isDeleted: { $ne: true },
    $or: [
      { customerId: customer._id },
      { customer: customer._id },
      { bookedByCustomerId: customer._id },
      ...(mobileForms.length ? [{ mobileNumber: { $in: mobileForms } }] : []),
    ],
  };

  const [
    activitiesRaw,
    devices,
    bookings,
    holds,
    handovers,
    vehicles,
    membership,
    offers,
    offerClaims,
    reviews,
    referrals,
    refunds,
    extensions,
    securityEvents,
    securityIncidents,
    customerAppLeads,
  ] = await runPooled(
    [
      () =>
        safeQuery(
          "customerActivity",
          () =>
            CustomerActivity.find(activityQuery)
              .select("customerId mobileNumber sessionId action screen details createdAt")
              .sort({ _id: -1 })
              .limit(300)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "customerDevices",
          () => CustomerDevice.find({ customerId: customer._id }).select("customerId deviceType expoPushToken createdAt").lean(),
          availability,
        ),
      () =>
        safeQuery(
          "bookings",
          () =>
            Booking.find(bookingFilter)
              .select("customerId customer bookedByCustomerId mobileNumber origin vehicleId vehicleName status bookingSource destination tripType driverMode totalDays fromDate toDate pickupDropRequired pickup drop cancellationReason payment discountAmount quotationAmount bookingAmount createdAt")
              .sort({ _id: -1 })
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "bookingHolds",
          () =>
            BookingHold.find({
              $or: [{ customerId: customer._id }, ...(mobileForms.length ? [{ mobileNumber: { $in: mobileForms } }] : [])],
            })
              .sort({ _id: -1 })
              .limit(50)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "handovers",
          () =>
            Handover.find({
              ...scopeFilter,
              ...(mobileForms.length ? { "customer.mobileNumber": { $in: mobileForms } } : { _id: null }),
            })
              .select("customer.mobileNumber customer.origin createdAt")
              .sort({ _id: -1 })
              .limit(20)
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "vehicles",
          () =>
            Vehicle.find({ ...scopeFilter, isDeleted: { $ne: true } })
              .select("vehicleName displayName vehicleNumber category vehicleType fuelType transmission pricePerDay status")
              .lean(),
          availability,
        ),
      () =>
        safeQuery(
          "memberships",
          () => Membership.find({ customerId: customer._id }).select("customerId plan activatedAt expiresAt totalSaved revokedAt").lean(),
          availability,
        ),
      () =>
        safeQuery(
          "offers",
          () => Offer.find({ active: true }).select("type title code active applicableCategories customerEligibility analytics").limit(40).lean(),
          availability,
        ),
      () =>
        safeQuery(
          "offerClaims",
          () => OfferClaim.find({ customerId: customer._id }).sort({ _id: -1 }).limit(30).lean(),
          availability,
        ),
      () => safeQuery("reviews", () => Review.find({ userId: customer._id }).lean(), availability),
      () => safeQuery("referrals", () => Referral.find({ referrerId: customer._id }).lean(), availability),
      () =>
        safeQuery(
          "refunds",
          () =>
            RefundRequest.find({
              ...scopeFilter,
              $or: [{ customerId: customer._id }, ...(mobileForms.length ? [{ customerMobile: { $in: mobileForms } }] : [])],
            }).lean(),
          availability,
        ),
      () => safeQuery("extensions", () => ExtendBooking.find({ customerId: customer._id }).lean(), availability),
      () =>
        safeQuery(
          "securityEvents",
          () =>
            SecurityEvent.find({
              $or: [{ userId: String(customer._id) }, { actorId: String(customer._id) }, ...(mobileForms.length ? [{ actorPhone: { $in: mobileForms } }] : [])],
            })
              .sort({ _id: -1 })
              .limit(50)
              .lean(),
          availability,
        ),
      () => safeQuery("securityIncidents", () => SecurityIncident.find({ affectedAccounts: String(customer._id) }).lean(), availability),
      () =>
        safeQuery(
          "customerAppLeads",
          () =>
            mobileForms.length
              ? CustomerAppLead.find({ mobileNumber: { $in: mobileForms } }).sort({ _id: -1 }).limit(20).lean()
              : Promise.resolve([]),
          availability,
        ),
    ],
    4,
  );

  const activities = activitiesRaw.filter((a) => !String(a.action || "").startsWith("sent_"));

  const report = buildCustomerIntelligenceReport({
    customers: [customer],
    activities,
    devices,
    bookings,
    holds,
    handovers,
    vehicles,
    memberships: membership,
    offers,
    offerClaims,
    reviews,
    referrals,
    refunds,
    extensions,
    securityEvents,
    securityIncidents,
    customerAppLeads,
    availability,
  });

  const profile = report.customerDirectory[0];
  return {
    profile,
    rawActivityCount: activities.length,
    recentActivities: activities.slice(0, 120).map((a) => ({
      id: String(a._id),
      action: a.action,
      screen: a.screen || "",
      details: a.details || {},
      sessionId: a.sessionId || "",
      createdAt: a.createdAt,
    })),
    holds: holds.slice(0, 15).map((h) => ({
      id: String(h._id),
      vehicleName: h.vehicleName || "",
      status: h.status,
      destination: h.destination || "",
      totalDays: h.totalDays || 1,
      amount: Number(h?.amounts?.totalAmount || h?.payment?.totalAmount || 0),
      createdAt: h.createdAt,
      holdExpiresAt: h.holdExpiresAt,
    })),
    availability,
  };
}

export async function launchBehavioralCampaign(user, body = {}) {
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");

  const title = typeof body.title === "string" ? body.title.trim().slice(0, 140) : "";
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 500) : "";
  if (!title || !message) {
    throw new ApiError(400, "Campaign title and message are required");
  }

  const targetCustomerIds = Array.isArray(body.customerIds)
    ? [
        ...new Set(
          body.customerIds
            .map((id) => String(id || "").trim())
            .filter((id) => mongoose.isObjectIdOrHexString(id)),
        ),
      ].slice(0, 500)
    : [];

  let dispatchedCount = 0;
  let failedCount = 0;
  let deliveryStatus = "queued_local_only";

  if (process.env.CUSTOMER_BACKEND_URL && targetCustomerIds.length > 0) {
    const CHUNK = 15;
    for (let i = 0; i < targetCustomerIds.length; i += CHUNK) {
      const batch = targetCustomerIds.slice(i, i + CHUNK);
      const settled = await Promise.allSettled(
        batch.map((customerId) =>
          axios.post(
            `${process.env.CUSTOMER_BACKEND_URL}/api/notifications`,
            {
              target: "specific",
              customerId,
              title,
              body: message,
              payload: {
                pillar: body.pillar || "behavioral_marketing",
                triggerKey: body.triggerKey || "",
                promoCode: body.promoCode || "",
              },
            },
            {
              timeout: 5000,
              headers: { "x-admin-key": process.env.CUSTOMER_ADMIN_API_KEY || "" },
            },
          ),
        ),
      );
      for (const item of settled) {
        if (item.status === "fulfilled") dispatchedCount++;
        else failedCount++;
      }
    }
    if (dispatchedCount > 0 && failedCount === 0) deliveryStatus = "dispatched";
    else if (dispatchedCount > 0) deliveryStatus = "partial";
    else deliveryStatus = "failed";
  }

  const created = await AnalyticsCampaignLog.create({
    company: companyId,
    pillar: ["behavioral_marketing", "targeted_advertising", "retention", "cross_sell"].includes(body.pillar)
      ? body.pillar
      : "behavioral_marketing",
    triggerKey: typeof body.triggerKey === "string" ? body.triggerKey.trim().slice(0, 80) : "",
    targetSegment: typeof body.targetSegment === "string" ? body.targetSegment.trim().slice(0, 80) : "all",
    targetOrigin: ["all", "local", "northeast", "outsider"].includes(body.targetOrigin)
      ? body.targetOrigin
      : "all",
    title,
    message,
    promoCode: typeof body.promoCode === "string" ? body.promoCode.trim().slice(0, 40) : "",
    channel: process.env.CUSTOMER_BACKEND_URL ? "push_and_log" : "log_only",
    targetedCount: targetCustomerIds.length || Number(body.targetedCount) || 0,
    dispatchedCount,
    failedCount,
    deliveryStatus,
    targetCustomerIds,
    createdBy: user._id,
    createdByName: user.fullName || user.name || user.email || "Dashboard Analyst",
  });

  clearIntelligenceCache();
  return created.toObject();
}

export async function listAbTestsForCompany(user) {
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");
  const scopeFilter = companyScopeFilter(user, companyId);
  const rows = await AnalyticsAbTest.find(scopeFilter).sort({ _id: -1 }).limit(50).lean();
  return rows.map((t) => ({
    id: String(t._id),
    name: t.name,
    hypothesis: t.hypothesis,
    surface: t.surface,
    targetSegment: t.targetSegment,
    targetOrigin: t.targetOrigin,
    status: t.status,
    createdAt: t.createdAt,
    evaluation: evaluateAbTestVariantPair(t.variantA, t.variantB),
  }));
}

function sanitizeVariant(input = {}, fallbackKey, fallbackLabel) {
  return {
    key: typeof input.key === "string" && input.key.trim() ? input.key.trim().slice(0, 40) : fallbackKey,
    label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 120) : fallbackLabel,
    description: typeof input.description === "string" ? input.description.trim().slice(0, 300) : "",
    offerCode: typeof input.offerCode === "string" ? input.offerCode.trim().slice(0, 40) : "",
    impressions: Math.max(0, Number(input.impressions) || 0),
    clicks: Math.max(0, Number(input.clicks) || 0),
    conversions: Math.max(0, Number(input.conversions) || 0),
    revenue: Math.max(0, Number(input.revenue) || 0),
  };
}

export async function createAbTestForCompany(user, body = {}) {
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 140) : "";
  if (!name) throw new ApiError(400, "Experiment name is required");

  const created = await AnalyticsAbTest.create({
    company: companyId,
    name,
    hypothesis: typeof body.hypothesis === "string" ? body.hypothesis.trim().slice(0, 400) : "",
    surface: ["offer", "home_design", "recommendation", "notification", "pricing"].includes(body.surface)
      ? body.surface
      : "offer",
    targetSegment: typeof body.targetSegment === "string" ? body.targetSegment.trim().slice(0, 60) : "all",
    targetOrigin: normalizeOrigin(body.targetOrigin) === "unspecified" ? "all" : normalizeOrigin(body.targetOrigin),
    status: ["draft", "running", "paused", "completed"].includes(body.status) ? body.status : "running",
    variantA: sanitizeVariant(body.variantA, "A", "Control (Variant A)"),
    variantB: sanitizeVariant(body.variantB, "B", "Challenger (Variant B)"),
    createdBy: user._id,
    createdByName: user.fullName || user.name || user.email || "Dashboard Analyst",
  });

  clearIntelligenceCache();
  const obj = created.toObject();
  return {
    id: String(obj._id),
    ...obj,
    evaluation: evaluateAbTestVariantPair(obj.variantA, obj.variantB),
  };
}

export async function updateAbTestForCompany(user, id, body = {}) {
  const companyId = resolveCompanyId(user);
  if (!companyId) throw new ApiError(403, "Company scope could not be verified");
  if (!mongoose.isObjectIdOrHexString(id)) throw new ApiError(400, "Invalid experiment id");

  const scopeFilter = companyScopeFilter(user, companyId);
  const existing = await AnalyticsAbTest.findOne({ _id: id, ...scopeFilter });
  if (!existing) throw new ApiError(404, "A/B experiment not found");

  if (typeof body.status === "string" && ["draft", "running", "paused", "completed"].includes(body.status)) {
    existing.status = body.status;
    if (body.status === "completed" && !existing.endedAt) existing.endedAt = new Date();
  }
  if (body.variantA && typeof body.variantA === "object") {
    existing.variantA = sanitizeVariant({ ...existing.variantA.toObject(), ...body.variantA }, "A", "Control");
  }
  if (body.variantB && typeof body.variantB === "object") {
    existing.variantB = sanitizeVariant({ ...existing.variantB.toObject(), ...body.variantB }, "B", "Challenger");
  }
  await existing.save();

  clearIntelligenceCache();
  const obj = existing.toObject();
  return {
    id: String(obj._id),
    ...obj,
    evaluation: evaluateAbTestVariantPair(obj.variantA, obj.variantB),
  };
}
