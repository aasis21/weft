# Advanced use

[Documentation handbook](https://aasis21.github.io/weft/#sessions) ·
[Phone access](https://aasis21.github.io/weft/#projects) ·
[Command reference](https://aasis21.github.io/weft/#commands)

The default onboarding path is intentionally short:

1. Install Weft on the laptop.
2. Run `weft` to open the laptop Control Center.
3. Choose **Start Station** on **Overview**, then scan the QR on **Pairing** with the phone.

`weft ui` is the same entry point. Use `weft ui --browser` to open an ordinary browser
tab. For terminal-only operation, run `weft on`; it prints the QR. `weft help` prints
help without opening the dashboard. Opening Control Center does not start Station.

After the first `weft on`, Station starts by itself when you sign in to Windows (and,
best effort, macOS). You pair once; you do not run `weft on` as a routine step.

## Choose what the phone sees

Every Copilot session on the laptop, CLI or local Copilot app, connects to Station on its
own. The **phone access policy** decides which of them the phone sees and what it may do.
It is stored as `phoneAccess` in `~/.weft/weft.config.json`, enforced on the laptop, and
edited in Control Center → **Phone access** or with `weft access`:

- **Folders.** A session working inside a listed folder is shown on the phone. Per folder,
  **Start** lets the phone start new Copilot sessions there and **Files** lets it browse
  files there. Sessions outside every folder are hidden.
- **Individual sessions.** **Shown** sessions appear even outside your folders; **Hidden**
  ones never appear.
- **Phone controls.** Whether the phone may open a terminal, and the approvals used for
  sessions started from the phone (**Allow all**, which uses your Copilot settings, or
  **Ask as usual**; `ask` in `weft access permission`).
- **Never share these files.** Exclude patterns, relative to each shared folder.

Station applies a saved change immediately and sends the phone a fresh session list.
Hiding a session never stops Copilot.

The policy decides which sessions the phone **can** open. The phone's sessions drawer holds
only the ones you open there: start a session or resume one from the laptop's page on the
phone. A session started at the laptop is listed on that page (a green dot means it is
running) and joins the drawer when you tap it.

Inside a Copilot session:

| Command | Effect |
| --- | --- |
| `/weft` or `/weft status` | Whether Station is running, the phone is connected, and this session is visible. |
| `/weft show` | Show this session on the phone (adds it to **Shown**). |
| `/weft hide` | Hide this session from the phone (adds it to **Hidden**). |

`/weft` no longer shows a QR or pairs a single session; pair once with Station instead.
`/weft show` and `/weft hide` need Station running; otherwise they say so and change nothing.

Upgrading from 0.2 migrates the old settings once: registered projects
(`projects.json`) become folders with Start, file-sharing roots become folders with
Files, `files.exclude` becomes the exclude list, and the terminal and launch-permission
settings carry over. Updating from 0.3.2 or earlier renames the stored launch permission
`default` to `ask`; `weft update` does it, and so does Station's next start.

## Use Weft in the GitHub Copilot app

Local Copilot app sessions load the same Weft extension and connect to Station like CLI
sessions. The phone can open them from the laptop's page when the policy shows them. There is no pairing canvas
or per-session QR any more. Resuming a saved session from the phone starts it in Copilot
CLI. Cloud and remote-host app sessions are not on this laptop and do not appear.

## Folders: Start and Files

A folder is an existing directory on the laptop, not a copy uploaded to the phone:

- `weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]` shares the
  folder with Start and Files on, named after its last path segment unless `--name` says
  otherwise. Adding the same path again updates its entry. Quote paths with spaces.
- `weft access` lists the folders and the rest of the policy; `weft access default <folder>`
  picks the default for the phone's start picker, by name or path.
- `weft access remove <folder>` removes the folder entry from phone access, including its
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
default; run `weft access terminal off` or turn off **Allow the phone to open a terminal**
under Phone access, and Station stops offering it at once. Leaving the
phone page keeps the shell running; confirmed Close terminal ends it.
This is direct access under your local account, not a Copilot tool approval or a
workspace sandbox. See the [terminal guide](terminal.md) for controls, lifecycle,
privacy, and troubleshooting.

## Pairing

Station keeps its pairing identity and one trusted phone key in
`~/.weft/pairing-identity.json`, so the paired phone reconnects after restarts without a
new scan.

For a different phone, a new browser profile, or cleared phone storage, run
`weft pair --new-phone` (or **Replace paired phone** in Control Center). It stops Station,
replaces the laptop identity and the trusted phone, starts Station again and shows the new
QR; the old phone can no longer reconnect. It does not recover phone-local transcripts.
See [pairing](pairing.md).

## Connection

Both connections carry end-to-end encrypted envelopes. The relay stores no session content
and cannot decrypt payloads, although infrastructure can observe connection metadata such
as timing, sizes, IP addresses, and channel identifiers.

| Connection | When to use it | Command |
|---|---|---|
| Configured Supabase relay (hosted by default) | Fastest setup; use the URL/key already saved by the installer. | `weft connection supabase` |
| Microsoft Dev Tunnel | You want the relay under your own Microsoft or GitHub account. | `weft connection devtunnel` |

With Dev Tunnel, Station hosts the relay and the tunnel itself and repairs them on its own;
there is no separate relay command. `weft signin` renews the Dev Tunnels sign-in when
Station reports **Sign-in required**.

`weft connection <devtunnel|supabase>` restarts a running Station. Then run `weft pair` and
scan its QR with the paired phone so it uses the new address; it keeps its pairing.
Changing the connection does not overwrite saved Supabase connection details.
`weft connection` shows the current one.
For a self-hosted Supabase project, RLS, and operator guidance, see
[`hosting.md`](hosting.md).

## Commands

`weft help` prints the same list.

| Command | What it does |
|---|---|
| `weft` / `weft ui [--browser]` | Open Control Center (app window, or a browser tab). |
| `weft ui status` / `weft ui stop` / `weft ui shortcut` | Check or stop the Control Center host; add a desktop shortcut (Windows). |
| **Station** | |
| `weft on` | Turn Station on: register it as a per-user service that starts at sign-in (plus a 5-minute self-start), start or replace the running Station, and print a pairing QR when one is needed. Replaces a Station from another version and removes the 0.2 relay task. |
| `weft off` | Turn Station off; it stays off, also across sign-in, until `weft on`. |
| `weft restart` | Restart Station now, keeping its autostart. |
| `weft run` | Run Station in this terminal for debugging (Ctrl+C stops it); refuses while it runs in the background. |
| `weft status` | Station status, connection, sessions, phone, autostart and restarts. |
| `weft doctor` | Check Copilot, extension loading, Station autostart and the Dev Tunnels sign-in. |
| `weft signin [--github] [--device-code]` | Sign in to Dev Tunnels and let Station reconnect. |
| **Phone** | |
| `weft pair` | Show the pairing QR: for a first phone, or the new address for the paired phone. |
| `weft pair --new-phone` | Pair a different phone: new laptop identity, Station restarted, then the new QR. |
| `weft name [<name>]` | Show this laptop's name, or set it and restart a running Station so the phone sees it. |
| **Phone access** | |
| `weft access` | Show the policy: folders, terminal, permission, shown and hidden sessions, excludes. |
| `weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]` | Share an existing folder; the name defaults to the folder's own name, Start and Files are on. |
| `weft access remove <folder>` | Remove a folder (by name or path) from phone access. It does not touch the files. |
| `weft access default <folder>` | Choose the default folder for starting sessions from the phone. |
| `weft access terminal <on\|off>` | Allow or refuse the phone's shared terminal. |
| `weft access permission <ask\|allow-all>` | Approvals for sessions started from the phone. |
| **Connection** | |
| `weft connection` | Show the relay, its public URL and where it is configured. |
| `weft connection <devtunnel\|supabase>` | Switch the relay and restart a running Station; then run `weft pair`. |
| **Logs** | |
| `weft logs` | Whether local diagnostics are on, and the latest sanitized entries. |
| `weft logs <on\|off>` | Turn local diagnostics on or off. |
| **Install** | |
| `weft update [--check]` | Check for, or install, the current hosted release; restarts a running Station, migrates settings and reloads open sessions without deleting local data. |
| `weft reset [--yes]` | **Destructive:** delete pairing, all settings in `~/.weft/` and installed code, then reinstall. Prefer update or `weft pair --new-phone`. |
| `weft version` | Show the installed version. |
| `weft help` | Show CLI usage. |
