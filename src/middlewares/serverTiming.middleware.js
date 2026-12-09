// Opt-in performance diagnostics: a `Server-Timing` response header showing
// where an API request spent its time, readable in the browser's DevTools
// (Network -> request -> Timing). Off unless PERF_SERVER_TIMING=on.
//
//   Server-Timing: app;dur=412.3;desc="handler", db;dur=388.1;desc="3 queries"
//
//   app  time from this middleware to the response headers (auth, permission
//        checks, controller, serialization)
//   db   summed MongoDB command time as the driver saw it (includes network
//        round trips to the cluster); desc = number of database round trips
//
// Only timings and counts are reported: no query text, values, tokens or
// payloads are logged or sent. The header is added only to authenticated
// requests (after `protect` has set req.user), so anonymous callers learn
// nothing. Enable it for a measurement window, then turn it off.

import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";

const requestStore = new AsyncLocalStorage();
const commands = new Map(); // driver requestId -> per-request store
let attachedClient = null;

export const serverTimingEnabled = () => process.env.PERF_SERVER_TIMING === "on";

function attachCommandMonitor() {
  if (mongoose.connection.readyState !== 1) return;
  const client = mongoose.connection.getClient();
  if (attachedClient === client) return;
  attachedClient = client;
  client.on("commandStarted", (event) => {
    const store = requestStore.getStore();
    if (store) commands.set(event.requestId, store);
  });
  const finish = (event) => {
    const store = commands.get(event.requestId);
    if (!store) return;
    commands.delete(event.requestId);
    store.dbMs += Number(event.duration) || 0;
    store.queries += 1;
  };
  client.on("commandSucceeded", finish);
  client.on("commandFailed", finish);
}

export default function serverTiming(req, res, next) {
  if (!serverTimingEnabled()) return next();
  attachCommandMonitor();

  const store = { start: process.hrtime.bigint(), dbMs: 0, queries: 0 };
  const writeHead = res.writeHead;
  res.writeHead = function writeHeadWithTiming(...args) {
    if (req.user && !res.headersSent) {
      const appMs = Number(process.hrtime.bigint() - store.start) / 1e6;
      res.setHeader(
        "Server-Timing",
        `app;dur=${appMs.toFixed(1)};desc="handler", db;dur=${store.dbMs.toFixed(1)};desc="${store.queries} queries"`,
      );
    }
    return writeHead.apply(this, args);
  };
  requestStore.run(store, next);
}
