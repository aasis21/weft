# Advanced: hosting & self-hosting

[Documentation handbook: transports and hosting](https://aasis21.github.io/weft/#transports)

Weft supports Supabase Realtime Broadcast and a relay that Station hosts itself behind a
Microsoft Dev Tunnel. Both carry encrypted traffic between the paired endpoints.
The **code** is open source (Apache-2.0); operating a **relay** is a separate concern.

Most users do not need this guide. Install Weft, run `weft start`, and scan the QR to
use the configured hosted relay. Continue here only to operate or select a relay.

## Control plane and session traffic

Station is the laptop's one Weft process and the only one that talks to the network. It
holds the single end-to-end encrypted channel to the paired phone over the selected
transport. Every Copilot session (CLI or local Copilot app) dials Station over a local
pipe (`\\.\pipe\weft-station-<hash>` on Windows, `~/.weft/station.sock` elsewhere),
authenticated with the user-only secret `~/.weft/station.secret`. A session never opens a
relay connection itself; the pipe never leaves the laptop.

Station multiplexes all sessions on the one channel and applies the phone access policy
before anything is sent. While no phone is connected, sessions send nothing over the pipe
toward the phone. Peers on an older protocol cannot connect; 0.3.0 requires pairing again
after upgrading from 0.2.x.

With Dev Tunnel, Station runs the relay itself (an in-process WebSocket hub on
`127.0.0.1`) and supervises `devtunnel host`, which forwards the public tunnel URL to it.
There is no separate relay process or task. With Supabase, Station joins one private
Realtime channel.

## Two separate things

- **The code license** (Apache-2.0) governs the source: anyone may use, modify, and
  redistribute it. It does **not** grant access to any particular hosted relay.
- **A relay instance** is a Supabase project that someone operates. Access to *that*
  instance is governed by its keys, RLS policies, rate limits, and acceptable-use terms
  — not by the code license.

So you can fork Weft and run your own relay freely, but using *someone else's* relay
requires *their* permission. Open code ≠ a seat on someone's infrastructure bill.

## Option A — use the hosted Supabase relay

The installer configures the hosted relay, and the phone reads its connection
details from the pairing QR. No Weft account is needed. The operator may rate-limit
or revoke abusive clients. The
relay only ever carries ciphertext and stores no session content (see
[`security.md`](./security.md)); the operator does not hold the endpoint keys needed to
decrypt your session. The infrastructure provider may process ordinary connection
metadata and operational logs. Use is subject to [`../TERMS.md`](../TERMS.md) and
[`../PRIVACY.md`](../PRIVACY.md).

## Option B — operate your own Supabase project

You need a Supabase project with Realtime enabled and quotas appropriate to your usage.

1. Create a Supabase project.
2. Enable Realtime; add RLS policies on `realtime.messages` that gate `private:weft:*`
   broadcast channels (see [`setup.md`](./setup.md)).
3. Set rate limits / quotas appropriate to your usage.
4. Point the extension at your project (mobile takes no config — it reads the URL + anon key
   from whatever pairing QR the extension stamps). The `weft` CLI has no keys-on-the-command-line
   option; instead, supply your project's creds at install time or write them to disk directly:
   - installer (PowerShell): `... -SupabaseUrl <your-url> -SupabaseKey <your-anon-key>`
   - installer (bash): `WEFT_SUPABASE_URL=<your-url> WEFT_SUPABASE_ANON_KEY=<your-anon-key> ...`
   - or edit `~/.weft/supabase.json` (`{"url": "...", "anonKey": "..."}`) and run `weft set-transport supabase`

Use only the client-safe anon/publishable key, never a service-role key: the phone
receives this configuration in the QR. `weft set-transport` restarts a running Station.
Then give the paired phone the new address: run `weft pair` (or open Control Center →
Pairing) and scan the QR with that phone. It keeps its pairing; only the address changes.

Because every payload is end-to-end encrypted, the relay (yours or anyone's) is
untrusted infrastructure: it routes ciphertext and stores no session content. Depending
on the provider and your configuration, operational logs may include timing, IP
addresses, and channel identifiers.

## Configuring the extension's transport

Unlike the mobile build (which takes no env config at all — the relay URL + anon key travel
in the pairing QR the phone scans), Station has **no env var / `.env`**
for this either — it is configured via two small files in `~/.weft/`:

- `~/.weft/weft.config.json` — the transport **pointer** (`{"transport": {"kind":
  "supabase"}}` or `"devtunnel"`), written by `weft set-transport`.
- `~/.weft/supabase.json` — the Supabase URL + anon key (`{"url": "...", "anonKey":
  "..."}`), seeded by the installer — with the hosted defaults, or with your own project's
  creds if you pass `-SupabaseUrl`/`-SupabaseKey` (PowerShell) or `WEFT_SUPABASE_URL`/
  `WEFT_SUPABASE_ANON_KEY` (bash). Edit this file directly to repoint at another project.

Keeping them separate means `weft set-transport supabase` never takes keys — it just flips the
pointer back after you've experimented with devtunnel, and your Supabase creds are still on
disk from the last install (the installer seeds them regardless of which transport you picked),
so you never have to re-type them. Both files are read from nowhere else, so
reinstalling/rebuilding the extension can never silently reset or shadow your chosen
transport — only `weft set-transport` (or the installer, on first run / when you explicitly
pass `-Transport` / `-SupabaseUrl` / `-SupabaseKey`) ever writes them.

> **Dev Tunnel is hosted by Station.** With `weft set-transport devtunnel`, `weft start`
> checks the `devtunnel` CLI and signs you in when needed (`devtunnel user login`). Station
> then creates or reuses a persistent tunnel (saved in `~/.weft/devtunnel.json` so the URL
> survives restarts), allows anonymous connect on it, and runs `devtunnel host` as its own
> child. It restarts the host when it exits or when the public URL stops answering while the
> internet is up, and reports `auth-required` when the sign-in expires (`weft signin` fixes
> it). See [`resilience-design.md`](./resilience-design.md).

## Option C — use Microsoft Dev Tunnel

Install the `devtunnel` CLI, select `weft set-transport devtunnel`, and run
`weft start`. Station hosts the tunnel under your Microsoft (or, with
`weft signin --github`, GitHub) account; no cloud project is needed. `weft status` shows the
public URL and state. When Station reports `auth-required`, run `weft signin`. If the tunnel
had to be recreated (`needs-new-qr`), run `weft pair` (or open Control Center → Pairing) and scan the QR with the paired phone; it keeps its pairing and reconnects on the new address. See the
[Dev Tunnel section of the setup guide](./setup.md#pairing-with-the-devtunnel-transport).

## Operating a public instance

If you run a relay for others, protect it operationally — none of this is the code
license's job:

- **RLS** on `realtime.messages` to gate the `private:weft:*` namespace. The current
  policy is namespace-level, not per-user or per-channel authorization.
- **Rate limits / quotas** to cap abuse of your Supabase bill.
- **Acceptable-use terms** ([`../TERMS.md`](../TERMS.md)) and the right to revoke.
- Keep real project keys out of the repo — the `anon` key is public-by-design; RLS is
  the real guard. `.env*` is gitignored.
