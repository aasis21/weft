// SPDX-License-Identifier: Apache-2.0
// Station's Supabase Realtime link: one private broadcast channel for the phone. The Transport
// Station holds is a stable facade, so when the Realtime client has to be rebuilt after a long
// outage, Station's subscriptions move to the new channel without Station noticing.
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { createSupabaseTransport, STATION_STATUS } from "@aasis21/weft-shared";

export const SUPABASE_TIMING = Object.freeze({
  healthyCheckMs: 5 * 60_000,
  idleCheckMs: 15 * 60_000,
  retryMinMs: 5_000,
  retryMaxMs: 60_000,
  failedChecksBeforeRebuild: 3,
});

/** True when the project answers HTTPS at all (any status). */
export async function probeSupabaseProject(url, { timeoutMs = 5_000, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${String(url).replace(/\/+$/, "")}/auth/v1/health`, {
      method: "HEAD", signal: AbortSignal.timeout(timeoutMs), cache: "no-store",
    });
    await response.body?.cancel?.();
    return true;
  } catch {
    return false;
  }
}

export function createSupabaseRealtimeClient({ url, anonKey }, { createClient = createSupabaseClient } = {}) {
  const client = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  // Private broadcast channels are authorized by RLS on realtime.messages with the anon key.
  client.realtime.setAuth(anonKey);
  return client;
}

/**
 * A Transport whose underlying transport can be replaced. Subscriptions and status handlers are
 * kept here and re-attached to each new inner transport.
 */
export function createSwappableTransport() {
  let inner = null;
  let innerSubscriptions = [];
  let closed = false;
  const handlersByEvent = new Map();
  const statusHandlers = new Set();

  const dispatch = (event) => (envelope) => {
    for (const handler of [...(handlersByEvent.get(event) ?? [])]) {
      try { handler(envelope); } catch { /* One faulty subscriber must not break the others. */ }
    }
  };
  const emitStatus = (status, detail) => {
    for (const handler of [...statusHandlers]) {
      try { handler(status, detail); } catch { /* Same isolation as above. */ }
    }
  };
  const subscribeInner = (event) => innerSubscriptions.push(inner.subscribe(event, dispatch(event)));

  const transport = {
    async connect() {
      if (!inner) throw new Error("weft/station: transport is not attached");
      await inner.connect();
    },
    async publish(event, envelope) {
      if (closed) throw new Error("weft/station: transport is closed");
      if (!inner) throw new Error("weft/station: transport is not attached");
      await inner.publish(event, envelope);
    },
    subscribe(event, handler) {
      if (!handlersByEvent.has(event)) {
        handlersByEvent.set(event, new Set());
        if (inner) subscribeInner(event);
      }
      handlersByEvent.get(event).add(handler);
      return () => handlersByEvent.get(event)?.delete(handler);
    },
    onStatus(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    async close() {
      closed = true;
      statusHandlers.clear();
      handlersByEvent.clear();
      await detach();
    },
  };

  async function detach() {
    const previous = inner;
    inner = null;
    for (const unsubscribe of innerSubscriptions) unsubscribe();
    innerSubscriptions = [];
    await previous?.close().catch(() => {});
  }

  return {
    transport,
    async attach(next) {
      await detach();
      inner = next;
      for (const event of handlersByEvent.keys()) subscribeInner(event);
      innerSubscriptions.push(next.onStatus?.((status, detail) => emitStatus(status, detail)) ?? (() => {}));
    },
    detach,
    isClosed: () => closed,
  };
}

/**
 * Supabase link manager. `onChange({ status, detail })` reports STATION_STATUS values:
 * online while the channel is joined, otherwise relay-unavailable with a jittered retry and a
 * client rebuild after repeated failed checks.
 */
export function createSupabaseLink({
  descriptor,
  channelId,
  createClient = (value) => createSupabaseRealtimeClient(value),
  createTransport = createSupabaseTransport,
  probeProject = (url) => probeSupabaseProject(url),
  clock = {
    now: Date.now, random: Math.random, clearTimeout,
    setTimeout: (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref?.(); return timer; },
  },
  timing: timingOverrides = {},
  log = () => {},
  onChange = () => {},
}) {
  const timing = { ...SUPABASE_TIMING, ...timingOverrides };
  const swappable = createSwappableTransport();
  let client = null;
  let channelConnected = false;
  let status = STATION_STATUS.STARTING;
  let detail = null;
  let failedChecks = 0;
  let idle = false;
  let stopping = true;
  let timer = null;
  let running = null;

  function setStatus(next, why = null) {
    if (next === status && why === detail) return;
    status = next;
    detail = why;
    log("supabase.state", { state: next, reason: why ?? undefined }, next === STATION_STATUS.ONLINE ? "info" : "warn");
    onChange({ status: next, detail: why });
  }

  function schedule(ms, reason) {
    if (timer) clock.clearTimeout(timer);
    timer = stopping ? null : clock.setTimeout(() => {
      timer = null;
      void check(reason);
    }, ms);
  }

  const retryDelayMs = () => {
    const base = Math.min(timing.retryMaxMs, timing.retryMinMs * 2 ** Math.max(0, failedChecks - 1));
    return Math.round(Math.min(timing.retryMaxMs, base * (0.8 + 0.4 * clock.random())));
  };

  async function connectChannel() {
    const previousClient = client;
    client = createClient(descriptor);
    channelConnected = false;
    const inner = createTransport({ client, channelId });
    await swappable.attach(inner);
    inner.onStatus?.((value) => {
      if (stopping) return;
      channelConnected = value === "connected";
      if (channelConnected) {
        failedChecks = 0;
        setStatus(STATION_STATUS.ONLINE);
        schedule(idle ? timing.idleCheckMs : timing.healthyCheckMs, "periodic");
      } else {
        void check("channel-dropped");
      }
    });
    await previousClient?.realtime?.disconnect?.();
    inner.connect().catch(() => { if (!stopping) void check("connect-failed"); });
  }

  async function runCheck() {
    if (stopping) return;
    if (channelConnected) {
      failedChecks = 0;
      setStatus(STATION_STATUS.ONLINE);
      schedule(idle ? timing.idleCheckMs : timing.healthyCheckMs, "periodic");
      return;
    }
    const reachable = await probeProject(descriptor.url);
    if (stopping || channelConnected) return;
    failedChecks += 1;
    setStatus(STATION_STATUS.RELAY_UNAVAILABLE, reachable ? "channel-disconnected" : "project-unreachable");
    if (failedChecks % timing.failedChecksBeforeRebuild === 0 && reachable) {
      log("supabase.rebuild", { attempt: failedChecks }, "warn");
      await connectChannel();
    }
    schedule(retryDelayMs(), "retry");
  }

  function check() {
    if (stopping) return Promise.resolve(status);
    running ??= runCheck().catch((error) => {
      log("supabase.check_failed", { error: error?.name ?? "Error" }, "error");
      schedule(retryDelayMs(), "retry");
    }).then(() => status).finally(() => { running = null; });
    return running;
  }

  return {
    transport: swappable.transport,
    async start() {
      if (!stopping) return;
      stopping = false;
      setStatus(STATION_STATUS.STARTING);
      await connectChannel();
      schedule(timing.retryMinMs, "startup");
    },
    async stop() {
      stopping = true;
      if (timer) clock.clearTimeout(timer);
      timer = null;
      await swappable.detach();
      await client?.realtime?.disconnect?.();
      client = null;
    },
    check,
    setIdle(value) {
      idle = Boolean(value);
      if (!stopping && channelConnected) schedule(idle ? timing.idleCheckMs : timing.healthyCheckMs, "periodic");
    },
    status: () => ({ status, detail }),
    descriptor: () => ({ kind: "supabase", url: descriptor.url, anonKey: descriptor.anonKey }),
  };
}
