<div align="center">

<img src="mobile/public/icon.svg" width="88" alt="Weft logo" />

# Weft

### Your GitHub Copilot session, off the desk.

[![CI](https://github.com/aasis21/weft/actions/workflows/ci.yml/badge.svg)](https://github.com/aasis21/weft/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/aasis21/weft?display_name=tag)](https://github.com/aasis21/weft/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](#develop-locally)
[![PWA](https://img.shields.io/badge/phone-PWA-5A0FC8?logo=pwa&logoColor=white)](https://useweft.netlify.app)

Weft turns your phone into a secure control surface for GitHub Copilot CLI and local
GitHub Copilot app sessions. Follow live work, send prompts, approve tool calls, and
connect to existing sessions while the actual process keeps running on your laptop.

[**Open the app**](https://useweft.netlify.app) ·
[**Read the docs**](https://aasis21.github.io/weft/) ·
[**Try the in-browser demo**](https://useweft.netlify.app/) ·
[**View releases**](https://github.com/aasis21/weft/releases)

<br>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="design/assets/pairing.png" width="360" alt="Weft product landing page with pairing and demo actions." />
    </td>
    <td width="50%" align="center">
      <img src="design/assets/chat.png" width="360" alt="A live Copilot session in Weft with streamed work and an approval request." />
    </td>
  </tr>
</table>

</div>

## Why Weft

| Stay in the loop | Stay in control | Stay private |
|---|---|---|
| Watch replies, tool calls, edits, and status stream live. | Prompt, steer, stop, change mode, and answer native approvals from your phone. | Session traffic is encrypted end to end; the relay forwards ciphertext and stores no session content. |
| Resume existing work or launch a session in a registered project. | Use voice, image attachments, clipboard tools, keep-awake controls, and a shared terminal. | Pairing keys, transcripts, and session metadata remain on your devices. |

**Files and Changes:** Files has separate **Current folder** and **Agent-touched files**
trees: browse workspace folders lazily or see files this session read or wrote,
including permitted external paths. Changes shows touched workspace files' Git diffs.
Both trees and chat file links use the same read-only, on-demand viewer.
A shown session's own folder is browsable; other folders only when you turn on **Files**
for them under Control Center → **Phone access**, with optional exclusions. An allowed
Git repository root includes its verified registered worktrees. Weft exclusions, host
directory permissions and native approvals apply; file sharing does not depend on
Copilot's experimental content-exclusion API.

Weft is not a remote desktop and it does not move your workspace to the cloud. Copilot and
your tools continue to run under your account on the laptop; the phone provides a focused,
mobile-first interface to that work.

## Install in under a minute

Install the prebuilt extension and Station. No repository clone, mobile app-store
download, or relay account is required.

```powershell
# Windows (PowerShell)
irm https://useweft.netlify.app/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://useweft.netlify.app/install.sh | bash
```

Open the laptop Control Center:

```shell
weft
```

Choose **Start Station** on **Overview**, then open **Pairing**. For terminal-only setup,
run `weft on`; it prints the QR. Point your phone camera at the QR: it is a
`https://useweft.netlify.app/pair#…` link that opens the Weft Android app (or the web app)
and pairs straight away. In-app **Scan QR to pair** → **Scan laptop QR** and **Paste code**
still work.

You pair once. Station is Weft's one background process: `weft on` installs it as a
per-user service that starts when you sign in (Windows Task Scheduler; macOS LaunchAgent,
best effort; Linux has no autostart), and restarts it after a crash or hang. You can close
the terminal. `weft status` shows its state, `weft restart` restarts it and `weft off` turns
it off until the next `weft on`. `weft run` runs it in the terminal for debugging.

**Choose what the phone sees.** Every Copilot session on the laptop connects to Station by
itself. The phone sees sessions working inside the folders you list under Control Center →
**Phone access**, plus sessions you show with `/weft show`; `/weft hide` hides one and
`/weft` reports the connection. Per folder, **Start** lets the phone start Copilot
there and **Files** lets it browse files. Station enforces this on the laptop. From the
terminal, `weft access` shows the policy and `weft access add <path>` shares a folder.

**Upgrading from 0.2.x?** Pair once more after updating the laptop and phone; 0.3.0 is not
compatible with 0.2.x. `weft on` removes the old relay task and migrates registered
projects and file-sharing settings into phone access.

**Laptop Control Center:** run `weft` (or `weft ui`) to open a private local app-style
window with **Overview**, **Sessions** (show or hide each session, start one, reload Weft
in open sessions), **Phone access**, **Pairing**, **Settings** and **Diagnostics**. It
works with Station stopped and uses the same management layer as the CLI. Installed
Edge/Chrome/Chromium supplies the window; no desktop framework is required. Use
`weft ui --browser` for a normal browser tab. Closing the window does not stop Station.
Windows installs add a Start menu shortcut; `weft ui shortcut` adds a desktop shortcut.
`weft ui status` and `weft ui stop` manage only the local UI host. `weft help` shows the
complete command reference without opening the dashboard. Opening the dashboard does not
start Station.

**When something is wrong,** `weft status`, Control Center and the phone name the reason:
waiting for internet, repairing the tunnel, Dev Tunnels sign-in required (`weft signin`),
or a replaced tunnel that needs a new QR. Station repairs the rest by itself; see
[reliability](docs/resilience-design.md). `weft doctor` checks Copilot, extension loading,
autostart and the Dev Tunnels sign-in.

**Local diagnostics:** logging is on by default for this laptop. Use **Settings → Local
diagnostics**, or `weft logs off` / `weft logs on`. `weft logs` shows the setting and,
like **Diagnostics → Load diagnostics**, the latest 100 sanitized entries. Logs include state changes and launch outcomes, not prompts, terminal
output or pairing secrets. **Diagnostics → Phone traffic** shows a metadata-only list of the
latest 100 messages between Station and your phone. See
[privacy and retention](PRIVACY.md#local-diagnostics).

On Windows, phone-launched CLI sessions open an interactive terminal even when Station runs
in the background without Windows Terminal. Finish any native Copilot startup prompts in
that terminal; Weft does not approve them. If the session does not connect within 30
seconds, Station checks Copilot's logs and reports a known cause (for example, Copilot
loaded no extensions) to the phone.

On macOS, phone-launched CLI sessions open in Terminal.app. Clipboard text transfer,
bounded Keep Awake leases, and battery/AC status work on Windows and macOS. Running-app
lists and the shared terminal remain Windows-only.

> **New phone?** Use `weft pair --new-phone` (or **Replace paired phone**) only when
> replacing the trusted phone or after clearing the phone browser's storage.

**Copilot app sessions** connect to Station like CLI sessions, and the phone can open them
from the laptop's page when phone access shows them. Resuming from the phone launches Copilot CLI. Cloud and
remote-host app sessions are not on this laptop and do not appear.

## Product tour

<table>
  <tr>
    <td width="33%" align="center">
      <img src="design/assets/tool.png" width="270" alt="Expanded Copilot tool call with arguments and result." /><br>
      <strong>Inspect the work</strong><br>
      <sub>Tool activity, output, Markdown, and code stay readable on a small screen.</sub>
    </td>
    <td width="33%" align="center">
      <img src="design/assets/approval.png" width="270" alt="Native Copilot permission request relayed to Weft." /><br>
      <strong>Approve deliberately</strong><br>
      <sub>Native Copilot permission requests remain pending until you answer.</sub>
    </td>
    <td width="33%" align="center">
      <img src="design/assets/terminal.png" width="270" alt="Shared laptop terminal controlled from Weft." /><br>
      <strong>Use the real terminal</strong><br>
      <sub>Reconnect to one visible laptop shell with mobile-sized controls.</sub>
    </td>
  </tr>
</table>

## Core capabilities

- **Live Copilot sessions** — stream replies and tool calls, send follow-ups, attach up to
  six images, and use Vox for hands-free prompting.
- **Native approval relay** — allow once, allow for the session, or deny the exact action
  Copilot requested.
- **Session control** — stop an active turn, queue the next instruction, and use supported slash
  commands through one searchable command flow. The composer's model dropdown shows the models
  your Copilot account offers and the current model's reasoning-effort levels; `/model` and
  `/effort` do the same from the keyboard, and `/interactive`, `/plan` and `/autopilot` switch mode.
  Weft reports failures from Copilot instead of claiming a change succeeded.
- **Multi-device workspace** — use one phone to move among paired laptops, the folders each
  laptop shares, and active or saved sessions.
- **Launches that explain themselves** — Start and Resume report when the new session connects,
  or why it did not (for example, Copilot loaded no extensions).
- **Shared terminal** — open and resume one real shell on supported Windows laptops. See
  [terminal controls and access boundaries](docs/terminal.md).
- **Explore between turns** — use compact header tiles for Discover, Watch, Play, and
  Unwind, or swipe left from the right edge of Chat to open Discover and return with one Back.
  A concise Copilot presence tile shows the current activity and useful live response context
  without turning Explore into a second debug log.
  Discover provides a balanced animated swipe deck of 50 offline cards, alongside two
  lightweight games, guided rest activities, and an optional explicitly loaded
  third-party short-video widget.

## Trust model

- **AES-256-GCM end-to-end encryption.** Pairing uses ECDH and a fresh handshake nonce.
- **Content-free relay.** Supabase Realtime or a Dev Tunnel hosted by Station carries encrypted
  envelopes without storing session content.
- **Local continuity.** Device configuration, the phone access policy and persistent pairing
  material live under `~/.weft/`; phone session data remains in local device storage.
- **Laptop-side policy.** Station decides which sessions, folders, files and controls the phone
  may use, and the phone cannot override it.
- **Explicit authority.** The phone receives the same approval boundaries exposed by the
  underlying Copilot session. Weft does not invent an automatic approval policy.
- **Explore stays local by default.** The live Copilot dock projects data already present
  in the active encrypted session, while the shuffled Discover deck, reading progress,
  Play, Unwind, and scores remain on the phone. Attention states return to the canonical
  chat controls. The optional Watch provider loads only after an explicit tap and receives
  no Weft prompt, repository, filename, tool, or session context.

Read the full [security model](docs/security.md), [privacy policy](PRIVACY.md), and
[pairing protocol](docs/pairing.md).

---

## Architecture

Weft 0.3 (protocol v4). Design record: [`docs/design/0.3.0-hld.md`](docs/design/0.3.0-hld.md)
and [`docs/design/0.3.0-lld.md`](docs/design/0.3.0-lld.md).

- **One process on the laptop.** Station is the only Weft background process. It starts at
  sign-in, holds the one encrypted channel to the paired phone, and hosts the transport:
  with Dev Tunnel it runs the relay hub in-process and supervises `devtunnel host`; with
  Supabase it joins one Realtime channel.
- **Sessions dial Station.** Every Copilot session (CLI or local Copilot app) loads the Weft
  extension, which connects to Station over a local pipe (`\\.\pipe\weft-station-<hash>` on
  Windows, `~/.weft/station.sock` elsewhere) authenticated by the user-only secret
  `~/.weft/station.secret`. A connected pipe is the proof that a session is alive; a closed
  pipe tells the phone at once that the session ended. Sessions never open a network
  connection themselves.
- **One channel, many sessions.** The phone's channel has a `station` topic (hello,
  snapshot, session list, status, heartbeat, start, resume, launch, denied) and a `session`
  topic that carries each session's existing events, routed by session id
  (`shared/stationProtocol.mjs`). Device features (terminal, clipboard, keep-awake,
  monitoring) keep their `control` messages.
- **Quiet when unused.** While no phone is connected, sessions send nothing. Each session
  keeps its catch-up events on disk; on reconnect the phone gets a snapshot, and each session
  it opens catches up from its store. The phone sends a heartbeat every 20 s in the
  foreground and 120 s in the background; Station treats it as gone after 6 minutes of
  silence.
- **One policy, enforced on the laptop.** `phoneAccess` in `~/.weft/weft.config.json` lists
  folders (with Start and Files), shown and hidden sessions, exclusions, the terminal switch
  and the approvals for phone-started sessions. Sessions outside the folders are hidden.
  Station filters what it sends and refuses requests the policy does not allow.
- **Launches with a token.** Start and Resume from the phone open Copilot in a terminal with
  a one-time launch token; the new session returns it when it dials in. If Copilot exits
  first, the phone hears within seconds; if Copilot's logs show why it cannot connect,
  Station reports the reason.
- **Self-healing.** Station restarts after crashes and hangs, rechecks the connection after
  sleep and network changes, and restarts a stale tunnel host on the same URL. It names the
  states it cannot fix alone (`auth-required`, `needs-new-qr`). See
  [`docs/resilience-design.md`](docs/resilience-design.md).

```
+------------------------------+        +------------------------------+        +-------------------------------+
| Weft Mobile                  |        |   Encrypted relay            |        |  Laptop                       |
| (React PWA + Capacitor)      |        |   Supabase or Dev Tunnel     |        |   Station (one process)       |
|                              |        |                              |        |    • phone channel + policy   |
|  • scans Station's QR        |  WSS   |   • forwards ciphertext      |  WSS   |    • relay hub + devtunnel    |
|  • ECDH → AES-256-GCM        | <----> |   • stores no content        | <----> |      host, or Supabase        |
|  • one channel per laptop    |        |                              |        |   local pipe ▲                |
|  • sessions, approvals, chat |        |                              |        |   Copilot sessions (CLI/app)  |
+------------------------------+        +------------------------------+        +-------------------------------+
        all payloads E2E-encrypted; the relay sees ciphertext only
```

Three layers, one monorepo:

| Workspace | What it is |
|---|---|
| `extension/` | The `weft` CLI and Station (`src/station/`), the session extension (`src/session/`), and a local test **harness** that mimics the phone with no Supabase needed. |
| `shared/` | Contracts imported by **both** ends: message schema, Station protocol, E2E crypto (ECDH→AES-GCM), and pluggable local, Supabase, and WebSocket relay transports. |
| `mobile/` | React + Vite + Capacitor app shipped as the supported **PWA** ([useweft.netlify.app](https://useweft.netlify.app)), with in-browser camera QR scanning and an Android development shell. |

### Design principles
- **Approval = pure relay of native Copilot behavior.** The extension forwards the *native*
  permission prompt to the phone via `onPermissionRequest` and resolves with the user's tap. No
  custom policy or automatic decision timeout; the prompt stays pending until answered or the
  session ends.
- **Content-free relay storage.** Relay infrastructure forwards encrypted envelopes and
  does not store session content. Providers may still process ordinary connection metadata
  such as IP addresses, timestamps, and channel identifiers.
- **End-to-end encrypted.** The QR carries the laptop public key plus a short-lived,
  single-use pairing grant; ECDH + a fresh handshake nonce derives the AES-256-GCM key.
  Supabase only ever sees ciphertext.
- **Local continuity.** The phone stores session metadata, transcript history, preferences,
  and pairing keys locally. Station's keys, the phone access policy, configuration and each
  session's catch-up store stay under `~/.weft/` on the laptop. Removing a session deletes
  its locally cached phone transcript.
- **stdout is sacred.** The host reserves stdout for JSON-RPC; extension UX uses
  `session.log()`.

---

## Runtime & packaging model

- The code is authored in `extension/src/` and bundled (esbuild) into two files:
  `extension/dist/extension.mjs` (the session extension, entry `src/session/extension.mjs`)
  and `extension/dist/weft.mjs` (the `weft` CLI, which also runs Station).
  `@github/copilot-sdk` is marked **external** (the Copilot host provides it at runtime);
  everything else (e.g. `@supabase/supabase-js`, `shared/`) is bundled in, except the
  native `node-pty` runtime, which ships next to the bundles.
- Install copies `extension/dist/` into `~/.copilot/extensions/weft/`, discovered by CLI
  and local app sessions (see `setup.*` / `install.*`) — that directory holds installed **code
  only**. All user data lives separately in `~/.weft/`: `weft.config.json` (transport choice,
  device name, diagnostics setting, phone access policy), `supabase.json` (relay URL + anon
  key), Station's pairing identity and pipe secret, and session catch-up stores. There is no
  `.env` / env-var override for the transport — reinstalling or rebuilding never touches
  these files. Crypto uses Web Crypto.
- For local development you do **not** need to install into `~/.copilot`: run the **harness**
  (`extension/harness/`) which drives the session relay against `LocalTransport`.

---

## Develop locally

Source builds require **Node.js 20 or newer**.

```sh
npm install --workspaces --include-workspace-root  # resolve shared, extension, and mobile
npm test -w @aasis21/weft-shared            # crypto + pairing + transport + message tests
node extension/harness/harness.mjs --auto   # session relay loop vs a simulated phone (no Supabase)
npm run build -w @aasis21/weft-extension    # bundles -> extension/dist/extension.mjs + weft.mjs
npm run build -w @aasis21/weft-mobile       # Vite production build
cd mobile && npm run dev                    # then pick "Demo / Simulator"
node design/capture.mjs                     # refresh product screenshots from the hosted app
```

See [`docs/setup.md`](docs/setup.md) for the full developer guide.

| Doc | What |
|---|---|
| [`docs/setup.md`](docs/setup.md) | install, verify, run, and Supabase wiring |
| [`docs/advanced.md`](docs/advanced.md) | phone access, `/weft show\|hide`, connections, pairing, and command reference |
| [`docs/resilience-design.md`](docs/resilience-design.md) | how Station stays running and reconnects; status names |
| [`docs/pairing.md`](docs/pairing.md) | the ECDH pairing handshake |
| [`docs/security.md`](docs/security.md) | threat model & cryptography |
| [`docs/mode-switching.md`](docs/mode-switching.md) | runtime interactive/plan/autopilot switching |
| [`docs/hosting.md`](docs/hosting.md) | public instance vs self-hosting; operating a relay |
| [`docs/releases.md`](docs/releases.md) | supported PWA, checksums, and laptop updates |
| [`CHANGELOG.md`](CHANGELOG.md) | notable user-facing changes by release |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | development and pull-request guidance |
| [`PRIVACY.md`](PRIVACY.md) | what is stored locally and what the relay can observe |
| [`SECURITY.md`](SECURITY.md) | supported releases and private vulnerability reporting |
| [`SUPPORT.md`](SUPPORT.md) | troubleshooting and issue-reporting checklist |

---

## Testing

`npm test` at the root fans out to every workspace. Tests come in two tiers that answer
**different questions**, so a change is proven where it's cheapest and most reliable:

| Tier | Runner | Lives in | Answers |
|---|---|---|---|
| **Contracts + extension** | `node:test` | `shared/**/*.test.mjs`, `extension/**/*.test.mjs` | Is the crypto / pairing / transport / message protocol and the extension relay logic correct? |
| **Mobile unit + scenario** | **Vitest** + jsdom | `mobile/src/**/*.test.{ts,tsx}` | Is the *logic* right for a given message / timer / edge — fast, deterministic, fully mocked? |
| **Mobile real-browser e2e** | **Playwright** | `mobile/tests/*.spec.ts` | Does the *real production build* render, scroll, and navigate for a user? |

**What goes where (mobile):**
- **Vitest = breadth.** The exhaustive scenario matrix — join, resume-dedupe, remove→re-join,
  network drop→catch-up, state snapshot, approvals, elicitations, streaming, the 20s/30s heartbeat
  watchdog, persistence-across-restart — drives the **real `SessionManager`** through a mocked
  transport (`FakeWeftClient`) with fake timers, so no network, crypto, or Supabase is touched. Plus
  pure-logic (`reduceTimeline`, `sessions`, `transcripts`, `storage`) and React component tests (RTL).
- **Playwright = depth.** A few *bigger journeys* against `dist/` in a real phone viewport (412×915),
  driven by the in-app demo simulator: `journey-connect` (Landing→Join→Session navigation),
  `journey-stream` (a live streaming turn), `journey-session-management` (drawer + leave-confirm +
  routing), and `journey-smoke` (production boot + layout). It answers what only a real browser can.
- **Not automated (manual):** the real Supabase relay + real WebCrypto E2E + real cross-device
  pairing. Vitest mocks the transport; Playwright uses the demo. Neither hits the network.

```sh
npm test                                   # all workspaces: shared + extension + mobile
npm test -w @aasis21/weft-mobile           # just the mobile Vitest unit/scenario suite
npm run coverage -w @aasis21/weft-mobile   # mobile coverage table (report-only, no gate)
npm run test:e2e -w @aasis21/weft-mobile   # build dist/ + run the Playwright journeys
npm run test:idle-budget -w @aasis21/weft-extension  # 15 sessions, no phone: 0 channel frames, Station memory budget
```

---

## Releases, support, and security

- Releases and changelogs: <https://github.com/aasis21/weft/releases>
- Update the laptop installation: `weft update --check`, then `weft update`
- General questions and reproducible bugs: [`SUPPORT.md`](SUPPORT.md)
- Sensitive vulnerability reports: [`SECURITY.md`](SECURITY.md)
- Data handling: [`PRIVACY.md`](PRIVACY.md)

## License

[Apache-2.0](LICENSE) — permissive, with an explicit patent grant and trademark
reservation; see [`NOTICE`](NOTICE) for attribution. Operating a hosted relay is a
separate concern from the code license — see [`docs/hosting.md`](docs/hosting.md) and
[`TERMS.md`](TERMS.md).
