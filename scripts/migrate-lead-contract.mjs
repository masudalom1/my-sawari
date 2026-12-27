import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERCEL_LEADS_COLLECTION } from "../src/models/vercelLead.indexes.js";
export {
  migrateLeadContract,
  planLeadContractDocument,
} from "./lib/leadContractMigration.mjs";

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    args.some((arg) => !["--check", "--apply"].includes(arg))
  )
    throw new Error(
      "Usage: node scripts/migrate-lead-contract.mjs [--check|--apply]",
    );
  if (!args.length)
    console.log(
      JSON.stringify(
        {
          mode: "offline-plan",
          collection: VERCEL_LEADS_COLLECTION,
          legacyLeads: "untouched; no reads, copies, migrations or writes",
          changes: [
            "normalize lead phones",
            "archive unknown legacy clock values and leave time null",
            "preserve numeric residents in residentCount",
            "validate Sales Executive references",
            "archive replaced values in legacyLeadValues",
            "calculate calendar rental days",
            "leave assigned null",
          ],
          check: "npm run lead:model:check",
          apply: "npm run lead:model:apply",
          drops: false,
        },
        null,
        2,
      ),
    );
  else {
    await import("dotenv/config");
    const { default: mongoose } = await import("mongoose");
    const { migrateLeadContract } =
      await import("./lib/leadContractMigration.mjs");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    try {
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
      const summary = await migrateLeadContract(mongoose.connection.db, {
        apply: args[0] === "--apply",
      });
      console.log(JSON.stringify(summary, null, 2));
      if (summary.conflicts || summary.blocked) process.exitCode = 2;
    } finally {
      await mongoose.disconnect();
    }
  }
}
