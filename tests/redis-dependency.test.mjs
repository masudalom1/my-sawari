import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("the production Redis client is declared, locked and importable with the transport API", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url)));
  assert.equal(pkg.dependencies.redis, lock.packages[""].dependencies.redis);
  assert.equal(lock.packages["node_modules/redis"].version, pkg.dependencies.redis);
  const { createClient } = await import("redis");
  const client = createClient({ url: "redis://127.0.0.1:1", socket: { reconnectStrategy: false } });
  for (const method of ["connect", "withCommandOptions", "close", "destroy"]) assert.equal(typeof client[method], "function");
  assert.equal(client.isOpen, false); // Import/construct only; no network.
});
