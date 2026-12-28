import axios from "axios";
import { createHash } from "node:crypto";
import VercelLead from "../models/vercelLead.model.js";
import ApiError from "../utils/ApiError.js";
import { normalizeLeadPhone, indiaLeadTime } from "../../shared/leadValidation.mjs";
import { canManageBusinessLeads, leadManagementScope } from "../services/leadManagement.service.js";
import { providerPhone } from "./payload.js";
import { phoneForms } from "./lead-ingestion.service.js";

const PAGE_SIZE = 1000, BATCH_SIZE = 100, CONCURRENCY = 10;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const unsupported = () => new ApiError(502, "Wati returned unsupported contact pagination.");
const integer = value => Number.isSafeInteger(value) && value >= 0;

// Rebuild each request from the server URL; never forward credentials to a
// provider-supplied next-page URL. This is the live-verified V1 endpoint.
export async function fetchWatiContacts(sync, body = {}, http = axios, wait = pause) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "pageNumber")) throw new ApiError(400, "Invalid Wati import details.");
  const pageNumber = body.pageNumber ?? 1;
  if (!integer(pageNumber) || pageNumber < 1 || pageNumber > 100000) throw new ApiError(400, "Invalid Wati page number.");
  const url = `${sync.baseUrl}/api/v1/getContacts`;
  let data;
  for (let attempt = 0; ; attempt++) {
    try {
      ({ data } = await http.get(url, { params: { pageSize: PAGE_SIZE, pageNumber },
        headers: { Authorization: `Bearer ${sync.apiToken}`, Accept: "application/json" },
        timeout: 20000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024 }));
      break;
    } catch (error) {
      const status = error.response?.status, retry = [1000, 2000, 4000][attempt];
      const header = error.response?.headers?.["retry-after"];
      const retryAfter = header ? Number(header) * 1000 || Math.max(0, Date.parse(header) - Date.now()) : 0;
      if (retry && (!status || status === 429 || status >= 500) && retryAfter <= 10000) { await wait(Math.max(retry, retryAfter || 0)); continue; }
      // Axios errors retain credentials and customer data. Return neither.
      throw new ApiError(status === 429 ? 429 : 502, status === 429 ? "Wati is limiting requests. Retry shortly." : "Wati contacts could not be fetched. Check API access and retry.");
    }
  }
  if ((data?.result !== "success" && data?.result !== true) || !Array.isArray(data?.contact_list) || !data.link) throw unsupported();
  const { total, pageNumber: returnedPage, pageSize, nextPage } = data.link;
  if (!integer(total) || returnedPage !== pageNumber || pageSize !== PAGE_SIZE || data.contact_list.length > PAGE_SIZE) throw unsupported();
  const totalPages = Math.ceil(total / pageSize);
  let next = null;
  if (nextPage != null && nextPage !== "") {
    if (typeof nextPage !== "string") throw unsupported();
    let link;
    try { link = new URL(nextPage, url); } catch { throw unsupported(); }
    next = Number(link.searchParams.get("pageNumber"));
    if (link.origin !== new URL(url).origin || link.pathname !== new URL(url).pathname || link.username || link.password || link.hash ||
      next !== pageNumber + 1 || Number(link.searchParams.get("pageSize")) !== PAGE_SIZE) throw unsupported();
  }
  if ((pageNumber < totalPages && next === null) || (next && pageNumber >= totalPages) || (next && !data.contact_list.length) ||
    (pageNumber <= totalPages && data.contact_list.length !== Math.min(PAGE_SIZE, total - (pageNumber - 1) * PAGE_SIZE))) throw unsupported();
  return { contacts: data.contact_list, pagination: { pageNumber, pageSize, total, totalPages, hasMore: next !== null, nextPage: next } };
}

