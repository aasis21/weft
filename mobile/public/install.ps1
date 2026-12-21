<#
.SYNOPSIS
  One-line bootstrap installer for Weft (Windows / PowerShell).

.DESCRIPTION
  Downloads the prebuilt Weft Copilot CLI extension and every mandatory companion bundle
  declared by the hosted release manifest, including the standalone `weft` Device Station
  CLI, and drops them where `copilot` auto-discovers extensions
  (~/.copilot/extensions/weft — CODE only). Also installs a
  "how to use Weft" skill to ~/.copilot/skills/weft-how-to-use/SKILL.md, the same way the extension goes
  to ~/.copilot/extensions/weft, so the agent can answer usage questions directly. All user
  config (phone access, connection choice) lives separately in ~/.weft/weft.config.json, written via
  `weft connection` — there is NO env var / .env for this, so re-running this installer to
  update to a newer build never silently resets or shadows your chosen connection. Also
  registers a `weft` command on your PATH. No git clone or Node build is required — just
  Node.js 20 or newer.

  Designed to be run with:
    irm https://useweft.netlify.app/install.ps1 | iex

  With arguments (run-your-own-relay, or pick a transport up front):
    & ([scriptblock]::Create((irm https://useweft.netlify.app/install.ps1))) -Transport devtunnel
    & ([scriptblock]::Create((irm https://useweft.netlify.app/install.ps1))) -SupabaseUrl https://xxx.supabase.co -SupabaseKey sb_publishable_xxx

.PARAMETER InstallDir
  Where to install the extension + weft. Default: ~/.copilot/extensions/weft

.PARAMETER Transport
  Your default transport: "supabase" (hosted, zero-config — the default) or "devtunnel"
  (self-hosted local relay via Microsoft Dev Tunnels, no cloud account, needs the `devtunnel` CLI).
  If omitted: an existing ~/.weft/weft.config.json choice is left untouched (this installer only
  ever refreshes code, never your config); otherwise, if the session is interactive, you'll be
  asked to pick, or it defaults to supabase non-interactively.

.PARAMETER SupabaseUrl
  The relay Supabase URL. Written to ~/.weft/supabase.json (kept next to weft.config.json so the
  pointer and the creds have independent lifecycles). The baked default points at the hosted
  Weft relay; override this to point at your own Supabase project. Can also be changed later by
  editing ~/.weft/supabase.json (or re-running this installer with -SupabaseUrl/-SupabaseKey).

.PARAMETER SupabaseKey
  The relay publishable (anon) key. Written to ~/.weft/supabase.json alongside SupabaseUrl.
  Public by design — access is RLS-gated in Supabase, not by keeping this secret.

.PARAMETER DeviceName
  The name shown to your phone for this machine (DEVICES list in the app). If omitted: an
  existing ~/.weft/weft.config.json choice is left untouched; otherwise, if the session is
  interactive, you'll be prompted with your hostname as the default (just press Enter to keep
  it), or it defaults to the hostname non-interactively without writing anything (so it keeps
  following hostname changes until you explicitly set your own with `weft name`).

.PARAMETER Force
  Re-apply -Transport (or the default) even if a transport is already configured in
  ~/.weft/weft.config.json, overwriting it. Also re-applies -DeviceName (or re-prompts for one)
  even if a device name is already configured.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:USERPROFILE '.copilot\extensions\weft'),
    [ValidateSet('supabase', 'devtunnel', '')]
    [string]$Transport = '',
    [string]$SupabaseUrl = 'https://jqzohxjouzxzawqqlifv.supabase.co',
    [string]$SupabaseKey = 'sb_publishable_Rf_bymYhJk9fF2Op4xKT0w_eaWLiyCY',
    [string]$DeviceName = '',
    [switch]$Force,
    # The release origin to pull the prebuilt bundles from. Defaults to the hosted Weft site;
    # override (or set $env:WEFT_INSTALL_BASE) to point at a staging/local mirror when testing.
    [string]$Base = 'https://useweft.netlify.app'
)

$ErrorActionPreference = 'Stop'
$base = ($(if ($env:WEFT_INSTALL_BASE) { $env:WEFT_INSTALL_BASE } else { $Base })).TrimEnd('/')

$supportsColor = $Host.UI.SupportsVirtualTerminal -or $env:WT_SESSION
function Paint($text, $code) { if ($supportsColor) { "`e[${code}m$text`e[0m" } else { $text } }
function Bold($t)   { Paint $t '1' }
function Dim($t)    { Paint $t '2' }
function Cyan($t)   { Paint $t '36' }
function Green($t)  { Paint $t '32' }
function Yellow($t) { Paint $t '33' }

function Banner($title) {
    $bar = '─' * ($title.Length + 4)
    Write-Host ''
    Write-Host (Cyan "┌$bar┐")
    Write-Host "$(Cyan '│')  $(Bold $title)  $(Cyan '│')"
    Write-Host (Cyan "└$bar┘")
}
function StepHeader($n, $total, $msg) { Write-Host "`n$(Bold "[$n/$total]") $msg" }
function Ok($msg)   { Write-Host "   $(Green '✓') $msg" }
function Info($msg) { Write-Host "   $(Dim $msg)" }
function Warn($msg) { Write-Host "   $(Yellow '!') $msg" }

$TOTAL_STEPS = 6
Banner "WEFT INSTALLER"

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    throw 'Weft requires Node.js 20 or newer. Install it from https://nodejs.org/ and rerun this installer.'
}
$nodeVersion = (& node --version).TrimStart('v')
$nodeMajor = 0
if (-not [int]::TryParse(($nodeVersion -split '\.')[0], [ref]$nodeMajor) -or $nodeMajor -lt 20) {
    throw "Weft requires Node.js 20 or newer; found $nodeVersion. Upgrade Node.js and rerun this installer."
}

# ---------------------------------------------------------------------------------------------
# Step 1: pick a transport. An existing ~/.weft/weft.config.json choice always wins unless the
# caller explicitly passed -Transport or -Force — this installer only ever refreshes CODE under
# $InstallDir, never the user's config, so a plain re-run/upgrade can't silently reset it.
# ---------------------------------------------------------------------------------------------
StepHeader 1 $TOTAL_STEPS 'Choose your default transport'
$transportExplicit = $PSBoundParameters.ContainsKey('Transport') -and $Transport -ne ''
$weftHome = Join-Path $env:USERPROFILE '.weft'
$weftConfigPath = Join-Path $weftHome 'weft.config.json'
$existingTransportKind = $null
if (Test-Path $weftConfigPath) {
    try {
        $cfg = Get-Content $weftConfigPath -Raw | ConvertFrom-Json
        if ($cfg.transport -and $cfg.transport.kind -in @('supabase', 'devtunnel')) {
            $existingTransportKind = $cfg.transport.kind
        }
    } catch {
        # Unreadable/invalid — treat as unset, same as the extension's own loader does.
    }
}

$applyTransport = $true
$legacyEnvPaths = @((Join-Path $InstallDir '.env'), (Join-Path $weftHome '.env'))
if ($existingTransportKind -and -not $transportExplicit -and -not $Force) {
    $Transport = $existingTransportKind
    $applyTransport = $false
    Ok "Existing transport config found ($Transport) -> $weftConfigPath — left untouched."
    Info 'Pass -Transport <name> or -Force to change it.'
} else {
    if (-not $Transport) {
        $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
        if ($interactive) {
            Write-Host ''
            Write-Host "   $(Bold '1.') supabase   $(Dim '- hosted relay, zero config, works anywhere (default)')"
            Write-Host "   $(Bold '2.') devtunnel  $(Dim '- self-hosted local relay via Microsoft Dev Tunnels, no cloud account')"
            Write-Host ''
            $choice = Read-Host '   Pick 1 or 2 (Enter for 1/supabase)'
            $Transport = if ($choice.Trim() -eq '2') { 'devtunnel' } else { 'supabase' }
        } else {
            $Transport = 'supabase'
            Info 'Non-interactive session — defaulting to supabase (pass -Transport devtunnel to override).'
        }
    }
    Ok "Transport: $Transport"
}
if ($Transport -eq 'devtunnel') {
    $devtunnelOnPath = Get-Command devtunnel -ErrorAction SilentlyContinue
    if (-not $devtunnelOnPath) {
        Warn 'The `devtunnel` CLI was not found on PATH.'
        Info 'Install it with: winget install Microsoft.devtunnel'
        Info 'Then log in once with: devtunnel user login -g'
    } else {
        Info 'Found `devtunnel` on PATH — run `devtunnel user login -g` once if you have not already.'
    }
}

# ---------------------------------------------------------------------------------------------
# Step 2: fetch the code. Download JUST weft.mjs (the bootstrap), then hand off to its own
# `weft install` command — the single cross-platform implementation of code placement (the three
# bundles + the how-to-use skill + the weft.cmd shim, into ~/.copilot/extensions/weft and
# ~/.copilot/skills/weft-how-to-use). That same command backs the dev setup.ps1 and `weft update`,
# so the destination dirs / file list / shim logic live in exactly ONE place instead of being
# duplicated here. WEFT_INSTALL_BASE + WEFT_INSTALL_DIR point it at the same release + target dir
# this script uses (so a -Base mirror flows through to the bundle downloads too).
# ---------------------------------------------------------------------------------------------
StepHeader 2 $TOTAL_STEPS 'Downloading Weft bundles'
$manifest = Invoke-RestMethod -Uri "$base/release-manifest.json" -UseBasicParsing
$bootstrap = Join-Path ([System.IO.Path]::GetTempPath()) "weft-bootstrap-$PID.mjs"
Invoke-WebRequest -Uri "$base/weft.mjs" -OutFile $bootstrap -UseBasicParsing
$expectedBootstrapHash = $manifest.files.'weft.mjs'.sha256
if (-not $expectedBootstrapHash) { throw 'release manifest is missing the weft.mjs checksum' }
$actualBootstrapHash = (Get-FileHash -Algorithm SHA256 -Path $bootstrap).Hash.ToLowerInvariant()
if ($actualBootstrapHash -ne $expectedBootstrapHash.ToLowerInvariant()) {
    Remove-Item -Path $bootstrap -Force
    throw "weft.mjs integrity check failed (expected $expectedBootstrapHash, received $actualBootstrapHash)"
}
$env:WEFT_INSTALL_BASE = $base
$env:WEFT_INSTALL_DIR = $InstallDir
try {
    & node $bootstrap install | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "weft install failed (exit code $LASTEXITCODE)" }
} finally {
    Remove-Item -Path $bootstrap -Force -ErrorAction SilentlyContinue
}
# $skillDir is referenced again in the Step 6 uninstall hint; keep it defined here.
$skillDir = Join-Path $env:USERPROFILE '.copilot\skills\weft-how-to-use'
Ok "Required release bundles -> $InstallDir"
Ok 'Native PTY runtime installed for this Node.js architecture (no compiler required).'
Ok "SKILL.md -> $skillDir  $(Dim '(how-to-use skill for Copilot CLI and the app)')"

# ---------------------------------------------------------------------------------------------
# Step 3: apply the transport choice to ~/.weft/weft.config.json — the ONLY place the extension
# and weft.mjs ever read transport config from (no env var, no .env — see transportConfig.mjs /
# transportFactory.mjs). Calls the just-downloaded weft.mjs's own `connection` command so this
# installer never has to duplicate its validation/persistence logic. A stale .env from an older
# install (that config format is retired, no migration) is simply removed so it can't linger
# around looking authoritative when it's now inert.
# ---------------------------------------------------------------------------------------------
StepHeader 3 $TOTAL_STEPS 'Applying transport config'
New-Item -ItemType Directory -Force -Path $weftHome | Out-Null
$weftBin = Join-Path $InstallDir 'weft.mjs'

foreach ($p in $legacyEnvPaths) {
    if (Test-Path $p) {
        Remove-Item -Path $p -Force
        Ok "removed stale $p  $(Dim '(config now lives only in weft.config.json)')"
    }
}

if ($applyTransport) {
    # Always seed ~/.weft/supabase.json with the hosted (or -SupabaseUrl/-SupabaseKey overridden)
    # creds, REGARDLESS of the chosen transport. That way `weft connection supabase` later is
    # truly zero-config even for a devtunnel-first install — the creds are already on disk, so the
    # user never has to re-run the installer or hunt down a url + anon key to switch. We write the
    # file directly (not via `weft connection`) so seeding creds and flipping the pointer stay
    # independent. Skip the write if the file already exists AND the caller didn't explicitly pass
    # -SupabaseUrl/-SupabaseKey AND -Force wasn't used — same "installer only refreshes code"
    # contract as everything else in this script.
    $supabaseCredsPath = Join-Path $weftHome 'supabase.json'
    $supabaseExplicit = $PSBoundParameters.ContainsKey('SupabaseUrl') -or $PSBoundParameters.ContainsKey('SupabaseKey')
    if ((Test-Path $supabaseCredsPath) -and -not $supabaseExplicit -and -not $Force) {
        Ok "Existing supabase credentials found -> $supabaseCredsPath — left untouched."
    } else {
        # Atomic write via .tmp + rename so a crash mid-write can't leave a half-written
        # creds file. ConvertTo-Json handles quoting/escaping so we don't hand-craft JSON.
        $tmp = Join-Path $weftHome (".supabase." + [Guid]::NewGuid().ToString('N') + '.tmp')
        $json = ([pscustomobject]@{ url = $SupabaseUrl; anonKey = $SupabaseKey }) | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($tmp, $json + "`n")
        Move-Item -Path $tmp -Destination $supabaseCredsPath -Force
        Ok "seeded supabase credentials -> $supabaseCredsPath  $(Dim '(so `weft connection supabase` works anytime)')"
    }
    # Flip the pointer to the chosen transport. supabase needs no --url/--anon-key —
    # resolveTransportDescriptor reads supabase.json (just guaranteed to exist) at pairing time.
    if ($Transport -eq 'supabase') {
        & node $weftBin connection supabase | Out-Null
    } else {
        & node $weftBin connection devtunnel | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { throw "weft connection failed (exit $LASTEXITCODE)" }
    Ok "wrote transport config ($Transport) -> $weftConfigPath"
}

# ---------------------------------------------------------------------------------------------
# Step 4: choose a device name — shown to your phone in the DEVICES list instead of the raw OS
# hostname. An existing ~/.weft/weft.config.json choice always wins unless the caller explicitly
# passed -DeviceName or -Force (same "installer only ever refreshes code" contract as Step 1's
# transport choice). Calls the just-downloaded weft.mjs's own `name` command so this installer
# never has to duplicate its validation/persistence logic.
# ---------------------------------------------------------------------------------------------
StepHeader 4 $TOTAL_STEPS 'Choose your device name'
$deviceNameExplicit = $PSBoundParameters.ContainsKey('DeviceName') -and $DeviceName -ne ''
$existingDeviceName = $null
if (Test-Path $weftConfigPath) {
    try {
        $cfg = Get-Content $weftConfigPath -Raw | ConvertFrom-Json
        if ($cfg.deviceName) { $existingDeviceName = $cfg.deviceName }
    } catch {
        # Unreadable/invalid — treat as unset, same as the extension's own loader does.
    }
}

if ($existingDeviceName -and -not $deviceNameExplicit -and -not $Force) {
    Ok "Existing device name found ($existingDeviceName) -> $weftConfigPath — left untouched."
    Info 'Pass -DeviceName <name> or -Force to change it.'
} else {
    $defaultDeviceName = if ($DeviceName) { $DeviceName } else { $env:COMPUTERNAME }
    $chosenDeviceName = $defaultDeviceName
    if (-not $deviceNameExplicit) {
        $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
        if ($interactive) {
            Write-Host ''
            $typed = Read-Host "   Device name shown to your phone (Enter for '$defaultDeviceName')"
            if ($typed.Trim()) { $chosenDeviceName = $typed.Trim() }
        } else {
            Info "Non-interactive session — using hostname '$defaultDeviceName' (pass -DeviceName to override)."
        }
    }
    & node $weftBin name $chosenDeviceName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "weft name failed (exit $LASTEXITCODE)" }
    Ok "Device name: $chosenDeviceName -> $weftConfigPath"
}

# The same final step `weft update` runs: restart a Station that runs older code, migrate settings
# and reload Weft in open Copilot sessions. Nothing to do on a first install.
& node $weftBin __after-update | Out-Host
if ($LASTEXITCODE -ne 0) { Warn 'Could not finish updating Station. Run `weft restart` if Station is on.' }

# ---------------------------------------------------------------------------------------------
# Step 5: put the `weft` command on PATH. The weft.cmd shim next to the bundle was already
# written by `weft install` in Step 2 (shim placement is centralized there); here we only ensure
# its folder is on your User PATH so `weft` resolves in new terminals.
# ---------------------------------------------------------------------------------------------
StepHeader 5 $TOTAL_STEPS 'Registering the `weft` command'
$shimPath = Join-Path $InstallDir 'weft.cmd'
if (Test-Path $shimPath) { Ok "weft.cmd -> $InstallDir" }

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$pathEntries = @()
if ($userPath) { $pathEntries = $userPath -split ';' | Where-Object { $_ } }
if ($pathEntries -notcontains $InstallDir) {
    [Environment]::SetEnvironmentVariable('Path', (($pathEntries + $InstallDir) -join ';'), 'User')
    Ok 'Added to your User PATH.'
    Warn 'Open a NEW terminal window for `weft` to be found on PATH.'
} else {
    Ok 'Already on your PATH.'
}

# ---------------------------------------------------------------------------------------------
# Step 6: summary.
# ---------------------------------------------------------------------------------------------
StepHeader 6 $TOTAL_STEPS 'Done'
Write-Host ''
Write-Host "  $(Bold '1.') Open a new terminal and run $(Cyan 'weft on'). Station starts now and at every sign-in, and prints a QR."
Write-Host "  $(Bold '2.') Scan the QR with the Weft app, or open $(Cyan 'https://useweft.netlify.app') on your phone and scan it there."
Write-Host "  $(Bold '3.') Share folders with the phone: $(Cyan 'weft access add <path>'), or Phone access in Control Center."
Write-Host ''
Write-Host "  Open Control Center: $(Cyan 'weft') (same as weft ui; weft ui --browser for a normal browser tab)."
Write-Host "  Terminal command reference: $(Cyan 'weft help')"
Write-Host ''
if ($Transport -eq 'devtunnel') {
    Write-Host "  Using devtunnel: Station hosts the tunnel and repairs it by itself. If it ever reports"
    Write-Host "  'sign-in required', run $(Cyan 'weft signin'); check it any time with $(Cyan 'weft status')."
    Write-Host ''
}
Write-Host (Dim "Uninstall: run 'weft off', unregister the Weft-station-* task in Task Scheduler, then Remove-Item -Recurse -Force `"$InstallDir`", `"$weftHome`", `"$skillDir`"")
