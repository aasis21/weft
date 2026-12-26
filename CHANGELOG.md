# Changelog

Notable user-facing changes are recorded here. Versions follow the release version shipped
with the Weft extension and mobile app.

## Unreleased

## 0.3.12

- Changed: sessions no longer join the phone's drawer by themselves. The drawer holds only sessions you open on the phone: start one, or resume one from the laptop's page. A session started at the laptop is listed on that page (green dot while it runs) and joins the drawer when you tap it. Sessions already in the drawer stay there. The in-app demo laptop still shows its session.
- Fixed: tapping a session on the laptop's page that was already running but not yet on the phone left it "Connecting…" until the laptop's next list update; it now opens live straight away.

## 0.3.11

- Fixed: the Android app's keyboard still showed no suggestions or autocorrect after 0.3.10. The app replaced Android's normal text connection with a bare one that tells the keyboard nothing about the field, so Gboard turned prediction off in every text box. The app now uses the WebView's own connection, so the message box gets suggestions, autocorrect and capitalisation, and fields that turn them off (terminal, pairing code) keep them off.

## 0.3.10

- Changed: in the Android app, "Choose from Library" opens Android's own photo picker (pick several at once) and "Take Photo" opens the phone's camera app, instead of the generic file chooser. If camera access was refused, the composer says how to allow it in Android settings; cancelling attaches nothing and shows no error. The message box now gets the keyboard's suggestions, autocorrect and capitalisation. The web app keeps its current picker.

## 0.3.9

- Fixed: the phone dropped and redialled a working laptop every 10–40 s while it was busy (a streaming reply, a reconnect, a long chat), so the bar flipped to "Laptop offline", the app felt slow and prompts waited. Station answered every heartbeat within milliseconds, but the phone's 10 s heartbeat timer could fire while the reply was still queued behind other frames. Any frame from the laptop now counts as proof the link is alive, a missed heartbeat first gets one re-ping and 5 s more, and returning to the foreground handles queued frames before checking the link. A dead connection is still noticed within about 35 s.
- Changed: the laptop's state reads the same in the session header, the drawer and device rows and the bar above the composer: Online, "Reconnecting…" for up to 30 s after a drop, then "Offline" with the reason (the phone has no internet, the laptop is not reachable · last seen …, or Station's own status) and Retry. Retry now always redials at once and shows "Connecting…"; before, a tap during a connection attempt did nothing visible.
- Changed: after a reconnect only the chat on screen asks the laptop for its state and missed messages, once each; other sessions update from their summaries and catch up when opened. The phone also redraws once per burst of messages instead of once per message, and leaves untouched sessions alone.
- Changed: Station's `station.event_loop_lag` and `station.event_loop_stalled` log lines now include the CPU and garbage-collection time Station used in that interval and its heap (`cpuMs`, `gcMs`, `heapMb`), and phone frame handlers and session pipe input are named when they block, so a delay caused by an overloaded laptop can be told from one in Station itself. The relay no longer judges the phone's connection on a heartbeat round that Station's own delay made late.

## 0.3.8

- Changed: on the phone's Start session screen, running sessions are listed first, saved ones say "Resume on laptop" (tapping one starts Copilot on the laptop) instead of the old "open on this phone", and the message box says it starts a new session in the chosen folder.

## 0.3.7

- Fixed: when a Start or Resume from the phone opened Copilot on the laptop and Copilot closed again before connecting (or its window was closed), the phone waited the full 2 minutes and then said the launch timed out. Station now notices within a few seconds and the phone shows "Copilot closed on the laptop before it connected to Weft", with the cause when Copilot's log names one (no extensions loaded, the session is open in another Copilot window, or a shutdown error during startup). The check runs in the background and never blocks Station.
- Changed: Copilot running without extensions after a phone launch is now reported as soon as its log shows it, instead of after 30 seconds. The Station log records whether each launch was a start or a resume, which session a resume targeted, and `launch.copilot_exited` when Copilot exits early.
- Fixed: Station could freeze for up to a minute when the laptop's network dropped, so the watchdog restarted it and the phone stayed disconnected for about ten minutes. Station no longer waits on Windows while it checks for network changes, reads Copilot's session list or writes its log, status and tunnel files. A check that hangs is skipped and logged, and Station keeps running. `weft logs` now also shows slow operations, event-loop delays with the operation most likely behind them, and how long each startup phase took.

