export function createLifecycle() {
  let draining = false;
  return { isDraining: () => draining, beginDraining: () => { draining = true; } };
}

export const lifecycle = createLifecycle();

// Leave five seconds inside Render's default 30-second SIGTERM window. Longer
// windows must be paired with an explicitly configured platform shutdown delay.
export function shutdownTimeoutMs(env = process.env) {
  const value = Number(env.SHUTDOWN_TIMEOUT_MS);
  return Number.isInteger(value) && value >= 1000 && value <= 290000 ? value : 25000;
}

export function createGracefulShutdown({ server, disconnectClients, stopRealtime, closeCache, closeDatabase,
  state = lifecycle, timeoutMs = 25000, exit = code => process.exit(code), logger = console,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let flight;
  return (signal) => {
    if (flight) return flight;
    state.beginDraining();
    flight = (async () => {
      let failed = false, exited = false;
      const finish = (code) => { if (!exited) { exited = true; exit(code); } };
      const deadline = setTimer(() => {
        logger.error("[shutdown] Drain deadline exceeded; terminating.");
        finish(1);
      }, timeoutMs);
      deadline.unref?.();
      logger.log(`${signal} received, draining active requests`);
      const attempt = async (name, operation) => {
        try { await operation(); }
        catch {
          failed = true;
          // Driver error messages can contain connection credentials.
          logger.error(`[shutdown] ${name} failed.`);
        }
      };
      const httpClosed = new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      }).then(() => null, error => error);
      // Long-lived socket/polling sessions must not hold HTTP shutdown open.
      // Keep the change stream active until already admitted HTTP writes finish.
      await attempt("socket disconnect", async () => {
        disconnectClients();
        server.closeIdleConnections?.();
      });
      await attempt("HTTP drain", async () => { const error = await httpClosed; if (error) throw error; });
      await attempt("realtime cleanup", stopRealtime);
      await attempt("cache cleanup", closeCache);
      await attempt("database cleanup", closeDatabase);
      clearTimer(deadline);
      finish(failed ? 1 : 0);
    })();
    return flight;
  };
}
