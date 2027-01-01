import { rentalVersion, rentalPaymentTotals } from "../services/rentalBilling.js";
import mongoose from "mongoose";
import Handover from "../models/handover.model.js";
import Vehicle from "../models/vehicle.model.js";
import { sendBookingConfirmation } from "../services/wati.service.js";
import VehicleReturn from "../models/vehicleReturn.model.js";
import Booking from "../models/booking.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import { isActiveRentalRequest, rentalEditRecord, rentalEditor, commitRental, discardRentalUploads } from "../services/activeRental.service.js";
import { getHandoverTrackingList, getHandoverTrackingDetails } from "../services/handoverRead.service.js";
import { isBlockedByVehicleDeactivation, vehicleDeactivatedResponse } from "../../shared/vehicleDeactivation.mjs";
import {
  assertBookableUntil,
  sendVehicleAvailabilityError,
  VehicleAvailabilityError,
  withVehicleAvailabilityLock,
} from "../services/vehicleAvailability.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import Customer from "../models/customer.model.js";
import { lookupMembershipByMobile } from "../services/membershipLookup.js";
import { resolvePaymentDateTime } from "../utils/paymentDate.helper.js";
import { normalizePaymentMethod } from "../../shared/paymentReporting.mjs";
import {
  getMobileVariants,
  invalidateCustomerLookupCache,
  lookupCustomerProfileByMobile,
  normalizeCustomerOrigin,
} from "../utils/customerLookup.js";

const PAGE_SIZE_DEFAULT = 10;
const MAX_PAGE_LIMIT = 30;
const toPlain = (val) =>
  val && typeof val.toObject === "function" ? val.toObject() : { ...(val || {}) };

const formatTimeIST = (date) => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  return d
    .toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      timeZone: "Asia/Kolkata",
    })
    .toUpperCase();
};

const getRequiredHandoverImages = async (handover) => {
  const required = [
    "customerPhoto",
    "customerProfileImage",
    "customerWithVehicle",
    "idCardFront",
    "idCardBack",
    "vehicleFront",
    "vehicleRear",
    "vehicleLeft",
    "vehicleRight",
  ];

  const vehicleId = handover?.vehicle?.vehicleId;
  if (vehicleId) {
    const vehicle = await Vehicle.findById(vehicleId)
      .select("category vehicleType seatingCapacity")
      .lean();
    const isBike =
      String(vehicle?.category || "").toLowerCase() === "bike" ||
      String(vehicle?.vehicleType || "").toLowerCase() === "bike" ||
      (vehicle?.seatingCapacity != null && Number(vehicle.seatingCapacity) <= 2);
    if (isBike) {
      required.push("bikeHandle", "indicator");
    }
  }

  return required;
};
//extra function helper
const IST_TZ = "Asia/Kolkata";
// recieved list
function istDayBoundsUTC(yyyyMmDd) {
  const startUTC = new Date(`${yyyyMmDd}T00:00:00+05:30`);
  const endUTC = new Date(startUTC.getTime() + 24 * 60 * 60 * 1000);
  return { startUTC, endUTC };
}
// recieved list helper
async function countNonCompleted(baseMatch, dateFilter) {
  const result = await Handover.aggregate([
    { $match: { ...baseMatch, ...dateFilter } },
    {
      $lookup: {
        from: VehicleReturn.collection.name,
        let: { hid: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$handover", "$$hid"] },
                  { $eq: ["$returnStatus", "completed"] },
                ],
              },
            },
          },
          { $limit: 1 },
        ],
        as: "ret",
      },
    },
    { $match: { ret: { $size: 0 } } },
    { $count: "count" },
  ]);
  return result[0]?.count || 0;
}

/* =========================================================
   HELPERS
========================================================= */

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const startOfDay = (date) => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const endOfDay = (date) => {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
};

const parseDateParam = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

