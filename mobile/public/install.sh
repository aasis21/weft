#!/usr/bin/env bash
# One-line bootstrap installer for Weft (macOS / Linux).
#
#   curl -fsSL https://useweft.netlify.app/install.sh | bash
#
# Downloads the prebuilt Weft Copilot CLI extension and every mandatory companion
# bundle declared by the hosted release manifest (including the standalone `weft`
# Device Station command), then drops them where `copilot` auto-discovers extensions
# (~/.copilot/extensions/weft - CODE only). Also installs a "how to use Weft" skill to
# ~/.copilot/skills/weft-how-to-use/SKILL.md, the same way the extension goes to
# ~/.copilot/extensions/weft, so the agent can answer usage questions directly. All user
# config (phone access, connection choice) lives separately in ~/.weft/weft.config.json, written
# via `weft connection` - there is NO env var / .env for this, so re-running this
# installer to update to a newer build never silently resets or shadows your chosen
# connection. No git clone or Node build is required on your machine (just Node.js 20 or newer).
#
# Choose your transport non-interactively: WEFT_TRANSPORT=supabase|devtunnel
#   curl -fsSL https://useweft.netlify.app/install.sh | WEFT_TRANSPORT=devtunnel bash
#
# Run-your-own relay overrides (env vars, written to ~/.weft/supabase.json - a sibling of
# weft.config.json - so the pointer and the creds have independent lifecycles; not stored as
# env vars anywhere):
#   WEFT_SUPABASE_URL=https://xxx.supabase.co WEFT_SUPABASE_ANON_KEY=sb_publishable_xxx \
#     bash -c "$(curl -fsSL https://useweft.netlify.app/install.sh)"
#
# Choose the name shown to your phone (DEVICES list) non-interactively: WEFT_DEVICE_NAME=<name>
# If omitted: an existing ~/.weft/weft.config.json choice is left untouched; otherwise, if the
# session is interactive, you'll be prompted with your hostname as the default (just press
# Enter to keep it), or it defaults to the hostname non-interactively without writing anything
# (so it keeps following hostname changes until you explicitly set your own with `weft name`).
#
# Force re-applying the transport (or device name) even if one is already configured: WEFT_FORCE=1
set -euo pipefail

# The release origin for the prebuilt bundles. Defaults to the hosted Weft site; override via
# WEFT_INSTALL_BASE to point at a staging/local mirror when testing.
BASE="${WEFT_INSTALL_BASE:-https://useweft.netlify.app}"
BASE="${BASE%/}"
INSTALL_DIR="${WEFT_INSTALL_DIR:-$HOME/.copilot/extensions/weft}"
BIN_DIR="${WEFT_BIN_DIR:-$HOME/.local/bin}"
WEFT_HOME="$HOME/.weft"
WEFT_CONFIG_PATH="$WEFT_HOME/weft.config.json"
# Weft-namespaced override env vars: a stray global SUPABASE_URL for another project
# must not change which relay we install.
RELAY_URL="${WEFT_SUPABASE_URL:-https://jqzohxjouzxzawqqlifv.supabase.co}"
RELAY_KEY="${WEFT_SUPABASE_ANON_KEY:-sb_publishable_Rf_bymYhJk9fF2Op4xKT0w_eaWLiyCY}"
# Track whether the caller explicitly overrode either creds env var, so we know whether to
# overwrite an existing ~/.weft/supabase.json (below in step 3). Defaulting to 0 keeps the
# "installer only ever refreshes code" contract intact on plain re-runs.
RELAY_CREDS_EXPLICIT=0
[ -n "${WEFT_SUPABASE_URL:-}" ] && RELAY_CREDS_EXPLICIT=1
[ -n "${WEFT_SUPABASE_ANON_KEY:-}" ] && RELAY_CREDS_EXPLICIT=1
TOTAL_STEPS=6

