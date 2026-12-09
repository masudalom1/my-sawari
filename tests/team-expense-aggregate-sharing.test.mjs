import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";

test("group summary aggregates once without search and separately for distinct search counts", async t => {
  const ctx = await startTestApp({}, { monitorCommands: true }); t.after(() => ctx.stop());
  const admin = await createUserAndLogin(ctx.base), api = client(ctx.base, admin.token);
  const Expense = ctx.mongoose.model("Expense"), commands = [];
  await Expense.collection.insertMany(Array.from({ length: 30 }, (_, i) => ({ requestedBy: new ctx.mongoose.Types.ObjectId(admin.user.id || admin.user._id), requestedByName: "Fixture Employee", refNo: `EXP-READ-${i}`, amount: 100 + i, status: ["requested", "approved", "transferred"][i % 3], approvedAmount: 90 + i, transferredAmount: 80 + i, source: "request", createdAt: new Date(), expenseAt: new Date(), note: i === 0 ? "unique needle" : "other note" })));
  const listener = event => { if (event.commandName === "aggregate" && event.command.aggregate === Expense.collection.name) commands.push(event.command.pipeline); };
  ctx.mongoose.connection.getClient().on("commandStarted", listener);
  t.after(() => ctx.mongoose.connection.getClient().off("commandStarted", listener));
  const get = async extra => { commands.length = 0; const result = await api("GET", `/expenses/team?period=all&paginationMode=groups&${extra}`); assert.equal(result.status, 200); return { body: result.json, totalsReads: commands.filter(pipeline => pipeline.length === 2 && pipeline[1].$group?._id?.payTo === "$payTo").length }; };
  const plain = await get("");
  assert.equal(plain.totalsReads, 1); assert.equal(plain.body.summary.requested.count, 30);
  const searched = await get("search=unique%20needle");
  assert.equal(searched.totalsReads, 2); assert.equal(searched.body.summary.requested.count, 30); assert.equal(searched.body.pagination.total, 1);
  const whitespace = await get("search=%20%20");
  assert.equal(whitespace.totalsReads, 1); assert.deepEqual(whitespace.body.summary, plain.body.summary);
});