// ==========================================
// Draft contoller
// ==========================================
export const createDraftHandover = async (req, res) => {
  try {
    const draft = await Handover.create({
      company: req.user.company || req.user._id,
      createdBy: req.user._id,

      bookingStatus: "draft",

      draftProgress: {
        enabled: true,
        currentScreen: "customer",
        customerCompleted: false,
        vehicleCompleted: false,
        tripCompleted: false,
        paymentCompleted: false,
        imagesCompleted: false,
        uploadedImages: 0,
        totalImages: 9,
        lastSavedAt: new Date(),
      },

      customer: {
        fullName: "",
        mobileNumber: "",
        alternateMobileNumber: "",
        occupation: "",
        origin: "",
        destination: "",
      },

      identity: {
        aadhaarNumber: "",
        drivingLicenseNumber: "",
      },

      vehicle: {
        vehicleId: null,
        vehicleName: "",
        vehicleNumber: "",
        vehicleColor: "",
        handoverKm: 0,
      },

      trip: {
        tripType: "local",
        numberOfDays: 1,
        pickupDateTime: null,
        dropDateTime: null,
      },

      payment: {
        fuelLevel: 7,
        fastTagBalance: 0,
        fastTagPayableAmount: 0,
        totalFare: 0,
        securityDeposit: 0,
        extraCharges: 0,
        discountAmount: 0,
        totalAmount: 0,
        bookingAmountPaid: 0,
        amountReceivedNow: 0,
        balanceAmount: 0,
        paymentMethod: "cash",
        paymentBreakdown: {
          cash: 0,
          phonePe: 0,
          gpay: 0,
          razorpay: 0,
        },
        paymentStatus: "pending",
      },

      notes: "",

      images: {
        customerPhoto: "",
        customerProfileImage: "",
        customerWithVehicle: "",
        idCardFront: "",
        idCardBack: "",
        vehicleFront: "",
        vehicleRear: "",
        vehicleLeft: "",
        vehicleRight: "",
        tyreFront: "",
        tyreRear: "",
        tyreLeft: "",
        tyreRight: "",
        bikeHandle: "",
        indicator: "",
      },
    });

    return res.status(201).json({
      success: true,
      message: "Draft handover created successfully.",
      data: {
        handoverId: draft._id,
        bookingStatus: draft.bookingStatus,
        draftProgress: draft.draftProgress,
      },
    });
  } catch (error) {
    console.error("Create Draft Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to create draft.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const updateDraftHandover = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid handover id",
      });
    }

    const handover = await Handover.findById(id);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Draft not found",
      });
    }

    if (handover.bookingStatus && handover.bookingStatus !== "draft") {
      return res.status(409).json({
        success: false,
        message: "This handover has already been finalized and cannot be overwritten as a draft.",
      });
    }

    const { customer, identity, vehicle, trip, payment, notes, currentScreen } =
      req.body;

    if (customer) {
      const nextCustomer = {
        ...toPlain(handover.customer),
        ...customer,
      };
      if (customer.origin !== undefined) {
        nextCustomer.origin = normalizeCustomerOrigin(customer.origin);
      }
      handover.customer = nextCustomer;
    }

    if (identity) {
      handover.identity = {
        ...toPlain(handover.identity),
        ...identity,
      };
    }

    if (vehicle) {
      handover.vehicle = {
        ...toPlain(handover.vehicle),
        ...vehicle,
      };
    }

    if (trip) {
      handover.trip = {
        ...toPlain(handover.trip),
        ...trip,
      };
    }

    if (payment) {
      handover.payment = {
        ...toPlain(handover.payment),
        ...payment,
      };
    }

    if (notes !== undefined) {
      handover.notes = notes;
    }

    if (!handover.draftProgress || typeof handover.draftProgress !== "object") {
      handover.draftProgress = {};
    }

    if (currentScreen) {
      handover.draftProgress.currentScreen = currentScreen;
    }

    handover.draftProgress.enabled = true;
    handover.draftProgress.lastSavedAt = new Date();

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Draft auto-saved.",
      data: handover,
    });
  } catch (error) {
    console.error("Update Draft Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to save draft.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const updateDraftImages = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid handover id",
      });
    }

    const handover = await Handover.findById(id);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Draft not found",
      });
    }

    if (!handover.images) {
      handover.images = {};
    }

    const files = req.files || {};

    const imageFields = [
      "customerPhoto",
      "customerProfileImage",
      "customerWithVehicle",
      "idCardFront",
      "idCardBack",
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",
      "drivingLicenseFront",
      "drivingLicenseBack",
      "toolkit",
      "spareTyre",
      "tyreFront",
      "tyreRear",
      "tyreLeft",
      "tyreRight",
      "bikeHandle",
      "indicator",
    ];

    for (const field of imageFields) {
      if (files[field]?.[0]?.path) {
        handover.images[field] = files[field][0].path;
      }
    }

    if (!handover.draftProgress || typeof handover.draftProgress !== "object") {
      handover.draftProgress = {};
    }
    const requiredImages = await getRequiredHandoverImages(handover);
    const uploadedCount = requiredImages.filter(
      (k) => typeof handover.images[k] === "string" && handover.images[k].trim() !== "",
    ).length;

    handover.draftProgress.enabled = true;
    handover.draftProgress.currentScreen = "images";
    handover.draftProgress.uploadedImages = uploadedCount;
    handover.draftProgress.totalImages = requiredImages.length;
    handover.draftProgress.imagesCompleted = uploadedCount === requiredImages.length;
    handover.draftProgress.lastSavedAt = new Date();

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Images saved successfully.",
      data: {
        uploadedImages: handover.draftProgress.uploadedImages,
        totalImages: handover.draftProgress.totalImages,
        imagesCompleted: handover.draftProgress.imagesCompleted,
      },
    });
  } catch (error) {
    console.error("Upload Draft Images Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to upload images.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const getLatestDraftHandover = async (req, res) => {
  try {
    const draft = await Handover.findOne({
      bookingStatus: "draft",
      isDeleted: false,
    })
      .populate("vehicle.vehicleId", "vehicleName vehicleNumber")
      .sort({ updatedAt: -1 })
      .lean();

    if (!draft) {
      return res.status(200).json({
        success: true,
        data: null,
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        _id: draft._id,

        customer: draft.customer,

        vehicle: draft.vehicle,

        trip: draft.trip,

        payment: draft.payment,

        images: draft.images,

        draftProgress: draft.draftProgress,

        bookingStatus: draft.bookingStatus,

        updatedAt: draft.updatedAt,
      },
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch latest draft.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const getHandoverById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid handover id",
      });
    }

    const handover = await Handover.findById(id)
      .populate("createdBy", "fullName email mobileNumber role")
      .populate("vehicle.vehicleId")
      .populate("extensionBills.createdBy", "fullName email")
      .lean();

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const payment = handover.payment || {};
    const billSummary = payment.billSummary || {};

    const extensionBills = [...(handover.extensionBills || [])].sort(
      (a, b) => a.billNumber - b.billNumber,
    );

    const totalExtensionAmount = extensionBills.reduce(
      (sum, bill) => sum + (bill.extensionAmount || 0),
      0,
    );

    const totalExtensionCollected = extensionBills.reduce(
      (sum, bill) => sum + (bill.amountCollected || 0),
      0,
    );

    const extensionHistory = extensionBills.map((bill) => ({
      _id: bill._id,

      billNumber: bill.billNumber,

      previousDropDateTime: bill.previousDropDateTime,
      newDropDateTime: bill.newDropDateTime,

      previousNumberOfDays: bill.previousNumberOfDays,
      newNumberOfDays: bill.newNumberOfDays,

      extraDays: bill.extraDays,

      extensionAmount: bill.extensionAmount,

      amountCollected: bill.amountCollected,

      remainingAmount: Math.max(
        (bill.extensionAmount || 0) - (bill.amountCollected || 0),
        0,
      ),

      totalFareAfterThisBill: bill.totalFareAfterThisBill,

      reason: bill.reason,

      createdBy: bill.createdBy,

      createdAt: bill.createdAt,
    }));

    const latestExtension =
      extensionHistory.length > 0
        ? extensionHistory[extensionHistory.length - 1]
        : null;

    handover.payment.billSummary = {
      ...billSummary,

      extensionSummary: {
        totalExtensions: extensionHistory.length,

        totalExtensionAmount,

        totalExtensionCollected,

        totalOutstanding: Math.max(
          totalExtensionAmount - totalExtensionCollected,
          0,
        ),

        latestExtension,

        history: extensionHistory,
      },
    };

    return res.status(200).json({
      success: true,
      data: handover,
    });
  } catch (error) {
    console.error("GET HANDOVER BY ID ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch handover.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const completeDraftHandover = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid handover id",
      });
    }

    const handover = await Handover.findById(id);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Draft not found",
      });
    }

    if (!handover.draftProgress?.customerCompleted) {
      return res.status(400).json({
        success: false,
        message: "Customer details are incomplete.",
      });
    }

    if (!handover.draftProgress?.vehicleCompleted) {
      return res.status(400).json({
        success: false,
        message: "Vehicle details are incomplete.",
      });
    }

    if (!handover.draftProgress?.tripCompleted) {
      return res.status(400).json({
        success: false,
        message: "Trip details are incomplete.",
      });
    }

    if (!handover.draftProgress?.paymentCompleted) {
      return res.status(400).json({
        success: false,
        message: "Payment details are incomplete.",
      });
    }

    if (!handover.draftProgress?.imagesCompleted) {
      return res.status(400).json({
        success: false,
        message: `Please upload all images (${handover.draftProgress?.uploadedImages || 0}/${handover.draftProgress?.totalImages || 0}).`,
      });
    }

    const vehicle = await Vehicle.findById(handover.vehicle.vehicleId);

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found.",
      });
    }

    if (vehicle.status !== "available") {
      return res.status(400).json({
        success: false,
        message: "Vehicle is not available.",
      });
    }

    const dropAt = new Date(handover.trip?.dropDateTime);
    if (isBlockedByVehicleDeactivation(vehicle, dropAt)) {
      return res.status(409).json(vehicleDeactivatedResponse(vehicle));
    }

    handover.bookingStatus = "confirmed";
    if (!handover.draftProgress) handover.draftProgress = {};
    handover.draftProgress.enabled = false;
    handover.draftProgress.currentScreen = "completed";

    // Re-checked under the booking-availability lock, in the transaction
    // that starts the rental.
    await withVehicleAvailabilityLock(vehicle._id, async (session, lockedVehicle) => {
      assertBookableUntil(lockedVehicle, dropAt);
      if (lockedVehicle.status !== "available") {
        throw new VehicleAvailabilityError(409, {
          success: false,
          code: "VEHICLE_ALREADY_ACTIVE",
          message: "Vehicle is no longer available.",
        });
      }
      await Vehicle.updateOne(
        { _id: vehicle._id },
        {
          $set: {
            status: "rent",
            ...(handover.vehicle?.handoverKm
              ? { currentKm: handover.vehicle.handoverKm }
              : {}),
          },
        },
        { session },
      );
      await handover.save({ session });
      if (handover.bookingId) {
        await Booking.findByIdAndUpdate(
          handover.bookingId,
          { $set: { status: "vehicle_handover", handover: handover._id } },
          { session },
        );
      }
    });

    try {
      const result = await sendBookingConfirmation({
        notificationContext: { user: req.user, event: "handover.completed", eventId: handover._id },
        customer: handover.customer,
        vehicle: handover.vehicle,
        trip: handover.trip,
        payment: handover.payment,
      });
      if (!result.success) console.warn("Handover WhatsApp confirmation was not accepted.");
    } catch (err) {
      console.warn("Handover WhatsApp confirmation failed.");
    }

    return res.status(200).json({
      success: true,
      message: "Handover completed successfully.",
      data: handover,
    });
  } catch (error) {
    if (sendVehicleAvailabilityError(res, error)) return;
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Unable to complete handover.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
// ==========================================
// CREATE HANDOVER
// ==========================================
export const createHandover = async (req, res, next) => {
  try {
    const {
      bookingId,
      customer,
      identity,
      vehicle,
      trip,
      payment,
      notes,
      bookingStatus,
    } = req.body;

    const files = req.files || {};

    // ==========================
    // VALIDATIONS
    // ==========================
    if (!customer?.fullName || !customer?.mobileNumber) {
      return res.status(400).json({
        success: false,
        message: "Customer details are required",
      });
    }

    if (!identity?.aadhaarNumber || !identity?.drivingLicenseNumber) {
      return res.status(400).json({
        success: false,
        message: "Aadhaar and Driving License are required",
      });
    }

    if (!vehicle?.vehicleId) {
      return res.status(400).json({
        success: false,
        message: "Vehicle selection is required",
      });
    }

    if (!trip?.pickupDateTime || !trip?.dropDateTime) {
      return res.status(400).json({
        success: false,
        message: "Trip dates are required",
      });
    }

    const pickupDT = new Date(trip.pickupDateTime);
    const dropDT = new Date(trip.dropDateTime);

    if (Number.isNaN(pickupDT.getTime()) || Number.isNaN(dropDT.getTime())) {
      return res.status(400).json({
        success: false,
        message: "Invalid pickup or drop date/time",
      });
    }

    if (dropDT.getTime() <= pickupDT.getTime()) {
      return res.status(400).json({
        success: false,
        message: "Drop date/time must be after pickup date/time",
      });
    }

    // ==========================
    // NORMALIZE / VALIDATE PAYMENT METHOD, SPLITS, UPI LAST 4 & DATE/TIME
    // ==========================
    const rawUpiLast4 =
      payment?.upiLast4 ||
      payment?.transactionId ||
      req.body.transactionId ||
      req.body.upiLast4;
    const upiLast4List = Array.isArray(rawUpiLast4)
      ? rawUpiLast4
      : rawUpiLast4
        ? [rawUpiLast4]
        : [];

    const normalizedUpiLast4 = upiLast4List
      .map((v) => String(v || "").trim())
      .filter((v) => v.length > 0);

    const handoverPaymentMethod =
      normalizePaymentMethod(payment?.paymentMethod || "cash") || "cash";
    const handoverReceivedNow = Number(payment?.amountReceivedNow) || 0;
    const mixedCash = Number(payment?.paymentBreakdown?.cash) || 0;
    const mixedPhonePe = Number(payment?.paymentBreakdown?.phonePe) || 0;
    const mixedGpay = Number(payment?.paymentBreakdown?.gpay) || 0;
    const mixedRazorpay = Number(payment?.paymentBreakdown?.razorpay) || 0;
    const mixedOnline = mixedPhonePe + mixedGpay + mixedRazorpay;

    if (handoverPaymentMethod === "mixed" && handoverReceivedNow > 0) {
      if (mixedCash <= 0) {
        return res.status(400).json({
          success: false,
          message: "Mixed payment requires entering the cash amount.",
        });
      }
      if (mixedOnline <= 0) {
        return res.status(400).json({
          success: false,
          message:
            "Mixed payment requires entering an online payment amount (PhonePe, GPay, or Razorpay).",
        });
      }
      const mixedSum = mixedCash + mixedOnline;
      if (Math.round(mixedSum * 100) !== Math.round(handoverReceivedNow * 100)) {
        return res.status(400).json({
          success: false,
          message: `Payment breakdown (₹${mixedSum}) does not match the received amount (₹${handoverReceivedNow}).`,
        });
      }
    }

    const isDigitalHandoverPayment = [
      "phonepe",
      "gpay",
      "razorpay",
      "mixed",
    ].includes(handoverPaymentMethod);

    const isRazorpayOnlyHandover =
      handoverPaymentMethod === "razorpay" ||
      (handoverPaymentMethod === "mixed" &&
        mixedPhonePe <= 0 &&
        mixedGpay <= 0 &&
        mixedRazorpay > 0);

    if (handoverReceivedNow > 0 && isDigitalHandoverPayment && !isRazorpayOnlyHandover) {
      if (normalizedUpiLast4.length === 0) {
        return res.status(400).json({
          success: false,
          message:
            "Transaction ID / UPI last 4 digits are required and must be exactly 4 numbers.",
        });
      }
    }

    const hasInvalidUpiEntry = normalizedUpiLast4.some((v) => !/^\d{4}$/.test(v));

    if (hasInvalidUpiEntry) {
      return res.status(400).json({
        success: false,
        message: "Each UPI last 4 digits entry must contain exactly 4 numbers",
      });
    }

    const handoverPaymentDate = payment?.paymentDate || req.body.paymentDate;
    const handoverPaymentTime = payment?.paymentTime || req.body.paymentTime;
    const handoverCustomPaymentDate =
      payment?.customPaymentDate || req.body.customPaymentDate;

    // Require explicit date/time for digital payments when staff submits them from the handover UI
    // (preserve flexibility when neither paymentDate nor paymentMethod=mixed/upi is supplied without amount).
    const fuelLevelRaw =
      payment?.fuelLevel !== undefined
        ? Number(payment.fuelLevel)
        : req.body.fuelLevel !== undefined
          ? Number(req.body.fuelLevel)
          : 1;
    if (!Number.isFinite(fuelLevelRaw) || fuelLevelRaw < 0 || fuelLevelRaw > 7) {
      return res.status(400).json({
        success: false,
        message: "Invalid fuel level",
      });
    }

    // ==========================
    // CHECK VEHICLE
    // ==========================
    const selectedVehicle = await Vehicle.findOne({
      _id: vehicle.vehicleId,
      isDeleted: false,
    });

    if (!selectedVehicle) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found",
      });
    }

    if (isBlockedByVehicleDeactivation(selectedVehicle, dropDT)) {
      return res.status(409).json(vehicleDeactivatedResponse(selectedVehicle));
    }

    if (selectedVehicle.status !== "available") {
      const existingActive = await Handover.findOne({
        "vehicle.vehicleId": selectedVehicle._id,
        handoverStatus: "active",
        bookingStatus:
          selectedVehicle.status === "rent"
            ? { $nin: ["cancelled", "completed"] }
            : { $nin: ["draft", "cancelled", "completed"] },
        isDeleted: { $ne: true },
      })
        .sort({ createdAt: -1 })
        .select("_id bookingId customer.fullName vehicle.vehicleName vehicle.vehicleNumber")
        .lean();

      if (existingActive) {
        return res.status(409).json({
          success: false,
          code: "VEHICLE_ALREADY_ACTIVE",
          message: `${selectedVehicle.vehicleName || "This vehicle"} is currently active on another rental.`,
          activeHandover: {
            handoverId: existingActive._id,
            bookingId: existingActive.bookingId || null,
            customerName: existingActive.customer?.fullName || "",
            vehicleId: selectedVehicle._id,
            vehicleNumber: existingActive.vehicle?.vehicleNumber || selectedVehicle.vehicleNumber,
          },
        });
      }

      return res.status(400).json({
        success: false,
        message: "Selected vehicle is not available",
      });
    }

    const booking =
      bookingId && mongoose.Types.ObjectId.isValid(bookingId)
        ? await Booking.findById(bookingId)
        : null;

    const resolvedPayment = resolvePaymentDateTime(
      handoverPaymentDate,
      handoverPaymentTime,
      handoverCustomPaymentDate,
      Number(payment?.amountReceivedNow) > 0 ||
        Number(payment?.bookingAmountPaid) > 0,
    );

    const num = (v) => {
      const parsed = Number(v);
      return Number.isFinite(parsed) ? parsed : 0;
    };

    const resolvedMembershipDiscount = num(
      payment?.membershipDiscount ??
        req.body.membershipDiscount ??
        booking?.membershipDiscount ??
        booking?.payment?.membershipDiscount,
    );
    const resolvedSawariCashUsed = num(
      payment?.sawariCashUsed ??
        req.body.sawariCashUsed ??
        booking?.sawariCashUsed ??
        booking?.payment?.sawariCashUsed,
    );
    const resolvedCouponDiscount = num(
      payment?.couponDiscount ??
        req.body.couponDiscount ??
        booking?.couponDiscount ??
        booking?.payment?.couponDiscount,
    );
    const resolvedManualDiscount = num(
      payment?.manualDiscount ??
        req.body.manualDiscount ??
        booking?.payment?.manualDiscount,
    );
    const resolvedCouponCode = String(
      payment?.couponCode ??
        req.body.couponCode ??
        booking?.couponCode ??
        booking?.payment?.couponCode ??
        "",
    ).trim();

    const resolvedDriverCharge = Math.max(
      0,
      num(payment?.driverCharge ?? req.body.driverCharge),
    );
    const resolvedDriverMode =
      resolvedDriverCharge > 0 ||
      String(payment?.driverMode || req.body.driverMode || "")
        .trim()
        .toLowerCase() === "with driver"
        ? "With Driver"
        : "Self Drive";

    const resolvedFare = num(payment?.totalFare);
    const resolvedFastag =
      num(payment?.fastTagPayableAmount) ||
      num(payment?.fastTagBalance) ||
      num(payment?.fastagAmount);
    const resolvedPickupCharge = num(
      payment?.pickupCharge ?? booking?.pickup?.charge ?? booking?.payment?.pickupCharge,
    );
    const resolvedDropCharge = num(
      payment?.dropCharge ?? booking?.drop?.charge ?? booking?.payment?.dropCharge,
    );
    const resolvedSecurityDeposit = num(payment?.securityDeposit);
    const resolvedExtraCharges = num(payment?.extraCharges);
    const resolvedChallanAmount = num(
      payment?.challanAmount ?? payment?.billSummary?.challanAmount,
    );
    const resolvedTotalDiscount = Math.max(
      num(payment?.discountAmount),
      resolvedManualDiscount +
        resolvedMembershipDiscount +
        resolvedCouponDiscount +
        resolvedSawariCashUsed,
    );
    const grossHandoverCharges =
      resolvedFare +
      resolvedDriverCharge +
      resolvedFastag +
      resolvedPickupCharge +
      resolvedDropCharge +
      resolvedSecurityDeposit +
      resolvedExtraCharges;
    const netHandoverTotalAmount = Math.max(
      0,
      grossHandoverCharges - resolvedTotalDiscount,
    );
    const resolvedAdvancePaid = num(payment?.bookingAmountPaid);
    const resolvedReceivedNow = num(payment?.amountReceivedNow);
    const resolvedHandoverBalance = Math.max(
      0,
      Math.round((netHandoverTotalAmount - (resolvedAdvancePaid + resolvedReceivedNow)) * 100) / 100,
    );

    const resolvedOrigin = normalizeCustomerOrigin(customer.origin);

    // ==========================
    // CREATE HANDOVER (TRANSACTION + LOCK)
    // ==========================
    const handover = await withVehicleAvailabilityLock(
      selectedVehicle._id,
      async (session, lockedVehicle) => {
        assertBookableUntil(lockedVehicle, dropDT);
        if (lockedVehicle.status !== "available") {
          throw new VehicleAvailabilityError(409, {
            success: false,
            code: "VEHICLE_ALREADY_ACTIVE",
            message: "This vehicle is currently on another active rental.",
          });
        }

        const handoverDoc = {
          company: req.user.company || req.user._id,
          createdBy: req.user._id,
          ...(booking ? { bookingId: booking._id } : {}),
          ...(booking?.handoverOtp?.status
            ? {
                otpStatus: booking.handoverOtp.status,
                otpVerifiedAt: booking.handoverOtp.verifiedAt || undefined,
                otpVerifiedBy: booking.handoverOtp.verifiedBy || undefined,
              }
            : {}),
          customer: {
            fullName: customer.fullName,
            mobileNumber: customer.mobileNumber,
            alternateMobileNumber: customer.alternateMobileNumber || "",
            occupation: customer.occupation || "",
            ...(resolvedOrigin ? { origin: resolvedOrigin } : {}),
            destination: customer.destination || "",
          },

          identity: {
            aadhaarNumber: identity.aadhaarNumber,
            drivingLicenseNumber: identity.drivingLicenseNumber,
          },

          vehicle: {
            vehicleId: selectedVehicle._id,
            vehicleName: selectedVehicle.vehicleName,
            vehicleNumber: selectedVehicle.vehicleNumber,
            vehicleColor: selectedVehicle.color || "",
            handoverKm: num(vehicle?.handoverKm),
            spareAvailable: vehicle?.spareAvailable === true,
            toolkitAvailable: vehicle?.toolkitAvailable === true,
          },

          trip: {
            tripType: trip?.tripType || "local",
            numberOfDays: Math.max(1, num(trip?.numberOfDays) || 1),
            pickupDateTime: pickupDT,
            dropDateTime: dropDT,
          },

          driverMode: resolvedDriverMode,
          ...(resolvedMembershipDiscount > 0
            ? { membershipDiscount: resolvedMembershipDiscount }
            : {}),
          ...(resolvedSawariCashUsed > 0
            ? { sawariCashUsed: resolvedSawariCashUsed }
            : {}),
          ...(resolvedPayment.paymentDate
            ? { paymentDate: resolvedPayment.paymentDate }
            : {}),
          ...(resolvedPayment.paymentTime
            ? { paymentTime: resolvedPayment.paymentTime }
            : {}),
          ...(resolvedPayment.customPaymentDate
            ? { customPaymentDate: resolvedPayment.customPaymentDate }
            : {}),
          ...(normalizedUpiLast4.length > 0
            ? {
                upiLast4: normalizedUpiLast4,
                transactionId: normalizedUpiLast4[0],
              }
            : {}),

          payment: {
            fuelLevel: fuelLevelRaw,
            fastTagBalance: resolvedFastag,
            fastTagPayableAmount: resolvedFastag,
            totalFare: resolvedFare,
            ...(resolvedDriverCharge > 0 ? { driverCharge: resolvedDriverCharge } : {}),
            driverMode: resolvedDriverMode,
            ...(resolvedPickupCharge > 0 ? { pickupCharge: resolvedPickupCharge } : {}),
            ...(resolvedDropCharge > 0 ? { dropCharge: resolvedDropCharge } : {}),
            securityDeposit: resolvedSecurityDeposit,
            extraCharges: resolvedExtraCharges,
            ...(resolvedChallanAmount > 0
              ? { challanAmount: resolvedChallanAmount }
              : {}),
            discountAmount: resolvedTotalDiscount,
            ...(resolvedManualDiscount > 0
              ? { manualDiscount: resolvedManualDiscount }
              : {}),
            ...(resolvedMembershipDiscount > 0
              ? { membershipDiscount: resolvedMembershipDiscount }
              : {}),
            ...(resolvedCouponDiscount > 0
              ? { couponDiscount: resolvedCouponDiscount }
              : {}),
            ...(resolvedCouponCode ? { couponCode: resolvedCouponCode } : {}),
            ...(resolvedSawariCashUsed > 0
              ? { sawariCashUsed: resolvedSawariCashUsed }
              : {}),
            totalAmount: netHandoverTotalAmount,
            bookingAmountPaid: resolvedAdvancePaid,
            amountReceivedNow: resolvedReceivedNow,
            balanceAmount: resolvedHandoverBalance,
            paymentMethod: handoverPaymentMethod,
            ...(resolvedPayment.paymentDate
              ? { paymentDate: resolvedPayment.paymentDate }
              : {}),
            ...(resolvedPayment.paymentTime
              ? { paymentTime: resolvedPayment.paymentTime }
              : {}),
            ...(resolvedPayment.customPaymentDate
              ? { customPaymentDate: resolvedPayment.customPaymentDate }
              : {}),
            ...(normalizedUpiLast4.length > 0
              ? {
                  upiLast4: normalizedUpiLast4,
                  transactionId: normalizedUpiLast4[0],
                }
              : {}),
            paymentBreakdown: {
              cash: mixedCash,
              phonePe: mixedPhonePe,
              ...(mixedGpay > 0 ? { gpay: mixedGpay } : {}),
              razorpay: mixedRazorpay,
            },
            billSummary: {
              totalFare: resolvedFare,
              ...(resolvedDriverCharge > 0
                ? { driverCharge: resolvedDriverCharge }
                : {}),
              fastTagPayable: resolvedFastag,
              pickupCharge: resolvedPickupCharge,
              dropCharge: resolvedDropCharge,
              securityDeposit: resolvedSecurityDeposit,
              extraCharges: resolvedExtraCharges,
              ...(resolvedChallanAmount > 0
                ? { challanAmount: resolvedChallanAmount }
                : {}),
              discountAmount: resolvedTotalDiscount,
              ...(resolvedManualDiscount > 0
                ? { manualDiscount: resolvedManualDiscount }
                : {}),
              ...(resolvedMembershipDiscount > 0
                ? { membershipDiscount: resolvedMembershipDiscount }
                : {}),
              ...(resolvedCouponDiscount > 0
                ? { couponDiscount: resolvedCouponDiscount }
                : {}),
              ...(resolvedCouponCode ? { couponCode: resolvedCouponCode } : {}),
              ...(resolvedSawariCashUsed > 0
                ? { sawariCashUsed: resolvedSawariCashUsed }
                : {}),
              totalAmount: netHandoverTotalAmount,
              bookingAmountPaid: resolvedAdvancePaid,
              amountReceivedNow: resolvedReceivedNow,
              totalCollected: resolvedAdvancePaid + resolvedReceivedNow,
              balanceAmount: resolvedHandoverBalance,
            },
          },

          notes: notes || "",
          bookingStatus: "draft",

          images: {
            customerPhoto: files?.customerPhoto?.[0]?.path || "",
            customerProfileImage: files?.customerProfileImage?.[0]?.path || "",
            customerWithVehicle: files?.customerWithVehicle?.[0]?.path || "",
            idCardFront: files?.idCardFront?.[0]?.path || "",
            idCardBack: files?.idCardBack?.[0]?.path || "",
            drivingLicenseFront: files?.drivingLicenseFront?.[0]?.path || "",
            drivingLicenseBack: files?.drivingLicenseBack?.[0]?.path || "",
            toolkit: files?.toolkit?.[0]?.path || "",
            spareTyre: files?.spareTyre?.[0]?.path || "",
            vehicleFront: files?.vehicleFront?.[0]?.path || "",
            vehicleRear: files?.vehicleRear?.[0]?.path || "",
            vehicleLeft: files?.vehicleLeft?.[0]?.path || "",
            vehicleRight: files?.vehicleRight?.[0]?.path || "",
            tyreFront: files?.tyreFront?.[0]?.path || "",
            tyreRear: files?.tyreRear?.[0]?.path || "",
            tyreLeft: files?.tyreLeft?.[0]?.path || "",
            tyreRight: files?.tyreRight?.[0]?.path || "",
            bikeHandle: files?.bikeHandle?.[0]?.path || "",
            indicator: files?.indicator?.[0]?.path || "",
          },
        };

        const [created] = await Handover.create([handoverDoc], { session });

        await Vehicle.updateOne(
          { _id: selectedVehicle._id },
          {
            $set: {
              status: "rent",
              ...(vehicle?.handoverKm ? { currentKm: num(vehicle.handoverKm) } : {}),
            },
          },
          { session },
        );

        if (booking) {
          let bookingPayStatus = "pending";
          if (resolvedHandoverBalance === 0 && resolvedAdvancePaid + resolvedReceivedNow > 0) {
            bookingPayStatus = "paid";
          } else if (resolvedAdvancePaid + resolvedReceivedNow > 0) {
            bookingPayStatus = "partial";
          }

          const bookingSet = {
            handover: created._id,
            status: "vehicle_handover",
            alternateMobileNumber: customer.alternateMobileNumber || "",
            occupation: customer.occupation || "",
            ...(customer.origin !== undefined ? { origin: resolvedOrigin } : {}),
            destination: customer.destination || "",
            aadhaarNumber: identity.aadhaarNumber,
            drivingLicenseNumber: identity.drivingLicenseNumber,
            tripType: trip?.tripType || booking.tripType || "local",
            fromDate: pickupDT,
            toDate: dropDT,
            pickupTime: formatTimeIST(pickupDT),
            dropTime: formatTimeIST(dropDT),
            totalDays: Math.max(1, num(trip?.numberOfDays) || 1),
            vehicleId: selectedVehicle._id,
            vehicleName: selectedVehicle.vehicleName,
            vehicleNumber: selectedVehicle.vehicleNumber,
            vehicleColor: selectedVehicle.color || "",
            driverMode: resolvedDriverMode,
            quotationAmount: netHandoverTotalAmount,
            discountAmount: resolvedTotalDiscount,
            membershipDiscount: resolvedMembershipDiscount,
            manualDiscount: resolvedManualDiscount,
            couponDiscount: resolvedCouponDiscount,
            couponCode: resolvedCouponCode,
            sawariCashUsed: resolvedSawariCashUsed,
            securityDeposit: resolvedSecurityDeposit,
            fastagBalance: resolvedFastag,
            "payment.vehicleRent": resolvedFare + resolvedDriverCharge,
            "payment.driverCharge": resolvedDriverCharge,
            "payment.fastagAmount": resolvedFastag,
            "payment.securityDeposit": resolvedSecurityDeposit,
            "payment.totalAmount": grossHandoverCharges,
            "payment.discountAmount": resolvedTotalDiscount,
            "payment.manualDiscount": resolvedManualDiscount,
            "payment.membershipDiscount": resolvedMembershipDiscount,
            "payment.couponDiscount": resolvedCouponDiscount,
            "payment.couponCode": resolvedCouponCode,
            "payment.sawariCashUsed": resolvedSawariCashUsed,
            "payment.bookingAmountPaid": resolvedAdvancePaid,
            "payment.balanceAmount": resolvedHandoverBalance,
            "payment.totalCollected": resolvedAdvancePaid + resolvedReceivedNow,
            "payment.paymentStatus": bookingPayStatus,
          };

          const bookingUpdate = { $set: bookingSet };
          if (
            booking.vehicleId &&
            String(booking.vehicleId) !== String(selectedVehicle._id)
          ) {
            bookingUpdate.$push = {
              vehicleHistory: {
                fromVehicle: {
                  vehicleId: booking.vehicleId,
                  vehicleName: booking.vehicleName || "",
                  vehicleNumber: booking.vehicleNumber || "",
                },
                toVehicle: {
                  vehicleId: selectedVehicle._id,
                  vehicleName: selectedVehicle.vehicleName,
                  vehicleNumber: selectedVehicle.vehicleNumber,
                },
                changedBy: req.user._id,
                changedAt: new Date(),
                note: "Vehicle changed during handover",
              },
            };
          }

          await Booking.findByIdAndUpdate(booking._id, bookingUpdate, { session });
        }

        return created;
      },
    );

    // ==========================
    // CREATE PAYMENT HISTORY
    // ==========================
    if (resolvedReceivedNow > 0) {
      try {
        const paymentHistory = await PaymentHistory.create({
          company: req.user.company || req.user._id,
          ...(booking ? { bookingId: booking._id } : {}),
          handoverId: handover._id,
          customer: {
            fullName: customer.fullName,
            mobileNumber: customer.mobileNumber,
          },
          vehicle: {
            vehicleId: selectedVehicle._id,
            vehicleName: selectedVehicle.vehicleName,
            vehicleNumber: selectedVehicle.vehicleNumber,
          },
          booking: {
            fromDate: pickupDT,
            toDate: dropDT,
            bookingAmount: resolvedAdvancePaid,
          },
          amount: resolvedReceivedNow,
          paymentMethod: handoverPaymentMethod,
          ...(resolvedPayment.paymentDate
            ? { paymentDate: resolvedPayment.paymentDate }
            : {}),
          ...(resolvedPayment.paymentTime
            ? { paymentTime: resolvedPayment.paymentTime }
            : {}),
          ...(resolvedPayment.customPaymentDate
            ? { customPaymentDate: resolvedPayment.customPaymentDate }
            : {}),
          upiLast4: normalizedUpiLast4,
          ...(normalizedUpiLast4.length > 0
            ? { transactionId: normalizedUpiLast4[0] }
            : {}),
          paymentBreakdown: {
            cash: mixedCash,
            phonePe: mixedPhonePe,
            ...(mixedGpay > 0 ? { gpay: mixedGpay } : {}),
            razorpay: mixedRazorpay,
          },
          type: "handover",
          note: "Payment received during vehicle handover",
          createdBy: req.user._id,
        });
        await Vehicle.findByIdAndUpdate(selectedVehicle._id, {
          $addToSet: {
            payments: paymentHistory._id,
          },
        });
      } catch (paymentHistoryError) {
        console.error(
          "Payment History Creation Error:",
          paymentHistoryError?.message || paymentHistoryError,
        );
      }
    }

    // ==========================
    // SEND WHATSAPP BOOKING MESSAGE & INVALIDATE CACHE
    // ==========================
    try {
      const result = await sendBookingConfirmation({
        notificationContext: { user: req.user, event: "handover.created", eventId: handover._id },
        customer: handover.customer,
        vehicle: handover.vehicle,
        trip: handover.trip,
        payment: handover.payment,
      });

      console.log("Handover WhatsApp confirmation result:", {
        accepted: result.success,
        localMessageId: result.localMessageId || null,
      });
    } catch {
      console.warn("Handover WhatsApp confirmation failed.");
    }

    invalidateCustomerLookupCache(customer.mobileNumber);

    return res.status(201).json({
      success: true,
      message: "Handover created successfully",
      data: handover,
    });
  } catch (error) {
    if (sendVehicleAvailabilityError(res, error)) return;
    console.error("Create Handover Error:", error);
    next(error);
  }
};

