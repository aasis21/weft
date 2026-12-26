---
name: weft-how-to-use
description: Pair a phone with Weft Station to follow and control GitHub Copilot CLI or local Copilot app sessions. Turn Station on, check and repair it, show the pairing QR, choose which sessions and folders the phone sees, switch the Supabase or Dev Tunnel connection, and troubleshoot. Use for "pair my phone", "show the Weft QR", "is Weft running", "show this session on my phone", "hide this session", "share a folder with my phone", "switch the Weft connection", "weft signin", or troubleshooting `weft` and `/weft`.
---

# Weft — your Copilot sessions on your phone

Weft lets the phone PWA follow and control GitHub Copilot CLI or local Copilot app
sessions: prompts, tool activity, approvals, and a live transcript. It has two parts:

- **Station**, the laptop's one background process, run by the `weft` CLI. It holds the one
  encrypted connection to the paired phone and hosts the connection (relay).
- The **session extension**, loaded by every Copilot session. It connects to Station over a
  local pipe by itself; there is nothing to start per session.

The phone pairs **once** with Station. There is no per-session QR or `/weft` pairing.

## Set up and pair

```
weft on           # Station starts now and at every sign-in; prints the QR when one is needed
weft pair         # show the QR again
weft status       # Station state, connection, sessions, phone, autostart
```

Or run `weft` to open Control Center and use **Overview → Start Station** and **Pairing**.
Scan the QR with the phone camera (it is a `https://useweft.netlify.app/pair#…` link) or in
the app. Never copy pairing codes into files, logs or an agent response.

After `weft on`, Station starts by itself at sign-in (Windows Task Scheduler; macOS
LaunchAgent, best effort; Linux has no autostart) and restarts after crashes or hangs. The
paired phone reconnects by itself. `weft off` turns Station off until the next `weft on`;
`weft restart` restarts it.

Upgrading from 0.2.x: update the phone too, restart open Copilot sessions and pair once
more. `weft on` removes the old relay task and migrates projects and file sharing into
phone access. `weft update` migrates settings that a release renames by itself.

## Inside a Copilot session — `/weft`

- `/weft` or `/weft status` — whether Station runs, the phone is connected and this session is visible.
- `/weft show` — show this session on the phone (pins it in phone access).
- `/weft hide` — hide this session from the phone.

`/weft show` and `/weft hide` need Station running; otherwise they say so and change nothing.

## What the phone sees: phone access

`phoneAccess` in `~/.weft/weft.config.json`, edited with `weft access` or in Control Center →
**Phone access**, and enforced on the laptop:

- **Folders.** Sessions working inside a folder are shown. Per folder, **Start** lets the
  phone start Copilot there; **Files** lets it browse files there. Sessions outside every
  folder are hidden. A shown session's own folder is browsable unless excluded.
- **Shown / Hidden** session lists (`/weft show`, `/weft hide`).
- **Exclusions** (root-relative patterns such as `**/secrets/**`).
- **Terminal** switch (on by default; Windows only) and **approvals** for phone-started
  sessions (`allow-all` or `ask`).

```
weft access                                   # show the whole policy
weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]
weft access remove <folder>                   # by name or path; never touches the files
weft access default <folder>
weft access terminal <on|off>
weft access permission <ask|allow-all>
```

`weft access add` needs an existing folder; its name defaults to the folder's own name, and
Start and Files are on unless turned off. Adding the same path again updates its entry.

## Command list

Same grouping as `weft help`:

```
weft                                   # Control Center (same as weft ui)

Station
  weft on | off | restart | run | status | doctor
  weft signin [--github] [--device-code]
Phone
  weft pair [--new-phone]
  weft name [<name>]
Phone access
  weft access [add|remove|default|terminal|permission …]
Connection
  weft connection [devtunnel|supabase]
Logs
  weft logs [on|off]
Install
  weft update [--check]
  weft reset [--yes]
  weft ui [--browser|status|stop|shortcut]
  weft version
  weft help
```

- **`weft run`** — run Station in this terminal for debugging (Ctrl+C stops it); it refuses
  while Station runs in the background (`weft off` first).
- **`weft pair --new-phone`** — pair a different phone: Station stops, gets a new identity,
  starts and shows a fresh QR. The current phone loses access. Use it for a different phone,
  after clearing the phone app's storage, or when the QR or phone may be exposed.
- **`weft signin`** — renew the Dev Tunnels sign-in (`devtunnel user login`; `--github` for a
  GitHub account, `--device-code` for a code flow). Station reconnects within seconds.
