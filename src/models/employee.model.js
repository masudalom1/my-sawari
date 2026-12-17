import mongoose from "mongoose";
import validator from "validator";
import { actorFields, bounded, employeeOptions, guardEmployeeModel, integer, localDate, ref, subOptions, text, uniqueItems } from "./employeeSchema.js";

const address = new mongoose.Schema({ line1: text(200), line2: text(200), city: text(100), state: text(100), postalCode: text(20), country: { ...text(2), uppercase: true, match: /^[A-Z]{2}$/ } }, subOptions);
const optionalValue = value => typeof value === "string" ? value.trim() || null : value;
const phone = (required = false) => ({ ...text(16, required), ...(!required && { set: optionalValue }), match: /^\+?[1-9]\d{7,14}$/ });
const encryptedAccount = new mongoose.Schema({
  algorithm: { type: String, enum: ["aes-256-gcm"], required: true }, keyId: text(120, true),
  iv: { type: String, required: true, validate: v => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 12 },
  authTag: { type: String, required: true, validate: v => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 16 },
  ciphertext: { type: String, required: true, maxlength: 4096, match: /^[A-Za-z0-9+/]+={0,2}$/ },
}, subOptions);
const bank = new mongoose.Schema({
  accountHolderName: text(150, true), bankName: text(150, true), ifsc: { type: String, uppercase: true, match: /^[A-Z]{4}0[A-Z0-9]{6}$/, required: true },
  accountLast4: { type: String, match: /^\d{4}$/, required: true }, encryptedAccount: { type: encryptedAccount, required: true },
}, subOptions);
const document = new mongoose.Schema({
  documentId: { type: mongoose.Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId() }, type: { ...text(50, true), match: /^[a-z][a-z0-9_]*$/ },
  storageKey: text(512, true), mimeType: { type: String, enum: ["application/pdf", "image/jpeg", "image/png", "image/webp"], required: true },
  bytes: integer(1, 5 * 1024 * 1024, false), sha256: { type: String, match: /^[a-f0-9]{64}$/ },
  uploadedAt: { type: Date, required: true }, uploadedBy: ref("User", true), expiresOn: { ...localDate(false), set: optionalValue },
  verificationStatus: { type: String, enum: ["pending", "verified", "rejected"], default: "pending" }, verifiedBy: ref("User"), verifiedAt: Date,
}, subOptions);
const schema = new mongoose.Schema({
  employeeCode: { ...text(40, true), uppercase: true, immutable: true, match: /^[A-Z0-9][A-Z0-9_-]{0,39}$/ },
  userId: { ...ref("User"), default: null, set: optionalValue }, fullName: text(150, true), searchName: { ...text(300), select: false }, profileImage: text(2048), dateOfBirth: { ...localDate(false), select: false, set: optionalValue },
  mobileNumber: phone(true), alternateMobileNumber: phone(), email: { ...text(254), lowercase: true, set: optionalValue, validate: v => !v || validator.isEmail(v) },
  currentAddress: { type: address, select: false }, permanentAddress: { type: address, select: false },
  emergencyContact: { type: new mongoose.Schema({ fullName: text(150, true), relationship: text(50, true), mobileNumber: phone(true) }, subOptions), select: false },
  joiningDate: localDate(), leavingDate: { ...localDate(false), set: optionalValue }, role: text(100, true), department: text(100, true),
  employmentType: { type: String, enum: ["full_time", "part_time", "contract", "temporary", "intern"], required: true },
  reportingManager: { ...ref("Employee"), default: null, set: optionalValue }, salaryStructure: { ...ref("EmployeeSalaryStructure"), default: null, select: false },
  bankDetails: { type: bank, select: false }, documents: { ...bounded(document, 50), select: false },
  employmentStatus: { type: String, enum: ["onboarding", "active", "on_leave", "suspended", "terminated", "resigned", "retired"], default: "onboarding", required: true },
  ...actorFields(),
}, employeeOptions("employees"));
schema.pre("validate", function () {
  if ((this.isNew || this.isModified("fullName")) && typeof this.fullName === "string") this.searchName = this.fullName.normalize("NFKC").toUpperCase();
  if (this.dateOfBirth && this.dateOfBirth >= this.joiningDate) this.invalidate("dateOfBirth", "Birth date must precede joining date");
  if (this.leavingDate && this.leavingDate < this.joiningDate) this.invalidate("leavingDate", "Leaving date cannot precede joining date");
  if (["terminated", "resigned", "retired"].includes(this.employmentStatus) && !this.leavingDate) this.invalidate("leavingDate", "An exit date is required");
  if (String(this.reportingManager) === String(this._id)) this.invalidate("reportingManager", "An employee cannot report to themselves");
  uniqueItems(this, "documents", (this.documents || []).map(item => item.documentId));
  for (const item of this.documents || []) if (item.verificationStatus === "verified" && (!item.verifiedBy || !item.verifiedAt)) this.invalidate("documents", "Verified documents need an actor and timestamp");
});
guardEmployeeModel(schema, "employees");
export default mongoose.models.Employee || mongoose.model("Employee", schema);