export const uploadHandoverImages = async (req, res, next) => {
  try {
    console.log("FILES RECEIVED:", req.files);

    const { handoverId } = req.params;

    if (!handoverId) {
      return res.status(400).json({
        success: false,
        message: "Handover ID is required",
      });
    }

    const handover = await Handover.findById(handoverId);

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    // Ensure images object exists
    if (!handover.images) {
      handover.images = {};
    }

    const uploadFields = [
      "customerPhoto",
      "customerProfileImage",
      "customerWithVehicle",
      "idCardFront",
      "idCardBack",
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",
      "drivingLicenseFront",
      "drivingLicenseBack",
      "toolkit",
      "spareTyre",
      "tyreFront",
      "tyreRear",
      "tyreLeft",
      "tyreRight",
      "bikeHandle",
      "indicator",
    ];

    for (const field of uploadFields) {
      if (req.files?.[field]?.[0]?.path) {
        handover.images[field] = req.files[field][0].path;
      }
    }

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Handover images uploaded successfully",
      data: handover,
    });
  } catch (error) {
    console.error("UPLOAD ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to upload handover images",
    });
  }
};
//new
export const uploadSingleImage = async (req, res) => {
  console.log(req.file);
  console.log(req.body);
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Image is required",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Image uploaded successfully",
      data: {
        url: req.file.path,
      },
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Image upload failed",
    });
  }
};
// version 1.0
export const saveHandoverImage = async (req, res) => {
  try {
    const { handoverId } = req.params;

    if (!handoverId) {
      return res.status(400).json({
        success: false,
        message: "Handover ID is required",
      });
    }

    const {
      customerPhoto,
      customerProfileImage,
      customerWithVehicle,
      idCardFront,
      idCardBack,
      vehicleFront,
      vehicleRear,
      vehicleLeft,
      vehicleRight,
    } = req.body;

    const update = {};

    if (customerPhoto) update["images.customerPhoto"] = customerPhoto;
    if (customerProfileImage)
      update["images.customerProfileImage"] = customerProfileImage;
    if (customerWithVehicle)
      update["images.customerWithVehicle"] = customerWithVehicle;
    if (idCardFront) update["images.idCardFront"] = idCardFront;
    if (idCardBack) update["images.idCardBack"] = idCardBack;
    if (vehicleFront) update["images.vehicleFront"] = vehicleFront;
    if (vehicleRear) update["images.vehicleRear"] = vehicleRear;
    if (vehicleLeft) update["images.vehicleLeft"] = vehicleLeft;
    if (vehicleRight) update["images.vehicleRight"] = vehicleRight;

    const handover = await Handover.findByIdAndUpdate(
      handoverId,
      {
        $set: update,
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const images = handover.images || {};

    const allImagesUploaded = [
      images.customerPhoto,
      images.customerProfileImage,
      images.customerWithVehicle,
      images.idCardFront,
      images.idCardBack,
      images.vehicleFront,
      images.vehicleRear,
      images.vehicleLeft,
      images.vehicleRight,
    ].every((img) => typeof img === "string" && img.trim() !== "");

    handover.hasUploadedImages = allImagesUploaded;

    if (!allImagesUploaded) {
      handover.bookingStatus = "draft";
    }

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Images saved successfully",
      data: {
        _id: handover._id,
        bookingStatus: handover.bookingStatus,
        hasUploadedImages: handover.hasUploadedImages,
        images: handover.images,
      },
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Failed to save images",
    });
  }
};
// version 1.1
export const saveHandoverImages = async (req, res) => {
  try {
    const { handoverId } = req.params;

    if (!handoverId) {
      return res.status(400).json({
        success: false,
        message: "Handover ID is required",
      });
    }

    const BASE_REQUIRED_IMAGES = [
      "customerPhoto",
      "customerProfileImage",
      "customerWithVehicle",
      "idCardFront",
      "idCardBack",
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",
    ];

    const OPTIONAL_IMAGES = [
      "drivingLicenseFront",
      "drivingLicenseBack",
      "toolkit",
      "spareTyre",
      "tyreFront",
      "tyreRear",
      "tyreLeft",
      "tyreRight",
      "bikeHandle",
      "indicator",
      "odometer",
      "fuelGauge",
      "interior",
      "roofTop",
    ];

    const update = {};

    BASE_REQUIRED_IMAGES.forEach((key) => {
      const value = req.body[key];
      if (typeof value === "string" && value.trim() !== "") {
        update[`images.${key}`] = value.trim();
      }
    });

    OPTIONAL_IMAGES.forEach((key) => {
      const value = req.body[key];
      if (typeof value === "string" && value.trim() !== "") {
        update[`images.${key}`] = value.trim();
      }
    });

    // Optional close-up damage photos (array of Cloudinary URLs)
    let damageImages = req.body.damageImages;

    if (typeof damageImages === "string") {
      try {
        damageImages = JSON.parse(damageImages);
      } catch {
        damageImages = damageImages ? [damageImages] : [];
      }
    }

    if (Array.isArray(damageImages)) {
      update["images.damageImages"] = damageImages
        .filter((url) => typeof url === "string" && url.trim() !== "")
        .map((url) => url.trim());
    }

    const handover = await Handover.findByIdAndUpdate(
      handoverId,
      {
        $set: update,
      },
      {
        new: true,
        runValidators: true,
      },
    );

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const images = handover.images || {};
    const REQUIRED_IMAGES = await getRequiredHandoverImages(handover);

    const uploadedCount = REQUIRED_IMAGES.filter((key) => {
      const value = images[key];
      return typeof value === "string" && value.trim() !== "";
    }).length;

    const totalRequired = REQUIRED_IMAGES.length;

    const allImagesUploaded = uploadedCount === totalRequired;

    const progress = Math.round((uploadedCount / totalRequired) * 100);

    handover.hasUploadedImages = allImagesUploaded;

    // Keep booking as draft until every required image is uploaded
    if (allImagesUploaded) {
      handover.bookingStatus = "confirmed";
      if (handover.draftProgress) {
        handover.draftProgress.imagesCompleted = true;
        handover.draftProgress.enabled = false;
        handover.draftProgress.currentScreen = "completed";
      }
    } else {
      handover.bookingStatus = "draft";
    }

    await handover.save();

    return res.status(200).json({
      success: true,
      message: allImagesUploaded
        ? "All images uploaded successfully."
        : "Images saved successfully. Draft updated.",

      data: {
        _id: handover._id,

        bookingStatus: handover.bookingStatus,

        hasUploadedImages: handover.hasUploadedImages,

        uploadedCount,

        totalRequired,

        progress,

        remainingImages: REQUIRED_IMAGES.filter((key) => {
          const value = images[key];

          return !(typeof value === "string" && value.trim() !== "");
        }),

        images: handover.images,
      },
    });
  } catch (error) {
    console.error("Save Handover Images Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to save images",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
//immediate save image
export const saveSingleHandoverImage = async (req, res) => {
  try {
    const { handoverId } = req.params;
    const { key, url } = req.body;

    if (!handoverId) {
      return res.status(400).json({
        success: false,
        message: "Handover ID is required",
      });
    }

    if (!key) {
      return res.status(400).json({
        success: false,
        message: "Image key is required",
      });
    }

    if (!url || typeof url !== "string" || url.trim() === "") {
      return res.status(400).json({
        success: false,
        message: "Image URL is required",
      });
    }

    const ALLOWED_IMAGES = [
      "customerPhoto",
      "customerProfileImage",
      "customerWithVehicle",
      "idCardFront",
      "idCardBack",
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",

      // Optional / bike / tyre fields
      "drivingLicenseFront",
      "drivingLicenseBack",
      "toolkit",
      "spareTyre",
      "tyreFront",
      "tyreRear",
      "tyreLeft",
      "tyreRight",
      "bikeHandle",
      "indicator",
      "odometer",
      "fuelGauge",
      "interior",
      "roofTop",
    ];

    if (!ALLOWED_IMAGES.includes(key)) {
      return res.status(400).json({
        success: false,
        message: `Invalid image key: ${key}`,
      });
    }

    const handover = await Handover.findById(handoverId);

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const REQUIRED_IMAGES = await getRequiredHandoverImages(handover);

    // Immediately save this single image
    handover.images = handover.images || {};
    handover.images[key] = url.trim();

    // Recalculate required image progress
    const uploadedCount = REQUIRED_IMAGES.filter((imageKey) => {
      const value = handover.images[imageKey];

      return typeof value === "string" && value.trim() !== "";
    }).length;

    const totalRequired = REQUIRED_IMAGES.length;

    const allImagesUploaded = uploadedCount === totalRequired;

    const progress = Math.round((uploadedCount / totalRequired) * 100);

    // Keep your existing flow
    handover.hasUploadedImages = allImagesUploaded;

    if (allImagesUploaded) {
      handover.bookingStatus = "confirmed";
    } else {
      handover.bookingStatus = "draft";
    }

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Image saved successfully",
      data: {
        _id: handover._id,
        key,
        url: handover.images[key],
        bookingStatus: handover.bookingStatus,
        hasUploadedImages: handover.hasUploadedImages,
        uploadedCount,
        totalRequired,
        progress,
        remainingImages: REQUIRED_IMAGES.filter((imageKey) => {
          const value = handover.images[imageKey];

          return !(typeof value === "string" && value.trim() !== "");
        }),
      },
    });
  } catch (error) {
    console.error("Save Single Handover Image Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to save image",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
export const getHandoverImages = async (req, res) => {
  try {
    const { handoverId } = req.params;

    if (!handoverId) {
      return res.status(400).json({
        success: false,
        message: "Handover ID is required",
      });
    }

    const handover = await Handover.findById(handoverId).select(
      "images bookingStatus hasUploadedImages",
    );

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Handover images fetched successfully",
      data: {
        images: handover.images || {},
        bookingStatus: handover.bookingStatus,
        hasUploadedImages: handover.hasUploadedImages,
      },
    });
  } catch (error) {
    console.error("Get Handover Images Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch handover images",
    });
  }
};
// active rental screen new
export const getActiveHandover = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      MAX_PAGE_LIMIT,
      Math.max(1, parseInt(req.query.limit, 10) || PAGE_SIZE_DEFAULT),
    );
    const skip = (page - 1) * limit;

    const tab = ["today", "yesterday", "all"].includes(req.query.tab)
      ? req.query.tab
      : "all";

    const search = String(req.query.search || "").trim();

    // Custom date range (from the filter modal) always wins over the
    // today/yesterday/all tab logic when present.
    const rangeFrom = parseDateParam(req.query.from);
    const rangeTo = parseDateParam(req.query.to);

    const match = {
      handoverStatus: "active",
      isDeleted: false,
    };

    if (rangeFrom || rangeTo) {
      match["trip.pickupDateTime"] = {};
      if (rangeFrom) match["trip.pickupDateTime"].$gte = rangeFrom;
      if (rangeTo) match["trip.pickupDateTime"].$lte = rangeTo;
    } else if (tab === "today") {
      const now = new Date();
      match["trip.pickupDateTime"] = {
        $gte: startOfDay(now),
        $lte: endOfDay(now),
      };
    } else if (tab === "yesterday") {
      const y = new Date();
      y.setDate(y.getDate() - 1);
      match["trip.pickupDateTime"] = {
        $gte: startOfDay(y),
        $lte: endOfDay(y),
      };
    }
    // tab === "all" with no custom range -> no date filter

    if (search) {
      const regex = new RegExp(escapeRegex(search), "i");
      match.$or = [
        { "customer.fullName": regex },
        { "customer.mobileNumber": regex },
        { "vehicle.vehicleName": regex },
        { "vehicle.vehicleNumber": regex },
      ];
    }

    // Only the fields the list screen actually renders. No populate —
    // formatRentalItem on the client never reads the populated
    // vehicle.vehicleId or createdBy fields, so joining them was pure
    // wasted query cost.
    const projection = {
      "customer.fullName": 1,
      "customer.mobileNumber": 1,
      "vehicle.vehicleName": 1,
      "vehicle.vehicleNumber": 1,
      "trip.pickupDateTime": 1,
      "trip.dropDateTime": 1,
      "payment.billSummary.balanceAmount": 1,
      "payment.balanceAmount": 1,
      "images.vehicleFront": 1,
      createdAt: 1,
    };

    const [data, total] = await Promise.all([
      Handover.find(match, projection)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Handover.countDocuments(match),
    ]);

    return res.status(200).json({
      success: true,
      data,
      page,
      limit,
      total,
      hasMore: skip + data.length < total,
      tab,
    });
  } catch (error) {
    console.log("ACTIVE HANDOVER ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch active handovers",
    });
  }
};
//old
export const getActiveHandovers = async (req, res) => {
  try {
    const activeHandovers = await Handover.find({
      handoverStatus: "active",
      isDeleted: false,
    })
      // Only pull the fields the app actually renders instead of full
      // vehicle/user documents — smaller payload, faster to serialize.
      .populate("vehicle.vehicleId", "vehicleName vehicleNumber")
      .populate("createdBy", "fullName")
      // .lean() skips hydrating full Mongoose documents (getters, virtuals,
      // change tracking) since this is a read-only list response — this
      // alone is typically the single biggest speedup for a GET-list route.
      .select(
        "customer vehicle trip payment images handoverStatus isDeleted createdAt",
      )
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      count: activeHandovers.length,
      data: activeHandovers,
    });
  } catch (error) {
    console.log("ACTIVE HANDOVER ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch active handovers",
    });
  }
};

