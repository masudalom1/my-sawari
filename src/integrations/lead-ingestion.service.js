import VercelLead from "../models/vercelLead.model.js";
import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import LeadEvent from "../models/leadIntegrationEvent.model.js";
import { LEAD_EVENT_INDEXES } from "./event-indexes.js";
import { LEAD_PROVIDERS } from "./config.js";
import { providerEventId } from "./payload.js";
import ApiError from "../utils/ApiError.js";
import { CLOSED_LEAD_STATUSES } from "../../shared/leadManagement.mjs";
import { phoneForms, customerRecord, customerRecords, contactDates, customerHistory, lockCustomers, incomingContactAt } from "../services/leadContacts.service.js";
import { boundedText, leadManagementScope, validateLeadInput, leadAccess, canSeeLead } from "../services/leadManagement.service.js";

import { conversationStoreReady } from "./conversation-store.js";
import { recordIncomingMessage, announceIncoming, linkReviewedMessage } from "../services/leadConversation.service.js";
import { recordActivity, providerName } from "../services/leadActivity.service.js";

const receipt = lead => ({ _id: lead._id, id: String(lead._id), leadId: lead.leadId, __v: lead.__v, version: lead.__v ?? 0 });
const receiptIndexes = VercelLead.schema.indexes().filter(([, options]) => options.name === "unique_external_lead")
  .map(([key, options]) => ({ key, ...options }));
const indexesMatch = (actual, expected) => expected.length > 0 && expected.every(required => actual.some(index =>
  index.name === required.name && JSON.stringify(index.key) === JSON.stringify(required.key) &&
  (index.unique === true) === (required.unique === true) &&
  isDeepStrictEqual(index.partialFilterExpression, required.partialFilterExpression)));
export async function receiptIndexReady() {
  try { return indexesMatch(await VercelLead.collection.indexes(), receiptIndexes); }
  catch (error) { if (error.code === 26) return false; throw error; }
}

