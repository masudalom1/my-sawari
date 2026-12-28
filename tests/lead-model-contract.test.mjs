import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Lead from "../src/models/vercelLead.model.js";
import User from "../src/models/user.model.js";
import { normalizeLeadPhone, indiaLeadTime, leadCalendarDays } from "../shared/leadValidation.mjs";
import { LEAD_FIELD_ALIASES, LEAD_SALES_ROLE, LEAD_SOURCE_OPTIONS, LEAD_STATUS_OPTIONS, LEAD_NOT_CLOSING_REASONS } from "../shared/leadManagement.mjs";
import { validateLeadInput } from "../src/services/leadManagement.service.js";
import { migrateLeadContract, planLeadContractDocument } from "../scripts/migrate-lead-contract.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { PERMISSIONS } from "../shared/rbacPermissionRegistry.mjs";

const actor = "000000000000000000000001";
const sample = values => new Lead({ company: actor, createdBy: actor, phoneNumber: "9999999999", source: "Manual", ...values });

test("VercelLead reuses its registration and connection while keeping the original Lead separate", async () => {
  const { default: LegacyLead } = await import("../src/models/lead.model.js");
  const originalSchema = LegacyLead.schema;
  // A fresh module evaluation must reuse the registered model without overwriting it.
  const { default: reloaded } = await import("../src/models/vercelLead.model.js?registration-check");
  assert.equal(reloaded, Lead);
  assert.equal(Lead, mongoose.models.VercelLead);
  assert.equal(Lead.modelName, "VercelLead");
  assert.equal(Lead.collection.name, "vercelLeads");
  assert.equal(Lead.schema.get("collection"), "vercelLeads");
  assert.equal(Lead.db, mongoose.connection);
  assert.equal(Lead.db, LegacyLead.db);
  assert.equal(LegacyLead, mongoose.models.Lead);
  assert.equal(LegacyLead.modelName, "Lead");
  assert.equal(LegacyLead.collection.name, "leads");
  assert.equal(LegacyLead.schema, originalSchema);
  assert.notEqual(Lead.schema, originalSchema);
});

test("Lead model exposes every business field using existing MongoDB IDs and aliases", async () => {
  const fields = ["date", "time", "source", "name", "phoneNumber", "vehicleRequired", "fromDate", "toDate", "days", "residents", "whatsapp", "priority", "leadOwner", "needToCallAgain", "missedCall", "status", "conversationSummary", "detailedConversation", "closingStrategy", "objection", "lastContactedDate", "nextFollowUpDate", "nextActionItem", "mondayLead", "longBookingLead", "strategyPreparedBy", "reasonForNotClosing", "effortsMadeToday", "reasonForDealLoss", "whatsappMessageToBeSent", "remarksFeedback", "feedbackBy", "assigned", "externalContactId", "lastActivityAt", "createdBy", "updatedBy", "createdAt", "updatedAt"];
  for (const field of fields) assert.ok(Lead.schema.path(field) || LEAD_FIELD_ALIASES[field] && Lead.schema.path(LEAD_FIELD_ALIASES[field]), field);
  const lead = sample(); await lead.validate();
  assert.ok(lead._id instanceof mongoose.Types.ObjectId); assert.equal(lead.id, String(lead._id));
  assert.equal(Lead.schema.path("strategyPreparedBy").options.ref, "User");
  assert.equal(Lead.schema.path("leadOwner").instance, "ObjectId");
  assert.ok(User.schema.path("role").enumValues.includes(LEAD_SALES_ROLE));
  assert.equal(LEAD_SOURCE_OPTIONS.length, 5); assert.equal(LEAD_STATUS_OPTIONS.length, 17); assert.equal(LEAD_NOT_CLOSING_REASONS.length, 9);
});

