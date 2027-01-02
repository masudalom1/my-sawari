import mongoose from "mongoose";
import { readRefundImage } from "../services/refundImages.js";
import { createHash } from "node:crypto";
import ApiError from "../utils/ApiError.js";
import Membership from "../models/membership.model.js";
import { lookupMembershipDiscount } from "../services/membershipPricing.js";
import { membershipStatusExpression } from "../services/membershipLifecycle.js";
import { bookingDuration, bookingRentalEditDelta, bookingTimeMinutes, bookingTimestamp, extraRentalDayChange } from "../../shared/bookingDuration.mjs";
import { formatBookingPaymentTime, validateBookingPaymentTime } from "../../shared/bookingPaymentTime.mjs";
import { validateNewBookingFields } from "../../shared/newBookingValidation.mjs";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { isBlockedByVehicleDeactivation, vehicleDeactivatedResponse } from "../../shared/vehicleDeactivation.mjs";
import { assertBookableUntil, withVehicleAvailabilityLock } from "../services/vehicleAvailability.js";
import { prepareBookingFareEdit, applyBookingFareEdit } from "../services/bookingFareEdit.js";
import Lead from "../models/lead.model.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";
import LeadHistory from "../models/leadHistory.model.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import { bookingEnquiryScope, indiaLeadDay } from "../services/leadManagement.service.js";
import Booking from "../models/booking.model.js";
import Customer from "../models/customer.model.js";
import Vehicle from "../models/vehicle.model.js";
import Maintenance from "../models/maintenance.model.js";
import User from "../models/user.model.js";
import PaymentHistory,{toBookingMonth} from "../models/paymentHistory.model.js";
import RefundRequest from "../models/refundRequest.model.js";
import { createRefundRequest } from "../services/createRefundRequest.js";
import { sendBookingCreatedMessage } from "../services/wati.service.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import CustomerActivity from "../models/customerActivity.model.js";
import { normalizeMobileNumber, findCustomerByMobile } from "../services/membershipLookup.js";
import { resolveBookingCustomerSelection } from "../services/bookingCustomerLookup.service.js";
import { getCurrentRefundableBalance } from "../services/refundBalance.js";

const dashboardCache = new Map();
const CACHE_TTL_MS = 8000;

export const invalidateBookingsCache = () => dashboardCache.clear();

const REFUND_METHODS = new Set(["cash", "phonepe", "razorpay", "gpay"]);
const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

function normalizeCancellationInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Invalid cancellation details.");
  }

  if (body.reason !== undefined && typeof body.reason !== "string") {
    throw new ApiError(400, "Cancellation reason must be text.");
  }
  const reason = String(body.reason || "").trim();
  if (reason.length > 500) {
    throw new ApiError(400, "Cancellation reason must be 500 characters or less.");
  }

  if (body.refund == null) return { reason, refund: null };
  if (typeof body.refund !== "object" || Array.isArray(body.refund)) {
    throw new ApiError(400, "Invalid refund details.");
  }

  const amount = Number(body.refund.amount);
  if (!["number", "string"].includes(typeof body.refund.amount) ||
    !Number.isFinite(amount) || amount <= 0 || roundMoney(amount) !== amount) {
    throw new ApiError(400, "Refund amount must be a positive amount with up to two decimals.");
  }

  const method = String(body.refund.method || "").trim().toLowerCase();
  if (!REFUND_METHODS.has(method)) {
    throw new ApiError(400, "Select a valid refund method.");
  }

  const customerUpiId = String(body.refund.customerUpiId || "").trim();
  if (
    body.refund.customerUpiId !== undefined &&
    typeof body.refund.customerUpiId !== "string"
  ) {
    throw new ApiError(400, "Customer UPI ID must be text.");
  }
  if (
    customerUpiId &&
    (method === "cash" || customerUpiId.length > 256 ||
      !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(customerUpiId))
  ) {
    throw new ApiError(400, "Enter a valid UPI ID for a digital refund method.");
  }

  const proofImageUrl = String(body.refund.proofImageUrl || "").trim();
  if (
    body.refund.proofImageUrl !== undefined &&
    typeof body.refund.proofImageUrl !== "string"
  ) {
    throw new ApiError(400, "Payment proof URL must be text.");
  }
  if (proofImageUrl) {
    let parsedUrl;
    try {
      parsedUrl = new URL(proofImageUrl);
    } catch {
      throw new ApiError(400, "Payment proof must be a valid HTTPS image URL.");
    }
    if (proofImageUrl.length > 2048 || parsedUrl.protocol !== "https:") {
      throw new ApiError(400, "Payment proof must be a valid HTTPS image URL.");
    }
  }

  return {
    reason,
    refund: {
      amount: roundMoney(amount),
      method,
      customerUpiId,
      proofImageUrl,
    },
  };
}

function assertBookingCanBeCancelled(booking) {
  if (
    booking.status !== "confirmed" ||
    booking.handover ||
    booking.vehicleReturn ||
    booking.isWalkIn
  ) {
    throw new ApiError(
      400,
      "Only confirmed bookings that have not been handed over can be cancelled.",
    );
  }
}

function matchesExistingRefundRequest(existing, refund, reason) {
  return (
    existing &&
    (existing.refundSource === "cancellation" || existing.source === "Booking Cancellation") &&
    roundMoney(Number(existing.amount)) === refund.amount &&
    existing.method === refund.method &&
    String(existing.customerUpiId || "") === refund.customerUpiId &&
    String(existing.reason || "") === reason &&
    String(existing.proofImageUrl || "") === refund.proofImageUrl
  );
}

function findCancellationRefund(bookingId, company, session = null) {
  return RefundRequest.findOne({
    bookingId,
    company,
    $or: [
      { requestKey: `booking-cancellation:${bookingId}` },
      { refundSource: "cancellation" },
      { source: "Booking Cancellation" },
    ],
  }).session(session);
}

async function cancellationReplay(booking, refund, reason, session) {
  if (booking.status !== "cancelled") return null;
  const existing = await findCancellationRefund(booking._id, booking.company, session);
  const matches = refund
    ? matchesExistingRefundRequest(existing, refund, reason)
    : !existing && String(booking.cancellationReason || "") === reason;
  return matches ? { booking, refundRequest: existing, replayed: true } : null;
}

const getISTDateString = (date) =>
  new Date(date).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const OPEN_STATUSES_EXCLUDED = [
  "completed",
  "cancelled",
  "active",
  "vehicle_handover",
];

const TAB_BUCKETS = {
  All: null,
  Pending: ["pending"],
  "Today's Pickup": ["today"],
  "Tomorrow's Pickup": ["tomorrow"],
  Upcoming: ["today", "tomorrow", "upcoming"],
  "Active Rental": ["active"],
  Completed: ["completed"],
  Cancelled: ["cancelled"],
};

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const STATS_CACHE_TTL_MS = 8000;
const statsCache = new Map();

const getCachedStats = (key) => {
  const hit = statsCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  return null;
};

const setCachedStats = (key, data) => {
  statsCache.set(key, { data, expiresAt: Date.now() + STATS_CACHE_TTL_MS });
  if (statsCache.size > 200) {
    const now = Date.now();
    for (const [k, v] of statsCache) {
      if (v.expiresAt <= now) statsCache.delete(k);
    }
  }
};

const EMPTY_STATS = {
  totalBookings: 0,
  pendingHandover: 0,
  todayPickup: 0,
  tomorrowPickup: 0,
  upcoming: 0,
  activeRentals: 0,
  completed: 0,
  cancelled: 0,
};

const bucketCountsToStats = (bucketCounts) => {
  const get = (b) => bucketCounts[b] || 0;
  const today = get("today");
  const tomorrow = get("tomorrow");
  const upcomingOnly = get("upcoming");
  return {
    totalBookings: Object.values(bucketCounts).reduce((a, b) => a + b, 0),
    pendingHandover: get("pending"),
    todayPickup: today,
    tomorrowPickup: tomorrow,
    upcoming: today + tomorrow + upcomingOnly,
    activeRentals: get("active"),
    completed: get("completed"),
    cancelled: get("cancelled"),
  };
};

const bucketingStages = (today, tomorrow) => [
  {
    $addFields: {
      pickupDateStr: {
        $cond: [
          { $ifNull: ["$fromDate", false] },
          {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$fromDate",
              timezone: "Asia/Kolkata",
            },
          },
          null,
        ],
      },
    },
  },
  {
    $addFields: {
      bucket: {
        $switch: {
          branches: [
            { case: { $eq: ["$status", "completed"] }, then: "completed" },
            { case: { $eq: ["$status", "cancelled"] }, then: "cancelled" },
            {
              case: { $in: ["$status", ["active", "vehicle_handover"]] },
              then: "active",
            },
            {
              case: {
                $and: [
                  { $not: [{ $in: ["$status", OPEN_STATUSES_EXCLUDED] }] },
                  { $ne: ["$pickupDateStr", null] },
                  { $lt: ["$pickupDateStr", today] },
                ],
              },
              then: "pending",
            },
            {
              case: {
                $and: [
                  { $not: [{ $in: ["$status", OPEN_STATUSES_EXCLUDED] }] },
                  { $eq: ["$pickupDateStr", today] },
                ],
              },
              then: "today",
            },
            {
              case: {
                $and: [
                  { $not: [{ $in: ["$status", OPEN_STATUSES_EXCLUDED] }] },
                  { $eq: ["$pickupDateStr", tomorrow] },
                ],
              },
              then: "tomorrow",
            },
            {
              case: {
                $and: [
                  { $not: [{ $in: ["$status", OPEN_STATUSES_EXCLUDED] }] },
                  { $ne: ["$pickupDateStr", null] },
                ],
              },
              then: "upcoming",
            },
          ],
          default: "confirmed",
        },
      },
      displayStatus: {
        $switch: {
          branches: [
            { case: { $eq: ["$status", "completed"] }, then: "Completed" },
            { case: { $eq: ["$status", "cancelled"] }, then: "Cancelled" },
            {
              case: { $in: ["$status", ["active", "vehicle_handover"]] },
              then: "Active Rental",
            },
          ],
          default: "Booking Confirmed",
        },
      },
    },
  },
];