export const getSingleHandover = async (req, res, next) => {
  if (req.query.view === "tracking") {
    try { return res.json(await getHandoverTrackingDetails(req.user, req.params.id, req.query)); }
    catch (error) { return next(error); }
  }
  try {
    const { id } = req.params;

    // .lean() returns plain JS objects instead of full Mongoose documents —
    // skips getters/virtuals/change-tracking overhead. Read-only detail view,
    // so this is a safe, pure speed win and does NOT change the response
    // shape, so the other screen consuming this same endpoint is unaffected.
    const handover = await Handover.findOne({
      _id: id,
      isDeleted: false,
    })
      .populate("createdBy", "fullName email mobileNumber role")
      .populate("vehicle.vehicleId")
      .populate("returnDetails.returnedBy", "fullName email mobileNumber role")
      .populate("extensionBills.createdBy", "fullName email mobileNumber role")
      // NEW: who performed each vehicle swap, so the exchange history can
      // show a name instead of just an id.
      .populate("vehicleHistory.changedBy", "fullName email mobileNumber role")
      .lean();

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const vehicleReturn = await VehicleReturn.findOne({
      handover: handover._id,
    })
      .populate("receivedBy", "fullName email mobileNumber role")
      .lean();

    // With .lean(), `handover` is already a plain object — no .toObject()
    // needed (and calling it on a lean object would throw).
    const data = { ...handover };

    // FIX: build the bill the frontend renders straight from the stored
    // payment.billSummary — the single already-computed, already-saved
    // breakdown — instead of the frontend re-deriving a "Financial Ledger"
    // from loose top-level payment fields. Falls back to the flat payment
    // fields only for older documents saved before billSummary existed, so
    // nothing on old handovers breaks.
    const rawPayment = data.payment || {};
    const bill = rawPayment.billSummary || {};

    data.payment = {
      ...rawPayment,
      billSummary: {
        totalFare: bill.totalFare ?? rawPayment.totalFare ?? 0,
        fastTagPayable:
          bill.fastTagPayable ?? rawPayment.fastTagPayableAmount ?? 0,
        pickupCharge: bill.pickupCharge ?? 0,
        dropCharge: bill.dropCharge ?? 0,
        securityDeposit:
          bill.securityDeposit ?? rawPayment.securityDeposit ?? 0,
        extraCharges: bill.extraCharges ?? rawPayment.extraCharges ?? 0,
        discountAmount: bill.discountAmount ?? rawPayment.discountAmount ?? 0,
        totalAmount: bill.totalAmount ?? rawPayment.totalAmount ?? 0,
        bookingAmountPaid:
          bill.bookingAmountPaid ?? rawPayment.bookingAmountPaid ?? 0,
        amountReceivedNow:
          bill.amountReceivedNow ?? rawPayment.amountReceivedNow ?? 0,
        totalCollected:
          bill.totalCollected ??
          (rawPayment.bookingAmountPaid || 0) +
            (rawPayment.amountReceivedNow || 0),
        balanceAmount: bill.balanceAmount ?? rawPayment.balanceAmount ?? 0,
      },
    };

    // shape extensionBills for the client — newest first, with the
    // populated creator trimmed down to just what the UI needs, and a
    // rollup summary so the screen doesn't have to reduce() on its own.
    const extensionBills = (handover.extensionBills || [])
      .map((extBill) => ({
        _id: extBill._id,
        billNumber: extBill.billNumber,
        previousDropDateTime: extBill.previousDropDateTime,
        newDropDateTime: extBill.newDropDateTime,
        previousNumberOfDays: extBill.previousNumberOfDays,
        newNumberOfDays: extBill.newNumberOfDays,
        extraDays: extBill.extraDays,
        extensionAmount: extBill.extensionAmount || 0,
        amountCollected: extBill.amountCollected || 0,
        totalFareAfterThisBill: extBill.totalFareAfterThisBill || 0,
        reason: extBill.reason || "",
        createdBy: extBill.createdBy
          ? {
              _id: extBill.createdBy._id,
              fullName: extBill.createdBy.fullName,
              role: extBill.createdBy.role,
            }
          : null,
        createdAt: extBill.createdAt,
      }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    data.extensionBills = extensionBills;

    data.extensionSummary = {
      totalExtensions: extensionBills.length,
      totalExtensionAmount: extensionBills.reduce(
        (sum, b) => sum + (b.extensionAmount || 0),
        0,
      ),
      totalAmountCollected: extensionBills.reduce(
        (sum, b) => sum + (b.amountCollected || 0),
        0,
      ),
      totalExtraDays: extensionBills.reduce(
        (sum, b) => sum + (b.extraDays || 0),
        0,
      ),
    };

    // ── GALLERY ──────────────────────────────────────────────────────────
    // Every single image field that actually exists on the Handover model's
    // `images` subdocument. Previously this list only had 9 of the ~17
    // fields — drivingLicenseFront/Back, toolkit, spareTyre, odometer,
    // fuelGauge, interior and roofTop were being silently dropped.
    const img = handover.images || {};

    data.gallery = {
      handover: [
        { label: "Customer Photo", image: img.customerPhoto || "" },
        { label: "Customer Profile", image: img.customerProfileImage || "" },
        {
          label: "Customer With Vehicle",
          image: img.customerWithVehicle || "",
        },
        { label: "ID Card Front", image: img.idCardFront || "" },
        { label: "ID Card Back", image: img.idCardBack || "" },
        {
          label: "Driving License Front",
          image: img.drivingLicenseFront || "",
        },
        { label: "Driving License Back", image: img.drivingLicenseBack || "" },
        { label: "Toolkit", image: img.toolkit || "" },
        { label: "Spare Tyre", image: img.spareTyre || "" },
        { label: "Odometer", image: img.odometer || "" },
        { label: "Fuel Gauge", image: img.fuelGauge || "" },
        { label: "Interior", image: img.interior || "" },
        { label: "Roof Top", image: img.roofTop || "" },
        { label: "Vehicle Front", image: img.vehicleFront || "" },
        { label: "Vehicle Rear", image: img.vehicleRear || "" },
        { label: "Vehicle Left", image: img.vehicleLeft || "" },
        { label: "Vehicle Right", image: img.vehicleRight || "" },
      ].filter((item) => item.image),
    };

    // NEW: damage photographed AT HANDOVER TIME (pre-existing damage noted
    // before the customer took the vehicle out) — a completely separate
    // thing from VehicleReturn.damageImages (damage noted when it came
    // back). `images.damageImages` on the Handover model was never exposed
    // before.
    data.gallery.handoverDamageImages = (img.damageImages || [])
      .filter(Boolean)
      .map((image, index) => ({
        label: `Pre-existing Damage ${index + 1}`,
        image,
      }));

    // NEW: vehicle swap/exchange history. Each entry already carries its own
    // exchangeImages (front/rear/left/right/additional) taken when the
    // replacement vehicle was handed over — none of this was surfaced
    // before.
    data.gallery.vehicleExchanges = (handover.vehicleHistory || []).map(
      (entry, index) => {
        const ex = entry.exchangeImages || {};
        return {
          index,
          changedAt: entry.changedAt,
          reason: entry.reason || "",
          changedBy: entry.changedBy
            ? {
                _id: entry.changedBy._id,
                fullName: entry.changedBy.fullName,
                role: entry.changedBy.role,
              }
            : null,
          oldVehicle: {
            vehicleName: entry.oldVehicle?.vehicleName || "",
            vehicleNumber: entry.oldVehicle?.vehicleNumber || "",
          },
          newVehicle: {
            vehicleName: entry.newVehicle?.vehicleName || "",
            vehicleNumber: entry.newVehicle?.vehicleNumber || "",
          },
          images: [
            { label: "Front", image: ex.vehicleFront || "" },
            { label: "Rear", image: ex.vehicleRear || "" },
            { label: "Left", image: ex.vehicleLeft || "" },
            { label: "Right", image: ex.vehicleRight || "" },
            { label: "Additional", image: ex.additional || "" },
          ].filter((item) => item.image),
        };
      },
    );

    if (vehicleReturn) {
      data.vehicleReturn = {
        _id: vehicleReturn._id,

        receivedBy: vehicleReturn.receivedBy
          ? {
              _id: vehicleReturn.receivedBy._id,
              fullName: vehicleReturn.receivedBy.fullName,
              role: vehicleReturn.receivedBy.role,
              email: vehicleReturn.receivedBy.email,
              mobileNumber: vehicleReturn.receivedBy.mobileNumber,
            }
          : null,

        receivingTime: vehicleReturn.receivingTime,
        scheduledReturnTime: vehicleReturn.scheduledReturnTime,

        timeStatus: vehicleReturn.timeStatus,
        delayInMinutes: vehicleReturn.delayInMinutes || 0,
        delayText: vehicleReturn.delayText || "0 minutes",

        fuelLevel: vehicleReturn.fuelLevel,
        kilometersAtReturn: vehicleReturn.kilometersAtReturn,

        hasDamage: vehicleReturn.hasDamage,
        damageNotes: vehicleReturn.damageNotes,

        inspection: vehicleReturn.inspection || [],

        settlementDetails: vehicleReturn.settlementDetails || {},

        damageCostDetails: vehicleReturn.damageCostDetails || null,

        returnStatus: vehicleReturn.returnStatus || "completed",

        images: {
          vehicleFront: vehicleReturn.images?.vehicleFront || "",
          vehicleRear: vehicleReturn.images?.vehicleRear || "",
          vehicleLeft: vehicleReturn.images?.vehicleLeft || "",
          vehicleRight: vehicleReturn.images?.vehicleRight || "",
        },

        damageImages: vehicleReturn.damageImages || [],

        createdAt: vehicleReturn.createdAt,
      };

      data.gallery.returnImages = [
        {
          label: "Return Front",
          image: vehicleReturn.images?.vehicleFront || "",
        },
        {
          label: "Return Rear",
          image: vehicleReturn.images?.vehicleRear || "",
        },
        {
          label: "Return Left",
          image: vehicleReturn.images?.vehicleLeft || "",
        },
        {
          label: "Return Right",
          image: vehicleReturn.images?.vehicleRight || "",
        },
      ].filter((item) => item.image);

      // Renamed label to "Return Damage" (was just "Damage") now that the
      // handover-time damage gallery exists too, so the two aren't confused.
      data.gallery.damageImages = (vehicleReturn.damageImages || [])
        .filter(Boolean)
        .map((image, index) => ({
          label: `Return Damage ${index + 1}`,
          image,
        }));
    } else {
      data.vehicleReturn = null;
      data.gallery.returnImages = [];
      data.gallery.damageImages = [];
    }

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("GET SINGLE HANDOVER ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch handover",
    });
  }
};

export const getReceiveCarList = async (req, res) => {
  try {
    const {
      tab = "today",
      page = 1,
      limit = 7,
      search = "",
      completedDays = 90,
      includeCounts = "true",
    } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 7, 1), 50);
    const searchTerm = String(search || "")
      .trim()
      .toLowerCase();

    const baseMatch = {
      isDeleted: false,
      "vehicle.vehicleId": { $exists: true },
      handoverStatus: { $ne: "cancelled" },
    };

    // ---- IST day boundaries, computed once per request ----
    const now = new Date();
    const todayStr = now.toLocaleDateString("en-CA", { timeZone: IST_TZ });
    const tomorrowD = new Date(now);
    tomorrowD.setDate(tomorrowD.getDate() + 1);
    const tomorrowStr = tomorrowD.toLocaleDateString("en-CA", {
      timeZone: IST_TZ,
    });

    const today = istDayBoundsUTC(todayStr);
    const tomorrow = istDayBoundsUTC(tomorrowStr);

    const completedSince = new Date();
    completedSince.setDate(completedSince.getDate() - Number(completedDays));

    let dateFilter = {};
    if (tab === "today") {
      dateFilter = {
        "trip.dropDateTime": { $gte: today.startUTC, $lt: today.endUTC },
      };
    } else if (tab === "tomorrow") {
      dateFilter = {
        "trip.dropDateTime": { $gte: tomorrow.startUTC, $lt: tomorrow.endUTC },
      };
    } else if (tab === "overdue") {
      dateFilter = { "trip.dropDateTime": { $lt: today.startUTC } };
    }

    const wantCounts = String(includeCounts) !== "false";
    const countsPromise = wantCounts
      ? Promise.all([
          countNonCompleted(baseMatch, {
            "trip.dropDateTime": { $gte: today.startUTC, $lt: today.endUTC },
          }),
          countNonCompleted(baseMatch, {}),
          countNonCompleted(baseMatch, {
            "trip.dropDateTime": {
              $gte: tomorrow.startUTC,
              $lt: tomorrow.endUTC,
            },
          }),
          countNonCompleted(baseMatch, {
            "trip.dropDateTime": { $lt: today.startUTC },
          }),
          VehicleReturn.countDocuments({
            returnStatus: "completed",
            receivingTime: { $gte: completedSince },
          }),
        ]).then(
          ([
            todayCount,
            allCount,
            tomorrowCount,
            overdueCount,
            completedCount,
          ]) => ({
            today: todayCount,
            all: allCount,
            tomorrow: tomorrowCount,
            overdue: overdueCount,
            completed: completedCount,
          }),
        )
      : Promise.resolve(null);

    let data = [];
    let total = 0;
    let hasMore = false;

    if (tab === "completed") {
      // Unchanged: this path was already lean — it paginates on the small
      // VehicleReturn collection first and only ever populates the Handover
      // docs for that one page.
      const returnMatch = {
        returnStatus: "completed",
        receivingTime: { $gte: completedSince },
      };

      total = await VehicleReturn.countDocuments(returnMatch);

      const returnsPage = await VehicleReturn.find(returnMatch)
        .select(
          "handover receivedBy receivingTime scheduledReturnTime timeStatus delayText settlementDetails",
        )
        .populate("receivedBy", "fullName role")
        .sort({ receivingTime: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean();

      const completedMap = new Map(
        returnsPage.map((r) => [String(r.handover), r]),
      );
      const ids = returnsPage.map((r) => r.handover);

      const handoverDocs = await Handover.find({
        ...baseMatch,
        _id: { $in: ids },
      })
        .select(
          "vehicle trip customer createdAt bookingId assignedDriver createdBy payment",
        )
        .populate({
          path: "vehicle.vehicleId",
          select: "vehicleName vehicleNumber images",
        })
        .populate("createdBy", "fullName role")
        .populate("assignedDriver", "fullName mobileNumber profileImage role")
        .populate({ path: "bookingId", select: "drop" })
        .lean();

      // Preserve VehicleReturn's receivingTime-desc order, since the Handover
      // $in query above does not guarantee it.
      const order = new Map(ids.map((id, i) => [String(id), i]));
      handoverDocs.sort(
        (a, b) => order.get(String(a._id)) - order.get(String(b._id)),
      );

      hasMore = (pageNum - 1) * limitNum + returnsPage.length < total;
      data = buildResponseRows(handoverDocs, completedMap);
    } else {
      // ==========================================================
      // STAGE 1 — cheap pass over the tab's date window.
      //
      // Previously this fetched EVERY candidate with full population
      // (vehicle images, assignedDriver, createdBy, bookingId) and only
      // used ~7 of them after slicing in JS — the populate cost was being
      // paid for rows that were immediately thrown away. Here we only
      // populate the two refs actually needed to filter/search/sort
      // correctly (vehicle name/number, drop location), and skip images /
      // driver / creator entirely at this stage.
      // ==========================================================
      const candidates = await Handover.find({ ...baseMatch, ...dateFilter })
        .select("vehicle trip customer createdAt bookingId")
        .populate({
          path: "vehicle.vehicleId",
          select: "vehicleName vehicleNumber",
        })
        .populate({ path: "bookingId", select: "drop" })
        .sort({ "trip.dropDateTime": 1 })
        .lean();

      const candidateIds = candidates.map((h) => h._id);
      const returns = candidateIds.length
        ? await VehicleReturn.find({
            handover: { $in: candidateIds },
            returnStatus: "completed",
          })
            .select("handover")
            .lean()
        : [];
      const completedIdSet = new Set(returns.map((r) => String(r.handover)));

      let notCompleted = candidates.filter(
        (h) => !completedIdSet.has(String(h._id)),
      );

      // Search (within this already-small, tab-scoped set)
      if (searchTerm) {
        notCompleted = notCompleted.filter((h) => {
          const vehicleName =
            h.vehicle?.vehicleId?.vehicleName || h.vehicle?.vehicleName || "";
          const vehicleNumber =
            h.vehicle?.vehicleId?.vehicleNumber ||
            h.vehicle?.vehicleNumber ||
            "";
          const customerName = h.customer?.fullName || "";
          const bookingTag = String(h._id).slice(-8);
          const dropLocation = h.bookingId?.drop?.location || "";
          return [
            vehicleName,
            vehicleNumber,
            customerName,
            bookingTag,
            dropLocation,
          ]
            .join(" ")
            .toLowerCase()
            .includes(searchTerm);
        });
      }

      total = notCompleted.length;
      const start = (pageNum - 1) * limitNum;
      const pageSlice = notCompleted.slice(start, start + limitNum);
      hasMore = start + pageSlice.length < total;
      const pageIds = pageSlice.map((h) => h._id);

      // ==========================================================
      // STAGE 2 — full populate, but ONLY for the ids on this page.
      // ==========================================================
      let handoverDocs = [];
      if (pageIds.length) {
        handoverDocs = await Handover.find({ _id: { $in: pageIds } })
          .select(
            "vehicle trip customer createdAt bookingId assignedDriver createdBy payment",
          )
          .populate({
            path: "vehicle.vehicleId",
            select: "vehicleName vehicleNumber images",
          })
          .populate("createdBy", "fullName role")
          .populate("assignedDriver", "fullName mobileNumber profileImage role")
          .populate({ path: "bookingId", select: "drop" })
          .lean();

        const order = new Map(pageIds.map((id, i) => [String(id), i]));
        handoverDocs.sort(
          (a, b) => order.get(String(a._id)) - order.get(String(b._id)),
        );
      }

      data = buildResponseRows(handoverDocs, new Map());
    }

    const counts = await countsPromise;

    return res.status(200).json({
      success: true,
      tab,
      page: pageNum,
      limit: limitNum,
      total,
      hasMore,
      counts,
      data,
    });
  } catch (error) {
    console.error("GET RECEIVE CAR LIST ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch receive car list",
    });
  }
};

