import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import mongoose from "mongoose";
import connectDB from "../src/config/db.js";

test("the existing Mongo pool bounds connection waits and applies explicit DNS before connecting", async t => {
  const keys = ["MONGO_URI", "MONGO_DNS_SERVERS", "PERF_SERVER_TIMING"], previous = keys.map(key => process.env[key]);
  const events = ["disconnected", "reconnected", "error"], listeners = new Map(events.map(event => [event, new Set(mongoose.connection.listeners(event))]));
  t.after(() => {
    for (const [index, key] of keys.entries()) previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index];
    for (const event of events) for (const listener of mongoose.connection.listeners(event)) if (!listeners.get(event).has(listener)) mongoose.connection.off(event, listener);
  });
  process.env.MONGO_URI = "mongodb://fixture.invalid/test";
  process.env.MONGO_DNS_SERVERS = "127.0.0.2, 127.0.0.3";
  process.env.PERF_SERVER_TIMING = "off";
  const order = []; let options;
  t.mock.method(dns, "setServers", values => { order.push("dns"); assert.deepEqual(values, ["127.0.0.2", "127.0.0.3"]); });
  t.mock.method(mongoose, "connect", async (uri, value) => { order.push("connect"); assert.equal(uri, "mongodb://fixture.invalid/test"); options = value; });
  await connectDB();
  assert.deepEqual(order, ["dns", "connect"]);
  assert.equal(options.maxPoolSize, 50); assert.equal(options.minPoolSize, 2);
  assert.equal(options.connectTimeoutMS, 10000); assert.equal(options.waitQueueTimeoutMS, 10000);
  assert.equal(options.serverSelectionTimeoutMS, 10000); assert.equal(options.socketTimeoutMS, 45000);
  assert.equal(options.autoIndex, false);
});
