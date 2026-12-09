import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestApp } from "./helpers/harness.mjs";
// Rejected performance experiment, deliberately kept out of application code.
// Exact output parity alone is not a reason to ship a slower database path.
async function readTeamExpensePages({ match, members, sort, fields }) {
  if (!members.length) return [];
  const { default: Expense } = await import("../src/models/Expense.js");
  const project = Object.fromEntries(fields.split(" ").map(field => [field, 1]));
  const pagePipeline = ({ id, page }) => [
    { $match: { $and: [match, { requestedBy: id }] } },
    { $sort: sort }, { $skip: (page - 1) * 10 }, { $limit: 10 }, { $project: project },
  ];
  const [first, ...rest] = members;
  const rows = await Expense.aggregate([...pagePipeline(first), ...rest.map(member => ({ $unionWith: { coll: Expense.collection.name, pipeline: pagePipeline(member) } })), { $sort: sort }]);
  const byMember = new Map(members.map(member => [String(member.id), []]));
  for (const row of rows) byMember.get(String(row.requestedBy))?.push(row);
  return members.map(member => byMember.get(String(member.id)));
}

test("unshipped employee-page batch experiment preserves scope and records measured tradeoffs", async t => {
  const ctx = await startTestApp({}, { monitorCommands: true }); t.after(() => ctx.stop());
  const Expense = ctx.mongoose.model("Expense"), oid = () => new ctx.mongoose.Types.ObjectId();
  await Expense.createIndexes();
  const people = Array.from({ length: 21 }, oid), rows = [];
  for (const [person, requestedBy] of people.entries()) for (let i = 0; i < 120; i++) rows.push({ _id: oid(), refNo: `EXP-${person}-${i}`, requestedBy, createdAt: new Date(Date.UTC(2026, 10, 1) + i * 60000), expenseAt: new Date(Date.UTC(2026, 10, 1) + Math.floor(i / 3) * 60000), status: i % 2 ? "requested" : "approved", amount: person * 100 + i, approvedAmount: person * 90 + i });
  await Expense.collection.insertMany(rows);
  const members = people.slice(0, 20).map((id, i) => ({ id, page: i % 3 + 1 }));
  const match = { requestedBy: { $in: people.slice(0, 20) } }, fields = "requestedBy createdAt expenseAt status amount approvedAmount refNo";
  const sorts = [{ createdAt: -1, _id: -1 }, { expenseAt: 1, createdAt: 1, _id: 1 }, { amount: -1, _id: -1 }];
  const legacy = (sort, predicate = match) => Promise.all(members.map(member => Expense.find({ $and: [predicate, { requestedBy: member.id }] }).select(fields).sort(sort).skip((member.page - 1) * 10).limit(10).lean()));
  const counters = { find: 0, aggregate: 0 }, listener = event => { if (event.command[event.commandName] === Expense.collection.name && Object.hasOwn(counters, event.commandName)) counters[event.commandName]++; };
  ctx.mongoose.connection.getClient().on("commandStarted", listener);
  t.after(() => ctx.mongoose.connection.getClient().off("commandStarted", listener));
  const samples = [];
  for (const sort of sorts) for (const predicate of [match, { $and: [match, { status: "approved" }] }]) {
    const before = await legacy(sort, predicate);
    const after = await readTeamExpensePages({ match: predicate, members, sort, fields });
    assert.deepEqual(after, before);
    assert.ok(after.every(page => page.length === 10));
    assert.ok(after.flat().every(row => !row.requestedBy.equals(people[20])));
  }
  counters.find = 0; counters.aggregate = 0;
  await legacy(sorts[0]); const beforeCommands = { ...counters };
  counters.find = 0; counters.aggregate = 0;
  await readTeamExpensePages({ match, members, sort: sorts[0], fields }); const afterCommands = { ...counters };
  assert.equal(beforeCommands.find, 20); assert.equal(afterCommands.aggregate, 1); assert.equal(afterCommands.find, 0);
  assert.deepEqual(await readTeamExpensePages({ match, members: [], sort: sorts[0], fields }), []);
  for (let i = 0; i < 5; i++) {
    const start = performance.now(); await legacy(sorts[0]); const middle = performance.now(); await readTeamExpensePages({ match, members, sort: sorts[0], fields });
    samples.push({ beforeMillis: middle - start, afterMillis: performance.now() - middle });
  }
  const result = { fixture: "isolated 2520 expenses, 20 displayed employees plus one excluded employee, ten records per independent page, existing schema indexes", beforeCommands, afterCommands, samples, parityCases: 6 };
  if (process.env.PERF_TEAM_PAGES_OUT) fs.writeFileSync(process.env.PERF_TEAM_PAGES_OUT, JSON.stringify(result, null, 2));
  t.diagnostic(JSON.stringify(result));
});
