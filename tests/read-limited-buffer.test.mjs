import { test } from "node:test";
import assert from "node:assert/strict";
import { readLimitedBuffer } from "../src/utils/readLimitedBuffer.js";
const large = () => Object.assign(Error("size limit"), { statusCode: 400 });
test("bounded downloads preserve the exact bytes, including a file at the limit", async () => {
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
  const body = new ReadableStream({ pull(controller) { const chunk = chunks.shift(); chunk ? controller.enqueue(chunk) : controller.close(); } });
  assert.deepEqual(await readLimitedBuffer(new Response(body), 4, large), Buffer.from([1, 2, 3, 4]));
  assert.equal((await readLimitedBuffer(new Response(null), 4, large)).length, 0);
});
test("oversized Content-Length rejects and cancels before reading the body", async () => {
  let cancelled = false, reads = 0;
  const body = new ReadableStream({ pull() { reads++; }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  await assert.rejects(readLimitedBuffer(new Response(body, { headers: { "content-length": "1000" } }), 4, large), error => error.statusCode === 400);
  assert.equal(cancelled, true); assert.equal(reads, 0);
});
test("missing or misleading Content-Length cannot bypass the streaming limit", async () => {
  for (const headers of [{}, { "content-length": "1" }]) {
    let cancelled = false, reads = 0;
    const body = new ReadableStream({ pull(controller) { reads++; controller.enqueue(new Uint8Array(3)); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
    await assert.rejects(readLimitedBuffer(new Response(body, { headers }), 4, large), /size limit/);
    assert.equal(cancelled, true); assert.equal(reads, 2);
  }
});
test("download failures are propagated and reader locks are released", async () => {
  const body = new ReadableStream({ pull(controller) { controller.error(Error("fixture network failure")); } });
  await assert.rejects(readLimitedBuffer(new Response(body), 4, large), /fixture network failure/);
  assert.equal(body.locked, false);
});
