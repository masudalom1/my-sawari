import mongoose from "mongoose";

const { Schema } = mongoose;

export const MEMBERSHIP_PLANS = ["starter", "plus", "pro"];

// The "memberships" collection is shared with the customer app and the
// Operation App. Field names and types follow their schema (one document per
// customer: renewals update it in place). This schema stays lenient so older
// documents with missing fields still load. Fleet Control writes only through
// services/membershipManagement.service.js (sell, renew, revoke) and the
// booking discount credit. Memberships do not store a mobile number: look up
// the Customer first, then match customerId.
const membershipSchema = new Schema(
  {
    membershipId: {
      type: String,
      trim: true,
    },

    customerId: {
      type: Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },

    customerName: {
      type: String,
      trim: true,
    },

    createdBy: {
      type: String,
      enum: ["customer_app", "operation_app", "operation_web"],
    },

    // Staff account that sold the membership (Operation App or Fleet Control).
    createdByUser: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    createdByName: {
      type: String,
      trim: true,
      default: null,
    },

    plan: {
      type: String,
      enum: MEMBERSHIP_PLANS,
    },

    activatedAt: {
      type: Date,
    },

    expiresAt: {
      type: Date,
    },

    totalSaved: {
      type: Number,
      default: 0,
    },

    payment: {
      amount: Number,
      paymentMethod: String,
      paymentBreakdown: Schema.Types.Mixed,
      upiLastFour: String,
      paymentId: String,
      transactionId: String,
      status: String,
      paidAt: Date,
    },

    // Set only by a Fleet Control revoke, which also moves expiresAt to the
    // same instant. A later renewal moves expiresAt forward, so a membership
    // counts as revoked only while expiresAt <= revokedAt.
    revokedAt: Date,
    revokedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    revokedByName: {
      type: String,
      trim: true,
    },
    revokeReason: {
      type: String,
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: "memberships",
    toJSON: {
      transform(doc, ret) {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

membershipSchema.index({ membershipId: 1 }, { unique: true });
membershipSchema.index({ customerId: 1 }, { unique: true });
membershipSchema.index({ createdAt: -1 });
membershipSchema.index({ expiresAt: -1 });

export default mongoose.model("Membership", membershipSchema);
