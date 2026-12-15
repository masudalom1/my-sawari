import ReadTimeoutError from "../utils/ReadTimeoutError.js";

const duration = (value, fallback) => /^\d+$/.test(String(value || "")) && Number(value) >= 1000 && Number(value) <= 600000
  ? Number(value) : fallback;

// Binary downloads/streams own their lifetime; JSON exports retain a larger
// budget and are never truncated into a successful partial result.
export function jsonReadBudget(req) {
  if (req.method !== "GET") return null;
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  if (/\/(?:attachments?|images?|download|pdf|render|card)(?:\/|$)/i.test(path)) return null;
  const report = /\/dashboard\/(?:payments\/booking|(?:bookings|payments)\/import|revenue(?:\/|$)|bookingrevenue)/i.test(path) || /\/export(?:\/|$)/i.test(path);
  return report ? duration(process.env.API_REPORT_READ_TIMEOUT_MS, 180000) : duration(process.env.API_READ_TIMEOUT_MS, 60000);
}

export function createReadDeadline({ budget = jsonReadBudget } = {}) {
  return (req, res, next) => {
    if (req.method !== "GET") return next();
    if (res.destroyed || res.writableEnded) return;
    const timeout = budget(req);
    if (!(timeout > 0)) return next();
    const controller = new AbortController();
    res.locals.readSignal = controller.signal;
    let expired = false;
    const json = res.json, send = res.send;
    // Only discard late work after the actual response/connection has ended.
    // A timeout is sent through the ordinary error handler and remains visible.
    res.json = function (...args) { return res.destroyed || res.writableEnded ? res : json.apply(this, args); };
    res.send = function (...args) { return res.destroyed || res.writableEnded ? res : send.apply(this, args); };
    const cleanup = () => { clearTimeout(timer); res.off("close", close); res.off("finish", cleanup); };
    const close = () => { if (!res.writableEnded) controller.abort(); cleanup(); };
    const timer = setTimeout(() => {
      if (res.destroyed || res.writableEnded || expired) return;
      // A route with a generated filename may not match the path exclusion.
      // Once it identifies itself as a binary/text stream, retain its own
      // download lifetime rather than truncating it with a JSON deadline.
      const type = String(res.getHeader("Content-Type") || "");
      if (res.headersSent && type && !/^application\/(?:[\w.+-]*\+)?json(?:;|$)/i.test(type)) return;
      expired = true;
      const error = new ReadTimeoutError();
      controller.abort(error);
      if (res.headersSent) res.destroy(error);
      else next(error);
    }, timeout);
    timer.unref?.();
    res.once("close", close);
    res.once("finish", cleanup);
    if (res.destroyed) close();
    next();
  };
}

export default createReadDeadline();