bold()   { printf '\033[1m%s\033[0m' "$1"; }
dim()    { printf '\033[2m%s\033[0m' "$1"; }
cyan()   { printf '\033[36m%s\033[0m' "$1"; }
ok()     { printf '   \033[32m\xE2\x9C\x93\033[0m %s\n' "$1"; }
warn()   { printf '   \033[33m!\033[0m %s\n' "$1"; }
step()   { printf '\n\033[1m[%s/%s]\033[0m %s\n' "$1" "$TOTAL_STEPS" "$2"; }

echo ""
echo "$(bold "$(cyan '=== WEFT INSTALLER ===')")"

if ! command -v node >/dev/null 2>&1; then
  echo "Weft requires Node.js 20 or newer. Install it from https://nodejs.org/ and rerun this installer." >&2
  exit 1
fi
NODE_VERSION="$(node --version)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Weft requires Node.js 20 or newer; found $NODE_VERSION. Upgrade Node.js and rerun this installer." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 1: pick a transport. An existing ~/.weft/weft.config.json choice always wins unless the
# caller explicitly set WEFT_TRANSPORT or WEFT_FORCE=1 - this installer only ever refreshes CODE
# under $INSTALL_DIR, never the user's config, so a plain re-run/upgrade can't silently reset it.
# ---------------------------------------------------------------------------
step 1 "Choose your default transport"
TRANSPORT="${WEFT_TRANSPORT:-}"
TRANSPORT_EXPLICIT=1; [ -z "$TRANSPORT" ] && TRANSPORT_EXPLICIT=0
FORCE="${WEFT_FORCE:-0}"
EXISTING_TRANSPORT_KIND=""
if [ -f "$WEFT_CONFIG_PATH" ]; then
  EXISTING_TRANSPORT_KIND="$(node -e '
    try {
      const cfg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const kind = cfg && cfg.transport && cfg.transport.kind;
      if (kind === "supabase" || kind === "devtunnel") process.stdout.write(kind);
    } catch {}
  ' "$WEFT_CONFIG_PATH" 2>/dev/null || true)"
fi

APPLY_TRANSPORT=1
LEGACY_ENV_PATHS=("$INSTALL_DIR/.env" "$WEFT_HOME/.env")
if [ -n "$EXISTING_TRANSPORT_KIND" ] && [ "$TRANSPORT_EXPLICIT" != "1" ] && [ "$FORCE" != "1" ]; then
  TRANSPORT="$EXISTING_TRANSPORT_KIND"
  APPLY_TRANSPORT=0
  ok "Existing transport config found ($TRANSPORT) -> $WEFT_CONFIG_PATH - left untouched."
  echo "      $(dim "Set WEFT_TRANSPORT=<name> or WEFT_FORCE=1 to change it.")"
else
  if [ -z "$TRANSPORT" ]; then
    if [ -t 0 ] && [ -t 1 ]; then
      echo "   $(bold '1.') supabase   $(dim '- hosted relay, zero config, works anywhere (default)')"
      echo "   $(bold '2.') devtunnel  $(dim '- self-hosted local relay via Microsoft Dev Tunnels, no cloud account')"
      printf "   Pick [1]: "
      read -r choice </dev/tty || choice=""
      case "$choice" in
        2) TRANSPORT="devtunnel" ;;
        *) TRANSPORT="supabase" ;;
      esac
    else
      TRANSPORT="supabase"
    fi
  fi
  ok "Transport: $TRANSPORT"
fi
if [ "$TRANSPORT" = "devtunnel" ]; then
  if ! command -v devtunnel >/dev/null 2>&1; then
    warn "The \`devtunnel\` CLI was not found on PATH."
    echo "      Install it: https://aka.ms/devtunnels/download"
    echo "      Then log in once with: devtunnel user login -g"
  fi
fi

