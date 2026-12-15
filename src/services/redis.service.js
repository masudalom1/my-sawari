import { randomUUID } from "node:crypto";
import { redisDiagnostics, redisFailureReason as failureReason } from "./redisDiagnostics.js";

// One lazy connection per cache singleton, no offline replay. Cache admission
// starts a single background recovery loop; requests never await its handshake.
export function createRedisTransport(
  config,
  stateKey,
  {
    loadClient = () => import("redis"),
    now = Date.now,
    random = Math.random,
    warn = failure => redisDiagnostics.failure(failure),
    info = event => redisDiagnostics.lifecycle(event),
  } = {},
) {
  let client,
    clientLifetime,
    connecting,
    closing,
    retryTimer,
    backgroundRecovery = false,
    retryAfter = 0,
    lastWarning = -Infinity,
    closed = false,
    failures = 0;
  let connections = 0,
    readyEvents = 0,
    errorEvents = 0,
    disconnects = 0,
    commands = 0,
    timeouts = 0,
    lastConnectMs = null,
    lastRecoveryMs = null,
    lastReadyEventAt = null,
    lastReadyAt = null,
    lastSuccessAt = null,
    lastFailure = null;
  const retired = new WeakSet();
  const readyListeners = new Set();
  const shutdown = new AbortController();
  const logInfo = event => { try { info(event); } catch { /* diagnostic sink only */ } };
  const scheduleRecovery = () => {
    if (closed || !backgroundRecovery || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void ready().catch(() => { scheduleRecovery(); });
    }, Math.max(0, retryAfter - now()));
    // Redis availability must not keep a shutting-down process alive.
    retryTimer.unref?.();
  };
  const destroy = (instance) => {
    if (!instance) return;
    retired.add(instance);
    try {
      // node-redis can be !isOpen while close() still drains a live socket.
      instance.destroy();
    } catch {
      /* already closed */
    }
  };
  const reset = (expected, failure) => {
    if (closed || (expected && client !== expected)) return;
    const base = Math.min(
      config.reconnectMaxMs,
      config.reconnectMinMs * 2 ** Math.min(failures++, 10),
    );
    retryAfter =
      now() +
      Math.min(config.reconnectMaxMs, Math.floor(base * (1 + random() * 0.2)));
    lastFailure = { ...failure, retryInMs: Math.max(0, retryAfter - now()) };
    if (now() - lastWarning >= 60_000) {
      lastWarning = now();
      try { warn({ ...lastFailure }); } catch { /* diagnostic sink only */ }
    }
    const previous = client, lifetime = clientLifetime;
    client = undefined;
    clientLifetime = undefined;
    lifetime?.abort(new Error("Cache connection retired"));
    destroy(previous);
    scheduleRecovery();
  };
  async function bounded(task, timeoutMs, onTimeout = () => {}, signal) {
    if (signal?.aborted) throw signal.reason;
    let timer, onAbort;
    const cancellation = new AbortController();
    // any() uses weak dependencies instead of adding one listener per command
    // to the shared lifetime signal. Each operation removes its own listener.
    const abortSignal = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (abortSignal.aborted) throw abortSignal.reason;
          return task(abortSignal);
        }),
        new Promise((_, reject) => {
          if (timeoutMs !== null) {
            timer = setTimeout(() => {
              timeouts++;
              const error = Object.assign(new Error("Redis operation timed out"), { code: "REDIS_TIMEOUT" });
              reject(error);
              cancellation.abort(error);
              onTimeout();
            }, timeoutMs);
          }
          onAbort = () => reject(abortSignal.reason);
          abortSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) abortSignal.removeEventListener("abort", onAbort);
    }
  }
  const assertReady = (instance) => {
    if (closed) throw new Error("Cache closed");
    if (client !== instance || retired.has(instance) || !instance?.isOpen || !instance.isReady)
      throw Object.assign(new Error("Cache connection is not ready"), { code: "REDIS_NOT_READY" });
  };
  const ready = async () => {
    if (closed) throw new Error("Cache closed");
    if (now() < retryAfter) throw Object.assign(new Error("Cache temporarily unavailable"), { code: "REDIS_CIRCUIT_OPEN" });
    if (connecting) return connecting;
    if (client?.isReady && client.isOpen && !retired.has(client)) return client;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (client) {
      const error = Object.assign(new Error("Cache connection is not ready"), { code: "REDIS_NOT_READY" });
      reset(client, { phase: "socket", reason: "not_ready", timeoutMs: null, elapsedMs: 0, at: now() });
      throw error;
    }
    if (!connecting) {
      logInfo("connecting");
      let instance, phase = "client_init", startedAt = now(), timeoutMs = null;
      connecting = (async () => {
        // Local module loading has no Redis latency budget, but shutdown must
        // reject its waiters immediately even if the filesystem import is stuck.
        const { createClient } = await bounded(() => loadClient(), null, undefined, shutdown.signal);
        if (closed) throw new Error("Cache closed");
        instance = createClient({
          url: config.url,
          disableOfflineQueue: true,
          commandsQueueMaxLength: 128,
          socket: {
            connectTimeout: config.connectTimeoutMs,
            reconnectStrategy: false,
          },
        });
        client = instance;
        const lifetime = new AbortController();
        clientLifetime = lifetime;
        // URL credentials use Redis ACL auth; rediss:// enables verified TLS.
        instance.on("error", (error) => {
          if (closed || client !== instance || retired.has(instance)) return;
          errorEvents++;
          reset(instance, { phase: phase === "ready" ? "socket" : phase,
            operation: "error", reason: failureReason(error),
            timeoutMs: phase === "ready" ? null : timeoutMs,
            elapsedMs: phase === "ready" ? 0 : Math.max(0, now() - startedAt), at: now() });
        });
        instance.on("ready", () => {
          if (closed || client !== instance || retired.has(instance) || !instance.isReady) return;
          readyEvents++;
          lastReadyEventAt = now();
          // TCP/Redis readiness is not cache readiness: await the epoch below.
        });
        instance.on("end", () => {
          if (closed || client !== instance || retired.has(instance)) return;
          disconnects++;
          reset(instance, { phase: phase === "ready" ? "socket" : phase,
            operation: "end", reason: "network", timeoutMs: null, elapsedMs: 0, at: now() });
        });
        phase = "connect";
        startedAt = now();
        timeoutMs = config.connectTimeoutMs;
        await bounded(
          async () => {
            await instance.connect();
            if (closed || client !== instance || retired.has(instance)) {
              destroy(instance);
              throw new Error("Cache connection retired");
            }
          },
          config.connectTimeoutMs,
          () => destroy(instance),
          lifetime.signal,
        );
        lastConnectMs = Math.max(0, now() - startedAt);
        assertReady(instance);
        // Writes may have happened while this instance could not invalidate.
        // Retire old distributed snapshots before reconnect reuse.
        phase = "recovery_epoch";
        startedAt = now();
        timeoutMs = config.commandTimeoutMs;
        await bounded(
          (abortSignal) =>
            instance
              .withCommandOptions({ abortSignal })
              .hSet(stateKey, "epoch", randomUUID()),
          config.commandTimeoutMs,
          () => destroy(instance),
          lifetime.signal,
        );
        lastRecoveryMs = Math.max(0, now() - startedAt);
        assertReady(instance);
        phase = "ready";
        connections++;
        lastReadyAt = now();
        logInfo("ready");
        // Only acknowledged epoch retirement admits cache reuse. Observers
        // retire old local snapshots/flights before this connection is exposed.
        for (const listener of readyListeners) listener();
        return instance;
      })()
        .catch((error) => {
          reset(instance, { phase, reason: failureReason(error), timeoutMs,
            elapsedMs: Math.max(0, now() - startedAt), at: now() });
          throw error;
        })
        .finally(() => {
          connecting = undefined;
        });
    }
    return connecting;
  };
  const command = async (name, args) => {
    const instance = await ready();
    const lifetime = clientLifetime;
    const startedAt = now();
    try {
      assertReady(instance);
      commands++;
      const result = await bounded(
        (abortSignal) => {
          assertReady(instance);
          return instance.withCommandOptions({ abortSignal })[name](...args);
        },
        config.commandTimeoutMs,
        () => destroy(instance),
        lifetime.signal,
      );
      assertReady(instance);
      failures = 0;
      lastSuccessAt = now();
      return result;
    } catch (error) {
      reset(instance, { phase: "command", operation: name, reason: failureReason(error),
        timeoutMs: config.commandTimeoutMs, elapsedMs: Math.max(0, now() - startedAt), at: now() });
      throw error;
    }
  };
  return {
    prepare() {
      if (closed) return false;
      backgroundRecovery = true;
      if (now() < retryAfter) { scheduleRecovery(); return false; }
      if (connecting) return false;
      if (client?.isReady && client.isOpen && !retired.has(client)) return true;
      void ready().catch(() => {});
      return false;
    },
    // Explicit initialization for diagnostics; HTTP cache reads use prepare().
    connect: async () => { await ready(); },
    onReady(listener) {
      if (closed) return () => {};
      readyListeners.add(listener);
      return () => readyListeners.delete(listener);
    },
    // Failures are reset at this transport boundary, including eventless hangs.
    eval: (...args) => command("eval", args),
    set: (...args) => command("set", args),
    health: () => ({
      status: closed
        ? "closed"
        : now() < retryAfter
          ? "cooldown"
          : connecting
            ? "connecting"
            : client?.isReady && client.isOpen && !retired.has(client)
              ? "ready"
              : "idle",
      connections,
      readyEvents,
      errorEvents,
      disconnects,
      commands,
      timeouts,
      lastConnectMs,
      lastRecoveryMs,
      lastReadyEventAt,
      lastReadyAt,
      lastSuccessAt,
      lastFailure: lastFailure && { ...lastFailure },
      retryInMs: Math.max(0, retryAfter - now()),
      backgroundRecovery,
      retryScheduled: Boolean(retryTimer),
    }),
    close() {
      if (closing) return closing;
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      readyListeners.clear();
      const previous = client, lifetime = clientLifetime;
      const pendingConnection = previous && connecting;
      client = undefined;
      clientLifetime = undefined;
      closing = Promise.resolve().then(async () => {
        try {
          if (previous?.isOpen)
            await bounded(
              () => previous.close(),
              config.commandTimeoutMs,
              () => destroy(previous),
            );
        } catch {
          /* shutdown always releases the socket */
        } finally {
          destroy(previous);
          await pendingConnection?.catch(() => {});
        }
      });
      // Publish the shutdown flight before abort callbacks can re-enter close().
      shutdown.abort(new Error("Cache closed"));
      lifetime?.abort(new Error("Cache closed"));
      return closing;
    },
  };
}
