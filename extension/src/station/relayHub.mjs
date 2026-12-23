// SPDX-License-Identifier: Apache-2.0
// The in-process WebSocket relay that the Dev Tunnel forwards the phone to. Peers that connect
// with the same `?channelId=` share a room; every frame one peer sends is forwarded unchanged to
// the other peers in that room (the payload is already end-to-end encrypted, see
// shared/transport-relay.mjs). Station joins its own room as an in-process peer, so restarting
// the tunnel host never disturbs Station's transport.
import { WebSocketServer } from "ws";

const OPEN = 1;
const CLOSED = 3;
const PEER_PING_INTERVAL_MS = 60_000;

/**
 * A WebSocket-shaped peer that lives inside this process (readyState, send, close and
 * add/removeEventListener), so `createRelayTransport({ socket })` can use it unchanged.
 */
function createInProcessPeer({ onSend, onClose }) {
  const listeners = new Map();
  const peer = {
    readyState: OPEN,
    send(data) {
      if (peer.readyState !== OPEN) throw new Error("in-process relay peer is closed");
      onSend(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {
      if (peer.readyState === CLOSED) return;
      peer.readyState = CLOSED;
      onClose();
      peer.dispatch("close", { reason: "closed" });
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    deliver(text) {
      if (peer.readyState === OPEN) peer.dispatch("message", { data: text });
    },
    dispatch(type, event) {
      for (const handler of [...(listeners.get(type) ?? [])]) {
        try { handler(event); } catch { /* One faulty listener must not break delivery. */ }
      }
    },
  };
  return peer;
}

/**
 * Create the relay hub. Rooms and in-process peers work immediately; `listen()` starts accepting
 * WebSocket peers on 127.0.0.1.
 */
export function createRelayHub({ host = "127.0.0.1", createServer = (options) => new WebSocketServer(options),
  pingIntervalMs = PEER_PING_INTERVAL_MS, now = Date.now } = {}) {
  const rooms = new Map();
  const peersGoneHandlers = new Map();
  let server = null;
  let pingTimer = null;

  const join = (channelId, member) => {
    if (!rooms.has(channelId)) rooms.set(channelId, new Set());
    rooms.get(channelId).add(member);
  };
  const leave = (channelId, member) => {
    const room = rooms.get(channelId);
    if (!room) return;
    room.delete(member);
    if (room.size === 0) rooms.delete(channelId);
  };
  const forward = (channelId, sender, data, isBinary) => {
    for (const member of rooms.get(channelId) ?? []) {
      if (member !== sender) member.deliver(data, isBinary);
    }
  };

  function acceptSocket(socket, request) {
    const channelId = new URL(request?.url ?? "/", "http://localhost").searchParams.get("channelId");
    if (!channelId) {
      socket.close(1008, "channelId required");
      return;
    }
    const member = {
      remote: true,
      deliver(data, isBinary) {
        if (socket.readyState === OPEN) socket.send(data, { binary: Boolean(isBinary) });
      },
    };
    let alive = true;
    socket.isAliveForRelay = () => {
      const wasAlive = alive;
      alive = false;
      return wasAlive;
    };
    socket.on("pong", () => { alive = true; });
    join(channelId, member);
    socket.on("message", (data, isBinary) => {
      alive = true;
      forward(channelId, member, isBinary ? data : data.toString("utf8"), isBinary);
    });
    socket.on("close", () => {
      leave(channelId, member);
      if ([...(rooms.get(channelId) ?? [])].some((other) => other.remote)) return;
      for (const handler of [...(peersGoneHandlers.get(channelId) ?? [])]) {
        try { handler(); } catch { /* One faulty listener must not stop the others. */ }
      }
    });
    socket.on("error", () => { /* "close" follows and removes the member. */ });
  }

  return {
    /** Start listening; resolves with the bound port. Rejects with EADDRINUSE when the port is taken. */
    async listen(port = 0) {
      if (server) throw new Error("relay hub is already listening");
      const candidate = createServer({ host, port });
      try {
        await new Promise((resolve, reject) => {
          candidate.once("listening", resolve);
          candidate.once("error", reject);
        });
      } catch (error) {
        candidate.close();
        throw error;
      }
      server = candidate;
      server.on("connection", acceptSocket);
      server.on("error", () => { /* Per-connection errors are handled on each socket. */ });
      if (pingIntervalMs > 0) {
        let lastTickAt = now();
        pingTimer = setInterval(() => {
          // A late tick means Station's own loop stalled: the phone's pong may be waiting unread in
          // the socket, so nobody is judged on that round; each peer just gets a fresh ping.
          const at = now();
          const late = at - lastTickAt > pingIntervalMs * 1.5;
          lastTickAt = at;
          for (const socket of server.clients) {
            const alive = socket.isAliveForRelay ? socket.isAliveForRelay() : true;
            if (!alive && !late) socket.terminate();
            else socket.ping();
          }
        }, pingIntervalMs);
        pingTimer.unref?.();
      }
      return this.port;
    },
    get port() {
      const address = server?.address();
      return typeof address === "object" && address ? address.port : null;
    },
    /** An in-process WebSocket-shaped peer in `channelId`'s room, for `createRelayTransport`. */
    connectLocalPeer(channelId) {
      if (!channelId) throw new Error("channelId is required");
      const member = {};
      const peer = createInProcessPeer({
        onSend: (text) => forward(channelId, member, text, false),
        onClose: () => leave(channelId, member),
      });
      member.deliver = (data, isBinary) => peer.deliver(isBinary ? Buffer.from(data).toString("utf8") : String(data));
      join(channelId, member);
      return peer;
    },
    roomSize(channelId) {
      return rooms.get(channelId)?.size ?? 0;
    },
    /** `handler()` runs when the last WebSocket peer (the phone) leaves `channelId`'s room. */
    onRemotePeersGone(channelId, handler) {
      if (!peersGoneHandlers.has(channelId)) peersGoneHandlers.set(channelId, new Set());
      peersGoneHandlers.get(channelId).add(handler);
      return () => peersGoneHandlers.get(channelId)?.delete(handler);
    },
    async close() {
      clearInterval(pingTimer);
      pingTimer = null;
      const closing = server;
      server = null;
      if (!closing) return;
      for (const socket of closing.clients) socket.close(1001, "server shutting down");
      await new Promise((resolve) => closing.close(() => resolve()));
    },
  };
}

/**
 * Listen on the persisted port so the public tunnel URL stays the same. A port held briefly by a
 * process that is still exiting is retried; if it stays taken, an OS-assigned port is used and the
 * caller learns that the URL changes.
 */
export async function listenOnPreferredPort(hub, preferredPort, {
  attempts = 5, retryMs = 1_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (Number.isSafeInteger(preferredPort) && preferredPort > 0) {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return { port: await hub.listen(preferredPort), changed: false };
      } catch (error) {
        if (error?.code !== "EADDRINUSE") throw error;
        if (attempt < attempts) await sleep(retryMs);
      }
    }
  }
  const port = await hub.listen(0);
  return { port, changed: Number.isSafeInteger(preferredPort) && preferredPort > 0 };
}
