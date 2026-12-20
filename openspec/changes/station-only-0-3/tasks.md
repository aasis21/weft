## 1. Design

- [x] 1.1 Write `docs/design/0.3.0-hld.md` and `docs/design/0.3.0-lld.md`
- [x] 1.2 Spike the Dev Tunnels SDK host against the supervised CLI; choose the CLI
- [x] 1.3 Define `shared/stationProtocol.mjs` (protocol v4 topics, frames, statuses, timing)

## 2. Station lifecycle

- [x] 2.1 One task `Weft-station-<hash>` with a sign-in trigger and `--no-autostart`
- [x] 2.2 Supervisor restart with jittered backoff; stop marker for `weft stop`
- [x] 2.3 Event-loop watchdog and wake/network-change detector
- [x] 2.4 Remove the 0.2 relay task and processes on start and stop
- [x] 2.5 macOS LaunchAgent (best effort); Linux detached supervisor
- [x] 2.6 `station-status.json` for `weft status`, `weft start`, `weft update`, Control Center

## 3. Transport

- [x] 3.1 In-process relay hub on 127.0.0.1 for Dev Tunnel
- [x] 3.2 Supervised `devtunnel host` with internet and public-tunnel checks, repair on two failed probes, backoff, `auth-required`, `needs-new-qr`
- [x] 3.3 Supabase link with checks, client rebuild and `relay-unavailable`
- [x] 3.4 `weft signin` and the sign-in signal file

## 4. Sessions and phone channel

- [x] 4.1 Local pipe with secret, framing, redial and one-shot control requests
- [x] 4.2 Session extension dials Station; relay bound only when the phone is connected and the session visible
- [x] 4.3 Router, phone presence and lease; snapshot and session list on `hello`
- [x] 4.4 Launch tokens with diagnosis after 30 s
- [x] 4.5 Phone `stationClient`, status bar and storage schema 3
- [x] 4.6 Delete per-session link, registry, control pipe, open requests, relay process and pairing canvas

## 5. Phone access policy

- [x] 5.1 `phoneAccess` load, normalize, migrate from 0.2 settings, save, watch
- [x] 5.2 Enforcement at Station (lists, routing, start, resume, terminal) and in the session process (files)
- [x] 5.3 `/weft show|hide|status`; Control Center policy editor

## 6. Validation and docs

- [x] 6.1 Unit and integration tests under `extension/test/station` and `extension/test/session`
- [x] 6.2 Idle budget harness `npm run test:idle-budget` (15 sessions, no phone: 0 frames)
- [x] 6.3 Update user and design documentation; mark superseded designs
- [ ] 6.4 Fault drills on a real laptop (LLD section 13)
- [ ] 6.5 Full validation and ship 0.3.0
