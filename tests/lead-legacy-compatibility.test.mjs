import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Lead from "../src/models/lead.model.js";
import VercelLead from "../src/models/vercelLead.model.js";

test("legacy website Lead preserves resident counts, free-text strategy authors and existing defaults", async () => {
  // Original website/mobile payload shape. No connection or database write.
  const lead = new Lead({ customerName: "Legacy contract fixture", mobileNumber: "9876543210", vehicleType: "car",
    residents: 2, strategyPreparedBy: "Previously entered staff name",
    company: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId() });
  await lead.validate();
  assert.equal(Lead.collection.name, "leads");
  assert.equal(Lead.schema.path("residents").instance, "Number");
  assert.equal(Lead.schema.path("strategyPreparedBy").instance, "String");
  assert.equal(lead.residents, 2); assert.equal(lead.strategyPreparedBy, "Previously entered staff name");
  assert.equal(lead.source, "other"); assert.equal(lead.mobileNumber, "9876543210");
  assert.equal(lead.whatsappSent, false); assert.equal(lead.mondayLead, false); assert.equal(lead.longBookingLead, false);
  assert.equal(Lead.schema.indexes().some(([, options]) => options.name === "unique_external_lead"), false);
});

test("Fleet keeps its own nullable Sheet contract and normalized phones independently of legacy Lead", async () => {
  const lead = new VercelLead({ source: "Manual", phoneNumber: "9876543210",
    company: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId() });
  await lead.validate();
  assert.equal(VercelLead.collection.name, "vercelLeads"); assert.equal(VercelLead.db, Lead.db);
  assert.notEqual(VercelLead.schema, Lead.schema);
  assert.equal(VercelLead.schema.path("residents").instance, "String");
  assert.equal(VercelLead.schema.path("strategyPreparedBy").options.ref, "User");
  assert.equal(lead.phoneNumber, "+919876543210"); assert.equal(lead.residents, null); assert.equal(lead.strategyPreparedBy, null);
  assert.equal(lead.status, "Enquiry"); assert.equal(lead.priority, "medium"); assert.equal(lead.source, "manual");
});