export const createLead = async (req, res) => {
  try {
    const {
      leadDate,
      leadTime,

      customerName,
      mobileNumber,

      vehicleType,
      vehicleName,

      fromDate,
      toDate,
      residents,

      whatsappSent,

      priority,

      missedCalls,

      cabService,

      source,
      campaignName,
      utmSource,
      utmMedium,

      status,

      conversationSummary,
      detailedConversation,

      lastContactedDate,
      lastFollowupDate,
      nextFollowupDate,
      nextActionItem,

      mondayLead,
      longBookingLead,

      strategyForClosing,
      strategyPreparedBy,

      quotationSent,
      quotationAmount,

      bookingId,

      reasonForDealLoss,

      remarksFeedback,
      feedbackBy,

      notes,
    } = req.body;

    // =============================
    // Validation
    // =============================

    if (!customerName?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Customer name is required.",
      });
    }

    if (!mobileNumber?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Mobile number is required.",
      });
    }

    if (!vehicleType) {
      return res.status(400).json({
        success: false,
        message: "Vehicle type is required.",
      });
    }

    // =============================
    // Duplicate Check
    // =============================

    const companyId = req.user.company || req.user._id;

    const existingLead = await Lead.findOne({
      company: companyId,
      mobileNumber: mobileNumber.trim(),
      isDeleted: false,
      status: {
        $nin: ["Deal lost"],
      },
    });

    if (existingLead) {
      return res.status(409).json({
        success: false,
        message: "Lead already exists with this mobile number.",
        lead: existingLead,
      });
    }

    // =============================
    // Create Lead Instance
    // =============================

    const lead = new Lead({
      leadDate: leadDate || new Date(),
      leadTime,

      customerName: customerName.trim(),
      mobileNumber: mobileNumber.trim(),

      vehicleType,
      vehicleName,

      fromDate: fromDate || null,
      toDate: toDate || null,

      residents: Number(residents) || 1,

      whatsappSent: whatsappSent || false,

      priority: priority || "medium",

      leadOwner: req.user._id,

      missedCalls: Number(missedCalls) || 0,

      cabService: cabService || false,

      source: source || "other",
      campaignName,
      utmSource,
      utmMedium,

      status: status || "Enquiry",

      conversationSummary,
      detailedConversation: [],

      lastContactedDate: lastContactedDate || null,
      lastFollowupDate: lastFollowupDate || null,
      nextFollowupDate: nextFollowupDate || null,
      nextActionItem,

      mondayLead: mondayLead || false,
      longBookingLead: longBookingLead || false,

      strategyForClosing,
      strategyPreparedBy: strategyPreparedBy || "",

      quotationSent: quotationSent || false,
      quotationAmount: Number(quotationAmount) || 0,

      bookingId: bookingId || null,

      reasonForDealLoss: reasonForDealLoss || "",

      remarksFeedback,
      feedbackBy: feedbackBy || "",

      company: companyId,
      createdBy: req.user._id,
    });
    // =============================
    // Detailed Discussion Handling
    // =============================

    if (
      detailedConversation &&
      typeof detailedConversation === "string" &&
      detailedConversation.trim()
    ) {
      lead.detailedConversation.push({
        message: detailedConversation.trim(),
        addedBy: req.user._id,
        createdAt: new Date(),
      });
    }
    // =============================
    // Notes Array Handling
    // =============================

    if (notes && Array.isArray(notes) && notes.length > 0) {
      lead.notes = notes.map((note) => ({
        message: note.message,
        type: note.type || "call",
        addedBy: req.user._id,
      }));
    }

    // =============================
    // Auto Create Summary Note
    // =============================

    if (conversationSummary && conversationSummary.trim() !== "") {
      lead.notes.push({
        message: conversationSummary,
        type: "call",
        addedBy: req.user._id,
      });
    }

    // =============================
    // Database Commit
    // =============================

    await lead.save();

    // =============================
    // Populate Response Fields
    // =============================

    await lead.populate([
      {
        path: "leadOwner",
        select: "fullName email mobileNumber",
      },
      {
        path: "createdBy",
        select: "fullName email mobileNumber",
      },
      {
        path: "notes.addedBy",
        select: "fullName",
      },
      {
        path: "detailedConversation.addedBy",
        select: "fullName profileImage",
      },
    ]);

    // =============================
    // Return Response
    // =============================

    return res.status(201).json({
      success: true,
      message: "Lead created successfully.",
      data: lead,
    });
  } catch (error) {
    console.error("Create Lead failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to create lead.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const getLeadDashboardStats = async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const dayAfterTomorrow = new Date(today);
    dayAfterTomorrow.setDate(today.getDate() + 2);

    const baseQuery = { ...(await fleetReadScope(req.user, "Leads")).records, isDeleted: false };

    const [
      totalLeads,
      newLeads,
      todayFollowups,
      tomorrowFollowups,
      missedFollowups,
      quotationSent,
      bookingConfirmed,
      dealLost,
      highPriority,
      whatsappSent,
    ] = await Promise.all([
      Lead.countDocuments(baseQuery),
      Lead.countDocuments({ ...baseQuery, status: "Enquiry" }),
      Lead.countDocuments({
        ...baseQuery,
        nextFollowupDate: { $gte: today, $lt: tomorrow },
      }),
      Lead.countDocuments({
        ...baseQuery,
        nextFollowupDate: { $gte: tomorrow, $lt: dayAfterTomorrow },
      }),
      Lead.countDocuments({
        ...baseQuery,
        nextFollowupDate: { $lt: today },
        status: { $nin: ["Booking confirmed", "Deal lost"] },
      }),
      Lead.countDocuments({ ...baseQuery, quotationSent: true }),
      Lead.countDocuments({ ...baseQuery, status: "Booking confirmed" }),
      Lead.countDocuments({ ...baseQuery, status: "Deal lost" }),
      Lead.countDocuments({ ...baseQuery, priority: "high" }),
      Lead.countDocuments({ ...baseQuery, whatsappSent: true }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        totalLeads,
        newLeads,
        todayFollowups,
        tomorrowFollowups,
        missedFollowups,
        quotationSent,
        bookingConfirmed,
        dealLost,
        highPriority,
        whatsappSent,
      },
    });
  } catch (error) {
    console.error("Lead Dashboard Stats failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch dashboard statistics.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const getLeads = async (req, res) => {
  try {
    let {
      page = 1,
      limit = 200,

      search = "",

      vehicleType,
      priority,

      // New Query Parameters
      status,
      dealLossReason,
      longBooking,
      mondayLead,

      tab = "all",

      dateField = "created",
      dateMode = "all",

      singleDate,
      fromDate,
      toDate,

      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    page = parseInt(page);
    limit = parseInt(limit);

    const query = {
      ...(await fleetReadScope(req.user, "Leads")).records,
      isDeleted: false,
    };

    // ==========================================
    // Search
    // ==========================================

    // Escaped: typed text such as "+91 98..." or "(" is not a valid regex.
    const searchTerm = escapeRegex(String(search || "").trim());

    if (searchTerm !== "") {
      query.$or = [
        { customerName: { $regex: searchTerm, $options: "i" } },
        { mobileNumber: { $regex: searchTerm, $options: "i" } },
        { vehicleName: { $regex: searchTerm, $options: "i" } },
      ];
    }

    // ==========================================
    // Vehicle Type
    // ==========================================

    if (
      vehicleType &&
      vehicleType !== "all" &&
      ["car", "bike"].includes(vehicleType)
    ) {
      query.vehicleType = vehicleType;
    }

    // ==========================================
    // Priority
    // ==========================================

    if (priority && priority !== "all") {
      query.priority = {
        $regex: new RegExp(`^${escapeRegex(String(priority))}$`, "i"),
      };
    }

    // ==========================================
    // Tabs (With Status Conflict Resolution)
    // ==========================================

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const dayAfterTomorrow = new Date(today);
    dayAfterTomorrow.setDate(today.getDate() + 2);

    switch (tab) {
      case "new":
        query.status = "Enquiry";
        break;

      case "today_followup":
        query.nextFollowupDate = { $gte: today, $lt: tomorrow };
        break;

      case "tomorrow_followup":
        query.nextFollowupDate = { $gte: tomorrow, $lt: dayAfterTomorrow };
        break;

      case "missed_followup":
        query.nextFollowupDate = { $lt: today };
        query.status = { $nin: ["Booking confirmed", "Deal lost"] };
        break;

      default:
        break;
    }

    // Fix Conflict: Custom Status Filter Overwrites Tab-assigned Status
    if (status && status !== "all") {
      // If they are on missed_followup, we keep the date filter but narrow or overwrite the status condition
      query.status = status;
    }

    // ==========================================
    // New Extended Filters
    // ==========================================

    // Deal Loss Reason
    if (dealLossReason && dealLossReason !== "all") {
      query.reasonForDealLoss = dealLossReason;
    }

    // Long Booking
    if (longBooking === "yes") {
      query.longBookingLead = true;
    } else if (longBooking === "no") {
      query.longBookingLead = false;
    }

    // Monday Lead
    if (mondayLead === "yes") {
      query.mondayLead = true;
    } else if (mondayLead === "no") {
      query.mondayLead = false;
    }

    // ==========================================
    // Date Filter
    // ==========================================

    let field = "createdAt";

    switch (dateField) {
      case "created":
        field = "createdAt";
        break;
      case "followup":
        field = "nextFollowupDate";
        break;
      case "pickup":
        field = "fromDate";
        break;
      case "dropoff":
        field = "toDate";
        break;
      case "booking":
        field = "bookingConfirmedAt";
        break;
      default:
        field = "createdAt";
    }

    if (dateMode === "single" && singleDate) {
      const start = new Date(singleDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(singleDate);
      end.setHours(23, 59, 59, 999);
      query[field] = { $gte: start, $lte: end };
    }

    if (dateMode === "range") {
      query[field] = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setHours(0, 0, 0, 0);
        query[field].$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        query[field].$lte = end;
      }
      if (Object.keys(query[field]).length === 0) {
        delete query[field];
      }
    }

    // ==========================================
    // Sorting
    // ==========================================

    const allowedSortFields = [
      "createdAt",
      "updatedAt",
      "leadDate",
      "nextFollowupDate",
      "fromDate",
      "toDate",
      "priority",
    ];

    const sort = {
      [allowedSortFields.includes(sortBy) ? sortBy : "createdAt"]:
        sortOrder === "asc" ? 1 : -1,
    };

    // ==========================================
    // Database
    // ==========================================

    const total = await Lead.countDocuments(query);

    const leads = await Lead.find(query)
      .populate("leadOwner", "fullName email mobileNumber")
      .populate("createdBy", "fullName email mobileNumber")
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // ==========================================
    // Response
    // ==========================================

    return res.status(200).json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      count: leads.length,
      data: leads,
    });
  } catch (error) {
    console.error("Get Leads failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch leads.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

// dearch lead
export const checkLeadByMobile = async (req, res) => {
  try {
    const { mobile } = req.params;

    if (!mobile) {
      return res.status(400).json({
        success: false,
        message: "Mobile number is required.",
      });
    }

    const lead = await Lead.findOne({
      mobileNumber: mobile.trim(),
      ...(await fleetReadScope(req.user, "Leads")).records,
      isDeleted: false,
    })
      .select(
        "_id leadId customerName mobileNumber status priority vehicleType fromDate toDate createdAt",
      )
      .lean();

    if (!lead) {
      return res.status(200).json({
        success: true,
        exists: false,
      });
    }

    return res.status(200).json({
      success: true,
      exists: true,
      lead,
    });
  } catch (error) {
    console.error("Check Lead failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to search lead.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
// not in use
export const getLead = async (req, res) => {
  try {
    let {
      page = 1,
      limit = 20,

      search = "",

      vehicleType,
      priority,

      tab = "all",

      dateField = "created",
      dateMode = "all",

      singleDate,
      fromDate,
      toDate,

      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    page = parseInt(page);
    limit = parseInt(limit);

    const query = {
      ...(await fleetReadScope(req.user, "Leads")).records,
      isDeleted: false,
    };

    // ==========================================
    // Search
    // ==========================================

    if (search && search.trim() !== "") {
      query.$or = [
        { customerName: { $regex: search.trim(), $options: "i" } },
        { mobileNumber: { $regex: search.trim(), $options: "i" } },
        { vehicleName: { $regex: search.trim(), $options: "i" } },
      ];
    }

    // ==========================================
    // Vehicle Type
    // ==========================================

    if (
      vehicleType &&
      vehicleType !== "all" &&
      ["car", "bike"].includes(vehicleType)
    ) {
      query.vehicleType = vehicleType;
    }

    // ==========================================
    // Priority
    // ==========================================

    if (
      priority &&
      priority !== "all" &&
      ["low", "medium", "high"].includes(priority)
    ) {
      query.priority = priority;
    }

    // ==========================================
    // Tabs
    // ==========================================

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const dayAfterTomorrow = new Date(today);
    dayAfterTomorrow.setDate(today.getDate() + 2);

    switch (tab) {
      case "new":
        query.status = "Enquiry";
        break;

      case "today_followup":
        query.nextFollowupDate = { $gte: today, $lt: tomorrow };
        break;

      case "tomorrow_followup":
        query.nextFollowupDate = { $gte: tomorrow, $lt: dayAfterTomorrow };
        break;

      case "missed_followup":
        query.nextFollowupDate = { $lt: today };
        query.status = { $nin: ["Booking confirmed", "Deal lost"] };
        break;

      default:
        break;
    }

    // ==========================================
    // Date Filter
    // ==========================================

    let field = "createdAt";

    switch (dateField) {
      case "created":
        field = "createdAt";
        break;
      case "followup":
        field = "nextFollowupDate";
        break;
      case "pickup":
        field = "fromDate";
        break;
      case "dropoff":
        field = "toDate";
        break;
      case "booking":
        field = "bookingConfirmedAt";
        break;
      default:
        field = "createdAt";
    }

    if (dateMode === "single" && singleDate) {
      const start = new Date(singleDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(singleDate);
      end.setHours(23, 59, 59, 999);
      query[field] = { $gte: start, $lte: end };
    }

    if (dateMode === "range") {
      query[field] = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setHours(0, 0, 0, 0);
        query[field].$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        query[field].$lte = end;
      }
      if (Object.keys(query[field]).length === 0) {
        delete query[field];
      }
    }

    // ==========================================
    // Sorting
    // ==========================================

    const allowedSortFields = [
      "createdAt",
      "updatedAt",
      "leadDate",
      "nextFollowupDate",
      "fromDate",
      "toDate",
      "priority",
    ];

    const sort = {
      [allowedSortFields.includes(sortBy) ? sortBy : "createdAt"]:
        sortOrder === "asc" ? 1 : -1,
    };

    // ==========================================
    // Database
    // ==========================================

    const total = await Lead.countDocuments(query);

    const leads = await Lead.find(query)
      .populate("leadOwner", "name email phone")
      .populate("createdBy", "name email phone")
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // ==========================================
    // Response
    // ==========================================

    return res.status(200).json({
      success: true,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      count: leads.length,
      data: leads,
    });
  } catch (error) {
    console.error("Get Leads failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch leads.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const getLeadById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid lead id.",
      });
    }

    const lead = await Lead.findOne({
      _id: id,
      ...(await fleetReadScope(req.user, "Leads")).records,
      isDeleted: false,
    })
      .populate("leadOwner", "fullName email mobileNumber profileImage")
      .populate("createdBy", "fullName email mobileNumber profileImage")
      .populate("notes.addedBy", "fullName profileImage")
      .populate(
        "detailedConversation.addedBy",
        "fullName email mobileNumber profileImage",
      );

    if (!lead) {
      return res.status(404).json({
        success: false,
        message: "Lead not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: lead,
    });
  } catch (error) {
    console.error("Get Lead failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch lead.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const updateLead = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid lead id",
      });
    }

    const lead = await Lead.findOne({ _id: id, ...(await fleetReadScope(req.user, "Leads")).records });

    if (!lead || lead.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Lead not found",
      });
    }

    const allowedFields = [
      "customerName",
      "mobileNumber",
      "vehicleType",
      "vehicleName",
      "fromDate",
      "toDate",
      "residents",
      "cabService",
      "priority",
      "status",
      "conversationSummary",
      "nextFollowupDate",
      "nextActionItem",
      "strategyForClosing",
      "strategyPreparedBy",
      "quotationAmount",
      "reasonForDealLoss",
      "remarksFeedback",
      "feedbackBy",
      "mondayLead",
      "longBookingLead",
      "whatsappSent",
      "quotationSent",
      "missedCalls",
      "leadTime",
      "source",
      "campaignName",
      "utmSource",
      "utmMedium",
    ];

    if (lead.externalLeadId && req.body.source !== undefined && req.body.source !== lead.source) {
      return res.status(400).json({ success: false, message: "The source of an ingested lead cannot be changed." });
    }

    const historyLogs = [];

    const normalize = (value) => {
      if (value instanceof Date) return value.toISOString();

      if (value instanceof mongoose.Types.ObjectId) {
        return value.toString();
      }

      return String(value ?? "");
    };

    // Normal field updates
    for (const field of allowedFields) {
      if (req.body[field] === undefined) continue;

      const oldValue = lead[field];
      const newValue = req.body[field];

      if (normalize(oldValue) !== normalize(newValue)) {
        historyLogs.push({
          lead: lead._id,
          company: lead.company,
          field,
          oldValue,
          newValue,
          changedBy: req.user._id,
          action:
            field === "status"
              ? "status_changed"
              : field === "priority"
                ? "priority_changed"
                : "updated",
        });

        lead[field] = newValue;
      }
    }

    // Add Discussion (doesn't overwrite old ones)
    if (
      req.body.detailedConversation &&
      typeof req.body.detailedConversation === "string" &&
      req.body.detailedConversation.trim()
    ) {
      // Fix old leads that still have a string stored
      if (!Array.isArray(lead.detailedConversation)) {
        lead.detailedConversation = [];
      }

      lead.detailedConversation.push({
        message: req.body.detailedConversation.trim(),
        addedBy: req.user._id,
        createdAt: new Date(),
      });

      historyLogs.push({
        lead: lead._id,
        company: lead.company,
        field: "detailedConversation",
        oldValue: "",
        newValue: req.body.detailedConversation.trim(),
        changedBy: req.user._id,
        action: "updated",
      });
    }

    await lead.save();

    if (historyLogs.length) {
      await LeadHistory.insertMany(historyLogs);
    }

    const updatedLead = await Lead.findById(lead._id)
      .populate("leadOwner", "fullName email mobileNumber")
      .populate("createdBy", "fullName email mobileNumber")
      .populate("notes.addedBy", "fullName")
      .populate("detailedConversation.addedBy", "fullName profileImage email");

    return res.status(200).json({
      success: true,
      message: "Lead updated successfully",
      data: updatedLead,
    });
  } catch (error) {
    console.error("Update Lead failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to update lead",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const getLeadHistory = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid lead id",
      });
    }

    const scope = (await fleetReadScope(req.user, "Leads")).records;
    if (!await Lead.exists({ _id: id, ...scope, isDeleted: false })) {
      return res.status(404).json({ success: false, message: "Lead not found." });
    }
    const history = await LeadHistory.find({
      lead: id,
    })
      .populate("changedBy", "name email")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      data: history,
    });
  } catch (error) {
    console.error("Get Lead History failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch history.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

const toAppUserProfile = (customer) => ({
  id: String(customer._id),
  name: customer.customerName,
  mobile: customer.mobileNumber,
  status: customer.status,
  joinedAt: customer.createdAt,
});

const APP_USER_ACTIVITY_LIMIT = 100;
const APP_USER_BOOKING_LIMIT = 60;
const ONGOING_BOOKING_STATUSES = [
  "confirmed",
  "handover_pending",
  "vehicle_handover",
  "active",
];
const QUIET_CUSTOMER_ACTIONS = new Set([
  "view_screen",
  "open_location_sheet",
  "open_dates_sheet",
  "view_profile",
  "change_vehicle_type",
  "change_driver_mode",
]);
const CUSTOMER_ACTIVITY_LABELS = {
  APP_OPENED: () => "Opened MySawari app",
  AUTH_LOGIN: () => "Signed in to account",
  AUTH_LOGOUT: () => "Logged out of account",
  view_car: (details) =>
    `Viewed ${details.carName || "a car"}${details.pricePerDay ? ` (₹${details.pricePerDay}/day)` : ""}`,
  click_car: (details) => `Selected ${details.carName || "a car"}`,
  trip_search: (details) =>
    `Searched cars${details.destination ? ` for ${details.destination}` : ""}`,
  search_query: (details) => `Searched "${details.query || ""}"`,
  select_dates: (details) =>
    `Selected dates: ${details.startDate || ""}${details.endDate ? ` → ${details.endDate}` : ""}`,
  select_location: (details) =>
    `Selected location: ${details.locationName || details.address || ""}`,
  view_destination: (details) =>
    `Explored destination: ${details.destination || ""}`,
  apply_filter: (details) =>
    `Applied car filters${details.category ? ` (${details.category})` : ""}`,
  initiate_checkout: (details) =>
    `Initiated checkout${details.carName ? ` for ${details.carName}` : ""}${details.totalAmount ? ` · ₹${details.totalAmount}` : ""}`,
  payment_started: (details) =>
    `Initiated payment${details.amount ? ` · ₹${details.amount}` : ""}`,
  payment_success: (details) =>
    `Payment successful${details.amount ? ` · ₹${details.amount}` : ""}`,
  payment_failed: (details) =>
    `Payment failed${details.amount ? ` (₹${details.amount})` : ""}${details.reason ? ` · ${String(details.reason).slice(0, 70)}` : ""}`,
  payment_unconfirmed: (details) =>
    `Payment unconfirmed${details.amount ? ` · ₹${details.amount}` : ""}`,
  contact_support: () => "Contacted support team",
};

function isMongoAuthorizationError(error) {
  return error?.code === 13 ||
    error?.code === 18 ||
    ["Unauthorized", "AuthenticationFailed"].includes(error?.codeName);
}

function customerMobileForms(mobile) {
  const normalized = normalizeMobileNumber(mobile);
  if (!normalized) return { normalized: "", forms: [] };
  const forms = [...new Set([
    mobile,
    normalized,
    `+91${normalized}`,
    `91${normalized}`,
    `+91 ${normalized}`,
    `${normalized.slice(0, 5)} ${normalized.slice(5)}`,
  ].filter((value) => typeof value === "string" && value))];
  return { normalized, forms };
}

function resolveBookingCompanyId(user) {
  const scope = user?.company?._id ||
    user?.company ||
    user?.createdBy?._id ||
    user?.createdBy ||
    user?._id;
  return mongoose.isObjectIdOrHexString(scope)
    ? new mongoose.Types.ObjectId(scope)
    : null;
}

async function hasUniqueCustomerMobile(customer, mobileForms) {
  if (mobileForms.length === 0) return false;
  const matches = await Customer.find({
    mobileNumber: { $in: mobileForms },
  })
    .select("_id")
    .limit(2)
    .lean();
  return matches.length === 1 &&
    String(matches[0]._id) === String(customer._id);
}

function formatCustomerActivity(event) {
  const details = event.details && typeof event.details === "object"
    ? event.details
    : {};
  const makeLabel = CUSTOMER_ACTIVITY_LABELS[event.action];
  const label = makeLabel
    ? makeLabel(details)
    : String(event.action || "Customer activity").replace(/_/g, " ");
  return {
    id: String(event._id),
    action: event.action,
    label,
    at: event.createdAt,
    count: 1,
    screen: event.screen || "",
  };
}

function buildCustomerActivity(events) {
  const timeline = [];
  for (const event of events) {
    if (QUIET_CUSTOMER_ACTIONS.has(event.action)) continue;
    const item = formatCustomerActivity(event);
    const previous = timeline[timeline.length - 1];
    const timeDelta = previous
      ? Math.abs(new Date(previous.at).getTime() - new Date(item.at).getTime())
      : Number.POSITIVE_INFINITY;
    if (
      previous &&
      previous.action === item.action &&
      previous.label === item.label &&
      timeDelta < 2 * 60 * 1000
    ) {
      previous.count += 1;
    } else {
      timeline.push(item);
    }
  }
  return timeline.slice(0, APP_USER_ACTIVITY_LIMIT).map((item) => ({
    ...item,
    label: item.count > 1 ? `${item.label} (${item.count} times)` : item.label,
  }));
}

async function loadAppUserActivity(customer, mobileForms, mobileIsUnambiguous) {
  const database = CustomerActivity.db.db;
  let collections;
  try {
    collections = await database
      .listCollections({ name: CustomerActivity.collection.name }, { nameOnly: true })
      .toArray();
  } catch (error) {
    if (isMongoAuthorizationError(error)) {
      return {
        availability: { status: "denied", reason: "customer_activity_read_denied" },
        latestEvent: null,
        viewedCars: null,
        totalCarViews: null,
        timeline: null,
        _events: [],
      };
    }
    throw error;
  }
  if (collections.length === 0) {
    return {
      availability: { status: "unavailable", reason: "customer_activity_collection_missing" },
      latestEvent: null,
      viewedCars: null,
      totalCarViews: null,
      timeline: null,
      _events: [],
    };
  }

  const identityFilters = [{ customerId: customer._id }];
  if (mobileIsUnambiguous && mobileForms.length > 0) {
    identityFilters.push({
      customerId: null,
      mobileNumber: { $in: mobileForms },
    });
  }
  const identityFilter = { $or: identityFilters };
  try {
    const [events, carViewCounts] = await Promise.all([
      CustomerActivity.find({
        ...identityFilter,
        action: { $not: /^sent_/ },
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(APP_USER_ACTIVITY_LIMIT)
        .select("action screen details createdAt")
        .lean(),
      CustomerActivity.aggregate([
        {
          $match: {
            ...identityFilter,
            action: "view_car",
            "details.carName": { $type: "string", $ne: "" },
          },
        },
        { $group: { _id: "$details.carName", views: { $sum: 1 } } },
        { $sort: { views: -1, _id: 1 } },
        {
          $group: {
            _id: null,
            totalViews: { $sum: "$views" },
            cars: { $push: { name: "$_id", views: "$views" } },
          },
        },
        {
          $project: {
            _id: 0,
            totalViews: 1,
            cars: { $slice: ["$cars", 5] },
          },
        },
      ]),
    ]);
    const carViews = carViewCounts[0] || { totalViews: 0, cars: [] };
    const isEmpty = events.length === 0 && carViews.totalViews === 0;
    return {
      availability: { status: isEmpty ? "empty" : "available", reason: null },
      latestEvent: events[0]
        ? {
            action: events[0].action,
            label: formatCustomerActivity(events[0]).label,
            at: events[0].createdAt,
          }
        : null,
      viewedCars: carViews.cars,
      totalCarViews: carViews.totalViews,
      timeline: buildCustomerActivity(events),
      _events: events,
    };
  } catch (error) {
    if (isMongoAuthorizationError(error)) {
      return {
        availability: { status: "denied", reason: "customer_activity_read_denied" },
        latestEvent: null,
        viewedCars: null,
        totalCarViews: null,
        timeline: null,
        _events: [],
      };
    }
    throw error;
  }
}

function toAppUserBookingRow(booking) {
  return {
    id: String(booking._id),
    bookingId: booking.bookingCode || "",
    vehicle: booking.vehicleName || "",
    vehicleNumber: booking.vehicleNumber || "",
    destination: booking.destination || "",
    tripType: booking.tripType || "",
    days: Number(booking.totalDays) || 0,
    pickupTime: booking.pickupTime || "",
    dropTime: booking.dropTime || "",
    coupon: booking.couponCode || "",
    from: booking.fromDate || null,
    to: booking.toDate || null,
    status: booking.status || "",
    pickupLocation: booking.pickupLocation || "",
    dropLocation: booking.dropLocation || "",
    amount: Number(booking.payment?.totalAmount) || 0,
    paid: Number(booking.payment?.bookingAmountPaid) || 0,
    balance: Number(booking.payment?.balanceAmount) || 0,
    createdAt: booking.createdAt || null,
  };
}

async function loadAppUserBookings(
  customer,
  mobileForms,
  mobileIsUnambiguous,
  canViewBookings,
  user,
) {
  if (!canViewBookings) {
    return {
      availability: { status: "denied", reason: "booking_permission_required" },
      trips: null,
      completed: null,
      spent: null,
      spentAvailability: { status: "denied", reason: "booking_permission_required" },
      counts: null,
      history: null,
      latestBooking: null,
      latestCompletedBooking: null,
    };
  }

  const companyId = resolveBookingCompanyId(user);
  if (!companyId) {
    return {
      availability: { status: "unavailable", reason: "booking_company_scope_unavailable" },
      trips: null,
      completed: null,
      spent: null,
      spentAvailability: { status: "unavailable", reason: "booking_company_scope_unavailable" },
      counts: null,
      history: null,
      latestBooking: null,
      latestCompletedBooking: null,
    };
  }

  const identityConditions = [
    { customerId: customer._id },
    { customer: customer._id },
  ];
  if (mobileIsUnambiguous) {
    identityConditions.push({
      customerId: null,
      customer: null,
      mobileNumber: { $in: mobileForms },
    });
  }
  const filter = {
    company: companyId,
    isDeleted: { $ne: true },
    $or: identityConditions,
  };
  const projection = {
    bookingCode: 1,
    customerId: 1,
    customer: 1,
    vehicleName: 1,
    vehicleNumber: 1,
    destination: 1,
    tripType: 1,
    totalDays: 1,
    pickupTime: 1,
    dropTime: 1,
    couponCode: 1,
    fromDate: 1,
    toDate: 1,
    status: 1,
    pickupLocation: 1,
    dropLocation: 1,
    payment: 1,
    createdAt: 1,
  };
  try {
    const [rows, latestBooking, latestCompletedBooking, [totals = {
      all: 0,
      completed: 0,
      ongoing: 0,
      currentTrip: 0,
      cancelled: 0,
    }]] =
      await Promise.all([
        Booking.collection
          .find(filter, { projection })
          .sort({ createdAt: -1, _id: -1 })
          .limit(APP_USER_BOOKING_LIMIT)
          .toArray(),
        Booking.collection
          .find({
            ...filter,
            status: { $nin: ["cancelled"] },
          }, { projection: { createdAt: 1 } })
          .sort({ createdAt: -1, _id: -1 })
          .limit(1)
          .next(),
        Booking.collection
          .find({ ...filter, status: "completed" }, { projection: { createdAt: 1 } })
          .sort({ createdAt: -1, _id: -1 })
          .limit(1)
          .next(),
        Booking.collection.aggregate([
          { $match: filter },
          {
            $group: {
              _id: null,
              all: { $sum: 1 },
              completed: {
                $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] },
              },
              ongoing: {
                $sum: {
                  $cond: [{ $in: ["$status", ONGOING_BOOKING_STATUSES] }, 1, 0],
                },
              },
              currentTrip: {
                $sum: {
                  $cond: [
                    { $in: ["$status", ["active", "vehicle_handover"]] },
                    1,
                    0,
                  ],
                },
              },
              cancelled: {
                $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] },
              },
            },
          },
          { $project: { _id: 0 } },
        ]).toArray(),
      ]);
    const historyIsEmpty = totals.all === 0;
    const spent = historyIsEmpty ? 0 : null;
    const spentAvailability = historyIsEmpty
      ? { status: "empty", reason: null }
      : { status: "unavailable", reason: "booking_spend_source_unverified" };
    if (!mobileIsUnambiguous && rows.length === 0) {
      return {
        availability: {
          status: "unavailable",
          reason: mobileForms.length > 0
            ? "customer_mobile_association_ambiguous"
            : "customer_mobile_unavailable",
        },
        trips: null,
        completed: null,
        spent: null,
        spentAvailability: { status: "unavailable", reason: mobileForms.length > 0
          ? "customer_mobile_association_ambiguous"
          : "customer_mobile_unavailable" },
        counts: null,
        history: null,
        latestBooking: null,
        latestCompletedBooking: null,
      };
    }
    return {
      availability: {
        status: historyIsEmpty ? "empty" : "available",
        reason: null,
        scope: "caller_company",
      },
      trips: totals.all - totals.cancelled,
      completed: totals.completed,
      spent,
      currentTripCount: totals.currentTrip,
      spentAvailability,
      counts: {
        all: totals.all,
        completed: totals.completed,
        ongoing: totals.ongoing,
        cancelled: totals.cancelled,
      },
      history: {
        data: rows.map(toAppUserBookingRow),
        limit: APP_USER_BOOKING_LIMIT,
        hasMore: totals.all > rows.length,
      },
      latestBooking,
      latestCompletedBooking,
    };
  } catch (error) {
    if (isMongoAuthorizationError(error)) {
      return {
        availability: { status: "denied", reason: "booking_read_denied" },
        trips: null,
        completed: null,
        spent: null,
        spentAvailability: { status: "denied", reason: "booking_read_denied" },
        counts: null,
        history: null,
        latestBooking: null,
        latestCompletedBooking: null,
      };
    }
    throw error;
  }
}

