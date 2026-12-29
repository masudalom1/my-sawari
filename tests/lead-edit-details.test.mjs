import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { LEAD_SALES_ROLE } from "../shared/leadManagement.mjs";

test("Edit Lead serves MongoDB IDs, complete Sheet data and correct HTTP errors", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const owner = await createUserAndLogin(ctx.base, { businessName: "Edit lead contract fixtures" });
  const executive = await createUserAndLogin(ctx.base, { businessName: "Edit lead contract fixtures", role: LEAD_SALES_ROLE });
  const api = client(ctx.base, owner.token), root = "/leads/manage";
  const { default: VercelLead } = await import("../src/models/vercelLead.model.js");
  const values = {
    date: "2026-12-27", time: "10:42", source: "Manual", name: "Edit contract customer",
    phoneNumber: "+91 98765 43210", vehicleRequired: "Hatchback", fromDate: "2027-02-01", toDate: "2027-02-03",
    residents: "Local", whatsapp: "Yes", priority: "High", leadOwner: executive.user.id,
    needToCallAgain: true, missedCall: true, status: "Negotiation", conversationSummary: "Discussed rental options",
    detailedConversation: "Customer requested a quotation", closingStrategy: "Follow up after quotation",
    objection: "Price", lastContactedDate: "2026-12-26T10:00:00+05:30",
    nextFollowUpDate: new Date(Date.now() + 86400000).toISOString(), nextActionItem: "Send Quotation",
    mondayLead: true, longBookingLead: true, strategyPreparedBy: executive.user.id,
    reasonForNotClosing: "Price too high", effortsMadeToday: "Discussed available options",
    reasonForDealLoss: "Price high", whatsappMessageToBeSent: "Your quotation draft",
    remarksFeedback: "Call at the agreed time", feedbackBy: "Fixture reviewer", assigned: null,
  };
  let id;
  await t.test("list ID opens the same full 33-field document with and without historyPage", async () => {
    assert.equal(Object.keys(values).length + 1, 33, "days is server-calculated");
    const created = await api("POST", root, values);
    assert.equal(created.status, 201, JSON.stringify(created.json)); id = created.json.data.id;
    assert.match(id, /^[a-f\d]{24}$/i); assert.notEqual(id, created.json.data.leadId);
    const list = await api("GET", `${root}?q=Edit%20contract%20customer`);
    assert.equal(list.status, 200); assert.equal(list.json.data.length, 1);
    const row = list.json.data[0]; assert.equal(row.id, id); assert.equal(row._id, id);
    assert.equal(String((await VercelLead.findById(id))._id), id);
    for (const query of ["", "?historyPage=1"]) {
      const result = await api("GET", `${root}/${row.id}${query}`);
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.success, true); const lead = result.json.data;
      for (const key of [...Object.keys(values), "days"]) assert.ok(Object.hasOwn(lead, key), key);
      assert.equal(lead.id, id); assert.equal(lead._id, id); assert.equal(lead.history.page, 1);
      assert.equal(lead.name, values.name); assert.equal(lead.phoneNumber, "+919876543210");
      assert.equal(lead.source, "manual"); assert.equal(lead.priority, "high"); assert.equal(lead.days, 2);
      assert.equal(lead.leadOwner, executive.user.id); assert.equal(lead.strategyPreparedBy, executive.user.id);
      assert.equal(lead.detailedConversation[0].message, values.detailedConversation);
      const creator = await ctx.mongoose.model("User").findById(owner.user.id).select("fullName").lean();
      assert.equal(lead.createdBy, owner.user.id); assert.ok(creator.fullName); assert.equal(lead.createdByName, creator.fullName);
      assert.equal(lead.whatsappMessageToBeSent, values.whatsappMessageToBeSent);
      assert.equal(lead.assigned, null);
    }
  });
  await t.test("string query validation and static routes remain explicit and bounded", async () => {
    for (const page of ["0", "-1", "1.5", "NaN", "100001", ""]) {
      const result = await api("GET", `${root}/${id}?historyPage=${page}`);
      assert.equal(result.status, 400); assert.match(result.json.message, /historyPage/);
    }
    for (const query of ["?historyPage=1&historyPage=2", "?historyPage[x]=1", "?historyLimit=20"]) {
      assert.equal((await api("GET", `${root}/${id}${query}`)).status, 400);
    }
    for (const invalid of ["LD123456", "9876543210", "provider-message-id"]) {
      const result = await api("GET", `${root}/${invalid}?historyPage=1`);
      assert.equal(result.status, 400); assert.equal(result.json.message, "Invalid lead ID.");
    }
    for (const suffix of ["stats", "options", "sales-executives"]) assert.equal((await api("GET", `${root}/${suffix}`)).status, 200);
  });
  await t.test("authentication, permission and missing-document statuses keep their meaning", async () => {
    assert.equal((await client(ctx.base)("GET", `${root}/${id}?historyPage=1`)).status, 401);
    assert.equal((await client(ctx.base, executive.token)("GET", `${root}/${id}?historyPage=1`)).status, 403);
    assert.equal((await api("GET", `${root}/${new ctx.mongoose.Types.ObjectId()}?historyPage=1`)).status, 404);
  });
  await t.test("the original stored-reference failure returns 200 without repairing data on GET", async () => {
    const { default: User } = await import("../src/models/user.model.js");
    await assert.rejects(User.populate({ strategyPreparedBy: "" }, { path: "strategyPreparedBy", model: User }),
      error => error instanceof ctx.mongoose.Error.CastError && error.path === "_id",
      "populating the old free-text default as a User reproduces the original cast failure");
    const rawId = new ctx.mongoose.Types.ObjectId(), actor = new ctx.mongoose.Types.ObjectId(owner.user.id);
    await VercelLead.collection.insertOne({ _id: rawId, company: actor, createdBy: actor, source: "manual",
      mobileNumber: "+919876543211", strategyPreparedBy: "", leadOwner: "Previous employee text", isDeleted: false,
      notes: [{ message: "Historical note", addedBy: "", leadOwnerBefore: "Previous employee text" }], detailedConversation: [] });
    const before = await VercelLead.collection.findOne({ _id: rawId });
    for (const suffix of ["", "?historyPage=1"]) {
      const result = await api("GET", `${root}/${rawId}${suffix}`);
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.data.leadOwner, null); assert.equal(result.json.data.strategyPreparedBy, null);
      assert.equal(result.json.data.notes[0].addedBy, null);
    }
    assert.deepEqual(await VercelLead.collection.findOne({ _id: rawId }), before);
  });
  await t.test("unexpected database and server failures return sanitized 500 responses", async () => {
    const original = VercelLead.findOne;
    try {
      for (const error of [new ctx.mongoose.Error.CastError("ObjectId", "private-storage-value", "_id"),
        new ctx.mongoose.Error.ValidationError(), new Error("private-storage-value")]) {
        VercelLead.findOne = () => { throw error; };
        const result = await api("GET", `${root}/${id}?historyPage=1`);
        assert.equal(result.status, 500, error.name); assert.equal(result.json.message, "Internal Server Error");
        assert.equal(result.json.stack, null); assert.equal(JSON.stringify(result.json).includes("private-storage-value"), false);
      }
    } finally { VercelLead.findOne = original; }
    assert.equal((await api("GET", `${root}/${id}?historyPage=1`)).status, 200);
  });
});
