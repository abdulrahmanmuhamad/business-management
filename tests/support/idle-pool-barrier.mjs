import { createRequire } from "node:module";

const channel = "bm-outage-idle-v1";
const budget = 4000;

// Also imported by the parent; instrumentation is installed only by --import
// in the one IPC-enabled outage worker, never by global NODE_OPTIONS.
export function idlePoolBarrier(child, id, evidence) {
  const messages = new Map();
  const waiters = new Set();
  let failure;
  function fail(message) {
    failure ??= new Error(`Idle pool barrier: ${message}`);
    for (const wake of waiters) wake();
  }
  function onMessage(message) {
    if (message?.channel !== channel || message.id !== id) return;
    if (JSON.stringify(message).length > 2048 || messages.size >= 8) return fail("invalid IPC evidence");
    if (messages.has(message.phase)) return fail("duplicate IPC phase");
    messages.set(message.phase, message);
    evidence.push(message);
    console.info("Outage barrier", JSON.stringify(message));
    if (message.phase === "failed") fail(message.reason);
    for (const wake of waiters) wake();
  }
  const onExit = () => fail("child exited before acknowledgement");
  const onDisconnect = () => fail("IPC disconnected");
  const onError = () => fail("child process error");
  child.on("message", onMessage);
  child.on("exit", onExit);
  child.on("disconnect", onDisconnect);
  child.on("error", onError);
  function send(phase) {
    if (!child.connected) return fail("IPC unavailable");
    child.send({ channel, id, phase }, (error) => { if (error) fail("IPC send failed"); });
  }
  function wait(phase, cleanup = false) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`Idle pool barrier: missing ${phase} acknowledgement`)), budget);
      function finish(error, value) {
        clearTimeout(timer); waiters.delete(wake);
        if (error) reject(error); else resolve(value);
      }
      function wake() {
        if (!cleanup && failure) finish(failure);
        else if (messages.has(phase)) finish(undefined, messages.get(phase));
        else if (cleanup && !child.connected) finish(failure ?? new Error("Idle pool barrier: child disconnected during cleanup"));
      }
      waiters.add(wake); wake();
    });
  }
  return {
    async arm() { send("arm"); await wait("armed"); return wait("idle"); },
    poolError() { return wait("pool-error"); },
    async release() { send("release"); return wait("released"); },
    async close() {
      const errors = [];
      try {
        if (!messages.has("released")) { send("disarm"); await wait("released", true); }
      } catch (error) { errors.push(error);
      } finally {
        child.off("message", onMessage); child.off("exit", onExit);
        child.off("disconnect", onDisconnect); child.off("error", onError);
        // Never await normal worker shutdown with an unacknowledged hold. The
        // exact owned child is the fallback if IPC cannot confirm disarm and
        // settlement; the cleanup error above is retained. Do not manually
        // disconnect IPC: Windows/Node can then omit the child's 'close' event.
        if (!messages.has("released") && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      if (errors.length) throw new AggregateError(errors, "Idle pool barrier cleanup failed");
    }
  };
}

function install(id) {
  // Resolve exactly as packages/database/dist/pool.js does, including pnpm's
  // bound Pool class and its lockfile-pinned pg-pool implementation.
  const require = createRequire(new URL("../../packages/database/dist/pool.js", import.meta.url));
  const { Pool } = require("pg");
  const prototype = Pool.prototype;
  const originalConnect = prototype.connect;
  const originalReleaseOnce = prototype._releaseOnce;
  let pool, timer, idleClients;
  let phase = "initial", transit = 0, admitted = 0, completedReleases = 0, acknowledgedAdmissions;
  const checkedOut = new Set();
  const held = [];
  const target = (candidate) => candidate.options.connectionString === process.env.WORKER_DATABASE_URL;
  function send(next, data = {}) {
    if (!process.connected) return disarm();
    process.send({ channel, id, phase: next, ...data }, (error) => { if (error) disarm(); });
  }
  function fail(reason) {
    if (phase === "failed" || phase === "released") return;
    phase = "failed"; send("failed", { reason });
    disarm();
  }
  function check() {
    if (phase === "disarming") {
      if (transit === 0 && checkedOut.size === 0) {
        phase = "released"; send("released", { held: held.length, admitted, completedReleases });
        detach();
      }
      return;
    }
    if (phase !== "armed" || !pool || transit || checkedOut.size || pool.waitingCount) return;
    // Inspect completed release internals, not the early 'release' event. The
    // microtask runs after the caller's synchronous transaction-finally removes
    // its listener. Every connected client must have only its real idle listener.
    const idle = pool._idle;
    if (!idle.length || pool.totalCount !== idle.length || !completedReleases) return;
    if (!idle.every(({ client, idleListener }) => client._queryable && !client._ending &&
      !client.connection.stream.destroyed && Number.isInteger(client.processID) &&
      client.listeners("error").length === 1 && client.listeners("error")[0] === idleListener)) {
      return fail("idle client or transaction listener invariant failed");
    }
    idleClients = new Set(idle.map(({ client }) => client));
    acknowledgedAdmissions = admitted;
    phase = "idle";
    send("idle", { backendPids: [...idleClients].map((client) => client.processID),
      admitted, completedReleases, checkedOut: checkedOut.size, transit, waiting: pool.waitingCount });
  }
  function onPoolError(error, client) {
    if (phase === "pool-error" && idleClients.has(client)) return;
    if (phase !== "idle") return fail("pool error outside acknowledged idle hold");
    if (!idleClients.has(client) || admitted !== acknowledgedAdmissions || transit || checkedOut.size) {
      return fail("pool error did not belong to held idle client");
    }
    phase = "pool-error";
    send("pool-error", { backendPid: client.processID, admitted,
      admittedSinceIdle: admitted - acknowledgedAdmissions,
      code: typeof error.code === "string" && /^[A-Z0-9_]{2,40}$/u.test(error.code) ? error.code : "UNKNOWN" });
  }
  function onRemove(client) {
    // pg may synchronously emit remove inside makeIdleListener's _remove,
    // immediately before emitting the genuine pool error in the same stack.
    queueMicrotask(() => {
      if (phase === "idle" && idleClients.has(client)) fail("acknowledged idle client lost before pool error");
    });
  }
  function observe(candidate) {
    if (pool === candidate) return;
    if (pool) return fail("multiple target pools");
    pool = candidate;
    // The production pool handler was registered at construction, before connect.
    pool.on("error", onPoolError); pool.on("remove", onRemove);
  }
  function dispatch(receiver, args) {
    transit += 1; admitted += 1;
    let done = false;
    const settled = () => { if (!done) { done = true; transit -= 1; queueMicrotask(check); } };
    try {
      if (typeof args[0] === "function") {
        const callback = args[0];
        return Reflect.apply(originalConnect, receiver, [function (...values) {
          settled(); return Reflect.apply(callback, this, values);
        }, ...args.slice(1)]);
      }
      const result = Reflect.apply(originalConnect, receiver, args);
      // Return the driver's original promise; observation handles both outcomes
      // without replacing the caller's rejection or creating an unhandled one.
      result.then(settled, settled);
      return result;
    } catch (error) { settled(); throw error; }
  }
  prototype.connect = function (...args) {
    if (!target(this)) return Reflect.apply(originalConnect, this, args);
    observe(this);
    if (!["armed", "idle", "pool-error"].includes(phase)) return dispatch(this, args);
    if (held.length >= 8) { fail("held acquisition limit exceeded"); return dispatch(this, args); }
    if (typeof args[0] === "function") {
      held.push(() => dispatch(this, args));
      return undefined;
    }
    return new this.Promise((resolve, reject) => {
      held.push(() => { try { resolve(dispatch(this, args)); } catch (error) { reject(error); } });
    });
  };
  prototype._releaseOnce = function (...args) {
    const release = Reflect.apply(originalReleaseOnce, this, args);
    if (!target(this)) return release;
    const token = {};
    checkedOut.add(token);
    // pg replaces client.release on every checkout. Wrapping its factory also
    // covers callback-form release, preserving pg's exactly-once guard.
    return function (...releaseArgs) {
      const result = Reflect.apply(release, this, releaseArgs);
      queueMicrotask(() => { checkedOut.delete(token); completedReleases += 1; check(); });
      return result;
    };
  };
  function detach() {
    // These were inherited methods on pg's BoundPool; restore that shape only
    // after held acquisitions and their eventual releases have settled.
    delete prototype.connect; delete prototype._releaseOnce;
    pool?.off("error", onPoolError); pool?.off("remove", onRemove);
    process.off("message", onMessage); process.off("disconnect", disarm);
  }
  function disarm() {
    if (phase === "disarming" || phase === "released") return;
    phase = "disarming"; clearTimeout(timer);
    for (const resume of held.splice(0)) resume();
    check();
  }
  function onMessage(message) {
    if (message?.channel !== channel || message.id !== id) return;
    if (message.phase === "disarm") return disarm();
    if (message.phase === "arm" && phase === "initial") {
      phase = "armed"; send("armed", { admitted, transit, checkedOut: checkedOut.size });
      timer = setTimeout(() => fail("hold deadline exceeded"), budget);
      queueMicrotask(check);
    } else if (message.phase === "release" && phase === "pool-error") disarm();
    else fail("unexpected IPC phase");
  }
  process.on("message", onMessage); process.on("disconnect", disarm);
}

if (process.env.BM_OUTAGE_BARRIER_ID && process.send) install(process.env.BM_OUTAGE_BARRIER_ID);
