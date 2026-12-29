import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { fetchWatiContacts, importWatiContacts, watiContactLead as mapContact, watiContactDate } from "../src/integrations/wati-bulk-sync.service.js";
import { leadSyncConfig } from "../src/integrations/lead-sync.service.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";

const env = { WATI_API_LEADS_URL: "https://workspace.wati.invalid/test-tenant/", WATI_API_LEADS_TOKEN: "fixture-contact-token" };
const sync = leadSyncConfig("wati", env);
const watiContactLead = contact => mapContact(contact, "test-tenant");
const contact = (n, extra = {}) => ({ id: `contact-${n}`, fullName: `Customer ${n}`, firstName: "First name", phone: `9198765${String(10000 + n)}`,
  wAid: "", created: "Dec-20-2026", lastUpdated: "2026-12-27T04:30:00.1234567Z", ...extra });
const response = (items, total = items.length, pageNumber = 1) => ({ data: { result: "success", contact_list: items, link: { total, pageNumber, pageSize: 1000,
  nextPage: pageNumber * 1000 < total ? `${sync.baseUrl}/api/v1/getContacts?pageSize=1000&pageNumber=${pageNumber + 1}` : null } } });

test("contact mapping preserves provider names, identities, dates and international phone numbers", () => {
  assert.deepEqual(watiContactLead(contact(1)).fields, { source: "wati", externalContactId: "contact-1", externalLeadId: "wati:contact:test-tenant:contact-1",
    customerName: "Customer 1", mobileNumber: "+919876510001", leadDate: new Date("2026-12-20T00:00:00Z"), leadTime: null, lastActivityAt: new Date("2026-12-27T04:30:00.123Z") });
  assert.equal(watiContactLead(contact(1, { fullName: " ", phone: "", wAid: "+12025550123" })).fields.customerName, "First name");
  assert.equal(watiContactLead(contact(1, { phone: "", wAid: "+12025550123" })).fields.mobileNumber, "+12025550123");
  assert.equal(watiContactLead(contact(1, { phone: "9876543210" })).fields.mobileNumber, "+919876543210");
  assert.equal(watiContactLead(contact(1, { phone: "", wAid: "4791234567" })).fields.mobileNumber, "+4791234567");
  assert.equal(watiContactLead(contact(1, { phone: "47 9123 4567", wAid: "4791234567" })).fields.mobileNumber, "+4791234567");
  assert.equal(watiContactLead(contact(1, { fullName: null, firstName: null })).fields.customerName, null);
  assert.equal(watiContactLead(contact(1, { created: null })).fields.leadDate, null);
  assert.equal(watiContactLead(contact(1, { lastUpdated: null })).fields.lastActivityAt, null);
});

test("invalid, deleted, merged and phoneless contacts are skipped without inventing customer information", () => {
  for (const value of [null, [], "contact"]) assert.equal(watiContactLead(value).reason, "invalid_contact");
  assert.equal(watiContactLead(contact(1, { id: "" })).reason, "invalid_contact_id");
  assert.equal(watiContactLead(contact(1, { phone: "", wAid: "username-only" })).reason, "phone_unavailable");
  assert.equal(watiContactLead(contact(1, { isDeleted: true })).reason, "deleted_contact");
  assert.equal(watiContactLead(contact(1, { isMerged: true })).reason, "merged_contact");
  assert.equal(watiContactLead(contact(1, { contactStatus: "Unconfirmed" })).reason, "unconfirmed_contact");
  assert.equal(watiContactLead(contact(1, { contactStatus: "INVALID" })).reason, "invalid_contact");
  assert.equal(watiContactLead(contact(1, { tenantId: "another-tenant" })).reason, "tenant_mismatch");
  for (const value of ["2026-12-27T10:00:00", "Feb-30-2026", "2026-02-30T10:00:00Z", "bad", "0001-01-01", null]) assert.equal(watiContactDate(value), null);
  assert.equal(watiContactDate("2026-12-27T04:30:00Z").time, "10:00");
});

