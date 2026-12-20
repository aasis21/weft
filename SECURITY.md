# Security policy

## Supported releases

Security fixes are provided for the latest published Weft release. Before reporting a
problem, run:

```sh
weft update --check
weft update
```

`weft update` restarts Station on the new version and asks open Copilot sessions to reload
Weft once idle; restart any session that still runs an older Weft. PWA users should close
and reopen the installed app so the browser can activate the current deployment.

## Report a vulnerability privately

Do not open a public issue for a vulnerability, exposed pairing payload, secret,
transcript, or other sensitive data. Use
[GitHub private vulnerability reporting](https://github.com/aasis21/weft/security/advisories/new)
and include:

- the affected Weft version and phone/browser platform;
- the transport in use (hosted Supabase, self-hosted Supabase, or dev tunnel);
- reproduction steps and the expected impact;
- logs or screenshots with secrets, pairing payloads, repository paths, and transcript
  content removed.

For non-sensitive bugs and support requests, follow [`SUPPORT.md`](SUPPORT.md).

## Security model

Relay infrastructure forwards end-to-end-encrypted envelopes and stores no session
content. Transcripts and pairing keys are intentionally stored locally on paired
devices to support history and reconnection. The full trust model, storage boundaries,
QR risks, and known residual risks are documented in
[`docs/security.md`](docs/security.md).

On the laptop (Weft 0.3):

- **One trusted phone.** Station keeps its key pair and exactly one trusted phone public
  key in `~/.weft/pairing-identity.json`. Every connection runs a fresh challenge that the
  phone must answer with that key. `weft start --new-device` replaces the trusted phone.
- **Local pipe secret.** Copilot sessions connect to Station over a local named pipe or
  Unix socket. The first frame must carry the random secret in `~/.weft/station.secret`,
  which Station restricts to the current user (`icacls` on Windows, mode 0600 elsewhere);
  anything else is disconnected. The pipe is not reachable from the network.
- **Policy enforced on the laptop.** What the phone may see and do (sessions, folders,
  files, terminal, launch approvals) is decided by `phoneAccess` in
  `~/.weft/weft.config.json` and enforced by Station and the session process, never by the
  phone. Requests outside it are refused.
