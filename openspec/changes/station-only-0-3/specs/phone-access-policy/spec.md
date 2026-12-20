## ADDED Requirements

### Requirement: One phone access policy, enforced on the laptop
`phoneAccess` in `~/.weft/weft.config.json` SHALL decide which sessions, folders, files and
controls the phone may use. It SHALL be enforced by Station and the session process, never by
the phone.

#### Scenario: Session inside a shared folder
- **WHEN** a session's working folder is inside a listed folder and the session is not hidden
- **THEN** the session is listed to the phone and its messages are routed

#### Scenario: Session outside every folder
- **WHEN** a session's folder is outside every listed folder and the session is not pinned
- **THEN** the session is not sent to the phone and phone messages for it are refused with `denied`

#### Scenario: Show or hide from a session
- **WHEN** the user runs `/weft show` or `/weft hide` in a session
- **THEN** the session id is added to `pinned` or `hidden` and Station applies it immediately

#### Scenario: Start outside an allowed folder
- **WHEN** the phone asks to start Copilot in a folder without Start
- **THEN** Station refuses with `denied` (`folder-not-allowed` or `start-not-allowed`)

#### Scenario: Resume a hidden session
- **WHEN** the phone asks to resume a saved session the policy hides
- **THEN** Station refuses with `denied` (`session-hidden`)

#### Scenario: Terminal off
- **WHEN** `terminal` is false and the phone requests a terminal
- **THEN** Station refuses with `denied` (`terminal-disabled`) and does not advertise the capability

#### Scenario: Files
- **WHEN** the phone reads a file through a shown session
- **THEN** it is allowed only inside a folder with Files or that session's own folder (not a drive root or home folder), and never when an exclude pattern matches

#### Scenario: Live edits
- **WHEN** the policy is saved from Control Center, the CLI or a session
- **THEN** Station applies it without a restart and sends the phone a new snapshot

### Requirement: One-time migration from 0.2 settings
On the first load without `phoneAccess`, Weft SHALL migrate the 0.2 settings and remove them.

#### Scenario: Migration
- **WHEN** `projects.json`, `files.*`, `terminal.enabled` or `launch.defaultPermissionMode` exist
- **THEN** projects become folders with Start, enabled file roots become folders with Files (merged by path), `files.exclude` becomes `exclude`, and the terminal and launch settings carry over
- **AND** the old keys and `projects.json` are removed
