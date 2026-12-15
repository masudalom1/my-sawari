import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createCommandTimingMonitor } from "../src/utils/commandTimingMonitor.js";

test("diagnostics bound abandoned commands, mark partial timings and release stores/listeners", () => {
  const client = new EventEmitter(); let at = 0, store = { dbMs: 0, queries: 0 };
  const monitor = createCommandTimingMonitor(client, () => store, { maxEntries: 2, maxAgeMs: 10, now: () => at });
  for (let id = 1; id <= 3; id++) client.emit("commandStarted", { requestId: id });
  assert.equal(monitor.stats().pending, 2); assert.equal(store.commands.size, 2); assert.equal(store.partial, true);
  client.emit("commandSucceeded", { requestId: 1, duration: 999 });
  client.emit("commandSucceeded", { requestId: 2, duration: 4 });
  client.emit("commandFailed", { requestId: 3, duration: 5 });
  assert.equal(store.dbMs, 9); assert.equal(store.queries, 2); assert.equal(store.commands.size, 0);
  const old = store;
  client.emit("commandStarted", { requestId: 4 });
  store = { dbMs: 0, queries: 0 }; at = 11;
  client.emit("commandStarted", { requestId: 5 });
  assert.equal(old.commands.size, 0); assert.equal(monitor.stats().pending, 1);
  monitor.release(store);
  client.emit("commandStarted", { requestId: 6 });
  assert.equal(monitor.stats().pending, 0, "a closed response cannot acquire more commands");
  store = { dbMs: 0, queries: 0 };
  client.emit("commandStarted", { requestId: 7 }); monitor.dispose();
  assert.equal(monitor.stats().pending, 0); assert.equal(store.commands.size, 0);
  for (const event of ["commandStarted", "commandSucceeded", "commandFailed"]) assert.equal(client.listenerCount(event), 0);
});
