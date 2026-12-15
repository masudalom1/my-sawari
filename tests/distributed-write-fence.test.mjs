import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { onInvalidate, stopRealtime, trackWriteRequests } from "../src/realtime/changeFeed.js";

test("distributed invalidation starts only after committed controller success and fences its acknowledgement", async t => {
  const queued = [], response = new EventEmitter();
  const unsubscribe = onInvalidate(() => new Promise(resolve => queued.push(resolve)));
  t.after(async () => { unsubscribe(); await stopRealtime(); });
  response.statusCode = 200;
  response.end = () => { response.ended = true; response.emit("finish"); return response; };
  let started = false;
  trackWriteRequests({ method: "POST", originalUrl: "/api/v1/bookings", user: { _id: "fixture" } }, response,
    () => { started = true; });
  assert.equal(started, true); assert.equal(queued.length, 0, "a request must not invalidate before its write commits");
  assert.equal(response.end("saved"), response);
  assert.equal(response.ended, undefined); assert.equal(queued.length, 1);
  queued.shift()(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(response.ended, true); assert.equal(queued.length, 0, "finish must not schedule a second invalidation");
});

test("failed and unauthorized writes never invalidate request caches", async t => {
  let invalidations = 0;
  const unsubscribe = onInvalidate(() => { invalidations++; });
  t.after(async () => { unsubscribe(); await stopRealtime(); });
  for (const statusCode of [302, 400, 401, 403, 409, 422, 500]) {
    const response = new EventEmitter(); response.statusCode = statusCode;
    response.end = () => { response.ended = true; response.emit("finish"); return response; };
    trackWriteRequests({ method: "PATCH", originalUrl: "/api/v1/vehicles/id" }, response, () => {});
    response.end(); assert.equal(response.ended, true);
  }
  assert.equal(invalidations, 0);
});

test("an unavailable cache cannot turn a successful mutation into an API error", async t => {
  const unsubscribe = onInvalidate(() => Promise.reject(new Error("cache unavailable")));
  t.after(async () => { unsubscribe(); await stopRealtime(); });
  const response = new EventEmitter(); response.statusCode = 200;
  response.end = () => { response.ended = true; response.emit("finish"); return response; };
  let started = false;
  trackWriteRequests({ method: "PATCH", originalUrl: "/api/v1/vehicles/id", user: { _id: "fixture" } }, response,
    () => { started = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(started, true);
  response.end(); await new Promise(resolve => setImmediate(resolve)); assert.equal(response.ended, true);
});

test("authenticated read-only POST quotes and membership lookups do not enter the invalidation fence", async t => {
  let invalidations = 0, proceeded = 0;
  const unsubscribe = onInvalidate(() => { invalidations++; });
  t.after(async () => { unsubscribe(); await stopRealtime(); });
  for (const path of ["/handover/rentals/id/quote", "/memberships/check", "/memberships/quote", "/memberships/discount", "/memberships/customer-lookup?mobile=fixture"]) {
    trackWriteRequests({ method: "POST", originalUrl: `/api/v1${path}` }, new EventEmitter(), () => { proceeded++; });
  }
  assert.equal(proceeded, 5); assert.equal(invalidations, 0);
});
