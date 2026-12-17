import mongoose from "mongoose";
import { SERVICE_BOOKING_FIELDS, syncBookingServiceTasks } from "../services/bookingServiceTasks.js";

const bookingSchema = new mongoose.Schema(
  {
    // =========================
    // RELATIONS
    // =========================

    lead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Lead",
      index: true,
    },

    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    bookingSource: {
      type: String,
      enum: ["customer_app", "operation_app", "dashboard", "other"],
      default: "dashboard",
      index: true,
    },

    // =========================
    // BOOKING ID
    // =========================

    bookingCode: {
      type: String,
      unique: true,
      index: true,
    },

    // =========================
    // CUSTOMER DETAILS
    // =========================
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      index: true,
    },

    customerName: {
      type: String,
      required: true,
      trim: true,
    },

    mobileNumber: {
      type: String,
      required: true,
      trim: true,
    },

    alternateMobileNumber: {
      type: String,
      default: "",
      trim: true,
    },

    occupation: {
      type: String,
      default: "",
      trim: true,
    },

    origin: {
      type: String,
      trim: true,
    },

    // =========================
    // ID DETAILS
    // =========================

    aadhaarNumber: {
      type: String,
      default: "",
      trim: true,
    },

    drivingLicenseNumber: {
      type: String,
      default: "",
      trim: true,
      uppercase: true,
    },

    // =========================
    // TRIP DETAILS
    // =========================

    destination: {
      type: String,
      default: "",
      trim: true,
    },

    tripType: {
      type: String,
      enum: ["local", "outstation"],
      default: "local",
    },

    fromDate: {
      type: Date,
      required: true,
    },

    toDate: {
      type: Date,
      required: true,
    },

    // Legacy automatic-extension metadata. New bookings use toDate directly;
    // retain the optional field so historical records remain readable.
    originalEndDate: {
      type: Date,
    },

    pickupTime: {
      type: String,
      default: "09:00 AM",
      trim: true,
    },

    // No default: absence identifies historical bookings with date-only billing.
    flexibleTime: {
      type: Boolean,
    },

    dropTime: {
      type: String,
      default: "06:00 PM",
      trim: true,
    },

    totalDays: {
      type: Number,
      default: 1,
      min: 1,
    },

    residents: {
      type: Number,
      default: 1,
      min: 1,
    },

    // =========================
    // VEHICLE
    // =========================

    vehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vehicle",
      required: true,
    },

    vehicleName: {
      type: String,
      default: "",
      trim: true,
    },

    vehicleNumber: {
      type: String,
      default: "",
      trim: true,
    },

    vehicleColor: {
      type: String,
      default: "",
      trim: true,
    },

    // =========================
    // PRICING
    // =========================
    // Existing database paths: optional, with no defaults/backfill on old bookings.
    paymentDate: {
      type: Date,
    },
    paymentTime: {
      type: String,
      trim: true,
    },
    customPaymentDate: {
      type: Date,
    },
    transactionId: {
      type: String,
      trim: true,
    },
    // Existing flat aliases used by booking list/card consumers.
    quotationAmount: { type: Number, min: 0 },
    bookingAmount: { type: Number, min: 0 },
    discountAmount: { type: Number, min: 0 },
    securityDeposit: { type: Number, min: 0 },
    fastagBalance: { type: Number, min: 0 },
    paymentMethod: {
      type: String,
    },
    payment: {
      paymentDate: {
        type: Date,
      },
      paymentTime: {
        type: String,
        trim: true,
      },
      customPaymentDate: {
        type: Date,
      },
      transactionId: {
        type: String,
        trim: true,
      },
      // Optional agreed rate for extra-day edits; no defaults/backfill on old records.
      rentalRate: {
        type: Number,
        min: 0,
      },
      vehicleRent: {
        type: Number,
        default: 0,
        min: 0,
      },
      pickupCharge: {
        type: Number,
        default: 0,
        min: 0,
      },
      dropCharge: {
        type: Number,
        default: 0,
        min: 0,
      },
      fastagAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      // vehicleRent + pickupCharge + dropCharge + fastagAmount
      totalAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      discountAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      // Optional snapshots on new Operations bookings. Leave historical
      // documents untouched; discountAmount remains the combined discount.
      membershipDiscount: {
        type: Number,
        min: 0,
      },
      manualDiscount: {
        type: Number,
        min: 0,
      },
      driverCharge: {
        type: Number,
        min: 0,
      },
      couponDiscount: {
        type: Number,
        min: 0,
      },
      couponCode: {
        type: String,
        trim: true,
      },
      sawariCashUsed: {
        type: Number,
        min: 0,
      },
      upiLast4: {
        type: [String],
        default: undefined,
      },

      securityDeposit: {
        type: Number,
        default: 0,
        min: 0,
      },

      // Advance paid at the time of booking
      bookingAmountPaid: {
        type: Number,
        default: 0,
        min: 0,
      },

      // totalAmount - bookingAmountPaid - discountAmount
      balanceAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      // bookingAmountPaid + securityDeposit (cash-in-hand today)
      totalCollected: {
        type: Number,
        default: 0,
        min: 0,
      },

      paymentMethod: {
        type: String,
        default: "cash",
      },

      paymentBreakdown: {
        cash: {
          type: Number,
          default: 0,
          min: 0,
        },
        phonePe: {
          type: Number,
          default: 0,
          min: 0,
        },
        gpay: {
          type: Number,
          default: 0,
          min: 0,
        },
        razorpay: {
          type: Number,
          default: 0,
          min: 0,
        },
      },

      paymentStatus: {
        type: String,
        enum: ["paid", "partial", "pending"],
        default: "pending",
      },
    },
    vehicleHistory: [
      {
        fromVehicle: {
          vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: "Vehicle" },
          vehicleName: { type: String, default: "" },
          vehicleNumber: { type: String, default: "" },
        },
        toVehicle: {
          vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: "Vehicle" },
          vehicleName: { type: String, default: "" },
          vehicleNumber: { type: String, default: "" },
        },
        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
        },
        changedAt: {
          type: Date,
          default: Date.now,
        },
        note: {
          type: String,
          trim: true,
        },
      },
    ],

    // =========================
    // PICKUP / DROP SERVICE
    // =========================

    pickupDropRequired: {
      type: Boolean,
      default: false,
    },
    assignedDriver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    serviceType: {
      type: String,
      enum: ["pickup", "drop", "pickup_drop"],
      default: "pickup_drop",
    },

    pickup: {
      location: {
        type: String,
        default: "",
        trim: true,
      },

      landmark: {
        type: String,
        default: "",
        trim: true,
      },

      mapLink: {
        type: String,
        default: "",
        trim: true,
      },

      charge: {
        type: Number,
        default: 0,
        min: 0,
      },
    },

    drop: {
      location: {
        type: String,
        default: "",
        trim: true,
      },

      landmark: {
        type: String,
        default: "",
        trim: true,
      },

      mapLink: {
        type: String,
        default: "",
        trim: true,
      },

      charge: {
        type: Number,
        default: 0,
        min: 0,
      },
    },

    pickupDropNotes: {
      type: String,
      default: "",
      trim: true,
    },

    // =========================
    // STATUS
    // =========================

    status: {
      type: String,
      enum: [
        "confirmed",
        "handover_pending",
        "vehicle_handover",
        "active",
        "completed",
        "cancelled",
      ],
      default: "confirmed",
      index: true,
    },

    cancellationReason: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    cancelledAt: Date,
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    // =========================
    // HANDOVER
    // =========================

    handover: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Handover",
      default: null,
    },

    driverMode: {
      type: String,
      trim: true,
    },

    couponDiscount: {
      type: Number,
      min: 0,
    },

    couponCode: {
      type: String,
      trim: true,
    },

    sawariCashUsed: {
      type: Number,
      min: 0,
    },

    handoverOtp: {
      otp: { type: String, select: false },
      status: { type: String, enum: ["PENDING", "VERIFIED", "BYPASSED"] },
      attempts: { type: Number, min: 0 },
      lastAttemptAt: { type: Date },
      verifiedAt: { type: Date },
      verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      verifiedByName: { type: String },
      bypassedAt: { type: Date },
      bypassedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      bypassedByName: { type: String },
    },

    // =========================
    // RETURN
    // =========================

    vehicleReturn: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "VehicleReturn",
      default: null,
    },

    // =========================
    // NOTES
    // =========================

    remarks: {
      type: String,
      default: "",
      trim: true,
    },

    // =========================
    // SOFT DELETE
    // =========================

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },

    deletedAt: Date,

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
  },
);