function buildAppUserSuggestions(customer, bookings, activity) {
  if (!["available", "empty"].includes(bookings.availability.status)) {
    return {
      segment: { availability: { status: "unavailable", reason: "booking_signals_unavailable" }, value: null },
      recommendation: { availability: { status: "unavailable", reason: "booking_signals_unavailable" }, text: null },
      messageDraft: { availability: { status: "unavailable", reason: "booking_signals_unavailable" }, text: null },
    };
  }

  const now = Date.now();
  const daysSince = (date) => Math.max(
    0,
    Math.floor((now - new Date(date).getTime()) / 86400000),
  );
  const firstName = customer.customerName && customer.customerName !== "New Customer"
    ? customer.customerName.trim().split(/\s+/)[0]
    : "";
  const greeting = firstName ? `Hi ${firstName}` : "Hi";
  const completedTripCount = bookings.completed || 0;
  const nonCancelledTripCount = bookings.trips || 0;
  const latestCheckout = activity._events?.find((event) =>
    ["initiate_checkout", "payment_started", "payment_failed"].includes(event.action),
  );
  const latestBookingAt = bookings.latestBooking?.createdAt;
  const checkoutDays = latestCheckout ? daysSince(latestCheckout.createdAt) : null;
  const latestCarName = activity.viewedCars?.[0]?.name;
  let segment;
  let recommendation;
  let messageDraft;

  if (
    (bookings.spent !== null && bookings.spent >= 15000) ||
    nonCancelledTripCount >= 3
  ) {
    segment = { key: "vip", label: "VIP Customer", tone: "green" };
    recommendation = `High-value customer (${completedTripCount} completed trips). Prioritize premium service.`;
    messageDraft = `${greeting}, thank you for choosing MySawari as your preferred car rental! Message us directly whenever you need a car ready.`;
  } else if (bookings.currentTripCount > 0) {
    segment = { key: "on_trip", label: "On a trip now", tone: "green" };
    recommendation = "Check in during the trip and ask if everything is going well.";
    messageDraft = `${greeting}, this is MySawari. Hope your trip is going well! Call us anytime if you need help.`;
  } else if (
    latestCheckout &&
    checkoutDays <= 7 &&
    (!latestBookingAt || new Date(latestCheckout.createdAt) > new Date(latestBookingAt))
  ) {
    segment = { key: "almost", label: "Almost booked", tone: "red" };
    recommendation = `Checkout activity was recorded ${checkoutDays} day(s) ago. Offer help with the booking.`;
    messageDraft = `${greeting}, this is MySawari. We saw you were about to book${latestCarName ? ` ${latestCarName}` : ""}. Need any help?`;
  } else if (nonCancelledTripCount === 0 && bookings.counts?.all === 0) {
    segment = { key: "no_booking", label: "No bookings in this company", tone: "amber" };
    recommendation = `No bookings were found in your company's booking scope. Offer help choosing a car.`;
    messageDraft = `${greeting}, welcome to MySawari! Tell us your dates and where you want to go, and we will help find a car.`;
  } else if (
    bookings.latestBooking?.createdAt &&
    daysSince(bookings.latestBooking.createdAt) > 45
  ) {
    segment = { key: "lapsed", label: "Gone quiet", tone: "blue" };
    recommendation = `Last booking in your company's scope was ${daysSince(bookings.latestBooking.createdAt)} days ago. Consider a win-back offer.`;
    messageDraft = `${greeting}, we miss you at MySawari! Planning a trip soon? Message us to discuss a price for ${bookings.history?.data[0]?.vehicle || "a car"}.`;
  } else if (nonCancelledTripCount > 0) {
    segment = { key: "loyal", label: "Recent customer", tone: "green" };
    recommendation = "Recently booked. Ask for a review and mention referral rewards.";
    messageDraft = `${greeting}, thanks for travelling with MySawari!`;
  } else {
    const joinedDays = customer.createdAt ? daysSince(customer.createdAt) : null;
    segment = { key: "no_booking", label: "No bookings in this company", tone: "amber" };
    recommendation = joinedDays === null
      ? "No bookings were found in your company's booking scope. Offer help choosing a car."
      : `Joined ${joinedDays} day(s) ago; no bookings were found in your company's scope. Offer help choosing a car.`;
    messageDraft = `${greeting}, welcome to MySawari! Tell us your dates and where you want to go, and we will help find a car.`;
  }

  return {
    segment: { availability: { status: "available", reason: null }, value: segment },
    recommendation: { availability: { status: "available", reason: null }, text: recommendation },
    messageDraft: { availability: { status: "available", reason: null }, text: messageDraft },
  };
}

