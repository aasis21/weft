# Advanced use

[Documentation handbook](https://aasis21.github.io/weft/#sessions) ·
[Projects](https://aasis21.github.io/weft/#projects) ·
[Command reference](https://aasis21.github.io/weft/#commands)

The default onboarding path is intentionally short:

1. Install Weft on the laptop.
2. Run `weft` to open the laptop Control Center.
3. Choose **Start Station** on **Overview**, then scan the QR on **Pairing** with the phone.

`weft ui` is the same entry point. Use `weft ui --browser` to open an ordinary browser
tab. For terminal-only operation, run `weft start` and `weft pair`; `weft help` prints
help without opening the dashboard. Opening Control Center does not start Station.

After the first `weft start`, Station starts by itself when you sign in to Windows (and,
best effort, macOS). You pair once; you do not run `weft start` as a routine step.

## Choose what the phone sees

Every Copilot session on the laptop, CLI or local Copilot app, connects to Station on its
own. The **phone access policy** decides which of them the phone sees and what it may do.
It is stored as `phoneAccess` in `~/.weft/weft.config.json`, enforced on the laptop, and
edited in Control Center → **Phone access**:

- **Folders.** A session working inside a listed folder is shown on the phone. Per folder,
  **Start** lets the phone start new Copilot sessions there and **Files** lets it browse
  files there. Sessions outside every folder are hidden.
- **Individual sessions.** **Shown** sessions appear even outside your folders; **Hidden**
  ones never appear.
- **Phone controls.** Whether the phone may open a terminal, and the approvals used for
  sessions started from the phone (**Allow all**, which uses your Copilot settings, or
  **Ask as usual**).
- **Never share these files.** Exclude patterns, relative to each shared folder.

Station applies a saved change immediately and sends the phone a fresh session list.
Hiding a session never stops Copilot.

Inside a Copilot session:

| Command | Effect |
| --- | --- |
| `/weft` or `/weft show` | Show this session on the phone (adds it to **Shown**). |
| `/weft hide` | Hide this session from the phone (adds it to **Hidden**). |
| `/weft status` | Whether Station is running, the phone is connected, and this session is visible. |

`/weft` no longer shows a QR or pairs a single session; pair once with Station instead.
These commands need Station running; otherwise they say so and change nothing.

Upgrading from 0.2 migrates the old settings once: registered projects
(`projects.json`) become folders with Start, file-sharing roots become folders with
Files, `files.exclude` becomes the exclude list, and the terminal and launch-permission
settings carry over.

## Use Weft in the GitHub Copilot app

Local Copilot app sessions load the same Weft extension and connect to Station like CLI
sessions. They appear on the phone when the policy shows them. There is no pairing canvas
or per-session QR any more. Resuming a saved session from the phone starts it in Copilot
CLI. Cloud and remote-host app sessions are not on this laptop and do not appear.

## Folders: Start and Files

A folder is an existing directory on the laptop, not a copy uploaded to the phone. The
CLI still calls folders with **Start** "projects":

- `weft add-project <name> <path> [--default]` adds the folder with Start on (or renames
  and updates an existing entry), quoting paths with spaces.
- `weft list-projects` shows folders with Start; `weft set-default <name>` picks the
  default for the phone's start picker.
- `weft remove-project <name>` removes the folder entry from phone access, including its
  Files setting. It does not touch the files.

The session menu's **Files** has two independent trees. **Current folder** expands
the session workspace one level at a time, fetching names only. **Agent-touched files**
groups files successfully read or written in this session, including exact permitted
paths outside the workspace. Its folders are virtual groupings, not permission to
browse external directories. Both trees use folder/file icons, indented child rows,
and branch guide lines; expanded folders show an open-folder icon. Tapping a file
in either tree or a Markdown file link fetches a
revision-labelled preview. Markdown, text/source, and self-contained HTML are supported;
HTML scripts, forms, and external assets are disabled. **Refresh** captures the latest
version; loaded content remains visible offline, but fetching more requires reconnection.
Changes compares session-touched workspace files against a pinned HEAD commit;
untracked files appear as New. No staging, reverting, or file editing is provided.

A shown session's own folder is browsable from the phone, unless it is a drive root or
your home folder, or an exclude pattern matches. Folders with **Files** on are browsable
from any shown session. Everything else stays private. Workspace reads also go through
Copilot's native approval pipeline and allowed-directory permissions. Older hosts without
directory permission/approval support do not advertise the feature. The experimental
`contentExclusion.checkPaths` API is not required or called. A prior read/write is
not permanent permission. Denied names and contents
are not sent. Each text file is capped at 2 MiB or
20,000 lines, HTML and patches at 1 MiB; transfers are bounded pages. Temporary
snapshots expire after five minutes and are not persisted by Weft. Preview requests,
contents, and patches are excluded from diagnostic logs.
Tracking is rebuilt from host history on reconnect/reload. Known file-tool successes
and committed native edits are tracked; arbitrary shell commands, MCP paths,
relative paths without authoritative working-directory metadata, and failed reads
are not inferred. Protected internal paths remain blocked. Outside-workspace files
have previews, not Git diffs. Lists are capped at 4,000 files, and Git checks only
policy-approved touched workspace paths. Workspace previews need not have been
touched; outside-workspace previews always require an exact session record.

Shared folders must be narrow, absolute, canonical local directories; Files cannot be
turned on for a drive root or the home folder. An exact Git repository root automatically
covers its registered worktrees after verifying their common repository identity;
subfolder grants do not expand to the whole repository. New and removed worktrees take
effect on the next request. Broken or mismatched worktree registrations do not block
other folders; they receive no grant, and local diagnostics record only the issue count.
Exclude patterns are root-relative in every checkout and support `/`, `*`, `?`, and
whole-segment `**`; exclusions always win, including across overlapping folders.
Read-only access, protected-file blocking, and symlink-escape prevention are fixed rules.
Invalid settings fail explicitly. A policy change made while a view is open makes the next
request fail with "Phone access settings changed"; retry to use the new policy.
These grants supplement Copilot's directory permissions and native approvals.
Repository/organization content-exclusion rules are not automatically imported; add
applicable restrictions to the exclude list and share only folders you are authorized
to share.

## Open a shared terminal

On a supported Windows laptop, **Open terminal** on the device page creates or reconnects
to one shell, also displayed in a visible laptop attach window. Terminal access is on by
default; turn off **Allow the phone to open a terminal** under Phone access (or set
`phoneAccess.terminal` to `false`) and Station stops offering it at once. Leaving the
phone page keeps the shell running; confirmed Close terminal ends it.
This is direct access under your local account, not a Copilot tool approval or a
workspace sandbox. See the [terminal guide](terminal.md) for controls, lifecycle,
privacy, and troubleshooting.

## Pairing

Station keeps its pairing identity and one trusted phone key in
`~/.weft/pairing-identity.json`, so the paired phone reconnects after restarts without a
new scan.

For a different phone, a new browser profile, or cleared phone storage, run
`weft start --new-device` (or **Replace paired phone** in Control Center). It replaces the
trusted phone and shows a fresh QR; the old phone can no longer reconnect. It does not
recover phone-local transcripts.

`weft rotate-pairing` replaces the stored identity without restarting Station; restart
Station afterwards so it stops using the old identity in memory. `weft start --new-device`
does both. See [pairing](pairing.md).

## Transports

Both transports carry end-to-end encrypted envelopes. The relay stores no session content
and cannot decrypt payloads, although infrastructure can observe connection metadata such
as timing, sizes, IP addresses, and channel identifiers.

| Transport | When to use it | Command |
|---|---|---|
| Configured Supabase relay (hosted by default) | Fastest setup; use the URL/key already saved by the installer. | `weft set-transport supabase` |
| Microsoft Dev Tunnel | You want the relay under your own Microsoft or GitHub account. | `weft set-transport devtunnel` |

With Dev Tunnel, Station hosts the relay and the tunnel itself and repairs them on its own;
there is no separate relay command. `weft signin` renews the Dev Tunnels sign-in when
Station reports **Sign-in required**.

`weft set-transport` restarts a running Station. Pair the phone again afterwards so it
uses the new connection (`weft start --new-device` when a phone is already paired).
Changing the transport choice does not overwrite saved Supabase connection details.
For a self-hosted Supabase project, RLS, and operator guidance, see
[`hosting.md`](hosting.md).

## Commands

| Command | What it does |
|---|---|
| `weft` / `weft ui [--browser]` | Open Control Center (app window, or a browser tab). |
| `weft ui status` / `weft ui stop` / `weft ui shortcut` | Check or stop the Control Center host; add a desktop shortcut (Windows). |
| `weft start` | Install Station as a per-user service that starts at sign-in, start it now, and print a pairing QR if no phone is paired. Replaces a Station from another version and removes the 0.2 relay task. |
| `weft start --no-autostart` | The same, without the sign-in trigger. |
| `weft start --new-device` | Replace the trusted phone and show a fresh QR (`--rotate-pairing` is an alias). |
| `weft start --foreground` | Run Station in this terminal (diagnostics; Ctrl+C stops it). |
| `weft stop` | Stop Station; it stays stopped, also across sign-in, until `weft start`. |
| `weft status` | Station status, transport, sessions, phone, lease, autostart and restarts. |
| `weft pair` | Show Station's pairing QR while no phone is paired. |
| `weft signin [--github] [--device-code]` | Sign in to Dev Tunnels and let Station reconnect. |
| `weft doctor` | Check Copilot, extension loading, Station autostart and the Dev Tunnels sign-in. |
| `weft add-project <name> <path> [--default]` | Add a folder with Start to phone access. |
| `weft remove-project <name>` | Remove a folder from phone access. |
| `weft list-projects` | List folders with Start and the default. |
| `weft set-default <name>` | Choose the default folder for starting sessions from the phone. |
| `weft set-name <name>` / `weft show-name` | Set or show this laptop's display name. |
| `weft set-permission <default\|allow-all>` / `weft show-permission` | Approvals for sessions started from the phone. |
| `weft set-transport <supabase\|devtunnel\|clear>` / `weft show-transport` | Select or show the transport. |
| `weft set-logging <on\|off>` / `weft show-logging` / `weft logs` | Local diagnostics. |
| `weft rotate-pairing` | Replace the stored pairing identity without restarting Station. |
| `weft update [--check]` | Check for, or install, the current hosted release without deleting local data. |
| `weft version` | Show the installed version. |
| `weft install [--from <dir>] [--skill <file>]` | Install code bundles from the release or a local build. |
| `weft clean-install [--yes]` | **Destructive:** delete installed code and `~/.weft/`, then reinstall. Prefer update or pairing recovery. |
| `weft terminal attach` | Internal: the laptop window of the shared terminal, opened by Station. |
| `weft help` | Show CLI usage. |
