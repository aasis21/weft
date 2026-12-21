# Weft reliability

Weft 0.3.0 replaced the earlier resilience design. The design record is
[`design/0.3.0-hld.md`](design/0.3.0-hld.md) (decisions and targets) and
[`design/0.3.0-lld.md`](design/0.3.0-lld.md) (modules, protocols, timings). This page
describes what the laptop does on its own to stay reachable, and what still needs you.
The earlier version of this page is in Git history.

## One process

Station is the only Weft background process. It holds the one encrypted channel to the
paired phone, hosts the transport (it runs the Dev Tunnel relay hub in-process and
supervises `devtunnel host`, or joins one Supabase Realtime channel), and accepts every
Copilot session over a local pipe. A session never connects to the network itself, so
there is nothing per session to repair.

## How Station stays running

| Situation | What happens | Source |
| --- | --- | --- |
| Windows sign-in or reboot | The scheduled task `Weft-station-<hash>` has a sign-in trigger and a 5-minute self-start trigger, so Station also comes back within 5 minutes if it is killed outright. It runs under a headless console host, so closing a terminal window cannot stop it. `weft start --no-autostart` registers it without either trigger. | `extension/src/station/lifecycle.mjs` |
| macOS sign-in (best effort) | LaunchAgent `~/Library/LaunchAgents/dev.weft.station.plist` with `RunAtLoad` (off with `--no-autostart`) and `KeepAlive` on failed exits. | `lifecycle.mjs` |
| Linux | A detached Node supervisor started by `weft start`; no autostart. | `lifecycle.mjs` |
| Station crashes or exits | The supervisor restarts it after any exit unless `weft stop` wrote the stop marker: 1 s doubling to 30 s with ±20% jitter, reset after 60 s of healthy running. `weft status` shows the restart count and last exit. | `lifecycle.mjs` |
| Station hangs | An event-loop watchdog ticks every 5 s. Three lags over 15 s in a row, or one over 60 s that is not a sleep/resume, logs `station.event_loop_stalled` and exits with code 70; the supervisor restarts it. | `lifecycle.mjs` |
| Upgrade from 0.2 | `weft start` and `weft stop` remove the 0.2 relay task (`Weft-relay-<hash>`) and its processes. | `lifecycle.mjs` |
| `weft stop` | Writes `~/.weft/station.stop`; Station stays stopped, also across sign-in, until `weft start`. | `lifecycle.mjs` |

## How the connection recovers

A 10-second timer detects sleep (a gap over 60 s) and network changes (a different set
of local addresses). Either one, a transport error, or the tunnel host exiting triggers
one coalesced check, and so does the phone's connection to the relay closing or a
foreground phone going silent for 45 s. While
healthy, Station also checks every minute while a paired phone is away within its lease,
every 5 minutes while the phone is connected or none is paired, and every 15 minutes once
the phone lease has expired.

Dev Tunnel check order (`extension/src/station/devTunnelHost.mjs`):

1. **Internet:** HTTPS to the Dev Tunnels service (5 s). No answer ⇒ `waiting-network`,
   rechecked every 30 s and on the next wake or network change.
2. **Public tunnel:** a WebSocket probe to the tunnel URL (10 s).
3. **Two failed probes in a row (10 s apart) while the internet is up** ⇒ restart
   `devtunnel host` on the same tunnel and URL (`tunnel-repairing`). This fixes the case
   where a stale host left the laptop unreachable for 54 hours.
4. **Host exited** ⇒ restart it immediately.
5. **Signed out of Dev Tunnels** ⇒ `auth-required` until `weft signin`; Station also
   rechecks every 2 minutes.
6. **Tunnel deleted, expired or owned by another sign-in** ⇒ create a new tunnel
   ⇒ `needs-new-qr`.

After three failed repairs Station backs off (30 s doubling to 5 minutes, jittered); a
wake, network change or `weft signin` cuts the wait short. Supabase checks the Realtime
channel and the project URL, rebuilds the client after three failed checks, and reports
`relay-unavailable` while it retries (`extension/src/station/supabaseLink.mjs`).

## Status names

Station writes its status to `~/.weft/station-status.json`, shows it in `weft status` and
Control Center, and sends changes to the connected phone.

| Status | Meaning | What you do |
| --- | --- | --- |
| `starting` | Station is bringing the transport up. | Nothing. |
| `online` | The phone can reach the laptop. | Nothing. |
| `waiting-network` | The laptop has no internet. | Nothing; Station resumes when it returns. |
| `tunnel-repairing` | Station is restarting the tunnel host. | Nothing. |
| `auth-required` | The Dev Tunnels sign-in expired. | Run `weft signin`. |
| `needs-new-qr` | The tunnel was replaced and its URL changed. | Run `weft pair` (or Control Center → Pairing) and scan the QR with the paired phone; it keeps its pairing. |
| `relay-unavailable` | Supabase cannot be reached; Station retries. | Nothing, unless it persists. |

## The phone side

- One encrypted channel per laptop carries every session. The phone sends a heartbeat
  every 20 s in the foreground and every 120 s in the background and reconnects when a
  reply does not arrive within 10 s. Station treats the phone as gone when its connection to
  the Dev Tunnel relay closes, after 45 s without any frame while the app is in the
  foreground (and then checks the tunnel at once), or after 6 minutes without any frame.
- Each phone frame extends a 60-minute lease. When it expires, Station slows its tunnel
  checks; a new frame wakes it again.
- While no phone is connected, sessions send nothing. Each session keeps writing its
  catch-up events to its on-disk stream store. When the phone reconnects it receives a
  snapshot (sessions, folders, status), and each session it opens catches up from its
  store.
- A session that ends closes its pipe; the phone is told at once.

## Launches from the phone

Station starts or resumes Copilot with a one-time launch token in `WEFT_LAUNCH_TOKEN`.
When the new session dials in with that token, the phone gets `connected`. If nothing
dials in within 30 s, Station reads Copilot's own logs for a known cause (for example
Copilot loaded no extensions because a plugin manifest could not be read). If it finds
one, it closes the console it opened and reports the reason; otherwise the request
times out when the token expires (2 minutes). `weft doctor` runs the same checks.

## Idle cost

`npm run test:idle-budget --workspace @aasis21/weft-extension` starts Station with 15
connected sessions and no phone, and fails if any channel frame is sent or Station's
memory over a bare Node.js process exceeds the budget (30 MB by default; about 10 MB
measured).