export const getAppUserDetail = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isObjectIdOrHexString(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid customer id",
      });
    }

    const customer = await Customer.findById(id)
      .select({
        customerName: 1,
        mobileNumber: 1,
        status: 1,
        createdAt: 1,
        email: 1,
        walletBalance: 1,
      })
      .lean();
    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer not found",
      });
    }

    const permissions = await resolveRequestPermissions(req);
    const canViewBookings =
      permissions.effectivePermissions[PERMISSIONS.bookings.view] === true;
    const { forms: mobileForms } = customerMobileForms(customer.mobileNumber);
    const mobileIsUnambiguous = await hasUniqueCustomerMobile(customer, mobileForms);
    const [activity, bookings] = await Promise.all([
      loadAppUserActivity(customer, mobileForms, mobileIsUnambiguous),
      loadAppUserBookings(
        customer,
        mobileForms,
        mobileIsUnambiguous,
        canViewBookings,
        req.user,
      ),
    ]);
    const suggestions = buildAppUserSuggestions(customer, bookings, activity);
    const lastActivityAt = activity._events[0]?.createdAt || null;
    const bookingLastActiveAt = bookings.latestBooking?.createdAt || null;
    const lastActiveAt = [lastActivityAt, bookingLastActiveAt]
      .filter(Boolean)
      .sort((left, right) => new Date(right).getTime() - new Date(left).getTime())[0] || null;
    const email = typeof customer.email === "string" && customer.email.trim()
      ? customer.email
      : null;
    const walletBalance = typeof customer.walletBalance === "number" &&
      Number.isFinite(customer.walletBalance)
      ? customer.walletBalance
      : null;
    const unavailableProfileFields = [
      ...(email === null ? ["email"] : []),
      ...(walletBalance === null ? ["walletBalance"] : []),
    ];
    const lastActiveAvailability = lastActiveAt
      ? { status: "available", reason: null }
      : activity.availability.status === "denied" ||
          activity.availability.status === "unavailable"
        ? activity.availability
        : bookings.availability.status === "denied" ||
            bookings.availability.status === "unavailable"
          ? bookings.availability
          : { status: "empty", reason: null };
    const activityResponse = {
      availability: activity.availability,
      latestEvent: activity.latestEvent,
      totalCarViews: activity.totalCarViews,
      timeline: activity.timeline,
    };

    return res.status(200).json({
      success: true,
      data: {
        ...toAppUserProfile(customer),
        email,
        walletBalance,
        lastActiveAt,
        bookings: {
          availability: bookings.availability,
          trips: bookings.trips,
          completed: bookings.completed,
          spent: bookings.spent,
          spentAvailability: bookings.spentAvailability,
          counts: bookings.counts,
          history: bookings.history,
          scope: bookings.availability.scope || null,
        },
        activity: activityResponse,
        viewedCars: activity.viewedCars,
        segment: suggestions.segment,
        recommendation: suggestions.recommendation,
        messageDraft: suggestions.messageDraft,
        sectionAvailability: {
          profile: {
            status: unavailableProfileFields.length === 0 ? "available" : "partial",
            unavailableFields: unavailableProfileFields,
          },
          lastActiveAt: lastActiveAvailability,
          bookings: bookings.availability,
          spent: bookings.spentAvailability,
          activity: activity.availability,
          viewedCars: activity.availability.status === "available" ||
              activity.availability.status === "empty"
            ? {
                status: activity.totalCarViews === 0 ? "empty" : "available",
                reason: null,
              }
            : activity.availability,
          segment: suggestions.segment.availability,
          recommendation: suggestions.recommendation.availability,
          messageDraft: suggestions.messageDraft.availability,
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getAppInstalls = async (req, res, next) => {
  try {
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(Number.parseInt(req.query.limit, 10) || 20, 1),
      50,
    );
    const skip = (page - 1) * limit;
    const filter = {};
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";

    if (query) {
      const regex = new RegExp(escapeRegex(query), "i");
      filter.$or = [{ customerName: regex }, { mobileNumber: regex }];
    }

    const [customers, total] = await Promise.all([
      Customer.find(filter)
        .select({ customerName: 1, mobileNumber: 1, status: 1, createdAt: 1 })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Customer.countDocuments(filter),
    ]);
    const data = customers.map(toAppUserProfile);

    res.status(200).json({
      success: true,
      page,
      total,
      hasMore: skip + data.length < total,
      data,
    });
  } catch (error) {
    next(error);
  }
};

//v1.0 [not use]
export const getBookingsDashboards = async (req, res) => {
  try {
    const { tab = "All", search = "", page = 1, limit = 20 } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.max(parseInt(limit, 10) || 20, 1);

    const now = new Date();
    const today = getISTDateString(now);
    const tomorrowDate = new Date(now);
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrow = getISTDateString(tomorrowDate);

    const searchTerm = String(search || "").trim();
    const matchStage = { isDeleted: false };

    let searchMatch = null;
    if (searchTerm) {
      const regex = new RegExp(escapeRegex(searchTerm), "i");
      searchMatch = {
        $or: [
          { customerName: regex },
          { mobileNumber: regex },
          { alternateMobileNumber: regex },
          { bookingCode: regex },
          { vehicleName: regex },
          { vehicleNumber: regex },
          { destination: regex },
        ],
      };
    }

    const baseMatchStages = [
      { $match: matchStage },
      ...(searchMatch ? [{ $match: searchMatch }] : []),
    ];

    const statsCacheKey = `${today}|${searchTerm.toLowerCase()}`;
    let stats = getCachedStats(statsCacheKey);

    if (!stats) {
      const statsPipeline = [
        ...baseMatchStages,
        { $project: { status: 1, fromDate: 1 } },
        ...bucketingStages(today, tomorrow),
        { $group: { _id: "$bucket", count: { $sum: 1 } } },
      ];

      const statsRows = await Booking.aggregate(statsPipeline);
      const bucketCounts = {};
      statsRows.forEach((r) => {
        bucketCounts[r._id] = r.count;
      });
      stats = bucketCountsToStats(bucketCounts);
      setCachedStats(statsCacheKey, stats);
    }

    const allowedBuckets = Object.prototype.hasOwnProperty.call(
      TAB_BUCKETS,
      tab,
    )
      ? TAB_BUCKETS[tab]
      : null;

    const startIndex = (pageNum - 1) * limitNum;

    const pagePipeline = [
      ...baseMatchStages,
      ...bucketingStages(today, tomorrow),
      ...(allowedBuckets
        ? [{ $match: { bucket: { $in: allowedBuckets } } }]
        : []),
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          data: [
            { $skip: startIndex },
            { $limit: limitNum },
            { $project: { _id: 1 } },
          ],
          totalCount: [{ $count: "count" }],
        },
      },
    ];

    const [pageResult] = await Booking.aggregate(pagePipeline);
    const orderedIds = (pageResult?.data || []).map((d) => d._id);
    const total = pageResult?.totalCount?.[0]?.count || 0;
    const hasMore = startIndex + orderedIds.length < total;

    if (orderedIds.length === 0) {
      return res.status(200).json({
        success: true,
        stats,
        bookings: [],
        pagination: { page: pageNum, limit: limitNum, total, hasMore },
      });
    }

    const pageDocs = await Booking.find({ _id: { $in: orderedIds } })
      .select(
        [
          "bookingCode",
          "lead",
          "customerName",
          "mobileNumber",
          "alternateMobileNumber",
          "occupation",
          "destination",
          "aadhaarNumber",
          "drivingLicenseNumber",
          "tripType",
          "fromDate",
          "toDate",
          "pickupTime",
          "dropTime",
          "totalDays",
          "residents",
          "payment",
          "vehicleId",
          "vehicleName",
          "vehicleNumber",
          "vehicleColor",
          "status",
          "handover",
          "handoverOtp.status",
          "vehicleReturn",
          "pickupDropRequired",
          "serviceType",
          "pickup",
          "drop",
          "assignedDriver",
          "createdBy",
          "pickupDropNotes",
          "createdAt",
        ].join(" "),
      )
      .populate({
        path: "lead",
        select:
          "leadId priority source vehicleType bookingConfirmedAt leadOwner",
        populate: { path: "leadOwner", select: "name fullName" },
      })
      .populate({
        path: "vehicleId",
        select: "vehicleName vehicleNumber color",
      })
      .populate({
        path: "handover",
        select: "bookingStatus handoverStatus",
      })
      .populate({ path: "createdBy", select: "name fullName" })
      .populate({
        path: "assignedDriver",
        select: "fullName name mobileNumber",
      })
      .lean();

    const byId = new Map(pageDocs.map((doc) => [String(doc._id), doc]));
    const orderedDocs = orderedIds
      .map((id) => byId.get(String(id)))
      .filter(Boolean);

    const bookings = orderedDocs.map((booking) => {
      let status = "Booking Confirmed";
      const isOpenBooking = !OPEN_STATUSES_EXCLUDED.includes(booking.status);

      if (booking.status === "completed") status = "Completed";
      else if (booking.status === "cancelled") status = "Cancelled";
      else if (["active", "vehicle_handover"].includes(booking.status))
        status = "Active Rental";
      else if (booking.fromDate && isOpenBooking) {
        const pickupDate = getISTDateString(booking.fromDate);
        if (pickupDate < today) status = "Pending Handover";
        else if (pickupDate === today) status = "Today's Pickup";
        else if (pickupDate === tomorrow) status = "Tomorrow's Pickup";
      }

      return {
        _id: booking._id,
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        leadId: booking.lead?.leadId || "",
        customerName: booking.customerName,
        mobileNumber: booking.mobileNumber,
        alternateMobileNumber: booking.alternateMobileNumber,
        occupation: booking.occupation,
        destination: booking.destination,
        aadhaarNumber: booking.aadhaarNumber,
        drivingLicenseNumber: booking.drivingLicenseNumber,
        tripType: booking.tripType,
        pickupDate: booking.fromDate,
        dropDate: booking.toDate,
        fromDate: booking.fromDate,
        toDate: booking.toDate,
        pickupTime: booking.pickupTime,
        dropTime: booking.dropTime,
        tripDays: booking.totalDays,
        totalDays: booking.totalDays,
        residents: booking.residents,
        quotationAmount: booking.payment?.totalAmount || 0,
        bookingAmount: booking.payment?.bookingAmountPaid || 0,
        discountAmount: booking.payment?.discountAmount || 0,
        fastagBalance: booking.payment?.fastagAmount || 0,
        securityDeposit: booking.payment?.securityDeposit || 0,
        payment: booking.payment || null,
        vehicleId: booking.vehicleId?._id || null,
        vehicleName: booking.vehicleId?.vehicleName || booking.vehicleName,
        vehicleNumber:
          booking.vehicleId?.vehicleNumber || booking.vehicleNumber,
        vehicleColor: booking.vehicleId?.color || booking.vehicleColor,
        vehicleType: booking.lead?.vehicleType || "",
        priority: booking.lead?.priority || "medium",
        source: booking.lead?.source || "",
        leadOwner:
          booking.lead?.leadOwner?.fullName ||
          booking.lead?.leadOwner?.name ||
          booking.createdBy?.fullName ||
          booking.createdBy?.name ||
          "",
        bookingConfirmedAt:
          booking.lead?.bookingConfirmedAt || booking.createdAt,
        status,
        bookingStatus: booking.status,
        handoverCompleted:
          booking.status !== "confirmed" &&
          booking.handover?.bookingStatus !== "draft",
        handover: booking.handover?._id || booking.handover || null,
        handoverId: booking.handover?._id || booking.handover || null,
        handoverBookingStatus: booking.handover?.bookingStatus || null,
        handoverOtpStatus: booking.handoverOtp?.status || null,
        vehicleReturn: booking.vehicleReturn,
        pickupDropRequired: booking.pickupDropRequired,
        serviceType: booking.serviceType,
        pickup: booking.pickup,
        drop: booking.drop,
        assignedDriver: booking.assignedDriver
          ? {
              _id: booking.assignedDriver._id,
              fullName:
                booking.assignedDriver.fullName ||
                booking.assignedDriver.name ||
                "",
              mobileNumber: booking.assignedDriver.mobileNumber || "",
            }
          : null,
        pickupDropNotes: booking.pickupDropNotes,
        createdBy: booking.createdBy
          ? {
              _id: booking.createdBy._id,
              name: booking.createdBy.fullName || booking.createdBy.name || "",
            }
          : null,
        createdAt: booking.createdAt,
      };
    });

    return res.status(200).json({
      success: true,
      stats,
      bookings,
      pagination: { page: pageNum, limit: limitNum, total, hasMore },
    });
  } catch (error) {
    console.error("Booking Dashboard failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch bookings.",
      error: error.message,
    });
  }
};
//v1.1 [use]
export const getBookingsDashboard = async (req, res) => {
  try {
    const { tab = "All", search = "", page = 1, limit = 20 } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.max(parseInt(limit, 10) || 20, 1);

    const now = new Date();
    const today = getISTDateString(now);
    const tomorrowDate = new Date(now);
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrow = getISTDateString(tomorrowDate);

    const searchTerm = String(search || "").trim();
    const matchStage = { isDeleted: false };

    let searchMatch = null;
    if (searchTerm) {
      const regex = new RegExp(escapeRegex(searchTerm), "i");
      searchMatch = {
        $or: [
          { customerName: regex },
          { mobileNumber: regex },
          { alternateMobileNumber: regex },
          { bookingCode: regex },
          { vehicleName: regex },
          { vehicleNumber: regex },
          { destination: regex },
        ],
      };
    }

    const baseMatchStages = [
      { $match: matchStage },
      ...(searchMatch ? [{ $match: searchMatch }] : []),
    ];

    const statsCacheKey = `${today}|${searchTerm.toLowerCase()}`;
    let stats = getCachedStats(statsCacheKey);

    if (!stats) {
      const statsPipeline = [
        ...baseMatchStages,
        { $project: { status: 1, fromDate: 1 } },
        ...bucketingStages(today, tomorrow),
        { $group: { _id: "$bucket", count: { $sum: 1 } } },
      ];

      const statsRows = await Booking.aggregate(statsPipeline);
      const bucketCounts = {};
      statsRows.forEach((r) => {
        bucketCounts[r._id] = r.count;
      });
      stats = bucketCountsToStats(bucketCounts);
      setCachedStats(statsCacheKey, stats);
    }

    const allowedBuckets = Object.prototype.hasOwnProperty.call(
      TAB_BUCKETS,
      tab,
    )
      ? TAB_BUCKETS[tab]
      : null;

    const startIndex = (pageNum - 1) * limitNum;

    const pagePipeline = [
      ...baseMatchStages,
      ...bucketingStages(today, tomorrow),
      ...(allowedBuckets
        ? [{ $match: { bucket: { $in: allowedBuckets } } }]
        : []),
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          data: [
            { $skip: startIndex },
            { $limit: limitNum },
            { $project: { _id: 1 } },
          ],
          totalCount: [{ $count: "count" }],
        },
      },
    ];

    const [pageResult] = await Booking.aggregate(pagePipeline);
    const orderedIds = (pageResult?.data || []).map((d) => d._id);
    const total = pageResult?.totalCount?.[0]?.count || 0;
    const hasMore = startIndex + orderedIds.length < total;

    if (orderedIds.length === 0) {
      return res.status(200).json({
        success: true,
        stats,
        bookings: [],
        pagination: { page: pageNum, limit: limitNum, total, hasMore },
      });
    }

    const pageDocs = await Booking.find({ _id: { $in: orderedIds } })
      .select(
        [
          "bookingCode",
          "lead",
          "customerName",
          "mobileNumber",
          "alternateMobileNumber",
          "occupation",
          "destination",
          "aadhaarNumber",
          "drivingLicenseNumber",
          "tripType",
          "fromDate",
          "toDate",
          "pickupTime",
          "dropTime",
          "totalDays",
          "residents",
          "payment",
          "vehicleId",
          "vehicleName",
          "vehicleNumber",
          "vehicleColor",
          "status",
          "handover",
          "handoverOtp.status",
          "vehicleReturn",
          "pickupDropRequired",
          "serviceType",
          "pickup",
          "drop",
          "assignedDriver",
          "createdBy",
          "pickupDropNotes",
          "vehicleHistory",
          "createdAt",
        ].join(" "),
      )
      .populate({
        path: "lead",
        select:
          "leadId priority source vehicleType bookingConfirmedAt leadOwner",
        populate: { path: "leadOwner", select: "name fullName" },
      })
      .populate({
        path: "vehicleId",
        select: "vehicleName vehicleNumber color",
      })
      .populate({
        path: "handover",
        select: "bookingStatus handoverStatus",
      })
      .populate({ path: "createdBy", select: "name fullName" })
      .populate({
        path: "assignedDriver",
        select: "fullName name mobileNumber",
      })
      .populate({
        path: "vehicleHistory.changedBy",
        select: "fullName name",
      })
      .lean();

    const byId = new Map(pageDocs.map((doc) => [String(doc._id), doc]));
    const orderedDocs = orderedIds
      .map((id) => byId.get(String(id)))
      .filter(Boolean);

    const bookings = orderedDocs.map((booking) => {
      let status = "Booking Confirmed";
      const isOpenBooking = !OPEN_STATUSES_EXCLUDED.includes(booking.status);

      if (booking.status === "completed") status = "Completed";
      else if (booking.status === "cancelled") status = "Cancelled";
      else if (["active", "vehicle_handover"].includes(booking.status))
        status = "Active Rental";
      else if (booking.fromDate && isOpenBooking) {
        const pickupDate = getISTDateString(booking.fromDate);
        if (pickupDate < today) status = "Pending Handover";
        else if (pickupDate === today) status = "Today's Pickup";
        else if (pickupDate === tomorrow) status = "Tomorrow's Pickup";
      }

      return {
        _id: booking._id,
        bookingId: booking._id,
        bookingCode: booking.bookingCode,
        leadId: booking.lead?.leadId || "",
        customerName: booking.customerName,
        mobileNumber: booking.mobileNumber,
        alternateMobileNumber: booking.alternateMobileNumber,
        occupation: booking.occupation,
        destination: booking.destination,
        aadhaarNumber: booking.aadhaarNumber,
        drivingLicenseNumber: booking.drivingLicenseNumber,
        tripType: booking.tripType,
        pickupDate: booking.fromDate,
        dropDate: booking.toDate,
        fromDate: booking.fromDate,
        toDate: booking.toDate,
        pickupTime: booking.pickupTime,
        dropTime: booking.dropTime,
        tripDays: booking.totalDays,
        totalDays: booking.totalDays,
        residents: booking.residents,
        quotationAmount: booking.payment?.totalAmount || 0,
        bookingAmount: booking.payment?.bookingAmountPaid || 0,
        discountAmount: booking.payment?.discountAmount || 0,
        fastagBalance: booking.payment?.fastagAmount || 0,
        securityDeposit: booking.payment?.securityDeposit || 0,
        payment: booking.payment || null,
        vehicleId: booking.vehicleId?._id || null,
        vehicleName: booking.vehicleId?.vehicleName || booking.vehicleName,
        vehicleNumber:
          booking.vehicleId?.vehicleNumber || booking.vehicleNumber,
        vehicleColor: booking.vehicleId?.color || booking.vehicleColor,
        vehicleType: booking.lead?.vehicleType || "",
        priority: booking.lead?.priority || "medium",
        source: booking.lead?.source || "",
        leadOwner:
          booking.lead?.leadOwner?.fullName ||
          booking.lead?.leadOwner?.name ||
          booking.createdBy?.fullName ||
          booking.createdBy?.name ||
          "",
        bookingConfirmedAt:
          booking.lead?.bookingConfirmedAt || booking.createdAt,
        status,
        bookingStatus: booking.status,
        handoverCompleted:
          booking.status !== "confirmed" &&
          booking.handover?.bookingStatus !== "draft",
        handover: booking.handover?._id || booking.handover || null,
        handoverId: booking.handover?._id || booking.handover || null,
        handoverBookingStatus: booking.handover?.bookingStatus || null,
        handoverOtpStatus: booking.handoverOtp?.status || null,
        vehicleReturn: booking.vehicleReturn,
        pickupDropRequired: booking.pickupDropRequired,
        serviceType: booking.serviceType,
        pickup: booking.pickup,
        drop: booking.drop,
        assignedDriver: booking.assignedDriver
          ? {
              _id: booking.assignedDriver._id,
              fullName:
                booking.assignedDriver.fullName ||
                booking.assignedDriver.name ||
                "",
              mobileNumber: booking.assignedDriver.mobileNumber || "",
            }
          : null,
        pickupDropNotes: booking.pickupDropNotes,
        // Vehicle change history — flattened for the client: only the
        // fields the "Vehicle History" popup on the bookings list needs.
        vehicleHistory: (booking.vehicleHistory || []).map((h) => ({
          fromVehicle: h.fromVehicle,
          toVehicle: h.toVehicle,
          changedByName: h.changedBy?.fullName || h.changedBy?.name || "",
          changedAt: h.changedAt,
          note: h.note,
        })),
        createdBy: booking.createdBy
          ? {
              _id: booking.createdBy._id,
              name: booking.createdBy.fullName || booking.createdBy.name || "",
            }
          : null,
        createdAt: booking.createdAt,
      };
    });

    return res.status(200).json({
      success: true,
      stats,
      bookings,
      pagination: { page: pageNum, limit: limitNum, total, hasMore },
    });
  } catch (error) {
    console.error("Booking Dashboard failed.");

    return res.status(500).json({
      success: false,
      message: "Unable to fetch bookings.",
      error: error.message,
    });
  }
};

