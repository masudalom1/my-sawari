import mongoose from "mongoose";

const { Schema } = mongoose;

/**
 * Read-only adapters for shared customer-app and operation-app collections.
 * Setting autoCreate/autoIndex to false guarantees this dashboard backend never
 * modifies schemas, indexes, or collections owned by the sibling services.
 */
function registerReadOnlyModel(modelName, collectionName, definition = {}) {
  if (mongoose.models[modelName]) {
    return mongoose.models[modelName];
  }
  const schema = new Schema(definition, {
    strict: false,
    timestamps: true,
    collection: collectionName,
    autoCreate: false,
    autoIndex: false,
  });
  return mongoose.model(modelName, schema);
}

export const CustomerDevice = registerReadOnlyModel(
  "CustomerDevice",
  "customerdevices",
  {
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    guestSessionId: String,
    expoPushToken: String,
    deviceType: String,
  },
);

export const BookingHold = registerReadOnlyModel(
  "BookingHold",
  "bookingholds",
  {
    vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle" },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    mobileNumber: String,
    customerName: String,
    vehicleName: String,
    fromDate: Date,
    toDate: Date,
    totalDays: Number,
    tripType: String,
    destination: String,
    status: String,
    amounts: Schema.Types.Mixed,
    payment: Schema.Types.Mixed,
    holdExpiresAt: Date,
  },
);

export const Offer = registerReadOnlyModel("Offer", "offers", {
  type: String,
  title: String,
  subtitle: String,
  code: String,
  offerStatus: String,
  active: Boolean,
  applicableType: String,
  applicableCategories: [String],
  discountType: String,
  discountValue: Number,
  pricingType: String,
  promotionalPrice: Number,
  analytics: Schema.Types.Mixed,
  notificationCampaign: Schema.Types.Mixed,
  expiryDate: Date,
  createdAt: Date,
});

export const OfferClaim = registerReadOnlyModel("OfferClaim", "offerclaims", {
  offerId: { type: Schema.Types.ObjectId, ref: "Offer" },
  customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
  customerMobile: String,
  couponCode: String,
  vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle" },
  status: String,
  claimedAt: Date,
  redeemedAt: Date,
  bookingId: { type: Schema.Types.ObjectId, ref: "Booking" },
});

export const Review = registerReadOnlyModel("Review", "reviews", {
  userId: { type: Schema.Types.ObjectId, ref: "Customer" },
  carId: String,
  rating: Number,
  text: String,
  bookingId: { type: Schema.Types.ObjectId, ref: "Booking" },
  placeVisited: String,
});

export const Referral = registerReadOnlyModel("Referral", "referrals", {
  referrerId: { type: Schema.Types.ObjectId, ref: "Customer" },
  referredId: { type: Schema.Types.ObjectId, ref: "Customer" },
  referredMobile: String,
  status: String,
  commissionAmount: Number,
});

export const SawariCashTransaction = registerReadOnlyModel(
  "SawariCashTransaction",
  "sawaricash_transactions",
  {
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    mobileNumber: String,
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking" },
    amount: Number,
    transactionType: String,
    reason: String,
    status: String,
  },
);

export const SecurityEvent = registerReadOnlyModel(
  "SecurityEvent",
  "securityevents",
  {
    eventId: String,
    eventType: String,
    severity: String,
    source: String,
    category: String,
    outcome: String,
    userId: String,
    actorId: String,
    actorPhone: String,
    ipAddress: String,
    ipAddressHash: String,
    deviceIdentifierHash: String,
    riskScore: Number,
    status: String,
    summary: String,
  },
);

export const SecurityIncident = registerReadOnlyModel(
  "SecurityIncident",
  "securityincidents",
  {
    incidentId: String,
    title: String,
    incidentType: String,
    severity: String,
    status: String,
    confidenceScore: Number,
    affectedAccounts: [String],
    evidenceSummary: String,
    lastObservedAt: Date,
  },
);

export const OtpAudit = registerReadOnlyModel("OtpAudit", "otpaudits", {
  phoneHash: String,
  action: String,
  ipAddress: String,
  deviceId: String,
  metadata: Schema.Types.Mixed,
});

export const CustomerAppLead = registerReadOnlyModel(
  "CustomerAppLead",
  "customerappleads",
  {
    mobileNumber: String,
    customerName: String,
    vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle" },
    vehicleName: String,
    fromDate: Date,
    toDate: Date,
    totalAmount: Number,
    lastPageVisited: String,
    status: String,
    whatsappSent: Boolean,
  },
);

export const NotificationCampaign = registerReadOnlyModel(
  "NotificationCampaign",
  "notificationcampaigns",
  {
    title: String,
    body: String,
    target: String,
    targetAudience: String,
    targetOrigins: [String],
    matchedCustomerCount: Number,
    offerId: { type: Schema.Types.ObjectId, ref: "Offer" },
    vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle" },
    promoCode: String,
    stats: Schema.Types.Mixed,
    approvalStatus: String,
  },
);

export const AppNotification = registerReadOnlyModel(
  "AppNotification",
  "notifications",
  {
    target: String,
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    title: String,
    body: String,
    isRead: Boolean,
    readBy: [{ type: Schema.Types.ObjectId, ref: "Customer" }],
  },
);
