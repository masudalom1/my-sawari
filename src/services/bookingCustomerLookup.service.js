import mongoose from "mongoose";
import Customer from "../models/customer.model.js";
import Booking from "../models/booking.model.js";
import Lead from "../models/lead.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { normalizeMobileNumber } from "./membershipLookup.js";

const LIMIT = 10, QUERY_TIMEOUT = 1500;
const text = value => typeof value === "string" ? value.trim() : "";
export function bookingCustomerDigits(value) {
  if (typeof value !== "string" || value.length > 32 || !/^\+?[\d\s()-]+$/.test(value.trim())) return "";
  const complete = normalizeMobileNumber(value);
  if (complete) return complete;
  let digits = value.replace(/\D/g, "");
  if (value.trim().startsWith("+91")) digits = digits.slice(2);
  return /^\d{3,10}$/.test(digits) ? digits : "";
}
export function parseBookingCustomerSearch(query) {
  if (Object.keys(query).some(key => key !== "mobile")) throw new ApiError(400, "Unsupported customer search parameter.");
  const digits = bookingCustomerDigits(query.mobile);
  if (!digits) throw new ApiError(400, "Enter at least 3 and at most 10 mobile digits, optionally prefixed with +91.");
  return digits;
}
const phonePattern = (digits, exact = false) => new RegExp(`${exact ? "^(?:(?:\\+?91|0)[\\s()-]*)?" : ""}${digits.split("").join("[\\s()-]*")}${exact ? "$" : ""}`);
const normalizedPhone = () => {
  let digits = "$mobileNumber";
  for (const find of ["+", " ", "-", "(", ")", "\t", "\n", "\r"]) digits = { $replaceAll: { input: digits, find, replacement: "" } };
  return { $let: { vars: { digits }, in: { $switch: { branches: [
    { case: { $and: [{ $eq: [{ $strLenCP: "$$digits" }, 12] }, { $eq: [{ $substrCP: ["$$digits", 0, 2] }, "91"] }] }, then: { $substrCP: ["$$digits", 2, 10] } },
    { case: { $and: [{ $eq: [{ $strLenCP: "$$digits" }, 11] }, { $eq: [{ $substrCP: ["$$digits", 0, 1] }, "0"] }] }, then: { $substrCP: ["$$digits", 1, 10] } },
  ], default: "$$digits" } } } };
};
function matchingPhone(digits) {
  return [
    { $set: { _phone: normalizedPhone() } },
    { $match: { _phone: /^\d{10}$/ } },
    { $set: { _position: { $indexOfCP: ["$_phone", digits] } } },
    { $match: { _position: { $gte: 0 } } },
    { $set: { _rank: { $cond: [{ $eq: ["$_phone", digits] }, 0, { $cond: [{ $eq: ["$_position", 0] }, 1, 2] }] } } },
    { $sort: { _rank: 1, createdAt: -1, _id: -1 } },
  ];
}
const scopeLeadLookup = (scope, customerId = null) => ({ $lookup: {
  from: Lead.collection.name, localField: "lead", foreignField: "_id", as: "_lead",
  pipeline: [{ $match: { ...scope, isDeleted: { $ne: true }, ...(customerId ? { customerId } : {}) } }, { $project: { customerId: 1 } }],
} });

export async function searchBookingCustomers(user, digits, { includeSharedCustomers = false } = {}) {
  const scope = (await fleetReadScope(user, "Booking customers")).records;
  // Global shared profiles require the existing App Users read permission.
  // Other booking creators see only identities from their fleet's snapshots.
  const [customers, bookings] = await Promise.all([
    includeSharedCustomers ? Customer.aggregate([
      { $match: { mobileNumber: phonePattern(digits) } },
      { $project: { customerName: 1, mobileNumber: 1, createdAt: 1 } },
      ...matchingPhone(digits), { $limit: LIMIT },
    ]).option({ maxTimeMS: QUERY_TIMEOUT }) : Promise.resolve([]),
    Booking.aggregate([
      { $match: { ...scope, isDeleted: { $ne: true }, mobileNumber: phonePattern(digits) } },
      { $project: { customerName: 1, mobileNumber: 1, lead: 1, createdAt: 1 } },
      ...matchingPhone(digits),
      scopeLeadLookup(scope),
      { $set: { _customerId: { $arrayElemAt: ["$_lead.customerId", 0] } } },
      { $group: { _id: { $ifNull: ["$_customerId", { $ifNull: ["$lead", "$_id"] }] }, row: { $first: "$$ROOT" } } },
      { $replaceWith: "$row" }, { $sort: { _rank: 1, createdAt: -1, _id: -1 } }, { $limit: LIMIT },
      { $lookup: { from: Customer.collection.name, localField: "_customerId", foreignField: "_id", as: "_customer", pipeline: [{ $project: { customerName: 1, mobileNumber: 1 } }] } },
    ]).option({ maxTimeMS: QUERY_TIMEOUT }),
  ]);
  const candidates = customers.map(row => ({ ...row, source: "customer", id: String(row._id), name: text(row.customerName), mobileNumber: row._phone }));
  for (const row of bookings) {
    const master = row._customer?.[0];
    const verified = master && normalizeMobileNumber(master.mobileNumber) === row._phone;
    candidates.push({ ...row, source: verified ? "customer" : "booking", id: String(verified ? master._id : row._id),
      identity: verified ? null : String(row.lead || row._id), name: text(verified ? master.customerName : "") || text(row.customerName), mobileNumber: row._phone });
  }
  candidates.sort((a, b) => a._rank - b._rank || Number(b.source === "customer") - Number(a.source === "customer") || +new Date(b.createdAt || 0) - +new Date(a.createdAt || 0));
  const seen = new Map(), result = [];
  for (const row of candidates) {
    const key = `${row.source}:${row.identity || row.id}`;
    if (seen.has(key)) { if (!seen.get(key).name && row.name) seen.get(key).name = row.name; continue; }
    if (result.length === LIMIT) continue;
    const suggestion = { id: row.id, source: row.source, name: row.name, mobileNumber: row.mobileNumber };
    seen.set(key, suggestion); result.push(suggestion);
  }
  return result;
}

