// Gives every stored incoming call its own lead. Until December 2026 a repeat
// call was added to the caller's open lead instead of being listed separately.
//
//   node scripts/split-repeat-calls.mjs           counts only, changes nothing
//   node scripts/split-repeat-calls.mjs --apply   creates the missing leads
//
// Existing leads are never edited or deleted. A moved call keeps its earlier lead
// as a related lead. Calls a manager linked by hand stay where they are. The new
// lead keeps the time the call was stored. Safe to repeat after an interruption.
import { fileURLToPath } from "node:url";
import path from "node:path";

export async function splitRepeatCalls(mongoose, { apply = false, onProgress = () => {} } = {}) {
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { indiaLeadTime } = await import("../shared/leadValidation.mjs");
  const counts = { calls: 0, alreadySeparate: 0, linkedByHand: 0, toSplit: 0, created: 0, skipped: 0 };
  const cursor = Event.find({ kind: "event", eventType: "incoming_call", status: "processed", lead: { $ne: null } }).sort({ eventTimestamp: 1, _id: 1 }).lean().cursor({ batchSize: 500 });
  const own = new Map((await Lead.collection.find({ externalLeadId: { $type: "string" }, source: { $in: ["knowlarity", "knowlarity_new"] } }, { projection: { externalLeadId: 1, source: 1 } }).toArray())
    .map(lead => [`${lead.source}\n${lead.externalLeadId}`, String(lead._id)]));
  const pending = [];
  for await (const event of cursor) {
    counts.calls++;
    if (own.get(`${event.source}\n${event.externalEventId}`) === String(event.lead)) counts.alreadySeparate++;
    else if (event.resolvedBy) counts.linkedByHand++;
    else { counts.toSplit++; pending.push(event); }
  }
  if (!apply) return counts;
  const split = event => mongoose.connection.transaction(async session => {
    const [earlier, current] = [await Lead.collection.findOne({ _id: event.lead }, { session }), await Event.findOne({ _id: event._id, status: "processed", lead: event.lead }).session(session).lean()];
    if (!earlier || !current || await Lead.exists({ company: event.createdBy, source: event.source, externalLeadId: event.externalEventId }).session(session)) return false;
    const missed = event.isMissedCall === true;
    const [lead] = await Lead.create([{ mobileNumber: event.phoneNumber, source: event.source, externalLeadId: event.externalEventId, externalContactId: event.externalContactId,
      customerName: event.customerName || earlier.customerName || null, leadDate: event.eventTimestamp, leadTime: indiaLeadTime(event.eventTimestamp), missedCall: event.isMissedCall, missedCalls: missed ? 1 : 0,
      ...(event.contactMade ? { lastContactedDate: event.eventTimestamp } : {}),
      // Old calls are added for the record; they do not start new call-back reminders.
      company: event.createdBy, createdBy: event.createdBy, updatedBy: event.createdBy, lastActivityAt: event.eventTimestamp, createdAt: event.createdAt }], { session });
    await Event.updateOne({ _id: event._id }, { $set: { lead: lead._id }, $addToSet: { candidateLeads: event.lead } }, { session });
    return true;
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  let next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < pending.length) { const event = pending[next++]; counts[await split(event) ? "created" : "skipped"]++; onProgress(counts); }
  }));
  return counts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("Usage: node scripts/split-repeat-calls.mjs [--apply]");
  await import("dotenv/config");
  const { default: mongoose } = await import("mongoose");
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
  const apply = args.includes("--apply");
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
    const counts = await splitRepeatCalls(mongoose, { apply, onProgress: value => { if ((value.created + value.skipped) % 100 === 0) console.log(`${value.created} created`); } });
    console.log(JSON.stringify({ mode: apply ? "applied" : "plan", ...counts }, null, 2));
  } finally { await mongoose.disconnect(); }
}