function buildResponseRows(handoverDocs, completedMap) {
  return handoverDocs.map((h) => {
    const returnInfo = completedMap.get(String(h._id));
    return {
      ...h,
      dropLocation: h.bookingId?.drop?.location || "Office",
      dropCharge: h.bookingId?.drop?.charge || 0,
      createdByUser: h.createdBy
        ? { fullName: h.createdBy.fullName, role: h.createdBy.role }
        : null,
      returnStatus: returnInfo ? "completed" : null,
      returnDetails: returnInfo
        ? {
            receivedBy: returnInfo.receivedBy
              ? {
                  fullName: returnInfo.receivedBy.fullName,
                  role: returnInfo.receivedBy.role,
                }
              : null,
            receivingTime: returnInfo.receivingTime || null,
            scheduledReturnTime: returnInfo.scheduledReturnTime || null,
            timeStatus: returnInfo.timeStatus || "On Time",
            delayText: returnInfo.delayText || "0 minutes",
            settlementDetails: returnInfo.settlementDetails || {},
          }
        : null,
    };
  });
}

// ACTIVE RENTAL EDIT APIS
function buildBillSummaryResponse(handover) {
  const payment = handover.payment || {};
  const extensionBills = handover.extensionBills || [];

  const billSummary = payment.billSummary || {};
  const receipts = rentalPaymentTotals(handover);
  const totalAmount = billSummary.totalAmount ?? payment.totalAmount ?? 0;
  const totalCollected = receipts.collected / 100;
  const balanceAmount = Math.max(0, Math.round(totalAmount * 100) - receipts.collected) / 100;
  const refundDue = Math.max(0, receipts.collected - Math.round(totalAmount * 100)) / 100;
  const currentFare = billSummary.totalFare ?? payment.totalFare ?? 0;

  // ever made, regardless of how Mongo returns/stores the array.
  const sortedExtensionBills = [...extensionBills].sort(
    (a, b) => (a.billNumber || 0) - (b.billNumber || 0),
  );

  const totalExtensionPaise = sortedExtensionBills.reduce(
    (sum, bill) => sum + (bill.billType === "reduction" ? -1 : 1) * Math.round((bill.extensionAmount || 0) * 100),
    0,
  );
  const totalExtensionAmount = totalExtensionPaise / 100;

  const baseFare = Math.max(0, Math.round(currentFare * 100) - totalExtensionPaise) / 100;

  const originalNumberOfDays =
    sortedExtensionBills.length > 0
      ? sortedExtensionBills[0].previousNumberOfDays
      : handover.trip?.numberOfDays;

  const originalDropDateTime =
    sortedExtensionBills.length > 0
      ? sortedExtensionBills[0].previousDropDateTime
      : handover.trip?.dropDateTime;

  // "Previous bill total" = what totalFare was right before the CURRENT
  // in-progress edit — i.e. baseFare + every extension already applied.
  // If this rental has never been extended, there's no "previous bill"
  // distinct from the original booking, so this equals baseFare.
  const previousBillTotal = currentFare;

  return {
    originalBill: {
      pickupDateTime: handover.trip?.pickupDateTime,
      dropDateTime: originalDropDateTime,
      numberOfDays: originalNumberOfDays,
      baseFare,
    },

    // Sorted oldest -> newest so the collapsible history list in the
    // UI always displays extensions in the order they actually happened.
    extensionBills: sortedExtensionBills.map((bill) => ({
      billNumber: bill.billNumber,
      ...(bill.billType && { billType: bill.billType }),
      previousDropDateTime: bill.previousDropDateTime,
      newDropDateTime: bill.newDropDateTime,
      previousNumberOfDays: bill.previousNumberOfDays,
      newNumberOfDays: bill.newNumberOfDays,
      extraDays: bill.extraDays,
      extensionAmount: bill.extensionAmount,
      amountCollected: bill.amountCollected,
      ...(bill.amountRefunded !== undefined && { amountRefunded: bill.amountRefunded }),
      ...(bill.paymentBreakdown && { paymentBreakdown: bill.paymentBreakdown }),
      totalFareAfterThisBill: bill.totalFareAfterThisBill,
      reason: bill.reason,
      createdAt: bill.createdAt,
    })),

    previousBillTotal,

    // FIX: pickupCharge/dropCharge added — previously absent entirely
    // from this object, so the frontend always read them as undefined.
    charges: {
      baseFare,
      totalExtensionAmount,
      totalFare: billSummary.totalFare ?? payment.totalFare ?? 0,
      fastTagPayableAmount:
        billSummary.fastTagPayable ?? payment.fastTagPayableAmount ?? 0,
      pickupCharge: billSummary.pickupCharge ?? payment.pickupCharge ?? 0,
      dropCharge: billSummary.dropCharge ?? payment.dropCharge ?? 0,
      securityDeposit:
        billSummary.securityDeposit ?? payment.securityDeposit ?? 0,
      extraCharges: billSummary.extraCharges ?? payment.extraCharges ?? 0,
      driverCharge: billSummary.driverCharge ?? payment.driverCharge ?? 0,
      discountAmount: billSummary.discountAmount ?? payment.discountAmount ?? 0,
    },

    // FIX: flat fields matching payment.billSummary's own field names
    // exactly, so this is what the frontend actually reads
    // (billSummary.pickupCharge, billSummary.totalAmount,
    // billSummary.balanceAmount, etc.) instead of the old
    // grandTotal/balanceDue names it never looked for.
    pickupCharge: billSummary.pickupCharge ?? payment.pickupCharge ?? 0,
    dropCharge: billSummary.dropCharge ?? payment.dropCharge ?? 0,
    totalAmount,
    bookingAmountPaid: receipts.advance / 100,
    amountReceivedNow: receipts.cumulative / 100,
    refundedAmount: receipts.refunded / 100,
    totalCollected,
    balanceAmount,
    refundDue,
    paymentStatus: balanceAmount === 0 ? "paid" : totalCollected > 0 ? "partial" : "pending",

    // Kept for backwards compatibility if anything else still reads
    // these older names — same values as totalAmount/balanceAmount.
    grandTotal: totalAmount,
    balanceDue: balanceAmount,
  };
}

