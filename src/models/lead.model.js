import mongoose from "mongoose";
import { LEAD_STATUSES, LEAD_SOURCES, LEGACY_LEAD_SOURCES, LEAD_PRIORITIES, LEAD_RESIDENT_OPTIONS, LEAD_WHATSAPP_OPTIONS } from "../../shared/leadManagement.mjs";
import { configureLeadContract } from "./leadContract.schema.js";

const noteSchema = new mongoose.Schema(
  {
    message: {
      type: String,
      required: true,
      trim: true,
    },

    type: {
      type: String,
      enum: ["call", "whatsapp", "message", "email", "meeting", "system"],
      default: "call",
    },

    addedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    outcome: { type: String, default: "" },
    missedCall: { type: Boolean, default: false },
    nextFollowupDate: { type: Date, default: null },
    statusAfterContact: { type: String, default: "" },
    assignmentChanged: { type: Boolean, default: undefined },
    leadOwnerBefore: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
    leadOwnerAfter: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
  },
  {
    timestamps: true,
  },
);

const leadSchema = new mongoose.Schema(
  {
    leadId: {
      type: String,
      unique: true,
      index: true,
    },

    leadDate: {
      type: Date,
      default: Date.now,
    },

    leadTime: {
      type: String,
      default: "",
      trim: true,
    },

    customerName: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },

    mobileNumber: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },

    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },

    isCustomerInterestLead: {
      type: Boolean,
      default: false,
      index: true,
    },

    interestStatus: {
      type: String,
      enum: [
        "New",
        "Contacted",
        "Interested",
        "Follow-up Scheduled",
        "Converted",
        "Not Interested",
      ],
      default: undefined,
    },

    interestAssignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    interestNextFollowupDate: {
      type: Date,
      default: null,
    },

    vehicleType: {
      type: String,
      enum: ["car", "bike", null],
      default: null,
    },

    vehicleName: {
      type: String,
      trim: true,
      default: "",
    },

    fromDate: {
      type: Date,
    },

    toDate: {
      type: Date,
    },

    totalDays: {
      type: Number,
      default: null,
    },

    residents: {
      type: String,
      enum: [...LEAD_RESIDENT_OPTIONS, null],
      default: null,
    },
    residentCount: { type: Number, min: 1, default: null },
    residency: { type: String, enum: [null, "local", "outsider"], default: null },
    whatsapp: { type: String, enum: [...LEAD_WHATSAPP_OPTIONS, null], default: null },
    needsCallAgain: { type: Boolean, default: null },
    missedCall: { type: Boolean, default: null },
    assigned: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      validate: { validator: value => value == null, message: "assigned is reserved until its Sheet meaning is defined; leave it null." },
    },
    objections: { type: String, default: "" },
    reasonNotClosedToday: { type: String, default: "" },
    effortsToday: { type: String, default: "" },
    whatsappMessage: { type: String, default: "" },
    externalLeadId: { type: String, trim: true, maxlength: 150 },
    externalContactId: { type: String, trim: true, maxlength: 150, default: null },
    lastActivityAt: { type: Date, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    legacyLeadValues: { type: mongoose.Schema.Types.Mixed, select: false },

    whatsappSent: {
      type: Boolean,
      default: null,
    },

    whatsappSentAt: {
      type: Date,
    },

    priority: {
      type: String,
      enum: [...LEAD_PRIORITIES, null],
      default: "medium",
      index: true,
    },

    leadOwner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true,
      default: null,
    },

    missedCalls: {
      type: Number,
      default: 0,
      min: 0,
    },

    cabService: {
      type: Boolean,
      default: false,
    },

    source: {
      type: String,
      enum: [...LEAD_SOURCES, ...LEGACY_LEAD_SOURCES],
      required: true,
    },

    campaignName: {
      type: String,
      trim: true,
      default: "",
    },

    utmSource: {
      type: String,
      trim: true,
      default: "",
    },

    utmMedium: {
      type: String,
      trim: true,
      default: "",
    },

    status: {
      type: String,
      enum: LEAD_STATUSES,
      default: "Enquiry",
      index: true,
    },

    conversationSummary: {
      type: String,
      trim: true,
      default: "",
    },

    detailedConversation: [
      {
        message: {
          type: String,
          trim: true,
          required: true,
        },

        addedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },

        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    lastContactedDate: {
      type: Date,
    },

    lastFollowupDate: {
      type: Date,
    },

    nextFollowupDate: {
      type: Date,
      index: true,
    },

    nextActionItem: {
      type: String,
      trim: true,
      default: "",
    },

    mondayLead: {
      type: Boolean,
      default: null,
    },

    longBookingLead: {
      type: Boolean,
      default: null,
    },

    strategyForClosing: {
      type: String,
      trim: true,
      default: "",
    },

    strategyPreparedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    quotationSent: {
      type: Boolean,
      default: false,
    },

    quotationSentAt: {
      type: Date,
    },

    quotationAmount: {
      type: Number,
      default: 0,
    },

    bookingConfirmedAt: {
      type: Date,
    },

    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
    },

    reasonForDealLoss: {
      type: String,
      enum: [
        "",
        "Car not available",
        "Doubtful customer",
        "No response from customer",
        "Plan changed",
        "Price high",
        "Time flexibility",
        "We didn't follow up",
      ],
      default: "",
    },

    remarksFeedback: {
      type: String,
      trim: true,
      default: "",
    },

    // CHANGED: Converted to String to capture plain text inputted in React Native
    feedbackBy: {
      type: String,
      trim: true,
      default: "",
    },

    notes: [noteSchema],

    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    isBookingCreated: {
      type: Boolean,
      default: false,
      index: true,
    },

    booking: {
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

      destination: {
        type: String,
        trim: true,
        default: "",
      },

      aadhaarNumber: {
        type: String,
        trim: true,
        default: "",
      },

      drivingLicenseNumber: {
        type: String,
        trim: true,
        uppercase: true,
        default: "",
      },

      tripType: {
        type: String,
        enum: ["local", "outstation"],
        default: "local",
      },

      vehicleId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Vehicle",
      },

      vehicleName: {
        type: String,
        trim: true,
        default: "",
      },

      bookingAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      discountAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      createdAt: Date,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },

    deletedAt: {
      type: Date,
    },

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
  },
);

