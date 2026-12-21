## Why

Weft 0.2 kept one relay link per activated Copilot session, a separate relay process and
task, per-session pairing and a registry of live session records. Station logged 3,913
transport disconnects in 3.5 days, and one outage lasted 54 hours because an unreachable
public tunnel was treated as "laptop offline" and the `devtunnel host` was never restarted.
Background tasks had no triggers, so a reboot or sign-out needed a manual `weft start` (now `weft on`).
Sessions with no phone still sent heartbeats, and the phone saw "owner unknown" whenever
Station could not prove which process owned a session.

## What Changes

- **BREAKING:** Station is the only Weft background process and the only phone endpoint.
  Per-session pairing, per-session QR codes, `/weft` pairing, the Copilot app pairing canvas,
  session takeover, link recovery, the live session registry, open requests and the
  separate relay process and task are removed. No compatibility with 0.2.x; pair once more.
- One scheduled task `Weft-station-<hash>` with a sign-in trigger (`weft on`),
  a supervisor that restarts Station after any exit, an event-loop watchdog and wake/network
  detection. The 0.2 relay task is removed automatically. macOS LaunchAgent, best effort.
- Station runs the Dev Tunnel relay hub in-process and supervises `devtunnel host`; two
  failed public-tunnel probes while the internet is up restart the host on the same URL.
  Named statuses: `starting`, `online`, `waiting-network`, `tunnel-repairing`,
  `auth-required` (fixed with the new `weft signin`), `needs-new-qr`, `relay-unavailable`.
- Every Copilot session dials Station over a local pipe authenticated by the user-only
  secret `~/.weft/station.secret`. One encrypted phone channel per laptop carries a
  `station` topic and a `session` topic (protocol v4, `shared/stationProtocol.mjs`).
- With no phone connected, sessions send nothing; each keeps its on-disk catch-up store,
  and the phone gets a snapshot and per-session catch-up on reconnect.
- A `phoneAccess` policy (folders with Start/Files, shown/hidden sessions, exclusions,
  terminal, launch approvals) replaces registered projects and file-sharing settings,
  migrates them once, and is enforced on the laptop. `/weft show|hide|status` in a session.
- Phone launches carry a one-time launch token; after 30 s Station diagnoses a launch that
  did not connect and reports the cause.
- Control Center: Overview, Sessions, Phone access editor, Pairing, Settings, Diagnostics.

This change supersedes `redesign-session-activation-lifecycle`, which was never archived.

## Capabilities

### New Capabilities

- `station-service`: Station lifecycle, autostart, supervision, transport hosting and repair,
  and the status model.
- `station-phone-channel`: the local pipe between sessions and Station, and the one
  encrypted phone channel with its idle behavior and launches.
- `phone-access-policy`: what the phone may see and do, its migration and enforcement.

### Modified Capabilities

None (no main specs exist yet).

## Impact

- Laptop: `extension/src/station/*`, `extension/src/session/*`, `extension/bin/weft.mjs`,
  Control Center and management; deleted per-session link, registry, control pipe, open
  request and relay modules.
- Shared: `shared/stationProtocol.mjs` (+ `.d.ts`).
- Phone: one `stationClient` per laptop, status bar for the Station status model, storage
  schema 3 (clears 0.2 per-session data).
- Docs: reliability summary, pairing, setup, hosting, advanced, README, PRIVACY, SECURITY,
  CHANGELOG, usage skill. Design record: `docs/design/0.3.0-hld.md`, `docs/design/0.3.0-lld.md`.