## 0.3.5

- Fixed: every session was labelled "Copilot app" (Control Center, Station log), including terminal CLI sessions. The label was guessed from canvas support, which the CLI has too, and Copilot exposes no reliable way to tell the two apart, so Weft no longer shows it.

## 0.3.4

- Fixed: on Windows, `weft on`, `weft restart`, `weft off` and the restart after `weft update` failed in 0.3.3 with "Task Scheduler could not complete the operation". The Station task script had grown past the 32,767-character Windows command line once encoded; Weft now runs it from a private script file. If you installed 0.3.3, run `weft update`.

## 0.3.3

**Breaking: new command names.** The `weft` commands now read as what they do, grouped in
`weft help` as Station, Phone, Phone access, Connection, Logs and Install. The old names are
gone (no aliases). `weft update` from 0.3.2 or earlier migrates everything by itself: it
restarts Station on the new version, renames the stored launch permission `default` to `ask`,
removes leftover 0.2 settings and reloads open sessions. Pairing and settings are kept, and
there is nothing to run by hand. The installers and uninstallers use the new names.

| Old | New |
|---|---|
| `weft start` | `weft on` (always registers the sign-in trigger) |
| `weft start --no-autostart` | removed; `weft on` always starts at sign-in |
| `weft start --foreground` | `weft run` |
| `weft start --new-device`, `--rotate-pairing` | `weft pair --new-phone` |
| `weft stop` | `weft off` |
| — | `weft restart` (new: restart Station, keeping autostart) |
| `weft rotate-pairing` | `weft pair --new-phone` |
| `weft set-name <name>`, `weft show-name` | `weft name [<name>]` (setting it restarts a running Station) |
| `weft add-project <name> <path> [--default]` | `weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]` |
| `weft remove-project <name>` | `weft access remove <name-or-path>` |
| `weft set-default <name>` | `weft access default <name-or-path>` |
| `weft list-projects` | `weft access` (the whole phone access policy) |
| `weft set-permission <default\|allow-all>`, `weft show-permission` | `weft access permission <ask\|allow-all>`, `weft access` |
| — | `weft access terminal <on\|off>` (new) |
| `weft set-transport <supabase\|devtunnel\|clear>`, `weft show-transport` | `weft connection [devtunnel\|supabase]` |
| `weft set-logging <on\|off>`, `weft show-logging` | `weft logs [on\|off]` |
| `weft clean-install [--yes]` | `weft reset [--yes]` |
| `/weft` (showed the session) | `/weft` reports status, like `/weft status`; `/weft show` shows the session |

- `weft access add` shares a folder with Start and Files on; its name defaults to the
  folder's own name. A folder added by name can be removed or made the default by name or
  path.
- `weft status` reads "Connection" instead of "Transport", "2 shown · 0 hidden" for
  sessions, and one phone line such as `connected · active until 11:20` or
  `not connected · last seen 10:02`. Control Center and the docs say "connection" and
  "folder" where they said "transport" and "project".
- The phone's **Ask first** launch choice is stored and sent as `ask`; Station launches any
  phone request other than `allow-all` with Copilot's normal approvals.
- **Fixed:** after an update or restart on Windows, the old Station supervisor could keep running
  on its own and restart a failing worker forever (exit 0xC0000142, a climbing restart count in
  `weft status`). Since 0.3.1, stopping the scheduled task ended only its console host. The
  supervisor now records itself and exits when its console host is gone, and `weft off`,
  `weft on` and `weft restart` also end this laptop's leftover supervisors, including ones from
  earlier versions, so the restart that `weft update` does cleans up an existing orphan.
- **Fixed:** `weft rotate-pairing` replaced the laptop identity without restarting Station,
  so the running Station kept the old keys and the QR stayed stale. It is gone;
  `weft pair --new-phone` stops Station, replaces the identity, starts Station and then
  prints the new QR.

## 0.3.2

- Android app release for 0.3. The in-app demo now delivers messages in order, so its Files
  entry no longer disappears now and then. Release checks updated for the 0.3 design.

## 0.3.1

- Station could be killed by closing a Windows Terminal window: on Windows 11 the default
  terminal adopts the scheduled task's hidden console. Station now runs under a headless
  console host that no terminal can adopt or close, and its task also re-starts it every
  5 minutes if something kills it outright. Run `weft start` once to update the task.

