import { fileURLToPath } from "node:url";
import path from "node:path";

export async function backfillNewLeads(mongoose, { apply = false } = {}) {
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: User } = await import("../src/models/user.model.js");
  const { contactDates, customerHistory, customerRecord, lockCustomers, firstIncomingContactAt, incomingContactAt } = await import("../src/services/leadContacts.service.js");
  const { normalizeLeadPhone } = await import("../shared/leadValidation.mjs");
  const counts = { customers: 0, updated: 0, unchanged: 0, noContact: 0, contactTimes: 0 };
  const business = new Map((await User.find({ _id: { $in: await Lead.distinct("company") } }).select("businessName").lean()).map(user => [String(user._id), user.businessName]));
  const companies = new Map();
  for (const name of new Set(business.values())) if (name?.trim()) companies.set(name, await User.distinct("_id", { businessName: name }));

  const one = (businessName, phone, session = null) => (async () => {
    const company = { $in: companies.get(businessName) };
    if (session) await lockCustomers([phone], businessName, session);
    const { leads } = await customerHistory(phone, { businessName, company, session });
    const target = customerRecord(leads);
    if (!target) return "noContact";
    const events = await Event.find({ businessName, phoneNumber: phone, kind: "event", eventTimestamp: { $ne: null } }).select("eventTimestamp").session(session).lean();
    // Leads a provider created without a saved event are contacts too.
    const contacts = [...events.map(event => event.eventTimestamp), ...leads.filter(lead => typeof lead.externalLeadId === "string" && lead.leadDate).map(lead => lead.leadDate)]
      .map(value => new Date(value)).sort((a, b) => a - b);
    if (!contacts.length) return "noContact";
    // Replays the history in order. The first contact made them a New Lead; their
    // status then is unknown, so today's status does not count against it.
    const state = { ...target, firstContactAt: contacts[0], newLeadAt: contacts[0] };
    for (const at of contacts.slice(1)) Object.assign(state, contactDates({ leads: [state], target: state, firstEventAt: contacts[0], at }));
    // Dates already recorded live are never moved back.
    const newLeadAt = new Date(Math.max(state.newLeadAt, target.newLeadAt || 0)), firstContactAt = new Date(Math.min(state.firstContactAt, target.firstContactAt || Infinity));
    if (target.newLeadAt?.getTime() === newLeadAt.getTime() && target.firstContactAt?.getTime() === firstContactAt.getTime()) return "unchanged";
    if (session) await Lead.collection.updateOne({ _id: target._id }, { $set: { firstContactAt, newLeadAt } }, { session });
    return "updated";
  })();

  const seen = new Set();
  for await (const lead of Lead.collection.find({}, { projection: { mobileNumber: 1, company: 1 } }).batchSize(1000)) {
    const businessName = business.get(String(lead.company)), phone = normalizeLeadPhone(String(lead.mobileNumber ?? "")), key = `${businessName}\n${phone}`;
    if (!companies.has(businessName) || !phone || seen.has(key)) continue;
    seen.add(key); counts.customers++;
    counts[await (apply ? mongoose.connection.transaction(session => one(businessName, phone, session)) : one(businessName, phone))]++;
  }
  // The latest saved contact of every lead, for the order of All Leads. $max keeps
  // a newer contact that arrives meanwhile.
  const latest = new Map((await Event.aggregate([{ $match: { kind: "event", lead: { $ne: null }, status: "processed", eventTimestamp: { $ne: null } } },
    { $group: { _id: "$lead", at: { $max: "$eventTimestamp" } } }]).allowDiskUse(true)).map(row => [String(row._id), row.at]));
  let writes = [];
  const save = async () => { if (apply && writes.length) await Lead.collection.bulkWrite(writes, { ordered: false }); writes = []; };
  for await (const lead of Lead.collection.find({}, { projection: { leadDate: 1, leadTime: 1, createdAt: 1, externalLeadId: 1, lastIncomingContactAt: 1 } }).batchSize(1000)) {
    const event = latest.get(String(lead._id)), created = typeof lead.externalLeadId === "string" ? firstIncomingContactAt(lead, lead.createdAt || new Date()) : null;
    const at = Math.max(event ? incomingContactAt(event) : 0, created || 0);
    if (!at || lead.lastIncomingContactAt >= at) continue;
    counts.contactTimes++;
    writes.push({ updateOne: { filter: { _id: lead._id }, update: { $max: { lastIncomingContactAt: new Date(at) } } } });
    if (writes.length === 500) await save();
  }
  await save();
  return counts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/backfill-new-leads.mjs [--apply]");
  await import("dotenv/config");
  const { default: mongoose } = await import("mongoose");
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
  const apply = args.includes("--apply");
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
    console.log(JSON.stringify({ mode: apply ? "applied" : "plan", ...await backfillNewLeads(mongoose, { apply }) }, null, 2));
  } finally { await mongoose.disconnect(); }
}
