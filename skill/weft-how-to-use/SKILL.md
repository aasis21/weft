---
name: weft-how-to-use
description: Pair a phone with Weft Station to follow and control GitHub Copilot CLI or local Copilot app sessions. Start, check and repair Station, show the pairing QR, choose which sessions and folders the phone sees, switch Supabase or Dev Tunnel transport, and troubleshoot. Use for "pair my phone", "show the Weft QR", "is Weft running", "show this session on my phone", "hide this session", "switch Weft transport", "weft signin", or troubleshooting `weft` and `/weft`.
---

# Weft — your Copilot sessions on your phone

Weft lets the phone PWA follow and control GitHub Copilot CLI or local Copilot app
sessions: prompts, tool activity, approvals, and a live transcript. It has two parts:

- **Station**, the laptop's one background process, run by the `weft` CLI. It holds the one
  encrypted connection to the paired phone and hosts the transport.
- The **session extension**, loaded by every Copilot session. It connects to Station over a
  local pipe by itself; there is nothing to start per session.

The phone pairs **once** with Station. There is no per-session QR or `/weft` pairing.

## Set up and pair

```
weft start        # install Station (starts at every sign-in), start it, print the QR
weft pair         # show the QR again while no phone is paired
weft status       # Station state, transport, sessions, phone, lease, autostart
```

Or run `weft` to open Control Center and use **Overview → Start Station** and **Pairing**.
Scan the QR with the phone camera (it is a `https://useweft.netlify.app/pair#…` link) or in
the app. Never copy pairing codes into files, logs or an agent response.

After `weft start`, Station starts by itself at sign-in (Windows Task Scheduler; macOS
LaunchAgent, best effort; Linux has no autostart) and restarts after crashes or hangs. The
paired phone reconnects by itself. `weft start --no-autostart` skips the sign-in trigger;
`weft stop` stops Station until the next `weft start`.

Upgrading from 0.2.x: update the phone too, restart open Copilot sessions and pair once
more. `weft start` removes the old relay task and migrates projects and file sharing into
phone access.

## Inside a Copilot session — `/weft`

- `/weft` or `/weft show` — show this session on the phone (pins it in phone access).
- `/weft hide` — hide this session from the phone.
- `/weft status` — whether Station runs, the phone is connected and this session is visible.

These need Station running; otherwise they say so and change nothing.

## What the phone sees: phone access

`phoneAccess` in `~/.weft/weft.config.json`, edited in Control Center → **Phone access**
and enforced on the laptop:

- **Folders.** Sessions working inside a folder are shown. Per folder, **Start** lets the
  phone start Copilot there; **Files** lets it browse files there. Sessions outside every
  folder are hidden. A shown session's own folder is browsable unless excluded.
- **Shown / Hidden** session lists (`/weft show`, `/weft hide`).
- **Exclusions** (root-relative patterns such as `**/secrets/**`).
- **Terminal** switch (on by default; Windows only) and **approvals** for phone-started
  sessions (`allow-all` or `default`).

CLI shortcuts: `weft add-project <name> <path> [--default]` adds a folder with Start,
`weft remove-project <name>`, `weft list-projects`, `weft set-default <name>`,
`weft set-permission <default|allow-all>`, `weft show-permission`.

## Command list

```
weft                                   # Control Center (same as weft ui)
weft start [--no-autostart] [--new-device] [--foreground]
weft stop
weft status
weft signin [--github] [--device-code]
weft pair
weft doctor
weft ui [--browser|status|stop|shortcut]
weft terminal attach                   # internal: Station's laptop terminal window
weft add-project <name> <path> [--default]
weft remove-project <name>
weft list-projects
weft set-default <name>
weft set-transport <supabase|devtunnel|clear>
weft show-transport
weft set-name <name>
weft show-name
weft set-permission <default|allow-all>
weft show-permission
weft set-logging <on|off>
weft show-logging
weft logs
weft rotate-pairing
weft version
weft update [--check]
weft install [--from <dir>] [--skill <file>]
weft clean-install [--yes]
weft help
```

- **`weft start --new-device`** (alias `--rotate-pairing`) — replace the trusted phone:
  Station stops, gets a new identity, starts and shows a fresh QR. Use it for a different
  phone, after clearing the phone app's storage, or when the tunnel was replaced.
