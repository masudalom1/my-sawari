import { test } from "node:test";
import assert from "node:assert/strict";
import { HR_ALL_INDEXES } from "../src/config/hrIndexes.js";
import { parseHrIndexCommand, legacyHrPlannerArguments, runHrIndexCommand } from "../scripts/lib/hrIndexCommands.mjs";
import { summarizeHrIndexInspection } from "../scripts/lib/hrIndexDeployment.mjs";

test("no-argument and explicit offline plans cannot open a database connection", async () => {
  for (const args of [[], ["--dry-run"], legacyHrPlannerArguments([])]) {
    const output = [];
    const code = await runHrIndexCommand(args, { withDatabase: () => assert.fail("offline mode must not connect"),
      log: value => output.push(value), errorLog: () => assert.fail("offline mode must succeed") });
    const report = JSON.parse(output[0]);
    assert.equal(code, 0); assert.equal(report.mode, "offline_dry_run"); assert.equal(report.appliesIndexes, false);
    assert.equal(report.modelAudit.ready, true); assert.equal(report.ready, false);
    assert.equal(report.summary.presentIndexes, null); assert.equal(report.duplicatePreflight, null);
  }
});

test("missing approval, mixed/duplicate modes, wrong options and absent targets fail before connection", async () => {
  const rejected = [["--check"], ["--apply"], ["--apply", "--database=fixture"],
    ["--apply", "--database=fixture", "--plan=review.json", `--sha256=${"a".repeat(64)}`],
    ["--check", "--apply", "--database=fixture"], ["--check", "--check", "--database=fixture"],
    ["--dry-run", "--scope=all", "--scope=foundation"], ["--dry-run", "--database="], ["--dry-run", "--drop-indexes"],
    ["--check", "--database=fixture", "--review-reference=not-approval"], ["--dry-run", "--syncIndexes"],
    ["--dry-run", "--database=wrong/database"], ["--dry-run", "--scope=unknown"]];
  for (const args of rejected) {
    const errors = [];
    assert.throws(() => parseHrIndexCommand(args));
    assert.equal(await runHrIndexCommand(args, { withDatabase: () => assert.fail("invalid command must not connect"),
      errorLog: (...values) => errors.push(values), log: () => assert.fail("no successful report") }), 1);
    assert.ok(errors.length);
  }
});

test("readiness requires live metadata, complete preflights and no unresolved write conflict", () => {
  const clean = () => ({ mode: "read_only_metadata", modelAudit: { ready: true },
    plan: HR_ALL_INDEXES.map(index => ({ ...index, action: "present" })),
    inventory: { employees: { exists: true } }, indexReview: [],
    duplicatePreflight: HR_ALL_INDEXES.filter(index => index.unique).map(index => ({ name: index.name, conflictGroupsCapped: 0, capped: false })) });
  assert.equal(summarizeHrIndexInspection(clean()).ready, true);
  const changes = [report => { report.duplicatePreflight = null; }, report => { report.duplicatePreflight.pop(); },
    report => { report.duplicatePreflight[0].conflictGroupsCapped = 1; }, report => { report.plan[0].action = "create_after_review"; },
    report => { report.plan[0].action = "review_conflict"; }, report => { report.modelAudit.ready = false; },
    report => { report.indexReview.push({ reason: "legacy_company_index", blocksWrites: true }); }];
  for (const change of changes) { const report = clean(); change(report); assert.equal(summarizeHrIndexInspection(report).ready, false); }
  const advisory = clean(); advisory.indexReview.push({ reason: "legacy_company_index", blocksWrites: false });
  const result = summarizeHrIndexInspection(advisory);
  assert.equal(result.ready, true); assert.equal(result.summary.obsoleteCompanyIndexes, 1);
  assert.equal(result.summary.retainedIndexReviews, 1);
});

test("legacy planner stays read-only and preserves explicit scope/target validation", () => {
  assert.deepEqual(parseHrIndexCommand(legacyHrPlannerArguments([])).scope, "foundation");
  const command = parseHrIndexCommand(legacyHrPlannerArguments(["--inspect", "--preflight", "--database=fixture", "--scope=all"]));
  assert.equal(command.mode, "dry-run"); assert.equal(command.database, "fixture"); assert.equal(command.scope, "all");
  for (const args of [["--apply"], ["--database=fixture"], ["--preflight"], ["--inspect", "--inspect", "--database=fixture"]])
    assert.throws(() => legacyHrPlannerArguments(args));
});

test("driver failures report only safe codes and never credential or record messages", async () => {
  const errors = [];
  const code = await runHrIndexCommand(["--check", "--database=fixture"], { withDatabase: () => {
    throw Object.assign(new Error("private-uri private-employee private-account"), { code: 13 });
  }, errorLog: (...values) => errors.push(values) });
  assert.equal(code, 1); assert.doesNotMatch(JSON.stringify(errors), /private-uri|private-employee|private-account/);
  assert.equal(errors[0][1].code, 13);
});
