# Weft security model

[Documentation handbook: security and privacy](https://aasis21.github.io/weft/#security)

Weft's promise: **relay infrastructure stores no session content and cannot decrypt
session traffic.** Supabase or a dev tunnel transports opaque ciphertext.
Confidentiality and integrity live on the paired endpoints.

## Trust boundaries

| Component | Trusted with plaintext? | Notes |
|---|---|---|
| Session extension (laptop) | yes | runs inside each Copilot process; talks only to Station over the local pipe, never to the network |
| Station (laptop) | yes | the one process holding the phone channel key; routes session traffic and enforces the phone access policy |
| Mobile app (phone) | yes | holds the other ECDH private key |
| Supabase Realtime / Dev Tunnel relay | **no** | sees only `{ iv, ciphertext, ts }` envelopes + a channel name |
| Network / ISP | **no** | TLS to the relay + E2E payload encryption |

## Station, sessions and the local pipe

Station is the only Weft process with a network connection. Each Copilot session dials it
over a local named pipe (Windows `\\.\pipe\weft-station-<hash of user and Weft home>`) or
Unix-domain socket (`~/.weft/station.sock`, mode 0600). The first frame must be a
`hello` (session) or `control` (CLI, Control Center) frame carrying the secret from
`~/.weft/station.secret`: 32 random bytes that Station creates and restricts to the current
user (`icacls` with inheritance removed on Windows, mode 0600 elsewhere). The secret is
compared in constant time; a wrong or missing secret, invalid JSON, a frame over 1 MiB or no
hello within 5 seconds closes the connection. Any process running as your user can read the
secret, so the pipe protects against other users and the network, not against your own
account.

A connected pipe is Station's proof that a session is alive. There are no live records,
process-identity checks, per-session keys or takeover flows any more. When two processes
register the same session id, only the newest receives phone traffic.

**Phone access policy.** `phoneAccess` in `~/.weft/weft.config.json` decides what the
phone may see and do. Station filters the session list, saved-session list and folders it
sends, routes phone messages only to sessions the policy shows, and refuses Start outside
folders with Start, Resume of hidden sessions and terminal requests when the terminal is
off, answering `denied`. File requests are checked in the session process against the same
policy (shared folders plus the shown session's own folder, minus exclusions). The phone
cannot change the policy; `/weft show|hide` and Control Center can.

**Launch tokens.** Start and Resume from the phone pass a random one-time token to the new
Copilot process in `WEFT_LAUNCH_TOKEN`; it expires after 2 minutes, binds exactly one
session, and the session removes it from its environment so child processes do not
inherit it.

## Cryptography

- **Key agreement:** ECDH on **P-256** (universal Web Crypto support in Node 20 and
  browsers/WebViews). Station persists one pairing identity (`~/.weft/pairing-identity.json`,
  user-only) and the one trusted phone public key, so the paired phone reconnects without a
  new scan; `weft start --new-device` replaces both.
- **Key derivation:** ECDH shared secret → **HKDF-SHA256** (salt `"weft-v1"`, info
  `"weft-session-key"` plus the fresh phone nonce and laptop challenge) → a 256-bit AES key.
  Reconnecting peers therefore derive a new session key even when they reuse persistent
  ECDH identities.
- **Payload encryption:** **AES-256-GCM** with a fresh **random 96-bit IV per
  message**. GCM provides confidentiality *and* integrity (tampered ciphertext is
  rejected on decrypt — see `shared/test/crypto.test.mjs`).
- **Replay and ordering:** each encrypted application payload contains an authenticated
  random stream id and monotonically increasing sequence number. Duplicate, stale-stream,
  and non-monotonic envelopes are dropped.
- **Channel id:** 128 bits of CSPRNG entropy, hex. Namespaces the relay channel as
  `private:weft:<channelId>`.

Encrypted application envelope on the wire:
`{ iv: base64, ciphertext: base64, ts: number }`. Tool names and prompts are inside
the ciphertext. Public handshake values and infrastructure metadata (including
channel identifiers, timing, and traffic sizes) remain visible.

## Supabase configuration

- Use **Realtime Broadcast** without database persistence of session content.
- Enable **Realtime Authorization** and add **RLS** policies on `realtime.messages`
  that limit anonymous/authenticated broadcast traffic to the `private:weft:*`
  namespace. The current policy is namespace-level, not per-user or per-channel
  authorization; channel secrecy relies on the random id, pairing grant, and E2E key.
- Channel config uses `broadcast: { self: false, ack: true }`.
- The **anon key is shippable**: it grants only the ability to attempt a join.
  Confidentiality does **not** depend on it — it rests on (a) the unguessable
  `channelId`, (b) RLS, and (c) end-to-end encryption. Even a full channel compromise
  yields only ciphertext.

## Threats & mitigations

| Threat | Mitigation | Residual risk |
|---|---|---|
| Relay/operator reads sessions | E2E AES-256-GCM; relay sees ciphertext only | requires trusted endpoints and client code; connection metadata remains visible |
| Network eavesdropper | TLS + E2E | traffic metadata remains visible; endpoint compromise is outside this protection |
| Channel-name guessing | 128-bit random `channelId` + RLS | negligible |
| Message tampering / replay | GCM authentication plus encrypted stream ids and monotonic sequence numbers reject modified, duplicate, stale-stream, and non-monotonic envelopes | a relay can still delay or drop traffic |
| **QR shoulder-surf / screenshot** | QR bearer grant expires after 10 minutes and is invalid after its first successful claim | someone who copies a fresh QR can still race the intended phone during that window |
| **Pairing race / impersonation** | the grant is proved inside ECDH-encrypted data and atomically binds to the first valid phone key; every connection requires a fresh laptop challenge and encrypted private-key proof | first valid claimant wins, so protect the QR until pairing completes |
| **Forged local session or tool** | every pipe connection must present the user-only Station secret in its first frame; the pipe is local only | any process running as the same user can read the secret |
| **Phone reaches beyond what you share** | the phone access policy is enforced on the laptop: hidden sessions and unshared folders are never sent, and Start, Resume, file and terminal requests outside it are refused with `denied` | a shown session's own folder is browsable unless excluded |
| Approval prompt hangs the agent | prompt remains pending until the user responds or the relay/session stops | an unattended prompt can block the session indefinitely |
| Lost/stolen phone | run `weft start --new-device` to replace the trusted phone key | the paired phone can reconnect until its key is replaced |
| Clipboard exposes copied secrets | clipboard reads and writes require explicit user action, accept bounded plain text only, stay inside the encrypted channel, and are excluded from persistence and diagnostic logs | a trusted paired phone can read text currently placed on the laptop clipboard when the user explicitly requests it |
| Keep Awake remains active unexpectedly | one station-owned lease is duration-capped, visibly expiring, explicitly stoppable, and cleared on expiry or Station shutdown without changing persistent OS power settings; the macOS inhibitor also has a native timeout and watches the Station PID | the laptop intentionally remains awake until the active lease ends |

### The QR is a bearer credential

The QR encodes the channel id, laptop public key, pairing kind, relay descriptor, a
short-lived bearer grant, expiry, and optional app version. A Supabase descriptor also
includes its client-safe anon key. The bearer grant is presented only inside data
encrypted to the laptop's ECDH key, but anyone who copies a still-valid QR can attempt
to claim it first.

Treat the QR like a glance-only password: don't screenshot or share it. An unclaimed QR
expires after 10 minutes, and Station replaces it while no phone is paired. Once a phone
has claimed it, Station shows no QR until you replace the phone. If the QR or the paired
phone may have been exposed, run `weft start --new-device` (or **Replace paired phone** in
Control Center): Station stops, gets a new identity, starts and shows a fresh QR.
`weft rotate-pairing` alone replaces the stored identity but not the one a running Station
holds in memory; restart Station after it.

## Remote shell access

Terminal access is enabled by default and allows the paired phone to control one
Station-owned shell on a supported Windows laptop. This is broader than relaying Copilot
prompts and approvals: shell commands run directly with the local user's permissions.
The default Start folder sets the initial directory and is not a sandbox.

The visible laptop frontend attaches through authenticated local IPC. Terminal
messages use the existing encrypted device channel, a terminal-generation identity,
input ownership, and input sequence checks. Reconnection restores screen state; it
does not authorize retransmission of commands whose delivery is uncertain.

Terminal input, output, and screen snapshots bypass diagnostic logs and phone
transcript persistence. In-memory buffers are bounded. Shell history, invoked
programs, and operating-system monitoring can still record commands or output
independently of Weft. To revoke remote shell access, turn off **Allow the phone to open a
terminal** under Control Center → Phone access (or set `phoneAccess.terminal` to `false`);
Station refuses new terminal requests immediately. Replace the phone as well if it is no
longer trusted. A `weft.config.json` that cannot be read or parsed stops Station from
starting rather than silently bypassing an opt-out.

## What is stored where

| Location | Stored data |
|---|---|
| Phone / installed PWA | Session metadata, cached transcripts and diagnostic event logs, preferences, device records, and local pairing private keys. Diagnostic payloads can include device health snapshots. Clipboard contents and Keep Awake operation state are runtime-only and are not persisted. Pairing storage uses Capacitor Preferences on native and browser storage in the PWA. |
| Laptop | Installed code under `~/.copilot/extensions/weft/`. Under `~/.weft/` (user-only): configuration and the phone access policy (`weft.config.json`), Station's pairing identity and trusted phone key (`pairing-identity.json`), the pipe secret (`station.secret`), Station status (`station-status.json`, no secrets), logs, and each session's catch-up store (`session-streams/`, plaintext, three-day retention; see [privacy](../PRIVACY.md)). |
| Relay infrastructure | No session content, transcripts, or key escrow. It handles encrypted envelopes in transit. The infrastructure provider may retain ordinary operational metadata or logs such as IP addresses, timestamps, and channel identifiers. |

Removing a session from the phone deletes its locally cached transcript. Replacing the
phone invalidates the old phone's key; clearing browser/app data or removing `~/.weft/`
deletes the corresponding local state. Closing a `copilot` terminal ends that session and
closes its pipe; the phone is told it ended.

Event logs are bounded local troubleshooting data, not an exhaustive audit trail or
a health-history service. The device log includes snapshot messages, and adjacent
repeated telemetry is coalesced. Review and redact payloads before sharing any log;
payload compaction does not guarantee removal of private content. See
[diagnostic scope and retention](https://aasis21.github.io/weft/#diagnostics).

Clipboard commands are an exception to ordinary device-event diagnostics: Weft omits
their text payloads rather than relying on later redaction. Clipboard text is limited
to 64 KiB of UTF-8 data, is held only for the active operation, and is cleared when the
mobile sheet closes.

## Endpoint and availability limitations

Encryption does not protect a compromised laptop, phone, or delivered client build.
The hosted app's provider delivers code trusted on the phone. Protect browser profiles
and local pairing keys, and review the permissions of the connected Copilot session.
A relay can delay, drop, or block traffic even when it cannot decrypt it. Local history
is not a cloud backup, and deleting browser storage requires pairing again.
