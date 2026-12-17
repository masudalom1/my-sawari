import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { HR_ALL_INDEXES } from "../src/config/hrIndexes.js";
import { hrConstraintReadiness } from "../src/services/hrConstraints.service.js";
import { HR_INDEX_PLAN_VERSION, inspectHrIndexDeployment, applyReviewedHrIndexes } from "../scripts/lib/hrIndexDeployment.mjs";
import { hrDuplicateKeyConflict } from "../src/utils/hrDuplicateKey.js";

test("reviewed HR index deployment is additive, duplicate-safe and resumable on disposable MongoDB", async t => {
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = new mongoose.mongo.MongoClient(replica.getUri()); await client.connect();
  t.after(async () => { await client.close(); await replica.stop(); });
  const oid = () => new mongoose.Types.ObjectId();
  async function inspect(db) { return { schemaVersion: HR_INDEX_PLAN_VERSION, mode: "read_only_metadata", scope: "all", database: db.databaseName, appliesIndexes: false, ...await inspectHrIndexDeployment(db, HR_ALL_INDEXES) }; }
  await t.test("duplicates introduced after review abort before any index creation", async () => {
    const db = client.db("hr_duplicate_fixture"), employees = db.collection("employees");
    await employees.createIndex({ company: 1, employeeCode: 1 }, { unique: true, name: "legacy_company_code" });
    await employees.insertOne({ company: oid(), employeeCode: "DUP" });
    const reviewed = await inspect(db);
    await employees.insertOne({ company: oid(), employeeCode: "DUP" });
    await assert.rejects(applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed), /Duplicate conflicts/);
    assert.equal(await employees.countDocuments({}), 2);
    assert.equal((await db.listCollections({ name: "hrOperations" }).toArray()).length, 0);
    const fresh = await inspect(db); assert.equal(fresh.duplicatePreflight.find(index => index.name === "hr_shared_employee_code_unique").conflictGroupsCapped, 1);
  });
  await t.test("legacy indexes and historical records remain intact after additive creation", async () => {
    const db = client.db("hr_legacy_fixture"), employees = db.collection("employees");
    await employees.createIndex({ company: 1, employeeCode: 1 }, { unique: true, name: "legacy_company_code" });
    const tag = oid(); await employees.insertOne({ company: tag, employeeCode: "LEGACY", userId: null });
    const reviewed = await inspect(db), result = await applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed);
    assert.equal(result.created.length, 45); assert.equal(result.indexesPresent, true); assert.equal(result.ready, false);
    assert.ok((await employees.indexes()).some(index => index.name === "legacy_company_code"));
    assert.equal(String((await employees.findOne({ employeeCode: "LEGACY" })).company), String(tag));
    assert.equal((await hrConstraintReadiness({ db }, HR_ALL_INDEXES)).ready, false);
  });
  await t.test("a broader old user-link constraint keeps writes closed even with every required index present", async () => {
    const db = client.db("hr_optional_legacy_fixture"), employees = db.collection("employees");
    await employees.createIndex({ userId: 1 }, { unique: true, name: "legacy_user_full_unique" });
    const result = await applyReviewedHrIndexes(db, HR_ALL_INDEXES, await inspect(db));
    assert.equal(result.indexesPresent, true); assert.equal(result.ready, false);
    assert.ok(result.indexReview.some(index => index.reason === "optional_user_uniqueness_requires_review" && index.blocksWrites));
  });
  await t.test("clean shared indexes permit null/missing users, reject real duplicates and safely resume", async () => {
    const db = client.db("hr_shared_fixture"), reviewed = await inspect(db);
    const result = await applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed); assert.equal(result.ready, true); assert.equal(result.created.length, 45);
    await assert.rejects(applyReviewedHrIndexes(db, HR_ALL_INDEXES, { ...reviewed, targetSha256: "0".repeat(64) }), /target changed/);
    const employees = db.collection("employees"), user = oid();
    await employees.insertMany([{ employeeCode: "0001", userId: null }, { employeeCode: "0002" }, { employeeCode: "0003", userId: null }, { employeeCode: "0004", userId: user }]);
    for (const [body, field] of [[{ employeeCode: "0001" }, "employeeCode"], [{ employeeCode: "0005", userId: user }, "userId"]]) {
      await assert.rejects(employees.insertOne(body), error => { const conflict = hrDuplicateKeyConflict(error, "employee.create"); return conflict?.statusCode === 409 && Boolean(conflict.responseBody.fieldErrors[field]); });
    }
    const resumed = await applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed); assert.equal(resumed.ready, true); assert.deepEqual(resumed.created, []);
    assert.equal((await hrConstraintReadiness({ db }, HR_ALL_INDEXES)).ready, true); assert.equal(await employees.countDocuments({}), 4);
  });
  await t.test("catalog drift requires a new review before additive DDL", async () => {
    const db = client.db("hr_catalog_fixture"), reviewed = await inspect(db);
    await db.collection("employees").createIndex({ fullName: 1 }, { name: "external_catalog_change" });
    await assert.rejects(applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed), /catalog changed/);
    assert.equal((await db.listCollections({ name: "hrOperations" }).toArray()).length, 0);
  });

  await t.test("an interrupted additive build safely resumes from the same reviewed plan", async () => {
    const db = client.db("hr_interrupted_fixture"), reviewed = await inspect(db);
    let attempts = 0;
    const interrupted = { databaseName: db.databaseName, client: db.client, collection(name) {
      const collection = db.collection(name);
      return { indexes: (...args) => collection.indexes(...args), aggregate: (...args) => collection.aggregate(...args),
        createIndex: (...args) => {
          if (++attempts === 3) throw Object.assign(new Error("Fixture index build interruption"), { code: 91 });
          return collection.createIndex(...args);
        } };
    } };
    await assert.rejects(applyReviewedHrIndexes(interrupted, HR_ALL_INDEXES, reviewed), error => error.code === 91);
    assert.equal((await db.collection("hrOperations").indexes()).length, 3, "two completed indexes and the built-in ID remain intact");
    const resumed = await applyReviewedHrIndexes(db, HR_ALL_INDEXES, reviewed);
    assert.equal(resumed.created.length, 43); assert.equal(resumed.ready, true); assert.deepEqual(resumed.unresolvedIndexes, []);
  });
});
