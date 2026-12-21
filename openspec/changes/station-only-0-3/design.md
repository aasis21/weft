## Context

The design record is `docs/design/0.3.0-hld.md` (goals, decisions, reliability targets) and
`docs/design/0.3.0-lld.md` (modules, pipe and channel frames, tunnel state machine, policy,
launch flow, lease, tests), updated to match the code. `docs/resilience-design.md`
summarizes the operational behavior. This file records only the decisions that shaped the
specs.

## Decisions

- **Supervised CLI over the Dev Tunnels SDK.** The SDK spike worked but added 1.57 MB and
  several dependencies, still needed the CLI login for tokens, and would run untested
  reconnect paths inside Station's event loop. `devtunnel host` runs as Station's child
  behind an injectable host service (LLD section 6).
- **Keep the session payload vocabulary.** The phone already renders `messages.mjs`
  envelopes; protocol v4 replaces only the carrier (`station` and `session` topics), so each
  session keeps its watch levels and on-disk catch-up store instead of a new Station
  journal (LLD sections 4 and 7).
- **A connected pipe is liveness.** No registry files or process-identity proofs; the
  newest connection for a session id wins.
- **Policy on the laptop.** Station filters and refuses; file reads are checked in the
  session process against the same policy file. The phone cannot change it.
- **No backward compatibility.** One re-pair after upgrading from 0.2.x; the phone clears
  0.2 per-session storage.

## Risks

- A trusted phone gets no QR from `weft pair` or Control Center while still trusted, so
  `needs-new-qr` and transport changes require **Replace paired phone** / `weft pair --new-phone`.
- Any process running as the user can read the pipe secret.
- macOS autostart is best effort; Linux has none.