export const getRentalDetails = async (req, res, next) => {
  try {
    if (isActiveRentalRequest(req)) return res.json(await rentalEditor(req.user, req.params.id, req.query, req.rentalPermissions));
    const { id } = req.params;

    // FIX (perf): .lean() returns a plain JS object instead of a full
    // Mongoose document — skips hydration/getters/virtuals we don't use
    // here, which is a meaningful win on a document this size. If
    // buildBillSummaryResponse() (or anything else below) relies on
    // Mongoose instance methods, virtuals, or Document-only behavior,
    // switch those call sites to work with the plain object first —
    // .lean() objects don't have them.
    const { row: handover } = await rentalEditRecord(req.user, id);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Rental not found",
      });
    }

    const billSummary = buildBillSummaryResponse(handover);

    return res.status(200).json({
      success: true,
      data: {
        _id: handover._id,

        customerName: handover.customer?.fullName || "",
        customerPhone: handover.customer?.mobileNumber || "",

        vehicleId: handover.vehicle?.vehicleId,
        vehicleModel: handover.vehicle?.vehicleName || "",
        plateNumber: handover.vehicle?.vehicleNumber || "",
        vehicleColor: handover.vehicle?.vehicleColor || "",

        pickupDateTime: handover.trip?.pickupDateTime,
        dropDateTime: handover.trip?.dropDateTime,
        numberOfDays: handover.trip?.numberOfDays,

        // Derived, not stored — see buildBillSummaryResponse
        baseFare: billSummary.charges.baseFare,
        totalFare: billSummary.charges.totalFare,
        fastagCharges: billSummary.charges.fastTagPayableAmount,
        securityDeposit: billSummary.charges.securityDeposit,
        extraCharges: billSummary.charges.extraCharges,
        discountAmount: billSummary.charges.discountAmount,
        bookingAmountPaid: billSummary.bookingAmountPaid,
        amountReceivedPreviously: billSummary.amountReceivedNow,
        totalAmount: billSummary.totalAmount,
        balanceAmount: billSummary.balanceAmount,
        refundedAmount: billSummary.refundedAmount,
        refundDue: billSummary.refundDue,
        paymentMethod: handover.payment?.paymentMethod || "",
        paymentStatus: billSummary.paymentStatus,

        // FIX: flat fallback fields, matching what EditRentalScreen.js
        // reads via `data.billSummary?.pickupCharge ?? data.pickupCharge`.
        // Kept in sync with billSummary.pickupCharge/dropCharge so this
        // fallback path is never silently stale if billSummary's shape
        // changes later.
        pickupCharge: billSummary.pickupCharge,
        dropCharge: billSummary.dropCharge,

        billSummary,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getBillSummary = async (req, res) => {
  try {
    const { id } = req.params;

    const handover = await Handover.findById(id);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Rental not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: buildBillSummaryResponse(handover),
    });
  } catch (error) {
    console.error("GET BILL SUMMARY ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch bill summary",
    });
  }
};

