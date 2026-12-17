import mongoose from "mongoose";
import Handover from "../models/handover.model.js";
import Vehicle from "../models/vehicle.model.js";
import VehicleReturn from "../models/vehicleReturn.model.js";
import Booking from "../models/booking.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import cloudinary from "../config/cloudinary.js";
import { returnImageFolder } from "../middlewares/upload.middleware.js";
import { resolvePaymentDateTime } from "../utils/paymentDate.helper.js";
import { fleetReadScope } from "../services/fleetReadScope.js";
import { ACTIVE_RENTAL_MATCH } from "../services/activeRental.service.js";
import { getReturnTrackingDashboard, getReturnTrackingDetails } from "../services/vehicleReturnRead.service.js";

const IST_TZ = "Asia/Kolkata";
const RETURN_IMAGE_FIELDS = {
  car: {
    required: [
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",
      "tyreFront",
      "tyreRear",
      "tyreLeft",
      "tyreRight",
      "spareTyre",
      "toolkit",
    ],
    optional: [],
  },
  bike: {
    required: [
      "vehicleFront",
      "vehicleRear",
      "vehicleLeft",
      "vehicleRight",
      "bikeHandle",
      "indicator",
    ],
    optional: ["tyreFront", "tyreRear", "helmet", "toolkit"],
  },
};

const MULTI_IMAGE_FIELDS = {
  damageImages: 20,
  additionalImages: 20,
};

const ALL_IMAGE_FIELDS = new Set([
  ...Object.values(RETURN_IMAGE_FIELDS).flatMap((f) => [
    ...f.required,
    ...f.optional,
  ]),
  ...Object.keys(MULTI_IMAGE_FIELDS),
]);

const getVehicleCategory = (vehicle) => {
  const category = String(vehicle?.category || "").toLowerCase().trim();
  if (category === "bike") return "bike";
  if (category === "car") return "car";
  const type = String(vehicle?.vehicleType || "").toLowerCase().trim();
  if (type === "bike") return "bike";
  if (vehicle?.seatingCapacity != null && Number(vehicle.seatingCapacity) > 0 && Number(vehicle.seatingCapacity) <= 2) {
    return "bike";
  }
  return "car";
};

const isAllowedImageField = (category, field) => {
  const fields = RETURN_IMAGE_FIELDS[category] || RETURN_IMAGE_FIELDS.car;
  return (
    fields.required.includes(field) ||
    fields.optional.includes(field) ||
    Boolean(MULTI_IMAGE_FIELDS[field])
  );
};

const parseOwnReturnImage = (img, handoverId) => {
  if (!img || typeof img !== "object") return null;

  const url = typeof img.url === "string" ? img.url.trim() : "";
  const publicId = typeof img.publicId === "string" ? img.publicId.trim() : "";

  if (!url || !publicId) return null;
  if (!publicId.startsWith(`${returnImageFolder(handoverId)}/`)) return null;

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname !== "res.cloudinary.com") return null;
    if (!parsed.pathname.includes(`/${publicId}`)) return null;
  } catch {
    return null;
  }

  return { url, publicId };
};

const destroyCloudinaryImages = (publicIds = []) => {
  const ids = [...new Set((publicIds || []).filter(Boolean))];
  return Promise.allSettled(
    ids.map((id) =>
      new Promise((resolve) => {
        try {
          const maybePromise = cloudinary.uploader.destroy(
            id,
            { resource_type: "image" },
            () => resolve(),
          );
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then(resolve).catch(resolve);
          }
        } catch {
          resolve();
        }
      }),
    ),
  );
};

const fail = (res, status, message, extra = {}) =>
  res.status(status).json({ success: false, message, ...extra });

const parseMaybeJson = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

const LATE_RULES = {
  ratePerHour: { car: 500, bike: 200 },
  graceMinutes: 15,
  shortLateMinutes: 60,
};

const getLateRatePerHour = (category) =>
  String(category || "").toLowerCase() === "bike"
    ? LATE_RULES.ratePerHour.bike
    : LATE_RULES.ratePerHour.car;

const getDailyRate = (vehicle, handover) => {
  const rate = Number(vehicle?.pricePerDay) || 0;
  if (rate > 0) return Math.round(rate);
  const fare = Number(handover?.payment?.billSummary?.totalFare) || 0;
  const days = Number(handover?.trip?.numberOfDays) || 0;
  return fare > 0 && days > 0 ? Math.round(fare / days) : 0;
};

const calcLateFine = ({ dropDateTime, returnAt, dailyRate, ratePerHour }) => {
  const drop = new Date(dropDateTime);
  const at = new Date(returnAt);
  const diff = at - drop;
  const lateMinutes =
    dropDateTime && Number.isFinite(diff)
      ? Math.max(0, Math.floor(diff / 60000))
      : 0;

  let zone = "none";
  if (lateMinutes > LATE_RULES.shortLateMinutes) zone = "long";
  else if (lateMinutes > LATE_RULES.graceMinutes) zone = "short";
  else if (lateMinutes > 0) zone = "grace";

  const lateHours = Math.ceil(lateMinutes / 60);
  const lateDays = Math.ceil(lateMinutes / 1440);

  return {
    lateMinutes,
    lateHours,
    lateDays,
    zone,
    ratePerHour,
    dailyRate,
    hourlyAmount: lateHours * ratePerHour,
    dailyAmount: dailyRate > 0 ? lateDays * dailyRate : 0,
  };
};

const getDefaultLateMode = (late) => {
  if (late.zone === "short") return "charge";
  if (late.zone === "long") return late.dailyAmount > 0 ? "daily" : "hourly";
  return "none";
};

const toDiscountAmount = (base, value, type) => {
  const v = Math.max(0, Number(value) || 0);
  if (type === "percent") return Math.round((base * Math.min(v, 100)) / 100);
  return Math.round(v);
};

const resolveLateFine = (
  late,
  requestedMode,
  discountValue,
  discountType = "amount",
) => {
  const mode = requestedMode || getDefaultLateMode(late);
  const type = discountType === "percent" ? "percent" : "amount";
  const none = { discount: 0, discountType: "amount", discountValue: 0 };

  if (late.zone === "none" || late.zone === "grace") {
    return { mode: "none", amount: 0, needsReason: false, ...none };
  }

  if (late.zone === "short") {
    const base = late.hourlyAmount;
    if (mode === "charge") {
      return { mode, base, amount: base, needsReason: false, ...none };
    }
    if (mode === "waive") {
      return {
        mode,
        base,
        amount: 0,
        discount: base,
        discountType: "percent",
        discountValue: 100,
        needsReason: true,
      };
    }
    if (mode === "discount") {
      const value = Number(discountValue) || 0;
      if (value <= 0) return { error: "Enter a discount amount or %" };
      if (type === "percent" && value > 100) {
        return { error: "Discount cannot be more than 100%" };
      }
      const discount = toDiscountAmount(base, value, type);
      if (discount > base) {
        return { error: `Discount cannot be more than ₹${base}` };
      }
      return {
        mode,
        base,
        amount: base - discount,
        discount,
        discountType: type,
        discountValue: value,
        needsReason: true,
      };
    }
    return { error: "Choose charge, waive off or discount for the late fine" };
  }

  let base;
  let needsReason;
  if (mode === "daily") {
    if (late.dailyAmount <= 0) {
      return { error: "Day rate not set for this vehicle" };
    }
    base = late.dailyAmount;
    needsReason = false;
  } else if (mode === "hourly") {
    base = late.hourlyAmount;
    needsReason = late.dailyAmount > 0 && late.hourlyAmount < late.dailyAmount;
  } else {
    return {
      error: "Choose 'as per day rate' or 'not as per day' for the late fine",
    };
  }

  const value = Number(discountValue) || 0;
  if (value <= 0) return { mode, base, amount: base, needsReason, ...none };

  if (type === "percent" && value > 100) {
    return { error: "Discount cannot be more than 100%" };
  }
  const discount = toDiscountAmount(base, value, type);
  if (discount > base) {
    return { error: `Discount cannot be more than ₹${base}` };
  }

  return {
    mode,
    base,
    amount: base - discount,
    discount,
    discountType: type,
    discountValue: value,
    needsReason: true,
  };
};

