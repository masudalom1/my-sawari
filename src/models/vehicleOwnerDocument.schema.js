import mongoose from "mongoose";

export const OWNER_DOCUMENT_TYPES = ["aadhaar_front", "aadhaar_back", "pan", "bank", "other"];
export default new mongoose.Schema({
  documentType: { type: String, enum: OWNER_DOCUMENT_TYPES, required: true },
  documentName: { type: String, required: true, trim: true, maxlength: 100 },
  fileName: { type: String, required: true, maxlength: 180 },
  storageKey: { type: String, required: true },
  mimeType: { type: String, enum: ["image/webp", "application/pdf"], required: true },
  fileSize: { type: Number, required: true, min: 1, max: 5 * 1024 * 1024 },
  sha256: { type: String, required: true },
  uploadedAt: { type: Date, required: true },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  consent: { version: { type: String, required: true }, recordedAt: { type: Date, required: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true } },
}, { timestamps: true });