test("verified V1 pagination fetches every remaining page without fetching conversations", async () => {
  const calls = [], http = { get: async (url, options) => {
    calls.push({ url, options }); const page = options.params.pageNumber;
    return response(Array.from({ length: page === 3 ? 7 : 1000 }, (_, n) => contact((page - 1) * 1000 + n)), 2007, page);
  } };
  let pageNumber = 1, count = 0;
  do { const page = await fetchWatiContacts(sync, { pageNumber }, http); count += page.contacts.length; pageNumber = page.pagination.nextPage; } while (pageNumber);
  assert.equal(count, 2007); assert.deepEqual(calls.map(call => call.options.params.pageNumber), [1, 2, 3]);
  assert.ok(calls.every(call => call.url === `${sync.baseUrl}/api/v1/getContacts` && call.options.headers.Accept === "application/json" &&
    call.options.headers.Authorization === "Bearer fixture-contact-token" && call.options.maxRedirects === 0));
  assert.equal((await fetchWatiContacts(sync, {}, { get: async () => response([]) })).pagination.hasMore, false);
});

test("bad requests, incomplete pagination, failed results and foreign next links are rejected safely", async () => {
  let reads = 0;
  for (const body of [[], { pageNumber: "1" }, { pageNumber: 0 }, { phoneNumber: "+919876543210" }, { cursor: "old-cursor" }]) {
    await assert.rejects(fetchWatiContacts(sync, body, { get: async () => { reads++; } }), { statusCode: 400 });
  }
  assert.equal(reads, 0);
  for (const changed of [
    data => { data.result = "error"; }, data => { data.link.nextPage = "https://other.invalid/api/v1/getContacts?pageSize=1000&pageNumber=2"; },
    data => { data.link.nextPage = null; }, data => { data.link.pageNumber = 2; }, data => { data.contact_list = []; },
  ]) {
    const { data } = response(Array.from({ length: 1000 }, (_, n) => contact(n)), 1001); changed(data);
    await assert.rejects(fetchWatiContacts(sync, {}, { get: async () => ({ data }) }), { statusCode: 502 });
  }
});

test("rate limits, timeouts and outages retry with backoff and sanitize all provider failures", async () => {
  const waits = []; let reads = 0;
  const page = await fetchWatiContacts(sync, {}, { get: async () => {
    if (reads++ < 3) throw { message: env.WATI_API_LEADS_TOKEN, response: { status: [429, 503, 504][reads - 1] } };
    return response([]);
  } }, async ms => { waits.push(ms); });
  assert.deepEqual(waits, [1000, 2000, 4000]); assert.equal(page.contacts.length, 0);
  for (const [status, expected] of [[401, 502], [403, 502], [429, 429], [500, 502], [undefined, 502]]) {
    await assert.rejects(fetchWatiContacts(sync, {}, { get: async () => { throw { message: env.WATI_API_LEADS_TOKEN, response: { status } }; } }, async () => {}),
      error => error.statusCode === expected && !error.message.includes(env.WATI_API_LEADS_TOKEN));
  }
});