export const validateReturnImageRequest = async (req, res, next) => {
  try {
    const { handoverId, field } = req.params;

    if (!mongoose.isValidObjectId(handoverId)) {
      return fail(res, 400, "Invalid handover id");
    }

    if (!ALL_IMAGE_FIELDS.has(field)) {
      return fail(res, 400, `Unknown photo field "${field}"`);
    }

    const scope = await fleetReadScope(req.user, "Vehicle return");
    const handover = await Handover.findOne({
      ...scope.records,
      _id: handoverId,
      isDeleted: { $ne: true },
    })
      .select("company handoverStatus vehicle")
      .lean();

    if (!handover) return fail(res, 404, "Handover not found");
    if (handover.handoverStatus === "returned") {
      return fail(res, 400, "Vehicle already received");
    }

    const vehicleId = handover.vehicle?.vehicleId || handover.vehicle;
    const vehicle = await Vehicle.findById(vehicleId)
      .select("category vehicleType seatingCapacity")
      .lean();
    if (!vehicle) return fail(res, 404, "Vehicle not found");

    const vehicleCategory = getVehicleCategory(vehicle);
    if (!isAllowedImageField(vehicleCategory, field)) {
      return fail(
        res,
        400,
        `"${field}" is not a valid photo for a ${vehicleCategory}`,
      );
    }

    req.returnCtx = { handover, vehicleCategory };
    return next();
  } catch (error) {
    if (error?.statusCode) {
      return fail(res, error.statusCode, error.message);
    }
    console.error("VALIDATE RETURN IMAGE ERROR:", error);
    return fail(res, 500, "Unable to validate photo upload");
  }
};

export const uploadReturnImage = (req, res) => {
  const file = req.file;
  if (!file?.path) {
    return fail(res, 400, 'No image received. Send the photo as "image".');
  }
  return res.status(201).json({
    success: true,
    message: "Photo uploaded",
    data: {
      field: req.params.field,
      url: file.path,
      publicId: file.filename,
    },
  });
};

export const deleteReturnImage = async (req, res) => {
  const { handoverId } = req.params;
  const publicId = String(req.query.publicId || "").trim();

  if (!publicId) return fail(res, 400, "publicId is required");
  if (!publicId.startsWith(`${returnImageFolder(handoverId)}/`)) {
    return fail(res, 403, "This photo does not belong to this handover");
  }

  try {
    await destroyCloudinaryImages([publicId]);
    return res.status(200).json({ success: true, message: "Photo removed" });
  } catch (error) {
    console.error("DELETE RETURN IMAGE ERROR:", error);
    return fail(res, 500, "Unable to remove photo");
  }
};