## 0.3.0

**Breaking: pair once more.** 0.3.0 is not compatible with 0.2.x on either end. After
updating the laptop and the phone, scan Station's QR again (`weft start` prints it; `weft pair`
or Control Center → Pairing shows it again). Restart Copilot sessions that still run 0.2.x.
Design: `docs/design/0.3.0-hld.md`, `docs/design/0.3.0-lld.md`. On first start the phone
deletes per-session pairings, launch records, transcripts and event logs saved by 0.2.x;
paired laptops and settings are kept.

- **One laptop, one phone, one connection.** Station is the only Weft background process.
  Every Copilot session (CLI or Copilot app) connects to Station over a local pipe secured by
  a user-only secret, and Station carries all of them to the phone on one encrypted channel.
  Per-session pairing, per-session QR codes, `/weft` pairing, the Copilot app pairing canvas,
  session takeover and link recovery are gone.
- **Station starts at sign-in and repairs itself.** `weft start` registers one task
  (`Weft-station-<hash>`) with a sign-in trigger (`--no-autostart` to skip it; a LaunchAgent
  on macOS, best effort) and removes the old `Weft-relay` task. Crashes and hangs restart
  Station automatically. You no longer run `weft start` as a routine step.
- **The tunnel heals instead of going quiet.** Station runs the Dev Tunnel relay itself and
  supervises `devtunnel host`. After sleep, a network change or two failed checks of the public
  URL while the internet is up, it restarts the host on the same URL. This fixes a laptop that
  stayed unreachable for 54 hours until a manual restart.
- **Named states instead of silence.** Station reports `online`, `waiting-network`,
  `tunnel-repairing`, `auth-required` (run the new `weft signin`), `needs-new-qr` or
  `relay-unavailable` to the phone, `weft status` and Control Center.
- **Phone access policy.** One `phoneAccess` setting decides what the phone sees: folders
  (with **Start** and **Files** per folder), shown and hidden sessions, file exclusions, the
  terminal switch and the approvals for phone-started sessions. Sessions outside your folders
  are hidden. `/weft show`, `/weft hide` and `/weft status` work inside a session. A shown
  session's own folder is browsable unless excluded. Station enforces it on the laptop.
  Registered projects, file-sharing roots and the terminal and launch settings migrate
  automatically.
- **Quiet when unused.** With no phone connected, sessions send nothing. Each session keeps
  its catch-up on disk, and the phone catches up when it returns.
- **Launches explain failures.** A session started or resumed from the phone carries a
  launch token; if it does not connect within 30 seconds, Station reports why (for example,
  Copilot loaded no extensions because a plugin manifest is unreadable) and closes the console.
- **Control Center** has Overview, Sessions (show/hide), a Phone access editor, Pairing,
  Settings and Diagnostics.
- **CLI:** new `weft pair` and `weft signin`; `weft status` and `weft doctor` report the new
  states, autostart and the Dev Tunnels sign-in. `weft devtunnel` and `weft set-pairing` are
  removed.
## 0.2.77

- **The phone shows the laptop's current Weft version.** About and Settings used the version Station
  ran when the phone first paired, so an updated laptop kept showing an old number (for example
  0.2.68 on a 0.2.76 laptop). Station now reports its version on every connect and heartbeat, and
  the phone keeps it current.
- Update output now reads "1 session needs…" instead of "1 session need…".

## 0.2.76

- **Updates reload open sessions without cutting a turn off.** After `weft update` restarts
  Station, every open Copilot session on Weft 0.2.76 or later reloads Weft by itself: an idle
  session right away, a busy one as soon as its current turn ends. Sessions already on the new
  version are left alone. Sessions still on 0.2.75 need one manual reload (Control Center's
  **Reload Weft in open sessions**, or `/extensions reload`); from then on it is automatic. The
  Control Center button uses the same wait-for-the-turn behaviour.
- **Leftover node-pty folders are cleaned up on `weft start`.** An update that could not remove the
  previous node-pty copy (Station still had it loaded) now removes it as soon as Station restarts,
  instead of waiting for the next update.
- **"Copy pairing code" copies the pairing link.** Control Center, the pairing panel and the
  terminal's "Can't scan?" fallback now give the same `/pair` link the QR opens, which works opened
  on the phone or pasted into the app, instead of raw JSON.
