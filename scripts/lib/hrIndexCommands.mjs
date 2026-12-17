import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { HR_ALL_INDEXES, HR_FOUNDATION_INDEXES, HR_FUTURE_INDEX_REQUIREMENTS, planHrIndexes } from "../../src/config/hrIndexes.js";
import { withHrDatabase, hrScriptError } from "./hrMigrationPlanning.mjs";
import { HR_INDEX_PLAN_VERSION, HrIndexDeploymentError, inspectHrIndexDeployment, summarizeHrIndexInspection,
  validateReviewedHrPlan, applyReviewedHrIndexes } from "./hrIndexDeployment.mjs";
import { assertHrModelIndexes } from "./hrModelIndexes.mjs";

export const HR_INDEX_USAGE = `HR indexes: read-only inspection and explicitly reviewed additive deployment
  --check --database=NAME [--scope=all|foundation] [--out=NEW_FILE]
  --dry-run [--database=NAME] [--scope=all|foundation] [--out=NEW_FILE]
  --apply --database=NAME --scope=all|foundation --plan=FILE --sha256=HASH --review-reference=APPROVED_REFERENCE
No arguments / --dry-run without a database: offline only; no credentials loaded.
Check and online dry-run always include duplicate preflight. Existing indexes are never dropped.
Exit codes: 0 success; 1 invalid arguments, verification/DDL failure; 2 unresolved readiness conflicts.
Production apply requires separate explicit approval of the exact target and plan.`;

export function parseHrIndexCommand(args) {
  if (args.length === 1 && args[0] === "--help") return { mode: "help" };
  const options = new Map(), modes = [];
  for (const arg of args) {
    if (["--check", "--dry-run", "--apply"].includes(arg)) { modes.push(arg.slice(2)); continue; }
    const match = /^--(database|scope|out|plan|sha256|review-reference)=(.+)$/.exec(arg);
    if (!match || options.has(match[1])) throw new Error("Unknown, empty or repeated option");
    options.set(match[1], match[2]);
  }
  if (modes.length > 1 || (!modes.length && args.length)) throw new Error("Select exactly one migration mode");
  const mode = modes[0] || "dry-run";
  // Preserve the historical direct --apply default. The npm commands explicitly
  // select all HR indexes; new inspection modes also default to all.
  const scope = options.get("scope") || (mode === "apply" ? "foundation" : "all");
  if (!["all", "foundation"].includes(scope)) throw new Error("Invalid index scope");
  const database = options.get("database");
  if (database !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(database)) throw new Error("Invalid explicit database");
  if (mode !== "dry-run" && !database) throw new Error("Explicit intended database is required");
  if (mode === "apply") {
    if (options.has("out") || !options.get("plan") || !/^[a-fA-F0-9]{64}$/.test(options.get("sha256") || "") ||
      !/^[a-zA-Z0-9._:-]{3,120}$/.test(options.get("review-reference") || "")) throw new Error("Exact reviewed plan, digest and approval reference are required");
  } else if (["plan", "sha256", "review-reference"].some(name => options.has(name))) throw new Error("Apply-only option in read-only mode");
  return { mode, scope, database, output: options.get("out"), planPath: options.get("plan"),
    digest: options.get("sha256")?.toLowerCase(), review: options.get("review-reference") };
}

// Keep the established planner entry point/flags working through the same code.
export function legacyHrPlannerArguments(args) {
  const flags = new Set();
  for (const arg of args) {
    if (["--inspect", "--preflight"].includes(arg)) { if (flags.has(arg)) throw new Error("Repeated option"); flags.add(arg); }
    else if (!/^--(scope|database|out)=.+$/.test(arg)) throw new Error("Unknown planner argument");
  }
  const inspect = flags.has("--inspect");
  if ((flags.has("--preflight") && !inspect) || args.some(arg => arg.startsWith("--database=")) !== inspect) throw new Error("Online planner requires inspect and explicit database");
  return ["--dry-run", ...args.filter(arg => !flags.has(arg)), ...(args.some(arg => arg.startsWith("--scope=")) ? [] : ["--scope=foundation"])];
}

export async function runHrIndexCommand(args, { withDatabase = withHrDatabase, log = console.log, errorLog = console.error } = {}) {
  let stage = "arguments";
  try {
    const command = parseHrIndexCommand(args);
    if (command.mode === "help") { log(HR_INDEX_USAGE); return 0; }
    const definitions = command.scope === "all" ? HR_ALL_INDEXES : HR_FOUNDATION_INDEXES;
    stage = "inspect";
    const modelAudit = assertHrModelIndexes();
    if (command.mode === "apply") {
      stage = "reviewed_plan";
      const bytes = await readFile(command.planPath);
      if (createHash("sha256").update(bytes).digest("hex") !== command.digest) throw new Error("Reviewed plan digest mismatch");
      const reviewed = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
      validateReviewedHrPlan(reviewed, command.database, command.scope, definitions);
      stage = "apply";
      const result = await withDatabase(command.database, db => applyReviewedHrIndexes(db, definitions, reviewed));
      log(JSON.stringify({ mode: "reviewed_hr_index_apply", database: command.database, scope: command.scope,
        reviewReference: command.review, ...result }));
      return result.ready ? 0 : 2;
    }
    const observed = command.database ? await withDatabase(command.database, db => inspectHrIndexDeployment(db, definitions))
      : { plan: planHrIndexes({}, definitions), inventory: {}, indexReview: [], duplicatePreflight: null };
    const report = { schemaVersion: HR_INDEX_PLAN_VERSION, capturedAt: new Date().toISOString(),
      mode: command.database ? "read_only_metadata" : "offline_dry_run", scope: command.scope, database: command.database || null,
      appliesIndexes: false, requiresOwnerReview: true, modelAudit, ...observed, futureNotApplied: HR_FUTURE_INDEX_REQUIREMENTS };
    Object.assign(report, summarizeHrIndexInspection(report));
    const bytes = JSON.stringify(report, null, 2) + "\n";
    if (command.output) {
      stage = "write_report";
      await writeFile(command.output, bytes, { encoding: "utf8", flag: "wx" });
      log(JSON.stringify({ reportWritten: true, mode: report.mode, ready: report.ready, summary: report.summary,
        sha256: createHash("sha256").update(bytes).digest("hex") }));
    } else log(bytes);
    return command.mode === "check" && !report.ready ? 2 : 0;
  } catch (error) {
    if (error instanceof HrIndexDeploymentError) {
      // Constructed only from fixed reasons and sanitized metadata/counts by the
      // shared migration engine. Never print the driver message or index values.
      errorLog(JSON.stringify({ mode: "hr_index_deployment_stopped", stage, reason: error.reason, conflicts: error.conflicts }));
    } else {
      hrScriptError(error, stage, { setExitCode: false, sink: errorLog });
      if (stage === "arguments") errorLog(HR_INDEX_USAGE);
    }
    return 1;
  }
}