test("Lead phone normalization preserves explicit international prefixes and uses India only when known", () => {
  for (const input of ["9999999999", "09999999999", "919999999999", "+91 (99999) 99999", "00919999999999"]) assert.equal(normalizeLeadPhone(input), "+919999999999");
  assert.equal(normalizeLeadPhone("+1 (202) 555-0123"), "+12025550123");
  assert.equal(normalizeLeadPhone("0044 20 7946 0958"), "+442079460958");
  assert.equal(normalizeLeadPhone("+33 1 42 68 53 00"), "+33142685300");
  assert.equal(normalizeLeadPhone("20255501234"), "20255501234", "ambiguous digits are preserved without guessing a country");
  for (const value of [null, "", "123", "++919999999999", "+0123456789", "+9999999999999999", "9999999999 ext 4", 9999999999]) assert.equal(normalizeLeadPhone(value), null);
});

test("legacy clock migration leaves unknown times null and preserves valid clocks without guessing", async () => {
  for (const value of [undefined, null, "", "   ", "25:60", 123]) {
    const legacy = { mobileNumber: "9999999999", source: "manual", ...(value !== undefined ? { leadTime: value } : {}) };
    const plan = planLeadContractDocument(legacy);
    const migrated = { ...legacy, ...plan.set, legacyLeadValues: plan.archive };
    assert.equal(migrated.leadTime, null);
    if (value !== undefined && value !== null) assert.deepEqual(plan.archive.leadTime, value);
    await sample(migrated).validate();
    assert.deepEqual(planLeadContractDocument(migrated).set, {});
  }
  for (const time of ["00:00", "09:45", "23:59"]) {
    const legacy = { mobileNumber: "9999999999", source: "manual", leadTime: time };
    const plan = planLeadContractDocument(legacy);
    assert.equal(Object.hasOwn(plan.set, "leadTime"), false);
    assert.equal(Object.hasOwn(plan.archive, "leadTime"), false);
  }
  assert.equal(planLeadContractDocument({ leadTime: "", legacyLeadValues: { leadTime: "09:00" } }).blocked, true);
});

test("Only phone and source are required business data, with nulls for unknown values", async () => {
  const start = Date.now(); const lead = sample(); await lead.validate();
  assert.ok(lead.date.getTime() >= start - 1000); assert.equal(lead.time, indiaLeadTime());
  assert.equal(lead.status, "Enquiry"); assert.equal(lead.priority, "medium");
  for (const field of ["name", "vehicleRequired", "days", "residents", "whatsapp", "needToCallAgain", "missedCall", "mondayLead", "longBookingLead", "assigned", "externalContactId", "updatedBy"]) assert.equal(lead[field], null, field);
  await assert.rejects(sample({ phoneNumber: "" }).validate());
  await assert.rejects(sample({ source: null }).validate());
  await assert.rejects(sample({ assigned: true }).validate(), /assigned/);
  const unknown = sample({ status: "unrecognized", priority: "unrecognized", objection: "unrecognized", whatsapp: "unrecognized" });
  await unknown.validate(); assert.equal(unknown.status, null); assert.equal(unknown.priority, null); assert.equal(unknown.objection, null); assert.equal(unknown.whatsapp, null);
});

test("Calendar rental days obey same-day and exclusive difference rules without elapsed-hour rounding", async () => {
  const cases = [["2027-01-01", "2027-01-01", 1], ["2027-01-01", "2027-01-02", 1], ["2027-01-01", "2027-01-03", 2], ["2028-02-28", "2028-03-01", 2], ["2026-12-31T23:00:00+05:30", "2027-01-01T01:00:00+05:30", 1]];
  for (const [from, to, expected] of cases) { assert.equal(leadCalendarDays(from, to), expected); const lead = sample({ fromDate: from, toDate: to, days: 999 }); await lead.validate(); assert.equal(lead.days, expected); }
  assert.equal(leadCalendarDays(null, "2027-01-02"), null);
  await assert.rejects(sample({ fromDate: "2027-01-03", toDate: "2027-01-01" }).validate(), /To date/);
});

