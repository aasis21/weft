# Developer setup

[Documentation handbook](https://aasis21.github.io/weft/#development) ·
[Install the prebuilt release](https://aasis21.github.io/weft/#quickstart)

This guide is for changing Weft itself. To use Weft without a source checkout,
follow the [installation quickstart](https://aasis21.github.io/weft/#quickstart).

Work in this order: install dependencies, exercise the local harness and demo,
then install your source build and try a real phone. Local simulation needs no
Supabase project or phone; it does not prove cross-device connectivity.

- [Prerequisites and dependencies](#prerequisites)
- [Local validation](#verify-everything-no-network-no-phone)
- [Demo and simulator](#run-the-mobile-demosimulator)
- [Install and pair a source build](#run-the-real-extension-under-copilot-cli-or-the-local-app)
- [Deployments](#shipping-it-environments)
- [Custom Supabase](#wire-your-own-supabase-project)
- [Dev Tunnel lifecycle](#pairing-with-the-devtunnel-transport)

## Prerequisites

- Node.js 20 or newer.
- For the hosted web app and demo: a current browser.
- Only for building the native Android app: JDK 21 (`JAVA_HOME`) and Android SDK
  Platform 35 (`ANDROID_HOME`, or `mobile/android/local.properties`). Android Studio
  can provide both. The Gradle wrapper handles Gradle itself.
- The session extension uses `@github/copilot-sdk`, supplied by the CLI or Copilot app
  host at runtime. Phone launches through Station require an installed, signed-in CLI.

## Install

```sh
cd weft
npm ci --workspaces --include-workspace-root
```

## Verify everything (no network, no phone)

After dependencies are installed, these checks exercise core flows without an
external relay or physical phone:

```sh
# 1. Shared contracts: crypto, pairing handshake, transport, message round-trips
npm test -w @aasis21/weft-shared

# 2. Session phone relay end-to-end against a simulated phone (LocalTransport):
#    pairing → stream → approval round-trip → prompt → mode switch → session end
node extension/harness/harness.mjs --auto

# 3. Bundle the extension (esbuild; @github/copilot-sdk left external)
npm run build -w @aasis21/weft-extension   # -> dist/extension.mjs (session) + dist/weft.mjs (CLI and Station)

# 4. Build the mobile app (Vite production build)
npm run build -w @aasis21/weft-mobile
```

For the repository-wide checks, run `npm test`, `npm run build`, `npm run lint`,
and `npm run check-version`. Mobile type tests use
`npm run test:types -w @aasis21/weft-mobile`. For browser journeys, install the
Playwright runtimes once with `npx playwright install chromium webkit`, then run
`npm run test:e2e -w @aasis21/weft-mobile`.

## Run the mobile Demo/Simulator

```sh
cd mobile
npm run dev          # open the printed localhost URL
```

### Optional Explore video widget

Explore's balanced Discover deck, Play, Unwind, and live Copilot dock require no
external content provider. The dock only projects activity already available in the
active Weft session and returns attention actions to chat. To exercise the Watch
category, set an HTTPS URL for an isolated, auto-updating widget before starting or
building the mobile app:

```powershell
$env:VITE_EXPLORE_WIDGET_URL = 'https://your-widget-provider.example/embed/...'
npm run dev -w @aasis21/weft-mobile
```

The URL is build-time configuration, not a credential and not committed to source.
Watch does not load it until the user explicitly chooses **Load video feed**. The
provider runs in a sandboxed iframe with no Weft prompt, repository, filename, tool,
agent-activity, channel, or session values appended or posted to it. Weft treats frame
load only as navigation, not proof that cross-origin content rendered. Offline or invalid
configuration produces an unavailable state; an unverified or blank embed keeps explicit
reload, hide, and open-directly controls. The rest of Explore remains offline-capable.

In the app choose **Try the demo**. It stands up a fake laptop side in-process
(real ECDH keypairs + `LocalTransport`), completes the real
`pair.hello`/`pair.challenge`/`pair.proof`/`pair.ack` handshake, then streams scripted
assistant/tool events, an approval card, heartbeats, and reflects mode changes — all
application payloads travel over AES-256-GCM.

## Run the real extension under Copilot CLI (or the local app)

The source installer writes code into your personal Copilot extensions directory.
Review it before running it in a managed environment.

**1. Install the extension** (builds + copies `extension.mjs` (the session extension) and
`weft.mjs` (the `weft` CLI, which also runs Station) into
`~/.copilot/extensions/weft/`, discovered by CLI and local app sessions — that directory holds
installed **code only**):

```sh
.\setup.ps1     # Windows PowerShell
./setup.sh      # macOS/Linux
# remove later with ./uninstall.ps1 / ./uninstall.sh
```

The connection (Supabase vs. devtunnel) is configured via two small files in `~/.weft/`:
`weft.config.json` (the connection **pointer**, written by `weft connection`, next to the
phone access policy) and `supabase.json` (the Supabase URL + anon key, seeded by the
installer — with the hosted defaults, or with your own project's creds if you pass
`-SupabaseUrl`/`-SupabaseKey`). There is **no env var / `.env`** for either (see
`extension/src/transportConfig.mjs`). Because they're separate, `weft connection
supabase` (which takes no keys) just flips the pointer back after you've experimented with
devtunnel — your creds are still on disk from the last install, no re-typing. And
re-running `setup.ps1`/`setup.sh` (or the site installer) never silently resets or shadows
whatever you've already configured — the installers only re-seed `supabase.json` if it's
absent or you explicitly passed `-SupabaseUrl`/`-SupabaseKey` (or `-Force`), and
`setup.ps1`/`setup.sh` print a reminder to run `weft connection` if no pointer is
configured yet.

**2. Get the app on your phone** — use the PWA by default:

- **Hosted PWA (supported primary distribution):** open **<https://useweft.netlify.app>** on your phone,
  then choose **Install app** or **Add to Home Screen** in the browser. It can also run
  directly in the browser. Android Chrome uses `BarcodeDetector` for QR scanning; iOS
  Safari and Firefox use the in-page jsQR fallback.
- **Android test app:** Download the signed APK from the
  [GitHub test prerelease](releases.md#phone-app) for updates that keep your
  pairing and app data. The local debug APK below is for development only.
- **Local dev server:** `cd mobile && npm run dev` serves the demo on your development
  computer. For a physical phone, use an HTTPS-served development deployment:
  an ordinary HTTP LAN address is not a secure context for camera and Web Crypto
  APIs. Manual paste (**Paste code**) is available in every browser and the native Android app.

To build a debug-signed APK locally, run from the repository root after `npm ci`:

```sh
npm run build:android -w @aasis21/weft-mobile
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

Use an emulator or enable USB debugging on your Android device before running `adb`.
Open Weft. The camera opens only when you choose **Scan laptop QR**.
Weft uses its in-app camera if the Google Barcode Scanner module is unavailable.
For an emulator or an unavailable camera, choose **Paste code** instead.
Copy the code from the laptop's **Pairing** tab in Weft Control Center, paste it
into the app, and choose **Pair**. Don't share the code in logs or chat.
On a phone with this APK installed, the laptop QR also opens it from the camera app; debug
builds are not signed with the release key, so Android may open the browser instead.
This APK is for local testing, not a signed production release.

**3. Pair and drive it.** Run `weft on`. It installs Station as a per-user service
(Windows Task Scheduler task `Weft-station-<hash>` with a sign-in trigger; a macOS
LaunchAgent, best effort; a detached supervisor without autostart on Linux), starts it, and
prints a pairing QR. You can close the terminal. From then on Station starts by itself when
you sign in, restarts itself after a crash or hang, and is started again within 5 minutes if
something kills it outright. Use `weft status` to check it, `weft restart` to restart it and
`weft off` to turn it off until the next `weft on`. For debugging in the terminal, use `weft run`.

Point the phone camera at the QR: it is a `https://useweft.netlify.app/pair#…` link that
opens the Weft Android app (verified App Link) or <https://useweft.netlify.app> and pairs
straight away. You can also open the app, choose **Scan QR to pair**, then
**Scan laptop QR**, and scan the code; **Paste code** accepts the copied code or the link.
`weft pair` shows the QR again while no phone is paired; `weft pair --new-phone` pairs a
different phone. For a source-built phone UI, use
your HTTPS development deployment instead.

**Upgrading a 0.2.x laptop:** `weft on` removes the old relay task (`Weft-relay-<hash>`)
and migrates projects and file-sharing settings into the phone access policy. 0.3.0 does not
talk to 0.2.x phones or sessions: update the phone, restart open Copilot sessions, and pair
once more.

Every Copilot session on the laptop (CLI or local Copilot app) connects to Station over a
local pipe as soon as it starts, and reconnects by itself if Station restarts. The phone
sees the sessions that the phone access policy shows: sessions inside a folder listed under
Control Center → **Phone access**, plus sessions you show with `/weft show`. `/weft hide`
hides one; `/weft` (or `/weft status`) reports Station, phone and visibility from inside the
session. From the terminal, `weft access` shows the policy and `weft access add <path>`
shares a folder.
The phone can start Copilot in a folder with **Start** on, or resume a saved session whose
folder is shown. Station launches Copilot in a new terminal with a one-time launch token
and reports **connected** when that session dials in. Until then it checks every 2 s: if
Copilot exits or its window is closed first, the phone is told within seconds, with the cause
from Copilot's logs when known. If the logs show Copilot running without extensions, Station
closes the console it opened and reports the reason; otherwise the request times out after
2 minutes.

While the phone is disconnected, sessions send nothing. Each session keeps its catch-up
events on disk (`~/.weft/session-streams/`), so when the phone reconnects it gets a
snapshot of sessions and status, and each session it opens catches up with full detail.

Keep the same browser identity when testing reconnection. If its storage has been
cleared, follow [phone replacement](https://aasis21.github.io/weft/#recovery)
(`weft pair --new-phone`). Do not reset pairing as a substitute for diagnosing a relay
problem; `weft status` names the state (see [reliability](resilience-design.md)).

### Laptop Control Center

After installing your source build, run `weft` (or `weft ui`). An installed Chromium
browser opens a private, loopback-only dashboard in its own app-style window,
without browser tabs or an address bar. Edge is preferred on Windows, followed by
Chrome; supported Chrome/Edge/Chromium locations are checked on other platforms.
Use `weft ui --browser` for the ordinary browser. If Chromium is unavailable, Weft
reports that fallback; it does not install a browser or bypass enterprise policy.
All assets are bundled with the CLI, with no separate frontend server or repository
checkout required.

The window uses a private persistent profile under `~/.weft/control-center-profile`,
separate from your usual browsing profile. This is Chromium app mode, not Electron or a
system service. Opening the dashboard starts only its local host. Closing the page leaves
Station and Copilot running; the unused UI host exits after five minutes without requests.
`weft ui status` checks the host and `weft ui stop` stops it without touching Station.
Use `weft help`, `weft --help` or `weft -h` for terminal help instead of opening the UI.

Pages:

- **Overview:** Station (status, version, autostart, restarts, last error), connection
  (transport, public endpoint, Dev Tunnels sign-in), phone (connected, last seen, lease)
  and session counts. **Start Station**, **Restart** and **Stop** (stop asks for
  confirmation; Station then stays stopped at sign-in until started again).
- **Sessions:** every Copilot session connected to Station, with show/hide for the phone,
  **Start a Copilot session** in a folder with Start, and **Reload Weft in open sessions**.
- **Phone access:** the policy editor: folders with Start and Files, the terminal switch,
  approvals for phone-started sessions, file exclusions, and the shown/hidden session
  lists. Nothing is saved until **Save phone access**; giving the phone more access (Files,
  terminal, Allow all) asks for confirmation. Station applies a save immediately.
- **Pairing:** the QR and copyable pairing code while no phone is paired, and
  **Replace paired phone**.
- **Settings:** device name, transport and local diagnostics. A transport change needs a
  Station restart and a new pairing.
- **Diagnostics:** the latest 100 encrypted messages between Station and the phone
  (direction, event, count and result; metadata only, in memory), the latest 100
  sanitized local diagnostic events, the installed version and a release check.

Local diagnostics default on. The CLI equivalents are `weft logs on|off` and `weft logs`,
which also shows whether they are on. Turning them off does not change Copilot history or
delete earlier logs. Nothing is uploaded; review even sanitized output before sharing. See
[privacy](../PRIVACY.md#local-diagnostics).

If sessions started from the phone never report in, run `weft doctor`. Weft runs as a
Copilot extension, so anything that stops Copilot loading extensions stops a phone launch.
`weft doctor` reports the Copilot CLI version, whether extensions are turned off, enabled
plugins installed inside a Windows app folder (newer Copilot builds can be denied access
there and then load no extensions at all), extension-loading failures in the last day of
`~/.copilot/logs`, Station autostart, a leftover 0.2 relay task, the connection and the Dev
Tunnels sign-in.

If Station exits without `weft off`, the supervisor restarts it after 1 second, doubling
to at most 30 seconds; a run of 60 seconds or more resets the wait. `weft status` and
Overview show the restart count, what the last exit code means and, while diagnostics are
on, the last recorded error (name, message, file and line). A stalled event loop exits
with code 70 and is restarted the same way.

On Windows, normal installation adds **Weft Control Center** to Start.
`weft ui shortcut` adds a desktop shortcut. Shortcut targets use installed code,
not a fixed localhost port or pairing URL.

Background Station opens a visible Windows console for a phone-launched CLI when there is
no Windows Terminal context. Copilot can show startup prompts for installed extensions or
authentication before the CLI is fully usable. Complete those native prompts in the opened
terminal; Weft does not grant elevated extension permissions or fix unrelated MCP
credentials.

Installer-source overrides, `weft reset` and actual code updates remain terminal
operations. Update checks read the published release manifest, not session content.
Do not use `weft update` to test an unreleased source change; install the source build
explicitly through the documented source installer.

> The web app is a static build of `mobile/dist`; the docs site is the separate
> `docs/` tree on GitHub Pages. The phone reads relay details from its pairing QR,
> so a custom relay does not require a separate web-app build. Deploy the app using
> the release scripts or workflows below so hosted installers and the release
> manifest stay consistent with the app.

### Shipping it: environments

`ship.sh` / `ship.ps1` deploy to Netlify from a laptop. GitHub Actions uses `ship.sh`
with the target environment's site configuration. Nothing runs automatically on push or merge;
every workflow is started by hand.

| Workflow | Use it to | Options |
| --- | --- | --- |
| `CI` | test any branch | `suite`: `quick` (unit tests + type checks) or `full` (adds harness, builds, browser journeys, audit and the Platform check) |
| `Release` | ship | `where`: `production` or `test`; `what`: `all`, `web` or `android`; `platform_check`: `auto`, `always` or `skip` |
| `Platform check` | (called by the other two) | checks prebuilt terminal runtimes, macOS integrations and install/update on Windows and macOS, x64 and ARM, Node 20 and 24 |

`Release` runs the full tests once, then publishes. `where=production` (from `main` only) publishes
<https://useweft.netlify.app> through the `production` environment, builds and signs the Android APK in
`android-release`, and creates one GitHub release `v<VERSION>` with the APK, laptop payloads,
build provenance and the matching `CHANGELOG` section. `where=test` publishes
<https://useweft-test.netlify.app> through the `test` environment, from any branch. With
`platform_check=auto`, the Platform check runs only when terminal, install, update or macOS code
changed since the previous `v*` release.

```sh
gh workflow run CI --repo aasis21/weft -f suite=full
gh workflow run Release --repo aasis21/weft -f where=production -f what=all
gh workflow run Release --repo aasis21/weft --ref users/<you>/<feature> -f where=test -f what=web
```

Each environment holds `NETLIFY_AUTH_TOKEN` and `NETLIFY_SITE_ID`. The installers are checked in
with the production origin as their default, so at deploy time the ship scripts resolve the target
site's real URL and rewrite the `mobile/dist` copies of `install.sh` / `install.ps1` (never the
sources) — a test deploy therefore serves an installer that pulls *its own* bundles.

## Updating an installed laptop

```sh
weft update --check
weft update
```

The check is read-only and also reports mandatory files that need repair at the current
version. The update uses the bundle set declared by the published release manifest,
verifies every downloaded file, replaces installed code and the Weft skill transactionally,
and preserves `~/.weft/` configuration, the phone access policy, and persistent pairing
material. When Station is running an older version, the update restarts it on the new one;
a stopped Station stays stopped and starts on the new version next time. Open Copilot
sessions connected to Station on another Weft version are then asked to reload Weft: an
idle session at once, a busy one when its current turn ends (**Reload Weft in open
sessions** in Control Center does the same). Sessions still on 0.2.x cannot connect to a
0.3 Station; restart them. Leftover node-pty folders from an earlier update are removed
once nothing uses them. PWA updates arrive through the browser; close and reopen the
installed PWA if a newly published version is not visible.

Weft does not ask for notification permission at launch. After the first real pairing it
shows a one-time **Get approval alerts** card; choose **Allow** or **Not now**.
Notification behavior depends on the browser and operating system. Exercise permission
prompts and background behavior on a real device; do not treat the local demo as proof of
notification delivery. The session thread remains the place to review pending approvals.
Do not promise that a backgrounded or killed PWA will wake for a request. See the
[notification limitations](https://aasis21.github.io/weft/#notifications).

## Wire your own Supabase project

1. Create a Supabase project.
2. Enable **Realtime Authorization** and add RLS policies on `realtime.messages` that
   allow anonymous/authenticated broadcast only within the `private:weft:*` namespace.
   This is namespace-level gating, not per-user channel authorization. It is stored as code:
   apply [`supabase/migrations/`](../supabase/migrations) to the project (via the Supabase
   MCP, the Supabase CLI `supabase db push`, or by pasting the SQL into the dashboard SQL
   editor). Channels are opened with `config.private = true`, so **joins are denied until
   this migration is applied** (see [`security.md`](./security.md) and
   [`supabase/README.md`](../supabase/README.md)).
3. Wire up the extension's transport (no env var, no `.env` — see
   [`hosting.md`](./hosting.md#configuring-the-extensions-transport)). Supply your project's
   creds at install time, then select the transport:
   ```sh
   # bash installer: seed your own project's creds
   curl -fsSL https://useweft.netlify.app/install.sh | \
     WEFT_SUPABASE_URL="https://YOUR_PROJECT.supabase.co" \
     WEFT_SUPABASE_ANON_KEY="YOUR_CLIENT_SAFE_ANON_KEY" bash
   # (or edit ~/.weft/supabase.json directly), then:
   weft connection supabase
   ```
   The mobile side needs no extra wiring — it reads the URL + anon key straight from
   whatever pairing QR the extension stamps (see [`hosting.md`](./hosting.md)).
4. The caller constructs a `@supabase/supabase-js` client, calls
   `client.realtime.setAuth(anonKey)` (the anon key is the Realtime access token that RLS
   authorizes), and passes it to `createSupabaseTransport({ client, channelId })` (the
   `shared/` package stays dependency-free by injecting the client). Station does
   this automatically once `weft connection supabase` has been run.

> `SupabaseTransport` registers a single catch-all broadcast listener
> before `subscribe()` and dispatches internally, so subscriptions added after `connect()`
> still receive events. No subscribe-ordering constraint remains for cross-device use.

## Pairing with the `devtunnel` transport

With `weft connection devtunnel`, Station hosts the relay and the tunnel itself. There is
no separate relay command, task or process to run.

```sh
weft connection devtunnel
weft on               # signs in to Dev Tunnels first when needed, then starts Station
```

What Station does (`extension/src/station/network.mjs`, `relayHub.mjs`,
`devTunnelHost.mjs`):

1. **Before starting**, `weft on` checks the `devtunnel` CLI. If you are signed out and
   the terminal is interactive, it runs `devtunnel user login` and waits; otherwise Station
   starts and reports `auth-required`.
2. **Relay hub:** Station listens on `127.0.0.1:<relayPort>` (the saved port when it is
   free) and joins it as an in-process peer.
3. **Tunnel:** Station reuses the tunnel saved in `~/.weft/devtunnel.json`
   (`tunnelId`, `relayPort`, `baseUrl`), checks its port and anonymous connect access, or
   creates a persistent one. It stops stray `devtunnel host` processes for that tunnel and
   runs `devtunnel host <tunnelId>` as its own child.
4. **Checks** run on wake, network change, sign-in, host exit, when the phone's connection
   closes, every minute while the paired phone is away, and otherwise every 5 minutes (15 when
   the phone has been idle for an hour): internet first, then a WebSocket probe of the
   public URL. Two failed probes 10 s apart while the internet is up restart the host on the same
   tunnel and URL. Three failed repairs back off from 30 seconds to 5 minutes.
5. **Sign-in expired:** Station reports `auth-required`. Run `weft signin`
   (`--github` for a GitHub account, `--device-code` for a code flow); Station rechecks at
   once and reconnects.
6. **Tunnel gone:** when the saved tunnel was deleted, expired or belongs to another
   sign-in, Station creates a new one. Its URL differs, so Station reports `needs-new-qr`;
   run `weft pair` (or open Control Center → Pairing) and scan the QR with the paired phone; it keeps its pairing and reconnects on the new address.

`weft off` ends Station and its `devtunnel host` child; the tunnel itself is kept, so the
next start comes back on the same URL and the paired phone reconnects without scanning.
`weft status` and Control Center show the public URL and state. See
[reliability](resilience-design.md) for every status.

## Configuration reference

The connection (Supabase vs. devtunnel) is **not** an env var — it's configured via `weft
connection` (pointer → `~/.weft/weft.config.json`) and, for Supabase, the creds file
`~/.weft/supabase.json` seeded by the installer (`-SupabaseUrl`/`-SupabaseKey` or
`WEFT_SUPABASE_URL`/`WEFT_SUPABASE_ANON_KEY` to use your own project;
see [`hosting.md`](./hosting.md#configuring-the-extensions-transport)). The phone access
policy is `phoneAccess` in the same `weft.config.json` (Control Center → Phone access).
A few environment variables exist for installs and tests:

| Env var | Used by | Meaning |
|---|---|---|
| `WEFT_HOME` | CLI, Station, sessions | Weft data folder instead of `~/.weft` (one Station, pipe and task per folder) |
| `WEFT_INSTALL_BASE` | CLI | Release origin for `weft update`/`install` and the base of pairing links |
| `WEFT_INSTALL_DIR`, `WEFT_SKILL_DIR` | CLI | Where code and the usage skill are installed |
| `WEFT_LAUNCH_TOKEN` | Station → session | Set by Station for a phone launch; the session removes it from its environment |
| `WEFT_SESSION_AUTOSTART=0` | tests | Import the session extension without joining a Copilot session |

## Docs index

- [`pairing.md`](./pairing.md) — the ECDH pairing handshake.
- [`security.md`](./security.md) — threat model & crypto.
- [`mode-switching.md`](./mode-switching.md) — runtime interactive/plan/autopilot switching.