// V1 created is date-only (e.g. Dec-27-2026); it supplies no contact time.
// Accept ISO timestamps only with an explicit timezone, without guessing one.
export function watiContactDate(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let input = value.trim();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const named = /^([A-Za-z]{3})-(\d{1,2})-(\d{4})$/.exec(input);
  if (named) {
    const month = months.findIndex(name => name.toLowerCase() === named[1].toLowerCase()) + 1;
    if (!month) return null;
    input = `${named[3]}-${String(month).padStart(2, "0")}-${named[2].padStart(2, "0")}`;
  }
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input);
  if (!dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.test(input)) return null;
  const date = new Date(dateOnly ? `${input}T00:00:00Z` : input.replace(/(\.\d{3})\d+(?=Z|[+-]\d{2}:\d{2}$)/, "$1"));
  const calendarDate = new Date(`${input.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1900 || date.getUTCFullYear() > 9999 ||
    !Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== input.slice(0, 10)) return null;
  return { date, time: dateOnly ? null : indiaLeadTime(date) };
}

export function watiContactLead(contact, tenant) {
  if (!contact || typeof contact !== "object" || Array.isArray(contact)) return { reason: "invalid_contact" };
  const id = typeof contact.id === "string" ? contact.id.trim() : "";
  if (!id || id.length > 150) return { reason: "invalid_contact_id" };
  if (contact.tenantId != null && String(contact.tenantId) !== tenant) return { reason: "tenant_mismatch" };
  if (contact.isDeleted === true) return { reason: "deleted_contact" };
  if (contact.isMerged === true) return { reason: "merged_contact" };
  if (typeof contact.contactStatus === "string" && contact.contactStatus.trim().toLowerCase() === "unconfirmed") return { reason: "unconfirmed_contact" };
  if (typeof contact.contactStatus === "string" && contact.contactStatus.trim().toLowerCase() === "invalid") return { reason: "invalid_contact" };
  // A wAid is already international. Use it to disambiguate short foreign
  // numbers instead of treating every ten-digit number as Indian.
  const whatsappNumber = providerPhone(typeof contact.wAid === "string" ? contact.wAid.trim() : contact.wAid);
  const phone = whatsappNumber && typeof contact.phone === "string" && contact.phone.replace(/[+\s().-]/g, "") === whatsappNumber.slice(1)
    ? whatsappNumber : normalizeLeadPhone(contact.phone) || whatsappNumber;
  if (!phone) return { reason: "phone_unavailable" };
  const name = [contact.fullName, contact.firstName].find(value => typeof value === "string" && value.trim());
  const created = watiContactDate(contact.created), updated = watiContactDate(contact.lastUpdated);
  const qualified = `${tenant}:${id}`;
  return { fields: { source: "wati", externalContactId: id,
    externalLeadId: `wati:contact:${qualified.length <= 130 ? qualified : createHash("sha256").update(qualified).digest("hex")}`,
    mobileNumber: phone.startsWith("+") ? phone : `+${phone}`, customerName: name?.trim().slice(0, 150) || null,
    leadDate: created?.date || null, leadTime: created?.time || null, lastActivityAt: updated?.date || null } };
}

// Existing save hooks generate the lead ID and status/priority defaults. Unique
// (company, source, externalLeadId) makes concurrent/repeated imports atomic.
// All writes are inserts; manual and previously imported records stay unchanged.
// Automatic sync also skips customers who already have a lead from any source.
export async function importWatiContacts(contacts, user, sync, { skipKnownPhones = false } = {}) {
  if (!canManageBusinessLeads(user)) throw new ApiError(403, "Only lead managers can import Wati contacts.");
  const tenant = new URL(sync.baseUrl).pathname.replace(/^\/|\/$/g, "");
  // Match existing Fleet ingestion: company is the integration actor's User ID.
  // The realtime room root may belong to a parent business and is not a lead
  // ownership key. Keep the existing lead visibility policy unchanged.
  const scope = await leadManagementScope(user);
  const company = user._id;
  const counts = { fetched: contacts.length, imported: 0, duplicates: 0, skipped: 0, failed: 0 }, skippedReasons = {};
  for (let offset = 0; offset < contacts.length; offset += BATCH_SIZE) {
    const batch = contacts.slice(offset, offset + BATCH_SIZE).map(contact => watiContactLead(contact, tenant));
    const fields = batch.filter(item => item.fields).map(item => item.fields);
    const existing = fields.length ? await VercelLead.find({ company, source: "wati", $or: [
      { externalLeadId: { $in: fields.map(item => item.externalLeadId) } },
      // Preserve older contact imports without a tenant qualifier. Never merge
      // contact IDs that explicitly belong to a different Wati account.
      { externalContactId: { $in: fields.map(item => item.externalContactId) }, $or: [{ externalLeadId: /^wati:contact:[^:]+$/ }, { externalLeadId: null }] },
    ] }).select("externalContactId externalLeadId").lean() : [];
    const ids = new Set(existing.map(item => item.externalContactId)), externalIds = new Set(existing.map(item => item.externalLeadId));
    // Literal reads: the phone setter would collapse older stored number forms.
    const knownPhones = new Set(skipKnownPhones && fields.length ? await VercelLead.collection.distinct("mobileNumber",
      { company: scope.company, mobileNumber: { $in: fields.flatMap(item => phoneForms(item.mobileNumber)) } }) : []);
    const pending = [];
    for (const item of batch) {
      if (item.reason) { counts.skipped++; skippedReasons[item.reason] = (skippedReasons[item.reason] || 0) + 1; continue; }
      if (ids.has(item.fields.externalContactId) || externalIds.has(item.fields.externalLeadId)) { counts.duplicates++; continue; }
      if (skipKnownPhones) {
        if (phoneForms(item.fields.mobileNumber).some(phone => knownPhones.has(phone))) { counts.duplicates++; continue; }
        knownPhones.add(item.fields.mobileNumber);
      }
      ids.add(item.fields.externalContactId); externalIds.add(item.fields.externalLeadId);
      pending.push(item.fields);
    }
    if (!pending.length) continue;
    const documents = pending.map(fields => new VercelLead({ ...fields, company, createdBy: user._id, updatedBy: user._id }));
    try {
      // bulkSave runs the same validation and save hooks as save(), including
      // lead ID generation, while issuing one database batch instead of 100.
      await VercelLead.bulkSave(documents, { ordered: false, w: "majority" });
      counts.imported += documents.length;
      continue;
    } catch {
      // Unordered batches can partially succeed. Reconcile our own MongoDB IDs
      // durably, then retry each remaining record to classify its exact outcome.
      const saved = await VercelLead.find({ _id: { $in: documents.map(doc => doc._id) } }).select("_id").readConcern("majority").lean();
      const savedIds = new Set(saved.map(doc => String(doc._id)));
      counts.imported += savedIds.size;
      for (let index = documents.length - 1; index >= 0; index--) if (savedIds.has(String(documents[index]._id))) pending.splice(index, 1);
    }
    let cursor = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < pending.length) {
        const lead = pending[cursor++];
        for (let attempt = 0; ; attempt++) {
          try {
            await new VercelLead({ ...lead, company, createdBy: user._id, updatedBy: user._id }).save({ w: "majority" });
            counts.imported++; break;
          } catch (error) {
            if (error.code === 11000 && error.keyPattern?.leadId && attempt < 3) continue;
            if (error.code === 11000 && (error.keyPattern?.externalLeadId || await VercelLead.exists({ company, source: "wati", externalLeadId: lead.externalLeadId }))) counts.duplicates++;
            else counts.failed++;
            break;
          }
        }
      }
    }));
  }
  return { ...counts, skippedReasons };
}