- **Legacy names removed.** Protocol v2 builders and the old `operationId` identity field are gone,
  and docs point at the current modules.

## 0.2.75

This release rebuilds how the laptop keeps sessions connected. Laptop and phone must both be on
0.2.75; older versions are told to update instead of failing silently.

- **Sessions reconnect on their own.** Station supervises every open session: a session whose phone
  link gets stuck (for example after an extension reload) is repaired in place, without a tap. Every
  connection attempt now has a deadline and is logged.
- **One way to recover.** A recovery bar above the composer replaces the offline banner. One button
  reconnects, asks Station to reopen the session, or explains exactly what is wrong (laptop asleep,
  another phone in control, session ended, update needed). Pull down in a session does the same.
  A session is only resumed in a new terminal after Station proves the old one has stopped.
- **`weft start` always ends with a working Station.** It says when Station is already running,
  restarts it after an update, and replaces a stuck or mismatched Station automatically. `weft update`
  restarts Station on the new code and cleans up leftover files. Control Center shows the same state
  (Running / Restart to update / Repair Station) and can reload Weft in open sessions.
- **Pair with the phone's camera.** The laptop QR is now a link: the phone camera opens the Weft
  Android app (or the web app), and in-app Scan and Paste still work.
- **Phone UI:** the Weft logo is the menu button on every screen; the ⋯ menu is reorganised with
  *Remove from this phone*; swipe up anywhere on the composer to open Session controls and drag down
  anywhere to close; offline sessions keep showing their last model.
- Behind the scenes: session state moved from six stores to two (`~/.weft/sessions-live/`,
  `~/.weft/requests/`), protocol version 3, and a shared health model used by phone, Station and
  Control Center. Design: `docs/design/0.2.74-hld.md`, `docs/design/0.2.74-lld.md`.
## 0.2.73

- Session controls add **Approvals**: Ask each time, AI review or Allow all, limited to what the
  session's policy allows. Allow all asks for confirmation; changes made at the laptop (for example
  `/allow-all`) show up on the phone.
- The panel has a fixed height: header, Mode and Approvals stay put while the model list scrolls.
  Swipe up on the pill to open it and drag the header down to close it.
- Mode descriptions are gone; Autopilot keeps its amber highlight.

## 0.2.72

- Choose effort inside the model: tap a model in Session controls to pick its effort level, with a
  short description of each. Models without effort levels switch on tap.
- Get the Android app straight from the landing page on Android, with a new *Get Weft on your
  phone* section and a QR on laptops. The download link always serves the newest signed APK.
- About Weft is now a compact screen with this phone's and your laptops' versions, an update
  notice inside the Android app, and links; the full product page is one tap away.

## 0.2.71

- Session controls show each model's effort levels again. Current Copilot CLIs report them under
  the model's capabilities; Weft now reads both the new and the old field.
- Picking a model scrolls to its effort levels and highlights them, so effort is the next step.

## 0.2.70

- Each release is now one GitHub release (`v0.2.70`) with the signed Android APK, laptop
  payloads and these notes. The APK keeps the same signing key, so it updates in place.

## 0.2.69

- One tap on the composer pill opens Session controls: Mode (Interactive, Plan, Autopilot),
  Effort, and Model in one bottom sheet. Effort levels rebuild for the chosen model, keeping
  yours when supported or switching to the model default; models without effort hide it.
- The pill reads like `Opus 5.5 · Med` and shows Plan or Auto in colour when not interactive.
- The session folder moved from the composer to the header status line.

## 0.2.68

- New first-run Connect screen on Android and mobile web: explains Weft Station
  (recommended) and `/weft` side by side, with **Scan laptop QR** and **Paste code**.
  The camera opens only when you ask, shows **Opening camera…** instead of an empty
  viewfinder, and pairing shows progress with **Try again** on failure. From a live chat,
  `/weft` instructions lead. **Send setup link** shares the laptop install page.
- Weft no longer asks for notification permission at launch; a one-time
  **Get approval alerts** card appears after the first real pairing.
- Woven Weft menu icon, a narrower mobile drawer, and its close button now sit in the
  WEFT header below the status bar. Drawer actions read **Start session** and **Scan QR**.
- Control Center no longer gets stuck on **Status unavailable** on a busy Windows laptop:
  slow Task Scheduler and session checks are time-limited and shared between refreshes,
  a Station record left by an exited worker shows as stopped, and the page shows
  **Refreshing…** while a slow check finishes.

