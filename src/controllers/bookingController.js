import mongoose from "mongoose";
import Booking from "../models/booking.model.js";
import Handover from "../models/handover.model.js";
import User from "../models/user.model.js";
import Vehicle from "../models/vehicle.model.js";
import { normalizeVehicleCategory } from "../../shared/vehicleCategory.mjs";
import { cachedValue } from "../realtime/responseCache.js";

export const BOOKING_VEHICLES_CACHE_KEY = "booking-vehicles-v1";
export const BOOKING_VEHICLES_TOPICS = ["vehicles"];

export async function computeBookingVehiclesPayload() {
  const rows = await Vehicle.find({ isDeleted: false })
    .select({
      vehicleName: 1,
      vehicleNumber: 1,
      category: 1,
      vehicleType: 1,
      status: 1,
      pricePerDay: 1,
      deactivation: 1,
      images: { $slice: 1 },
    })
    .sort({ pricePerDay: 1, vehicleName: 1 })
    .lean();

  const vehicles = rows.map((vehicle) => ({
    ...vehicle,
    category: normalizeVehicleCategory(vehicle),
  }));

  return { success: true, vehicles };
}

export const getBookingVehicles = async (req, res, next) => {
  try {
    // Unified fleet: the same vehicles the Fleet Dashboard shows
    // (/dashboard/import), whichever company registered them.
    // `deactivation` lets the booking form apply the same last-bookable-day
    // rule as the server.
    const payload = await cachedValue(
      BOOKING_VEHICLES_CACHE_KEY,
      computeBookingVehiclesPayload,
      { maxAgeMs: 5 * 60_000, topics: BOOKING_VEHICLES_TOPICS },
    );
    return res.json(payload);
  } catch (error) { next(error); }
};

