import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyLeadManagementIndexes } from "../scripts/migrate-lead-indexes.mjs";
import { applyLeadEventIndexes } from "../scripts/migrate-lead-event-indexes.mjs";
import { migrateLeadContract } from "../scripts/migrate-lead-contract.mjs";
import { LEAD_SALES_ROLE } from "../shared/leadManagement.mjs";

test("Fleet details, writes, history and webhooks stay isolated from all legacy Lead data", async t => {
  const ctx = await startTestApp({ KNOWLARITY_ENABLED: "true", KNOWLARITY_NUMBER: "+919876500001",
    KNOWLARITY_WEBHOOK_SECRET: "isolation-fixture-receiver-secret-000001" }, { monitorCommands: true });
  t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Isolated Fleet fixtures" });
  const executive = await createUserAndLogin(ctx.base, { businessName: "Isolated Fleet fixtures", role: LEAD_SALES_ROLE });
  process.env.LEAD_INTEGRATION_USER_ID = owner.user.id;
  const api = client(ctx.base, owner.token), db = ctx.mongoose.connection.db;
  const { default: FleetLead } = await import("../src/models/vercelLead.model.js");
  const { default: LegacyLead } = await import("../src/models/lead.model.js");
  const { default: Event } = await import("../src/models/leadIntegrationEvent.model.js");
  const { default: Health } = await import("../src/models/leadIntegrationHealth.model.js");
  const id = new ctx.mongoose.Types.ObjectId(), actor = new ctx.mongoose.Types.ObjectId(owner.user.id);
  assert.equal(FleetLead.collection.name, "vercelLeads");
  assert.equal(LegacyLead.collection.name, "leads");
  assert.equal(FleetLead.collection.collectionName, "vercelLeads");
  assert.equal(LegacyLead.collection.collectionName, "leads");
  assert.notEqual(FleetLead.schema, LegacyLead.schema);
  assert.equal(FleetLead.db, LegacyLead.db);
  assert.equal(Event.schema.path("lead").options.ref, "VercelLead");
  const oldNames = ["leads", "leadintegrationevents", "leadintegrationhealths", "leadactivities", "leadhistories"];
  await db.collection(oldNames[0]).insertOne({ _id: id, company: actor, createdBy: actor, source: "website",
    mobileNumber: "+919876543210", customerName: "Legacy website customer", strategyPreparedBy: "", leadOwner: "Legacy employee text",
    status: "Enquiry", priority: "high", missedCall: true, needsCallAgain: true,
    leadDate: new Date(), createdAt: new Date(), nextFollowupDate: new Date(Date.now() - 86400000),
    notes: [], detailedConversation: [], isDeleted: false, legacyMarker: "preserve verbatim" });
  await db.collection(oldNames[1]).insertOne({ businessName: owner.user.businessName || "Isolated Fleet fixtures", provider: "knowlarity",
    externalEventId: "isolation-call-1", lead: id, status: "processed", legacyMarker: "old receipt" });
  await db.collection(oldNames[2]).insertOne({ _id: actor, legacyMarker: "old health" });
  const before = await Promise.all(oldNames.map(name => db.collection(name).find({}).toArray()));
  const oldIndexes = await db.collection("leads").indexes();
  const forbidden = [];
  const monitor = event => {
    const cmd = event.command;
    for (const key of ["find", "aggregate", "insert", "update", "delete", "findAndModify", "createIndexes", "drop", "dropIndexes", "renameCollection"]) {
      if (oldNames.includes(cmd[key])) forbidden.push({ command: event.commandName, collection: cmd[key] });
    }
  };
  const mongo = ctx.mongoose.connection.getClient();
  mongo.on("commandStarted", monitor);
  t.after(() => mongo.off("commandStarted", monitor));

  await t.test("empty Fleet list and details never fall back to existing website leads", async () => {
    const zeroStats = { totalLeads: 0, todaysLeads: 0, bookingConfirmed: 0, pendingFollowUps: 0,
      overdueFollowUps: 0, missedCalls: 0, dealLost: 0, newLeads: 0 };
    for (const query of ["", "?q=Legacy", "?phoneNumber=9876543210", "?source=website&status=Enquiry&priority=high",
      "?source=knowlarity", "?status=Enquiry", "?priority=high", `?leadOwner=${executive.user.id}`, "?leadOwner=unassigned",
      "?from=2026-12-01&to=2026-12-31", "?createdFrom=2026-12-01&createdTo=2026-12-31", "?followUpDate=2026-12-27",
      ...["today", "mine", "unassigned", "due", "pending", "missed", "overdue", "booked", "lost"].map(view => `?view=${view}`),
      ...["newest", "oldest", "followup", "followup_desc"].map(sort => `?sort=${sort}`), "?page=2&limit=1&sort=followup"]) {
      const list = await api("GET", `/leads/manage${query}`);
      assert.equal(list.status, 200, query); assert.deepEqual(list.json.data, [], query);
      assert.deepEqual(list.json.pagination, { page: query.includes("page=2") ? 2 : 1,
        limit: query.includes("limit=1") ? 1 : 25, total: 0, pages: 1 }, query);
      const stats = await api("GET", `/leads/manage/stats${query}`);
      assert.equal(stats.status, 200, query); assert.deepEqual(stats.json.data, zeroStats, query);
    }
    assert.equal((await api("GET", `/leads/manage/${id}?historyPage=1`)).status, 404);
  });
  await t.test("Fleet updates, conversations and follow-ups reject legacy lead IDs", async () => {
    for (const [method, suffix, body] of [
      ["PATCH", "", { version: 0, name: "Do not change legacy", detailedConversation: "Do not attach this" }],
      ["PUT", "", { version: 0, leadOwner: executive.user.id, status: "Booking Confirmed" }],
      ["POST", "/followups", { version: 0, type: "call", message: "Do not attach this follow-up", missedCall: true }],
      ["POST", "/contacted", { version: 0 }],
    ]) assert.equal((await api(method, `/leads/manage/${id}${suffix}`, body)).status, 404, method + suffix);
    assert.deepEqual(forbidden, []);
  });
  await t.test("safe collection and index initialization leaves Fleet leads empty", async () => {
    await FleetLead.createCollection();
    await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
    assert.equal(await FleetLead.countDocuments({}), 0);
    assert.deepEqual(await db.listCollections({ name: "vercelLeads" }, { nameOnly: true }).toArray(), [
      { name: "vercelLeads", type: "collection" },
    ]);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name);
    assert.ok(names.includes("leads"), "the original leads collection still exists");
    assert.deepEqual(names.filter(name => name.toLowerCase() === "vercelleads"), ["vercelLeads"],
      "only the exact case-sensitive Fleet collection is initialized");
    const indexes = await FleetLead.collection.indexes();
    for (const field of ["mobileNumber", "source", "status", "priority", "leadOwner", "nextFollowupDate", "createdAt"]) {
      assert.ok(indexes.some(index => Object.hasOwn(index.key, field)), field);
    }
    assert.equal(indexes.some(index => index.unique && Object.hasOwn(index.key, "mobileNumber")), false);
    assert.deepEqual(forbidden, []);
  });
  let fleetId;
  await t.test("create, exact detail URL, edit, follow-up and contact work on vercelLeads", async () => {
    const created = await api("POST", "/leads/manage", { source: "Manual", phoneNumber: "9876543212" });
    assert.equal(created.status, 201, JSON.stringify(created.json)); fleetId = created.json.data.id;
    assert.match(fleetId, /^[a-f\d]{24}$/i);
    let detail = await api("GET", `/leads/manage/${fleetId}?historyPage=1`);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.data.id, fleetId); assert.equal(detail.json.data.history.page, 1);
    assert.equal(detail.json.data.strategyPreparedBy, null);
    const edited = await api("PATCH", `/leads/manage/${fleetId}`, { version: detail.json.data.version, name: "Fleet customer", fromDate: "2027-01-01", toDate: "2027-01-03" });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    detail = await api("GET", `/leads/manage/${fleetId}?historyPage=1`);
    assert.equal(detail.json.data.days, 2);
    const followup = await api("POST", `/leads/manage/${fleetId}/followups`, { version: detail.json.data.version, message: "Contact made", type: "call" });
    assert.equal(followup.status, 201, JSON.stringify(followup.json));
    detail = await api("GET", `/leads/manage/${fleetId}?historyPage=1`);
    assert.ok(detail.json.data.notes.some(note => note.message === "Contact made"));
    assert.equal((await api("POST", `/leads/manage/${fleetId}/contacted`, { version: detail.json.data.version })).status, 200);
    assert.ok(await FleetLead.exists({ _id: fleetId }));
  });
  await t.test("assignment, status, conversation and missed-call actions keep Fleet IDs and history", async () => {
    const detail = async () => (await api("GET", `/leads/manage/${fleetId}?historyPage=1`)).json.data;
    let lead = await detail();
    const next = new Date(Date.now() + 86400000).toISOString();
    const updated = await api("PATCH", `/leads/manage/${fleetId}`, { version: lead.version,
      leadOwner: executive.user.id, strategyPreparedBy: executive.user.id, status: "Negotiation",
      nextFollowUpDate: next, detailedConversation: "Fleet-only customer conversation." });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    lead = await detail();
    assert.equal(lead.leadOwner, executive.user.id); assert.equal(lead.strategyPreparedBy, executive.user.id);
    assert.equal(lead.status, "Negotiation"); assert.equal(lead.nextFollowUpDate, next);
    assert.equal(lead.detailedConversation.at(-1).message, "Fleet-only customer conversation.");
    assert.ok(lead.notes.some(note => note.assignmentChanged && note.leadOwnerAfter?._id === executive.user.id));
    const lastContact = lead.lastContactedDate;
    const missed = await api("POST", `/leads/manage/${fleetId}/followups`, { version: lead.version,
      type: "call", message: "Fleet-only missed call.", missedCall: true, nextFollowUpDate: next });
    assert.equal(missed.status, 201, JSON.stringify(missed.json));
    lead = await detail();
    assert.equal(lead.missedCall, true); assert.equal(lead.needToCallAgain, true);
    assert.equal(lead.lastContactedDate, lastContact); assert.equal(lead.missedCalls, 1);
    assert.equal((await api("POST", `/leads/manage/${fleetId}/contacted`, { version: lead.version })).status, 200);
    lead = await detail();
    assert.equal(lead.missedCall, false); assert.equal(lead.needToCallAgain, false); assert.equal(lead.missedCalls, 1);
    assert.equal(lead.updatedBy, owner.user.id);
    const closed = await api("PATCH", `/leads/manage/${fleetId}`, { version: lead.version,
      status: "Booking Confirmed", nextActionItem: "Booked - Operations handover" });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    lead = await detail(); assert.equal(lead.nextFollowUpDate, null);
    const stats = (await api("GET", "/leads/manage/stats")).json.data;
    assert.equal(stats.totalLeads, 1); assert.equal(stats.bookingConfirmed, 1);
    assert.equal(stats.pendingFollowUps, 0); assert.equal(stats.overdueFollowUps, 0);
    assert.deepEqual(forbidden, []);
  });
  await t.test("history pages are string query parameters and malformed IDs/pages fail explicitly", async () => {
    for (const suffix of ["", "?historyPage=1", "?historyPage=2"]) assert.equal((await api("GET", `/leads/manage/${fleetId}${suffix}`)).status, 200);
    for (const suffix of ["?historyPage=0", "?historyPage=abc", "?historyPage=-1", "?historyPage=1.5", "?historyPage=100001", "?historyPage[x]=1"]) {
      const result = await api("GET", `/leads/manage/${fleetId}${suffix}`);
      assert.equal(result.status, 400, suffix); assert.notEqual(result.json.message, "Invalid lead request.");
    }
    const friendly = (await FleetLead.findById(fleetId)).leadId;
    assert.equal((await api("GET", `/leads/manage/${friendly}?historyPage=1`)).status, 400);
    assert.equal((await api("GET", "/leads/manage/not-an-object-id?historyPage=1")).status, 400);
    assert.equal((await client(ctx.base)("GET", `/leads/manage/${fleetId}?historyPage=1`)).status, 401);
  });
  await t.test("new provider receipts target Fleet leads and ignore old collection identities", async () => {
    const payload = { type: "CDR", Call_Type: "Incoming", uuid: "isolation-call-1", caller_id: "+919876543210",
      dispnumber: "+919876500001", start_time: new Date().toISOString(), business_call_type: "Agent Missed", call_duration: 0 };
    const send = () => fetch(`${ctx.base}/leads/integrations/webhooks/knowlarity?token=isolation-fixture-receiver-secret-000001`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    const first = await send(); assert.equal(first.status, 200, await first.text());
    const received = await FleetLead.findOne({ mobileNumber: "+919876543210" }).lean();
    assert.ok(received); assert.notEqual(String(received._id), String(id)); assert.equal(received.customerName, null);
    assert.equal(received.missedCalls, 1); assert.equal(received.missedCall, true);
    const repeat = await send(); assert.equal(repeat.status, 200);
    assert.equal((await repeat.json()).replayed, 1);
    assert.equal(await Event.countDocuments({ externalEventId: payload.uuid }), 1);
    assert.equal(String((await Event.findOne({ externalEventId: payload.uuid })).lead), String(received._id));
    assert.equal(await Health.countDocuments(), 1);
    assert.equal((await api("GET", "/leads/manage")).json.pagination.total, 2);
    assert.equal((await api("GET", "/leads/manage/stats")).json.data.totalLeads, 2);
    assert.equal((await api("GET", "/leads/manage?q=Legacy%20website%20customer")).json.pagination.total, 0);
    const detail = await api("GET", `/leads/manage/${received._id}?historyPage=1`);
    assert.equal(detail.status, 200); assert.equal(detail.json.data.integrationActivity.length, 1);
  });
  await t.test("API ingestion, duplicate detection and activity review use only Fleet enquiry IDs", async () => {
    const payload = { source: "Wati", phoneNumber: "9876543210", externalLeadId: "isolation-api-1", eventTime: new Date().toISOString() };
    const created = await api("POST", "/leads/manage/ingest", payload);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const newId = created.json.data.id; assert.notEqual(newId, String(id));
    assert.ok(await FleetLead.exists({ _id: newId }));
    const replay = await api("POST", "/leads/manage/ingest", payload);
    assert.equal(replay.status, 200); assert.equal(replay.json.replayed, true); assert.equal(replay.json.data.id, newId);
    assert.equal(await FleetLead.countDocuments({ source: "wati", externalLeadId: payload.externalLeadId }), 1);
    // Only messages can await review; calls always become their own lead.
    const candidates = await FleetLead.find({ mobileNumber: "+919876543210", isDeleted: false }).select("_id createdBy").lean();
    const { businessName } = await Event.findOne({ kind: "event" }).lean();
    await Event.create({ kind: "event", businessName, provider: "wati", source: "wati", externalEventId: "isolation-review-message",
      phoneNumber: "+919876543210", eventType: "incoming_message", eventTimestamp: new Date(), status: "needs_review",
      reviewReason: "multiple_active_enquiries", candidateLeads: candidates.map(lead => lead._id), createdBy: candidates[0].createdBy });
    const reviews = await api("GET", "/leads/integrations/reviews");
    assert.equal(reviews.status, 200); assert.equal(reviews.json.pagination.total, 1);
    const review = reviews.json.data[0]; assert.equal(review.candidateLeads.length, 2);
    assert.ok(review.candidateLeads.every(candidate => String(candidate._id) !== String(id)));
    const resolvePath = `/leads/integrations/reviews/${review._id}/resolve`;
    assert.equal((await api("POST", resolvePath, { leadId: String(id) })).status, 400);
    assert.equal((await Event.findById(review._id)).status, "needs_review");
    assert.equal((await api("POST", resolvePath, { leadId: newId })).status, 200);
    const event = await Event.findById(review._id);
    assert.equal(event.status, "processed"); assert.equal(String(event.lead), newId);
    const detail = await api("GET", `/leads/manage/${newId}?historyPage=1`);
    assert.equal(detail.status, 200); assert.equal(detail.json.data.integrationActivity[0]._id, review._id);
    assert.deepEqual(forbidden, []);
  });
  await t.test("Fleet migration and index commands cannot read, copy or modify legacy leads", async () => {
    await migrateLeadContract(db); await migrateLeadContract(db, { apply: true });
    await applyLeadManagementIndexes(db); await applyLeadEventIndexes(db);
    assert.deepEqual(forbidden, []);
  });
  await t.test("optional invalid reference values do not reproduce the population 400 or mutate stored data", async () => {
    const badId = new ctx.mongoose.Types.ObjectId();
    await FleetLead.collection.insertOne({ _id: badId, company: actor, createdBy: actor, source: "manual", mobileNumber: "+919876543213",
      strategyPreparedBy: "", leadOwner: "Old free text", isDeleted: false,
      notes: [{ message: "Earlier activity", addedBy: "", leadOwnerBefore: "Unknown employee" }], detailedConversation: [] });
    const raw = await FleetLead.collection.findOne({ _id: badId });
    const detail = await api("GET", `/leads/manage/${badId}?historyPage=1`);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.data.strategyPreparedByName, null); assert.equal(detail.json.data.leadOwnerName, null);
    assert.equal(detail.json.data.notes[0].addedBy, null);
    assert.equal((await api("GET", "/leads/manage")).status, 200);
    assert.deepEqual(await FleetLead.collection.findOne({ _id: badId }), raw);
  });
  mongo.off("commandStarted", monitor);
  assert.deepEqual(forbidden, []);
  assert.deepEqual(await Promise.all(oldNames.map(name => db.collection(name).find({}).toArray())), before);
  assert.deepEqual(await db.collection("leads").indexes(), oldIndexes);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name);
  assert.ok(names.includes("leads"), "Fleet operations never rename or delete the original collection");
  assert.deepEqual(names.filter(name => name.toLowerCase() === "vercelleads"), ["vercelLeads"],
    "no operation or migration creates a lowercase collection alias");
});