## 0.2.67

- Keep the Android composer above the on-screen keyboard while typing multiline
  messages. Enter still inserts a newline.

## 0.2.66

- Recover session access on a full browser store by evicting only cached transcripts
  and diagnostic logs, without clearing pairing information or pending operations.
- Give Android's Supabase socket time to reconnect after an initial transport error.
  The connectivity test now checks the configured Supabase relay as well as a public echo server.

## 0.2.65

- On busy Windows machines, Weft batches its runtime discovery checks and gives
  PowerShell more time to verify process identity, so Android and web sessions
  do not get stuck waiting when Copilot has already started.
- Build an Android debug APK from source with `npm run build:android -w @aasis21/weft-mobile`.
  The Android app supports pasting a pairing code and falls back to its in-app
  camera when the Google Barcode Scanner module is unavailable. The hosted PWA
  remains the supported phone distribution.

## 0.2.51

- The composer's mode chip is now a **model dropdown**. It shows the current model and reasoning
  effort, lists the models your Copilot account can use (read from the laptop, so Claude Opus and
  GPT-6.1 Sol appear when available), and offers the effort levels the chosen model supports.
  Switching model keeps your effort level when the new model supports it.
- New slash commands: `/effort` sets the reasoning effort; `/interactive`, `/plan` and
  `/autopilot` switch mode. `/model` offers the same live list as the dropdown. A small tag shows
  Plan or Autopilot when you are not in Interactive mode.
- Mode, model and effort are applied by Weft through the session API, not run as Copilot CLI
  commands; the laptop accepts only models the session lists and efforts that model supports.

## 0.2.50

- Catch-up now shows what you would have seen live. Tool cards you missed keep their real
  arguments and output instead of a bare "Completed"/"Failed", and warnings are kept too.
- The "N new" badge on a session counts assistant replies you have not seen, not every tool event.
- When another session is waiting for an approval or an answer, the session menu button shows a
  small amber dot.
- The laptop keeps each shared session's catch-up in a **session stream store**
  (`~/.weft/session-streams/`). Each event is appended once instead of rewriting the whole file,
  and cleanup of idle sessions runs when a store opens rather than on every event. Over its limit,
  a session drops old tool cards before messages, without reporting them as lost activity.
- Protocol: catch-up messages are renamed `catch_up_request` / `catch_up_page`, with event
  positions `streamEpoch` / `streamSequence`. The phone sends its last viewed position with watch
  requests. Laptop and phone must both run this version; old `~/.weft/recovery` caches are removed,
  so the first catch-up after updating starts fresh.

## 0.2.49

- Report Station or relay workers that keep crashing. After 5 crashes in a row, each
  within a minute of starting, Control Center and `weft status` show **Crashing
  repeatedly** instead of retrying silently. The details show the exact last error
  (name, code, first message line, file and line), the exit code and its meaning, and
  the next retry time, with **Copy error details**. Restart becomes the main action.
- "Stopped unexpectedly" now explains the exit code and shows the last recorded error.
- Clearer background-task code: named restart and crash constants, descriptive
  variable names in the supervisor and task scripts, and a written overview.
- A worker started from an earlier version now asks you to run `weft stop` and
  start again.

## 0.2.48

- Summarize older sessions that cannot report phone traffic in one Diagnostics line
  instead of one note per session.

## 0.2.47

- Add **Diagnostics → Phone traffic** to Control Center: a live view of the latest 100
  encrypted messages between this laptop and the paired phone, from Station and active
  sessions. It shows direction, readable event names, size, request/reply timing and
  failures, with filters, grouping of heartbeats and streaming, pause, clear and copy.
  Only metadata is kept, in memory, and nothing is recorded when local logging is off.

## 0.2.46

- Keep waiting when Station or the relay is too busy to answer a 2-second status check
  during startup, instead of failing Start Station with an unexplained error.

## 0.2.45

- Stop reporting an installed but slow Dev Tunnel CLI as missing: allow 30 seconds for its
  version check and retry after a failure instead of remembering "not installed".
- Keep the Control Center usable when one Windows status check is slow or fails: show
  partial status, check Dev Tunnel sign-in in the background, and wait up to 30 seconds.