# ---------------------------------------------------------------------------
# Step 2: fetch the code. Download JUST weft.mjs (the bootstrap), then hand off to its own
# `weft install` command - the single cross-platform implementation of code placement (the three
# bundles + the how-to-use skill, into ~/.copilot/extensions/weft and
# ~/.copilot/skills/weft-how-to-use). That same command backs the dev setup.sh and `weft update`,
# so the destination dirs / file list live in exactly ONE place instead of being duplicated here.
# WEFT_INSTALL_BASE + WEFT_INSTALL_DIR point it at the same release + target dir this script uses.
# (The POSIX `weft` shim in ~/.local/bin is still written below in Step 5 - that path is
# PATH-coupled and OS-specific, so it stays in this installer.)
# ---------------------------------------------------------------------------
step 2 "Downloading Weft bundles"
INSTALL_TMP="$(mktemp -d "${TMPDIR:-/tmp}/weft-install.XXXXXX")"
MANIFEST_TMP="$INSTALL_TMP/release-manifest.json"
BOOTSTRAP_TMP="$INSTALL_TMP/bootstrap.mjs"
cleanup_bootstrap() {
  rm -f "$MANIFEST_TMP" "$BOOTSTRAP_TMP"
  rmdir "$INSTALL_TMP"
}
trap cleanup_bootstrap EXIT
curl -fsSL "$BASE/release-manifest.json" -o "$MANIFEST_TMP"
curl -fsSL "$BASE/weft.mjs" -o "$BOOTSTRAP_TMP"
EXPECTED_BOOTSTRAP_HASH="$(node -e '
  const fs = require("fs");
  const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const hash = manifest && manifest.files && manifest.files["weft.mjs"] && manifest.files["weft.mjs"].sha256;
  if (!/^[a-f0-9]{64}$/i.test(hash || "")) process.exit(1);
  process.stdout.write(hash.toLowerCase());
' "$MANIFEST_TMP")" || { echo "Invalid release manifest." >&2; exit 1; }
ACTUAL_BOOTSTRAP_HASH="$(node -e '
  const fs = require("fs"), crypto = require("crypto");
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$BOOTSTRAP_TMP")"
if [ "$ACTUAL_BOOTSTRAP_HASH" != "$EXPECTED_BOOTSTRAP_HASH" ]; then
  echo "weft.mjs integrity check failed." >&2
  exit 1
fi
WEFT_INSTALL_BASE="$BASE" WEFT_INSTALL_DIR="$INSTALL_DIR" node "$BOOTSTRAP_TMP" install >/dev/null
cleanup_bootstrap
trap - EXIT
SKILL_DIR="$HOME/.copilot/skills/weft-how-to-use"
ok "Required release bundles -> $INSTALL_DIR"
case "$(node -p 'process.platform')" in
  darwin) ok "Native PTY runtime installed for this Node.js architecture (no compiler required)." ;;
  *) warn "Native terminal support is not distributed for this platform; ordinary Weft features remain available." ;;
esac
ok "SKILL.md -> $SKILL_DIR  (how-to-use skill for Copilot CLI and the app)"

# ---------------------------------------------------------------------------
# Step 3: apply the transport choice to ~/.weft/weft.config.json - the ONLY place the extension
# and weft.mjs ever read transport config from (no env var, no .env - see transportConfig.mjs /
# transportFactory.mjs). Calls the just-downloaded weft.mjs's own `connection` command so this
# installer never has to duplicate its validation/persistence logic. A stale .env from an older
# install (that config format is retired, no migration) is simply removed so it can't linger
# around looking authoritative when it's now inert.
# ---------------------------------------------------------------------------
step 3 "Applying transport config"
mkdir -p "$WEFT_HOME"

for p in "${LEGACY_ENV_PATHS[@]}"; do
  if [ -f "$p" ]; then
    rm -f "$p"
    ok "removed stale $p  (config now lives only in weft.config.json)"
  fi
done