- **`weft rotate-pairing`** — replace the stored identity only; restart Station afterwards.
- **`weft signin`** — renew the Dev Tunnels sign-in (`devtunnel user login`; `--github` for a
  GitHub account, `--device-code` for a code flow). Station reconnects within seconds.
- **`weft doctor`** — checks Copilot CLI, extension loading, Station autostart, a leftover
  0.2 relay task, the transport and the Dev Tunnels sign-in.
- **`weft set-transport`** — writes the transport pointer in `~/.weft/weft.config.json` and
  restarts a running Station. Supabase URL and anon key live in `~/.weft/supabase.json`,
  seeded by the installer (edit it to use your own project). There is no env var or `.env`.
  After a transport change, pair the phone again (`weft start --new-device` if one is
  already paired).
- **`weft set-name`** — the laptop name the phone shows; reaches the phone after Station
  restarts.
- **`weft update`** — installs the current release, restarts Station on it, and asks open
  sessions to reload Weft once idle. It never touches `~/.weft`.

## Control Center

Bare `weft` opens Control Center in an Edge/Chrome/Chromium app window (`weft ui --browser`
for a normal tab). Pages: **Overview** (Station, connection, phone, sessions; Start,
Restart, Stop), **Sessions** (show/hide each session, start one, reload Weft in open
sessions), **Phone access**, **Pairing** (QR, copy code, Replace paired phone),
**Settings** (device name, transport, diagnostics) and **Diagnostics** (phone traffic,
local events, version, release check). Opening it does not start Station; closing it does
not stop anything.

## Status names

| Status | Meaning | Action |
|---|---|---|
| `online` | The phone can reach the laptop | — |
| `starting` | Transport coming up | — |
| `waiting-network` | No internet | Wait; Station resumes by itself |
| `tunnel-repairing` | Restarting the tunnel host | Wait |
| `auth-required` | Dev Tunnels sign-in expired | `weft signin` |
| `needs-new-qr` | The tunnel was recreated with a new URL | `weft start --new-device`, scan the QR |
| `relay-unavailable` | Supabase unreachable; retrying | Wait; check the network |

## Transports

| Transport | Setup | Notes |
|---|---|---|
| `supabase` | `weft set-transport supabase` (uses `~/.weft/supabase.json`) | Hosted by default; nothing local to run |
| `devtunnel` | `weft set-transport devtunnel`, then `weft start` | Station hosts the relay and runs `devtunnel host` itself; needs the `devtunnel` CLI and a Microsoft or GitHub sign-in |

With Dev Tunnel, Station reuses the tunnel saved in `~/.weft/devtunnel.json`, so restarts
keep the same URL. It rechecks after sleep and network changes and restarts the host when
the public URL stops answering while the internet works. There is no `weft devtunnel`
command any more.

## Shared terminal

The shared terminal requires Windows 10 build 18309 or newer (including Windows 11) and an
interactive desktop. With Station running, choose **Open terminal** on the phone's device
page; Station creates one shell and a visible laptop window, or reconnects to it. The
default Start folder is the initial directory, not a sandbox. Turn it off under Phone
access (applies immediately). Terminal input and output are not written to diagnostic
logs; the shell's own history can still persist data. See
[terminal operation and boundaries](https://aasis21.github.io/weft/#open-terminal).

## Troubleshooting

- **"Weft: no transport configured"** — run `weft set-transport supabase` or
  `weft set-transport devtunnel`, then `weft start`.
- **"Supabase credentials were not found"** — re-run the installer to seed
  `~/.weft/supabase.json`, or write `{"url": "...", "anonKey": "..."}` there.
- **`/weft status` says Station is not running** — run `weft start`. Sessions connect by
  themselves once it runs.
- **A session is missing on the phone** — it is outside your shared folders or hidden.
  Run `/weft show` in it, or add its folder under Phone access.
- **Sign-in required** — `weft signin`.
- **Phone launches never connect** — run `weft doctor`. Station reports a known cause
  (for example, Copilot loaded no extensions) after 30 seconds.
- **New phone or cleared app storage** — `weft start --new-device`, then scan.
- **`weft` command not found after install** — open a new terminal (PATH changes apply to
  new shells only).
