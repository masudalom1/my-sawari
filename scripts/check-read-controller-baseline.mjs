// Reproduce lifecycle failures with the pre-Phase-4 dashboard read controller.
// Overlay imports in a disposable Node loader; never replace working-tree files.
// The lifecycle harness uses an isolated replica set and mocked external services.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
const output = path.resolve(process.argv[2]);
const folder = fs.mkdtempSync(path.join(process.cwd(), ".read-baseline-"));
const loader = path.join(folder, "loader.mjs"), bootstrap = path.join(folder, "bootstrap.mjs");
try {
  const source = execFileSync("git", ["show", "HEAD:src/controllers/dashboard.controller.js"], { encoding: "utf8" });
  const target = pathToFileURL(path.resolve("src/controllers/dashboard.controller.js")).href;
  fs.writeFileSync(loader, `export async function load(url,context,nextLoad){if(url===${JSON.stringify(target)})return {format:'module',source:${JSON.stringify(source)},shortCircuit:true};return nextLoad(url,context);}`);
  fs.writeFileSync(bootstrap, `import {register} from 'node:module';register(${JSON.stringify(pathToFileURL(loader).href)});`);
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(bootstrap).href, "--test", "--test-reporter=spec", "tests/lifecycle.test.mjs"], { encoding: "utf8", env: { ...process.env, AUTH_CACHE: "off" }, timeout: 120000 });
  fs.writeFileSync(path.join(output, "lifecycle-read-baseline.txt"), (result.stdout || "") + (result.stderr || ""));
  const failures = text => [...new Set(text.split(/\r?\n/).filter(line => line.startsWith("✖ ") && !line.startsWith("✖ failing tests")).map(line => line.replace(/^✖ /, "").replace(/ \([\d.]+ms\)$/, "")))].sort();
  const raw = fs.readFileSync(path.join(output, "backend-regressions.txt"));
  const current = raw[0] === 255 && raw[1] === 254 ? raw.toString("utf16le") : raw.toString("utf8");
  const baselineFailures = failures(result.stdout || ""), currentFailures = failures(current);
  const report = { baseline: "git HEAD dashboard read controller; same isolated lifecycle suite; auth cache disabled, token verification preserved; no working-tree file replaced", baselineExitCode: result.status, baselineFailures, currentFailures, sameFailureNames: JSON.stringify(baselineFailures) === JSON.stringify(currentFailures) };
  fs.writeFileSync(path.join(output, "lifecycle-baseline-comparison.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  for (const file of [bootstrap, loader]) if (fs.existsSync(file)) fs.unlinkSync(file);
  fs.rmdirSync(folder);
}