export const invalidateBookingStatsCache = () => statsCache.clear();
//new booking api ending [get]

export const createLeadBooking = async (req, res, next) => {
  try {
    const companyId = req.user.company || req.user.createdBy || req.user._id;
    const lead = await Lead.findOne({ _id: req.params.id, company: companyId, isDeleted: false });

    if (!lead || lead.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Lead not found",
      });
    }

    const {
      customerName,
      mobileNumber,
      alternateMobileNumber,
      occupation,
      destination,
      aadhaarNumber,
      drivingLicenseNumber,
      tripType,
      vehicleId,
      vehicleName,
      bookingAmount,
      discountAmount,
      securityDeposit,
      fastagBalance,
      totalDays,
      fromDate,
      toDate,
      pickupTime,
      dropTime,
      rentalType,
      residents,

      // NEW: how the advance was collected
      paymentMethod = "cash", // "cash" | "phonepe" | "razorpay" | "mixed"
      paymentBreakdown = {}, // { cash, phonePe, razorpay } — required when paymentMethod === "mixed"

      // PICKUP / DROP SERVICE FIELDS FROM MOBILE APP
      pickupDropRequired,
      serviceType,
      pickup,
      drop,
      pickupDropNotes,
    } = req.body;

    if (!vehicleId) {
      return res.status(400).json({
        success: false,
        message: "Vehicle is required.",
      });
    }

    // NEW: validate payment method / mixed breakdown up front
    const VALID_PAYMENT_METHODS = ["cash", "phonepe", "razorpay", "mixed"];
    if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment method.",
      });
    }

    const advancePaid = Number(bookingAmount) || 0;
    const breakdown = {
      cash: Number(paymentBreakdown.cash) || 0,
      phonePe: Number(paymentBreakdown.phonePe) || 0,
      razorpay: Number(paymentBreakdown.razorpay) || 0,
    };

    if (paymentMethod === "mixed") {
      const breakdownSum =
        breakdown.cash + breakdown.phonePe + breakdown.razorpay;
      if (advancePaid > 0 && breakdownSum !== advancePaid) {
        return res.status(400).json({
          success: false,
          message: `Payment breakdown (₹${breakdownSum}) does not match the advance amount (₹${advancePaid}).`,
        });
      }
    } else if (advancePaid > 0) {
      // Single-method payments: mirror the full advance into that method's
      // breakdown bucket so paymentBreakdown is always a complete record,
      // even when the user didn't fill it in manually.
      breakdown.cash = paymentMethod === "cash" ? advancePaid : 0;
      breakdown.phonePe = paymentMethod === "phonepe" ? advancePaid : 0;
      breakdown.razorpay = paymentMethod === "razorpay" ? advancePaid : 0;
    }

    // Keep latest customer info in Lead
    if (customerName?.trim()) {
      lead.customerName = customerName.trim();
    }
    if (mobileNumber?.trim()) {
      lead.mobileNumber = mobileNumber.trim();
    }
    // Use current form inputs or fallback to historic lead record
    const finalFromDate = fromDate ? new Date(fromDate) : lead.fromDate;
    const finalToDate = toDate ? new Date(toDate) : lead.toDate;

    // Prevent duplicate booking for same vehicle and same trip window
    const existingBooking = await Booking.findOne({
      lead: lead._id,
      vehicleId,
      fromDate: finalFromDate,
      toDate: finalToDate,
      isDeleted: false,
      status: { $nin: ["cancelled", "completed"] },
    });

    if (existingBooking) {
      return res.status(400).json({
        success: false,
        message:
          "A booking already exists for this vehicle during the selected trip.",
      });
    }

    // NEW: fetch the vehicle so we can compute a real vehicle-rent figure
    // for the payment subdocument (same as the fresh-booking flow).
    const vehicle = await Vehicle.findOne({ _id: vehicleId, company: companyId, isDeleted: false });
    if (!vehicle || vehicle.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found.",
      });
    }

    const finalTotalDays = Number(totalDays) || 1;
    await lead.save();

    // Normalize pickup/drop service inputs — only persist the leg(s) that
    // actually apply to the chosen serviceType, so a "pickup" only booking
    // doesn't carry stray drop details (and vice versa).
    const isPickupDropRequired = Boolean(pickupDropRequired);
    const finalServiceType = ["pickup", "drop", "pickup_drop"].includes(
      serviceType,
    )
      ? serviceType
      : "pickup_drop";

    const includesPickup =
      isPickupDropRequired &&
      (finalServiceType === "pickup" || finalServiceType === "pickup_drop");

    const includesDrop =
      isPickupDropRequired &&
      (finalServiceType === "drop" || finalServiceType === "pickup_drop");

    const pickupDetails = includesPickup
      ? {
          location: pickup?.location?.trim() || "",
          landmark: pickup?.landmark?.trim() || "",
          mapLink: pickup?.mapLink?.trim() || "",
          charge: Number(pickup?.charge) || 0,
        }
      : { location: "", landmark: "", mapLink: "", charge: 0 };

    const dropDetails = includesDrop
      ? {
          location: drop?.location?.trim() || "",
          landmark: drop?.landmark?.trim() || "",
          mapLink: drop?.mapLink?.trim() || "",
          charge: Number(drop?.charge) || 0,
        }
      : { location: "", landmark: "", mapLink: "", charge: 0 };

    // ========================= PRICING =========================
    const vehicleRent = Number(vehicle.pricePerDay || 0) * finalTotalDays;
    const pickupCharge = pickupDetails.charge;
    const dropCharge = dropDetails.charge;
    const fastagAmount = Number(fastagBalance) || 0;

    // Prefer a freshly computed total from the actual vehicle rate; fall
    // back to the lead's stored quotation only if the vehicle has no rate
    // configured (keeps old behaviour as a safety net).
    const computedTotal =
      vehicleRent + pickupCharge + dropCharge + fastagAmount;
    const finalQuotationAmount =
      computedTotal > 0 ? computedTotal : lead.quotationAmount || 0;

    const finalDiscountAmount = Number(discountAmount) || 0;
    const finalSecurityDeposit = Number(securityDeposit) || 0;

    // The booking-availability lock keeps this booking and a concurrent
    // deactivation of the vehicle from both being saved.
    const leadBookingEnd = bookingTimestamp(finalToDate, dropTime || "06:00 PM");
    const booking = await withVehicleAvailabilityLock(vehicle._id, async (session, lockedVehicle) => {
      assertBookableUntil(lockedVehicle, leadBookingEnd);
      const [created] = await Booking.create([{
        lead: lead._id,
        company: companyId,
        createdBy: req.user._id,
        bookingSource: "dashboard",

        customerName: customerName?.trim() || lead.customerName,
        // Keep the existing Indian booking snapshot contract at this boundary;
        // Lead storage stays E.164, and foreign numbers retain their country code.
        mobileNumber: mobileNumber?.trim() || (/^\+91\d{10}$/.test(lead.mobileNumber)
          ? normalizeMobileNumber(lead.mobileNumber) : lead.mobileNumber),
        alternateMobileNumber: alternateMobileNumber?.trim() || "",
        occupation: occupation?.trim() || "",

        aadhaarNumber: aadhaarNumber?.trim() || "",
        drivingLicenseNumber: drivingLicenseNumber?.trim().toUpperCase() || "",

        destination: destination?.trim() || "",
        tripType: tripType || "local",
        rentalType: rentalType === "flexible" ? "flexible" : "standard",

        fromDate: finalFromDate,
        toDate: finalToDate,
        pickupTime: pickupTime || "09:00 AM",
        dropTime: dropTime || "06:00 PM",

        residents: Number(residents) || lead.residents || 1,
        vehicleId,
        vehicleName: vehicleName || vehicle.vehicleName,
        vehicleNumber: vehicle.vehicleNumber,
        vehicleColor: vehicle.color,

        // Flat fields kept for existing list/card screens
        quotationAmount: finalQuotationAmount,
        bookingAmount: advancePaid,
        discountAmount: finalDiscountAmount,
        securityDeposit: finalSecurityDeposit,
        fastagBalance: fastagAmount,
        totalDays: finalTotalDays,

        // NEW: structured payment/bill record — mirrors Handover.payment so
        // the "View Booking" bill screen renders identically pre/post handover.
        payment: {
          vehicleRent,
          pickupCharge,
          dropCharge,
          fastagAmount,
          totalAmount: finalQuotationAmount,
          discountAmount: finalDiscountAmount,
          securityDeposit: finalSecurityDeposit,
          bookingAmountPaid: advancePaid,
          paymentMethod,
          paymentBreakdown: breakdown,
          // balanceAmount / totalCollected / paymentStatus are computed
          // by the pre("save") hook on the Booking model.
        },

        // PERSIST PICKUP / DROP SERVICE
        pickupDropRequired: isPickupDropRequired,
        serviceType: finalServiceType,
        pickup: pickupDetails,
        drop: dropDetails,
        pickupDropNotes: pickupDropNotes?.trim() || "",

        status: "confirmed",
      }], { session });
      return created;
    });

    // ==========================
    // CREATE PAYMENT HISTORY
    // ==========================
    // Record booking advance payment separately.
    // Payment history failure must NOT break booking creation.

    if (Number(advancePaid) > 0) {
      try {
        await PaymentHistory.create({
          company: companyId,

          bookingId: booking._id,

          // Booking's resolved values: customerName/mobileNumber are optional
          // in this request and fall back to the lead.
          customer: {
            fullName: booking.customerName,
            mobileNumber: booking.mobileNumber,
          },

          vehicle: {
            vehicleId: vehicle._id,
            vehicleName: vehicle.vehicleName,
            vehicleNumber: vehicle.vehicleNumber,
          },

          amount: advancePaid,

          paymentMethod: paymentMethod,

          paymentBreakdown: {
            cash: Number(breakdown.cash) || 0,
            phonePe: Number(breakdown.phonePe) || 0,
            razorpay: Number(breakdown.razorpay) || 0,
          },

          type: "booking",

          note: "Booking advance payment",

          createdBy: req.user._id,
        });
      } catch (paymentHistoryError) {
        // Do NOT break booking creation if payment history fails.
        console.error("Booking Payment History Creation failed.");
      }
    }

    await booking.populate([
      {
        path: "vehicleId",
        select:
          "vehicleName vehicleNumber color manufacturer model pricePerDay",
      },
      {
        path: "lead",
        select:
          "leadId customerName mobileNumber vehicleType fromDate toDate totalDays",
      },
    ]);

    try {
      const whatsappResult = await sendBookingCreatedMessage(booking.mobileNumber, { user: req.user, event: "booking.created", eventId: booking._id });
      if (whatsappResult.success) console.log("Booking WhatsApp confirmation accepted.");
      else console.warn("Booking WhatsApp confirmation was not accepted.");
    } catch (whatsappError) {
      console.error(
        "Booking WhatsApp Error:",
        { bookingId: String(booking._id) },
      );

      // Do not fail booking if WhatsApp fails
    }

    return res.status(201).json({
      success: true,
      message: "Booking created successfully.",
      data: booking,
    });
  } catch (err) {
    console.error("Create Lead Booking failed.");
    next(err);
  }
};

