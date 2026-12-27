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
import { boundedText, leadManagementScope, validateLeadInput, canManageBusinessLeads } from "../services/leadManagement.service.js";

const receipt = lead => ({ _id: lead._id, id: String(lead._id), leadId: lead.leadId, __v: lead.__v, version: lead.__v ?? 0 });
const receiptIndexes = VercelLead.schema.indexes().filter(([, options]) => options.name === "unique_external_lead")
  .map(([key, options]) => ({ key, ...options }));
const indexesMatch = (actual, expected) => expected.length > 0 && expected.every(required => actual.some(index =>
  index.name === required.name && JSON.stringify(index.key) === JSON.stringify(required.key) &&
  (index.unique === true) === (required.unique === true) &&
  isDeepStrictEqual(index.partialFilterExpression, required.partialFilterExpression)));
async function receiptIndexReady() {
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
    if (lead.isDeleted || !canManageBusinessLeads(user) && String(lead.leadOwner || "") !== String(user._id)) throw new ApiError(404, "Lead not found.");
    return { replayed: true, data: receipt(lead) };
  };
  const existing = await readReplay();
  if (existing) return existing;
  try {
    const lead = await VercelLead.create({ ...fields, ...key, createdBy: user._id, updatedBy: user._id, lastActivityAt: fields.leadDate,
      missedCalls: input.missedCall === true ? 1 : 0,
      ...(input.missedCall === true && !CLOSED_LEAD_STATUSES.includes(fields.status) ? { needsCallAgain: true } : {}),
      notes: [{ type: "system", message: `Lead received through ${fields.source}.`, missedCall: input.missedCall === true, addedBy: user._id }] });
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
const MATCH_FIELDS = "_id __v lastActivityAt lastContactedDate";

async function matchEnquiry(event, user, scope, session) {
  const active = { ...activeEnquiry(scope), mobileNumber: event.phoneNumber };
  // A reply references a message, not a conversation. Resolve it through our
  // ledger rather than treating Meta context.id as a conversation identifier.
  const identities = [];
  if (event.conversationId) identities.push({ provider: event.provider, conversationId: event.conversationId });
  if (messageKey(event.replyToMessageId)) identities.push({ canonicalMessageKey: messageKey(event.replyToMessageId) });
  if (identities.length) {
    const linkedIds = await LeadEvent.distinct("lead", { businessName: user.businessName, kind: "event", lead: { $ne: null }, $or: identities }).session(session);
    const linked = await VercelLead.find({ ...active, _id: { $in: linkedIds } }).select(MATCH_FIELDS).limit(2).session(session);
    if (linked.length) return { candidates: linked };
  }
  if (!event.conversationId) return { candidates: await VercelLead.find(active).select(MATCH_FIELDS).limit(21).session(session) };
  const known = await LeadEvent.distinct("lead", { businessName: user.businessName, kind: "event", provider: event.provider,
    phoneNumber: event.phoneNumber, lead: { $ne: null }, conversationId: { $type: "string" } }).session(session);
  // A different known thread on this provider denotes an independent enquiry.
  return { candidates: await VercelLead.find({ ...active, _id: { $nin: known } }).select(MATCH_FIELDS).limit(21).session(session) };
}

async function appendEventToLead(lead, event, user, session) {
  const when = new Date(event.eventTimestamp);
  const set = { updatedBy: user._id, lastActivityAt: new Date(Math.max(lead.lastActivityAt?.getTime() || 0, when.getTime())) };
  if (event.contactMade) set.lastContactedDate = new Date(Math.max(lead.lastContactedDate?.getTime() || 0, when.getTime()));
  // Delayed call logs remain historical activity. They must not undo a more
  // recent successful contact or re-arm its resolved callback reminder.
  if (event.isMissedCall === true && (!lead.lastContactedDate || when > lead.lastContactedDate)) { set.missedCall = true; set.needsCallAgain = true; }
  // All customer, assignment, rental, source, status and strategy fields stay
  // untouched on existing leads. The separate ledger records every source.
  const result = await VercelLead.updateOne({ _id: lead._id, __v: lead.__v }, {
    $set: set,
    ...(event.isMissedCall === true ? { $inc: { missedCalls: 1 } } : {}),
  }, { session });
  if (result.matchedCount !== 1) throw new ApiError(503, "Lead changed during ingestion. Retry later.");
}

// Provider ingestion uses the existing MongoDB transaction architecture. Event
// receipt, match/create and activity commit together with majority durability.
export async function ingestProviderEvent(event, user) {
  if (!canManageBusinessLeads(user)) throw new ApiError(403, "A lead manager is required for provider ingestion.");
  const source = LEAD_PROVIDERS[event?.provider]?.source;
  if (!source || !["incoming_call", "incoming_message"].includes(event.eventType)) throw new ApiError(400, "Unsupported provider event.");
  const externalEventId = providerEventId(event.externalEventId);
  const fields = await validateLeadInput({ source, externalLeadId: externalEventId,
    phoneNumber: event.phoneNumber, name: event.customerName, externalContactId: event.externalContactId,
    eventTime: event.eventTimestamp, missedCall: event.isMissedCall,
    ...(event.provider === "whatsapp-business" ? { whatsapp: "Yes" } : event.provider === "wati" ? { whatsapp: "Wati" } : {}),
    ...(event.contactMade ? { lastContactedDate: event.eventTimestamp } : {}),
  }, { scope: user, ingestion: true });
  if (!await leadEventIndexesReady()) throw new ApiError(503, "Lead event indexes must be deployed before ingestion.");
  const scope = await leadManagementScope(user);
  const key = { kind: "event", businessName: user.businessName, provider: event.provider, externalEventId };
  const prior = await LeadEvent.findOne(key).readConcern("majority").lean();
  if (prior) return eventReceipt(prior);
  const canonicalMessageKey = messageKey(event.whatsappMessageId);
  // Retry unique-key races after the competing transaction has committed.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await mongoose.connection.transaction(async session => {
        await LeadEvent.updateOne({ kind: "phone_fence", businessName: user.businessName, phoneNumber: fields.mobileNumber },
          { $inc: { revision: 1 } }, { upsert: true, session });
        const replay = await LeadEvent.findOne(key).session(session).lean();
        if (replay) return eventReceipt(replay);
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
        const { candidates } = await matchEnquiry(event, user, scope, session);
        if (candidates.length > 1) {
          await LeadEvent.create([{ ...data, status: "needs_review", reviewReason: "multiple_active_enquiries",
            candidateLeads: candidates.slice(0, 20).map(lead => lead._id) }], { session });
          return { replayed: false, review: true };
        }
        let lead = candidates[0], created = false;
        if (!lead) {
          [lead] = await VercelLead.create([{ ...fields, externalLeadId: externalEventId, company: user._id, createdBy: user._id, updatedBy: user._id,
            lastActivityAt: fields.leadDate, missedCalls: event.isMissedCall === true ? 1 : 0,
            ...(event.isMissedCall === true ? { needsCallAgain: true } : {}) }], { session });
          created = true;
        } else await appendEventToLead(lead, event, user, session);
        await LeadEvent.create([{ ...data, status: "processed", lead: lead._id }], { session });
        return { replayed: false, created, attached: !created, leadId: lead._id };
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
    } catch (error) {
      if (error.code !== 11000 || attempt === 3) throw error;
    }
  }
}