// Shared by authenticated API ingestion and authenticated provider callbacks.
// A provider replay never rewrites business fields, assignments or archive state.
export async function ingestLead(input, user, { acknowledgeArchived = false } = {}) {
  await leadManagementScope(user);
  const externalLeadId = boundedText(input?.externalLeadId, "externalLeadId", 150, true);
  if (!input?.source) throw new ApiError(400, "An ingestion source is required.");
  if (input.missedCall !== undefined && input.missedCall !== null && typeof input.missedCall !== "boolean") throw new ApiError(400, "missedCall must be true, false or null.");
  const fields = await validateLeadInput(input, { scope: user, ingestion: true });
  if (!await receiptIndexReady()) throw new ApiError(503, "Lead ingestion is awaiting the lead index deployment.");
  const key = { company: user._id, source: fields.source, externalLeadId };
  const readReplay = async () => {
    const lead = await VercelLead.findOne(key).select("leadId __v leadOwner isDeleted").lean();
    if (!lead) return null;
    if (lead.isDeleted && acknowledgeArchived) return { replayed: true, ignored: true, reason: "archived" };
    if (lead.isDeleted || !canSeeLead(await leadAccess(user), lead)) throw new ApiError(404, "Lead not found.");
    return { replayed: true, data: receipt(lead) };
  };
  const existing = await readReplay();
  if (existing) return existing;
  try {
    const lead = await mongoose.connection.transaction(async session => {
      await lockCustomers([fields.mobileNumber], user.businessName, session);
      const { company } = await leadManagementScope(user);
      const known = await customerHistory(fields.mobileNumber, { businessName: user.businessName, company, session });
      const [created] = await VercelLead.create([{ ...fields, ...key, ...contactDates({ ...known, at: fields.leadDate }), createdBy: user._id, updatedBy: user._id, lastActivityAt: fields.leadDate, lastIncomingContactAt: incomingContactAt(fields.leadDate),
      missedCalls: input.missedCall === true ? 1 : 0,
      ...(input.missedCall === true && !CLOSED_LEAD_STATUSES.includes(fields.status) ? { needsCallAgain: true } : {}),
      notes: [{ type: "system", message: `Lead received through ${fields.source}.`, missedCall: input.missedCall === true, addedBy: user._id }] }], { session });
      await recordActivity([{ businessName: user.businessName, lead: created._id, category: "lead", type: "lead.created", actor: user._id, actorName: providerName(fields.source), source: fields.source, at: new Date() }], { session });
      return created;
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    return { replayed: false, data: receipt(lead) };
  } catch (error) {
    if (error.code !== 11000) throw error;
    const replay = await readReplay();
    if (!replay) throw error;
    return replay;
  }
}

export async function leadEventIndexesReady() {
  try {
    // Names alone do not establish idempotency: reject drifted definitions too.
    return await receiptIndexReady() && indexesMatch(await LeadEvent.collection.indexes(), LEAD_EVENT_INDEXES);
  } catch (error) { if (error.code === 26) return false; throw error; }
}

const messageKey = id => typeof id === "string" && id.startsWith("wamid.")
  ? createHash("sha256").update(id).digest("hex") : null;
const eventReceipt = event => ({ replayed: true, review: event.status === "needs_review", leadId: event.lead });
const activeEnquiry = scope => ({ ...scope, status: { $nin: CLOSED_LEAD_STATUSES }, isBookingCreated: { $ne: true }, bookingId: null });
const MATCH_FIELDS = { _id: 1, __v: 1, lastActivityAt: 1, lastContactedDate: 1, status: 1, fromDate: 1, toDate: 1, newLeadAt: 1 };
// Mongoose applies the phone setter to query operands too, collapsing every
// variant back to E.164. Literal collection reads preserve existing stored forms;
// callers still supply the same business, active-lead and assignment restrictions.
const findEnquiries = (filter, session, limit = 21) => VercelLead.collection.find(filter, { session, projection: MATCH_FIELDS }).limit(limit).toArray();

// Numbers a bulk import must not act on again: this provider already recorded the
// customer, or their only leads are closed, booked or archived (never reopened).
export async function settledPhones(phones, provider, user, session = null) {
  const scope = await leadManagementScope(user), byForm = new Map(phones.flatMap(phone => phoneForms(phone).map(form => [form, phone])));
  const own = { company: scope.company, mobileNumber: { $in: [...byForm.keys()] } };
  const read = async (model, field, filter) => (model === VercelLead
    ? await model.collection.distinct(field, filter, { session })
    : await model.distinct(field, filter).session(session)).map(value => byForm.get(value));
  // Sequential: MongoDB does not support parallel reads within a transaction.
  const recorded = await read(LeadEvent, "phoneNumber", { kind: "event", businessName: user.businessName, provider, phoneNumber: { $in: phones } });
  const imported = await read(VercelLead, "mobileNumber", { ...own, source: LEAD_PROVIDERS[provider].source, externalLeadId: { $type: "string" } });
  const known = await read(VercelLead, "mobileNumber", own);
  const active = new Set(await read(VercelLead, "mobileNumber", { ...activeEnquiry(scope), mobileNumber: own.mobileNumber }));
  return new Set([...recorded, ...imported, ...known.filter(phone => !active.has(phone))]);
}

// The customer's record this message belongs to, or several to review. Only
// records still being worked on can compete for a message.
async function matchMessage(event, user, scope, session, leads) {
  const active = { ...activeEnquiry(scope), _id: { $in: customerRecords(leads).map(lead => lead._id) } };
  // A reply references a message, not a conversation. Resolve it through our
  // ledger rather than treating Meta context.id as a conversation identifier.
  const identities = [];
  if (event.conversationId) identities.push({ provider: event.provider, conversationId: event.conversationId });
  if (messageKey(event.replyToMessageId)) identities.push({ canonicalMessageKey: messageKey(event.replyToMessageId) });
  if (identities.length) {
    const linkedIds = await LeadEvent.distinct("lead", { businessName: user.businessName, kind: "event", lead: { $ne: null }, $or: identities }).session(session);
    const linked = await findEnquiries({ $and: [active, { _id: { $in: linkedIds } }] }, session, 2);
    if (linked.length) return linked;
  }
  const open = await findEnquiries(active, session);
  if (!event.conversationId || open.length < 2) return open;
  // Records already tied to another thread on this provider are less likely.
  const known = new Set((await LeadEvent.distinct("lead", { businessName: user.businessName, kind: "event", provider: event.provider,
    phoneNumber: event.phoneNumber, lead: { $ne: null }, conversationId: { $type: "string" } }).session(session)).map(String));
  const rest = open.filter(lead => !known.has(String(lead._id)));
  return rest.length ? rest : open;
}

// The audit entries of one provider contact, saved in its own transaction.
const contactActivities = (event, lead, created, user, conversation = null) => {
  const common = { businessName: user.businessName, lead: lead._id, conversation, actorName: providerName(event.provider), source: event.provider, at: new Date(Math.min(Date.parse(event.eventTimestamp), Date.now())) };
  return [...(created ? [{ ...common, category: "lead", type: "lead.created" }] : []), event.eventType === "incoming_message"
    ? { ...common, category: "message", type: "message.received", detail: event.message?.slice(0, 160) || null }
    : { ...common, category: "message", type: event.isMissedCall ? "call.missed" : "call.received" }];
};

async function appendEventToLead(lead, event, user, session, dates) {
  const when = new Date(event.lastActivityAt || event.eventTimestamp);
  const set = { ...dates, updatedBy: user._id, lastActivityAt: new Date(Math.max(lead.lastActivityAt?.getTime() || 0, when.getTime())) };
  if (event.contactMade) set.lastContactedDate = new Date(Math.max(lead.lastContactedDate?.getTime() || 0, when.getTime()));
  // Delayed call logs remain historical activity. They must not undo a more
  // recent successful contact or re-arm its resolved callback reminder.
  if (event.isMissedCall === true && (!lead.lastContactedDate || when > lead.lastContactedDate)) { set.missedCall = true; set.needsCallAgain = true; }
  // All customer, assignment, rental, source, status and strategy fields stay
  // untouched on existing leads. The separate ledger records every source.
  const result = await VercelLead.updateOne({ _id: lead._id, __v: lead.__v }, {
    $set: set,
    // A late or repeated delivery of an older contact never moves the lead back.
    $max: { lastIncomingContactAt: incomingContactAt(when) },
    ...(event.isMissedCall === true ? { $inc: { missedCalls: 1 } } : {}),
  }, { session });
  if (result.matchedCount !== 1) throw new ApiError(503, "Lead changed during ingestion. Retry later.");
}

// Provider ingestion uses the existing MongoDB transaction architecture. Event
// receipt, match/create and activity commit together with majority durability.
// One record per customer: a returning caller or sender is added to the history of
// their existing record, whatever its status. Only an unknown number creates one.
export async function ingestProviderEvent(event, user, { bulk = false, savedAt = null, scope: verifiedScope = null } = {}) {
  if (!(await leadAccess(user)).all) throw new ApiError(403, "Access to all leads is required for provider ingestion.");
  const source = LEAD_PROVIDERS[event?.provider]?.source;
  if (!source || !["incoming_call", "incoming_message"].includes(event.eventType)) throw new ApiError(400, "Unsupported provider event.");
  const externalEventId = providerEventId(event.externalEventId);
  // A bulk import carries a customer's first enquiry and their latest activity.
  const latestTime = event.lastActivityAt || event.eventTimestamp;
  const fields = await validateLeadInput({ source, externalLeadId: externalEventId,
    phoneNumber: event.phoneNumber, name: event.customerName, externalContactId: event.externalContactId,
    eventTime: event.eventTimestamp, missedCall: event.isMissedCall,
    ...(event.provider === "whatsapp-business" ? { whatsapp: "Yes" } : event.provider === "wati" ? { whatsapp: "Wati" } : {}),
    ...(event.contactMade ? { lastContactedDate: latestTime } : {}),
  }, { scope: user, ingestion: true });
  // A server import verifies the indexes, business scope and saved call IDs once
  // for all its calls. The transaction below still checks each ID again.
  if (!verifiedScope && !await leadEventIndexesReady()) throw new ApiError(503, "Lead event indexes must be deployed before ingestion.");
  const scope = verifiedScope || await leadManagementScope(user);
  const key = { kind: "event", businessName: user.businessName, provider: event.provider, externalEventId };
  const prior = verifiedScope ? null : await LeadEvent.findOne(key).readConcern("majority").lean();
  if (prior) return eventReceipt(prior);
  const canonicalMessageKey = messageKey(event.whatsappMessageId);
  // Messages also join their conversation. Until that storage is deployed, leads
  // are ingested exactly as before; the migration then adds the missed text.
  const keepsThreads = event.eventType === "incoming_message" && await conversationStoreReady();
  let thread = null;
  // Retry unique-key races after the competing transaction has committed.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const result = await mongoose.connection.transaction(async session => {
        thread = null;
        const saveThread = async lead => { if (keepsThreads) thread = await recordIncomingMessage({ event, phoneNumber: fields.mobileNumber, lead, user, session }); };
        await lockCustomers([fields.mobileNumber], user.businessName, session);
        const replay = await LeadEvent.findOne(key).session(session).lean();
        if (replay) return eventReceipt(replay);
        // Decided again under the phone fence: a webhook or another import may
        // have saved this customer after the page was checked.
        if (bulk && (await settledPhones([fields.mobileNumber], event.provider, user, session)).size) return { settled: true };
        const data = { ...key, source, phoneNumber: fields.mobileNumber,
          externalContactId: fields.externalContactId, customerName: fields.customerName,
          eventType: event.eventType, eventTimestamp: fields.leadDate, message: event.message,
          callStatus: event.callStatus, callDuration: event.callDuration, isMissedCall: event.isMissedCall,
          contactMade: event.contactMade, conversationId: event.conversationId,
          whatsappMessageId: event.whatsappMessageId, replyToMessageId: event.replyToMessageId,
          ...(event.providerRecordId ? { providerRecordId: event.providerRecordId } : {}),
          createdBy: user._id };
        const aliases = [];
        if (canonicalMessageKey) aliases.push({ canonicalMessageKey });
        if (event.providerRecordId) aliases.push({ provider: event.provider, providerRecordId: event.providerRecordId });
        const aliasesFound = aliases.length ? await LeadEvent.find({ businessName: user.businessName, $or: aliases }).session(session).lean() : [];
        const primaryIds = [...new Set(aliasesFound.map(item => String(item.duplicateOf || item._id)))];
        const primary = primaryIds.length ? await LeadEvent.find({ _id: { $in: primaryIds }, businessName: user.businessName }).session(session).lean() : [];
        const canonical = primary[0];
        if (aliasesFound.some(item => item.providerRecordId && item.providerRecordId === event.providerRecordId)) delete data.providerRecordId;
        // History may arrive without a WAMID, then Meta with only a WAMID.
        // When a later Wati callback reveals both identities, conflicting
        // existing receipts require explicit review, never a silent lead merge.
        const conflictingMessage = canonical && canonicalMessageKey && canonical.canonicalMessageKey && canonical.canonicalMessageKey !== canonicalMessageKey;
        const conflictingPhone = canonical && canonical.phoneNumber !== data.phoneNumber;
        if (primary.length > 1 || conflictingMessage || conflictingPhone) {
          await LeadEvent.create([{ ...data, status: "needs_review", reviewReason: "conflicting_message_identities",
            relatedEvents: primary.map(item => item._id), candidateLeads: [...new Set(primary.filter(item => item.lead).map(item => String(item.lead)))] }], { session });
          return { replayed: false, review: true };
        }
        if (canonical) {
          // Retain the second provider receipt and its conversation identifiers,
          // without recording a second activity or touching the lead.
          if (canonicalMessageKey && !canonical.canonicalMessageKey) await LeadEvent.updateOne({ _id: canonical._id }, { $set: { canonicalMessageKey } }, { session });
          const [duplicate] = await LeadEvent.create([{ ...data, status: "duplicate", duplicateOf: canonical.duplicateOf || canonical._id, lead: canonical.lead }], { session });
          return eventReceipt(duplicate);
        }
        if (canonicalMessageKey) data.canonicalMessageKey = canonicalMessageKey;
        // An earlier authenticated receipt in vercelLeads is still idempotent.
        // This never searches or falls back to the website's leads collection.
        const priorLead = await VercelLead.findOne({ company: scope.company, source, externalLeadId: externalEventId }).select("_id isDeleted").session(session);
        if (priorLead) {
          await LeadEvent.create([{ ...data, status: "ignored", reviewReason: "legacy_receipt", lead: priorLead._id }], { session });
          return { replayed: true, leadId: priorLead._id };
        }
        const known = await customerHistory(fields.mobileNumber, { businessName: user.businessName, company: scope.company, session });
        const candidates = event.eventType === "incoming_call" ? [] : await matchMessage(event, user, scope, session, known.leads);
        if (candidates.length > 1) {
          await LeadEvent.create([{ ...data, status: "needs_review", reviewReason: "multiple_active_enquiries",
            candidateLeads: candidates.slice(0, 20).map(lead => lead._id) }], { session });
          await saveThread(null);
          // The customer did contact us: their latest enquiry moves up while a
          // manager decides. Nothing else changes, so open edits stay valid.
          const ids = new Set(candidates.map(lead => String(lead._id)));
          await VercelLead.collection.updateOne({ _id: customerRecord(known.leads.filter(lead => ids.has(String(lead._id))))._id },
            { $max: { lastIncomingContactAt: incomingContactAt(latestTime) } }, { session });
          return { replayed: false, review: true };
        }
        let lead = candidates[0] || customerRecord(known.leads), created = false;
        const dates = contactDates({ ...known, target: lead, at: fields.leadDate });
        if (!lead) {
          [lead] = await VercelLead.create([{ ...fields, ...dates,
            externalLeadId: externalEventId, company: user._id, createdBy: user._id, updatedBy: user._id, ...(savedAt ? { createdAt: savedAt } : {}),
            lastActivityAt: new Date(latestTime), lastIncomingContactAt: incomingContactAt(latestTime), missedCalls: event.isMissedCall === true ? 1 : 0,
            ...(event.isMissedCall === true ? { needsCallAgain: true } : {}) }], { session });
          created = true;
        // Imported history must not move a manual lead's last-contacted date.
        } else await appendEventToLead(lead, bulk ? { ...event, contactMade: false } : event, user, session, dates);
        await LeadEvent.create([{ ...data, status: "processed", lead: lead._id }], { session });
        await saveThread(lead._id);
        await recordActivity(contactActivities(event, lead, created, user, thread?.conversation), { session });
        return { replayed: false, created, attached: !created, leadId: lead._id };
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
      if (thread) announceIncoming(user.businessName, thread);
      return result;
    } catch (error) {
      if (error.code !== 11000 || attempt === 3) throw error;
    }
  }
}