export const getLeadBookingDetails = async (req, res, next) => {
  try {
    const lead = await Lead.findOne({ _id: req.params.id, ...(await fleetReadScope(req.user, "Leads")).records })
      .populate("leadOwner", "name email")
      .populate("createdBy", "name");

    if (!lead || lead.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Lead not found",
      });
    }

    const latestBooking = await Booking.findOne({
      lead: lead._id,
      isDeleted: false,
    })
      .populate(
        "vehicleId",
        "vehicleName vehicleNumber color manufacturer model pricePerDay",
      )
      .sort({ createdAt: -1 });

    const totalBookings = await Booking.countDocuments({
      lead: lead._id,
      isDeleted: false,
    });

    const response = {
      ...lead.toObject(),

      booking: latestBooking
        ? {
            _id: latestBooking._id,
            bookingCode: latestBooking.bookingCode,

            customerName: latestBooking.customerName,
            mobileNumber: latestBooking.mobileNumber,
            alternateMobileNumber: latestBooking.alternateMobileNumber || "",

            occupation: latestBooking.occupation || "",

            destination: latestBooking.destination || "",

            aadhaarNumber: latestBooking.aadhaarNumber || "",

            drivingLicenseNumber: latestBooking.drivingLicenseNumber || "",

            tripType: latestBooking.tripType,

            bookingAmount: latestBooking.bookingAmount,

            discountAmount: latestBooking.discountAmount,

            quotationAmount: latestBooking.quotationAmount,

            vehicleId: latestBooking.vehicleId,

            vehicleName:
              latestBooking.vehicleId?.vehicleName || latestBooking.vehicleName,

            vehicleNumber:
              latestBooking.vehicleId?.vehicleNumber ||
              latestBooking.vehicleNumber,

            vehicleColor:
              latestBooking.vehicleId?.color || latestBooking.vehicleColor,

            fromDate: latestBooking.fromDate,

            toDate: latestBooking.toDate,
            pickupTime: latestBooking.pickupTime || "08:00 AM",
            dropTime: latestBooking.dropTime || "08:00 PM",

            totalDays: latestBooking.totalDays,

            residents: latestBooking.residents,

            status: latestBooking.status,

            createdAt: latestBooking.createdAt,
          }
        : {
            customerName: lead.customerName,
            mobileNumber: lead.mobileNumber,
            alternateMobileNumber: lead.booking?.alternateMobileNumber || "",

            occupation: lead.booking?.occupation || "",

            destination: lead.booking?.destination || "",

            aadhaarNumber: lead.booking?.aadhaarNumber || "",

            drivingLicenseNumber: lead.booking?.drivingLicenseNumber || "",

            tripType: lead.booking?.tripType || "local",

            bookingAmount: lead.booking?.bookingAmount || 0,

            discountAmount: lead.booking?.discountAmount || 0,

            quotationAmount: lead.quotationAmount || 0,

            vehicleId: lead.booking?.vehicleId || null,

            vehicleName: lead.booking?.vehicleName || lead.vehicleName,

            vehicleNumber: "",

            vehicleColor: "",

            fromDate: lead.fromDate,

            toDate: lead.toDate,

            totalDays: lead.totalDays,

            residents: lead.residents || 1,

            status: "confirmed",

            createdAt: lead.createdAt,
          },

      totalBookings,
      hasPreviousBooking: totalBookings > 0,
    };

    return res.status(200).json({
      success: true,
      data: response,
    });
  } catch (error) {
    console.error("Get Lead Booking Details failed.");
    next(error);
  }
};

export const getLeadBookings = async (req, res, next) => {
  try {
    const lead = await Lead.findOne({ _id: req.params.id, ...(await fleetReadScope(req.user, "Leads")).records });

    if (!lead || lead.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Lead not found",
      });
    }

    const bookings = await Booking.find({
      lead: lead._id,
      isDeleted: false,
    })
      .populate(
        "vehicleId",
        "vehicleName vehicleNumber color manufacturer model",
      )
      .populate("createdBy", "name fullName")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      total: bookings.length,
      data: bookings,
    });
  } catch (error) {
    next(error);
  }
};

//
const parseTime = (time = "08:00 AM") => {
  let [clock, period] = time.split(" ");
  let [hours, minutes] = clock.split(":").map(Number);

  if (period === "PM" && hours !== 12) hours += 12;
  if (period === "AM" && hours === 12) hours = 0;

  return { hours, minutes };
};

const combineDateAndTime = (date, time) => {
  const d = new Date(date);
  const { hours, minutes } = parseTime(time);

  d.setHours(hours, minutes, 0, 0);

  return d;
};

// fromDate first, then toDate as fallback.
const resolveBookingMonth = (fromDate, toDate) => {
  return toBookingMonth(fromDate) || toBookingMonth(toDate) || null;
};

