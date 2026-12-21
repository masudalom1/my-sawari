import mongoose from "mongoose";

const dateKey = { type: String, match: /^\d{4}-\d{2}-\d{2}$/ };
const dates = { type: [dateKey], default: [], validate: value => value.length <= 31 && new Set(value).size === value.length };
export default new mongoose.Schema({
  version: { type: Number, enum: [1], required: true },
  onboardingDate: { ...dateKey, required: true },
  maintenanceDates: dates, deductibleMaintenanceDates: dates,
  refreshedAt: { type: Date, required: true }, refreshedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  refreshSource: { type: String, enum: ["AUTHORIZED_ACTION", "SCHEDULER"], required: true },
}, { _id: false, versionKey: false, strict: "throw" });
