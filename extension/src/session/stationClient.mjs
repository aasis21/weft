// SPDX-License-Identifier: Apache-2.0
//
// One Copilot session's connection to Station. It dials Station's local pipe (pipe.mjs), keeps
// Station's session list fresh with cheap meta frames, and adapts the pipe into the channel shape
// the phone relay expects ({ send, onEvent, close }). The relay is bound only while Station
// reports the phone connected AND this session visible; otherwise it is detached and the session
// sends nothing toward the phone (catch-up is still captured on disk).
import { createStationPipeClient, PIPE_FRAME } from "../station/pipe.mjs";

const META_FIELDS = ["title", "busy", "pendingApprovals", "pendingForms", "lastActivityAt"];

function createPipeChannel(sendFrame) {
  const subscriptions = new Map();
  let open = true;
  return {
    send(message) {
      if (!open || !sendFrame({ t: PIPE_FRAME.MSG, m: message })) {
        return Promise.reject(new Error("The phone is not connected."));
      }
      return Promise.resolve();
    },
    onEvent(eventType, handler) {
      let handlers = subscriptions.get(eventType);
      if (!handlers) {
        handlers = new Set();
        subscriptions.set(eventType, handlers);
      }
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close() {},
    deliver(message) {
      if (!open) return;
      for (const handler of [...(subscriptions.get(message.eventType) ?? [])]) {
        try {
          const result = handler(message);
          if (result && typeof result.catch === "function") result.catch(() => {});
        } catch {
          // One handler must not stop the others.
        }
      }
    },
    retire() {
      open = false;
      subscriptions.clear();
    },
  };
}

/**
 * @param {object} options
 * @param {{ sessionId: string, host: "cli"|"app", cwd: string, title?: string, pid?: number, version: string, launchToken?: string|null }} options.identity
 * @param {{ rebind(channel): Promise<void>, detach(): void }} [options.relay] - may be set later with setRelay
 * @param {(event: string, fields?: object, level?: string) => void} [options.log]
 */
export function connectSessionToStation({
  identity,
  relay = null,
  baseDir,
  log = () => {},
  createPipeClient = createStationPipeClient,
  pipeOptions = {},
  onStateChange = () => {},
  onReload = () => {},
  onPrompt = () => {},
} = {}) {
  if (!identity?.sessionId) throw new Error("Station client: identity.sessionId is required");
  let meta = { title: identity.title ?? "" };
  let stationConnected = false;
  let phoneConnected = false;
  let visible = false;
  let channel = null;
  let launchToken = identity.launchToken ?? null;
  let closed = false;

  const client = createPipeClient({
    baseDir,
    ...pipeOptions,
    hello: () => ({
      sessionId: identity.sessionId,
      host: identity.host === "app" ? "app" : "cli",
      cwd: identity.cwd ?? "",
      pid: identity.pid ?? process.pid,
      title: meta.title ?? "",
      version: identity.version ?? "",
      ...(launchToken ? { launchToken } : {}),
    }),
    onConnection: (connected) => {
      stationConnected = connected;
      if (connected) {
        // The launch token binds exactly one hello; a reconnect is not a new launch.
        launchToken = null;
        client.send({ t: PIPE_FRAME.META, ...meta });
        log("station.connected", { sessionId: identity.sessionId });
      } else {
        phoneConnected = false;
        log("station.disconnected", { sessionId: identity.sessionId });
      }
      apply();
    },
    onMessage: (frame) => {
      if (frame.t === PIPE_FRAME.WELCOME || frame.t === PIPE_FRAME.PHONE) {
        phoneConnected = frame.t === PIPE_FRAME.WELCOME ? frame.phoneConnected === true : frame.connected === true;
        visible = frame.visible === true;
        apply();
        return;
      }
      if (frame.t === PIPE_FRAME.MSG && frame.m && typeof frame.m === "object" && typeof frame.m.eventType === "string") {
        channel?.deliver(frame.m);
        return;
      }
      if (frame.t === PIPE_FRAME.PROMPT && typeof frame.text === "string" && frame.text) {
        try {
          onPrompt(frame.text);
        } catch {
          // the prompt is best-effort
        }
        return;
      }
      if (frame.t === PIPE_FRAME.RELOAD) {
        try {
          onReload({ whenIdle: frame.whenIdle !== false });
        } catch {
          // reload is best-effort
        }
      }
    },
  });

  function apply() {
    const wanted = !closed && stationConnected && phoneConnected && visible;
    if (wanted && !channel) {
      channel = createPipeChannel((frame) => client.send(frame));
      const bound = channel;
      Promise.resolve(relay?.rebind(bound)).catch((error) => {
        log("relay.rebind_failed", { error: error?.name ?? "Error" }, "warn");
      });
    } else if (!wanted && channel) {
      channel.retire();
      channel = null;
      relay?.detach();
    }
    try {
      onStateChange(state());
    } catch {
      // observers are best-effort
    }
  }

  function state() {
    return { stationConnected, phoneConnected, visible, attached: channel !== null };
  }

  return {
    start() {
      client.start();
    },
    setRelay(next) {
      relay = next;
      if (channel && relay) {
        Promise.resolve(relay.rebind(channel)).catch(() => {});
      }
    },
    /** Merge changed summary fields and tell Station (no-op when nothing changed). */
    updateMeta(next = {}) {
      const changed = {};
      for (const field of META_FIELDS) {
        if (next[field] !== undefined && next[field] !== meta[field]) changed[field] = next[field];
      }
      if (!Object.keys(changed).length) return;
      meta = { ...meta, ...changed };
      client.send({ t: PIPE_FRAME.META, ...changed });
    },
    /** `/weft show` or `/weft hide`. False when Station is not reachable. */
    setVisible(nextVisible) {
      return client.send({ t: PIPE_FRAME.VISIBILITY, visible: nextVisible === true });
    },
    state,
    async close(reason = "session_end") {
      if (closed) return;
      closed = true;
      apply();
      await client.close(reason);
    },
  };
}
