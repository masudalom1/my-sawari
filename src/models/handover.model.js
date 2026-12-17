import mongoose from "mongoose";

const extensionBillSchema = new mongoose.Schema(
  {
    billNumber: {
      type: Number,
      required: true,
    },
    // Optional on historical bills; do not infer old reduction types.
    billType: { type: String, enum: ["extension", "reduction"] },

    previousDropDateTime: { type: Date, required: true },
    newDropDateTime: { type: Date, required: true },

    previousNumberOfDays: { type: Number, required: true },
    newNumberOfDays: { type: Number, required: true },

    // Positive = extended further, negative = shortened
    extraDays: { type: Number, required: true },

    // The charge for this specific extension (its own bill line item)
    extensionAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // How much of "amountReceivedNow" was collected at the moment
    // this specific extension was made (for a per-bill receipt view)
    amountCollected: {
      type: Number,
      default: 0,
      min: 0,
    },

    amountRefunded: { type: Number, min: 0 },
    paymentBreakdown: {
      cash: { type: Number, min: 0 },
      phonePe: { type: Number, min: 0 },
      gpay: { type: Number, min: 0 },
      razorpay: { type: Number, min: 0 },
    },

    // Snapshot of totalFare right after this bill was applied, so
    // historic entries always render correctly even if later logic
    // or fields change
    totalFareAfterThisBill: {
      type: Number,
      required: true,
      min: 0,
    },

    reason: {
      type: String,
      default: "",
      trim: true,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true },
);

const vehicleExchangeImageSchema = new mongoose.Schema(
  {
    vehicleFront: {
      type: String,
      default: "",
    },

    vehicleRear: {
      type: String,
      default: "",
    },

    vehicleLeft: {
      type: String,
      default: "",
    },

    vehicleRight: {
      type: String,
      default: "",
    },
    additional: { type: String, default: "" },
  },
  { _id: false },
);

const handoverSchema = new mongoose.Schema(
  {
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

    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      index: true,
    },

    otpStatus: {
      type: String,
      enum: ["PENDING", "VERIFIED", "BYPASSED"],
    },
    otpVerifiedAt: { type: Date },
    otpVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    draftProgress: {
      type: new mongoose.Schema(
        {
          enabled: Boolean,
          currentScreen: String,
          customerCompleted: Boolean,
          vehicleCompleted: Boolean,
          tripCompleted: Boolean,
          paymentCompleted: Boolean,
          imagesCompleted: Boolean,
          uploadedImages: Number,
          totalImages: Number,
          lastSavedAt: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },

    customer: {
      fullName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 100,
      },

      mobileNumber: {
        type: String,
        required: true,
        trim: true,
      },

      alternateMobileNumber: {
        type: String,
        trim: true,
        default: "",
      },

      occupation: {
        type: String,
        trim: true,
        default: "",
      },

      origin: {
        type: String,
        trim: true,
      },

      destination: {
        type: String,
        required: true,
        trim: true,
        maxlength: 150,
      },
    },

    identity: {
      aadhaarNumber: {
        type: String,
        required: true,
        trim: true,
      },

      drivingLicenseNumber: {
        type: String,
        required: true,
        trim: true,
        uppercase: true,
      },
    },

    vehicle: {
      vehicleId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Vehicle",
        required: true,
      },

      vehicleName: {
        type: String,
        required: true,
        trim: true,
      },

      vehicleNumber: {
        type: String,
        required: true,
        trim: true,
        uppercase: true,
      },

      vehicleColor: {
        type: String,
        trim: true,
        default: "",
      },

      handoverKm: {
        type: Number,
        required: true,
        min: 0,
        default: 0,
      },
      spareAvailable: {
        type: Boolean,
        required: true,
        default: false,
      },

      // NEW
      toolkitAvailable: {
        type: Boolean,
        required: true,
        default: false,
      },
    },

    vehicleHistory: [
      {
        oldVehicle: {
          vehicleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Vehicle",
          },

          vehicleName: {
            type: String,
            default: "",
          },

          vehicleNumber: {
            type: String,
            default: "",
          },
        },

        newVehicle: {
          vehicleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Vehicle",
          },

          vehicleName: {
            type: String,
            default: "",
          },

          vehicleNumber: {
            type: String,
            default: "",
          },
        },

        // Photos captured when the customer received
        // the replacement vehicle.
        exchangeImages: {
          type: vehicleExchangeImageSchema,
          default: () => ({}),
        },

        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },

        changedAt: {
          type: Date,
          default: Date.now,
        },

        reason: {
          type: String,
          default: "",
          trim: true,
        },
      },
    ],

    trip: {
      tripType: {
        type: String,
        enum: ["local", "outstation"],
        default: "local",
      },

      numberOfDays: {
        type: Number,
        required: true,
        min: 1,
      },

      pickupDateTime: {
        type: Date,
        required: true,
      },

      dropDateTime: {
        type: Date,
        required: true,
      },
    },

    // Keep these optional: a missing historical snapshot is not a recorded zero.
    membershipDiscount: { type: Number, min: 0 },
    sawariCashUsed: { type: Number, min: 0 },
    driverMode: { type: String, trim: true },
    paymentDate: { type: Date },
    paymentTime: { type: String, trim: true },
    customPaymentDate: { type: Date },
    transactionId: { type: String, trim: true },
    upiLast4: { type: [String], default: undefined },

    payment: {
      membershipDiscount: { type: Number, min: 0 },
      sawariCashUsed: { type: Number, min: 0 },
      fuelLevel: {
        type: Number,
        min: 0,
        max: 7,
        default: 1,
      },

      fastTagBalance: {
        type: Number,
        default: 0,
        min: 0,
      },

      fastTagPayableAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      totalFare: {
        type: Number,
        required: true,
        min: 0,
      },

      driverCharge: { type: Number, min: 0 },
      driverMode: { type: String, trim: true },
      pickupCharge: { type: Number, min: 0 },
      dropCharge: { type: Number, min: 0 },
      challanAmount: { type: Number, min: 0 },
      challanProof: { type: String, trim: true },
      manualDiscount: { type: Number, min: 0 },
      couponDiscount: { type: Number, min: 0 },
      couponCode: { type: String, trim: true },
      paymentDate: { type: Date },
      paymentTime: { type: String, trim: true },
      customPaymentDate: { type: Date },
      upiLast4: { type: [String], default: undefined },
      transactionId: { type: String, trim: true },

      securityDeposit: {
        type: Number,
        default: 0,
        min: 0,
      },

      extraCharges: {
        type: Number,
        default: 0,
        min: 0,
      },
      discountAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      totalAmount: {
        type: Number,
        required: true,
        min: 0,
      },

      bookingAmountPaid: {
        type: Number,
        default: 0,
        min: 0,
      },

      amountReceivedNow: {
        type: Number,
        required: true,
        min: 0,
      },

      refundedAmount: { type: Number, min: 0 },
      refundDue: { type: Number, min: 0 },
      refundBreakdown: {
        cash: { type: Number, min: 0 },
        phonePe: { type: Number, min: 0 },
      },

      balanceAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      paymentMethod: {
        type: String,
        required: true,
        default: "cash",
      },

      paymentBreakdown: {
        gpay: { type: Number, min: 0 },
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
      billSummary: {
        driverCharge: { type: Number, min: 0 },
        membershipDiscount: { type: Number, min: 0 },
        couponDiscount: { type: Number, min: 0 },
        manualDiscount: { type: Number, min: 0 },
        couponCode: { type: String, trim: true },
        sawariCashUsed: { type: Number, min: 0 },
        challanAmount: { type: Number, min: 0 },
        refundedAmount: { type: Number, min: 0 },
        refundDue: { type: Number, min: 0 },
        totalFare: {
          type: Number,
          default: 0,
        },

        fastTagPayable: {
          type: Number,
          default: 0,
        },

        pickupCharge: {
          type: Number,
          default: 0,
        },

        dropCharge: {
          type: Number,
          default: 0,
        },

        securityDeposit: {
          type: Number,
          default: 0,
        },

        extraCharges: {
          type: Number,
          default: 0,
        },

        discountAmount: {
          type: Number,
          default: 0,
        },

        totalAmount: {
          type: Number,
          default: 0,
        },

        bookingAmountPaid: {
          type: Number,
          default: 0,
        },

        amountReceivedNow: {
          type: Number,
          default: 0,
        },

        totalCollected: {
          type: Number,
          default: 0,
        },

        balanceAmount: {
          type: Number,
          default: 0,
        },
      },
    },
    extensionBills: [extensionBillSchema],
    // Bounded replay receipts, written only by rental updates. The version
    // token also rejects stale retries after an older key leaves this window.
    rentalRequests: { type: [new mongoose.Schema({ key: String, hash: String, at: Date, reason: { type: String, maxlength: 300 }, createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" } }, { _id: false })], default: undefined },
    rentalRevision: { type: Number, min: 0 },

    notes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    images: {
      customerPhoto: {
        type: String,
        default: "",
      },
      customerProfileImage: {
        type: String,
        default: "",
      },

      customerWithVehicle: {
        type: String,
        default: "",
      },

      idCardFront: {
        type: String,
        default: "",
      },

      idCardBack: {
        type: String,
        default: "",
      },

      drivingLicenseFront: {
        type: String,
        default: "",
      },

      drivingLicenseBack: {
        type: String,
        default: "",
      },
      toolkit: {
        type: String,
        default: "",
      },

      spareTyre: {
        type: String,
        default: "",
      },

      odometer: {
        type: String,
        default: "",
      },

      fuelGauge: {
        type: String,
        default: "",
      },

      interior: {
        type: String,
        default: "",
      },

      roofTop: {
        type: String,
        default: "",
      },

      vehicleFront: {
        type: String,
        default: "",
      },

      vehicleRear: {
        type: String,
        default: "",
      },

      vehicleLeft: {
        type: String,
        default: "",
      },

      vehicleRight: {
        type: String,
        default: "",
      },

      tyreFront: { type: String, trim: true },
      tyreRear: { type: String, trim: true },
      tyreLeft: { type: String, trim: true },
      tyreRight: { type: String, trim: true },
      bikeHandle: { type: String, trim: true },
      indicator: { type: String, trim: true },
      helmet: { type: String, trim: true },

      damageImages: {
        type: [String],
        default: [],
      },
    },
    hasUploadedImages: {
      type: Boolean,
      default: false,
    },
    bookingStatus: {
      type: String,
      enum: ["draft", "confirmed", "active", "completed", "cancelled"],
      default: "confirmed",
      index: true,
    },

    handoverStatus: {
      type: String,
      enum: ["active", "returned", "cancelled"],
      default: "active",
    },

    returnDetails: {
      returnedAt: {
        type: Date,
      },

      returnedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },

      remarks: {
        type: String,
        trim: true,
        default: "",
      },

      vehicleCondition: {
        type: String,
        default: "",
      },
    },

    isDeleted: {
      type: Boolean,
      default: false,
    },
    assignedDriver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

handoverSchema.pre("save", function () {
  if (this.payment) {
    const totalAmount = Number(this.payment.totalAmount) || 0;

    const bookingPaid = Number(this.payment.bookingAmountPaid) || 0;

    const receivedNow = Number(this.payment.amountReceivedNow) || 0;

    // Refunds reduce money held; discount and wallet deductions are already
    // reflected in totalAmount and must not be applied again here.
    const refunded = Number(this.payment.refundedAmount ?? this.payment.billSummary?.refundedAmount ?? 0) || 0;
    const totalPaid = bookingPaid + receivedNow - refunded;

    this.payment.balanceAmount = Math.max(0, totalAmount - totalPaid);
    this.payment.refundDue = Math.max(0, totalPaid - totalAmount);

    if (this.payment.billSummary) {
      this.payment.billSummary.refundedAmount = refunded;
      this.payment.billSummary.totalCollected = Math.max(0, totalPaid);
      this.payment.billSummary.balanceAmount = this.payment.balanceAmount;
      this.payment.billSummary.refundDue = this.payment.refundDue;
    }

    if (this.payment.balanceAmount === 0) {
      this.payment.paymentStatus = "paid";
    } else if (totalPaid > 0) {
      this.payment.paymentStatus = "partial";
    } else {
      this.payment.paymentStatus = "pending";
    }
  }
});

handoverSchema.index({
  bookingId: 1,
  isDeleted: 1,
  handoverStatus: 1,
  createdAt: -1,
});

handoverSchema.index({
  isDeleted: 1,
  handoverStatus: 1,
  bookingId: 1,
  "returnDetails.returnedAt": 1,
  createdAt: -1,
});

const Handover = mongoose.model("Handover", handoverSchema);

export default Handover;
