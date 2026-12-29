import mongoose from "mongoose";
import { configureLeadContract } from "./leadContract.schema.js";
import { VERCEL_LEADS_COLLECTION, VERCEL_LEAD_INDEXES } from "./vercelLead.indexes.js";
import {
  LEAD_SOURCES, LEGACY_LEAD_SOURCES, LEAD_STATUSES, LEAD_PRIORITIES,
  LEAD_RESIDENT_OPTIONS, LEAD_WHATSAPP_OPTIONS, LEAD_LOSS_REASONS,
} from "../../shared/leadManagement.mjs";

const userId = () => ({ type: mongoose.Schema.Types.ObjectId, ref: "User", default: null });
const text = () => ({ type: String, trim: true, default: null });
const noteSchema = new mongoose.Schema({
  message: { type: String, required: true, trim: true },
  type: { type: String, enum: ["call", "whatsapp", "message", "email", "meeting", "system"], default: "call" },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  outcome: { type: String, default: "" },
  missedCall: { type: Boolean, default: false },
  nextFollowupDate: { type: Date, default: null },
  statusAfterContact: { type: String, default: "" },
  assignmentChanged: { type: Boolean, default: undefined },
  leadOwnerBefore: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
  leadOwnerAfter: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
}, { timestamps: true });

// Independent schema: never import, clone, rename or write through the website's
// Lead model. No booking or Customer model points at these Fleet enquiries.
const schema = new mongoose.Schema({
  leadId: { type: String },
  leadDate: { type: Date, default: Date.now },
  leadTime: text(),
  customerName: text(),
  mobileNumber: { type: String, required: true, trim: true },
  vehicleType: { type: String, enum: ["car", "bike", null], default: null },
  vehicleName: text(),
  fromDate: { type: Date, default: null },
  toDate: { type: Date, default: null },
  totalDays: { type: Number, default: null },
  residents: { type: String, enum: [...LEAD_RESIDENT_OPTIONS, null], default: null },
  residentCount: { type: Number, min: 1, default: null },
  residency: { type: String, enum: ["local", "outsider", null], default: null },
  whatsapp: { type: String, enum: [...LEAD_WHATSAPP_OPTIONS, null], default: null },
  whatsappSent: { type: Boolean, default: null },
  whatsappSentAt: { type: Date, default: null },
  source: { type: String, enum: [...LEAD_SOURCES, ...LEGACY_LEAD_SOURCES], required: true },
  priority: { type: String, enum: [...LEAD_PRIORITIES, null], default: "medium" },
  status: { type: String, enum: [...LEAD_STATUSES, null], default: "Enquiry" },
  leadOwner: userId(),
  needsCallAgain: { type: Boolean, default: null },
  missedCall: { type: Boolean, default: null },
  missedCalls: { type: Number, min: 0, default: 0 },
  conversationSummary: text(),
  detailedConversation: [{
    message: { type: String, required: true, trim: true },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdAt: { type: Date, default: Date.now },
  }],
  notes: [noteSchema],
  lastContactedDate: { type: Date, default: null },
  lastFollowupDate: { type: Date, default: null },
  nextFollowupDate: { type: Date, default: null },
  nextActionItem: text(),
  strategyForClosing: text(),
  strategyPreparedBy: userId(),
  objections: text(),
  reasonNotClosedToday: text(),
  effortsToday: text(),
  reasonForDealLoss: { type: String, enum: [...LEAD_LOSS_REASONS, null], default: null },
  whatsappMessage: text(),
  remarksFeedback: text(),
  feedbackBy: text(),
  assigned: { type: mongoose.Schema.Types.Mixed, default: null,
    validate: { validator: value => value == null, message: "assigned is reserved until its Sheet meaning is defined; leave it null." } },
  mondayLead: { type: Boolean, default: null },
  longBookingLead: { type: Boolean, default: null },
  cabService: { type: Boolean, default: false },
  campaignName: text(),
  quotationSent: { type: Boolean, default: false },
  quotationSentAt: { type: Date, default: null },
  quotationAmount: { type: Number, min: 0, default: null },
  bookingConfirmedAt: { type: Date, default: null },
  externalLeadId: { type: String, trim: true, maxlength: 150 },
  externalContactId: { type: String, trim: true, maxlength: 150, default: null },
  lastActivityAt: { type: Date, default: null },
  // Set by the server from incoming contacts only; see leadContacts.service.js.
  firstContactAt: { type: Date, default: null },
  newLeadAt: { type: Date, default: null },
  lastIncomingContactAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  updatedBy: userId(),
  company: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  isDeleted: { type: Boolean, default: false },
  legacyLeadValues: { type: mongoose.Schema.Types.Mixed, select: false },
}, { timestamps: true, collection: VERCEL_LEADS_COLLECTION });

configureLeadContract(schema);
schema.pre("save", function () {
  if (!this.leadId) this.leadId = `LD${Date.now()}${Math.floor(1000 + Math.random() * 9000)}`;
  if (this.whatsappSent && !this.whatsappSentAt) this.whatsappSentAt = new Date();
  if (this.quotationSent && !this.quotationSentAt) this.quotationSentAt = new Date();
  if (this.status === "Booking confirmed" && !this.bookingConfirmedAt) this.bookingConfirmedAt = new Date();
});
for (const { key, ...options } of VERCEL_LEAD_INDEXES) schema.index(key, options);
const VercelLead = mongoose.models.VercelLead ||
  mongoose.model("VercelLead", schema, VERCEL_LEADS_COLLECTION);

export default VercelLead;