export const getBookingDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking id.",
      });
    }

    const booking = await Booking.findOne({
      _id: id,
      isDeleted: false,
    })
      .populate("vehicleId")
      .populate("lead")
      .populate({
        path: "handover",
        populate: [
          { path: "vehicle.vehicleId" },
          { path: "createdBy", select: "fullName email" },
          { path: "vehicleHistory.oldVehicle.vehicleId" },
          { path: "vehicleHistory.newVehicle.vehicleId" },
          { path: "returnDetails.returnedBy", select: "name email" },
          { path: "extensionBills.createdBy", select: "fullName email" }, // NEW
        ],
      })
      .lean();

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    const handover = booking.handover || null;
    const handoverPayment = handover?.payment || null;
    const bookingPayment = booking.payment || null; // Booking schema's own estimate

    const computeStatus = (paid, balance) =>
      balance === 0 && paid > 0 ? "paid" : paid > 0 ? "partial" : "pending";

    // FIX: normalizedPayment is now built straight from the stored
    // `billSummary` object on whichever payment doc is active
    // (Handover.payment.billSummary once finalized, or
    // Booking.payment.billSummary at the estimate stage). billSummary is
    // already the fully-computed, saved-to-DB bill — pickupCharge,
    // dropCharge, totalFare, totalCollected, balanceAmount, all of it —
    // so there is no more re-deriving individual charges from unrelated
    // fields (booking.pickup.charge, manual addition for "collected",
    // etc.) that could drift out of sync with each other. One source of
    // truth in, one consistent shape out.
    const handoverBill = handoverPayment?.billSummary || null;
    const bookingBill = bookingPayment?.billSummary || null;

    const normalizedPayment = handoverBill
      ? {
          isFinal: true,
          vehicleFare: handoverBill.totalFare || 0,
          pickupCharge: handoverBill.pickupCharge || 0,
          dropCharge: handoverBill.dropCharge || 0,
          extraCharges: handoverBill.extraCharges || 0,
          discountAmount: handoverBill.discountAmount || 0,
          securityDeposit: handoverBill.securityDeposit || 0,
          fastTagPayableAmount: handoverBill.fastTagPayable || 0,
          totalAmount: handoverBill.totalAmount || 0,
          bookingAmountPaid: handoverBill.bookingAmountPaid || 0,
          amountReceivedNow: handoverBill.amountReceivedNow || 0,
          totalCollected:
            handoverBill.totalCollected ??
            (handoverBill.bookingAmountPaid || 0) +
              (handoverBill.amountReceivedNow || 0),
          balanceAmount: handoverBill.balanceAmount || 0,
          paymentMethod: handoverPayment.paymentMethod || null,
          paymentBreakdown: handoverPayment.paymentBreakdown || null,
          paymentStatus:
            handoverPayment.paymentStatus ||
            computeStatus(
              (handoverBill.bookingAmountPaid || 0) +
                (handoverBill.amountReceivedNow || 0),
              handoverBill.balanceAmount || 0,
            ),
        }
      : bookingBill
        ? {
            isFinal: false,
            vehicleFare: bookingBill.totalFare || 0,
            pickupCharge: bookingBill.pickupCharge || 0,
            dropCharge: bookingBill.dropCharge || 0,
            extraCharges: bookingBill.extraCharges || 0,
            discountAmount: bookingBill.discountAmount || 0,
            securityDeposit: bookingBill.securityDeposit || 0,
            fastTagPayableAmount: bookingBill.fastTagPayable || 0,
            totalAmount: bookingBill.totalAmount || 0,
            bookingAmountPaid: bookingBill.bookingAmountPaid || 0,
            amountReceivedNow: bookingBill.amountReceivedNow || 0,
            totalCollected:
              bookingBill.totalCollected ??
              (bookingBill.bookingAmountPaid || 0) +
                (bookingBill.amountReceivedNow || 0),
            balanceAmount: bookingBill.balanceAmount || 0,
            paymentMethod: bookingPayment.paymentMethod || null,
            paymentBreakdown: bookingPayment.paymentBreakdown || null,
            paymentStatus:
              bookingPayment.paymentStatus ||
              computeStatus(
                bookingBill.bookingAmountPaid || 0,
                bookingBill.balanceAmount || 0,
              ),
          }
        : null;
    const extensionHistory = (handover?.extensionBills || [])
      .slice()
      .sort((a, b) => (a.billNumber || 0) - (b.billNumber || 0));

    const data = {
      ...booking,

      customerName: handover?.customer?.fullName || booking.customerName,
      mobileNumber: handover?.customer?.mobileNumber || booking.mobileNumber,
      alternateMobileNumber:
        handover?.customer?.alternateMobileNumber ||
        booking.alternateMobileNumber,
      occupation: handover?.customer?.occupation || booking.occupation,
      destination: handover?.customer?.destination || booking.destination,

      aadhaarNumber: handover?.identity?.aadhaarNumber || booking.aadhaarNumber,
      drivingLicenseNumber:
        handover?.identity?.drivingLicenseNumber ||
        booking.drivingLicenseNumber,

      vehicleName: handover?.vehicle?.vehicleName || booking.vehicleName,
      vehicleNumber: handover?.vehicle?.vehicleNumber || booking.vehicleNumber,
      vehicleColor: handover?.vehicle?.vehicleColor || booking.vehicleColor,
      handoverKm: handover?.vehicle?.handoverKm ?? null,

      payment: normalizedPayment, // <-- always populated, sourced from billSummary
      images: handover?.images || null,
      hasUploadedImages: handover?.hasUploadedImages ?? false,
      vehicleHistory: handover?.vehicleHistory || [],
      returnDetails: handover?.returnDetails || null,
      handoverStatus: handover?.handoverStatus || null,
      handoverNotes: handover?.notes || "",

      handoverInfo: handover
        ? {
            fullName: handover.createdBy?.fullName || "",
            email: handover.createdBy?.email || "",
            handoverDateTime: handover.createdAt,
          }
        : null,
      extensionHistory,
      handoverRecord: handover,
    };

    return res.json({
      success: true,
      booking: data,
    });
  } catch (error) {
    console.error("getBookingDetails error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch booking details.",
    });
  }
};
export const getBookingById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking id.",
      });
    }

    // Unified fleet: same rule as the booking update (lead.controller.js).
    const booking = await Booking.findOne({
      _id: id,
      isDeleted: false,
    })
      .populate({ path: "vehicleId", match: { isDeleted: false } })
      .lean();

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    return res.json({ success: true, booking, vehicleSelectionRequired: !booking.vehicleId });
  } catch (error) {
    console.error("getBookingById error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch booking.",
    });
  }
};
export const getDrivers = async (req, res) => {
  try {
    const users = await User.find({})
      .select("fullName mobileNumber profileImage role")
      .sort({ fullName: 1 });

    return res.status(200).json({
      success: true,
      data: users,
    });
  } catch (err) {
    console.error("getDrivers error:", err);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch users.",
    });
  }
};
export const assignDriver = async (req, res) => {
  try {
    const { id } = req.params;
    const { driverId } = req.body;

    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(driverId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid id.",
      });
    }

    const booking = await Booking.findOne({
      _id: id,
      isDeleted: false,
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    const driver = await User.findById(driverId).select(
      "fullName mobileNumber profileImage role",
    );

    if (!driver) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    booking.assignedDriver = driver._id;

    await booking.save();

    await booking.populate(
      "assignedDriver",
      "fullName mobileNumber profileImage role",
    );

    return res.status(200).json({
      success: true,
      message: "Driver assigned successfully.",
      data: booking.assignedDriver,
    });
  } catch (err) {
    console.error("assignDriver error:", err);

    return res.status(500).json({
      success: false,
      message: "Unable to assign driver.",
    });
  }
};
export const assignDriverHandover = async (req, res) => {
  try {
    const { id: handoverId } = req.params;
    const { driverId } = req.body;

    if (
      !mongoose.isValidObjectId(handoverId) ||
      !mongoose.isValidObjectId(driverId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid id.",
      });
    }

    const handover = await Handover.findById(handoverId);
    console.log("Handover ID:", handoverId);
    console.log("Found Handover:", handover?._id);

    if (!handover) {
      return res.status(404).json({
        success: false,
        message: "Handover not found.",
      });
    }

    const driver = await User.findById(driverId).select(
      "fullName mobileNumber profileImage role",
    );

    if (!driver) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    handover.assignedDriver = driver._id;

    await handover.save();

    const verify = await Handover.findById(handoverId).lean();

    return res.status(200).json({
      success: true,
      message: "Driver assigned successfully.",
      data: verify.assignedDriver,
    });
  } catch (err) {
    console.error("assignDriver:", err);

    return res.status(500).json({
      success: false,
      message: "Unable to assign driver.",
    });
  }
};
