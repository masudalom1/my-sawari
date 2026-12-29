import VercelLead from "../models/vercelLead.model.js";
import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { indiaLeadDate } from "../../shared/leadValidation.mjs";

// Who is contacting us, and is this contact a New Lead? The event ledger is the
// permanent contact history; each customer record keeps two dates from it:
//   firstContactAt  the first incoming call or message ever; only ever moves earlier
//   newLeadAt       the contact that last made the customer a New Lead
// A third, lastIncomingContactAt, is the latest call or message on the record. It
// orders the All Leads list and never affects who is a New Lead.
// Callers hold the customer's phone fence, so simultaneous contacts are judged in turn.

// New leads store +<country><number>. Older records may hold the same number
// without the plus sign or, for Indian numbers only, without the country code.
export const phoneForms = phone => [phone, phone.slice(1), ...(/^\+91[1-9]\d{9}$/.test(phone) ? [phone.slice(3), `0${phone.slice(3)}`] : [])];

const BOOKED = "Booking confirmed", TIME_ZONE = "Asia/Kolkata";
const isEnquiry = lead => !lead.status || lead.status === "Enquiry";
const fromProvider = lead => typeof lead.externalLeadId === "string";
// Every staff action leaves a note; provider activity does not.
const staffWorked = lead => (lead.notes || []).some(note => !note.message?.startsWith("Lead received through "));
const time = value => value ? new Date(value).getTime() : NaN;
const newest = leads => leads.reduce((best, lead) => !best || time(lead.createdAt) > time(best.createdAt) ||
  time(lead.createdAt) === time(best.createdAt) && String(lead._id) > String(best._id) ? lead : best, null);
const oldest = leads => leads.reduce((best, lead) => !best || time(lead.createdAt) < time(best.createdAt) ||
  time(lead.createdAt) === time(best.createdAt) && String(lead._id) < String(best._id) ? lead : best, null);

// Until December 2026 every repeat call was saved as its own record. Those still
// exist; ones nobody has worked on stand for the customer's original record.
export function customerRecords(leads) {
  const open = leads.filter(lead => lead.isDeleted !== true);
  const worked = open.filter(lead => !fromProvider(lead) || !isEnquiry(lead) || staffWorked(lead));
  return worked.length ? worked : open.length ? [oldest(open)] : [];
}
export const customerRecord = leads => newest(customerRecords(leads));

// The booked days in India, both inclusive; null when either date is missing or invalid.
export function bookingPeriod(lead) {
  if (lead?.status !== BOOKED || !Number.isFinite(time(lead.fromDate)) || !Number.isFinite(time(lead.toDate))) return null;
  const from = indiaLeadDate(lead.fromDate), to = indiaLeadDate(lead.toDate);
  return from <= to ? { from, to } : null;
}

// A provider clock running ahead must not hold a lead at the top.
export const incomingContactAt = (at, now = Date.now()) => new Date(Math.min(time(at), now));
// The contact that created a provider's lead. A Wati contact has only a day: on the
// day it was saved that says less than the saving time, which orders it instead.
export function firstIncomingContactAt({ leadDate, leadTime }, savedAt = new Date()) {
  if (!leadDate || !leadTime && indiaLeadDate(leadDate) >= indiaLeadDate(savedAt)) return null;
  return incomingContactAt(leadDate, time(savedAt));
}

// Dates to store on the customer's record for a contact at `at`. `leads` are all
// of the customer's records, archived ones too; `firstEventAt` is their earliest
// saved call or message, not counting this one.
export function contactDates({ leads, target = null, firstEventAt = null, at }) {
  const when = time(at);
  const earlier = [time(firstEventAt), ...leads.map(lead => time(lead.firstContactAt)), ...leads.filter(fromProvider).map(lead => time(lead.leadDate || lead.createdAt))].filter(Number.isFinite);
  const known = earlier.length ? Math.min(...earlier) : null;
  const dates = { firstContactAt: new Date(known === null ? when : Math.min(known, when)), newLeadAt: target?.newLeadAt || null };
  if (known === null) {
    // Any other status means staff already dealt with this customer.
    if (leads.every(isEnquiry)) dates.newLeadAt = new Date(when);
  } else if (when < known) {
    // Imported history can reveal an earlier first contact: count that day instead.
    if (time(target?.newLeadAt) === known) dates.newLeadAt = new Date(when);
  }
  const booking = bookingPeriod(target);
  if (booking && indiaLeadDate(when) > booking.to) {
    const counted = Math.max(...leads.map(lead => time(lead.newLeadAt)).filter(Number.isFinite), -Infinity);
    if (counted === -Infinity || indiaLeadDate(counted) <= booking.to) dates.newLeadAt = new Date(when);
  }
  return dates;
}

const CONTACT_FIELDS = Object.fromEntries("status customerName fromDate toDate leadDate createdAt firstContactAt newLeadAt externalLeadId isDeleted lastActivityAt lastContactedDate __v".split(" ").map(field => [field, 1]));
CONTACT_FIELDS.notes = { $slice: 2 };
// Literal reads: the phone setter would collapse every stored form back to E.164.
export async function customerHistory(phone, { businessName, company, session = null, exceptEvent = null }) {
  const leads = await VercelLead.collection.find({ company, mobileNumber: { $in: phoneForms(phone) } }, { session, projection: CONTACT_FIELDS }).toArray();
  const first = await LeadEvent.findOne({ businessName, phoneNumber: phone, kind: "event", eventTimestamp: { $ne: null }, ...(exceptEvent ? { _id: { $ne: exceptEvent } } : {}) })
    .sort({ eventTimestamp: 1 }).select("eventTimestamp").session(session).lean();
  return { leads, firstEventAt: first?.eventTimestamp || null };
}
// Waits for any other contact from the same number to finish first.
export const lockCustomers = (phones, businessName, session) => LeadEvent.bulkWrite([...new Set(phones)].sort().map(phoneNumber => ({
  updateOne: { filter: { kind: "phone_fence", businessName, phoneNumber }, update: { $inc: { revision: 1 } }, upsert: true } })), { session });

const day = field => ({ $dateToString: { format: "%Y-%m-%d", date: field, timezone: TIME_ZONE } });
// Records that count as New Leads in the given range. A confirmed booking hides
// its customer for the booked days, also when it was confirmed after the contact.
export const newLeadCondition = range => ({ newLeadAt: { $type: "date", ...range }, $or: [
  { status: { $ne: BOOKED } }, { fromDate: null }, { toDate: null },
  { $expr: { $or: [{ $lt: [day("$newLeadAt"), day("$fromDate")] }, { $gt: [day("$newLeadAt"), day("$toDate")] }] } },
] });