export const createBookings = async (req, res, next) => {
  const session = await mongoose.startSession();
  let requestedBookingId = null;
  let membershipSavingsAttempted = false;
  const findReplay = () => requestedBookingId
    ? Booking.findOne({
        _id: requestedBookingId,
        createdBy: req.user._id,
        company: req.user.company || req.user.createdBy || req.user._id,
        isDeleted: false,
      }).populate({ path: "vehicleId", select: "vehicleName vehicleNumber color manufacturer model pricePerDay" })
    : null;
  const sendReplay = (booking) => res.status(200).json({
    success: true, message: "Booking already created successfully.", booking, leadId: booking.lead,
  });

  try {
    const requestKey = req.get("Idempotency-Key");
    if (requestKey) {
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(requestKey)) throw new ApiError(400, "Invalid booking request key.");
      // The existing primary-key uniqueness constraint also protects concurrent
      // retries; no migration or separate idempotency collection is required.
      requestedBookingId = new mongoose.Types.ObjectId(createHash("sha256").update(`${req.user._id}:${requestKey}`).digest("hex").slice(0, 24));
      const replay = await findReplay();
      if (replay) return sendReplay(replay);
    }
    const fieldError = validateNewBookingFields(req.body);
    if (fieldError) return res.status(400).json({ success: false, message: fieldError });
    const companyId = req.user.company || req.user.createdBy || req.user._id;
    const {
      customerName,
      mobileNumber,
      alternateMobileNumber,
      occupation,
      destination,
      aadhaarNumber,
      drivingLicenseNumber,

      // We accept this for compatibility with the frontend,
      // but backend calculates the real value.
      totalDays,

      tripType,
      fromDate,
      toDate,
      pickupTime,
      dropTime,
      residents,
      vehicleId,
      vehicleType,

      bookingAmount,
      discountAmount,
      securityDeposit,
      fastagBalance,

      paymentMethod = "phonepe",
      paymentBreakdown = {},
      upiLast4 = "",

      pickupDropRequired = false,
      serviceType = "pickup_drop",
      pickup = {},
      drop = {},
      pickupDropNotes = "",
    } = req.body;

    // ============================================================
    // BASIC VALIDATION
    // ============================================================

    if (!customerName?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Customer name is required.",
      });
    }

    if (!mobileNumber?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Mobile number is required.",
      });
    }

    if (!vehicleId) {
      return res.status(400).json({
        success: false,
        message: "Vehicle is required.",
      });
    }

    if (!mongoose.isValidObjectId(vehicleId)) {
      return res.status(400).json({ success: false, message: "Invalid vehicle id." });
    }

    if (!fromDate || !toDate) {
      return res.status(400).json({
        success: false,
        message: "Trip dates are required.",
      });
    }

    // ============================================================
    // PICKUP / DROP VALIDATION
    // ============================================================

    if (pickupDropRequired) {
      if (
        (serviceType === "pickup" || serviceType === "pickup_drop") &&
        !pickup.location?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Pickup location is required.",
        });
      }

      if (
        (serviceType === "drop" || serviceType === "pickup_drop") &&
        !drop.location?.trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "Drop location is required.",
        });
      }
    }

    // ============================================================
    // DATE PARSER
    //
    // Only accept:
    //
    // YYYY-MM-DD
    //
    // Example:
    // 2026-08-25
    //
    // Store at UTC midnight to prevent timezone shifting.
    // ============================================================

    const parseBookingDate = (value) => {
      if (typeof value !== "string") {
        return null;
      }

      const dateString = value.trim();

      const match = dateString.match(/^(\d{4})-(\d{2})-(\d{2})$/);

      if (!match) {
        return null;
      }

      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);

      const date = new Date(Date.UTC(year, month - 1, day));

      // Validate dates like:
      // 2026-02-31
      // 2026-04-31
      // etc.
      if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
      ) {
        return null;
      }

      return date;
    };

    const finalFromDate = parseBookingDate(fromDate);
    const finalToDate = parseBookingDate(toDate);

    // ============================================================
    // DATE VALIDATION
    // ============================================================

    if (!finalFromDate) {
      return res.status(400).json({
        success: false,
        message: "Invalid start date. Date must be in YYYY-MM-DD format.",
      });
    }

    if (!finalToDate) {
      return res.status(400).json({
        success: false,
        message: "Invalid end date. Date must be in YYYY-MM-DD format.",
      });
    }

    // Start must be before end.
    if (finalFromDate > finalToDate) {
      return res.status(400).json({
        success: false,
        message: "End date cannot be before start date.",
      });
    }

    // ============================================================
    // FUTURE DATE VALIDATION
    //
    // No maximum duration.
    //
    // 25 Aug -> 09 Sep       allowed
    // 25 Aug -> 25 Dec       allowed
    // 25 Aug -> 25 Aug 2027  allowed
    // ============================================================

    const now = new Date();

    const todayKey = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const todayUTC = new Date(`${todayKey}T00:00:00.000Z`);

    if (finalFromDate < todayUTC) {
      return res.status(400).json({
        success: false,
        message: "Booking start date cannot be in the past.",
      });
    }

    // ============================================================
    // CALCULATE TOTAL DAYS
    //
    // Backend is the source of truth.
    // Do not trust frontend totalDays.
    // ============================================================

    const flexibleTime = req.body.flexibleTime === undefined ? false : req.body.flexibleTime;
    const duration = bookingDuration({ fromDate: finalFromDate, toDate: finalToDate, flexibleTime, pickupTime, dropTime });
    if (!duration) return res.status(400).json({ success: false, message: "Invalid booking time mode or pickup/drop date and time." });
    const finalPickupTime = (pickupTime || "08:00 AM").trim();
    const finalDropTime = (dropTime || "08:00 AM").trim();
    const finalTotalDays = duration.days;

    // ============================================================
    // BOOKING MONTH
    //
    // Based on trip start date, not creation date.
    // Example: created 30 Sep for 02 Oct - 05 Oct => "2026-10"
    // Falls back to toDate if fromDate is somehow unavailable.
    // ============================================================

    const bookingMonth = resolveBookingMonth(finalFromDate, finalToDate);

    // ============================================================
    // PAYMENT METHOD VALIDATION
    // ============================================================

    // "gpay" is the stored value for Google Pay (Booking, PaymentHistory and
    // payment reports all use it).
    const VALID_PAYMENT_METHODS = ["cash", "phonepe", "gpay", "razorpay", "mixed"];

    if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment method.",
      });
    }

    const advancePaid = Number(bookingAmount) || 0;

    const normalizedUpiLast4 = String(upiLast4 || "").trim();

    if (paymentMethod === "phonepe" && advancePaid > 0) {
      if (!/^\d{4}$/.test(normalizedUpiLast4)) {
        return res.status(400).json({
          success: false,
          message: "PhonePe UPI last 4 digits are required.",
        });
      }
    }

    if (paymentMethod === "gpay" && advancePaid > 0 && normalizedUpiLast4 && !/^\d{4}$/.test(normalizedUpiLast4)) {
      return res.status(400).json({ success: false, message: "UPI transaction ID must contain exactly 4 digits." });
    }

    const paymentTransactionFields = ["phonepe", "gpay"].includes(paymentMethod) && advancePaid > 0 && normalizedUpiLast4
      ? { transactionId: normalizedUpiLast4 }
      : {};

    const { error: paymentTimeError, collectedAt } = validateBookingPaymentTime({
      paymentMethod,
      bookingAmount: advancePaid,
      paymentDate: req.body.paymentDate,
      paymentTime: req.body.paymentTime,
    });
    if (paymentTimeError) return res.status(400).json({ success: false, message: paymentTimeError });

    // Keep the submitted transaction timestamp on the booking snapshot, even
    // when the booking has no advance payment record yet.
    const paymentDateFields = collectedAt ? {
      paymentDate: collectedAt,
      paymentTime: formatBookingPaymentTime(collectedAt),
      customPaymentDate: collectedAt,
    } : {};

    if (advancePaid < 0) {
      return res.status(400).json({
        success: false,
        message: "Booking amount cannot be negative.",
      });
    }

    // FASTag is optional: blank means 0, anything else must be a valid,
    // non-negative amount.
    const fastagAmount =
      fastagBalance === undefined || fastagBalance === null || fastagBalance === ""
        ? 0
        : Number(fastagBalance);

    if (!Number.isFinite(fastagAmount) || fastagAmount < 0) {
      return res.status(400).json({
        success: false,
        message: "FASTag amount cannot be negative.",
      });
    }

    // Persist every channel exposed by the mixed-payment inputs.
    const breakdown = {
      cash: Number(paymentBreakdown.cash) || 0,
      phonePe: Number(paymentBreakdown.phonePe) || 0,
      gpay: Number(paymentBreakdown.gpay) || 0,
      razorpay: Number(paymentBreakdown.razorpay) || 0,
    };

    // ============================================================
    // MIXED PAYMENT VALIDATION
    // ============================================================

    if (paymentMethod === "mixed") {
      const breakdownSum =
        breakdown.cash + breakdown.phonePe + breakdown.gpay + breakdown.razorpay;

      if (Math.round(breakdownSum * 100) !== Math.round(advancePaid * 100)) {
        return res.status(400).json({
          success: false,
          message: `Payment breakdown (₹${breakdownSum}) does not match the advance amount (₹${advancePaid}).`,
        });
      }
    } else if (advancePaid > 0) {
      breakdown.cash = paymentMethod === "cash" ? advancePaid : 0;

      breakdown.phonePe = paymentMethod === "phonepe" ? advancePaid : 0;

      breakdown.gpay = paymentMethod === "gpay" ? advancePaid : 0;

      breakdown.razorpay = paymentMethod === "razorpay" ? advancePaid : 0;
    }

    // ============================================================
    // VEHICLE
    // ============================================================

    const vehicle = await Vehicle.findOne({
      _id: vehicleId,
      isDeleted: false,
    })
      .select("vehicleName vehicleNumber color pricePerDay category vehicleType deactivation")
      .lean();

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found.",
      });
    }

    // ============================================================
    // PRICING
    // ============================================================

    const vehicleRent = Number(vehicle.pricePerDay || 0) * finalTotalDays;

    const pickupCharge =
      pickupDropRequired &&
      (serviceType === "pickup" || serviceType === "pickup_drop")
        ? Number(pickup.charge || 0)
        : 0;

    const dropCharge =
      pickupDropRequired &&
      (serviceType === "drop" || serviceType === "pickup_drop")
        ? Number(drop.charge || 0)
        : 0;

    const quotationAmount =
      vehicleRent + pickupCharge + dropCharge + fastagAmount;

    const manualDiscountAmount = Number(discountAmount) || 0;
    let membershipDiscountAmount = 0;
    let finalDiscountAmount = manualDiscountAmount;

    const finalSecurityDeposit = Number(securityDeposit) || 0;

    // ============================================================
    // START TRANSACTION
    // ============================================================

    await session.startTransaction();

    // ============================================================
    // CHECK BOOKING CONFLICT
    // ============================================================

    const availabilityLock = await Vehicle.updateOne(
      { _id: vehicle._id, isDeleted: false },
      { $inc: { bookingAvailabilityVersion: 1 } },
      { session },
    );
    if (availabilityLock.matchedCount !== 1) {
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        message: "Vehicle not found.",
      });
    }

    const newStart = new Date(bookingTimestamp(finalFromDate, finalPickupTime));
    const newEnd = new Date(bookingTimestamp(finalToDate, finalDropTime));

    // Read after the availability lock so a deactivation saved concurrently
    // is seen: no booking may run past the vehicle's last bookable day.
    const lockedVehicle = await Vehicle.findById(vehicle._id)
      .select("deactivation")
      .session(session)
      .lean();
    if (isBlockedByVehicleDeactivation(lockedVehicle, newEnd)) {
      await session.abortTransaction();
      return res.status(409).json(vehicleDeactivatedResponse(lockedVehicle));
    }

    // Exact boundary is allowed:
    // Existing ends exactly when new booking starts = NO conflict.
    const existingBookings = await Booking.find({
      vehicleId: vehicle._id,
      isDeleted: false,
      status: {
        $nin: ["cancelled", "completed"],
      },
    })
      .select(
        "_id bookingCode fromDate toDate pickupTime dropTime status customerName",
      )
      .session(session)
      .lean();

    const existingBooking = existingBookings.find((booking) => {
      const existingStart = new Date(bookingTimestamp(bookingDay(booking.fromDate), booking.pickupTime || "08:00 AM"));
      const existingEnd = new Date(bookingTimestamp(bookingDay(booking.toDate), booking.dropTime || "08:00 AM"));

      // Overlap only when:
      // existingStart < newEnd
      // AND existingEnd > newStart
      return existingStart < newEnd && existingEnd > newStart;
    });

    if (existingBooking) {
      await session.abortTransaction();

      return res.status(409).json({
        success: false,
        code: "BOOKING_AVAILABILITY_CONFLICT",
        message: "This vehicle is already booked during the selected date and time range. Refresh availability and choose another slot.",
        conflict: {
          bookingId: existingBooking._id,
          bookingCode: existingBooking.bookingCode || null,
          customerName: existingBooking.customerName || "",
          fromDate: existingBooking.fromDate,
          toDate: existingBooking.toDate,
          pickupTime: existingBooking.pickupTime,
          dropTime: existingBooking.dropTime,
          status: existingBooking.status,
        },
      });
    }

    // Same rule as booking edits: open maintenance blocks the vehicle.
    const existingMaintenance = await Maintenance.findOne({
      vehicle: vehicle._id,
      isDeleted: { $ne: true },
      status: { $nin: ["Cancelled", "Completed"] },
      startDate: { $lt: newEnd },
      endDate: { $gt: newStart },
    })
      .select("_id startDate endDate status")
      .session(session)
      .lean();

    if (existingMaintenance) {
      await session.abortTransaction();

      return res.status(409).json({
        success: false,
        code: "MAINTENANCE_AVAILABILITY_CONFLICT",
        message: "This vehicle has maintenance during the selected dates.",
        conflict: {
          maintenanceId: existingMaintenance._id,
          startDate: existingMaintenance.startDate,
          endDate: existingMaintenance.endDate,
          status: existingMaintenance.status,
        },
      });
    }

    const selectedCustomer = req.body.customerId == null ? null : await resolveBookingCustomerSelection(
      req.user, req.body.customerId, mobileNumber, { session,
        includeSharedCustomers: (await resolveRequestPermissions(req)).effectivePermissions[PERMISSIONS.appUsers.view] === true },
    );

    // Reprice from the actual customer membership inside the booking transaction.
    // Customer-app rules discount rent + pickup/drop, excluding FASTag/deposit
    // and advances. The existing manual discount is applied separately.
    const membershipPricing = await lookupMembershipDiscount(
      mobileNumber, vehicleRent + pickupCharge + dropCharge, { session },
    );
    membershipDiscountAmount = membershipPricing.discount.amount;
    const expectedDiscount = req.body.expectedMembershipDiscount;
    if (expectedDiscount !== undefined && (
      typeof expectedDiscount !== "number" || !Number.isFinite(expectedDiscount) ||
      Math.abs(expectedDiscount - membershipDiscountAmount) > 0.005
    )) {
      throw new ApiError(409, "Membership savings changed. Check membership and review the billing summary before saving again.");
    }
    finalDiscountAmount += membershipDiscountAmount;
    if (membershipDiscountAmount > 0) {
      membershipSavingsAttempted = true;
      const now = new Date();
      const credited = await Membership.updateOne({
        _id: membershipPricing.membership._id,
        plan: membershipPricing.membership.plan,
        $expr: { $and: [
          { $eq: [membershipStatusExpression(now), "active"] },
          { $lte: [
            { $add: [{ $ifNull: ["$totalSaved", 0] }, membershipDiscountAmount] },
            membershipPricing.discount.annualCap,
          ] },
        ] },
      }, { $inc: { totalSaved: membershipDiscountAmount } }, { session });
      if (credited.modifiedCount !== 1) throw new ApiError(409, "Membership savings changed. Check membership and try again.");
    }

    // ============================================================
    // COMPANY
    // ============================================================

    // ============================================================
    // FIND EXISTING LEAD
    // ============================================================

    // Phone numbers identify customers, not unique rental enquiries. Reuse
    // only an unambiguous open enquiry; preserve closed/independent records.
    const enquiryScope = await bookingEnquiryScope(req.user);
    const rentalFromDay = indiaLeadDay(finalFromDate), rentalToDay = indiaLeadDay(finalToDate);
    const candidates = await Lead.find({
      ...enquiryScope,
      ...(selectedCustomer ? { customerId: selectedCustomer._id } : {}),
      mobileNumber: mobileNumber.trim(),
      status: { $nin: CLOSED_LEAD_STATUSES },
      isBookingCreated: { $ne: true },
      bookingId: null,
      $and: [...(enquiryScope.$and || []),
        { $or: [{ fromDate: null }, { fromDate: { $gte: rentalFromDay.start, $lt: rentalFromDay.end } }] },
        { $or: [{ toDate: null }, { toDate: { $gte: rentalToDay.start, $lt: rentalToDay.end } }] },
      ],
    }).limit(2).session(session);
    let lead = candidates.length === 1 ? candidates[0] : null;

    // ============================================================
    // CREATE LEAD IF NOT EXISTS
    // ============================================================

    if (!lead) {
      const [newLead] = await Lead.create(
        [
          {
            customerName: customerName.trim(),

            mobileNumber: mobileNumber.trim(),

            vehicleType: normalizeVehicleCategory(
              vehicle,
              vehicleType === "bike" ? "bike" : "car",
            ),

            vehicleName: vehicle.vehicleName,

            fromDate: finalFromDate,

            toDate: finalToDate,

            totalDays: finalTotalDays,

            residents: Number(residents) || 1,

            source: "other",

            status: "Booking confirmed",

            quotationAmount,

            isBookingCreated: true,

            company: companyId,

            createdBy: req.user._id,

            booking: {
              alternateMobileNumber: alternateMobileNumber?.trim() || "",

              occupation: occupation?.trim() || "",

              destination: destination?.trim() || "",

              aadhaarNumber: aadhaarNumber?.trim() || "",

              drivingLicenseNumber:
                drivingLicenseNumber?.trim().toUpperCase() || "",

              tripType: tripType || "local",

              vehicleId: vehicle._id,

              vehicleName: vehicle.vehicleName,

              bookingAmount: advancePaid,

              discountAmount: finalDiscountAmount,

              createdAt: new Date(),
            },
          },
        ],
        {
          session,
        },
      );

      lead = newLead;
    }

    // A new independent enquiry still belongs to the uniquely resolved
    // existing customer. Keep membership history ID-linked even if contact
    // snapshots change later; never replace an existing customer reference.
    if (!lead.customerId) {
      const customer = selectedCustomer || (await findCustomerByMobile(mobileNumber, { session })).customer;
      if (customer) lead.customerId = customer._id;
    }

    // ============================================================
    // CREATE BOOKING
    // ============================================================

    const [booking] = await Booking.create(
      [
        {
          ...(requestedBookingId ? { _id: requestedBookingId } : {}),
          lead: lead._id,

          company: companyId,

          createdBy: req.user._id,
          bookingSource: "dashboard",

          customerName: customerName.trim(),

          mobileNumber: mobileNumber.trim(),

          alternateMobileNumber: alternateMobileNumber?.trim() || "",

          occupation: occupation?.trim() || "",

          destination: destination?.trim() || "",

          aadhaarNumber: aadhaarNumber?.trim() || "",

          drivingLicenseNumber:
            drivingLicenseNumber?.trim().toUpperCase() || "",

          tripType: tripType || "local",

          // IMPORTANT:
          // Store canonical UTC date.
          fromDate: finalFromDate,

          toDate: finalToDate,

          pickupTime: finalPickupTime,

          dropTime: finalDropTime,

          flexibleTime,


          // Backend calculated value.
          totalDays: finalTotalDays,

          residents: Number(residents) || 1,

          vehicleId: vehicle._id,

          vehicleName: vehicle.vehicleName,

          vehicleNumber: vehicle.vehicleNumber,

          vehicleColor: vehicle.color,

          // Flat fields.
          quotationAmount,

          bookingAmount: advancePaid,

          discountAmount: finalDiscountAmount,

          securityDeposit: finalSecurityDeposit,

          fastagBalance: fastagAmount,

          ...paymentDateFields,
          ...paymentTransactionFields,

          // Structured payment.
          payment: {
            ...paymentDateFields,
            ...paymentTransactionFields,
            rentalRate: Number(vehicle.pricePerDay || 0),
            vehicleRent,

            pickupCharge,

            dropCharge,

            fastagAmount,

            totalAmount: quotationAmount,

            discountAmount: finalDiscountAmount,

            membershipDiscount: membershipDiscountAmount,

            manualDiscount: manualDiscountAmount,

            securityDeposit: finalSecurityDeposit,

            bookingAmountPaid: advancePaid,

            paymentMethod,

            paymentBreakdown: breakdown,
          },

          pickupDropRequired,

          serviceType,

          pickup: {
            location: pickup.location?.trim() || "",

            landmark: pickup.landmark?.trim() || "",

            mapLink: pickup.mapLink?.trim() || "",

            charge: pickupCharge,
          },

          drop: {
            location: drop.location?.trim() || "",

            landmark: drop.landmark?.trim() || "",

            mapLink: drop.mapLink?.trim() || "",

            charge: dropCharge,
          },

          pickupDropNotes: pickupDropNotes?.trim() || "",

          status: "confirmed",
        },
      ],
      {
        session,
      },
    );

    // ============================================================
    // PAYMENT HISTORY + VEHICLE PAYMENT ID
    // ============================================================

    if (advancePaid > 0) {
      const [paymentHistory] = await PaymentHistory.create(
        [
          {
            company: companyId,

            bookingId: booking._id,

            customer: {
              fullName: customerName.trim(),

              mobileNumber: mobileNumber.trim(),
            },

            vehicle: {
              vehicleId: vehicle._id,

              vehicleName: vehicle.vehicleName,

              vehicleNumber: vehicle.vehicleNumber,
            },

            booking: {
              fromDate: finalFromDate,

              toDate: finalToDate,

              bookingAmount: advancePaid,
            },

            // Trip month (from fromDate), e.g. "2026-10".
            bookingMonth,

            amount: advancePaid,

            paymentMethod,

            // Reuse the same timestamp snapshot in the existing advance record.
            ...paymentDateFields,
            ...paymentTransactionFields,

            upiLast4:
              ["phonepe", "gpay"].includes(paymentMethod) && normalizedUpiLast4
                ? [normalizedUpiLast4]
                : [],

            paymentBreakdown: {
              cash: Number(breakdown.cash) || 0,

              phonePe: Number(breakdown.phonePe) || 0,

              gpay: Number(breakdown.gpay) || 0,

              razorpay: Number(breakdown.razorpay) || 0,
            },

            type: "booking",

            note: "Booking advance payment",

            createdBy: req.user._id,
          },
        ],
        { session },
      );

      // Store only the PaymentHistory id on the vehicle.
      await Vehicle.updateOne(
        { _id: vehicle._id },
        { $push: { payments: paymentHistory._id } },
        { session },
      );
    }

    // ============================================================
    // UPDATE LEAD
    // ============================================================

    lead.bookingId = booking._id;

    lead.bookingConfirmedAt = new Date();

    lead.isBookingCreated = true;

    lead.status = "Booking confirmed";
    lead.nextFollowupDate = null;

    await lead.save({
      session,
    });

    // ============================================================
    // COMMIT TRANSACTION
    // ============================================================

    await session.commitTransaction();

    // ============================================================
    // SEND BOOKING WHATSAPP
    // ============================================================

    try {
      // Read outside the committed transaction so only the saved, still
      // confirmed booking can trigger a customer confirmation.
      const confirmedBooking = await Booking.findOne({
        _id: booking._id,
        status: "confirmed",
        isDeleted: false,
      }).select("mobileNumber").lean();

      if (confirmedBooking) {
        const whatsappResult = await sendBookingCreatedMessage(
          confirmedBooking.mobileNumber,
          { user: req.user, event: "booking.created", eventId: booking._id },
        );

        if (whatsappResult.success) console.log("Booking WhatsApp confirmation accepted.");
        else console.warn("Booking WhatsApp confirmation was not accepted.");
      }
    } catch (whatsappError) {
      console.error(
        "Booking WhatsApp Error:",
        { bookingId: String(booking._id) },
      );
    }

    // ============================================================
    // POPULATE VEHICLE
    // ============================================================

    await booking.populate({
      path: "vehicleId",

      select: "vehicleName vehicleNumber color manufacturer model pricePerDay",
    });

    // ============================================================
    // RESPONSE
    // ============================================================

    return res.status(201).json({
      success: true,

      message: "Booking created successfully.",

      booking,

      leadId: lead._id,
    });
  } catch (error) {
    // ============================================================
    // ROLLBACK
    // ============================================================

    if (session.inTransaction()) {
      await session.abortTransaction();
    }

    if (requestedBookingId && (error?.code === 11000 || error?.code === 112 || error?.errorLabels?.includes("TransientTransactionError"))) {
      const replay = await findReplay();
      if (replay) return sendReplay(replay);
    }

    // ============================================================
    // TRANSACTION CONFLICT
    // ============================================================

    if (
      error?.code === 112 ||
      error?.errorLabels?.includes("TransientTransactionError")
    ) {
      return res.status(409).json({
        success: false,
        code: "BOOKING_AVAILABILITY_CONFLICT",

        message:
          membershipSavingsAttempted
            ? "Vehicle availability or membership savings changed. Refresh and try again."
            : "Vehicle availability changed while saving. Refresh availability and review the selected time range.",
      });
    }

    console.error("Create booking failed.");

    next(error);
  } finally {
    await session.endSession();
  }
};

export const getBookingDetails = async (req, res, next) => {
  try {
    const { id } = req.params;

    const booking = await Booking.findOne({
      _id: id,
      isDeleted: false,
    })
      .populate({
        path: "vehicleId",
        select:
          "vehicleName vehicleNumber manufacturer model variant color fuelType transmission seatingCapacity pricePerDay images",
      })
      .populate({
        path: "createdBy",
        select: "fullName email mobileNumber role profileImage",
      })
      .populate({
        path: "handover",
      })
      .populate({
        path: "vehicleReturn",
      })
      .lean();

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    return res.status(200).json({
      success: true,
      booking,
    });
  } catch (error) {
    next(error);
  }
};

const calculateTotalDaysFromDates = (fromDate, toDate) => {
  const start = new Date(fromDate);
  const end = new Date(toDate);

  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);

  const diffMs = end.getTime() - start.getTime();
  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));

  return diffDays < 1 ? 1 : diffDays;
};

// Calendar days and wall-clock times use the same UTC day representation as
// booking creation. Accept stored AM/PM values and the modal's 24-hour inputs.
const bookingDay = (value) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return new Date(value.toISOString().slice(0, 10));
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
};
const bookingMinutes = bookingTimeMinutes;

