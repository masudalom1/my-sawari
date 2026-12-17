import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("HR migration CLI is read-only by default, reviewed, idempotent and conflict-aware", { timeout: 180_000 }, async t => {
  // Every child gets the disposable URI and an isolated cwd. No application,
  // real .env, production credentials or configured Atlas service is used.
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = new mongoose.mongo.MongoClient(replica.getUri()); await client.connect();
  const cwd = await mkdtemp(join(tmpdir(), "hr-index-cli-")), files = new Set();
  const migration = fileURLToPath(new URL("../scripts/migrate-hr-indexes.mjs", import.meta.url));
  const planner = fileURLToPath(new URL("../scripts/plan-hr-indexes.mjs", import.meta.url));
  const ownedFile = name => { const path = join(cwd, name); files.add(path); return path; };
  t.after(async () => {
    await client.close(); await replica.stop();
    // Exact owned files only; no recursive deletion or cleanup of app paths.
    for (const path of files) { try { await unlink(path); } catch (error) { if (error.code !== "ENOENT") throw error; } }
    await rmdir(cwd);
  });
  async function cli(args, database, { script = migration, env = {} } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args], { cwd, windowsHide: true,
        env: Object.fromEntries(Object.entries({ ...process.env, MONGO_URI: replica.getUri(database),
          DOTENV_CONFIG_PATH: join(cwd, "no-default-env"), NODE_ENV: "test", ...env }).filter(([, value]) => value !== undefined)),
        stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => { child.kill(); reject(new Error("Isolated migration CLI deadline exceeded")); }, 25_000);
      child.stdout.on("data", value => { stdout += value; }); child.stderr.on("data", value => { stderr += value; });
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr,
        report: stdout.trim().startsWith("{") ? JSON.parse(stdout) : null }); });
    });
  }
  let sequence = 0;
  async function plan(database) {
    const path = ownedFile(`plan-${++sequence}.json`);
    const result = await cli(["--dry-run", "--scope=all", `--database=${database}`, `--out=${path}`], database);
    assert.equal(result.code, 0, result.stderr);
    const bytes = await readFile(path);
    assert.equal(result.report.sha256, createHash("sha256").update(bytes).digest("hex"));
    return { path, digest: result.report.sha256, report: JSON.parse(bytes) };
  }
  const apply = (database, reviewed, extra = {}) => cli(["--apply", "--scope=all", `--database=${database}`,
    `--plan=${reviewed.path}`, `--sha256=${extra.digest || reviewed.digest}`, "--review-reference=fixture-approved-plan"], database);
  const collections = database => client.db(database).listCollections({}, { nameOnly: true }).toArray();

  await t.test("offline/check/legacy modes do not create a missing namespace", async () => {
    const database = "hr_read_only_fixture";
    const offline = await cli([], database);
    assert.equal(offline.code, 0); assert.equal(offline.report.mode, "offline_dry_run"); assert.equal(offline.report.plan.length, 45);
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 2); assert.equal(checked.report.ready, false);
    assert.equal(checked.report.summary.missingIndexes, 45); assert.equal(checked.report.summary.missingCollections, 12);
    assert.equal(checked.report.summary.preflightComplete, true); assert.equal(checked.report.appliesIndexes, false);
    const legacy = await cli(["--inspect", "--scope=all", `--database=${database}`], database, { script: planner });
    assert.equal(legacy.code, 0); assert.equal(legacy.report.duplicatePreflight.length, 16);
    assert.equal(legacy.report.summary.missingIndexes, 45); assert.equal((await collections(database)).length, 0);
  });

  await t.test("exact reviewed plans install once, verify definitions and leave unrelated data/indexes untouched", async () => {
    const database = "hr_apply_fixture", unrelated = client.db(database).collection("unrelated_finance_fixture");
    await unrelated.createIndex({ company: 1 }, { name: "retain_company_ownership" });
    await unrelated.insertOne({ company: new mongoose.Types.ObjectId(), marker: "fixture" });
    const oldIndexes = await unrelated.indexes(), reviewed = await plan(database);
    assert.equal(reviewed.report.ready, false); assert.doesNotMatch(JSON.stringify(reviewed.report), /unrelated_finance_fixture/);
    const before = await readFile(reviewed.path);
    const overwrite = await cli(["--dry-run", "--scope=all", `--database=${database}`, `--out=${reviewed.path}`], database);
    assert.equal(overwrite.code, 1); assert.deepEqual(await readFile(reviewed.path), before);
    assert.equal((await apply(database, reviewed, { digest: "0".repeat(64) })).code, 1);
    assert.equal((await cli(["--check", "--database=wrong_target"], database)).code, 1);
    assert.equal((await collections(database)).length, 1);
    const first = await apply(database, reviewed);
    assert.equal(first.code, 0, first.stderr); assert.equal(first.report.created.length, 45);
    assert.equal(first.report.indexesPresent, true); assert.equal(first.report.ready, true); assert.deepEqual(first.report.unresolvedIndexes, []);
    const second = await apply(database, reviewed);
    assert.equal(second.code, 0); assert.deepEqual(second.report.created, []);
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 0); assert.equal(checked.report.ready, true); assert.equal(checked.report.summary.presentIndexes, 45);
    assert.deepEqual(await unrelated.indexes(), oldIndexes); assert.equal(await unrelated.countDocuments({}), 1);
  });

  await t.test("duplicates introduced after review stop before DDL and reveal counts rather than values", async () => {
    const database = "hr_duplicate_cli_fixture", reviewed = await plan(database), employees = client.db(database).collection("employees");
    await employees.insertMany([{ employeeCode: "private-employee-code" }, { employeeCode: "private-employee-code" }]);
    const stopped = await apply(database, reviewed);
    assert.equal(stopped.code, 1); assert.equal(JSON.parse(stopped.stderr).reason, "duplicate_records");
    assert.doesNotMatch(stopped.stderr, /private-employee-code/);
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 2); assert.equal(checked.report.summary.duplicateConflicts, 1);
    assert.doesNotMatch(checked.stdout, /private-employee-code/);
    assert.equal(await employees.countDocuments({}), 2); assert.equal((await collections(database)).length, 1);
  });

  await t.test("incompatible names are reported and preserved without partial installation", async () => {
    const database = "hr_incompatible_cli_fixture", employees = client.db(database).collection("employees");
    await employees.createIndex({ mobileNumber: 1 }, { name: "hr_shared_employee_code_unique" });
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 2); assert.equal(checked.report.summary.incompatibleIndexes, 1);
    assert.equal((await apply(database, await plan(database))).code, 1);
    assert.equal((await collections(database)).length, 1);
    assert.deepEqual((await employees.indexes()).find(index => index.name === "hr_shared_employee_code_unique").key, { mobileNumber: 1 });
  });

  await t.test("retained company uniqueness keeps check/apply nonzero even after additive installation", async () => {
    const database = "hr_legacy_cli_fixture", employees = client.db(database).collection("employees");
    await employees.createIndex({ company: 1, employeeCode: 1 }, { unique: true, name: "legacy_company_code" });
    const reviewed = await plan(database), first = await apply(database, reviewed);
    assert.equal(first.code, 2); assert.equal(first.report.created.length, 45); assert.equal(first.report.indexesPresent, true);
    assert.equal(first.report.ready, false); assert.ok(first.report.indexReview.some(index => index.reason === "legacy_company_index" && index.blocksWrites));
    const second = await apply(database, reviewed);
    assert.equal(second.code, 2); assert.deepEqual(second.report.created, []);
    assert.ok((await employees.indexes()).some(index => index.name === "legacy_company_code"));
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 2); assert.equal(checked.report.summary.obsoleteCompanyIndexes, 1);
  });

  await t.test("catalog drift stops DDL and live predicates remain hashed in diagnostics", async () => {
    const database = "hr_catalog_cli_fixture", reviewed = await plan(database);
    await client.db(database).collection("employees").createIndex({ fullName: 1 }, {
      name: "external_catalog_change", partialFilterExpression: { fullName: "private-partial-value" } });
    const stopped = await apply(database, reviewed);
    assert.equal(stopped.code, 1); assert.equal(JSON.parse(stopped.stderr).reason, "catalog_changed");
    assert.doesNotMatch(stopped.stderr, /private-partial-value/); assert.equal((await collections(database)).length, 1);
  });

  await t.test("non-unique company partial indexes remain visible for retirement review without being dropped", async () => {
    const database = "hr_partial_cli_fixture", employees = client.db(database).collection("employees");
    await employees.createIndex({ fullName: 1 }, { name: "legacy_partial_scope", partialFilterExpression: { companyId: { $exists: true } } });
    const reviewed = await plan(database);
    assert.equal(reviewed.report.summary.obsoleteCompanyIndexes, 1);
    assert.equal(reviewed.report.indexReview[0].blocksWrites, false);
    const installed = await apply(database, reviewed);
    assert.equal(installed.code, 0); assert.equal(installed.report.ready, true);
    assert.ok((await employees.indexes()).some(index => index.name === "legacy_partial_scope"));
    const checked = await cli(["--check", `--database=${database}`], database);
    assert.equal(checked.code, 0); assert.equal(checked.report.summary.retainedIndexReviews, 1);
  });

  await t.test("online commands honor the selected dotenv path without overriding host configuration", async () => {
    const database = "hr_selected_env_fixture", selected = ownedFile(".env.selected");
    await writeFile(ownedFile(".env"), "MONGO_URI=mongodb://127.0.0.1:1/wrong_target\n");
    await writeFile(selected, `MONGO_URI=${replica.getUri(database)}\n`);
    const checked = await cli(["--check", `--database=${database}`], database, {
      env: { MONGO_URI: undefined, DOTENV_CONFIG_PATH: selected } });
    assert.equal(checked.code, 2, checked.stderr); assert.equal(checked.report.database, database);
    const hostWins = await cli(["--check", `--database=${database}`], database, { env: { DOTENV_CONFIG_PATH: join(cwd, ".env") } });
    assert.equal(hostWins.code, 2, hostWins.stderr); assert.equal(hostWins.report.database, database);
  });
});
