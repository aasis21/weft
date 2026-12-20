## ADDED Requirements

### Requirement: One Station process per user and Weft home
Station SHALL be the only Weft background process on the laptop and the only process that
connects to the relay. `weft start` SHALL install it as a per-user service and start it.

#### Scenario: Windows start
- **WHEN** the user runs `weft start` on Windows
- **THEN** one Task Scheduler task `Weft-station-<hash>` is registered with a sign-in trigger and started
- **AND** a 0.2 relay task `Weft-relay-<hash>` and its processes are removed

#### Scenario: No autostart
- **WHEN** the user runs `weft start --no-autostart`
- **THEN** the task is registered and started without a sign-in trigger

#### Scenario: Sign-in or reboot
- **WHEN** the user signs in to Windows after `weft start`
- **THEN** Station starts without any user action

#### Scenario: Explicit stop
- **WHEN** the user runs `weft stop`
- **THEN** Station stops and stays stopped, also across sign-in, until the next `weft start`

#### Scenario: macOS
- **WHEN** the user runs `weft start` on macOS
- **THEN** a LaunchAgent `dev.weft.station` runs Station at load unless `--no-autostart` was given

### Requirement: Station restarts after crashes and hangs
The supervisor SHALL restart Station after any exit except a requested stop, with jittered
backoff from 1 s to 30 s that resets after 60 s of healthy running. A stalled event loop SHALL
end the process so the supervisor restarts it.

#### Scenario: Crash
- **WHEN** Station exits unexpectedly
- **THEN** it is restarted after the backoff delay
- **AND** `weft status` shows the restart count, the meaning of the last exit code and, with diagnostics on, the last error

#### Scenario: Hang
- **WHEN** three consecutive 5 s watchdog ticks are each more than 15 s late, or one is more than 60 s late without a sleep/resume
- **THEN** Station logs the stall and exits with code 70

### Requirement: Self-healing Dev Tunnel
With the Dev Tunnel transport, Station SHALL host the relay in-process, supervise
`devtunnel host`, and repair the tunnel without the user whenever the internet is reachable.

#### Scenario: Stale tunnel host
- **WHEN** two public-tunnel probes in a row fail while the internet probe succeeds
- **THEN** Station restarts `devtunnel host` on the same tunnel id and URL
- **AND** reports `tunnel-repairing` until the public probe succeeds

#### Scenario: Sleep or network change
- **WHEN** the laptop resumes from sleep or its network addresses change
- **THEN** Station runs one coalesced check of internet, then tunnel

#### Scenario: No internet
- **WHEN** the internet probe fails
- **THEN** Station reports `waiting-network` and does not replace the tunnel

#### Scenario: Sign-in expired
- **WHEN** the Dev Tunnels sign-in has expired
- **THEN** Station reports `auth-required`
- **AND** after `weft signin` succeeds Station rechecks at once and reconnects

#### Scenario: Tunnel deleted
- **WHEN** the saved tunnel no longer exists or cannot be hosted by the current sign-in
- **THEN** Station creates a new persistent tunnel and reports `needs-new-qr` while its URL differs from the saved one

#### Scenario: Repeated repair failures
- **WHEN** three repairs fail in a row
- **THEN** Station backs off from 30 s to 5 minutes with jitter, cut short by wake, network change or sign-in

### Requirement: Named Station status
Station SHALL report one of `starting`, `online`, `waiting-network`, `tunnel-repairing`,
`auth-required`, `needs-new-qr`, `relay-unavailable` to the connected phone, `weft status`,
Control Center and `~/.weft/station-status.json`, and SHALL send the phone each change.

#### Scenario: Status file
- **WHEN** Station's status, sessions, phone presence or lease changes
- **THEN** `~/.weft/station-status.json` is rewritten without keys, tokens or session content
- **AND** it is deleted when Station stops

#### Scenario: Supabase unavailable
- **WHEN** the Supabase project or Realtime channel cannot be reached
- **THEN** Station reports `relay-unavailable` and keeps retrying
