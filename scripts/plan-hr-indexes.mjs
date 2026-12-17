import { runHrIndexCommand, legacyHrPlannerArguments } from "./lib/hrIndexCommands.mjs";
import { hrScriptError } from "./lib/hrMigrationPlanning.mjs";

// Compatibility entry point. Inspection, duplicate checks and plan-file
// handling share the same implementation as migrate-hr-indexes.mjs.
try {
  process.exitCode = await runHrIndexCommand(legacyHrPlannerArguments(process.argv.slice(2)));
} catch (error) { hrScriptError(error, "arguments"); }
