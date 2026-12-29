import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { planLeadContractDocument } from "../scripts/lib/leadContractMigration.mjs";
import { startTestApp, client, createUserAndLogin, dayFromToday } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes, LEAD_MANAGEMENT_INDEXES } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { safeRequestLogPath } from "../src/utils/requestLogging.js";
import { recordIntegrationHealth } from "../src/integrations/lead-status.service.js";
import { leadEventIndexesReady } from "../src/integrations/lead-ingestion.service.js";
import { LEAD_EVENT_INDEXES } from "../src/integrations/event-indexes.js";

test("lead migration converts stored string executive IDs to BSON ObjectIds without losing their old values", () => {
  const company = new mongoose.Types.ObjectId(), executive = new mongoose.Types.ObjectId();
  const users = new Map([[String(company), { _id: company, businessName: "Migration audit", role: "ADMIN" }],
    [String(executive), { _id: executive, businessName: "Migration audit", role: "SALES_EXECUTIVE" }]]);
  const record = { company, mobileNumber: "+919876543210", source: "manual", leadOwner: String(executive), strategyPreparedBy: String(executive), __v: 0 };
  const plan = planLeadContractDocument(record, users);
  assert.equal(plan.blocked, false);
  for (const key of ["leadOwner", "strategyPreparedBy"]) {
    assert.equal(plan.set[key]?._bsontype, "ObjectId", key);
    assert.equal(plan.archive[key], String(executive));
  }
  const applied = { ...record, ...plan.set, legacyLeadValues: plan.archive };
  assert.deepEqual(planLeadContractDocument(applied, users).set, {});
});

test("lead paths never log customer phones or arbitrary management IDs", () => {
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/leads/check/+919876543210?private=value" }), "/api/v1/leads/check/:phone");
  assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/leads/manage/private-customer-marker/followups" }), "/api/v1/leads/manage/:id/followups");
});