- **`weft doctor`** — checks Copilot CLI, extension loading, Station autostart, a leftover
  0.2 relay task, the connection and the Dev Tunnels sign-in.
- **`weft connection <devtunnel|supabase>`** — writes the connection pointer in
  `~/.weft/weft.config.json` and restarts a running Station. Supabase URL and anon key live in
  `~/.weft/supabase.json`, seeded by the installer (edit it to use your own project). There is
  no env var or `.env`. Afterwards run `weft pair` and scan the QR with the paired phone; it
  keeps its pairing.
- **`weft name <name>`** — the laptop name the phone shows; restarts a running Station so the
  phone sees it.
- **`weft logs [on|off]`** — show recent sanitized local diagnostics and whether they are on,
  or turn them on or off.
- **`weft update`** — installs the current release, restarts a running Station on it,
  migrates renamed settings and asks open sessions to reload Weft once idle. Pairing and
  settings are kept.
- **`weft reset`** — deletes the pairing, all settings in `~/.weft` and the installed code,
  then reinstalls. Not for routine updates.

## Control Center

Bare `weft` opens Control Center in an Edge/Chrome/Chromium app window (`weft ui --browser`
for a normal tab). Pages: **Overview** (Station, connection, phone, sessions; Start,
Restart, Stop), **Sessions** (show/hide each session, start one, reload Weft in open
sessions), **Phone access**, **Pairing** (QR, copy code, Replace paired phone),
**Settings** (device name, connection, diagnostics) and **Diagnostics** (phone traffic,
local events, version, release check). Opening it does not start Station; closing it does
not stop anything.

## Status names

| Status | Meaning | Action |
|---|---|---|
| `online` | The phone can reach the laptop | — |
| `starting` | Connection coming up | — |
| `waiting-network` | No internet | Wait; Station resumes by itself |
| `tunnel-repairing` | Restarting the tunnel host | Wait |
| `auth-required` | Dev Tunnels sign-in expired | `weft signin` |
| `needs-new-qr` | The tunnel was recreated with a new URL | `weft pair`, scan the QR with the paired phone |
| `relay-unavailable` | Supabase unreachable; retrying | Wait; check the network |

## Connections

| Connection | Setup | Notes |
|---|---|---|
| `supabase` | `weft connection supabase` (uses `~/.weft/supabase.json`) | Hosted by default; nothing local to run |
| `devtunnel` | `weft connection devtunnel`, then `weft on` | Station hosts the relay and runs `devtunnel host` itself; needs the `devtunnel` CLI and a Microsoft or GitHub sign-in |

With Dev Tunnel, Station reuses the tunnel saved in `~/.weft/devtunnel.json`, so restarts
keep the same URL. It rechecks after sleep and network changes and restarts the host when
the public URL stops answering while the internet works. There is no `weft devtunnel`
command any more.

## Shared terminal

The shared terminal requires Windows 10 build 18309 or newer (including Windows 11) and an
interactive desktop. With Station running, choose **Open terminal** on the phone's device
page; Station creates one shell and a visible laptop window, or reconnects to it. The
default Start folder is the initial directory, not a sandbox. Turn it off with
`weft access terminal off` or under Phone access (applies immediately). Terminal input and output are not written to diagnostic
logs; the shell's own history can still persist data. See
[terminal operation and boundaries](https://aasis21.github.io/weft/#open-terminal).

## Troubleshooting

- **"Weft: no connection configured"** — run `weft connection supabase` or
  `weft connection devtunnel`, then `weft on`.
- **"Supabase credentials were not found"** — re-run the installer to seed
  `~/.weft/supabase.json`, or write `{"url": "...", "anonKey": "..."}` there.
- **`/weft` says Station is not running** — run `weft on`. Sessions connect by
  themselves once it runs.
- **A session is missing from the phone's drawer** — sessions join the drawer only when opened
  on the phone: tap it on the laptop's page to resume it. If it is not listed there, it is
  outside your shared folders or hidden. Run `/weft show` in it, or share its folder with
  `weft access add <path>`.
- **Sign-in required** — `weft signin`.
- **Phone launches never connect** — run `weft doctor`. Station reports a known cause
  (for example, Copilot loaded no extensions) after 30 seconds.
- **New phone or cleared app storage** — `weft pair --new-phone`, then scan.
- **`weft` command not found after install** — open a new terminal (PATH changes apply to
  new shells only).