test("Input contract accepts aliases and provider timestamps without manufacturing missing information", async () => {
  const now = new Date("2026-12-26T05:00:00Z");
  const manual = await validateLeadInput({ phoneNumber: "9999999999", source: "Manual" }, { now });
  assert.equal(manual.mobileNumber, "+919999999999"); assert.equal(manual.leadDate.toISOString(), now.toISOString()); assert.equal(manual.leadTime, "10:30");
  const incoming = await validateLeadInput({ phoneNumber: "+12025550123", source: "Wati", eventTime: "2026-12-25T20:30:00Z", priority: "unknown", objection: "unknown" }, { ingestion: true });
  assert.equal(incoming.leadTime, "02:00"); assert.equal(incoming.leadDate.toISOString(), "2026-12-25T20:30:00.000Z"); assert.equal(incoming.priority, null); assert.equal(incoming.customerName, undefined);
  await assert.rejects(validateLeadInput({ phoneNumber: "9999999999", source: "Wati" }, { ingestion: true }), /eventTime/);
  await assert.rejects(validateLeadInput({ phoneNumber: "9999999999", source: "Manual", days: 99 }), /Unsupported/);
  await assert.rejects(validateLeadInput({ phoneNumber: "9999999999", mobileNumber: "8888888888", source: "Manual" }), /Conflicting/);
});

