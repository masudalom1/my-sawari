import { normalizeLeadPhone, normalizeLeadChoice, leadCalendarDays } from "../../shared/leadValidation.mjs";
import { LEAD_SALES_ROLE } from "../../shared/leadManagement.mjs";
import { VERCEL_LEADS_COLLECTION } from "../../src/models/vercelLead.indexes.js";

const TEXT_FIELDS = ["customerName", "vehicleName", "conversationSummary", "strategyForClosing", "effortsToday", "whatsappMessage", "remarksFeedback", "feedbackBy", "externalContactId"];
const CHOICE_FIELDS = ["source", "status", "priority", "objections", "nextActionItem", "reasonNotClosedToday", "reasonForDealLoss"];
const same = (left, right) => {
  // ObjectId.toJSON() equals its string form, but MongoDB reference filters
  // need the BSON type too. Legacy string IDs must actually be converted.
  if (left?._bsontype === "ObjectId" || right?._bsontype === "ObjectId") return left?._bsontype === right?._bsontype && String(left) === String(right);
  return JSON.stringify(left) === JSON.stringify(right);
};
const validDate = value => value != null && Number.isFinite(new Date(value).getTime()) ? new Date(value) : null;

export function planLeadContractDocument(record, users = new Map()) {
  const set = {}, archive = {}, unresolved = [];
  let blocked = false;
  const propose = (field, value) => {
    if (same(record[field], value)) return;
    if (Object.hasOwn(record, field)) {
      const backup = record.legacyLeadValues || {};
      if (Object.hasOwn(backup, field) && !same(backup[field], record[field])) {
        unresolved.push("archiveConflict"); blocked = true; return;
      }
      if (!Object.hasOwn(backup, field)) archive[field] = record[field];
    }
    set[field] = value;
  };
  const phoneInput = typeof record.mobileNumber === "number" && Number.isSafeInteger(record.mobileNumber) ? String(record.mobileNumber) : record.mobileNumber;
  propose("mobileNumber", normalizeLeadPhone(phoneInput));
  if (!normalizeLeadPhone(phoneInput)) unresolved.push("phoneNumber");
  // Old schemas defaulted the clock to "". Unknown/invalid clocks must remain
  // nullable, otherwise the new model rejects an unrelated save after migration.
  const time = typeof record.leadTime === "string" ? record.leadTime.trim() : "";
  propose("leadTime", /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : null);
  for (const field of CHOICE_FIELDS) propose(field, normalizeLeadChoice(field, record[field]));
  if (!normalizeLeadChoice("source", record.source)) unresolved.push("source");
  for (const field of TEXT_FIELDS) propose(field, typeof record[field] === "string" ? record[field].trim() || null : null);
  if (record.externalLeadId && record.customerName === "Unknown caller") propose("customerName", null);
  propose("vehicleType", ["car", "bike"].includes(record.vehicleType) ? record.vehicleType : null);
  if (typeof record.residents === "number" && Number.isInteger(record.residents) && record.residents >= 1) propose("residentCount", record.residents);
  const residents = normalizeLeadChoice("residents", record.residents) || normalizeLeadChoice("residents", record.residency);
  propose("residents", residents);
  propose("residency", residents?.toLowerCase() || null);
  const whatsapp = normalizeLeadChoice("whatsapp", record.whatsapp) || (record.whatsappSent === true ? "Yes" : null);
  propose("whatsapp", whatsapp);
  for (const field of ["needsCallAgain", "missedCall", "mondayLead", "longBookingLead"]) propose(field, typeof record[field] === "boolean" ? record[field] : null);
  propose("assigned", null);
  const employer = users.get(String(record.company));
  for (const field of ["leadOwner", "strategyPreparedBy"]) {
    const executive = users.get(String(record[field]));
    propose(field, employer && executive?.role === LEAD_SALES_ROLE && executive.businessName === employer.businessName ? executive._id : null);
  }
  try { propose("totalDays", leadCalendarDays(record.fromDate, record.toDate)); }
  catch { unresolved.push("rentalDates"); blocked = true; }
  if (!validDate(record.lastActivityAt)) {
    const dates = [record.lastContactedDate, record.lastFollowupDate, record.updatedAt, record.createdAt,
      ...(Array.isArray(record.notes) ? record.notes.map(note => note.createdAt) : [])].map(validDate).filter(Boolean);
    propose("lastActivityAt", dates.length ? new Date(Math.max(...dates.map(date => date.getTime()))) : null);
  }
  if (!Object.hasOwn(record, "updatedBy")) propose("updatedBy", null);
  if (record.__v !== undefined && (!Number.isSafeInteger(record.__v) || record.__v < 0)) { unresolved.push("version"); blocked = true; }
  return { set, archive, unresolved, blocked };
}

export async function migrateLeadContract(db, { apply = false } = {}) {
  const users = new Map((await db.collection("users").find({}, { projection: { businessName: 1, role: 1 } }).toArray()).map(user => [String(user._id), user]));
  const summary = { mode: apply ? "apply" : "check", scanned: 0, changes: 0, applied: 0, conflicts: 0, blocked: 0, unresolved: {} };
  for await (const record of db.collection(VERCEL_LEADS_COLLECTION).find({}).batchSize(100)) {
    summary.scanned++;
    const plan = planLeadContractDocument(record, users);
    for (const field of plan.unresolved) summary.unresolved[field] = (summary.unresolved[field] || 0) + 1;
    if (plan.blocked) { summary.blocked++; continue; }
    if (!Object.keys(plan.set).length) continue;
    summary.changes++;
    if (!apply) continue;
    // Fence the complete changed snapshot, version and timestamps; never overwrite an intervening edit.
    const filter = { _id: record._id };
    for (const field of [...Object.keys(plan.set), "__v", "updatedAt", "legacyLeadValues"]) {
      filter[field] = Object.hasOwn(record, field) ? { $eq: record[field] } : { $exists: false };
    }
    const set = { ...plan.set };
    for (const [field, value] of Object.entries(plan.archive)) set["legacyLeadValues." + field] = value;
    const result = await db.collection(VERCEL_LEADS_COLLECTION).updateOne(filter, { $set: set, $inc: { __v: 1 } });
    if (result.matchedCount) summary.applied++; else summary.conflicts++;
  }
  return summary;
}