// Bulk import: one lead per customer. Settled customers are left untouched; an
// active manual lead follows the normal matching policy, several await review.
export async function ingestNewCustomers(events, user) {
  const counts = { created: 0, attached: 0, needsReview: 0, replayed: 0, existing: 0, invalid: 0 };
  const settled = await settledPhones(events.map(event => event.phoneNumber), "wati", user);
  const pending = events.filter(event => !settled.has(event.phoneNumber));
  counts.existing = events.length - pending.length;
  // Phones are unique within a page, so a few transactions can run together.
  const worker = async () => {
    for (let event = pending.shift(); event; event = pending.shift()) {
      let result;
      try { result = await ingestProviderEvent(event, user, { bulk: true }); }
      catch (error) {
        // One unusable record must not block the customers after it.
        if (error.statusCode !== 400) throw error;
        counts.invalid++; continue;
      }
      if (result.settled) counts.existing++;
      else if (result.replayed) counts.replayed++;
      else if (result.review) counts.needsReview++;
      else if (result.created) counts.created++;
      else if (result.attached) counts.attached++;
    }
  };
  const failed = (await Promise.allSettled(Array.from({ length: 5 }, worker))).find(result => result.status === "rejected");
  return { counts, error: failed?.reason };
}

export async function resolveProviderReview(eventId, targetLeadId, user) {
  const scope = await leadManagementScope(user);
  if (!(await leadAccess(user)).all) throw new ApiError(403, "Access to all leads is required to resolve incoming activity.");
  if (!await leadEventIndexesReady()) throw new ApiError(503, "Lead event indexes must be deployed before review.");
  return mongoose.connection.transaction(async session => {
    const filter = { _id: eventId, kind: "event", businessName: user.businessName };
    const current = await LeadEvent.findOne(filter).session(session).lean();
    if (!current) throw new ApiError(404, "Incoming activity not found.");
    if (current.status !== "needs_review") return { replayed: true };
    await lockCustomers([current.phoneNumber], user.businessName, session);
    // Re-read after the phone fence. MongoDB retries concurrent resolutions.
    const event = await LeadEvent.findOne({ ...filter, status: "needs_review" }).session(session).lean();
    if (!event) return { replayed: true };
    const known = await customerHistory(event.phoneNumber, { businessName: user.businessName, company: scope.company, session, exceptEvent: event._id });
    let lead;
    if (targetLeadId) {
      [lead] = await findEnquiries({ ...activeEnquiry(scope), _id: targetLeadId, mobileNumber: { $in: phoneForms(event.phoneNumber) } }, session, 1);
      if (!lead) throw new ApiError(400, "Choose an active enquiry for this phone number in your business.");
      await appendEventToLead(lead, event, user, session, contactDates({ ...known, target: lead, at: event.eventTimestamp }));
    } else {
      const fields = await validateLeadInput({ source: event.source, phoneNumber: event.phoneNumber, name: event.customerName,
        externalContactId: event.externalContactId, eventTime: event.eventTimestamp.toISOString(), missedCall: event.isMissedCall,
        ...(event.contactMade ? { lastContactedDate: event.eventTimestamp.toISOString() } : {}),
        ...(event.provider === "wati" ? { whatsapp: "Wati" } : event.provider === "whatsapp-business" ? { whatsapp: "Yes" } : {}),
      }, { scope: user, ingestion: true });
      [lead] = await VercelLead.create([{ ...fields, ...contactDates({ ...known, at: event.eventTimestamp }), externalLeadId: event.externalEventId, company: user._id,
        createdBy: user._id, updatedBy: user._id, lastActivityAt: event.eventTimestamp, lastIncomingContactAt: incomingContactAt(event.eventTimestamp),
        missedCalls: event.isMissedCall === true ? 1 : 0, ...(event.isMissedCall === true ? { needsCallAgain: true } : {}) }], { session });
    }
    const conversation = event.eventType === "incoming_message" ? await linkReviewedMessage(event, lead._id, session) : null;
    await recordActivity(contactActivities({ ...event, eventTimestamp: event.eventTimestamp.toISOString() }, lead, !targetLeadId, user, conversation), { session });
    await LeadEvent.updateOne(filter, { $set: { status: "processed", lead: lead._id, resolvedBy: user._id, resolvedAt: new Date() } }, { session });
    const related = event.relatedEvents || [];
    if (related.length) await LeadEvent.updateMany({ businessName: user.businessName, _id: { $in: related } },
      { $set: { status: "duplicate", duplicateOf: event._id, lead: lead._id } }, { session });
    await LeadEvent.updateMany({ businessName: user.businessName, duplicateOf: { $in: [event._id, ...related] } },
      { $set: { lead: lead._id, duplicateOf: event._id } }, { session });
    return { replayed: false, leadId: String(lead._id), created: !targetLeadId };
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
}