const formatDropTime = (date) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);

  const hour12 = hour % 12 || 12;
  const period = hour >= 12 ? "PM" : "AM";

  return `${String(hour12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${period}`;
};
//v1.0
export const updateRentals = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      vehicleId,
      dropDateTime,
      extensionPrice,
      fastagCharges,
      securityDeposit,
      extraCharges,
      discountAmount,
      amountReceivedNow,
      paymentMethod,
      reasonForChange,
      upiLast4,
    } = req.body;

    // ==========================================================
    // VALIDATE UPI LAST 4 DIGITS (only relevant for phonepe)
    // Reject early rather than letting a malformed value fail
    // silently at handover.save() / PaymentHistory.create().
    // ==========================================================

    let sanitizedUpiLast4 = [];

    if (paymentMethod === "phonepe" && Number(amountReceivedNow) > 0) {
      let references = upiLast4;

      // Support old frontend: "1234"
      if (typeof references === "string") {
        try {
          // Support new frontend: '["1234","5678"]'
          references = JSON.parse(references);
        } catch {
          // Old frontend single value
          references = [references];
        }
      }

      // Safety
      if (!Array.isArray(references)) {
        references = [references];
      }

      sanitizedUpiLast4 = references
        .map((value) => String(value || "").trim())
        .filter(Boolean);

      // Validate every reference
      const invalidReference = sanitizedUpiLast4.some(
        (value) => !/^\d{4}$/.test(value),
      );

      if (sanitizedUpiLast4.length === 0 || invalidReference) {
        return res.status(400).json({
          success: false,
          message: "Please provide valid 4-digit PhonePe reference numbers",
        });
      }
    }

    // ==========================================================
    // FIND ACTIVE RENTAL
    // ==========================================================

    const handover = await Handover.findOne({
      _id: id,
      isDeleted: false,
      handoverStatus: "active",
    });

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Active rental not found",
      });
    }

    // ==========================================================
    // CHANGE VEHICLE
    // ==========================================================

    if (
      vehicleId &&
      handover.vehicle?.vehicleId &&
      vehicleId.toString() !== handover.vehicle.vehicleId.toString()
    ) {
      const oldVehicleId = handover.vehicle.vehicleId;

      const oldVehicleName = handover.vehicle.vehicleName;

      const oldVehicleNumber = handover.vehicle.vehicleNumber;

      const vehicle = await Vehicle.findById(vehicleId);

      if (!vehicle || vehicle.isDeleted) {
        return res.status(404).json({
          success: false,
          message: "Vehicle not found",
        });
      }

      if (!["available", "rent"].includes(vehicle.status)) {
        return res.status(400).json({
          success: false,
          message: "Vehicle is not available",
        });
      }

      // Old vehicle becomes available
      await Vehicle.findByIdAndUpdate(oldVehicleId, {
        status: "available",
      });

      // New vehicle becomes rented
      await Vehicle.findByIdAndUpdate(vehicle._id, {
        status: "rent",
      });

      // Vehicle change history
      handover.vehicleHistory.push({
        oldVehicle: {
          vehicleId: oldVehicleId,
          vehicleName: oldVehicleName,
          vehicleNumber: oldVehicleNumber,
        },

        newVehicle: {
          vehicleId: vehicle._id,
          vehicleName: vehicle.vehicleName,
          vehicleNumber: vehicle.vehicleNumber,
        },

        changedBy: req.user._id,
        changedAt: new Date(),
        reason: reasonForChange || "",
      });

      // Update current vehicle
      handover.vehicle.vehicleId = vehicle._id;

      handover.vehicle.vehicleName = vehicle.vehicleName;

      handover.vehicle.vehicleNumber = vehicle.vehicleNumber;

      handover.vehicle.vehicleColor = vehicle.color || "";
    }

    // ==========================================================
    // UPDATE DROP DATE / TIME
    //
    // This updates:
    // 1. Handover dropDateTime
    // 2. Handover numberOfDays
    // 3. Extension bill history
    // 4. Cumulative totalFare
    // ==========================================================

    if (dropDateTime !== undefined) {
      const previousDropDateTime = new Date(handover.trip.dropDateTime);

      const previousNumberOfDays = Number(handover.trip.numberOfDays) || 1;

      const newDrop = new Date(dropDateTime);

      // Validate new date
      if (Number.isNaN(newDrop.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid drop date/time",
        });
      }

      const dropChanged = previousDropDateTime.getTime() !== newDrop.getTime();

      if (dropChanged) {
        const pickup = new Date(handover.trip.pickupDateTime);

        // Validate pickup date
        if (Number.isNaN(pickup.getTime())) {
          return res.status(400).json({
            success: false,
            message: "Invalid pickup date/time",
          });
        }

        // Prevent drop before pickup
        if (newDrop.getTime() < pickup.getTime()) {
          return res.status(400).json({
            success: false,
            message: "Drop date/time cannot be before pickup date/time",
          });
        }

        // Calculate new rental days
        const newNumberOfDays = Math.max(
          1,
          Math.ceil(
            (newDrop.getTime() - pickup.getTime()) / (1000 * 60 * 60 * 24),
          ),
        );

        const extraDays = newNumberOfDays - previousNumberOfDays;

        const extensionAmount = Number(extensionPrice) || 0;

        // ------------------------------------------------------
        // UPDATE HANDOVER TRIP
        // ------------------------------------------------------

        handover.trip.dropDateTime = newDrop;

        handover.trip.numberOfDays = newNumberOfDays;

        // ------------------------------------------------------
        // UPDATE CUMULATIVE TOTAL FARE
        // ------------------------------------------------------

        handover.payment.totalFare =
          (Number(handover.payment.totalFare) || 0) + extensionAmount;

        // ------------------------------------------------------
        // CREATE EXTENSION BILL HISTORY
        // ------------------------------------------------------

        handover.extensionBills.push({
          billNumber: handover.extensionBills.length + 1,

          previousDropDateTime,

          newDropDateTime: newDrop,

          previousNumberOfDays,

          newNumberOfDays,

          extraDays,

          extensionAmount,

          amountCollected: Number(amountReceivedNow) || 0,

          totalFareAfterThisBill: handover.payment.totalFare,

          reason: reasonForChange || "",

          createdBy: req.user._id,

          createdAt: new Date(),
        });
      }
    }

    // ==========================================================
    // UPDATE OTHER PAYMENT FIELDS
    // ==========================================================

    if (fastagCharges !== undefined) {
      handover.payment.fastTagPayableAmount = Number(fastagCharges) || 0;
    }

    if (securityDeposit !== undefined) {
      handover.payment.securityDeposit = Number(securityDeposit) || 0;
    }

    if (extraCharges !== undefined) {
      handover.payment.extraCharges = Number(extraCharges) || 0;
    }

    if (discountAmount !== undefined) {
      handover.payment.discountAmount = Number(discountAmount) || 0;
    }

    if (paymentMethod) {
      handover.payment.paymentMethod = paymentMethod;
    }

    // ==========================================================
    // GET PICKUP / DROP CHARGES
    // ==========================================================

    const pickupCharge =
      Number(handover.payment.billSummary?.pickupCharge) || 0;

    const dropCharge = Number(handover.payment.billSummary?.dropCharge) || 0;

    // ==========================================================
    // CALCULATE TOTAL AMOUNT
    // ==========================================================

    handover.payment.totalAmount = Math.max(
      0,
      (Number(handover.payment.totalFare) || 0) +
        (Number(handover.payment.fastTagPayableAmount) || 0) +
        pickupCharge +
        dropCharge +
        (Number(handover.payment.securityDeposit) || 0) +
        (Number(handover.payment.extraCharges) || 0) -
        (Number(handover.payment.discountAmount) || 0),
    );

    // ==========================================================
    // PAYMENT RECEIVED NOW
    // ==========================================================

    if (amountReceivedNow !== undefined) {
      const received = Number(amountReceivedNow) || 0;

      handover.payment.amountReceivedNow =
        (Number(handover.payment.amountReceivedNow) || 0) + received;

      if (paymentMethod === "cash") {
        handover.payment.paymentBreakdown.cash =
          (Number(handover.payment.paymentBreakdown.cash) || 0) + received;
      } else if (paymentMethod === "phonepe") {
        handover.payment.paymentBreakdown.phonePe =
          (Number(handover.payment.paymentBreakdown.phonePe) || 0) + received;

        // Keep the last-used UPI reference on the handover itself too,
        // so it's visible without having to look up PaymentHistory.
        handover.payment.upiLast4 = sanitizedUpiLast4;
      } else if (paymentMethod === "razorpay") {
        handover.payment.paymentBreakdown.razorpay =
          (Number(handover.payment.paymentBreakdown.razorpay) || 0) + received;
      }
    }

    // ==========================================================
    // CALCULATE TOTAL PAID
    // ==========================================================

    const totalPaidSoFar =
      (Number(handover.payment.bookingAmountPaid) || 0) +
      (Number(handover.payment.amountReceivedNow) || 0);

    // ==========================================================
    // UPDATE BILL SUMMARY
    // ==========================================================

    handover.payment.billSummary = {
      totalFare: Number(handover.payment.totalFare) || 0,

      fastTagPayable: Number(handover.payment.fastTagPayableAmount) || 0,

      pickupCharge,

      dropCharge,

      securityDeposit: Number(handover.payment.securityDeposit) || 0,

      extraCharges: Number(handover.payment.extraCharges) || 0,

      discountAmount: Number(handover.payment.discountAmount) || 0,

      totalAmount: handover.payment.totalAmount,

      bookingAmountPaid: Number(handover.payment.bookingAmountPaid) || 0,

      amountReceivedNow: Number(handover.payment.amountReceivedNow) || 0,

      totalCollected: totalPaidSoFar,

      balanceAmount: Math.max(0, handover.payment.totalAmount - totalPaidSoFar),
    };

    // ==========================================================
    // UPDATE NOTES
    // ==========================================================

    if (reasonForChange?.trim()) {
      const updateNote = `
[Rental Updated - ${new Date().toLocaleString()}]
Reason: ${reasonForChange}
`;

      handover.notes = `${handover.notes || ""}
${updateNote}`
        .trim()
        .slice(-500);
    }

    if (handover.bookingId) {
      const booking = await Booking.findById(handover.bookingId);

      if (booking) {
        // ------------------------------------------------------
        // DROP DATE + TIME
        // ------------------------------------------------------

        const updatedDropDateTime = new Date(handover.trip.dropDateTime);

        if (Number.isNaN(updatedDropDateTime.getTime())) {
          return res.status(400).json({
            success: false,
            message: "Invalid drop date/time for booking",
          });
        }

        // Booking.toDate
        booking.toDate = updatedDropDateTime;

        // Booking.dropTime
        booking.dropTime = formatDropTime(updatedDropDateTime);

        // Booking.totalDays
        booking.totalDays = Math.max(
          1,
          Number(handover.trip.numberOfDays) || 1,
        );

        // ------------------------------------------------------
        // SYNC VEHICLE
        // ------------------------------------------------------

        if (handover.vehicle) {
          booking.vehicleId = handover.vehicle.vehicleId;

          booking.vehicleName =
            handover.vehicle.vehicleName || booking.vehicleName;

          booking.vehicleNumber =
            handover.vehicle.vehicleNumber || booking.vehicleNumber;

          booking.vehicleColor =
            handover.vehicle.vehicleColor || booking.vehicleColor;
        }

        // ------------------------------------------------------
        // SYNC PAYMENT
        // ------------------------------------------------------

        booking.payment.vehicleRent = Number(handover.payment.totalFare) || 0;

        booking.payment.fastagAmount =
          Number(handover.payment.fastTagPayableAmount) || 0;

        booking.payment.discountAmount =
          Number(handover.payment.discountAmount) || 0;

        booking.payment.securityDeposit =
          Number(handover.payment.securityDeposit) || 0;

        // ------------------------------------------------------
        // BOOKING TOTAL
        //
        // Keep the same formula used by Booking.
        // ------------------------------------------------------

        booking.payment.totalAmount = Math.max(
          0,
          (Number(booking.payment.vehicleRent) || 0) +
            (Number(booking.payment.pickupCharge) || 0) +
            (Number(booking.payment.dropCharge) || 0) +
            (Number(booking.payment.fastagAmount) || 0),
        );

        await booking.save();
      }
    }

    // ==========================================================
    // SAVE HANDOVER
    // ==========================================================

    await handover.save();

    if (Number(amountReceivedNow) > 0) {
      try {
        await PaymentHistory.create({
          company: handover.company,

          bookingId: handover.bookingId,

          handoverId: handover._id,

          customer: {
            fullName: handover.customer?.fullName || "",

            mobileNumber: handover.customer?.mobileNumber || "",
          },

          vehicle: {
            vehicleId: handover.vehicle?.vehicleId || null,

            vehicleName: handover.vehicle?.vehicleName || "",

            vehicleNumber: handover.vehicle?.vehicleNumber || "",
          },

          amount: Number(amountReceivedNow),

          paymentMethod: paymentMethod || "phonepe",

          // Only ever store a UPI reference when it actually applies —
          // sanitizedUpiLast4 was validated up front and is "" for
          // any non-phonepe payment, matching the schema's regex
          // (which allows an empty string or exactly 4 digits).
          upiLast4: sanitizedUpiLast4,

          paymentBreakdown: {
            cash: paymentMethod === "cash" ? Number(amountReceivedNow) : 0,

            phonePe:
              paymentMethod === "phonepe" ? Number(amountReceivedNow) : 0,

            razorpay:
              paymentMethod === "razorpay" ? Number(amountReceivedNow) : 0,
          },

          type: "extension",

          note: reasonForChange?.trim()
            ? `Rental payment - ${reasonForChange.trim()}`
            : "Payment received during rental update",

          createdBy: req.user._id,
        });
      } catch (paymentHistoryError) {
        // Payment history failure must not
        // break the rental update.

        console.error(
          "Payment History Creation Error:",
          paymentHistoryError?.message || paymentHistoryError,
        );
      }
    }

    // ==========================================================
    // SUCCESS RESPONSE
    // ==========================================================

    return res.status(200).json({
      success: true,
      message: "Rental updated successfully",

      data: {
        handover,

        billSummary: buildBillSummaryResponse(handover),
      },
    });
  } catch (error) {
    console.error("UPDATE RENTAL ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to update rental",
    });
  }
};
//v1.1
export const updateRentall = async (req, res) => {
  try {
    const { id } = req.params;

    const {
      vehicleId,
      dropDateTime,
      extensionPrice,
      fastagCharges,
      securityDeposit,
      extraCharges,
      discountAmount,
      amountReceivedNow,
      paymentMethod,
      reasonForChange,
      upiLast4,
    } = req.body;

    // ==========================================================
    // HELPER
    // Get Cloudinary URL from uploaded file
    // ==========================================================

    const getUploadedImage = (files, field) => {
      return files?.[field]?.[0]?.path || "";
    };

    // ==========================================================
    // VALIDATE UPI LAST 4 DIGITS
    //
    // FIX: The frontend now supports multiple PhonePe references per
    // payment and sends them as a JSON-stringified array via FormData
    // (e.g. '["1234","5678"]'), since FormData can only carry strings.
    // sanitizedUpiLast4 is now always an ARRAY of 4-digit strings —
    // every place that reads it below (handover.payment.upiLast4,
    // PaymentHistory.upiLast4) must store it as an array too.
    // ==========================================================

    let sanitizedUpiLast4 = [];

    if (paymentMethod === "phonepe" && Number(amountReceivedNow) > 0) {
      let parsedUpiLast4 = upiLast4;

      // Parse the JSON array string back into a real array. Falls back
      // to wrapping the raw value in an array if it isn't valid JSON,
      // so an older client still sending a bare 4-digit string keeps
      // working without a hard break.
      if (typeof parsedUpiLast4 === "string") {
        try {
          parsedUpiLast4 = JSON.parse(parsedUpiLast4);
        } catch {
          parsedUpiLast4 = [parsedUpiLast4];
        }
      }

      if (!Array.isArray(parsedUpiLast4)) {
        parsedUpiLast4 = [parsedUpiLast4];
      }

      sanitizedUpiLast4 = parsedUpiLast4
        .map((value) => String(value || "").trim())
        .filter(Boolean);

      const allValid =
        sanitizedUpiLast4.length > 0 &&
        sanitizedUpiLast4.every((value) => /^\d{4}$/.test(value));

      if (!allValid) {
        return res.status(400).json({
          success: false,
          message: "Please provide valid 4-digit PhonePe reference number(s)",
        });
      }
    }

    // ==========================================================
    // FIND ACTIVE RENTAL
    // ==========================================================

    const handover = await Handover.findOne({
      _id: id,
      isDeleted: false,
      handoverStatus: "active",
    });

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Active rental not found",
      });
    }

    // ==========================================================
    // VEHICLE EXCHANGE
    // ==========================================================

    const isVehicleExchange =
      vehicleId &&
      handover.vehicle?.vehicleId &&
      vehicleId.toString() !== handover.vehicle.vehicleId.toString();

    if (isVehicleExchange) {
      // --------------------------------------------------------
      // OLD VEHICLE DETAILS
      // --------------------------------------------------------

      const oldVehicleId = handover.vehicle.vehicleId;
      const oldVehicleName = handover.vehicle.vehicleName;
      const oldVehicleNumber = handover.vehicle.vehicleNumber;

      // --------------------------------------------------------
      // FIND NEW VEHICLE
      // --------------------------------------------------------

      const vehicle = await Vehicle.findById(vehicleId);

      if (!vehicle || vehicle.isDeleted) {
        return res.status(404).json({
          success: false,
          message: "Vehicle not found",
        });
      }

      // --------------------------------------------------------
      // CHECK VEHICLE STATUS
      // --------------------------------------------------------

      if (!["available", "rent"].includes(vehicle.status)) {
        return res.status(400).json({
          success: false,
          message: "Vehicle is not available",
        });
      }

      // --------------------------------------------------------
      // VALIDATE REQUIRED EXCHANGE PHOTOS
      // --------------------------------------------------------

      const requiredExchangePhotos = [
        "vehicleFront",
        "vehicleRear",
        "vehicleLeft",
        "vehicleRight",
      ];

      const missingPhotos = requiredExchangePhotos.filter(
        (field) => !req.files?.[field]?.length,
      );

      if (missingPhotos.length > 0) {
        return res.status(400).json({
          success: false,
          message: "All four vehicle exchange photos are required",
          missingPhotos,
        });
      }

      // --------------------------------------------------------
      // GET CLOUDINARY URLS
      // --------------------------------------------------------

      const exchangeImages = {
        vehicleFront: getUploadedImage(req.files, "vehicleFront"),

        vehicleRear: getUploadedImage(req.files, "vehicleRear"),

        vehicleLeft: getUploadedImage(req.files, "vehicleLeft"),

        vehicleRight: getUploadedImage(req.files, "vehicleRight"),
        additional: getUploadedImage(req.files, "additional"),
      };

      // --------------------------------------------------------
      // EXTRA SAFETY CHECK
      // --------------------------------------------------------

      const invalidExchangeImages = Object.entries(exchangeImages)
        .filter(([, url]) => !url)
        .map(([field]) => field);

      if (invalidExchangeImages.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Failed to upload vehicle exchange photos",
          invalidImages: invalidExchangeImages,
        });
      }

      // --------------------------------------------------------
      // OLD VEHICLE -> AVAILABLE
      // --------------------------------------------------------

      await Vehicle.findByIdAndUpdate(oldVehicleId, {
        status: "available",
      });

      // --------------------------------------------------------
      // NEW VEHICLE -> RENT
      // --------------------------------------------------------

      await Vehicle.findByIdAndUpdate(vehicle._id, {
        status: "rent",
      });

      // --------------------------------------------------------
      // VEHICLE CHANGE HISTORY
      // --------------------------------------------------------

      handover.vehicleHistory.push({
        oldVehicle: {
          vehicleId: oldVehicleId,
          vehicleName: oldVehicleName,
          vehicleNumber: oldVehicleNumber,
        },

        newVehicle: {
          vehicleId: vehicle._id,
          vehicleName: vehicle.vehicleName,
          vehicleNumber: vehicle.vehicleNumber,
        },

        // IMPORTANT:
        // These photos belong to THIS exchange,
        // not the original handover.
        exchangeImages,

        changedBy: req.user._id,

        changedAt: new Date(),

        reason: reasonForChange || "",
      });

      // --------------------------------------------------------
      // UPDATE CURRENT VEHICLE
      // --------------------------------------------------------

      handover.vehicle.vehicleId = vehicle._id;

      handover.vehicle.vehicleName = vehicle.vehicleName;

      handover.vehicle.vehicleNumber = vehicle.vehicleNumber;

      handover.vehicle.vehicleColor = vehicle.color || "";
    }

    // ==========================================================
    // UPDATE DROP DATE / TIME
    //
    // This updates:
    // 1. Handover dropDateTime
    // 2. Handover numberOfDays
    // 3. Extension bill history
    // 4. Cumulative totalFare
    // ==========================================================

    if (dropDateTime !== undefined) {
      const previousDropDateTime = new Date(handover.trip.dropDateTime);

      const previousNumberOfDays = Number(handover.trip.numberOfDays) || 1;

      const newDrop = new Date(dropDateTime);

      // --------------------------------------------------------
      // VALIDATE NEW DATE
      // --------------------------------------------------------

      if (Number.isNaN(newDrop.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid drop date/time",
        });
      }

      const dropChanged = previousDropDateTime.getTime() !== newDrop.getTime();

      if (dropChanged) {
        const pickup = new Date(handover.trip.pickupDateTime);

        // ------------------------------------------------------
        // VALIDATE PICKUP DATE
        // ------------------------------------------------------

        if (Number.isNaN(pickup.getTime())) {
          return res.status(400).json({
            success: false,
            message: "Invalid pickup date/time",
          });
        }

        // ------------------------------------------------------
        // PREVENT DROP BEFORE PICKUP
        // ------------------------------------------------------

        if (newDrop.getTime() < pickup.getTime()) {
          return res.status(400).json({
            success: false,
            message: "Drop date/time cannot be before pickup date/time",
          });
        }

        // ------------------------------------------------------
        // CALCULATE NEW RENTAL DAYS
        // ------------------------------------------------------

        const newNumberOfDays = Math.max(
          1,
          Math.ceil(
            (newDrop.getTime() - pickup.getTime()) / (1000 * 60 * 60 * 24),
          ),
        );

        const extraDays = newNumberOfDays - previousNumberOfDays;

        const extensionAmount = Number(extensionPrice) || 0;

        // ------------------------------------------------------
        // UPDATE HANDOVER TRIP
        // ------------------------------------------------------

        handover.trip.dropDateTime = newDrop;

        handover.trip.numberOfDays = newNumberOfDays;

        // ------------------------------------------------------
        // UPDATE CUMULATIVE TOTAL FARE
        // ------------------------------------------------------

        handover.payment.totalFare =
          (Number(handover.payment.totalFare) || 0) + extensionAmount;

        // ------------------------------------------------------
        // CREATE EXTENSION BILL HISTORY
        // ------------------------------------------------------

        handover.extensionBills.push({
          billNumber: handover.extensionBills.length + 1,

          previousDropDateTime,

          newDropDateTime: newDrop,

          previousNumberOfDays,

          newNumberOfDays,

          extraDays,

          extensionAmount,

          amountCollected: Number(amountReceivedNow) || 0,

          totalFareAfterThisBill: handover.payment.totalFare,

          reason: reasonForChange || "",

          createdBy: req.user._id,

          createdAt: new Date(),
        });
      }
    }

    // ==========================================================
    // UPDATE OTHER PAYMENT FIELDS
    // ==========================================================

    if (fastagCharges !== undefined) {
      handover.payment.fastTagPayableAmount = Number(fastagCharges) || 0;
    }

    if (securityDeposit !== undefined) {
      handover.payment.securityDeposit = Number(securityDeposit) || 0;
    }

    if (extraCharges !== undefined) {
      handover.payment.extraCharges = Number(extraCharges) || 0;
    }

    if (discountAmount !== undefined) {
      handover.payment.discountAmount = Number(discountAmount) || 0;
    }

    if (paymentMethod) {
      handover.payment.paymentMethod = paymentMethod;
    }

    // ==========================================================
    // GET PICKUP / DROP CHARGES
    // ==========================================================

    const pickupCharge =
      Number(handover.payment.billSummary?.pickupCharge) || 0;

    const dropCharge = Number(handover.payment.billSummary?.dropCharge) || 0;

    // ==========================================================
    // CALCULATE TOTAL AMOUNT
    // ==========================================================

    handover.payment.totalAmount = Math.max(
      0,

      (Number(handover.payment.totalFare) || 0) +
        (Number(handover.payment.fastTagPayableAmount) || 0) +
        pickupCharge +
        dropCharge +
        (Number(handover.payment.securityDeposit) || 0) +
        (Number(handover.payment.extraCharges) || 0) -
        (Number(handover.payment.discountAmount) || 0),
    );

    // ==========================================================
    // PAYMENT RECEIVED NOW
    // ==========================================================

    if (amountReceivedNow !== undefined) {
      const received = Number(amountReceivedNow) || 0;

      handover.payment.amountReceivedNow =
        (Number(handover.payment.amountReceivedNow) || 0) + received;

      if (paymentMethod === "cash") {
        handover.payment.paymentBreakdown.cash =
          (Number(handover.payment.paymentBreakdown.cash) || 0) + received;
      } else if (paymentMethod === "phonepe") {
        handover.payment.paymentBreakdown.phonePe =
          (Number(handover.payment.paymentBreakdown.phonePe) || 0) + received;

        // Keep the latest set of UPI references from this update.
        // FIX: sanitizedUpiLast4 is now an array — handover.payment.upiLast4
        // must be typed [String] in the Handover schema for this to save
        // correctly (see schema note below).
        handover.payment.upiLast4 = sanitizedUpiLast4;
      } else if (paymentMethod === "razorpay") {
        handover.payment.paymentBreakdown.razorpay =
          (Number(handover.payment.paymentBreakdown.razorpay) || 0) + received;
      }
    }

    // ==========================================================
    // CALCULATE TOTAL PAID
    // ==========================================================

    const totalPaidSoFar =
      (Number(handover.payment.bookingAmountPaid) || 0) +
      (Number(handover.payment.amountReceivedNow) || 0);

    // ==========================================================
    // UPDATE BILL SUMMARY
    // ==========================================================

    handover.payment.billSummary = {
      totalFare: Number(handover.payment.totalFare) || 0,

      fastTagPayable: Number(handover.payment.fastTagPayableAmount) || 0,

      pickupCharge,

      dropCharge,

      securityDeposit: Number(handover.payment.securityDeposit) || 0,

      extraCharges: Number(handover.payment.extraCharges) || 0,

      discountAmount: Number(handover.payment.discountAmount) || 0,

      totalAmount: handover.payment.totalAmount,

      bookingAmountPaid: Number(handover.payment.bookingAmountPaid) || 0,

      amountReceivedNow: Number(handover.payment.amountReceivedNow) || 0,

      totalCollected: totalPaidSoFar,

      balanceAmount: Math.max(0, handover.payment.totalAmount - totalPaidSoFar),
    };

    // ==========================================================
    // UPDATE NOTES
    // ==========================================================

    if (reasonForChange?.trim()) {
      const updateNote = `
[Rental Updated - ${new Date().toLocaleString()}]
Reason: ${reasonForChange}
`;

      handover.notes = `${handover.notes || ""}
${updateNote}`
        .trim()
        .slice(-500);
    }

    // ==========================================================
    // SYNC BOOKING
    // ==========================================================

    if (handover.bookingId) {
      const booking = await Booking.findById(handover.bookingId);

      if (booking) {
        // ------------------------------------------------------
        // DROP DATE + TIME
        // ------------------------------------------------------

        const updatedDropDateTime = new Date(handover.trip.dropDateTime);

        if (Number.isNaN(updatedDropDateTime.getTime())) {
          return res.status(400).json({
            success: false,
            message: "Invalid drop date/time for booking",
          });
        }

        // Booking.toDate
        booking.toDate = updatedDropDateTime;

        // Booking.dropTime
        booking.dropTime = formatDropTime(updatedDropDateTime);

        // Booking.totalDays
        booking.totalDays = Math.max(
          1,
          Number(handover.trip.numberOfDays) || 1,
        );

        // ------------------------------------------------------
        // SYNC VEHICLE
        // ------------------------------------------------------

        if (handover.vehicle) {
          booking.vehicleId = handover.vehicle.vehicleId;

          booking.vehicleName =
            handover.vehicle.vehicleName || booking.vehicleName;

          booking.vehicleNumber =
            handover.vehicle.vehicleNumber || booking.vehicleNumber;

          booking.vehicleColor =
            handover.vehicle.vehicleColor || booking.vehicleColor;
        }

        // ------------------------------------------------------
        // SYNC PAYMENT
        // ------------------------------------------------------

        booking.payment.vehicleRent = Number(handover.payment.totalFare) || 0;

        booking.payment.fastagAmount =
          Number(handover.payment.fastTagPayableAmount) || 0;

        booking.payment.discountAmount =
          Number(handover.payment.discountAmount) || 0;

        booking.payment.securityDeposit =
          Number(handover.payment.securityDeposit) || 0;

        // ------------------------------------------------------
        // BOOKING TOTAL
        // ------------------------------------------------------

        booking.payment.totalAmount = Math.max(
          0,

          (Number(booking.payment.vehicleRent) || 0) +
            (Number(booking.payment.pickupCharge) || 0) +
            (Number(booking.payment.dropCharge) || 0) +
            (Number(booking.payment.fastagAmount) || 0),
        );

        await booking.save();
      }
    }

    // ==========================================================
    // SAVE HANDOVER
    // ==========================================================

    await handover.save();

    // ==========================================================
    // PAYMENT HISTORY
    // ==========================================================

    if (Number(amountReceivedNow) > 0) {
      try {
        await PaymentHistory.create({
          company: handover.company,

          bookingId: handover.bookingId,

          handoverId: handover._id,

          customer: {
            fullName: handover.customer?.fullName || "",

            mobileNumber: handover.customer?.mobileNumber || "",
          },

          vehicle: {
            vehicleId: handover.vehicle?.vehicleId || null,

            vehicleName: handover.vehicle?.vehicleName || "",

            vehicleNumber: handover.vehicle?.vehicleNumber || "",
          },

          amount: Number(amountReceivedNow),

          paymentMethod: paymentMethod || "phonepe",

          // FIX: array of 4-digit strings, matching PaymentHistory's
          // upiLast4: [String] schema field.
          upiLast4: sanitizedUpiLast4,

          paymentBreakdown: {
            cash: paymentMethod === "cash" ? Number(amountReceivedNow) : 0,

            phonePe:
              paymentMethod === "phonepe" ? Number(amountReceivedNow) : 0,

            razorpay:
              paymentMethod === "razorpay" ? Number(amountReceivedNow) : 0,
          },

          type: "extension",

          note: reasonForChange?.trim()
            ? `Rental payment - ${reasonForChange.trim()}`
            : "Payment received during rental update",

          createdBy: req.user._id,
        });
      } catch (paymentHistoryError) {
        // Payment history failure must not
        // break the rental update.

        console.error(
          "Payment History Creation Error:",
          paymentHistoryError?.message || paymentHistoryError,
        );
      }
    }

    // ==========================================================
    // SUCCESS RESPONSE
    // ==========================================================

    return res.status(200).json({
      success: true,

      message: "Rental updated successfully",

      data: {
        handover,

        billSummary: buildBillSummaryResponse(handover),
      },
    });
  } catch (error) {
    console.error("UPDATE RENTAL ERROR:", error);

    return res.status(500).json({
      success: false,

      message: error.message || "Failed to update rental",
    });
  }
};
//v1.2
export const updateRental = async (req, res, next) => {
  try {
    const result = await commitRental(req.user, req.params.id, req.body, req.files, req.rentalPermissions, isActiveRentalRequest(req));
    const message = result.unchanged ? "No rental changes to save" : result.replayed ? "Rental update already applied" : "Rental updated successfully";
    if (isActiveRentalRequest(req)) return res.json({ success: true, message, data: { id: String(result.row._id), version: rentalVersion(result.row), replayed: result.replayed, unchanged: result.unchanged === true } });
    const { rentalRequests, ...handover } = result.row;
    return res.json({ success: true, message, data: { handover, billSummary: buildBillSummaryResponse(handover) } });
  } catch (error) {
    if (!error.rentalOutcomeUnknown) await discardRentalUploads(req.files);
    return next(error);
  }
};