if [ "$APPLY_TRANSPORT" = "1" ]; then
  # Always seed ~/.weft/supabase.json with the hosted (or WEFT_SUPABASE_URL/ANON_KEY overridden)
  # creds, REGARDLESS of the chosen transport. That way `weft connection supabase` later is
  # truly zero-config even for a devtunnel-first install — the creds are already on disk, so the
  # user never has to re-run the installer or hunt down a url + anon key to switch. We write the
  # file directly (not via `weft connection`) so seeding creds and flipping the pointer stay
  # independent. Skip the write if the file already exists AND the caller didn't explicitly set
  # WEFT_SUPABASE_URL/ANON_KEY AND WEFT_FORCE wasn't used - same contract as everywhere else.
  SUPABASE_CREDS_PATH="$WEFT_HOME/supabase.json"
  if [ -f "$SUPABASE_CREDS_PATH" ] && [ "$RELAY_CREDS_EXPLICIT" != "1" ] && [ "$FORCE" != "1" ]; then
    ok "Existing supabase credentials found -> $SUPABASE_CREDS_PATH - left untouched."
  else
    # Delegate to node for correct JSON escaping (URLs and keys can contain characters that
    # would need careful shell quoting), and use a .tmp + mv so a crash mid-write can't leave
    # a half-written creds file. chmod 600 mirrors what saveSupabaseCredentials does.
    TMP_CREDS="$WEFT_HOME/.supabase.$$.$(date +%s).tmp"
    node -e '
      const fs = require("fs");
      const [tmp, url, key] = process.argv.slice(1);
      fs.writeFileSync(tmp, JSON.stringify({ url, anonKey: key }) + "\n", { mode: 0o600 });
    ' "$TMP_CREDS" "$RELAY_URL" "$RELAY_KEY"
    mv -f "$TMP_CREDS" "$SUPABASE_CREDS_PATH"
    chmod 600 "$SUPABASE_CREDS_PATH" 2>/dev/null || true
    ok "seeded supabase credentials -> $SUPABASE_CREDS_PATH (so 'weft connection supabase' works anytime)"
  fi
  # Flip the pointer to the chosen transport. supabase needs no --url/--anon-key -
  # resolveTransportDescriptor reads supabase.json (just guaranteed to exist) at pairing time.
  if [ "$TRANSPORT" = "supabase" ]; then
    node "$INSTALL_DIR/weft.mjs" connection supabase >/dev/null
  else
    node "$INSTALL_DIR/weft.mjs" connection devtunnel >/dev/null
  fi
  ok "wrote transport config ($TRANSPORT) -> $WEFT_CONFIG_PATH"
fi

# ---------------------------------------------------------------------------
# Step 4: choose a device name - shown to your phone in the DEVICES list instead of the raw OS
# hostname. An existing ~/.weft/weft.config.json choice always wins unless the caller explicitly
# set WEFT_DEVICE_NAME or WEFT_FORCE=1 (same "installer only ever refreshes code" contract as
# Step 1's transport choice). Calls the just-downloaded weft.mjs's own `name` command so this
# installer never has to duplicate its validation/persistence logic.
# ---------------------------------------------------------------------------
step 4 "Choose your device name"
DEVICE_NAME="${WEFT_DEVICE_NAME:-}"
DEVICE_NAME_EXPLICIT=1; [ -z "$DEVICE_NAME" ] && DEVICE_NAME_EXPLICIT=0
EXISTING_DEVICE_NAME=""
if [ -f "$WEFT_CONFIG_PATH" ]; then
  EXISTING_DEVICE_NAME="$(node -e '
    try {
      const cfg = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (cfg && typeof cfg.deviceName === "string" && cfg.deviceName.trim()) process.stdout.write(cfg.deviceName);
    } catch {}
  ' "$WEFT_CONFIG_PATH" 2>/dev/null || true)"
fi

if [ -n "$EXISTING_DEVICE_NAME" ] && [ "$DEVICE_NAME_EXPLICIT" != "1" ] && [ "$FORCE" != "1" ]; then
  ok "Existing device name found ($EXISTING_DEVICE_NAME) -> $WEFT_CONFIG_PATH - left untouched."
  echo "      $(dim "Set WEFT_DEVICE_NAME=<name> or WEFT_FORCE=1 to change it.")"
else
  DEFAULT_DEVICE_NAME="${DEVICE_NAME:-$(hostname)}"
  CHOSEN_DEVICE_NAME="$DEFAULT_DEVICE_NAME"
  if [ "$DEVICE_NAME_EXPLICIT" != "1" ]; then
    if [ -t 0 ] && [ -t 1 ]; then
      printf "   Device name shown to your phone [%s]: " "$DEFAULT_DEVICE_NAME"
      read -r typed </dev/tty || typed=""
      [ -n "$typed" ] && CHOSEN_DEVICE_NAME="$typed"
    else
      ok "Non-interactive session - using hostname '$DEFAULT_DEVICE_NAME' (set WEFT_DEVICE_NAME to override)."
    fi
  fi
  node "$INSTALL_DIR/weft.mjs" name "$CHOSEN_DEVICE_NAME" >/dev/null
  ok "Device name: $CHOSEN_DEVICE_NAME -> $WEFT_CONFIG_PATH"