const istDayBounds = (date = new Date()) => {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: IST_TZ }).format(date);
  const start = new Date(`${day}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 86400000);
  const tomorrowEnd = new Date(end.getTime() + 86400000);
  return { start, end, tomorrowEnd };
};

export const getPendingReturnsList = async (req, res, next) => {
  try {
    const scope = await fleetReadScope(req.user, "Vehicle return");
    const tab = ["all", "today", "tomorrow", "overdue"].includes(req.query.tab)
      ? req.query.tab
      : "all";
    const search = String(req.query.search || "").trim().toLowerCase();
    const vehicleIdFilter =
      req.query.vehicleId && mongoose.isValidObjectId(req.query.vehicleId)
        ? String(req.query.vehicleId)
        : "";

    const rows = await Handover.find({
      ...scope.records,
      ...ACTIVE_RENTAL_MATCH,
      "vehicle.vehicleId": { $exists: true },
    })
      .select(
        "company bookingId bookingStatus handoverStatus customer vehicle trip payment.billSummary payment.balanceAmount createdAt",
      )
      .populate({
        path: "vehicle.vehicleId",
        select:
          "vehicleName vehicleNumber category vehicleType seatingCapacity fuelType transmission pricePerDay status images",
      })
      .populate({
        path: "bookingId",
        select: "bookingCode status isDeleted vehicleReturn drop",
      })
      .sort({ "trip.dropDateTime": 1, createdAt: -1 })
      .lean();

    const handoverIds = rows.map((r) => r._id);
    const existingReturns = handoverIds.length
      ? await VehicleReturn.find({ handover: { $in: handoverIds } })
          .select("handover")
          .lean()
      : [];
    const returnedSet = new Set(existingReturns.map((r) => String(r.handover)));

    const activeRows = rows.filter((h) => {
      if (returnedSet.has(String(h._id))) return false;
      const b = h.bookingId;
      if (b && typeof b === "object") {
        if (b.isDeleted) return false;
        if (b.vehicleReturn) return false;
        if (["cancelled", "completed"].includes(String(b.status || "").toLowerCase())) {
          return false;
        }
      }
      return true;
    });

    const now = new Date();
    const { start, end, tomorrowEnd } = istDayBounds(now);

    const mapped = activeRows.map((h) => {
      const v =
        h.vehicle?.vehicleId && typeof h.vehicle.vehicleId === "object"
          ? h.vehicle.vehicleId
          : null;
      const b = h.bookingId && typeof h.bookingId === "object" ? h.bookingId : null;
      const dropAt = h.trip?.dropDateTime ? new Date(h.trip.dropDateTime) : null;
      const validDrop = dropAt && Number.isFinite(dropAt.getTime());
      const isOverdue = Boolean(validDrop && dropAt < now);
      const isDueToday = Boolean(validDrop && dropAt >= start && dropAt < end);
      const isTomorrow = Boolean(validDrop && dropAt >= end && dropAt < tomorrowEnd);
      const vehicleId = String(v?._id || h.vehicle?.vehicleId || "");
      const category = getVehicleCategory(v || h.vehicle);

      return {
        handoverId: String(h._id),
        bookingId: b?._id ? String(b._id) : h.bookingId ? String(h.bookingId) : "",
        bookingCode: b?.bookingCode || "",
        customerName: h.customer?.fullName || "Unknown Customer",
        mobileNumber: h.customer?.mobileNumber || "",
        destination: h.customer?.destination || "",
        vehicleId,
        vehicleName: v?.vehicleName || h.vehicle?.vehicleName || "Vehicle",
        vehicleNumber: v?.vehicleNumber || h.vehicle?.vehicleNumber || "",
        vehicleCategory: category,
        seatingCapacity: v?.seatingCapacity ?? null,
        fuelType: v?.fuelType || "",
        transmission: v?.transmission || "",
        pricePerDay: Number(v?.pricePerDay) || 0,
        vehicleStatus: v?.status || "",
        thumbnail:
          v?.images?.[0]?.url || h.images?.vehicleFront || "",
        pickupDateTime: h.trip?.pickupDateTime || null,
        dropDateTime: h.trip?.dropDateTime || null,
        numberOfDays: Number(h.trip?.numberOfDays) || 0,
        balanceAmount:
          Number(h.payment?.billSummary?.balanceAmount ?? h.payment?.balanceAmount) || 0,
        totalAmount:
          Number(h.payment?.billSummary?.totalAmount ?? h.payment?.totalAmount) || 0,
        isOverdue,
        isDueToday,
        isTomorrow,
        dropLocation: b?.drop?.location || "Office",
      };
    });

    const counts = {
      all: mapped.length,
      today: mapped.filter((m) => m.isDueToday).length,
      tomorrow: mapped.filter((m) => m.isTomorrow).length,
      overdue: mapped.filter((m) => m.isOverdue).length,
    };

    let filtered = mapped.filter((item) => {
      if (tab === "today") return item.isDueToday;
      if (tab === "tomorrow") return item.isTomorrow;
      if (tab === "overdue") return item.isOverdue;
      return true;
    });

    if (search) {
      const compactSearch = search.replace(/[\s-]/g, "");
      filtered = filtered.filter((item) => {
        const hay = [
          item.customerName,
          item.mobileNumber,
          item.vehicleName,
          item.vehicleNumber,
          item.bookingCode,
          item.handoverId.slice(-6),
          item.destination,
        ]
          .join(" ")
          .toLowerCase();
        if (hay.includes(search)) return true;
        return (
          compactSearch &&
          item.vehicleNumber.replace(/[\s-]/g, "").toLowerCase().includes(compactSearch)
        );
      });
    }

    if (vehicleIdFilter) {
      filtered.sort((a, b) => {
        const aMatch = a.vehicleId === vehicleIdFilter ? 1 : 0;
        const bMatch = b.vehicleId === vehicleIdFilter ? 1 : 0;
        return bMatch - aMatch;
      });
    }

    return res.status(200).json({
      success: true,
      counts,
      data: filtered,
    });
  } catch (error) {
    if (error?.statusCode) {
      return fail(res, error.statusCode, error.message);
    }
    return next(error);
  }
};

export const getReceiveVehicleContext = async (req, res, next) => {
  try {
    const { handoverId } = req.params;
    if (!mongoose.isValidObjectId(handoverId)) {
      return fail(res, 400, "Invalid handover ID");
    }

    const scope = await fleetReadScope(req.user, "Vehicle return");
    const handover = await Handover.findOne({
      ...scope.records,
      _id: handoverId,
      isDeleted: { $ne: true },
    })
      .populate({
        path: "vehicle.vehicleId",
        select:
          "vehicleName vehicleNumber category vehicleType seatingCapacity fuelType transmission pricePerDay status currentKm images",
      })
      .lean();

    if (!handover) {
      return fail(res, 404, "Handover not found");
    }
    if (handover.handoverStatus === "returned") {
      return fail(res, 400, "Vehicle already received");
    }

    const existingReturn = await VehicleReturn.findOne({ handover: handover._id })
      .select("_id")
      .lean();
    if (existingReturn) {
      return fail(res, 400, "Return already submitted");
    }

    const vDoc =
      handover.vehicle?.vehicleId && typeof handover.vehicle.vehicleId === "object"
        ? handover.vehicle.vehicleId
        : await Vehicle.findById(handover.vehicle?.vehicleId)
            .select(
              "vehicleName vehicleNumber category vehicleType seatingCapacity fuelType transmission pricePerDay status currentKm images",
            )
            .lean();

    if (!vDoc) {
      return fail(res, 404, "Vehicle not found");
    }

    const vehicleCategory = getVehicleCategory(vDoc);
    const pendingAmount =
      Number(
        handover.payment?.billSummary?.balanceAmount ??
          handover.payment?.balanceAmount,
      ) || 0;
    const existingChallanAmount =
      Number(
        handover.payment?.challanAmount ??
          handover.payment?.billSummary?.challanAmount,
      ) || 0;

    return res.status(200).json({
      success: true,
      data: {
        handoverId: String(handover._id),
        handoverStatus: handover.handoverStatus,
        bookingId: handover.bookingId ? String(handover.bookingId) : null,
        customer: {
          fullName: handover.customer?.fullName || "",
          mobileNumber: handover.customer?.mobileNumber || "",
          destination: handover.customer?.destination || "",
        },
        vehicle: {
          _id: String(vDoc._id),
          vehicleName: vDoc.vehicleName || handover.vehicle?.vehicleName || "",
          vehicleNumber: vDoc.vehicleNumber || handover.vehicle?.vehicleNumber || "",
          category: vDoc.category || vehicleCategory,
          vehicleCategory,
          vehicleType: vDoc.vehicleType || "",
          seatingCapacity: vDoc.seatingCapacity ?? null,
          fuelType: vDoc.fuelType || "",
          transmission: vDoc.transmission || "",
          pricePerDay: Number(vDoc.pricePerDay) || 0,
          status: vDoc.status || "",
          currentKm: vDoc.currentKm ?? null,
          handoverKm: handover.vehicle?.handoverKm ?? null,
        },
        trip: {
          pickupDateTime: handover.trip?.pickupDateTime || null,
          dropDateTime: handover.trip?.dropDateTime || null,
          numberOfDays: Number(handover.trip?.numberOfDays) || 0,
        },
        payment: {
          fuelLevel: handover.payment?.fuelLevel ?? 1,
          pendingAmount,
          totalFare:
            Number(handover.payment?.billSummary?.totalFare ?? handover.payment?.totalFare) || 0,
          existingChallanAmount,
          dailyRate: getDailyRate(vDoc, handover),
        },
        handoverImages: handover.images || {},
      },
    });
  } catch (error) {
    if (error?.statusCode) {
      return fail(res, error.statusCode, error.message);
    }
    return next(error);
  }
};

export const receiveVehicle = async (req, res) => {
  try {
    const { handoverId } = req.params;
    if (!mongoose.isValidObjectId(handoverId)) {
      return fail(res, 400, "Invalid handover id");
    }

    const {
      fuelLevel,
      kilometersAtReturn,
      hasDamage,
      damageNotes,
      inspection,
      returnChallanAmount,

      repairEstimate,
      repairDays,

      lateReturnFine,
      lateFineMode,
      lateFineDiscount,
      lateFineDiscountType,
      lateFineReason,
      lateFineCalculatedAt,

      extraKmFine,
      fuelUsageAmount,
      amountCollected,
      paymentMode,
      paymentBreakdown,
      balanceReason,
      upiLast4,
      paymentDate,
      paymentTime,
      customPaymentDate,

      needsMaintenance,
      maintenanceReason,
      maintenanceDays,

      images,
      damageImages: damageImagesInput,
      additionalImages: additionalImagesInput,
    } = req.body || {};

    const files = req.files || {};

    /* ==========================
       BASIC VALIDATION
    ========================== */

    const isBlank = (v) => v === undefined || v === null || v === "";

    if (isBlank(fuelLevel) || isBlank(kilometersAtReturn)) {
      return res.status(400).json({
        success: false,
        message: "Fuel level and kilometers at return are required",
      });
    }

    const fuelLevelNum = Number(fuelLevel);
    const kmNum = Number(kilometersAtReturn);

    if (
      !Number.isFinite(fuelLevelNum) ||
      fuelLevelNum < 0 ||
      fuelLevelNum > 7
    ) {
      return res.status(400).json({
        success: false,
        message: "Fuel level must be between 0 and 7",
      });
    }

    if (!Number.isFinite(kmNum) || kmNum < 0) {
      return res.status(400).json({
        success: false,
        message: "Kilometers at return must be a valid number",
      });
    }

    /* ==========================
       FIND HANDOVER (SCOPED)
    ========================== */

    const scope = await fleetReadScope(req.user, "Vehicle return");
    const handover = await Handover.findOne({
      ...scope.records,
      _id: handoverId,
      isDeleted: { $ne: true },
    });

    if (!handover) {
      return res
        .status(404)
        .json({ success: false, message: "Handover not found" });
    }

    const companyId = handover.company;

    if (handover.handoverStatus === "returned") {
      return res.status(400).json({
        success: false,
        message: "Vehicle already received",
      });
    }

    /* ==========================
       FIND VEHICLE
    ========================== */

    const vehicleId = handover.vehicle?.vehicleId || handover.vehicle;
    const vehicle = await Vehicle.findById(vehicleId);

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found",
      });
    }

    if (vehicle.status !== "rent") {
      return res.status(400).json({
        success: false,
        message: "Vehicle is not currently on rent",
      });
    }

    /* ==========================
       EXISTING RETURN CHECK
    ========================== */

    const existingReturn = await VehicleReturn.findOne({
      handover: handoverId,
    });

    if (existingReturn) {
      return res.status(400).json({
        success: false,
        message: "Return already submitted",
      });
    }

    /* ==========================
       CAR / BIKE + PHOTOS
       Supports pre-uploaded { url, publicId } JSON flow (Dashboard & Mobile App)
       AND legacy multipart file uploads (integration / mobile compat).
    ========================== */

    const vehicleCategory = getVehicleCategory(vehicle);
    const imageFields = RETURN_IMAGE_FIELDS[vehicleCategory];
    const hasUploadedFiles =
      files &&
      Object.keys(files).some(
        (key) => Array.isArray(files[key]) && files[key].length > 0,
      );
    const hasPreuploadedPayload =
      !isBlank(images) || !isBlank(damageImagesInput) || !isBlank(additionalImagesInput);

    const isDamaged = hasDamage === true || hasDamage === "true";

    let verifiedDamage = [];
    let damageImages = [];
    let additionalImages = [];
    const returnImages = {};

    if (!hasUploadedFiles && hasPreuploadedPayload) {
      const parsedImages = parseMaybeJson(images, {});
      const parsedDamageInput = parseMaybeJson(damageImagesInput, []);
      const parsedAdditionalInput = parseMaybeJson(additionalImagesInput, []);

      if (
        !parsedImages ||
        typeof parsedImages !== "object" ||
        Array.isArray(parsedImages) ||
        !Array.isArray(parsedDamageInput) ||
        !Array.isArray(parsedAdditionalInput)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid photo data format",
        });
      }

      const verifiedImages = {};
      const invalidImages = [];

      [...imageFields.required, ...imageFields.optional].forEach((key) => {
        if (!parsedImages[key]) return;
        const verified = parseOwnReturnImage(parsedImages[key], handover._id);
        if (verified) verifiedImages[key] = verified;
        else invalidImages.push(key);
      });

      const verifyList = (list, field) => {
        if (list.length > MULTI_IMAGE_FIELDS[field]) {
          invalidImages.push(`${field} (max ${MULTI_IMAGE_FIELDS[field]})`);
          return [];
        }
        return list
          .map((img, index) => {
            const verified = parseOwnReturnImage(img, handover._id);
            if (!verified) invalidImages.push(`${field}[${index}]`);
            return verified;
          })
          .filter(Boolean);
      };

      verifiedDamage = verifyList(parsedDamageInput, "damageImages");
      const verifiedAdditional = verifyList(parsedAdditionalInput, "additionalImages");

      if (invalidImages.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Some photos are invalid. Please retake them.",
          invalidImages,
        });
      }

      const missingImages = imageFields.required.filter((key) => !verifiedImages[key]);
      if (missingImages.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Some required photos are missing. Please check the photo screen.",
          missingImages,
        });
      }

      damageImages = isDamaged ? verifiedDamage.map((img) => img.url) : [];
      if (isDamaged && damageImages.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Damage images are required when damage is reported",
        });
      }

      additionalImages = verifiedAdditional.map((img) => img.url);
      [...imageFields.required, ...imageFields.optional].forEach((key) => {
        returnImages[key] = verifiedImages[key]?.url || "";
      });
    } else {
      if (
        !files.vehicleFront?.[0] ||
        !files.vehicleRear?.[0] ||
        !files.vehicleLeft?.[0] ||
        !files.vehicleRight?.[0]
      ) {
        return res.status(400).json({
          success: false,
          message: "Front, Rear, Left and Right vehicle images are required",
        });
      }

      damageImages = files.damageImages?.map((file) => file.path) || [];
      if (isDamaged && damageImages.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Damage images are required when damage is reported",
        });
      }

      additionalImages = files.additionalImages?.map((file) => file.path) || [];
      for (const key of [
        "vehicleFront",
        "vehicleRear",
        "vehicleLeft",
        "vehicleRight",
        "tyreFront",
        "tyreRear",
        "tyreLeft",
        "tyreRight",
        "tyreFrontLeft",
        "tyreFrontRight",
        "tyreRearLeft",
        "tyreRearRight",
        "spareTyre",
        "toolkit",
        "helmet",
        "bikeHandle",
        "indicator",
      ]) {
        returnImages[key] = files[key]?.[0]?.path || "";
      }
    }

    /* ==========================
       INSPECTION PARSE
    ========================== */

    let parsedInspection = [];

    try {
      if (inspection) {
        parsedInspection =
          typeof inspection === "string" ? JSON.parse(inspection) : inspection;
      }
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid inspection data format",
      });
    }

    if (!Array.isArray(parsedInspection)) {
      return res.status(400).json({
        success: false,
        message: "Invalid inspection data format",
      });
    }

    const ALLOWED_CONDITIONS = ["good", "minor", "major"];
    parsedInspection = parsedInspection.map((row) => ({
      itemName: String(row?.itemName || "").trim(),
      condition: String(row?.condition || "").toLowerCase(),
      note: String(row?.note || "").trim(),
    }));

    const badInspectionRow = parsedInspection.find(
      (row) => !row.itemName || !ALLOWED_CONDITIONS.includes(row.condition),
    );
    if (badInspectionRow) {
      return res.status(400).json({
        success: false,
        message: `Inspection item "${badInspectionRow.itemName || "unknown"}" is missing a valid condition`,
      });
    }

    /* ==========================
       PAYMENT BREAKDOWN PARSE
    ========================== */

    let parsedPaymentBreakdown = { cash: 0, phonePe: 0, gpay: 0, razorpay: 0 };

    try {
      if (paymentBreakdown) {
        const raw =
          typeof paymentBreakdown === "string"
            ? JSON.parse(paymentBreakdown)
            : paymentBreakdown;

        parsedPaymentBreakdown = {
          cash: Number(raw?.cash) || 0,
          phonePe: Number(raw?.phonePe) || 0,
          gpay: Number(raw?.gpay) || 0,
          razorpay: Number(raw?.razorpay) || 0,
        };
      }
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid payment breakdown format",
      });
    }

    const normalizeReturnPaymentMode = (mode) => {
      const v = String(mode || "")
        .trim()
        .toLowerCase()
        .replace(/[\s\-_.]/g, "");
      if (v.includes("phonepe") || v === "pe") return "PhonePe";
      if (v.includes("gpay") || v.includes("googlepay") || v === "tez") return "GPay";
      if (v.includes("razorpay") || v.includes("razor")) return "Razorpay";
      if (v === "mixed") return "Mixed";
      return "Cash";
    };
    const normalizedPaymentMode = normalizeReturnPaymentMode(paymentMode);

    if (normalizedPaymentMode !== "Mixed" && !paymentBreakdown) {
      const singleAmount = Number(amountCollected) || 0;
      parsedPaymentBreakdown = {
        cash: normalizedPaymentMode === "Cash" ? singleAmount : 0,
        phonePe: normalizedPaymentMode === "PhonePe" ? singleAmount : 0,
        gpay: normalizedPaymentMode === "GPay" ? singleAmount : 0,
        razorpay: normalizedPaymentMode === "Razorpay" ? singleAmount : 0,
      };
    }

    let normalizedUpiLast4 = [];

    try {
      normalizedUpiLast4 =
        typeof upiLast4 === "string" ? JSON.parse(upiLast4) : upiLast4;

      if (!Array.isArray(normalizedUpiLast4)) {
        normalizedUpiLast4 = normalizedUpiLast4 ? [normalizedUpiLast4] : [];
      }

      normalizedUpiLast4 = normalizedUpiLast4
        .map((value) => String(value).trim())
        .filter(Boolean);
    } catch {
      return res.status(400).json({
        success: false,
        message: "Invalid UPI last 4 digits format",
      });
    }

    const isUpiPayment =
      normalizedPaymentMode === "PhonePe" ||
      normalizedPaymentMode === "GPay" ||
      normalizedPaymentMode === "Razorpay" ||
      normalizedPaymentMode === "Mixed";

    /* ==========================
       MAINTENANCE
    ========================== */

    const maintenanceRequired =
      needsMaintenance === true ||
      needsMaintenance === "true" ||
      needsMaintenance === "yes";

    if (maintenanceRequired && !String(maintenanceReason || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "Maintenance reason is required",
      });
    }

    if (
      maintenanceRequired &&
      (!maintenanceDays || Number(maintenanceDays) <= 0)
    ) {
      return res.status(400).json({
        success: false,
        message: "Maintenance days are required",
      });
    }

    const allowLegacyEstimate = isBlank(hasDamage) && !hasPreuploadedPayload;
    const estimate =
      isDamaged || allowLegacyEstimate ? Number(repairEstimate) || 0 : 0;
    const repairDuration = isDamaged ? Number(repairDays) || 0 : 0;
    const enteredReturnChallan = isBlank(returnChallanAmount)
      ? 0
      : Number(returnChallanAmount);

    if (!Number.isFinite(enteredReturnChallan) || enteredReturnChallan < 0) {
      return res.status(400).json({
        success: false,
        message: "Return challan amount must be a valid non-negative number",
      });
    }

    const handoverChallan = Number(handover.payment?.challanAmount) || 0;
    const returnChallan = Math.max(0, enteredReturnChallan - handoverChallan);

    /* ==========================
       LATE RETURN FINE
    ========================== */

    const actualReceivingTime = new Date();

    let lateCalcTime = actualReceivingTime;
    const shownAt = new Date(lateFineCalculatedAt);
    const shownAge = actualReceivingTime - shownAt;
    if (
      Number.isFinite(shownAge) &&
      shownAge >= 0 &&
      shownAge <= 2 * 60 * 60 * 1000
    ) {
      lateCalcTime = shownAt;
    }

    const late = calcLateFine({
      dropDateTime: handover.trip?.dropDateTime,
      returnAt: lateCalcTime,
      dailyRate: getDailyRate(vehicle, handover),
      ratePerHour: getLateRatePerHour(vehicleCategory),
    });

    const usesServerLateRules =
      !isBlank(lateFineMode) ||
      !isBlank(lateFineCalculatedAt) ||
      isBlank(lateReturnFine);

    let lateResult = {
      mode: "none",
      base: 0,
      amount: 0,
      discount: 0,
      discountType: "amount",
      discountValue: 0,
      needsReason: false,
    };
    let lateReason = "";

    if (usesServerLateRules) {
      lateResult = resolveLateFine(
        late,
        String(lateFineMode || "").toLowerCase().trim(),
        lateFineDiscount,
        lateFineDiscountType,
      );

      if (lateResult.error) {
        return res
          .status(400)
          .json({ success: false, message: lateResult.error });
      }

      lateReason = String(lateFineReason || "").trim();
      if (lateResult.needsReason && !lateReason) {
        return res.status(400).json({
          success: false,
          message: "Reason is required for this late fine choice",
        });
      }
    } else {
      lateResult.amount = Number(lateReturnFine) || 0;
    }

    const lateFine = lateResult.amount;

    /* ==========================
       SETTLEMENT CALCULATIONS
    ========================== */

    const pendingAmount =
      Number(handover.payment?.billSummary?.balanceAmount ?? handover.payment?.balanceAmount) || 0;
    const kmFine = Number(extraKmFine) || 0;
    const fuelFine = Number(fuelUsageAmount) || 0;
    const collected = Number(amountCollected) || 0;

    if ([lateFine, kmFine, fuelFine, estimate, collected].some((n) => n < 0)) {
      return res.status(400).json({
        success: false,
        message: "Amounts cannot be negative",
      });
    }

    const totalBalanceAmount =
      pendingAmount + lateFine + kmFine + fuelFine + estimate + returnChallan;
    const finalBalance = Math.max(totalBalanceAmount - collected, 0);

    if (finalBalance > 0 && !String(balanceReason || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "Reason is required when full amount is not collected",
      });
    }

    if (collected > totalBalanceAmount) {
      return res.status(400).json({
        success: false,
        message: `Received amount cannot exceed total balance (₹${totalBalanceAmount})`,
        totalBalanceAmount,
        lateFine,
      });
    }

    if (normalizedPaymentMode === "Mixed") {
      const mixedCash = parsedPaymentBreakdown.cash;
      const mixedOnline =
        parsedPaymentBreakdown.phonePe +
        parsedPaymentBreakdown.gpay +
        parsedPaymentBreakdown.razorpay;
      const mixedTotal = mixedCash + mixedOnline;

      if (mixedTotal <= 0) {
        return res.status(400).json({
          success: false,
          message: "Please provide mixed payment amounts",
        });
      }

      if (collected > 0 && mixedCash <= 0) {
        return res.status(400).json({
          success: false,
          message: "Mixed payment requires entering the cash amount.",
        });
      }

      if (collected > 0 && mixedOnline <= 0) {
        return res.status(400).json({
          success: false,
          message:
            "Mixed payment requires entering an online payment amount (PhonePe, GPay, or Razorpay).",
        });
      }

      if (Math.round(mixedTotal) !== Math.round(collected)) {
        return res.status(400).json({
          success: false,
          message: "Payment breakdown total does not match the amount collected",
        });
      }
    }

    const requiresUpiReturn =
      collected > 0 &&
      (normalizedPaymentMode === "Mixed"
        ? parsedPaymentBreakdown.phonePe > 0 || parsedPaymentBreakdown.gpay > 0
        : normalizedPaymentMode === "PhonePe" || normalizedPaymentMode === "GPay");

    if (requiresUpiReturn && normalizedUpiLast4.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Transaction ID / UPI last 4 digits are required and must be exactly 4 numbers.",
      });
    }

    if (normalizedUpiLast4.some((value) => !/^\d{4}$/.test(value))) {
      return res.status(400).json({
        success: false,
        message: "Each UPI last 4 digits entry must contain exactly 4 numbers",
      });
    }

    // Legacy multipart callers that omit date/time default to receiving timestamp;
    // digital flows from app/dashboard require explicit paymentDate + paymentTime when collected > 0.
    const isDigitalOnlineReturn =
      collected > 0 &&
      (normalizedPaymentMode === "PhonePe" ||
        normalizedPaymentMode === "GPay" ||
        normalizedPaymentMode === "Razorpay" ||
        normalizedPaymentMode === "Mixed");

    if (isDigitalOnlineReturn && (!hasUploadedFiles || hasPreuploadedPayload)) {
      if (!paymentDate && !customPaymentDate) {
        return res.status(400).json({
          success: false,
          message: "Payment date is mandatory for online/UPI payments.",
        });
      }
      if (!paymentTime) {
        return res.status(400).json({
          success: false,
          message: "Payment time is mandatory for online/UPI payments.",
        });
      }
    }

    const resolvedPayment = resolvePaymentDateTime(
      paymentDate,
      paymentTime,
      customPaymentDate,
      false,
    );

    let settlementStatus = "Pending Collection";
    if (totalBalanceAmount === 0 || collected >= totalBalanceAmount) {
      settlementStatus = "Collected";
    } else if (collected > 0) {
      settlementStatus = "Partially Collected";
    }

    /* ==========================
       TIME CALCULATIONS
    ========================== */

    const scheduledReturnTime = new Date(handover.trip.dropDateTime);
    const diffMinutes = Math.floor(
      (actualReceivingTime - scheduledReturnTime) / 60000,
    );

    let timeStatus = "On Time";
    let delayInMinutes = 0;
    let delayText = "0 minutes";

    if (diffMinutes > 15) {
      timeStatus = "Delayed";
      delayInMinutes = diffMinutes;

      const days = Math.floor(delayInMinutes / (24 * 60));
      const hours = Math.floor((delayInMinutes % (24 * 60)) / 60);
      const mins = delayInMinutes % 60;

      delayText =
        `${days > 0 ? `${days}d ` : ""}` +
        `${hours > 0 ? `${hours}h ` : ""}` +
        `${mins}m`;
    } else if (diffMinutes < -15) {
      timeStatus = "Before Time";
      delayText = "Received Early";
    }

    /* ==========================
       CREATE RETURN
    ========================== */

    const maintenanceDaysNum = Number(maintenanceDays) || 0;

    const vehicleReturn = await VehicleReturn.create({
      company: companyId,
      createdBy: req.user._id,
      receivedBy: req.user._id,
      receivingTime: actualReceivingTime,
      scheduledReturnTime,
      timeStatus,
      delayInMinutes,
      delayText,
      handover: handover._id,
      vehicle: vehicle._id,
      vehicleCategory,
      customerName: handover.customer?.fullName || "",
      fuelLevel: fuelLevelNum,
      kilometersAtReturn: kmNum,
      hasDamage: isDamaged,
      damageNotes: isDamaged ? damageNotes || "" : "",
      inspection: parsedInspection,

      maintenanceDetails: {
        required: maintenanceRequired,
        reason: maintenanceRequired ? maintenanceReason || "" : "",
        estimatedDays: maintenanceRequired ? maintenanceDaysNum : 0,
        estimatedCompletionDate: maintenanceRequired
          ? new Date(Date.now() + maintenanceDaysNum * 24 * 60 * 60 * 1000)
          : null,
      },

      images: returnImages,
      damageImages,
      additionalImages,

      damageCostDetails: isDamaged
        ? {
            repairEstimate: estimate,
            repairDays: repairDuration,
            actualRepairCost: 0,
            repairedAt: null,
            remarks: "",
            status: "Pending",
          }
        : undefined,

      settlementDetails: {
        pendingAmount,
        returnChallanAmount: returnChallan,
        lateReturnFine: lateFine,
        lateMinutes: late.lateMinutes,
        lateHours: late.lateHours,
        lateDays: late.lateDays,
        lateFineZone: late.zone,
        lateFineMode: lateResult.mode,
        lateFineRatePerHour: late.ratePerHour,
        lateFineDailyRate: late.dailyRate,
        lateFineHourlyAmount: late.hourlyAmount,
        lateFineDailyAmount: late.dailyAmount,
        lateFineDiscount: lateResult.discount,
        lateFineDiscountType: lateResult.discountType,
        lateFineDiscountValue: lateResult.discountValue,
        lateFineReason: lateReason,
        lateFineApprovedBy: lateResult.needsReason ? req.user._id : null,
        lateFineCalculatedAt: lateCalcTime,
        extraKmFine: kmFine,
        fuelUsageAmount: fuelFine,
        damageAmount: estimate,
        totalBalanceAmount,
        amountCollected: collected,
        paymentMode: normalizedPaymentMode,
        paymentBreakdown: parsedPaymentBreakdown,
        upiLast4: isUpiPayment ? normalizedUpiLast4 : [],
        transactionId: isUpiPayment ? normalizedUpiLast4[0] || "" : "",
        paymentDate: resolvedPayment.paymentDate,
        paymentTime: resolvedPayment.paymentTime,
        customPaymentDate: resolvedPayment.customPaymentDate,
        finalBalance,
        balanceReason: balanceReason || "",
        status: settlementStatus,
        settledAt: new Date(),
      },

      returnStatus: "completed",
    });

    if (!isDamaged && verifiedDamage.length > 0) {
      destroyCloudinaryImages(verifiedDamage.map((img) => img.publicId));
    }

    /* ==========================
       PAYMENT HISTORY
    ========================== */

    if (collected > 0) {
      try {
        const paymentMethodMap = {
          cash: "cash",
          phonepe: "phonepe",
          gpay: "gpay",
          razorpay: "razorpay",
          mixed: "mixed",
        };
        const finalPaymentMethod =
          paymentMethodMap[
            String(normalizedPaymentMode || "Cash").toLowerCase()
          ] || "cash";

        const paymentHistory = await PaymentHistory.create({
          company: companyId,
          bookingId: handover.bookingId || null,
          handoverId: handover._id,

          customer: {
            fullName: handover.customer?.fullName || "",
            mobileNumber: handover.customer?.mobileNumber || "",
          },

          vehicle: {
            vehicleId: vehicle._id,
            vehicleName: vehicle.vehicleName || "",
            vehicleNumber: vehicle.vehicleNumber || "",
          },

          booking: {
            fromDate: handover.trip?.pickupDateTime || null,
            toDate: handover.trip?.dropDateTime || null,
            bookingAmount: Number(handover.payment?.totalAmount) || 0,
          },

          amount: collected,
          paymentMethod: finalPaymentMethod,
          paymentDate: resolvedPayment.paymentDate,
          paymentTime: resolvedPayment.paymentTime,
          customPaymentDate: resolvedPayment.customPaymentDate,
          upiLast4: isUpiPayment ? normalizedUpiLast4 : [],
          transactionId: isUpiPayment ? normalizedUpiLast4[0] || "" : "",

          paymentBreakdown: {
            cash: Number(parsedPaymentBreakdown?.cash) || 0,
            phonePe: Number(parsedPaymentBreakdown?.phonePe) || 0,
            gpay: Number(parsedPaymentBreakdown?.gpay) || 0,
            razorpay: Number(parsedPaymentBreakdown?.razorpay) || 0,
          },

          type: "receive",
          note:
            String(balanceReason || "").trim() ||
            `Payment received during vehicle return${
              returnChallan > 0 ? ` (incl. challan ₹${returnChallan})` : ""
            }${lateFine > 0 ? ` (incl. late fine ₹${lateFine})` : ""}`,
          createdBy: req.user?._id || null,
        });

        if (vehicle?._id && paymentHistory?._id) {
          await Vehicle.findByIdAndUpdate(vehicle._id, {
            $push: { payments: paymentHistory._id },
          });
        }
      } catch (paymentHistoryError) {
        console.error(
          "RECEIVE PAYMENT HISTORY CREATION ERROR:",
          paymentHistoryError?.message,
        );
      }
    }

    /* ==========================
       UPDATE VEHICLE
    ========================== */

    if (maintenanceRequired) {
      const completionDate = new Date();
      completionDate.setDate(completionDate.getDate() + maintenanceDaysNum);

      vehicle.status = "service";
      vehicle.maintenance = {
        required: true,
        reason: maintenanceReason || "",
        estimatedDays: maintenanceDaysNum,
        estimatedCompletionDate: completionDate,
        markedBy: req.user._id,
        markedAt: new Date(),
      };
    } else {
      vehicle.status = "available";
      vehicle.maintenance = {
        required: false,
        reason: "",
        estimatedDays: 0,
        estimatedCompletionDate: null,
        markedBy: null,
        markedAt: null,
      };
    }
    vehicle.currentKm = kmNum;

    await vehicle.save();

    /* ==========================
       UPDATE HANDOVER
    ========================== */

    handover.handoverStatus = "returned";
    handover.returnDetails = {
      returnedAt: actualReceivingTime,
      returnedBy: req.user._id,
      remarks: balanceReason || "",
    };

    const existingBill = handover.payment.billSummary?.toObject
      ? handover.payment.billSummary.toObject()
      : { ...(handover.payment.billSummary || {}) };

    const returnChargesTotal =
      lateFine + kmFine + fuelFine + estimate + returnChallan;

    handover.payment.billSummary = {
      ...existingBill,
      totalAmount: Number(existingBill.totalAmount || 0) + returnChargesTotal,
      amountReceivedNow:
        Number(existingBill.amountReceivedNow || 0) + collected,
      totalCollected: Number(existingBill.totalCollected || 0) + collected,
      balanceAmount: finalBalance,
      returnCharges: {
        vehicleReturn: vehicleReturn._id,
        returnChallanAmount: returnChallan,
        lateFine,
        lateFineCalculated: lateResult.base || 0,
        lateFineDiscount: lateResult.discount || 0,
        lateFineMode: lateResult.mode,
        lateMinutes: late.lateMinutes,
        extraKmFine: kmFine,
        fuelCharge: fuelFine,
        damageCharge: estimate,
        total: returnChargesTotal,
        previousBalance: pendingAmount,
        amountCollected: collected,
        paymentMode: normalizedPaymentMode,
        paymentBreakdown: {
          cash: Number(parsedPaymentBreakdown.cash) || 0,
          phonePe: Number(parsedPaymentBreakdown.phonePe) || 0,
          gpay: Number(parsedPaymentBreakdown.gpay) || 0,
          razorpay: Number(parsedPaymentBreakdown.razorpay) || 0,
        },
        balanceAfterReturn: finalBalance,
        balanceReason:
          finalBalance > 0 ? String(balanceReason || "").trim() : "",
        settledAt: actualReceivingTime,
        settledBy: req.user._id,
      },
    };

    handover.markModified("payment.billSummary");

    // Pre-save hook recalculates payment.balanceAmount & paymentStatus from
    // totalAmount and amountReceivedNow; fold return charges & receipts here too.
    handover.payment.totalAmount =
      Number(handover.payment.totalAmount || 0) + returnChargesTotal;
    handover.payment.amountReceivedNow =
      Number(handover.payment.amountReceivedNow || 0) + collected;

    if (isUpiPayment && customPaymentDate) {
      handover.customPaymentDate = new Date(customPaymentDate);
    }

    await handover.save();

    /* ==========================
       UPDATE BOOKING
    ========================== */

    if (handover.bookingId) {
      const booking = await Booking.findByIdAndUpdate(
        handover.bookingId,
        {
          $set: {
            toDate: actualReceivingTime,
            status: "completed",
          },
        },
        {
          new: true,
          runValidators: true,
        },
      );

      if (!booking) {
        console.warn(`Booking not found: ${handover.bookingId}`);
      }
    }

    /* ==========================
       RESPONSE
    ========================== */

    return res.status(201).json({
      success: true,
      message:
        vehicleCategory === "bike"
          ? "Bike received successfully"
          : "Vehicle received successfully",
      data: vehicleReturn,
    });
  } catch (error) {
    if (error?.statusCode) {
      return fail(res, error.statusCode, error.message);
    }
    console.error("RECEIVE VEHICLE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal Server Error",
    });
  }
};

export const getServiceVehicles = async (req, res) => {
  try {
    const companyId = req.user.company || req.user.createdBy || req.user._id;

    const vehicles = await Vehicle.find({
      company: companyId,
      isDeleted: false,
      status: "service",
    })
      .populate("maintenance.markedBy", "fullName role")
      .sort({
        "maintenance.markedAt": -1,
      });

    const data = vehicles.map((vehicle) => {
      const today = new Date();

      const completionDate = vehicle.maintenance?.estimatedCompletionDate;

      let remainingDays = 0;

      if (completionDate) {
        remainingDays = Math.ceil(
          (new Date(completionDate) - today) / (1000 * 60 * 60 * 24),
        );
      }

      return {
        _id: vehicle._id,

        vehicleName: vehicle.vehicleName,
        vehicleNumber: vehicle.vehicleNumber,
        manufacturer: vehicle.manufacturer,
        model: vehicle.model,
        variant: vehicle.variant,
        color: vehicle.color,

        vehicleType: vehicle.vehicleType,
        fuelType: vehicle.fuelType,
        transmission: vehicle.transmission,
        seatingCapacity: vehicle.seatingCapacity,

        status: vehicle.status,

        images: vehicle.images,

        maintenance: {
          required: vehicle.maintenance?.required || false,

          reason: vehicle.maintenance?.reason || "",

          estimatedDays: vehicle.maintenance?.estimatedDays || 0,

          estimatedCompletionDate: vehicle.maintenance?.estimatedCompletionDate,

          remainingDays,

          markedAt: vehicle.maintenance?.markedAt,

          markedBy: vehicle.maintenance?.markedBy
            ? {
                _id: vehicle.maintenance.markedBy._id,
                fullName: vehicle.maintenance.markedBy.fullName,
                role: vehicle.maintenance.markedBy.role,
              }
            : null,
        },
      };
    });

    return res.status(200).json({
      success: true,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("GET SERVICE VEHICLES ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch service vehicles",
    });
  }
};
export const markVehicleAvailable = async (req, res) => {
  try {
    const { id } = req.params;

    const companyId = req.user.company || req.user.createdBy || req.user._id;

    const vehicle = await Vehicle.findOne({
      _id: id,
      company: companyId,
      isDeleted: false,
    });

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: "Vehicle not found",
      });
    }

    vehicle.status = "available";

    vehicle.maintenance = {
      required: false,
      reason: "",
      estimatedDays: 0,
      estimatedCompletionDate: null,
      markedBy: null,
      markedAt: null,
    };

    await vehicle.save();

    return res.status(200).json({
      success: true,
      message: "Vehicle marked as available",
      data: vehicle,
    });
  } catch (error) {
    console.error("MARK AVAILABLE ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getReturnDetails = async (req, res, next) => {
  if (req.query.view === "tracking") {
    try { return res.json(await getReturnTrackingDetails(req.user, req.params.handoverId, req.query)); }
    catch (error) { return next(error); }
  }
  try {
    const { handoverId } = req.params;

    const vehicleReturn = await VehicleReturn.findOne({ handover: handoverId })
      // Vehicle info block on screen — exactly the fields InfoRow renders,
      // plus `images` (used by "Vehicle Catalog Photos").
      .populate({
        path: "vehicle",
        select:
          "vehicleName vehicleNumber manufacturer model variant color images",
      })
      // "Received By" row.
      .populate("receivedBy", "fullName role")
      // Handover: trimmed to just the three things the screen reads —
      // customer (for the Customer Information card), payment.billSummary
      // (for the Bill Details card), and createdAt (for the Timeline's
      // "Booking Created" entry). Everything else that used to be
      // populated here (bookingId, extensionBills, vehicleHistory,
      // returnDetails, handover.vehicle.vehicleId, company) isn't
      // referenced anywhere in the detail screen — populating them was
      // pure wasted work on every request.
      .populate({
        path: "handover",
        select: "customer payment.billSummary createdAt",
        populate: {
          path: "customer",
          select: "fullName mobileNumber",
        },
      })
      // .lean() — this response is read-only JSON going straight to the
      // client, so there's no need to pay for a full hydrated Mongoose
      // document with change-tracking, virtuals, etc.
      .lean();

    if (!vehicleReturn) {
      return res.status(404).json({
        success: false,
        message: "Return details not found for this handover",
      });
    }

    return res.status(200).json({
      success: true,
      data: vehicleReturn,
    });
  } catch (error) {
    console.error("GET RETURN DETAILS ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Internal Server Error",
    });
  }
};

export const getVehicleReturnsDashboard = async (req, res, next) => {
  if (req.query.view === "tracking") {
    try { return res.json(await getReturnTrackingDashboard(req.user, req.query)); }
    catch (error) { return next(error); }
  }
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 15, 1),
      50,
    );
    const tab = req.query.tab || "All"; // "All" | "Today" | "Yesterday" | "Due"

    const getISTDate = (date) =>
      new Date(date).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

    const now = new Date();
    const today = getISTDate(now);
    const yesterdayDate = new Date(now);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = getISTDate(yesterdayDate);

    // Real Date boundaries (not stringified comparisons) so Mongo can use
    // the createdAt index for a range match instead of loading every
    // document into Node just to compare dates in JS.
    const istStart = (dateStr) => new Date(`${dateStr}T00:00:00+05:30`);
    const todayStart = istStart(today);
    const yesterdayStart = istStart(yesterday);
    const tomorrowStart = new Date(todayStart.getTime() + 86400000);

    // VehicleReturn has no isDue / balanceAmount fields — the outstanding
    // amount saved at return time is settlementDetails.finalBalance.
    const DUE_MATCH = { "settlementDetails.finalBalance": { $gt: 0 } };

    // Build the filter for the tab that's actually being viewed — we only
    // ever query the slice the user is looking at, never the whole table.
    const match = {};
    if (tab === "Today")
      match.createdAt = { $gte: todayStart, $lt: tomorrowStart };
    else if (tab === "Yesterday")
      match.createdAt = { $gte: yesterdayStart, $lt: todayStart };
    else if (tab === "Due") Object.assign(match, DUE_MATCH);

    // ---- Stats: pure indexed counts, no document bodies fetched at all ----
    // These run in parallel and stay fast at any collection size because
    // they only touch indexes, never actual row data.
    const [total, todayCount, yesterdayCount, dueCount] = await Promise.all([
      VehicleReturn.countDocuments({}),
      VehicleReturn.countDocuments({
        createdAt: { $gte: todayStart, $lt: tomorrowStart },
      }),
      VehicleReturn.countDocuments({
        createdAt: { $gte: yesterdayStart, $lt: todayStart },
      }),
      VehicleReturn.countDocuments(DUE_MATCH),
    ]);
    const stats = {
      total,
      today: todayCount,
      yesterday: yesterdayCount,
      due: dueCount,
    };

    // ---- Page of cards: only the fields the list card actually renders ----
    // .lean() skips building full Mongoose documents (notably faster for
    // read-only responses), and trimmed .select()/populate keeps the
    // payload small so the response serializes and transfers quickly.
    const rows = await VehicleReturn.find(match)
      .select(
        "vehicle handover receivedBy fuelLevel kilometersAtReturn receivingTime " +
          "scheduledReturnTime timeStatus delayText hasDamage damageCostDetails " +
          "customerName settlementDetails.finalBalance createdAt updatedAt",
      )
      .populate({
        path: "vehicle",
        select: "vehicleName vehicleNumber manufacturer model variant color",
      })
      .populate({
        path: "handover",
        select:
          "customer payment.billSummary.totalAmount payment.billSummary.amountReceivedNow payment.billSummary.totalCollected",
        populate: { path: "customer", select: "fullName mobileNumber" },
      })
      .populate("receivedBy", "fullName")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const dashboard = rows.map((item) => {
      const returnDate = getISTDate(item.createdAt);
      let itemTab = "Older";
      if (returnDate === today) itemTab = "Today";
      else if (returnDate === yesterday) itemTab = "Yesterday";

      const billSummary = item.handover?.payment?.billSummary || {};
      const totalAmount = billSummary.totalAmount || 0;
      const amountReceivedNow = billSummary.amountReceivedNow || 0;
      const totalCollected = billSummary.totalCollected || 0;
      const balanceAmount = Number(item.settlementDetails?.finalBalance) || 0;
      const isDue = balanceAmount > 0;

      return {
        _id: item._id,
        handoverId: item.handover?._id,
        tab: itemTab,
        isDue,
        customerName:
          item.customerName || item.handover?.customer?.fullName || "",
        mobileNumber: item.handover?.customer?.mobileNumber || "",
        vehicleName: item.vehicle?.vehicleName || "",
        vehicleNumber: item.vehicle?.vehicleNumber || "",
        manufacturer: item.vehicle?.manufacturer || "",
        model: item.vehicle?.model || "",
        variant: item.vehicle?.variant || "",
        color: item.vehicle?.color || "",
        fuelLevel: item.fuelLevel ?? 0,
        kilometersAtReturn: item.kilometersAtReturn ?? 0,
        returnTime: item.receivingTime,
        scheduledReturnTime: item.scheduledReturnTime,
        timeStatus: item.timeStatus || "On Time",
        delayText: item.delayText || "",
        hasDamage: item.hasDamage || false,
        damageStatus: item.damageCostDetails?.status || "",
        repairEstimate: item.damageCostDetails?.repairEstimate || 0,
        totalAmount,
        amountReceivedNow,
        totalCollected,
        pendingAmount: balanceAmount,
        totalBalance: totalAmount,
        amountCollected: totalCollected || amountReceivedNow,
        finalBalance: balanceAmount,
        settlementStatus: balanceAmount > 0 ? "pending" : "paid",
        receivedBy: item.receivedBy?.fullName || "",
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    });

    return res.status(200).json({
      success: true,
      stats,
      page,
      limit,
      hasMore:
        page * limit <
        (tab === "Due"
          ? dueCount
          : tab === "Today"
            ? todayCount
            : tab === "Yesterday"
              ? yesterdayCount
              : total),
      returns: dashboard,
    });
  } catch (error) {
    console.error("Vehicle Returns Dashboard Error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to fetch dashboard",
    });
  }
};
