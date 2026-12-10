// GET-only request lifetime. Never use this signal for a financial mutation.
export function readAbort(res) {
  const controller = new AbortController();
  const close = () => { if (!res.writableEnded) controller.abort(); };
  res.once("close", close);
  if (res.destroyed) controller.abort();
  return { signal: controller.signal, release: () => res.off("close", close) };
}
