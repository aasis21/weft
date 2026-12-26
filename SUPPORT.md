# Weft support

## Before filing an issue

1. Check the installed laptop version with `weft version`.
2. Run `weft update --check`; if an update is available, run `weft update`. It restarts
   Station, migrates renamed settings and asks open Copilot sessions to reload Weft once idle.
3. Close and reopen the PWA so the browser can activate the current deployment.
4. Run `weft status`. If the phone was replaced or its storage cleared, run
   `weft pair --new-phone` and scan the new QR.
5. If pairing fails, open **Trouble connecting?** in the app and run the connectivity
   test.

## Station and session troubleshooting

- **Is Weft running?** Run `weft status` (or open Control Center with `weft`). It names the
  state: online, waiting for internet, repairing the tunnel, sign-in required, or scan a
  new QR. `weft doctor` checks Copilot, extension loading, autostart and the Dev Tunnels
  sign-in.
- **Station is not running:** run `weft on`. It starts at every sign-in afterwards;
  `weft off` keeps it off until the next `weft on`. `weft restart` restarts it.
- **"Sign-in required":** run `weft signin`. Station reconnects within seconds.
- **"Scan a new QR":** the Dev Tunnel was recreated with a new URL (or you switched
  the connection). Run `weft pair` (or Control Center → Pairing) and scan the QR with your paired
  phone; it keeps its pairing.
- **A session does not appear in the phone's drawer:** sessions join the drawer only when you
  open them. Open the laptop's page on the phone and tap the session to resume it. If it is
  not listed there either, it is outside the folders listed under Control Center → Phone
  access, or it is hidden. Run `/weft show` in that session, or add its folder. `/weft status`
  reports what the session sees.
- **A session started from the phone never connects:** run `weft doctor`. After 30 seconds
  Station reports a known cause (for example, Copilot loaded no extensions) and closes the
  console it opened.
- **After upgrading from 0.2.x nothing connects:** update the phone app too, restart open
  Copilot sessions, and pair once more with Station's QR.

## Report a problem

**Files or Changes unavailable:** a shown session's own folder is browsable unless it is a
drive root or the home folder, or an exclusion matches. Other folders need **Files** turned
on under Control Center → Phone access. Exact Git repository roots cover verified
registered worktrees, not unrelated sibling folders. Folders that are not shared, or
excluded, quietly hide Files/Changes and file-preview links, without chat warnings or
approval prompts. A malformed policy produces explicit errors. Broken worktree
registrations are isolated: verified folders still work, while unverified worktrees are not
shared. A count-only warning is recorded locally, not added to phone chat.
Previews require a live session, host directory permissions, and native approval
support, not Copilot's experimental content-exclusion service. Weft's exclusions,
protected-file rules and actual host permission denials remain enforced. Files separates
**Current folder** browsing inside the workspace from **Agent-touched files**; external
previews require an exact recorded path, a current Weft sharing grant and host directory
permission. Expired snapshots need Refresh. Binary, oversized, or non-UTF-8 files produce
explicit errors rather than partial previews. Approvals can be answered inside the
workspace viewer.
Use [GitHub Issues](https://github.com/aasis21/weft/issues/new/choose) for reproducible,
non-sensitive bugs and feature requests. Include:

- phone model, operating system, browser or native app, and Weft version;
- laptop operating system, Copilot client (CLI or app) and its version, and `weft version`;
- connection: hosted Supabase, self-hosted Supabase, or dev tunnel;
- concise reproduction steps, expected behavior, and actual behavior;
- sanitized diagnostics from **Trouble connecting?** when relevant.

Never paste pairing QR payloads, keys, access tokens, private repository content, or
transcripts into a public issue. Report security-sensitive problems privately using
[`SECURITY.md`](SECURITY.md).

## Install and update help

The PWA at <https://useweft.netlify.app> is the supported primary phone distribution.
Weft does not currently publish an Android APK; native builds are for local development
until a signed Android release pipeline is available. Debug, unversioned, and
third-party APKs are not supported.

See [`docs/releases.md`](docs/releases.md) for release channels and
[`docs/setup.md`](docs/setup.md) for developer setup.

## Remove Weft

From a repository checkout, `./uninstall.ps1` or `./uninstall.sh` stops Station, removes its
service registration (Task Scheduler `Weft-station-<hash>` and any 0.2 `Weft-relay-<hash>`
task, or `~/Library/LaunchAgents/dev.weft.station.plist` on macOS) and deletes
`~/.copilot/extensions/weft/` and `~/.copilot/skills/weft-how-to-use/`. By hand: run
`weft off`, delete that task or LaunchAgent, then those two folders. Remove `~/.weft/` only when you also intend to delete local configuration, the phone
access policy, session catch-up stores, logs, and persistent pairing material. On the phone,
remove the installed PWA/native app and clear its site/app data to delete locally stored
transcripts and pairings.
