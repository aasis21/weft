# Event envelope

[Documentation handbook: protocol reference](https://aasis21.github.io/weft/#event-envelope)

Weft uses one nested envelope for messages exchanged between the phone, Station,
and Copilot session extensions. The shared contract lives in
`shared/messages.mjs` and `shared/messages.d.ts`.

## Wire format

```ts
interface EventEnvelope {
  eventType: string;    // "stream" | "prompt" | "approval" | "decision"
                         // | "elicitation" | "elicitation_response" | "control"
  eventSubtype: string; // fine-grained type scoped under eventType
  channelId?: string;   // populated by the secure channel on publish
  sessionId?: string;   // present when the event identifies a Copilot session
  senderId?: string;    // sender identity, when stamped
  senderName?: string;  // display label, when available
  msg: Record<string, unknown>;  // everything kind-specific — nested, never flattened
  ts: number;
}
```

Design principles:

- **`eventType` is the transport-level publish/subscribe event.** The transport
  subscribes only to the event families the client understands.
- **`eventSubtype` is scoped under `eventType`.** Together they identify the
  message without a separate mapping layer.
- **`msg` is always an object,** even when empty (`interrupt`, `state_request`).
  Nothing kind-specific ever lives outside it.
- **`channelId` and `sessionId` identify routing context** independently of the
  message-specific payload. A Station or device event does not necessarily belong
  to a Copilot session, so `sessionId` is optional.
- **`senderId` and `senderName` identify the source** for attribution in the UI.
- **`ts` records the sender timestamp** in epoch milliseconds.

## Event catalog

These are common session events, not the complete schema. Use
[`shared/messages.d.ts`](../shared/messages.d.ts) for every subtype, optional field,
and payload definition.

| eventType | eventSubtype | `msg{}` contents |
|---|---|---|
| `stream` | `assistant_message` | `{ content, messageId }` |
| `stream` | `assistant_delta` | `{ content, messageId }` |
| `stream` | `intent` | `{ text, thinking }` |
| `stream` | `tool_start` | `{ toolCallId, toolName, args }` |
| `stream` | `tool_complete` | `{ toolCallId, toolName, success, resultPreview }` |
| `stream` | `log` | `{ level, message }` |
| `stream` | `activity` | `{ busy }` |
| `stream` | `user_message` | `{ text, origin, id }` |
| `prompt` | `prompt` | `{ text, attachments?, delivery? }` |
| `approval` | `request` | `{ requestId, toolName, toolArgs, options }` |
| `approval` | `complete` | `{ requestId, decision? }` |
| `decision` | `approval_decision` | `{ requestId, optionId, raw? }` |
| `elicitation` | `request` | `{ requestId, message, mode, requestedSchema, toolCallId, url }` |
| `elicitation` | `complete` | `{ requestId, action }` |
| `elicitation_response` | `response` | `{ requestId, action, content? }` |
| `control` | `channel_up` | `{ cwd, title }` |
| `control` | `session_meta` | `{ title, cwd }` |
| `control` | `channel_down` | `{ reason }` |
| `control` | `heartbeat` | `{ latestTurnIndex, busy }` |
| `control` | `mode` | `{ mode }` |
| `control` | `interrupt` | `{}` |
| `control` | `history_request` | `{ before, since, limit }` |
| `control` | `history` | `{ items, nextCursor, hasMore, since }` |
| `control` | `state_request` | `{}` |
| `control` | `state_snapshot` | `{ busy, abortable, mode, latestTurnIndex, approvals, elicitations }` |

## Station protocol (v4)

Weft 0.3 carries everything between one laptop and the phone on one encrypted channel to
Station (`shared/stationProtocol.mjs`). Besides the device `control` messages below it adds
two event types:

- **`station`** — Station-level frames, identified by `eventSubtype`: `hello`, `snapshot`,
  `sessions`, `status`, `watch`, `ping`, `pong`, `start`, `resume`, `launch`, `denied`.
- **`session`** — one session's envelope from the catalog above, wrapped as
  `{ eventType: "session", v: 4, routeSessionId, message }`. Station routes it to or from that
  session's local pipe, only for sessions the phone access policy shows.

See [`design/0.3.0-lld.md`](design/0.3.0-lld.md) section 4 for the fields.

## Device events

Device features use `control` messages on the same channel, handled by Station:

| Task | Control subtypes |
| --- | --- |
| Saved sessions the phone may resume (filtered by policy) | `session_list_request`, `session_list` |
| Request current health | `device_monitor_start`, `device_monitor_stop`, `device_snapshot` |
| Shared terminal lifecycle and input | `terminal_request`, `terminal_state` |
| Private terminal output and reconnect screen | `terminal_output`, `terminal_snapshot` |
| Transfer clipboard text explicitly | `clipboard_read`, `clipboard_write`, `clipboard_result` |
| Control a temporary Keep Awake lease | `keep_awake_start`, `keep_awake_stop`, `keep_awake_status_request`, `keep_awake_status` |
| Remove device trust | `forget_device` |

Starting and resuming sessions use the `station` frames `start`, `resume` and `launch`.
Station advertises supported features as capabilities in its `snapshot`.

Health monitoring is capability-negotiated with `device-monitor-v1`. Its snapshot
schema is separate from the session's `state_snapshot`: one describes the laptop,
the other describes a Copilot session. See the shared declarations for monitoring
IDs, sequence numbers, system metrics, application summaries, and issue fields.

Clipboard and Keep Awake are independently capability-negotiated with
`device-clipboard-v1` and `device-keep-awake-v1`. Clipboard messages are correlated
with request IDs and carry plain text only for the explicit operation that requested
it. Keep Awake messages identify a bounded lease and its authoritative expiry.
Clipboard payloads are deliberately omitted from the phone's device event log.

The phone's device event log includes `device_snapshot`, but it is not a lossless
wire capture: consecutive heartbeat/snapshot messages of the same subtype and
direction are coalesced, and retention is bounded. Device and session logs use
separate channels; see [the diagnostic guide](https://aasis21.github.io/weft/#diagnostics).

## Shared terminal controls

Terminal support is separately negotiated through `device-terminal-v1`. It is enabled
by default unless the phone access policy sets `terminal` to `false`.
`terminal_request` carries a correlated action:
`open`, `attach`, `detach`, `input`, `resize`, `claim`, or `close`. Operations on an
existing terminal include its `terminalId`; input also includes a monotonically
increasing `inputSeq`. Station rejects stale terminal identities and sequence gaps,
and does not apply duplicate input twice.

`terminal_state` describes the lifecycle, owner, dimensions, and next accepted input
sequence. `terminal_snapshot` establishes a serialized screen at an output sequence
boundary; later `terminal_output` chunks extend it. A gap requests another snapshot,
not command replay. Buffers and snapshots are bounded, with truncation indicated.

These terminal messages are intentionally excluded from raw diagnostic event-log
capture and persistence. Encryption protects them in transit, but a generic local
event log must not become an unintended terminal transcript.

## Pairing bootstrap

Pairing events are transported before a `SecureChannel` is available:

- `pair.hello` shares the phone public key and fresh nonce.
- `pair.challenge` binds the attempt to a fresh laptop challenge.
- `pair.proof` encrypts the private-key and pairing-grant proof.
- `pair.ack` confirms the negotiated session key in an encrypted,
  nonce-and-challenge-bound acknowledgement.

Only public handshake data is exposed by the hello and challenge. Pairing proofs
and acknowledgements are encrypted.

## Secure channel behavior

`shared/channel.mjs` encrypts the complete event envelope with AES-256-GCM. Each
connection uses a random stream ID and monotonically increasing sequence number.
The receiver authenticates and validates an envelope once, rejects replayed or
retired-stream messages, and then delivers the accepted message to every handler
registered for its `eventType`.

## Implementation map

- `shared/messages.mjs` and `shared/messages.d.ts` define event types, subtypes,
  envelope types, and message factories.
- `shared/pairing.mjs` establishes the session key.
- `shared/channel.mjs` encrypts, sequences, validates, and dispatches envelopes.
- `shared/stationProtocol.mjs` defines the `station` and `session` topics.
- `extension/src/session/phoneRelay.mjs` translates Copilot runtime events into shared
  messages; `extension/src/station/station.mjs` routes them.
- `mobile/src/session/` applies messages to the phone session state.