// hanver get api
export const getHandovers = async (req, res, next) => {
  if (req.query.view === "tracking") {
    try { return res.json(await getHandoverTrackingList(req.user, req.query)); }
    catch (error) { return next(error); }
  }
  try {
    const { tab = "all" } = req.query;

    // No company filter
    const query = {
      isDeleted: false,
    };

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);

    // IMPORTANT: "today" / "yesterday" describe when the handover
    // record was CREATED (createdAt), not the trip's pickupDateTime.
    // A handover created today can have a pickup scheduled for any
    // date, so filtering by pickupDateTime hid same-day entries.
    switch (tab) {
      case "today":
        query.createdAt = {
          $gte: today,
          $lt: tomorrow,
        };
        break;

      case "yesterday":
        query.createdAt = {
          $gte: yesterday,
          $lt: today,
        };
        break;

      case "draft":
        query.bookingStatus = "draft";
        break;

      default:
        break;
    }

    const handovers = await Handover.find(query)
      .populate("createdBy", "fullName email")
      .populate("company", "fullName companyName businessName")
      .populate("vehicle.vehicleId", "vehicleName vehicleNumber color status")
      .select(
        `
        company
        customer
        vehicle
        trip
        payment
        bookingStatus
        handoverStatus
        hasUploadedImages
        notes
        createdAt
        updatedAt
        createdBy
      `,
      )
      .sort({
        createdAt: -1,
      })
      .lean();

    const data = handovers.map((item) => ({
      _id: item._id,

      companyName:
        item.company?.businessName ||
        item.company?.companyName ||
        item.company?.fullName ||
        "",

      customerName: item.customer?.fullName || "",
      mobileNumber: item.customer?.mobileNumber || "",
      destination: item.customer?.destination || "",

      vehicleName: item.vehicle?.vehicleName || "",
      vehicleNumber: item.vehicle?.vehicleNumber || "",
      vehicleColor: item.vehicle?.vehicleColor || "",

      pickupDateTime: item.trip?.pickupDateTime,
      dropDateTime: item.trip?.dropDateTime,
      tripType: item.trip?.tripType,
      numberOfDays: item.trip?.numberOfDays,

      totalFare:
        item.payment?.billSummary?.totalFare ?? item.payment?.totalFare ?? 0,
      totalAmount:
        item.payment?.billSummary?.totalAmount ??
        item.payment?.totalAmount ??
        0,
      // NEW — balance now reads from the billSummary ledger (falls back to
      // payment.balanceAmount only for older records saved before
      // billSummary existed, so nothing breaks for historic data)
      balanceAmount:
        item.payment?.billSummary?.balanceAmount ??
        item.payment?.balanceAmount ??
        0,
      totalCollected: item.payment?.billSummary?.totalCollected ?? 0,
      paymentStatus: item.payment?.paymentStatus || "pending",

      bookingStatus: item.bookingStatus,
      handoverStatus: item.handoverStatus,
      hasUploadedImages: item.hasUploadedImages || false,

      notes: item.notes || "",

      createdBy: item.createdBy?.fullName || "",

      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));

    return res.status(200).json({
      success: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Get Handovers Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch handovers.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};
// NOT USED
export const getAllHandovers = async (req, res, next) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const skip = (page - 1) * limit;

    const filters = {
      company: req.user.company || req.user._id,
      isDeleted: false,
    };

    // optional filters
    if (req.query.bookingStatus) {
      filters.bookingStatus = req.query.bookingStatus;
    }

    if (req.query.handoverStatus) {
      filters.handoverStatus = req.query.handoverStatus;
    }

    if (req.query.paymentStatus) {
      filters["payment.paymentStatus"] = req.query.paymentStatus;
    }

    // search
    if (req.query.search) {
      filters.$or = [
        {
          "customer.fullName": {
            $regex: req.query.search,
            $options: "i",
          },
        },
        {
          "customer.mobileNumber": {
            $regex: req.query.search,
            $options: "i",
          },
        },
        {
          "vehicle.vehicleNumber": {
            $regex: req.query.search,
            $options: "i",
          },
        },
        {
          "vehicle.vehicleName": {
            $regex: req.query.search,
            $options: "i",
          },
        },
      ];
    }

    const [handovers, total] = await Promise.all([
      Handover.find(filters)
        .populate("createdBy", "fullName email role")
        .populate("vehicle.vehicleId", "name number color type")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),

      Handover.countDocuments(filters),
    ]);

    res.status(200).json({
      success: true,
      message: "Handovers fetched successfully",
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
      data: handovers,
    });
  } catch (error) {
    next(error);
  }
};

export const updateHandover = async (req, res, next) => {
  try {
    const handover = await Handover.findOne({
      _id: req.params.id,
      isDeleted: false,
    });

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    const previousVehicleId = String(handover.vehicle?.vehicleId || "");
    const previousDropAt = new Date(handover.trip?.dropDateTime).getTime();

    Object.assign(handover, req.body);

    // A direct edit that moves the drop time or the vehicle follows the same
    // deactivation rule as rental extensions and exchanges.
    const rentalVehicleId = handover.vehicle?.vehicleId;
    const dropAt = new Date(handover.trip?.dropDateTime);
    const rentalIntervalChanged =
      String(rentalVehicleId || "") !== previousVehicleId ||
      dropAt.getTime() !== previousDropAt;

    if (rentalVehicleId && rentalIntervalChanged) {
      await withVehicleAvailabilityLock(rentalVehicleId, async (session, lockedVehicle) => {
        assertBookableUntil(lockedVehicle, dropAt);
        await handover.save({ session });
      });
    } else {
      await handover.save();
    }

    res.status(200).json({
      success: true,
      message: "Handover updated successfully",
      data: handover,
    });
  } catch (error) {
    if (sendVehicleAvailabilityError(res, error)) return;
    console.log("========== CLOUDINARY ERROR ==========");
    console.log(error);
    console.log("MESSAGE:", error.message);
    console.log("STACK:", error.stack);

    return res.status(500).json({
      success: false,
      message: error.message,
      fullError: error,
    });
  }
};

export const deleteHandover = async (req, res, next) => {
  try {
    const handover = await Handover.findOne({
      _id: req.params.id,
    });

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    handover.isDeleted = true;

    await handover.save();

    res.status(200).json({
      success: true,
      message: "Handover deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

export const discardHandoverDraft = async (req, res) => {
  try {
    const { id } = req.params;

    const handover = await Handover.findOne({ _id: id, isDeleted: false });

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found.",
      });
    }

    if (handover.bookingStatus !== "draft") {
      return res.status(400).json({
        success: false,
        message: "Only draft handovers can be discarded.",
      });
    }

    handover.bookingStatus = "cancelled";
    handover.isDeleted = true;

    await handover.save();

    return res.status(200).json({
      success: true,
      message: "Draft discarded successfully.",
      data: { _id: handover._id, bookingStatus: handover.bookingStatus },
    });
  } catch (error) {
    console.error("Discard Handover Draft Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to discard draft.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

export const saveHandoverDetails = async (req, res) => {
  try {
    const { handoverId } = req.params;
    const {
      handoverKm,
      fuelLevel,
      spareAvailable,
      toolkitAvailable,
    } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(handoverId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid handover ID",
      });
    }

    const km = Number(handoverKm);
    const fuel = Number(fuelLevel);

    if (!Number.isFinite(km) || km < 0) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid odometer reading",
      });
    }

    if (!Number.isInteger(fuel) || fuel < 0 || fuel > 7) {
      return res.status(400).json({
        success: false,
        message: "Fuel level must be between 0 and 7",
      });
    }

    if (
      typeof spareAvailable !== "boolean" ||
      typeof toolkitAvailable !== "boolean"
    ) {
      return res.status(400).json({
        success: false,
        message: "Please select toolkit and spare tyre availability",
      });
    }

    const handover = await Handover.findById(handoverId);

    if (!handover || handover.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Handover not found",
      });
    }

    handover.vehicle.handoverKm = km;
    handover.vehicle.spareAvailable = spareAvailable;
    handover.vehicle.toolkitAvailable = toolkitAvailable;
    handover.payment.fuelLevel = fuel;

    await handover.save();

    if (handover.vehicle?.vehicleId) {
      await Vehicle.findByIdAndUpdate(handover.vehicle.vehicleId, {
        $set: { currentKm: km },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Handover details saved successfully",
      data: {
        handoverKm: handover.vehicle.handoverKm,
        fuelLevel: handover.payment.fuelLevel,
        spareAvailable: handover.vehicle.spareAvailable,
        toolkitAvailable: handover.vehicle.toolkitAvailable,
      },
    });
  } catch (error) {
    console.error("SAVE HANDOVER DETAILS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to save handover details",
    });
  }
};

export const getHandoverVehicleDetails = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid handover ID" });
    }
    const handover = await Handover.findOne({ _id: id, isDeleted: false })
      .populate("vehicle.vehicleId", "currentKm vehicleName vehicleNumber")
      .lean();

    if (!handover) {
      return res.status(404).json({ success: false, message: "Handover not found" });
    }

    return res.status(200).json({
      success: true,
      data: {
        handoverKm: handover.vehicle?.handoverKm ?? 0,
        currentKm: handover.vehicle?.vehicleId?.currentKm ?? 0,
        fuelLevel: handover.payment?.fuelLevel ?? 1,
      },
    });
  } catch (error) {
    console.error("GET HANDOVER VEHICLE DETAILS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to load handover details" });
  }
};

export const checkVehicleActiveHandover = async (req, res) => {
  try {
    const { vehicleId } = req.params;
    const { bookingId } = req.query;

    if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
      return res.status(400).json({ success: false, message: "Invalid vehicle id" });
    }

    const scope =
      req.user?.businessName?.trim() || req.user?.role === "SUPER_ADMIN"
        ? await fleetReadScope(req.user, "Vehicle handover")
        : { records: {} };

    const vehicleDoc = await Vehicle.findOne({
      _id: vehicleId,
      isDeleted: { $ne: true },
    })
      .select("status")
      .lean();

    const handover = await Handover.findOne({
      ...(scope.records || {}),
      "vehicle.vehicleId": vehicleId,
      handoverStatus: "active",
      bookingStatus:
        vehicleDoc?.status === "rent"
          ? { $nin: ["cancelled", "completed"] }
          : { $nin: ["draft", "cancelled", "completed"] },
      isDeleted: { $ne: true },
    })
      .sort({ createdAt: -1 })
      .select(
        "_id bookingId customer.fullName customer.mobileNumber vehicle.vehicleName vehicle.vehicleNumber trip.pickupDateTime trip.dropDateTime payment.balanceAmount",
      )
      .lean();

    if (!handover) {
      return res.status(200).json({ success: true, isActive: false, data: null });
    }

    return res.status(200).json({
      success: true,
      isActive: true,
      sameBooking: bookingId ? String(handover.bookingId) === String(bookingId) : false,
      message: `${handover.vehicle?.vehicleName || "This vehicle"} (${handover.vehicle?.vehicleNumber || ""}) is currently on rent with ${handover.customer?.fullName || "a customer"}.`,
      data: {
        handoverId: handover._id,
        bookingId: handover.bookingId,
        customerName: handover.customer?.fullName || "",
        mobileNumber: handover.customer?.mobileNumber || "",
        vehicleName: handover.vehicle?.vehicleName || "",
        vehicleNumber: handover.vehicle?.vehicleNumber || "",
        pickupDateTime: handover.trip?.pickupDateTime,
        dropDateTime: handover.trip?.dropDateTime,
        balanceAmount: handover.payment?.balanceAmount || 0,
      },
    });
  } catch (error) {
    console.error("checkVehicleActiveHandover error:", error);
    return res.status(500).json({ success: false, message: "Failed to check vehicle status" });
  }
};

export const lookupHandoverCustomer = async (req, res) => {
  try {
    const rawMobile = String(req.body?.mobileNumber || "").trim();
    const { sanitized, exactOrClauses } = getMobileVariants(rawMobile);

    if (!/^\d{10}$/.test(sanitized)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10-digit mobile number.",
      });
    }

    const [lookupResult, membershipResult, customerDocs] = await Promise.all([
      lookupCustomerProfileByMobile(sanitized),
      lookupMembershipByMobile(sanitized).catch(() => ({ status: "none", membership: null })),
      exactOrClauses.length
        ? Customer.find({ $or: exactOrClauses })
            .sort({ createdAt: -1 })
            .limit(5)
            .select("walletBalance sawariCash rewardsPoints")
            .lean()
        : [],
    ]);

    const bestCustomer = (customerDocs || [])[0] || null;
    const sawariCashBalance = Number(
      bestCustomer?.walletBalance ??
        bestCustomer?.sawariCash ??
        bestCustomer?.rewardsPoints ??
        0,
    ) || 0;

    return res.status(200).json({
      success: true,
      hasPreviousData: Boolean(lookupResult?.found),
      previousDataSource: lookupResult?.source || null,
      profile: lookupResult?.profile || null,
      membershipStatus: membershipResult?.status || "none",
      membership:
        membershipResult?.membership && membershipResult.status === "active"
          ? {
              membershipId: membershipResult.membership.membershipId || "",
              plan: membershipResult.membership.plan || "",
            }
          : null,
      sawariCashBalance,
    });
  } catch {
    console.error("lookupHandoverCustomer error");
    return res.status(500).json({
      success: false,
      message: "Unable to look up customer profile.",
    });
  }
};
