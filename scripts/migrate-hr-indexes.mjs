import { runHrIndexCommand } from "./lib/hrIndexCommands.mjs";

// The server never invokes this entry point. Only explicit --apply plus a
// reviewed target, plan, digest and approval reference can reach additive DDL.
process.exitCode = await runHrIndexCommand(process.argv.slice(2));