export async function resolveProviderReview(eventId, targetLeadId, user) {
  const scope = await leadManagementScope(user);
  if (!canManageBusinessLeads(user)) throw new ApiError(403, "Only lead managers can resolve incoming activity.");
  if (!await leadEventIndexesReady()) throw new ApiError(503, "Lead event indexes must be deployed before review.");
  return mongoose.connection.transaction(async session => {
    const filter = { _id: eventId, kind: "event", businessName: user.businessName };
    const current = await LeadEvent.findOne(filter).session(session).lean();
    if (!current) throw new ApiError(404, "Incoming activity not found.");
    if (current.status !== "needs_review") return { replayed: true };
    await LeadEvent.updateOne({ kind: "phone_fence", businessName: user.businessName, phoneNumber: current.phoneNumber },
      { $inc: { revision: 1 } }, { upsert: true, session });
    // Re-read after the phone fence. MongoDB retries concurrent resolutions.
    const event = await LeadEvent.findOne({ ...filter, status: "needs_review" }).session(session).lean();
    if (!event) return { replayed: true };
    let lead;
    if (targetLeadId) {
      lead = await VercelLead.findOne({ ...activeEnquiry(scope), _id: targetLeadId, mobileNumber: event.phoneNumber }).select(MATCH_FIELDS).session(session);
      if (!lead) throw new ApiError(400, "Choose an active enquiry for this phone number in your business.");
      await appendEventToLead(lead, event, user, session);
    } else {
      const fields = await validateLeadInput({ source: event.source, phoneNumber: event.phoneNumber, name: event.customerName,
        externalContactId: event.externalContactId, eventTime: event.eventTimestamp.toISOString(), missedCall: event.isMissedCall,
        ...(event.contactMade ? { lastContactedDate: event.eventTimestamp.toISOString() } : {}),
        ...(event.provider === "wati" ? { whatsapp: "Wati" } : event.provider === "whatsapp-business" ? { whatsapp: "Yes" } : {}),
      }, { scope: user, ingestion: true });
      [lead] = await VercelLead.create([{ ...fields, externalLeadId: event.externalEventId, company: user._id,
        createdBy: user._id, updatedBy: user._id, lastActivityAt: event.eventTimestamp,
        missedCalls: event.isMissedCall === true ? 1 : 0, ...(event.isMissedCall === true ? { needsCallAgain: true } : {}) }], { session });
    }
    await LeadEvent.updateOne(filter, { $set: { status: "processed", lead: lead._id, resolvedBy: user._id, resolvedAt: new Date() } }, { session });
    const related = event.relatedEvents || [];
    if (related.length) await LeadEvent.updateMany({ businessName: user.businessName, _id: { $in: related } },
      { $set: { status: "duplicate", duplicateOf: event._id, lead: lead._id } }, { session });
    await LeadEvent.updateMany({ businessName: user.businessName, duplicateOf: { $in: [event._id, ...related] } },
      { $set: { lead: lead._id, duplicateOf: event._id } }, { session });
    return { replayed: false, leadId: String(lead._id), created: !targetLeadId };
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
}