// ================================
// PRE SAVE MIDDLEWARE
// ================================

leadSchema.pre("save", async function () {
  if (!this.leadId) {
    const random = Math.floor(1000 + Math.random() * 9000);
    this.leadId = `LD${Date.now()}${random}`;
  }

  if (this.whatsappSent && !this.whatsappSentAt) {
    this.whatsappSentAt = new Date();
  }

  if (this.quotationSent && !this.quotationSentAt) {
    this.quotationSentAt = new Date();
  }

  if (this.status === "Booking confirmed" && !this.bookingConfirmedAt) {
    this.bookingConfirmedAt = new Date();
  }
});

// ================================
// INDEXES
// ================================

leadSchema.index({
  customerName: "text",
  mobileNumber: "text",
  conversationSummary: "text",
  detailedConversation: "text",
  remarksFeedback: "text",
});

leadSchema.index({ company: 1, status: 1 });
leadSchema.index({ company: 1, source: 1, externalLeadId: 1 }, {
  unique: true,
  partialFilterExpression: { externalLeadId: { $type: "string" } },
  name: "unique_external_lead",
});
leadSchema.index({ company: 1, isDeleted: 1, createdAt: -1, _id: -1 }, { name: "lead_management_list" });
leadSchema.index({ company: 1, priority: 1 });
leadSchema.index({ company: 1, leadOwner: 1 });
leadSchema.index({ company: 1, source: 1 });
leadSchema.index({ company: 1, createdBy: 1 });
leadSchema.index({ company: 1, leadDate: -1 });
leadSchema.index({ company: 1, createdAt: -1 });
leadSchema.index({ company: 1, nextFollowupDate: 1 });
leadSchema.index({ company: 1, lastFollowupDate: -1 });
leadSchema.index({ company: 1, isDeleted: 1 });
leadSchema.index({ company: 1, mobileNumber: 1 });
leadSchema.index({ company: 1, customerName: 1 });
leadSchema.index({ company: 1, vehicleType: 1 });
leadSchema.index({ company: 1, whatsappSent: 1 });
leadSchema.index({ company: 1, quotationSent: 1 });
leadSchema.index({ company: 1, mondayLead: 1 });
leadSchema.index({ company: 1, longBookingLead: 1 });
leadSchema.index({ company: 1, bookingConfirmedAt: -1 });
leadSchema.index({ company: 1, fromDate: 1, toDate: 1 });
leadSchema.index({ company: 1, updatedAt: -1 });
leadSchema.index(
  { company: 1, customerId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isCustomerInterestLead: true,
      customerId: { $type: "objectId" },
      isDeleted: false,
    },
    name: "unique_customer_interest_lead",
  },
);

// ================================
// EXPORT
// ================================

configureLeadContract(leadSchema);
const Lead = mongoose.model("Lead", leadSchema);

export default Lead;