- Report Station or relay stopping unexpectedly with its Windows exit code in Control
  Center, `weft status`, and local diagnostics.

## 0.2.44

- Use one filtered Windows creation-time inventory for runtime identity verification,
  avoiding slow per-process handle inspection while preserving PID-reuse protection.
- Explain native Copilot startup prompts separately from Weft terminal and transport readiness.

## 0.2.43

- Open phone-launched Copilot sessions in a visible Windows console when background
  Station has no Windows Terminal context, preserving identity and working directory.
- Batch runtime process verification for session lists, launch coordination and
  recovery; bound phone-list discovery without activating sessions or losing saved history.
- Add per-laptop diagnostic logging controls in Setup and `weft set-logging on|off`,
  `weft show-logging`, and `weft logs`. Keep logs local, bounded, sanitized and
  correlated across startup, discovery, launch and management operations.
- Show the bundled Weft logo in the Control Center window and add an explicitly
  loaded, sanitized Diagnostics viewer.

## 0.2.23

- Resumed historical Copilot sessions created before Weft when no runtime ownership evidence
  exists, while preserving fail-closed handling for conflicting or unverifiable modern runtimes.
- Kept the phone at the reader's manual scroll position when new events, heartbeat-driven
  rerenders, large tool cards, or older history pages arrive.
- Stabilized live-runtime integration coverage by allowing the test assertion to outlive the
  production discovery timeout it exercises.

## 0.2.22

- Synced laptop `/rename` changes into the Weft session UI without letting unchanged
  heartbeats erase an intentional phone-local label.
- Added `weft set-permission <default|allow-all>` and `weft show-permission` so each
  laptop can choose the initial permission mode for phone-launched Start and Resume.
- Kept the permission selector as a per-launch override and failed safely to normal
  prompts when the configured value is missing or invalid.

## 0.2.21

- Added the source device name beside each session's project metadata in the session drawer.
- Kept Start and Resume together above Clipboard, Keep Awake, and Terminal in Quick actions.
- Made the mobile slash-command palette independently scrollable and bounded above the keyboard.

## 0.2.20

- Improved device fallback states when Windows cannot provide system metrics or an
  older Device Station does not advertise monitoring support.
- Replaced the cramped terminal capability warning with a readable, mobile-safe card
  that explains update and configuration options without overflowing.

## 0.2.19

- Repairs incomplete same-version installs by downloading every mandatory bundle declared
  by the hosted release manifest.
- Keeps phone control connected across full Copilot extension process replacements by
  restoring durable controller identity and re-authenticating after heartbeat loss.
- Removes dead runtime-presence records without collapsing independent live sessions, and
  fences stale lifecycle handles from deleting replacement state.
- Reconciles preserved Dev Tunnels to the active relay port and cleans up abandoned or
  partially provisioned cloud tunnels.

## 0.2.18

- Redesigned session activation so dormant Copilot sessions stay silent and lightweight,
  Device Station reuses already-running terminals without duplicate Resume processes, and
  lifecycle recovery, cancellation, and controller takeover remain single-writer safe.
- Simplified onboarding around `install` → `weft start` → scan.
- Added phone/laptop version mismatch and update guidance.
- Added expiring, single-use pairing grants, nonce-bound handshakes, and authenticated
  replay/order protection for encrypted session traffic.
- Stopped native builds from mirroring pairing keys and transcripts into WebView
  `localStorage`; legacy native mirrors are migrated and removed.
- Added strict browser security headers and content security policies.
- Added checksum-verified installers and updates, immutable GitHub release archives,
  provenance attestations, and optional APK metadata for a future signed Android pipeline.
- Expanded the launch gate to cover every workspace, mobile test types, the extension
  relay harness, Chromium/WebKit journeys, accessibility checks, builds, and dependency
  auditing.
- Clarified that the relay stores no session content while paired devices retain local
  session data for reconnect and restore.
- Added privacy, security reporting, support, contribution, and hosted-service policy
  surfaces.
- Moved `/weft`, alternate transports, pairing modes, and self-hosting into advanced
  documentation.
- Improved hosted-app metadata and icon declarations.

## 0.2.6

- Current public preview release.
- Added the standalone Device Station, multi-device/session management, persistent
  pairings, version reporting, voice controls, and hosted web installation.

Earlier development history is available in the
[Git commit log](https://github.com/aasis21/weft/commits/main/).