export const updateBooking = async (req, res, next) => {
  try {
    const fail = (message, status = 400) => res.status(status).json({ success: false, message });
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return fail("Invalid booking id.");
    // Unified fleet: the clicked Fleet Dashboard booking, by _id, whichever
    // company (or legacy employee id) it was stamped with.
    const booking = await Booking.findOne({ _id: id, isDeleted: false });
    if (!booking) return fail("Booking not found.", 404);
    // Hydration defaults are useful for reads, but must not materialize a
    // missing legacy payment field/split during an unrelated booking edit.
    const originalFare = prepareBookingFareEdit(booking);
    if (!["confirmed", "handover_pending"].includes(booking.status) || booking.handover) {
      return fail("Only bookings awaiting handover can be edited.", 409);
    }
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail("Invalid booking update payload.");
    const has = key => Object.hasOwn(body, key);
    const flexibleTime = has("flexibleTime") ? body.flexibleTime : booking.flexibleTime ?? true;
    if (typeof flexibleTime !== "boolean") return fail("Flexible Time must be a boolean.");
    const vehicleId = has("vehicleId") ? body.vehicleId : booking.vehicleId;
    if (!mongoose.isValidObjectId(vehicleId)) return fail("Invalid vehicle id.");
    const vehicle = await Vehicle.findOne({ _id: vehicleId, isDeleted: false });
    if (!vehicle) {
      if (String(vehicleId) === String(booking.vehicleId)) {
        return res.status(409).json({ success: false, code: "BOOKING_VEHICLE_UNAVAILABLE", message: "The saved vehicle is no longer in the fleet. Select another vehicle and save again. No changes were saved." });
      }
      return fail("Vehicle not found.", 404);
    }
    const fromDate = bookingDay(has("fromDate") ? body.fromDate : booking.fromDate);
    const toDate = bookingDay(has("toDate") ? body.toDate : booking.toDate);
    const pickupTime = has("pickupTime") ? body.pickupTime : booking.pickupTime;
    const dropTime = has("dropTime") ? body.dropTime : booking.dropTime;
    const pickupMinutes = bookingMinutes(pickupTime), dropMinutes = bookingMinutes(dropTime);
    if (!fromDate || !toDate) return fail("Invalid pickup or drop date. Use YYYY-MM-DD.");
    if (pickupMinutes === null || dropMinutes === null) return fail("Invalid pickup or drop time.");
    const duration = bookingDuration({ fromDate, toDate, pickupTime, dropTime, flexibleTime });
    if (!duration) return fail("Invalid pickup/drop date and time.");
    const rentalChange = bookingRentalEditDelta(
      booking,
      { fromDate, toDate, pickupTime, dropTime, flexibleTime: has("flexibleTime") ? body.flexibleTime : undefined },
      { vehiclePricePerDay: vehicle.pricePerDay, hasSavedVehicleRent: originalFare.hasVehicleRent },
    );
    if (!rentalChange) return fail("Invalid pickup/drop date and time.");
    if (rentalChange.days !== 0 && rentalChange.rate === null) {
      return fail("The saved daily rental rate could not be determined. No changes were saved.", 409);
    }
    const start = bookingTimestamp(fromDate, pickupTime);
    const end = bookingTimestamp(toDate, dropTime);
    if (end < start || (end === start && typeof booking.flexibleTime !== "boolean")) return fail("Drop date and time must be after pickup date and time.");
    const changedVehicle = String(booking.vehicleId) !== String(vehicle._id);
    const changedRange = changedVehicle || start !== bookingTimestamp(bookingDay(booking.fromDate), booking.pickupTime) || end !== bookingTimestamp(bookingDay(booking.toDate), booking.dropTime);
    // A reschedule or vehicle change is checked under the booking-availability
    // lock, in the same transaction that saves it (see the end of this handler).
    const assertRescheduleAvailable = async (session, lockedVehicle) => {
      const candidates = await Booking.find({ _id: { $ne: booking._id }, vehicleId: vehicle._id, isDeleted: false, status: { $nin: ["cancelled", "completed"] } })
        .select("fromDate toDate pickupTime dropTime").session(session).lean();
      if (candidates.some(item => {
        const lo = bookingTimestamp(bookingDay(item.fromDate), item.pickupTime);
        const hi = bookingTimestamp(bookingDay(item.toDate), item.dropTime);
        return lo < end && hi > start;
      })) throw new ApiError(409, "This vehicle is already booked during the selected dates and times.");
      const maintenance = await Maintenance.exists({ vehicle: vehicle._id, isDeleted: false, status: { $nin: ["Cancelled", "Completed"] }, startDate: { $lt: new Date(end) }, endDate: { $gt: new Date(start) } }).session(session);
      if (maintenance) throw new ApiError(409, "This vehicle has maintenance during the selected dates and times.");
      assertBookableUntil(lockedVehicle, end);
    };

    // Apply only explicitly supported fields; omission preserves saved values.
    const textFields = ["customerName", "mobileNumber", "alternateMobileNumber", "occupation", "destination", "aadhaarNumber", "drivingLicenseNumber", "pickupDropNotes"];
    for (const key of textFields) {
      if (!has(key)) continue;
      if (typeof body[key] !== "string") return fail(`Invalid ${key}.`);
      booking.set(key, body[key].trim());
    }
    if (has("tripType")) {
      if (!Booking.schema.path("tripType").enumValues.includes(body.tripType)) return fail("Invalid trip type.");
      booking.tripType = body.tripType;
    }
    if (has("residents")) {
      if (!Number.isInteger(body.residents) || body.residents < 1) return fail("Residents must be a positive integer.");
      booking.residents = body.residents;
    }
    if (has("pickupDropRequired")) {
      if (typeof body.pickupDropRequired !== "boolean") return fail("pickupDropRequired must be a boolean.");
      booking.pickupDropRequired = body.pickupDropRequired;
    }
    if (has("serviceType")) {
      if (!Booking.schema.path("serviceType").enumValues.includes(body.serviceType)) return fail("Invalid service type.");
      booking.serviceType = body.serviceType;
    }
    const validAmount = value => ["number", "string"].includes(typeof value) && String(value).trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0;
    for (const leg of ["pickup", "drop"]) {
      if (!has(leg)) continue;
      const input = body[leg];
      if (!input || typeof input !== "object" || Array.isArray(input)) return fail(`Invalid ${leg} details.`);
      for (const key of ["location", "landmark", "mapLink", "charge"]) {
        if (!Object.hasOwn(input, key)) continue;
        if (key !== "charge" && typeof input[key] !== "string") return fail(`Invalid ${leg} ${key}.`);
        if (key === "charge" && !validAmount(input[key])) return fail(`Invalid ${leg} charge.`);
        booking.set(`${leg}.${key}`, key === "charge" ? input[key] : input[key].trim());
      }
    }
    const serviceChanged = booking.isModified("pickupDropRequired") || booking.isModified("serviceType");
    if (serviceChanged || has("pickup") || has("drop")) {
      const pickupActive = booking.pickupDropRequired && ["pickup", "pickup_drop"].includes(booking.serviceType);
      const dropActive = booking.pickupDropRequired && ["drop", "pickup_drop"].includes(booking.serviceType);
      if (pickupActive && !booking.pickup?.location?.trim()) return fail("Pickup location is required for the selected service.");
      if (dropActive && !booking.drop?.location?.trim()) return fail("Drop location is required for the selected service.");
      if (!pickupActive && (serviceChanged || Object.hasOwn(body.pickup || {}, "charge"))) booking.set("pickup.charge", 0);
      if (!dropActive && (serviceChanged || Object.hasOwn(body.drop || {}, "charge"))) booking.set("drop.charge", 0);
    }
    booking.fromDate = fromDate;
    booking.toDate = toDate;
    const datesChanged = booking.isModified("fromDate") || booking.isModified("toDate");
    if (has("flexibleTime") && (typeof booking.flexibleTime === "boolean" || flexibleTime !== true)) booking.flexibleTime = flexibleTime;
    booking.pickupTime = pickupTime.trim();
    booking.dropTime = dropTime.trim();
    if (datesChanged || changedVehicle || rentalChange.days !== 0) {
      booking.totalDays = Math.max(1, rentalChange.afterDays);
    }
    if (changedVehicle) {
      booking.vehicleHistory.push({ fromVehicle: { vehicleId: booking.vehicleId, vehicleName: booking.vehicleName, vehicleNumber: booking.vehicleNumber }, toVehicle: { vehicleId: vehicle._id, vehicleName: vehicle.vehicleName, vehicleNumber: vehicle.vehicleNumber }, changedBy: req.user._id, note: "Vehicle changed through booking editor" });
      booking.vehicleId = vehicle._id;
      booking.vehicleName = vehicle.vehicleName;
      booking.vehicleNumber = vehicle.vehicleNumber;
      booking.vehicleColor = vehicle.color;
    }
    const payment = has("payment") ? body.payment : {};
    if (!payment || typeof payment !== "object" || Array.isArray(payment)) return fail("Invalid payment details.");
    const aliases = { vehicleRent: "vehicleRent", discountAmount: "discountAmount", securityDeposit: "securityDeposit", bookingAmountPaid: "bookingAmount", fastagAmount: "fastagBalance", paymentMethod: "paymentMethod" };
    for (const [key, alias] of Object.entries(aliases)) {
      if (!Object.hasOwn(payment, key) && !has(alias)) continue;
      const value = Object.hasOwn(payment, key) ? payment[key] : body[alias];
      if (key !== "paymentMethod" && !validAmount(value)) return fail(`Invalid payment ${key}.`);
      if (key === "paymentMethod" && !Booking.schema.path("payment.paymentMethod").enumValues.includes(value)) return fail("Invalid payment method.");
      booking.set(`payment.${key}`, value);
    }
    const breakdown = Object.hasOwn(payment, "paymentBreakdown") ? payment.paymentBreakdown : body.paymentBreakdown;
    if (breakdown !== undefined && !(breakdown === null && booking.payment.paymentMethod === "mixed")) {
      if (!breakdown || typeof breakdown !== "object" || Array.isArray(breakdown)) return fail("Invalid payment breakdown.");
      for (const key of ["cash", "phonePe", "razorpay"]) {
        if (Object.hasOwn(breakdown, key)) {
          if (!validAmount(breakdown[key])) return fail("Invalid payment breakdown amount.");
          booking.set(`payment.paymentBreakdown.${key}`, breakdown[key]);
        }
      }
    }
    const hasExplicitVehicleRent = Object.hasOwn(payment, "vehicleRent") || has("vehicleRent");
    // Recompute rental fare whenever billable days change (date extensions/reductions,
    // late-drop transitions, or Operation-App 24h+60m extensions), while preserving
    // explicit vehicleRent overrides, collections, and non-extending saves.
    if (rentalChange.days !== 0 && !hasExplicitVehicleRent) {
      booking.payment.vehicleRent = Math.max(0, Math.round((Number(booking.payment.vehicleRent || 0) + rentalChange.amount) * 100) / 100);
      booking.payment.rentalRate = rentalChange.rate;
    }
    if (booking.isModified("pickup.charge")) {
      booking.payment.pickupCharge = booking.pickupDropRequired && ["pickup", "pickup_drop"].includes(booking.serviceType) ? booking.pickup.charge : 0;
    }
    if (booking.isModified("drop.charge")) {
      booking.payment.dropCharge = booking.pickupDropRequired && ["drop", "pickup_drop"].includes(booking.serviceType) ? booking.drop.charge : 0;
    }
    applyBookingFareEdit(booking, originalFare);
    await booking.validate();
    if (changedRange) {
      await withVehicleAvailabilityLock(vehicle._id, async (session, lockedVehicle) => {
        await assertRescheduleAvailable(session, lockedVehicle);
        await booking.save({ session });
      });
    } else {
      await booking.save();
    }
    await booking.populate({ path: "vehicleId", select: "vehicleName vehicleNumber manufacturer model color pricePerDay images" });
    return res.status(200).json({ success: true, message: "Booking updated successfully.", booking });
  } catch (error) {
    next(error);
  }
};

// The calendar and Edit Booking use the unified fleet, including operations-app
// bookings stamped with their creator's company. Both cancellation routes require
// bookings.cancel. Resolve the same saved _id, then scope financial queries/writes
// to its saved company, never the caller's company or a client-supplied value.
async function findCancellationBooking(id, session = null) {
  const booking = await Booking.findOne({ _id: id, isDeleted: false }).session(session);
  if (!booking) throw new ApiError(404, "Booking not found.");
  if (!mongoose.isObjectIdOrHexString(booking.company)) {
    throw new ApiError(409, "This booking has no valid saved company. Correct its company before cancelling.");
  }
  return booking;
}

async function assertCancellationCompanyAccess(user, booking) {
  if (user.role === "SUPER_ADMIN") return;
  const userCompany = user.company || user.createdBy || user._id;
  if (String(userCompany?._id || userCompany) === String(booking.company)) return;
  const bookingOwner = await User.findById(booking.company).select("businessName").lean();
  if (
    !bookingOwner ||
    String(bookingOwner.businessName || "").trim().toLowerCase() !==
      String(user.businessName || "").trim().toLowerCase()
  ) {
    throw new ApiError(403, "You do not have permission to cancel this booking.");
  }
}

export const cancelBooking = async (req, res, next) => {
  let session;
  let input;
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new ApiError(400, "Invalid booking id.");
    }

    input = normalizeCancellationInput(req.body || {});
    if (input.refund) input.refund.customerQrImage = readRefundImage(req.body?.refund?.customerQrImage, req.user);
    const { reason, refund } = input;
    let result;
    session = await mongoose.startSession();

    await session.withTransaction(async () => {
      const booking = await findCancellationBooking(id, session);
      await assertCancellationCompanyAccess(req.user, booking);
      const companyId = booking.company;

      if (booking.status === "cancelled") {
        const replay = await cancellationReplay(booking, refund, reason, session);
        if (replay) {
          result = replay;
          return;
        }
        throw new ApiError(409, "Booking was already cancelled with different details.");
      }

      assertBookingCanBeCancelled(booking);

      if (refund) {
        const existing = await findCancellationRefund(booking._id, companyId, session);
        if (existing) {
          throw new ApiError(409, "A cancellation refund request already exists for this booking.");
        }

        const { refundableAmount } = await getCurrentRefundableBalance(
          booking,
          companyId,
          session,
        );
        if (refund.amount > refundableAmount) {
          throw new ApiError(
            400,
            `Refund amount exceeds the current refundable balance of ₹${refundableAmount.toLocaleString("en-IN")}.`,
          );
        }
      }

      booking.status = "cancelled";
      booking.cancellationReason = reason;
      booking.cancelledAt = new Date();
      booking.cancelledBy = req.user._id;
      await booking.save({ session });

      let refundRequest = null;
      if (refund) {
        refundRequest = await createRefundRequest({
          booking,
          actor: req.user,
          session,
          details: {
            requestKey: `booking-cancellation:${booking._id}`,
            source: "Booking Cancellation",
            vehicleNumber: booking.vehicleNumber,
            amount: refund.amount,
            method: refund.method,
            customerUpiId: refund.customerUpiId,
            proofImageUrl: refund.proofImageUrl,
            customerQrImage: refund.customerQrImage,
            reason,
          },
        });
      }

      result = { booking, refundRequest, replayed: false };
    });

    invalidateBookingsCache();
    return res.status(200).json({
      success: true,
      message: result.replayed
        ? "Booking cancellation already processed."
        : "Booking cancelled successfully.",
      replayed: result.replayed,
      booking: result.booking,
      refundRequest: result.refundRequest,
    });
  } catch (error) {
    if (error?.code === 11000) {
      // The unique cancellation key can win a race independently of transaction retries.
      try {
        const booking = await findCancellationBooking(req.params.id);
        const replay = booking && await cancellationReplay(booking, input.refund, input.reason);
        if (replay) {
          invalidateBookingsCache();
          return res.status(200).json({
            success: true,
            message: "Booking cancellation already processed.",
            replayed: true,
            booking: replay.booking,
            refundRequest: replay.refundRequest,
          });
        }
      } catch (lookupError) {
        return next(lookupError);
      }
      next(new ApiError(409, "A cancellation refund request already exists for this booking."));
    } else {
      next(error);
    }
  } finally {
    await session?.endSession();
  }
};

export const getBookingCancellationDetails = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new ApiError(400, "Invalid booking id.");
    }

    const booking = await findCancellationBooking(id);
    await assertCancellationCompanyAccess(req.user, booking);
    assertBookingCanBeCancelled(booking);

    const refundBalance = await getCurrentRefundableBalance(
      booking,
      booking.company,
    );
    return res.status(200).json({
      success: true,
      bookingId: String(booking._id),
      bookingAmount: booking.bookingAmount ?? booking.payment?.bookingAmountPaid ?? null,
      ...refundBalance,
      hasActiveRefundRequest: refundBalance.reservedAmount > 0,
    });
  } catch (error) {
    next(error);
  }
};
