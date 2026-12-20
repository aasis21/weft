## ADDED Requirements

### Requirement: Sessions connect to Station over an authenticated local pipe
Every Copilot session with Weft loaded SHALL connect to Station over a local pipe
(`\\.\pipe\weft-station-<hash>` on Windows, `~/.weft/station.sock` elsewhere) and SHALL NOT
open a network connection itself. The first frame SHALL carry the secret from
`~/.weft/station.secret`, which Station creates and restricts to the current user.

#### Scenario: Valid session
- **WHEN** a session sends `hello` with the correct secret and a valid session id
- **THEN** Station answers `welcome{phoneConnected, visible}` and lists the session

#### Scenario: Wrong or missing secret
- **WHEN** a connection's first frame lacks the correct secret, is invalid, exceeds 1 MiB, or does not arrive within 5 s
- **THEN** Station closes the connection

#### Scenario: Station starts after the session
- **WHEN** a session starts while Station is not running
- **THEN** the session keeps redialing (0.5 s doubling to 5 s) and connects once Station is up

#### Scenario: Session ends
- **WHEN** a session's pipe closes without `bye`
- **THEN** Station removes the session and tells the phone that it ended

#### Scenario: Local tools
- **WHEN** the CLI or Control Center sends a `control` frame with the secret
- **THEN** Station answers one `result` and closes the connection

### Requirement: One encrypted phone channel per laptop
Station SHALL pair with one trusted phone key and carry all sessions on one SecureChannel
with a `station` topic and a `session` topic (protocol v4). There SHALL be no per-session
pairing, QR or takeover.

#### Scenario: Pair once
- **WHEN** no phone is trusted
- **THEN** `weft start`, `weft pair` and Control Center show Station's QR
- **AND** after a phone pairs, it reconnects later without a new scan

#### Scenario: Replace the phone
- **WHEN** the user runs `weft start --new-device` or chooses Replace paired phone
- **THEN** Station gets a new identity, the old phone can no longer connect, and a new QR is shown

#### Scenario: Reconnect
- **WHEN** the phone connects and sends `hello`
- **THEN** Station answers with a `snapshot` of visible sessions, folders, status and capabilities before any `session` frame

#### Scenario: Upgrade from 0.2
- **WHEN** a laptop or phone is upgraded from 0.2.x
- **THEN** the user pairs once more; 0.2.x peers are not supported

### Requirement: Quiet when no phone is connected
When no phone is connected, no session SHALL send phone traffic. Each session SHALL keep
capturing its catch-up events to its on-disk stream store.

#### Scenario: Phone away
- **WHEN** the phone's transport disconnects or Station receives no phone frame for 6 minutes
- **THEN** Station tells every session the phone is not connected and sessions send nothing toward the phone

#### Scenario: Idle budget
- **WHEN** Station runs with 15 connected sessions and no phone
- **THEN** zero channel frames are sent and Station's memory over a bare Node.js process stays within the harness budget

#### Scenario: Catch-up
- **WHEN** the phone reconnects and opens a session
- **THEN** that session's missed events are served from its on-disk store

### Requirement: Heartbeat and lease
The phone SHALL send `ping` every 20 s in the foreground and 120 s in the background and
reconnect when `pong` does not arrive within 10 s. Every phone frame SHALL extend a 60-minute
lease; while it is expired Station SHALL check its transport less often.

#### Scenario: Lease expires
- **WHEN** no phone frame arrives for 60 minutes
- **THEN** Station's periodic transport check moves from 5 to 15 minutes until the next phone frame

### Requirement: Launches from the phone are tracked by token
Start and Resume from the phone SHALL launch Copilot with a one-time launch token in
`WEFT_LAUNCH_TOKEN` and report progress with `launch` frames.

#### Scenario: Session connects
- **WHEN** the launched session's `hello` carries the token
- **THEN** Station sends `launch{state: connected, sessionId}`

#### Scenario: Known failure
- **WHEN** no session presents the token within 30 s and Copilot's logs show a known cause
- **THEN** Station closes the console it opened and sends `launch{state: failed, reason, message}`

#### Scenario: Unknown failure
- **WHEN** no cause is found
- **THEN** Station sends `launch{state: timeout}` when the token expires after 2 minutes

#### Scenario: Session already running
- **WHEN** the phone resumes a session that is already connected and visible
- **THEN** Station answers `connected` without launching another process