test("contact imports are atomic, repeatable, company-scoped and never update any existing lead", async t => {
  const ctx = await startTestApp(env); t.after(() => ctx.stop());
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const owner = await createUserAndLogin(ctx.base, { businessName: "Contact Imports" });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Foreign Contacts" });
  const { default: User } = await import("../src/models/user.model.js");
  // A platform administrator may have created this business owner. Realtime
  // ancestry must not determine Fleet lead persistence or visibility.
  await User.updateOne({ _id: owner.user.id }, { $set: { createdBy: foreign.user.id } });
  const user = { _id: owner.user.id, role: "SUPER_ADMIN", businessName: "Contact Imports" };
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  const manual = await Lead.create({ source: "manual", mobileNumber: "+919876510001", customerName: "Manual customer", company: owner.user.id, createdBy: owner.user.id,
    status: "Negotiation", remarksFeedback: "Keep this", nextFollowupDate: new Date("2026-12-30T00:00:00Z") });
  const manualBefore = await Lead.collection.findOne({ _id: manual._id });
  const items = [...Array.from({ length: 215 }, (_, n) => contact(n + 1)), contact(1), contact(500, { phone: "", wAid: "" }), contact(501, { created: "", lastUpdated: "", fullName: "", firstName: "" })];
  const results = await Promise.all([importWatiContacts(items, user, sync), importWatiContacts(items, user, sync)]);
  assert.equal(results.reduce((sum, result) => sum + result.imported, 0), 215, "the manual customer is not added again");
  assert.ok(results.every(result => result.fetched === result.imported + result.duplicates + result.skipped + result.failed && result.failed === 0));
  assert.deepEqual(await Lead.collection.findOne({ _id: manual._id }), manualBefore);
  const lead = await Lead.findOne({ externalContactId: "contact-2" }).lean(); assert.deepEqual(lead.newLeadAt, lead.leadDate); assert.deepEqual(lead.firstContactAt, lead.leadDate);
  assert.match(lead.leadId, /^LD\d+$/); assert.equal(lead.status, "Enquiry"); assert.equal(lead.priority, "medium"); assert.equal(lead.leadOwner, null);
  assert.equal(lead.lastContactedDate, null); assert.equal(lead.conversationSummary, null); assert.deepEqual(lead.detailedConversation, []);
  const empty = await Lead.findOne({ externalContactId: "contact-501" }).lean();
  assert.equal(empty.leadDate, null); assert.equal(empty.leadTime, null); assert.equal(empty.lastActivityAt, null); assert.equal(empty.customerName, null);
  await Lead.updateOne({ _id: lead._id }, { $set: { status: "Deal lost", remarksFeedback: "Keep closed", nextFollowupDate: new Date("2026-12-30") } });
  const snapshot = await Lead.collection.find({}).sort({ _id: 1 }).toArray();
  const again = await importWatiContacts(items, user, sync);
  assert.deepEqual([again.imported, again.duplicates, again.skipped, again.failed], [0, 217, 1, 0]);
  assert.deepEqual(await Lead.collection.find({}).sort({ _id: 1 }).toArray(), snapshot);
  assert.equal((await importWatiContacts([contact(1)], { ...user, _id: foreign.user.id, businessName: "Foreign Contacts" }, sync)).imported, 1);
  assert.equal(await Lead.countDocuments({ externalContactId: "contact-1" }), 1);
  assert.equal((await importWatiContacts([contact(1)], user, { ...sync, baseUrl: "https://workspace.wati.invalid/second-account" })).duplicates, 1);
  assert.equal(await Lead.countDocuments({ externalContactId: "contact-1", company: owner.user.id }), 0);
  assert.equal(Lead.collection.name, "vercelLeads");
  const ownApi = client(ctx.base, owner.token), foreignApi = client(ctx.base, foreign.token);
  assert.equal((await ownApi("GET", "/leads/manage?source=wati")).json.pagination.total, 215);
  assert.equal((await ownApi("GET", "/leads/manage/stats?source=wati")).json.data.totalLeads, 215);
  assert.equal((await foreignApi("GET", `/leads/manage/${lead._id}?historyPage=1`)).status, 404);
});

test("the existing protected endpoint reports real contact counts and leaves manual API behavior unchanged", async t => {
  const ctx = await startTestApp({ ...env, WATI_ENABLED: "false", WATI_TENANT_ID: "" }); t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base), sales = await createUserAndLogin(ctx.base, { role: "SALES_EXECUTIVE" });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  const previous = axios.get; t.after(() => { axios.get = previous; });
  axios.get = async url => { assert.equal(url, `${sync.baseUrl}/api/v1/getContacts`); return response([contact(1), contact(2, { phone: "", wAid: "" })]); };
  const api = client(ctx.base, owner.token), path = "/leads/integrations/sync/wati/all";
  assert.equal((await client(ctx.base)("POST", path, {})).status, 401);
  assert.equal((await client(ctx.base, sales.token)("POST", path, {})).status, 403);
  const first = await api("POST", path, { pageNumber: 1 });
  assert.equal(first.status, 200); assert.deepEqual([first.json.fetched, first.json.imported, first.json.duplicates, first.json.skipped, first.json.failed], [2, 1, 0, 1, 0]);
  assert.deepEqual([(await api("POST", path, {})).json.imported, (await api("POST", path, {})).json.duplicates], [0, 1]);
  assert.equal((await api("GET", "/leads/manage?source=wati")).json.pagination.total, 1);
  assert.equal((await api("POST", "/leads/manage", { source: "manual", phoneNumber: "+919876543210", name: "Manual customer" })).status, 201);
  assert.equal((await api("POST", "/leads/integrations/sync/wati", { phoneNumber: "+919876543210" })).status, 400);
  axios.get = async () => { throw { response: { status: 401 } }; };
  assert.equal((await api("POST", path, {})).status, 502);
  assert.equal((await api("POST", "/leads/manage", { source: "manual", phoneNumber: "+919876543211" })).status, 201);
  assert.equal(ctx.watiCalls.length, 0);
});