fi

# The same final step `weft update` runs: restart a Station that runs older code, migrate settings
# and reload Weft in open Copilot sessions. Nothing to do on a first install.
node "$INSTALL_DIR/weft.mjs" __after-update || warn "Could not finish updating Station. Run \`weft restart\` if Station is on."

# ---------------------------------------------------------------------------
step 5 'Registering the `weft` command'
mkdir -p "$BIN_DIR"
SHIM_PATH="$BIN_DIR/weft"
printf -v CLI_PATH_QUOTED '%q' "$INSTALL_DIR/weft.mjs"
cat > "$SHIM_PATH" <<EOF
#!/usr/bin/env bash
exec node $CLI_PATH_QUOTED "\$@"
EOF
chmod +x "$SHIM_PATH"
ok "weft -> $SHIM_PATH"
case ":$PATH:" in
  *":$BIN_DIR:"*)
    ok "$BIN_DIR is already on your PATH"
    ;;
  *)
    MARKER="# Added by Weft installer"
    case "${SHELL:-}" in
      */zsh|zsh) SHELL_RC="${ZDOTDIR:-$HOME}/.zshrc" ;;
      */bash|bash)
        if [ "$(uname -s)" = "Darwin" ]; then SHELL_RC="$HOME/.profile"
        else SHELL_RC="$HOME/.bashrc"; fi
        ;;
      *) SHELL_RC="$HOME/.profile" ;;
    esac
    mkdir -p "$(dirname "$SHELL_RC")"
    [ -f "$SHELL_RC" ] || touch "$SHELL_RC"
    for rc in "$HOME/.profile" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.bashrc" "${ZDOTDIR:-$HOME}/.zprofile" "${ZDOTDIR:-$HOME}/.zshrc"; do
      [ -f "$rc" ] || continue
      if ! grep -qF "$MARKER" "$rc" 2>/dev/null; then
        {
          echo ""
          echo "$MARKER"
          printf 'export PATH=%q:"$PATH"\n' "$BIN_DIR"
        } >> "$rc"
      fi
    done
    warn "Added $BIN_DIR to PATH in your shell rc file(s)."
    warn "Open a NEW terminal (or source $SHELL_RC) for \`weft\` to be found."
    ;;
esac

# ---------------------------------------------------------------------------
step 6 "Done"
echo ""
echo "  $(bold '1.') Open a new terminal and run $(cyan 'weft on'). Station starts now (and at sign-in on macOS) and prints a QR."
echo "  $(bold '2.') Scan the QR with the Weft app, or open $(cyan 'https://useweft.netlify.app') on your phone and scan it there."
echo "  $(bold '3.') Share folders with the phone: $(cyan 'weft access add <path>'), or Phone access in Control Center."
echo ""
echo "  Open Control Center: $(cyan 'weft') (same as weft ui; weft ui --browser for a normal browser tab)."
echo "  Terminal command reference: $(cyan 'weft help')"
echo ""
if [ "$TRANSPORT" = "devtunnel" ]; then
  echo "  Using devtunnel: Station hosts the tunnel and repairs it by itself. If it ever reports"
  echo "  'sign-in required', run $(cyan 'weft signin'); check it any time with $(cyan 'weft status')."
  echo ""
fi
printf '%s\n' "$(dim "Uninstall: run 'weft off' (on macOS also: launchctl bootout gui/$(id -u)/dev.weft.station; rm ~/Library/LaunchAgents/dev.weft.station.plist), then rm -rf \"$INSTALL_DIR\" \"$SHIM_PATH\" \"$HOME/.weft\" \"$SKILL_DIR\"")"