test("Lead contract database constraints, API metadata and migration preserve existing data", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  await applyLeadManagementIndexes(ctx.mongoose.connection.db);
  const admin = await createUserAndLogin(ctx.base, { businessName: "Lead Contract Rentals" });
  const sales = await createUserAndLogin(ctx.base, { businessName: "Lead Contract Rentals", role: LEAD_SALES_ROLE });
  const foreign = await createUserAndLogin(ctx.base, { businessName: "Foreign Contract Rentals", role: LEAD_SALES_ROLE });
  const api = client(ctx.base, admin.token), salesApi = client(ctx.base, sales.token);
  assert.equal((await User.collection.findOne({ _id: new mongoose.Types.ObjectId(sales.user.id) })).role, LEAD_SALES_ROLE);
  await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: Object.fromEntries(["view", "create", "edit"].map(action => [PERMISSIONS.leads[action], true])) });
  const create = values => Lead.create({ company: admin.user.id, createdBy: admin.user.id, source: "manual", phoneNumber: "9999999999", ...values });
  let id;
  await t.test("nullable fields, Sales Executive references, same-phone enquiries and non-unique indexes", async () => {
    const one = await create({ leadOwner: sales.user.id, strategyPreparedBy: sales.user.id });
    const two = await create({ phoneNumber: "+91 99999 99999" }); assert.notEqual(String(one._id), String(two._id));
    for (const values of [{ leadOwner: admin.user.id }, { strategyPreparedBy: admin.user.id }, { leadOwner: foreign.user.id }, { strategyPreparedBy: foreign.user.id }]) await assert.rejects(create(values), /Sales Executive/);
    const indexes = await Lead.collection.indexes();
    for (const field of ["mobileNumber", "source", "status", "leadOwner", "priority", "nextFollowupDate"]) assert.ok(indexes.some(index => index.key.company === 1 && index.key[field] === 1), field);
    assert.ok(indexes.some(index => index.key.company === 1 && index.key.isDeleted === 1 && index.key.createdAt === -1), "createdAt list index");
    assert.equal(indexes.some(index => index.unique && index.key.mobileNumber), false);
    const response = await api("POST", "/leads/manage", { phoneNumber: "9999999999", source: "Manual", leadOwner: sales.user.id }); assert.equal(response.status, 201, JSON.stringify(response.json)); id = response.json.data.id;
    const detail = (await api("GET", "/leads/manage/" + id)).json.data;
    assert.equal(detail.name, null); assert.equal(detail.phoneNumber, "+919999999999"); assert.equal(detail.assigned, null); assert.equal(detail.days, null);
    assert.equal(detail.createdBy, admin.user.id); assert.equal(detail.updatedBy, admin.user.id); assert.ok(detail.lastActivityAt);
    const updated = await salesApi("PUT", "/leads/manage/" + id, { version: detail.version, strategyPreparedBy: sales.user.id, leadOwner: sales.user.id, residents: "Outsider", whatsapp: "Wati", detailedConversation: "Customer described their trip." });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    const after = (await api("GET", "/leads/manage/" + id)).json.data;
    assert.equal(after.whatsapp, "Wati"); assert.equal(after.residents, "Outsider"); assert.equal(after.updatedBy, sales.user.id); assert.equal(after.createdAt, detail.createdAt); assert.equal(after.createdBy, detail.createdBy);
    assert.equal(after.detailedConversation[0].message, "Customer described their trip.");
    const search = await api("GET", "/leads/manage?q=" + encodeURIComponent("+919999999999"));
    assert.equal(search.status, 200); assert.equal(search.json.pagination.total, 3);
  });
  await t.test("direct ODM date updates recalculate days and reject reversed dates", async () => {
    const lead = await create({ fromDate: "2027-01-01", toDate: "2027-01-04" }); assert.equal(lead.days, 3);
    let updated = await Lead.findOneAndUpdate({ _id: lead._id }, { $set: { fromDate: "2027-01-03" } }, { returnDocument: "after" }); assert.equal(updated.days, 1);
    updated = await Lead.findOneAndUpdate({ _id: lead._id }, { $set: { totalDays: 999 } }, { returnDocument: "after" }); assert.equal(updated.days, 1);
    await assert.rejects(Lead.updateOne({ _id: lead._id }, { $set: { toDate: "2027-01-01" } }), /To date/);
    await Lead.updateOne({ _id: lead._id }, { $unset: { toDate: 1 } });
    updated = await Lead.findById(lead._id); assert.equal(updated.days, null);
    updated.fromDate = null; await updated.save(); assert.equal(updated.days, null);
    await assert.rejects(Lead.findOneAndUpdate({ _id: lead._id }, { $set: { strategyPreparedBy: foreign.user.id } }), /Sales Executive/);
  });
  await t.test("API ingestion uses event time, nullable business values and independent enquiries per contact", async () => {
    const input = { phoneNumber: "+44 20 7946 0958", source: "Wati", eventTime: "2026-12-25T20:30:00Z", externalLeadId: "event-1", externalContactId: "contact-1" };
    const received = await api("POST", "/leads/manage/ingest", input); assert.equal(received.status, 201, JSON.stringify(received.json));
    const detail = (await api("GET", "/leads/manage/" + received.json.data.id)).json.data;
    assert.equal(detail.name, null); assert.equal(detail.vehicleRequired, null); assert.equal(detail.status, "Enquiry"); assert.equal(detail.priority, "medium");
    assert.equal(detail.date, "2026-12-25T20:30:00.000Z"); assert.equal(detail.time, "02:00"); assert.equal(detail.lastActivityAt, detail.date);
    assert.equal(detail.externalContactId, "contact-1"); assert.equal(detail.phoneNumber, "+442079460958");
    assert.equal((await api("POST", "/leads/manage/ingest", { ...input, externalLeadId: "event-2" })).status, 201);
    assert.equal((await api("POST", "/leads/manage/ingest", input)).json.replayed, true);
    assert.equal((await api("POST", "/leads/manage/ingest", { ...input, eventTime: undefined })).status, 400);
  });
  await t.test("concurrent date edits cannot combine two valid snapshots into an invalid rental range", async () => {
    const lead = await create({ fromDate: "2027-01-01", toDate: "2027-01-05" });
    const [left, right] = await Promise.all([Lead.findById(lead._id), Lead.findById(lead._id)]);
    left.fromDate = new Date("2027-01-03"); right.toDate = new Date("2027-01-02");
    const saves = await Promise.allSettled([left.save(), right.save()]);
    assert.equal(saves.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(saves.find(result => result.status === "rejected").reason.name, "VersionError");
    const second = await create({ fromDate: "2027-01-01", toDate: "2027-01-05" });
    await Promise.allSettled([
      Lead.findOneAndUpdate({ _id: second._id }, { $set: { fromDate: "2027-01-03" } }),
      Lead.findOneAndUpdate({ _id: second._id }, { $set: { toDate: "2027-01-02" } }),
    ]);
    for (const current of await Lead.find({ _id: { $in: [lead._id, second._id] } })) {
      assert.ok(current.toDate >= current.fromDate);
      assert.equal(current.days, leadCalendarDays(current.fromDate, current.toDate));
    }
  });
  await t.test("data migration plans without writes, archives old values, fences edits and is idempotent", async () => {
    const legacyId = new mongoose.Types.ObjectId(); const timestamp = new Date("2026-12-01T10:00:00Z");
    const legacy = { _id: legacyId, company: new mongoose.Types.ObjectId(admin.user.id), createdBy: new mongoose.Types.ObjectId(admin.user.id),
      mobileNumber: "9999999999", customerName: "", leadTime: "", source: "knowlarity", priority: "medium", status: "Enquiry", residents: 2, residency: "outsider",
      strategyPreparedBy: "Legacy free text", leadOwner: new mongoose.Types.ObjectId(admin.user.id), assigned: "undefined sheet value", whatsappSent: false,
      fromDate: new Date("2027-01-01"), toDate: new Date("2027-01-03"), totalDays: 3, createdAt: timestamp, updatedAt: timestamp, __v: 0 };
    await Lead.collection.insertOne(legacy);
    await migrateLeadContract(ctx.mongoose.connection.db);
    assert.equal((await Lead.collection.findOne({ _id: legacyId })).residents, 2);
    const applied = await migrateLeadContract(ctx.mongoose.connection.db, { apply: true }); assert.ok(applied.applied > 0);
    const migrated = await Lead.collection.findOne({ _id: legacyId });
    assert.equal(migrated.residents, "Outsider"); assert.equal(migrated.residentCount, 2); assert.equal(migrated.totalDays, 2); assert.equal(migrated.mobileNumber, "+919999999999");
    assert.equal(migrated.strategyPreparedBy, null); assert.equal(migrated.leadOwner, null); assert.equal(migrated.assigned, null); assert.equal(migrated.whatsapp, null);
    assert.equal(migrated.legacyLeadValues.residents, 2); assert.equal(migrated.legacyLeadValues.strategyPreparedBy, "Legacy free text");
    assert.equal(migrated.createdAt.toISOString(), timestamp.toISOString()); assert.equal(migrated.updatedAt.toISOString(), timestamp.toISOString());
    assert.equal(migrated.leadTime, null); assert.equal(migrated.legacyLeadValues.leadTime, "");
    assert.equal((await migrateLeadContract(ctx.mongoose.connection.db, { apply: true })).applied, 0);
    const editable = await Lead.findById(legacyId);
    editable.remarksFeedback = "An unrelated edit after migration.";
    await editable.save();
    assert.equal((await Lead.findById(legacyId)).remarksFeedback, "An unrelated edit after migration.");
    const blocked = planLeadContractDocument({ ...legacy, legacyLeadValues: { mobileNumber: "different archived phone" } }); assert.equal(blocked.blocked, true);
    const conflictId = new mongoose.Types.ObjectId(); await Lead.collection.insertOne({ ...legacy, _id: conflictId });
    const db = ctx.mongoose.connection.db;
    const racing = { collection(name) { const collection = db.collection(name); return name !== "vercelLeads" ? collection : {
      find: () => collection.find({ _id: conflictId }), updateOne: async (filter, update) => { await collection.updateOne({ _id: conflictId }, { $set: { customerName: "Concurrent edit" }, $inc: { __v: 1 } }); return collection.updateOne(filter, update); },
    }; } };
    const conflict = await migrateLeadContract(racing, { apply: true }); assert.equal(conflict.conflicts, 1);
    assert.equal((await Lead.collection.findOne({ _id: conflictId })).customerName, "Concurrent edit");
  });
});