test("Lead production boundaries accept valid large notes, protect identifiers and keep delayed missed calls resolved", async t => {
  const ctx = await startTestApp({ KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001",
    KNOWLARITY_WEBHOOK_SECRET: "audit-fixture-receiver-secret-00000001" });
  t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Production audit" });
  const api = client(ctx.base, owner.token), root = "/leads/manage";
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
  const { default: Lead } = await import("../src/models/vercelLead.model.js");
  const { default: LegacyLead } = await import("../src/models/lead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  let leadId;

  await t.test("all supported form notes can be saved together and oversized bodies still fail privately", async () => {
    const response = await api("POST", root, { source: "Manual", phoneNumber: "9876543210", conversationSummary: "A".repeat(1900),
      detailedConversation: "B".repeat(1900), closingStrategy: "C".repeat(1900), effortsMadeToday: "D".repeat(900),
      whatsappMessageToBeSent: "E".repeat(1900), remarksFeedback: "F".repeat(1900) });
    assert.equal(response.status, 201); leadId = response.json.data.id;
    const detail = await api("GET", `${root}/${leadId}`);
    assert.equal(detail.json.data.remarksFeedback.length, 1900);
    const update = await api("PATCH", `${root}/${leadId}`, { version: detail.json.data.version, conversationSummary: "G".repeat(1900),
      detailedConversation: "H".repeat(1900), closingStrategy: "I".repeat(1900), effortsMadeToday: "J".repeat(900),
      whatsappMessageToBeSent: "K".repeat(1900), remarksFeedback: "L".repeat(1900) });
    assert.equal(update.status, 200);
    const over = await api("POST", root, { source: "Manual", phoneNumber: "9876543211", remarksFeedback: "Z".repeat(100000) });
    assert.equal(over.status, 413); assert.match(over.headers.get("cache-control"), /no-store/);
    assert.ok(!over.json.stack);
    assert.equal((await api("POST", "/leads", { notes: "X".repeat(15000) })).status, 413, "legacy routes keep their existing request limit");
  });

  await t.test("malformed JSON exposes no parser stack or submitted customer text", async () => {
    const response = await fetch(`${ctx.base}${root}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` }, body: '{"phoneNumber":"private-customer-marker",invalid}' });
    assert.equal(response.status, 400); assert.match(response.headers.get("cache-control"), /no-store/);
    const body = await response.json(); assert.ok(!body.stack); assert.equal(JSON.stringify(body).includes("private-customer-marker"), false);
  });

  await t.test("provider contact IDs are system-owned and rejected by manual create/edit", async () => {
    assert.equal((await api("POST", root, { source: "Manual", phoneNumber: "9876543212", externalContactId: "forged" })).status, 400);
    const record = await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "manual", mobileNumber: "+919876543213", externalContactId: "provider-owned" });
    const detail = await api("GET", `${root}/${record.id}`);
    assert.equal((await api("PATCH", `${root}/${record.id}`, { version: detail.json.data.version, externalContactId: "forged" })).status, 400);
    assert.equal((await Lead.findById(record.id).lean()).externalContactId, "provider-owned");
  });

  await t.test("legacy lead create and edit retain numeric residents, free-text strategy authors and creator ownership", async () => {
    const fleetCount = await Lead.countDocuments({});
    const created = await api("POST", "/leads", { customerName: "Legacy contract customer", mobileNumber: "9876543299",
      vehicleType: "car", residents: 3, strategyPreparedBy: "Previously entered staff name" });
    assert.equal(created.status, 201, created.json.message);
    assert.equal(created.json.data.residents, 3); assert.equal(created.json.data.source, "other");
    assert.equal(created.json.data.strategyPreparedBy, "Previously entered staff name");
    assert.equal(created.json.data.whatsappSent, false); assert.equal(created.json.data.leadOwner._id, owner.user.id);
    const edited = await api("PUT", `/leads/${created.json.data._id}`, { residents: 4, strategyPreparedBy: "Updated legacy author" });
    assert.equal(edited.status, 200, edited.json.message);
    const stored = await LegacyLead.findById(created.json.data._id).lean();
    assert.equal(stored.residents, 4); assert.equal(stored.strategyPreparedBy, "Updated legacy author");
    assert.equal(Object.hasOwn(stored, "residentCount"), false);
    assert.equal(await Lead.countDocuments({}), fleetCount, "legacy operations never create Fleet records");
  });

  await t.test("legacy lead validation errors never log submitted customer values", async () => {
    const messages = [], original = console.error;
    console.error = (...args) => messages.push(args.map(String).join(" "));
    try {
      const response = await api("POST", "/leads", { customerName: "Audit customer", mobileNumber: "+919876543218",
        vehicleType: "private-customer-marker", source: "Manual" });
      assert.equal(response.status, 500);
      assert.equal((await api("POST", `/leads/${leadId}/activity`, { contactType: "private-customer-marker", activitySummary: "Private fixture" })).status, 404);
      const legacy = await LegacyLead.create({ company: owner.user.id, createdBy: owner.user.id, mobileNumber: "+919876543219",
        source: "other", customerName: "Legacy privacy fixture", vehicleType: "car" });
      const activity = await api("POST", `/leads/${legacy.id}/activity`, { contactType: "private-customer-marker", activitySummary: "Private fixture" });
      assert.equal(activity.status, 500);
    } finally { console.error = original; }
    assert.equal(messages.some(message => message.includes("private-customer-marker")), false);
  });

  await t.test("historical cross-business owner references never reveal another business's employee names", async () => {
    const outsider = await createUserAndLogin(ctx.base, { businessName: "Other audit business", role: "SALES_EXECUTIVE" });
    const { insertedId } = await Lead.collection.insertOne({ company: new mongoose.Types.ObjectId(owner.user.id),
      mobileNumber: "+919876543219", source: "manual", status: "Enquiry", leadOwner: new mongoose.Types.ObjectId(outsider.user.id), isDeleted: false, __v: 0 });
    const response = await api("GET", `${root}?phoneNumber=9876543219`);
    assert.equal(response.status, 200); assert.equal(response.json.data.length, 1);
    assert.equal(response.json.data[0].leadOwner, null);
    const detail = await api("GET", `${root}/${insertedId}`);
    assert.equal(detail.status, 200); assert.equal(detail.json.data.leadOwnerName, null);
  });

  await t.test("legacy empty clock values sort by their recorded IST timestamp before pagination", async () => {
    const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await Lead.collection.insertMany([
      { _id: ids[0], leadDate: new Date("2026-12-25T12:30:00Z"), leadTime: "" },
      { _id: ids[1], leadDate: new Date("2026-12-25T00:00:00Z"), leadTime: "14:00" },
      { _id: ids[2], leadDate: new Date("2026-12-25T14:30:00Z"), leadTime: null },
    ].map((record, index) => ({ ...record, company: new mongoose.Types.ObjectId(owner.user.id), customerName: "Legacy time audit",
      mobileNumber: `+91987654323${index}`, source: "manual", isDeleted: false, __v: 0 })));
    const first = await api("GET", `${root}?customerName=Legacy%20time%20audit&sort=newest&limit=2`);
    assert.equal(first.status, 200); assert.deepEqual(first.json.data.map(lead => lead.id), [ids[2], ids[0]].map(String));
    const second = await api("GET", `${root}?customerName=Legacy%20time%20audit&sort=newest&limit=2&page=2`);
    assert.deepEqual(second.json.data.map(lead => lead.id), [String(ids[1])]);
    const oldest = await api("GET", `${root}?customerName=Legacy%20time%20audit&sort=oldest`);
    assert.deepEqual(oldest.json.data.map(lead => lead.id), [ids[1], ids[0], ids[2]].map(String));
  });

  await t.test("an approved legacy booking closes its own enquiry and leaves Fleet enquiries untouched", async () => {
    const fleet = await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "manual", mobileNumber: "+919876543215" });
    const fleetBefore = await Lead.collection.findOne({ _id: fleet._id });
    const record = await LegacyLead.create({ company: owner.user.id, createdBy: owner.user.id, source: "other", mobileNumber: "9876543215",
      customerName: "Legacy booking fixture", vehicleType: "car", residents: 3,
      missedCalls: 2, nextFollowupDate: new Date(Date.now() - 86400000) });
    const vehicle = await api("POST", "/vehicles/create", { vehicleName: "Lead audit Swift", vehicleNumber: "KA01AU0001", manufacturer: "Maruti",
      fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    assert.equal(vehicle.status, 201, vehicle.json.message);
    assert.equal((await api("PUT", `/vehicles/update/${vehicle.json.data._id}`, { pricePerDay: 1000 })).status, 200);
    const booking = await api("POST", "/leads/create", { customerName: "Audit customer", mobileNumber: "9876543215", tripType: "local",
      fromDate: dayFromToday(2), toDate: dayFromToday(4), flexibleTime: true, pickupTime: "10:00 AM", dropTime: "10:00 AM",
      vehicleId: vehicle.json.data._id, vehicleType: "car", paymentMethod: "cash", paymentDate: dayFromToday(-1), paymentTime: "10:00" });
    assert.equal(booking.status, 201, booking.json.message);
    const saved = await LegacyLead.findById(record.id).lean();
    assert.equal(String(booking.json.booking.lead), record.id);
    assert.equal(saved.status, "Booking confirmed");
    assert.equal(saved.nextFollowupDate, null); assert.equal(saved.isBookingCreated, true);
    assert.equal(saved.missedCalls, 2); assert.equal(saved.residents, 3);
    assert.equal(String(saved.bookingId), booking.json.booking._id);
    assert.equal(String(booking.json.booking.createdBy), owner.user.id);
    assert.equal(Object.hasOwn(saved, "missedCall"), false); assert.equal(Object.hasOwn(saved, "needsCallAgain"), false);
    assert.deepEqual(await Lead.collection.findOne({ _id: fleet._id }), fleetBefore);
  });

  await t.test("booking by phone preserves ambiguous enquiries and previously closed leads", async () => {
    const vehicle = await api("POST", "/vehicles/create", { vehicleName: "Lead matching audit", vehicleNumber: "KA01AU0002", manufacturer: "Maruti",
      fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    assert.equal(vehicle.status, 201, vehicle.json.message);
    assert.equal((await api("PUT", `/vehicles/update/${vehicle.json.data._id}`, { pricePerDay: 1000 })).status, 200);
    for (const [index, statuses] of [[0, ["Enquiry", "Negotiation"]], [1, ["Deal lost"]], [2, ["Enquiry"]]]) {
      const phone = `+91987654321${6 + index}`;
      const originals = await LegacyLead.create(statuses.map(status => ({ company: owner.user.id, createdBy: owner.user.id,
        mobileNumber: phone, source: "other", customerName: "Legacy independent enquiry", vehicleType: "car",
        status, strategyForClosing: "Preserve this enquiry",
        ...(index === 2 ? { fromDate: dayFromToday(2), toDate: dayFromToday(4) } : {}) })));
      const booking = await api("POST", "/leads/create", { customerName: "Independent booking", mobileNumber: phone, tripType: "local",
        fromDate: dayFromToday(10 + index * 4), toDate: dayFromToday(12 + index * 4), flexibleTime: true, pickupTime: "10:00 AM", dropTime: "10:00 AM",
        vehicleId: vehicle.json.data._id, vehicleType: "car", paymentMethod: "cash", paymentDate: dayFromToday(-1), paymentTime: "10:00" });
      assert.equal(booking.status, 201, booking.json.message);
      assert.equal(originals.some(original => original.id === String(booking.json.booking.lead)), false);
      for (const original of originals) {
        const saved = await LegacyLead.findById(original.id).lean();
        assert.equal(saved.status, original.status); assert.equal(saved.strategyForClosing, "Preserve this enquiry");
        assert.equal(saved.isBookingCreated, false);
      }
    }
  });

  await t.test("employee bookings resolve their own enquiry across the existing creator company stamps", async () => {
    const executive = await createUserAndLogin(ctx.base, { businessName: "Production audit", role: "SALES_EXECUTIVE" });
    const { default: User } = await import("../src/models/user.model.js");
    await User.updateOne({ _id: executive.user.id }, { $set: { createdBy: owner.user.id } });
    assert.equal((await api("PUT", "/auth/roles/SALES_EXECUTIVE/permissions", { permissions: { "page.bookings.create": true } })).status, 200);
    const record = await LegacyLead.create({ company: executive.user.id, createdBy: executive.user.id, leadOwner: executive.user.id,
      mobileNumber: "9876543220", source: "other", customerName: "Legacy employee enquiry", vehicleType: "car", nextFollowupDate: new Date() });
    const vehicle = await api("POST", "/vehicles/create", { vehicleName: "Employee audit Swift", vehicleNumber: "KA01AU0003", manufacturer: "Maruti",
      fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    assert.equal(vehicle.status, 201, vehicle.json.message);
    assert.equal((await api("PUT", `/vehicles/update/${vehicle.json.data._id}`, { pricePerDay: 1000 })).status, 200);
    const booking = await client(ctx.base, executive.token)("POST", "/leads/create", { customerName: "Employee enquiry", mobileNumber: "9876543220",
      tripType: "local", fromDate: dayFromToday(20), toDate: dayFromToday(22), flexibleTime: true, pickupTime: "10:00 AM", dropTime: "10:00 AM",
      vehicleId: vehicle.json.data._id, vehicleType: "car", paymentMethod: "cash", paymentDate: dayFromToday(-1), paymentTime: "10:00" });
    assert.equal(booking.status, 201, booking.json.message); assert.equal(String(booking.json.booking.lead), record.id);
    const saved = await LegacyLead.findById(record.id).lean();
    assert.equal(saved.status, "Booking confirmed"); assert.equal(saved.nextFollowupDate, null);
    assert.equal(String(booking.json.booking.createdBy), executive.user.id); assert.equal(String(saved.leadOwner), executive.user.id);
    assert.equal(String(saved.createdBy), executive.user.id); assert.equal(saved.isBookingCreated, true);
  });

  await t.test("explicit lead bookings preserve legacy Indian snapshots and international country codes", async () => {
    const vehicle = await api("POST", "/vehicles/create", { vehicleName: "Snapshot audit Swift", vehicleNumber: "KA01AU0004", manufacturer: "Maruti",
      fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5 });
    assert.equal(vehicle.status, 201, vehicle.json.message);
    assert.equal((await api("PUT", `/vehicles/update/${vehicle.json.data._id}`, { pricePerDay: 1000 })).status, 200);
    for (const [index, phone, snapshot] of [[0, "+919876543224", "9876543224"], [1, "+6581234567", "+6581234567"]]) {
      const record = await LegacyLead.create({ company: owner.user.id, createdBy: owner.user.id, mobileNumber: phone,
        source: "other", customerName: "Snapshot audit", vehicleType: "car" });
      const booking = await api("PUT", `/leads/${record.id}/create-booking`, { vehicleId: vehicle.json.data._id,
        fromDate: dayFromToday(30 + index * 4), toDate: dayFromToday(32 + index * 4), totalDays: 2, bookingAmount: 0, paymentMethod: "cash" });
      assert.equal(booking.status, 201, booking.json.message);
      assert.equal(booking.json.data.mobileNumber, snapshot); assert.equal((await LegacyLead.findById(record.id)).mobileNumber, phone);
    }
  });

  await t.test("a delayed call joins the history without reopening resolved reminders; a newer missed call does", async () => {
    const record = await Lead.create({ company: owner.user.id, createdBy: owner.user.id, source: "manual", mobileNumber: "+919876543214",
      missedCall: true, needsCallAgain: true, missedCalls: 1 });
    const detail = await api("GET", `${root}/${record.id}`);
    assert.equal((await api("POST", `${root}/${record.id}/contacted`, { version: detail.json.data.version })).status, 200);
    const contacted = await Lead.findById(record.id).lean();
    const payload = { type: "CDR", Call_Type: "Incoming", uuid: "audit-late-call", caller_id: "+919876543214", dispnumber: "+919876500001",
      start_time: new Date(Date.now() - 86400000).toISOString(), business_call_type: "Agent Missed", call_duration: 0 };
    const response = await fetch(`${ctx.base}/leads/integrations/webhooks/knowlarity?token=audit-fixture-receiver-secret-00000001`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    const updated = await Lead.findById(record.id).lean();
    assert.deepEqual([updated.missedCall, updated.needsCallAgain, updated.missedCalls, updated.status], [false, false, 2, contacted.status]);
    assert.deepEqual(updated.lastContactedDate, contacted.lastContactedDate); assert.deepEqual(updated.lastActivityAt, contacted.lastActivityAt);
    assert.equal(await Event.countDocuments({ provider: "knowlarity", externalEventId: "audit-late-call", status: "processed" }), 1);
    payload.uuid = "audit-new-call"; payload.start_time = new Date(Date.now() + 1000).toISOString();
    const fresh = await fetch(`${ctx.base}/leads/integrations/webhooks/knowlarity?token=audit-fixture-receiver-secret-00000001`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(fresh.status, 200); const missed = await Lead.findById(record.id).lean(); assert.deepEqual([missed.missedCall, missed.needsCallAgain, missed.missedCalls], [true, true, 3]);
    assert.equal(await Lead.countDocuments({ mobileNumber: "+919876543214" }), 1);
  });

  await t.test("out-of-order operational observations cannot replace newer verification, receipt or error evidence", async () => {
    const { default: Health } = await import("../src/models/leadIntegrationHealth.model.js");
    const user = { _id: new mongoose.Types.ObjectId(owner.user.id), businessName: "Production audit" }, config = { provider: "wati" };
    const newer = new Date(), older = new Date(newer.getTime() - 60000);
    await recordIntegrationHealth(config, user, { apiCheckedAt: newer, apiConfigKey: "rotated", apiVerified: false,
      lastError: { operation: "verification", code: "authentication_failed", at: newer } });
    await recordIntegrationHealth(config, user, { apiCheckedAt: older, apiConfigKey: "outdated", apiVerified: true,
      lastError: { operation: "verification", code: "unavailable", at: older } });
    await recordIntegrationHealth(config, user, { lastWebhookAt: newer, lastWebhookConfigKey: "current-receiver" });
    await recordIntegrationHealth(config, user, { lastWebhookAt: older, lastWebhookConfigKey: "old-receiver" });
    await recordIntegrationHealth(config, user, { lastSyncAt: newer });
    await recordIntegrationHealth(config, user, { lastSyncAt: older });
    const observed = (await Health.findById(user._id).lean()).providers.wati;
    assert.equal(observed.apiConfigKey, "rotated"); assert.equal(observed.apiVerified, false);
    assert.equal(observed.lastError.code, "authentication_failed"); assert.equal(observed.lastWebhookConfigKey, "current-receiver");
    assert.equal(observed.lastWebhookAt.toISOString(), newer.toISOString()); assert.equal(observed.lastSyncAt.toISOString(), newer.toISOString());
  });

  await t.test("ingestion rejects named indexes with missing uniqueness, wrong keys or weaker partial constraints", async () => {
    const cases = [
      { collection: Lead.collection, expected: LEAD_MANAGEMENT_INDEXES.find(index => index.name === "unique_external_lead"), narrower: { externalLeadId: { $type: "string" }, isDeleted: false } },
      { collection: Event.collection, expected: LEAD_EVENT_INDEXES.find(index => index.name === "unique_lead_provider_event"), narrower: { kind: "event", status: "processed" } },
    ];
    const payload = { type: "CDR", Call_Type: "Incoming", uuid: "audit-index-drift", caller_id: "+919876543215", dispnumber: "+919876500001",
      start_time: new Date().toISOString(), business_call_type: "Agent Missed", call_duration: 0 };
    for (const { collection, expected, narrower } of cases) {
      const { key, ...options } = expected;
      for (const variant of [{ ...expected, unique: false }, { ...expected, partialFilterExpression: narrower }, { ...expected, key: { ...key, isDeleted: 1 } }]) {
        await collection.dropIndex(options.name);
        const { key: driftedKey, ...driftedOptions } = variant;
        await collection.createIndex(driftedKey, driftedOptions);
        try {
          assert.equal(await leadEventIndexesReady(), false, `${options.name} must validate its definition`);
          const response = await fetch(`${ctx.base}/leads/integrations/webhooks/knowlarity?token=audit-fixture-receiver-secret-00000001`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
          });
          assert.equal(response.status, 503);
          if (collection === Lead.collection) {
            const received = await api("POST", `${root}/ingest`, { source: "Knowlarity", phoneNumber: "+919876543215", externalLeadId: payload.uuid, eventTime: payload.start_time });
            assert.equal(received.status, 503);
          }
          assert.equal(await Lead.countDocuments({ externalLeadId: payload.uuid }), 0);
          assert.equal(await Event.countDocuments({ externalEventId: payload.uuid }), 0);
        } finally {
          await collection.dropIndex(options.name);
          await collection.createIndex(key, options);
        }
      }
    }
    assert.equal(await leadEventIndexesReady(), true);
    // Reapplying additive migrations preserves unrelated indexes and records.
    await Lead.collection.createIndex({ company: 1, remarksFeedback: 1 }, { name: "audit_existing_index" });
    const counts = [await Lead.countDocuments(), await Event.countDocuments()];
    await applyLeadManagementIndexes(ctx.mongoose.connection.db); await applyLeadEventIndexes(ctx.mongoose.connection.db);
    assert.equal(await Lead.collection.indexExists("audit_existing_index"), true);
    assert.deepEqual([await Lead.countDocuments(), await Event.countDocuments()], counts);
  });
});