export async function bookingCustomerDetails(user, source, id, { includeIdentity = false, includeSharedCustomers = false } = {}) {
  if (!["customer", "booking"].includes(source) || typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) throw new ApiError(400, "Invalid customer selection.");
  const scope = (await fleetReadScope(user, "Booking customers")).records;
  const projection = { customerName: 1, mobileNumber: 1, alternateMobileNumber: 1, occupation: 1, lead: 1, createdAt: 1,
    ...(includeIdentity ? { aadhaarNumber: 1, drivingLicenseNumber: 1 } : {}) };
  let master = null, booking = null;
  if (source === "customer") {
    master = await Customer.findById(id).select("customerName mobileNumber").maxTimeMS(QUERY_TIMEOUT).lean();
    if (!master) throw new ApiError(404, "Customer not found.");
    const phone = normalizeMobileNumber(master.mobileNumber);
    if (!phone) throw new ApiError(409, "This customer has no usable mobile number. Enter the details manually.");
    // Use a verified ID relationship, never merge snapshots by phone alone.
    [booking] = await Booking.aggregate([
      { $match: { ...scope, isDeleted: { $ne: true }, mobileNumber: phonePattern(phone, true) } },
      { $project: projection }, { $sort: { createdAt: -1, _id: -1 } },
      scopeLeadLookup(scope, new mongoose.Types.ObjectId(id)), { $match: { "_lead.0": { $exists: true } } }, { $limit: 1 },
    ]).option({ maxTimeMS: QUERY_TIMEOUT });
    if (!includeSharedCustomers && !booking) throw new ApiError(404, "Customer not found.");
  } else {
    const selected = await Booking.findOne({ _id: id, ...scope, isDeleted: { $ne: true } }).select(projection).maxTimeMS(QUERY_TIMEOUT).lean();
    if (!selected) throw new ApiError(404, "Customer booking not found.");
    // One lead is a reliable rental relationship; unrelated bookings sharing
    // a phone are deliberately separate suggestions.
    booking = selected.lead ? await Booking.findOne({ ...scope, lead: selected.lead, isDeleted: { $ne: true } }).select(projection).sort({ createdAt: -1, _id: -1 }).maxTimeMS(QUERY_TIMEOUT).lean() : selected;
    const linked = selected.lead && await Lead.findOne({ _id: selected.lead, ...scope, isDeleted: { $ne: true } }).select("customerId").lean();
    if (linked?.customerId) {
      const found = await Customer.findById(linked.customerId).select("customerName mobileNumber").lean();
      if (found && normalizeMobileNumber(found.mobileNumber) === normalizeMobileNumber(booking.mobileNumber)) master = found;
    }
  }
  const mobileNumber = normalizeMobileNumber(master?.mobileNumber || booking?.mobileNumber);
  if (!mobileNumber) throw new ApiError(409, "This customer has no usable mobile number. Enter the details manually.");
  return { customerId: master ? String(master._id) : null, customerName: text(master?.customerName) || text(booking?.customerName), mobileNumber,
    alternateMobileNumber: text(booking?.alternateMobileNumber), occupation: text(booking?.occupation),
    ...(includeIdentity ? { aadhaarNumber: text(booking?.aadhaarNumber), drivingLicenseNumber: text(booking?.drivingLicenseNumber) } : {}) };
}

// Optional booking extension: a deliberate Customer selection must never be
// silently replaced by another customer's phone-matched enquiry.
export async function resolveBookingCustomerSelection(user, id, mobileNumber, { includeSharedCustomers = false, session = null } = {}) {
  if (id == null) return null;
  if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) throw new ApiError(400, "Invalid selected customer ID.");
  const customer = await Customer.findById(id).select("_id mobileNumber").session(session).lean();
  if (!customer) throw new ApiError(404, "Selected customer not found.");
  if (!includeSharedCustomers) {
    const scope = (await fleetReadScope(user, "Booking customers", session)).records;
    if (!await Lead.exists({ ...scope, customerId: customer._id, isDeleted: { $ne: true } }).session(session)) throw new ApiError(404, "Selected customer not found.");
  }
  if (!normalizeMobileNumber(mobileNumber) || normalizeMobileNumber(customer.mobileNumber) !== normalizeMobileNumber(mobileNumber)) throw new ApiError(409, "The selected customer no longer matches this mobile number. Search again or enter a new customer manually.");
  return customer;
}