bookingSchema.pre("save", function () {
  this.$locals.syncServiceTasks = this.isNew || SERVICE_BOOKING_FIELDS.some(field => this.isModified(field));
  if (this.payment) {
    // Keep supported flat aliases in sync without backfilling old documents.
    for (const [alias, field] of [
      ["quotationAmount", "totalAmount"], ["bookingAmount", "bookingAmountPaid"],
      ["discountAmount", "discountAmount"], ["securityDeposit", "securityDeposit"],
      ["fastagBalance", "fastagAmount"], ["paymentMethod", "paymentMethod"],
    ]) {
      if ((this.isNew || this.get(alias) !== undefined) && (this.isNew || this.isModified(`payment.${field}`))) {
        this.set(alias, this.get(`payment.${field}`));
      }
    }
    const totalAmount = Number(this.payment.totalAmount) || 0;
    const discount = Number(this.payment.discountAmount) || 0;
    const paid = Number(this.payment.bookingAmountPaid) || 0;
    const security = Number(this.payment.securityDeposit) || 0;

    // Method/split metadata edits must not rewrite historical collections.
    if (
      this.isNew ||
      this.isModified("payment.bookingAmountPaid") ||
      this.isModified("payment.securityDeposit")
    ) {
      const snapshot = this.$locals.bookingPaymentSnapshot;
      this.payment.totalCollected = snapshot
        ? Math.round(
            (snapshot.collected +
              paid -
              snapshot.paid +
              security -
              snapshot.security) *
              100,
          ) / 100
        : paid + security;
    }
    if (
      this.isNew ||
      ["totalAmount", "discountAmount", "bookingAmountPaid"].some((field) =>
        this.isModified(`payment.${field}`),
      )
    ) {
      this.payment.balanceAmount = Math.max(0, totalAmount - discount - paid);
      if (this.payment.balanceAmount === 0 && paid > 0) {
        this.payment.paymentStatus = "paid";
      } else if (paid > 0) {
        this.payment.paymentStatus = "partial";
      } else {
        this.payment.paymentStatus = "pending";
      }
    }
  }
});

// =========================
// INDEXES
// =========================

bookingSchema.post("save", async function (booking) {
  if (this.$locals.syncServiceTasks) await syncBookingServiceTasks(booking, this.$session());
});

bookingSchema.index({
  company: 1,
  status: 1,
});

bookingSchema.index({
  company: 1,
  lead: 1,
});

bookingSchema.index({
  company: 1,
  vehicleId: 1,
});

bookingSchema.index({
  company: 1,
  mobileNumber: 1,
});

bookingSchema.index({
  company: 1,
  fromDate: 1,
});

bookingSchema.index({
  company: 1,
  toDate: 1,
});

bookingSchema.index({
  company: 1,
  createdAt: -1,
});

bookingSchema.index({
  company: 1,
  bookingSource: 1,
  createdAt: -1,
});

bookingSchema.index({
  company: 1,
  vehicleId: 1,
  status: 1,
  fromDate: 1,
  toDate: 1,
});

bookingSchema.index({
  isDeleted: 1,
  status: 1,
  fromDate: 1,
});

bookingSchema.index({
  vehicleId: 1,
  isDeleted: 1,
  status: 1,
});

export default mongoose.model("Booking", bookingSchema);
