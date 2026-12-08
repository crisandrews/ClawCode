#!/usr/bin/env bash
# computer.sh — deterministic helper for /agent:computer (browser + Mac control).
#
# Why this exists: the separate, approval-free setup (option B) touches launchd,
# npm, Chrome and the Claude CLI. The skill asks the questions; this script does
# the system work the same way every time, prints short lines the agent can
# relay, and is safe to re-run (every subcommand is idempotent).
#
# What option B installs (per macOS user, nothing system-wide):
#   ~/Library/LaunchAgents/com.clawcode.chrome-<slug>.plist   the agent's own Chrome
#   ~/.clawcode/browser/<slug>/          its dedicated Chrome profile (logins)
#   ~/.clawcode/browser/tools/           playwright-core + cdp-smoke.mjs (shared)
#   ~/.clawcode/peekaboo/                private Peekaboo CLI (shared, never on PATH)
#   ~/.clawcode/logs/chrome-<slug>.{out,err}.log
#   Playwright MCP registered with `claude mcp add --scope local` in the workspace
#   optional: Peekaboo.app in /Applications (or ~/Applications)
#
# Usage: computer.sh <subcommand> [options]
#
#   paths              print resolved names, paths and pinned versions (read-only)
#   prereqs            check macOS, Chrome, Node/npm, launchctl, claude (read-only)
#   pick-port          print the CDP port to use: this agent's current port, else
#                      the first free one from --port (default 19222) (read-only)
#   plist              print the LaunchAgent plist browser-install would write
#   browser-install    write + load the LaunchAgent, wait for CDP, record the owner
#   cdp-check          GET http://127.0.0.1:<port>/json/version
#   tools-install      playwright-core into ~/.clawcode/browser/tools (+ smoke script)
#   mcp-register       register the pinned Playwright MCP for this workspace
#   peekaboo-install   private Peekaboo CLI, signature + version verified
#   peekaboo-app       optional Peekaboo.app: download, sha256, codesign, spctl
#   smoke              open example.com via playwright-core; peekaboo permissions status
#   agents-block <write|remove|print>   managed rules block in <workspace>/AGENTS.md
#   record             print the JSON to store with agent_config key "computer"
#   status             one line per component (read-only)
#   disable            unload + remove the LaunchAgent, remove our MCP entry;
#                      keeps the profile and shared tools unless asked
#
# Options:
#   --workspace <dir>   agent workspace (default: $CLAUDE_PROJECT_DIR, else $PWD)
#   --slug <slug>       agent slug (default: the one saved in agent-config.json
#                       "computer", else the workspace folder name, lowercased;
#                       "tools" is reserved for the shared tools directory)
#   --port <n>          preferred CDP port (default 19222; next free one if busy)
#   --chrome <path>     Chrome executable (default: Google Chrome in /Applications
#                       or ~/Applications, or the one in this agent's plist)
#   --mcp-name <name>   MCP server name (default: the saved one, else playwright)
#   --mode <m>          integrated | separate | both | off   (agents-block, record)
#   --no-browser        separate setup without the browser part (agents-block, record)
#   --no-peekaboo       separate setup without the Mac part (agents-block, record)
#   --url <url>         page for smoke (default: https://example.com)
#   --browser-only | --peekaboo-only                          (smoke, status)
#   --no-mcp            status: skip `claude mcp get` (it health-checks the server);
#                       agents-block, record: browser driven by scripts, no MCP
#   --no-prefetch       mcp-register: don't warm the npx cache first
#   --dest <dir>        peekaboo-app install dir (default /Applications if writable)
#   --replace           peekaboo-app: replace a different installed version
#   --delete-profile    disable: also delete the Chrome profile (its logins)
#   --keep-mcp          disable: leave the MCP registration in place
#   --remove-peekaboo   disable: also delete the private Peekaboo (shared by agents)
#
# Environment: CLAWCODE_HOME (default ~/.clawcode).
#
# Output: "ok|info|warn|error <what>: <detail>" lines, then "<subcommand>: ok|failed".
#
# Exit codes:
#   0 success
#   1 failure (details printed)
#   2 invalid arguments
#   3 needs the owner's decision (name/slug/app already used by something else)
#   4 unsupported platform or missing prerequisite
set -uo pipefail
# bash >= 5.2 treats '&' in ${var//pat/rep} specially; keep it literal.
shopt -u patsub_replacement 2>/dev/null || true

# --- pinned versions and defaults (mirrored in lib/computer.ts; a test checks) ---
DEFAULT_PORT=19222
DEFAULT_MCP_NAME=playwright
PLAYWRIGHT_MCP_VERSION=0.0.86
PLAYWRIGHT_CORE_VERSION=1.63.0
PEEKABOO_VERSION=4.9.10
PEEKABOO_TEAM_ID=FWJYW4S8P8
PEEKABOO_RELEASES=https://github.com/openclaw/Peekaboo/releases/download
MIN_NODE_MAJOR=20
PEEKABOO_MIN_NODE_MAJOR=22
PEEKABOO_MIN_MACOS_MAJOR=15
PORT_SCAN_LIMIT=100
CDP_WAIT_SECONDS="${CLAWCODE_CDP_WAIT_SECONDS:-30}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(dirname "$SCRIPT_DIR")"
TEMPLATE="$SKILL_DIR/templates/agents-block.md"
SMOKE_SCRIPT="$SCRIPT_DIR/cdp-smoke.mjs"
BEGIN_MARK='<!-- clawcode:computer:begin'
END_MARK='<!-- clawcode:computer:end -->'

# --- output -------------------------------------------------------------------
CMD=""
ok()   { printf 'ok    %s\n' "$*"; }
info() { printf 'info  %s\n' "$*"; }
warn() { printf 'warn  %s\n' "$*"; }
err()  { printf 'error %s\n' "$*"; }
die()  { local code="$1"; shift; err "$*"; printf '%s: failed\n' "${CMD:-computer.sh}"; exit "$code"; }
usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"; }
tilde() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- arguments ----------------------------------------------------------------
OPT_WORKSPACE="" OPT_SLUG="" OPT_PORT="" OPT_CHROME="" OPT_MCP_NAME="" OPT_MODE=""
TAB=$'\t'
OPT_URL="" OPT_DEST="" ACTION=""
F_NO_BROWSER=0 F_NO_PEEKABOO=0 F_BROWSER_ONLY=0 F_PEEKABOO_ONLY=0 F_NO_MCP=0
F_NO_PREFETCH=0 F_REPLACE=0 F_DELETE_PROFILE=0 F_KEEP_MCP=0 F_REMOVE_PEEKABOO=0

fail_args() { printf 'error %s\n' "$1"; printf '%s: failed\n' "${CMD:-computer.sh}"; exit 2; }

parse_args() {
  CMD="${1:-}"
  [ $# -gt 0 ] && shift
  local arg key val has
  while [ $# -gt 0 ]; do
    arg="$1"; shift
    case "$arg" in
      --*=*) key="${arg%%=*}"; val="${arg#*=}"; has=1 ;;
      *)     key="$arg"; val=""; has=0 ;;
    esac
    case "$key" in
      --workspace|--slug|--port|--chrome|--mcp-name|--mode|--url|--dest)
        if [ "$has" -eq 0 ]; then
          [ $# -gt 0 ] || fail_args "$key needs a value"
          val="$1"; shift
        fi
        case "$key" in
          --workspace) OPT_WORKSPACE="$val" ;;
          --slug)      OPT_SLUG="$val" ;;
          --port)      OPT_PORT="$val" ;;
          --chrome)    OPT_CHROME="$val" ;;
          --mcp-name)  OPT_MCP_NAME="$val" ;;
          --mode)      OPT_MODE="$val" ;;
          --url)       OPT_URL="$val" ;;
          --dest)      OPT_DEST="$val" ;;
        esac ;;
      --no-browser)      F_NO_BROWSER=1 ;;
      --no-peekaboo)     F_NO_PEEKABOO=1 ;;
      --browser-only)    F_BROWSER_ONLY=1 ;;
      --peekaboo-only)   F_PEEKABOO_ONLY=1 ;;
      --no-mcp)          F_NO_MCP=1 ;;
      --no-prefetch)     F_NO_PREFETCH=1 ;;
      --replace)         F_REPLACE=1 ;;
      --delete-profile)  F_DELETE_PROFILE=1 ;;
      --keep-mcp)        F_KEEP_MCP=1 ;;
      --remove-peekaboo) F_REMOVE_PEEKABOO=1 ;;
      -h|--help)         usage; exit 0 ;;
      -*)                fail_args "unknown option: $arg" ;;
      *)
        if [ "$CMD" = "agents-block" ] && [ -z "$ACTION" ]; then ACTION="$arg"
        else fail_args "unexpected argument: $arg"; fi ;;
    esac
  done
  if [ -n "$OPT_PORT" ]; then
    case "$OPT_PORT" in *[!0-9]*|'') fail_args "--port must be a number" ;; esac
    { [ "$OPT_PORT" -ge 1024 ] && [ "$OPT_PORT" -le 65535 ]; } || fail_args "--port must be 1024-65535"
  fi
  if [ -n "$OPT_MODE" ]; then
    case "$OPT_MODE" in integrated|separate|both|off) ;; *) fail_args "--mode must be integrated, separate, both or off" ;; esac
  fi
}

# --- context ------------------------------------------------------------------
# "tools" is reserved: ~/.clawcode/browser/tools holds the playwright-core
# shared by every agent, so it can never be an agent's profile directory
# (disable --delete-profile would delete it). Mirrored in lib/computer.ts.
derive_slug() {
  local base
  base="$(basename "$1")"
  base="$(printf '%s' "$base" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//')"
  [ -n "$base" ] || base="agent"
  [ "$base" != "tools" ] || base="tools-agent"
  printf '%s' "$base"
}
valid_slug() { [ "$1" != "tools" ] && printf '%s' "$1" | LC_ALL=C grep -Eq '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'; }

# The slug and MCP name recorded in <workspace>/agent-config.json "computer",
# as "<slug><TAB><mcpName>" (either may be empty). Setup can end with other
# names than the defaults (the default slug belonged to another workspace, or
# a "playwright" server already existed), and every later command must reuse
# them: the defaults would aim status, setup reruns and disable at another
# agent's Chrome, profile or MCP server.
saved_names() {
  local cfg="$WORKSPACE/agent-config.json"
  [ -f "$cfg" ] && have node || return 0
  node -e '
    let c = {};
    try { c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).computer || {}; } catch {}
    const str = (v) => (typeof v === "string" ? v.replace(/[\t\n]/g, "") : "");
    process.stdout.write(str(c.slug) + "\t" + str((c.browser || {}).mcpName));
  ' "$cfg" 2>/dev/null || true
}

resolve_context() {
  WORKSPACE="${OPT_WORKSPACE:-${CLAUDE_PROJECT_DIR:-$PWD}}"
  [ -d "$WORKSPACE" ] || fail_args "workspace not found: $WORKSPACE"
  WORKSPACE_PHYS="$(cd "$WORKSPACE" && pwd -P)"
  local saved="" saved_slug="" saved_mcp=""
  if [ -z "$OPT_SLUG" ] || [ -z "$OPT_MCP_NAME" ]; then
    saved="$(saved_names)"
    case "$saved" in *"$TAB"*) saved_slug="${saved%%"$TAB"*}"; saved_mcp="${saved#*"$TAB"}" ;; esac
  fi
  SLUG="${OPT_SLUG:-${saved_slug:-$(derive_slug "$WORKSPACE")}}"
  valid_slug "$SLUG" || fail_args "invalid slug '$SLUG' (a-z, 0-9 and '-', max 64, not 'tools'; pass --slug)"
  MCP_NAME="${OPT_MCP_NAME:-${saved_mcp:-$DEFAULT_MCP_NAME}}"
  printf '%s' "$MCP_NAME" | LC_ALL=C grep -Eq '^[A-Za-z0-9_-]{1,64}$' || fail_args "invalid --mcp-name"

  CLAWCODE_HOME="${CLAWCODE_HOME:-$HOME/.clawcode}"
  BROWSER_ROOT="$CLAWCODE_HOME/browser"
  PROFILE_DIR="$BROWSER_ROOT/$SLUG"
  OWNER_FILE="$BROWSER_ROOT/$SLUG.owner"
  PLIST_BACKUP="$BROWSER_ROOT/$SLUG.plist.bak"
  TOOLS_DIR="$BROWSER_ROOT/tools"
  LOG_DIR="$CLAWCODE_HOME/logs"
  OUT_LOG="$LOG_DIR/chrome-$SLUG.out.log"
  ERR_LOG="$LOG_DIR/chrome-$SLUG.err.log"
  LABEL="com.clawcode.chrome-$SLUG"
  LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
  PLIST="$LAUNCH_AGENTS_DIR/$LABEL.plist"
  PEEKABOO_PREFIX="$CLAWCODE_HOME/peekaboo"
  PEEKABOO_PKG_DIR="$PEEKABOO_PREFIX/node_modules/@steipete/peekaboo"
  PEEKABOO_BIN="$PEEKABOO_PREFIX/node_modules/.bin/peekaboo"
  GUI_DOMAIN="gui/$(id -u)"
}

is_darwin() { [ "$(uname -s 2>/dev/null)" = "Darwin" ]; }
require_darwin() { is_darwin || die 4 "the separate browser + Mac setup is macOS-only (this host: $(uname -s 2>/dev/null))"; }
macos_version() { sw_vers -productVersion 2>/dev/null; }
macos_major() { local v; v="$(macos_version)"; printf '%s' "${v%%.*}"; }
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null; }
pkg_version() { [ -f "$1" ] && node -p 'require(process.argv[1]).version' "$1" 2>/dev/null; }

# --- plist helpers ------------------------------------------------------------
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"; }
xml_unescape() { sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'; }

plist_text() {
  [ -f "$1" ] || return 1
  if have plutil; then plutil -convert xml1 -o - "$1" 2>/dev/null && return 0; fi
  cat "$1"
}
# ProgramArguments, one per line.
plist_args() {
  plist_text "$1" | awk '
    /<key>ProgramArguments<\/key>/ { on = 1; next }
    on && /<\/array>/ { exit }
    on && match($0, /<string>.*<\/string>/) { print substr($0, RSTART + 8, RLENGTH - 17) }
  ' | xml_unescape
}
plist_port() { plist_args "$1" 2>/dev/null | sed -n 's/^--remote-debugging-port=\([0-9][0-9]*\)$/\1/p' | head -n 1; }
plist_chrome() { plist_args "$1" 2>/dev/null | head -n 1; }
# Canonical form for "is this the same job?" (ignores formatting differences).
plist_fingerprint() {
  if have plutil && have jq; then
    local j
    if j="$(plutil -convert json -o - "$1" 2>/dev/null | jq -S -c . 2>/dev/null)" && [ -n "$j" ]; then
      printf '%s' "$j"; return 0
    fi
  fi
  tr -d ' \t\r\n' < "$1"
}

render_plist() {
  local port="$1"
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$(xml_escape "$LABEL")</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(xml_escape "$CHROME_BIN")</string>
        <string>$(xml_escape "--user-data-dir=$PROFILE_DIR")</string>
        <string>--remote-debugging-address=127.0.0.1</string>
        <string>--remote-debugging-port=$port</string>
        <string>--no-first-run</string>
        <string>--no-default-browser-check</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>$(xml_escape "$OUT_LOG")</string>
    <key>StandardErrorPath</key>
    <string>$(xml_escape "$ERR_LOG")</string>
</dict>
</plist>
EOF
}

resolve_chrome() {
  CHROME_BIN=""
  if [ -n "$OPT_CHROME" ]; then
    CHROME_BIN="$OPT_CHROME"
  elif [ -f "$PLIST" ] && [ -x "$(plist_chrome "$PLIST")" ]; then
    CHROME_BIN="$(plist_chrome "$PLIST")"   # keep the browser this agent already uses
  else
    local app
    for app in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app"; do
      if [ -x "$app/Contents/MacOS/Google Chrome" ]; then CHROME_BIN="$app/Contents/MacOS/Google Chrome"; break; fi
    done
  fi
  [ -n "$CHROME_BIN" ] && [ -x "$CHROME_BIN" ]
}
chrome_version() {
  local app="${CHROME_BIN%/Contents/MacOS/*}"
  [ -f "$app/Contents/Info.plist" ] && have plutil && plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist" 2>/dev/null
}

# --- launchd / port helpers ---------------------------------------------------
job_loaded() { launchctl print "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1; }
job_pid() { launchctl print "$GUI_DOMAIN/$LABEL" 2>/dev/null | awk '/^[[:space:]]*pid = [0-9]+/ { print $3; exit }'; }
wait_unloaded() {
  local i=0
  while job_loaded; do
    [ "$i" -ge "$(( $1 * 2 ))" ] && return 1
    sleep 0.5; i=$((i + 1))
  done
  return 0
}
port_listeners() { have lsof && lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | sort -u; }
# 0 = something already listens on 127.0.0.1:<port> (or the probe failed: be safe).
port_busy() {
  node -e '
    const s = require("net").createServer();
    s.once("error", (e) => process.exit(e && e.code === "EADDRINUSE" ? 0 : 3));
    s.listen({ port: Number(process.argv[1]), host: "127.0.0.1", exclusive: true }, () => s.close(() => process.exit(1)));
  ' "$1" >/dev/null 2>&1
  [ $? -ne 1 ]
}
port_owned_by_job() {
  local pid; pid="$(job_pid)"
  [ -n "$pid" ] && port_listeners "$1" | grep -qx "$pid"
}
# Ports already promised to other agents' Chrome LaunchAgents (loaded or not).
reserved_ports() {
  local f
  for f in "$LAUNCH_AGENTS_DIR"/com.clawcode.chrome-*.plist; do
    [ -f "$f" ] || continue
    [ "$f" = "$PLIST" ] && continue
    plist_port "$f"
  done
}
pick_port() {
  local existing="" start p tries=0 reserved
  [ -f "$PLIST" ] && existing="$(plist_port "$PLIST")"
  if [ -z "$OPT_PORT" ] && [ -n "$existing" ]; then
    if ! port_busy "$existing" || port_owned_by_job "$existing"; then
      printf '%s\n' "$existing"; return 0
    fi
    printf 'warn  port %s (from %s) is taken by another process; picking another\n' "$existing" "$(tilde "$PLIST")" >&2
  fi
  start="${OPT_PORT:-$DEFAULT_PORT}"
  reserved=" $(reserved_ports | tr '\n' ' ') "
  p="$start"
  while [ "$tries" -lt "$PORT_SCAN_LIMIT" ] && [ "$p" -le 65535 ]; do
    case "$reserved" in
      *" $p "*) ;;
      *)
        if ! port_busy "$p"; then printf '%s\n' "$p"; return 0; fi
        if [ "$p" = "$existing" ] && port_owned_by_job "$p"; then printf '%s\n' "$p"; return 0; fi ;;
    esac
    p=$((p + 1)); tries=$((tries + 1))
  done
  return 1
}
current_port() {
  local p="$OPT_PORT"
  [ -z "$p" ] && [ -f "$PLIST" ] && p="$(plist_port "$PLIST")"
  printf '%s' "${p:-$DEFAULT_PORT}"
}

cdp_json() { curl -fsS --max-time "${2:-3}" "http://127.0.0.1:$1/json/version" 2>/dev/null; }
cdp_browser() {
  local j; j="$(cdp_json "$1")" || return 1
  if have jq; then printf '%s' "$j" | jq -r '.Browser // empty' 2>/dev/null
  else printf '%s\n' "$j" | sed -n 's/.*"Browser"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1; fi
}
wait_for_cdp() {
  local i=0
  while ! cdp_json "$1" 2 >/dev/null; do
    [ "$i" -ge "$(( $2 * 2 ))" ] && return 1
    sleep 0.5; i=$((i + 1))
  done
  return 0
}

check_owner() {
  [ -f "$OWNER_FILE" ] || return 0
  local owner; owner="$(head -n 1 "$OWNER_FILE" 2>/dev/null)"
  [ -z "$owner" ] || [ "$owner" = "$WORKSPACE_PHYS" ] && return 0
  if [ -d "$owner" ]; then
    die 3 "slug '$SLUG' already belongs to another agent workspace ($owner); rerun with --slug <other-name>"
  fi
  warn "slug '$SLUG' was owned by $owner, which no longer exists; taking it over"
}
write_owner() { printf '%s\n' "$WORKSPACE_PHYS" > "$OWNER_FILE"; }

# --- peekaboo helpers ---------------------------------------------------------
peekaboo_version_of() { "$1" --version 2>/dev/null | sed -n 's/^Peekaboo v\{0,1\}\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9A-Za-z.+-]*\).*/\1/p' | head -n 1; }
signing_team() { codesign -dv --verbose=2 "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p' | head -n 1; }
verify_binary() {
  codesign --verify --strict "$1" >/dev/null 2>&1 || { err "codesign --verify failed for $(tilde "$1")"; return 1; }
  local team; team="$(signing_team "$1")"
  [ "$team" = "$PEEKABOO_TEAM_ID" ] || { err "unexpected signing team '${team:-none}' for $(tilde "$1") (expected $PEEKABOO_TEAM_ID)"; return 1; }
}
verify_app() {   # $1 = .app path, $2 = "quiet" to suppress messages
  local app="$1" quiet="${2:-}" team sp
  if ! codesign --verify --deep --strict "$app" >/dev/null 2>&1; then
    [ -n "$quiet" ] || err "codesign --verify --deep --strict failed for $(tilde "$app")"; return 1
  fi
  team="$(signing_team "$app")"
  if [ "$team" != "$PEEKABOO_TEAM_ID" ]; then
    [ -n "$quiet" ] || err "unexpected signing team '${team:-none}' (expected $PEEKABOO_TEAM_ID)"; return 1
  fi
  if ! sp="$(spctl --assess --type execute -vv "$app" 2>&1)"; then
    [ -n "$quiet" ] || err "Gatekeeper (spctl) rejected $(tilde "$app"): $(printf '%s' "$sp" | head -n 1)"; return 1
  fi
  case "$sp" in *"Notarized Developer ID"*) ;; *) [ -n "$quiet" ] || err "not notarized: $(printf '%s' "$sp" | tr '\n' ' ')"; return 1 ;; esac
  case "$sp" in *"($PEEKABOO_TEAM_ID)"*) ;; *) [ -n "$quiet" ] || err "Gatekeeper origin is not team $PEEKABOO_TEAM_ID"; return 1 ;; esac
  [ -n "$quiet" ] || ok "signature: Developer ID, team $PEEKABOO_TEAM_ID, notarized (codesign + spctl)"
}
app_version() { have plutil && plutil -extract CFBundleShortVersionString raw -o - "$1/Contents/Info.plist" 2>/dev/null; }
report_path_peekaboo() {
  local other ver
  other="$(command -v peekaboo 2>/dev/null || true)"
  [ -n "$other" ] && [ "$other" != "$PEEKABOO_BIN" ] || return 0
  ver="$(peekaboo_version_of "$other")"
  info "peekaboo on PATH: $(tilde "$other") (${ver:-version unknown}); left untouched, the agent calls the private copy by full path"
}

# --- MCP helpers --------------------------------------------------------------
MCP_OUT="" MCP_CMD="" MCP_ARGS="" MCP_SCOPE="" MCP_STATUS=""
mcp_lookup() {   # 0 = a server with this name is visible from the workspace
  MCP_OUT="" MCP_CMD="" MCP_ARGS="" MCP_SCOPE="" MCP_STATUS=""
  MCP_OUT="$(cd "$WORKSPACE_PHYS" && claude mcp get "$MCP_NAME" 2>&1)" || return 1
  MCP_CMD="$(printf '%s\n' "$MCP_OUT" | sed -n 's/^[[:space:]]*Command:[[:space:]]*//p' | head -n 1)"
  MCP_ARGS="$(printf '%s\n' "$MCP_OUT" | sed -n 's/^[[:space:]]*Args:[[:space:]]*//p' | head -n 1)"
  MCP_SCOPE="$(printf '%s\n' "$MCP_OUT" | sed -n 's/^[[:space:]]*Scope:[[:space:]]*//p' | head -n 1)"
  MCP_STATUS="$(printf '%s\n' "$MCP_OUT" | sed -n 's/^[[:space:]]*Status:[[:space:]]*//p' | head -n 1)"
  return 0
}
mcp_expected_args() { printf '%s' "-y @playwright/mcp@$PLAYWRIGHT_MCP_VERSION --cdp-endpoint http://127.0.0.1:$1"; }
# Ours = local scope, npx, a pinned @playwright/mcp aimed at a loopback CDP port.
mcp_is_ours() {
  case "$MCP_SCOPE" in Local*) ;; *) return 1 ;; esac
  [ "$MCP_CMD" = "npx" ] || return 1
  case "$MCP_ARGS" in *"@playwright/mcp@"*"--cdp-endpoint http://127.0.0.1:"*) return 0 ;; esac
  return 1
}

# ============================================================================
# subcommands
# ============================================================================

cmd_paths() {
  cat <<EOF
workspace=$WORKSPACE
slug=$SLUG
label=$LABEL
plist=$PLIST
clawcode_home=$CLAWCODE_HOME
profile=$PROFILE_DIR
owner_file=$OWNER_FILE
tools=$TOOLS_DIR
logs=$LOG_DIR
out_log=$OUT_LOG
err_log=$ERR_LOG
peekaboo_prefix=$PEEKABOO_PREFIX
peekaboo_bin=$PEEKABOO_BIN
mcp_name=$MCP_NAME
default_port=$DEFAULT_PORT
playwright_mcp_version=$PLAYWRIGHT_MCP_VERSION
playwright_core_version=$PLAYWRIGHT_CORE_VERSION
peekaboo_version=$PEEKABOO_VERSION
peekaboo_team=$PEEKABOO_TEAM_ID
EOF
}

cmd_prereqs() {
  local browser_ok=1 peekaboo_ok=1 v nm
  if ! is_darwin; then
    err "platform: $(uname -s 2>/dev/null) (the separate browser + Mac setup is macOS-only)"
    printf 'result browser=no peekaboo=no\n'; printf 'prereqs: failed\n'; exit 4
  fi
  v="$(macos_version)"
  ok "macOS ${v:-unknown} ($(uname -m 2>/dev/null))"
  if [ -n "$v" ] && [ "$(macos_major)" -lt "$PEEKABOO_MIN_MACOS_MAJOR" ] 2>/dev/null; then
    warn "peekaboo: needs macOS $PEEKABOO_MIN_MACOS_MAJOR+"; peekaboo_ok=0
  fi
  if launchctl print "$GUI_DOMAIN" >/dev/null 2>&1; then ok "GUI session: $GUI_DOMAIN"
  else err "GUI session: none for this user (log in at the Mac; a LaunchAgent can't show Chrome over SSH only)"; browser_ok=0; fi
  if resolve_chrome; then ok "Chrome: $(chrome_version || echo '?') at $(tilde "$CHROME_BIN")"
  else err "Chrome: Google Chrome not found (install it from google.com/chrome, or pass --chrome <executable>)"; browser_ok=0; fi
  if have node; then
    nm="$(node_major)"
    if [ "${nm:-0}" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null; then ok "Node: $(node --version)"
    else err "Node: $(node --version 2>/dev/null) is too old (need $MIN_NODE_MAJOR+)"; browser_ok=0; peekaboo_ok=0; fi
    if [ "${nm:-0}" -lt "$PEEKABOO_MIN_NODE_MAJOR" ] 2>/dev/null; then
      warn "Node: Peekaboo's npm package declares Node $PEEKABOO_MIN_NODE_MAJOR+ (install works, npm prints an engine warning)"
    fi
  else
    err "Node: not found (install Node.js $PEEKABOO_MIN_NODE_MAJOR+ from nodejs.org)"; browser_ok=0; peekaboo_ok=0
  fi
  if have npm && have npx; then ok "npm: $(npm --version 2>/dev/null)"; else err "npm/npx: not found"; browser_ok=0; peekaboo_ok=0; fi
  have curl || { err "curl: not found"; browser_ok=0; }
  have launchctl || { err "launchctl: not found"; browser_ok=0; }
  if have claude; then ok "claude: $(claude --version 2>/dev/null | head -n 1)"
  else warn "claude: CLI not on PATH (needed to register the Playwright MCP)"; fi
  have codesign || { warn "codesign: not found (needed to verify Peekaboo)"; peekaboo_ok=0; }
  report_path_peekaboo
  printf 'result browser=%s peekaboo=%s\n' "$([ $browser_ok -eq 1 ] && echo yes || echo no)" "$([ $peekaboo_ok -eq 1 ] && echo yes || echo no)"
  if [ $browser_ok -eq 0 ] && [ $peekaboo_ok -eq 0 ]; then printf 'prereqs: failed\n'; exit 4; fi
  printf 'prereqs: ok\n'
}

cmd_pick_port() {
  have node || die 4 "node is required"
  pick_port || die 1 "no free port in $PORT_SCAN_LIMIT tries from ${OPT_PORT:-$DEFAULT_PORT}"
}

cmd_plist() {
  have node || die 4 "node is required"
  resolve_chrome || die 4 "Google Chrome not found (pass --chrome <executable>)"
  local port; port="$(pick_port)" || die 1 "no free port from ${OPT_PORT:-$DEFAULT_PORT}"
  render_plist "$port"
}

cmd_browser_install() {
  require_darwin
  local c; for c in launchctl curl node; do have "$c" || die 4 "$c is required"; done
  resolve_chrome || die 4 "Google Chrome not found (install it, or pass --chrome <path to the Chrome executable>)"
  check_owner
  local port; port="$(pick_port)" || die 1 "no free port in $PORT_SCAN_LIMIT tries from ${OPT_PORT:-$DEFAULT_PORT}"
  mkdir -p "$LAUNCH_AGENTS_DIR" "$LOG_DIR" "$BROWSER_ROOT" || die 1 "cannot create $(tilde "$CLAWCODE_HOME") directories"
  mkdir -p "$PROFILE_DIR" && chmod 700 "$PROFILE_DIR" || die 1 "cannot create $(tilde "$PROFILE_DIR")"

  local tmp="$BROWSER_ROOT/.$LABEL.plist.tmp.$$" changed=0
  render_plist "$port" > "$tmp" || { rm -f "$tmp"; die 1 "cannot write a temporary plist"; }
  if have plutil && ! plutil -lint -s "$tmp" >/dev/null 2>&1; then rm -f "$tmp"; die 1 "generated plist failed plutil -lint"; fi
  if [ -f "$PLIST" ] && [ "$(plist_fingerprint "$PLIST")" = "$(plist_fingerprint "$tmp")" ]; then
    rm -f "$tmp"
    ok "plist: unchanged ($(tilde "$PLIST"))"
  else
    if [ -f "$PLIST" ]; then
      cp -p "$PLIST" "$PLIST_BACKUP" 2>/dev/null && info "previous plist saved to $(tilde "$PLIST_BACKUP")"
    fi
    chmod 644 "$tmp" && mv -f "$tmp" "$PLIST" || { rm -f "$tmp"; die 1 "cannot write $(tilde "$PLIST")"; }
    changed=1
    ok "plist: written ($(tilde "$PLIST"), port $port)"
  fi

  launchctl enable "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  if job_loaded; then
    if [ $changed -eq 1 ]; then
      info "launchagent: reloading $LABEL (restarts the agent's Chrome; the profile is kept)"
      launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
      wait_unloaded 15 || die 1 "launchctl bootout $LABEL did not finish"
      launchctl bootstrap "$GUI_DOMAIN" "$PLIST" || die 1 "launchctl bootstrap failed for $(tilde "$PLIST")"
    elif [ -z "$(job_pid)" ]; then
      launchctl kickstart "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || warn "launchagent: kickstart failed"
      info "launchagent: was loaded but not running; started it"
    else
      ok "launchagent: $LABEL already loaded and running (pid $(job_pid))"
    fi
  else
    launchctl bootstrap "$GUI_DOMAIN" "$PLIST" || die 1 "launchctl bootstrap $GUI_DOMAIN failed (is this user logged in at the Mac?)"
    ok "launchagent: loaded $LABEL"
  fi

  if ! wait_for_cdp "$port" "$CDP_WAIT_SECONDS"; then
    die 1 "cdp: no answer on 127.0.0.1:$port after ${CDP_WAIT_SECONDS}s (see $(tilde "$ERR_LOG"))"
  fi
  local pid listeners
  pid="$(job_pid)"; listeners="$(port_listeners "$port" | tr '\n' ' ')"
  if [ -n "$pid" ] && printf '%s\n' $listeners | grep -qx "$pid"; then
    ok "cdp: 127.0.0.1:$port → $(cdp_browser "$port") (listener is $LABEL, pid $pid)"
  elif [ -n "$listeners" ]; then
    warn "cdp: 127.0.0.1:$port answers, but the listener (pid ${listeners% }) is not $LABEL (pid ${pid:-none})"
  else
    ok "cdp: 127.0.0.1:$port → $(cdp_browser "$port")"
  fi
  write_owner
  info "profile: $(tilde "$PROFILE_DIR") (a separate Chrome window with its own Dock icon)"
  printf 'result label=%s port=%s\n' "$LABEL" "$port"
  printf 'browser-install: ok\n'
}

cmd_cdp_check() {
  have curl || die 4 "curl is required"
  local port b; port="$(current_port)"
  if cdp_json "$port" 3 >/dev/null; then
    b="$(cdp_browser "$port")"
    ok "cdp: 127.0.0.1:$port → ${b:-CDP endpoint}"
    printf 'cdp-check: ok\n'
  else
    err "cdp: no answer on 127.0.0.1:$port"
    printf 'cdp-check: failed\n'; exit 1
  fi
}

cmd_tools_install() {
  have node && have npm || die 4 "node and npm are required"
  [ "$(node_major)" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null || die 4 "Node $MIN_NODE_MAJOR+ required (found $(node --version 2>/dev/null))"
  mkdir -p "$TOOLS_DIR" || die 1 "cannot create $(tilde "$TOOLS_DIR")"
  local pkg="$TOOLS_DIR/node_modules/playwright-core/package.json" v
  v="$(pkg_version "$pkg")"
  if [ "$v" = "$PLAYWRIGHT_CORE_VERSION" ]; then
    ok "playwright-core: $v already in $(tilde "$TOOLS_DIR")"
  else
    info "playwright-core: installing $PLAYWRIGHT_CORE_VERSION into $(tilde "$TOOLS_DIR")${v:+ (was $v)}"
    npm install --prefix "$TOOLS_DIR" --save-exact --no-fund --no-audit --no-update-notifier --loglevel=error \
      "playwright-core@$PLAYWRIGHT_CORE_VERSION" >/dev/null || die 1 "npm install playwright-core@$PLAYWRIGHT_CORE_VERSION failed"
    v="$(pkg_version "$pkg")"
    [ "$v" = "$PLAYWRIGHT_CORE_VERSION" ] || die 1 "playwright-core is ${v:-missing} after install (expected $PLAYWRIGHT_CORE_VERSION)"
    ok "playwright-core: $v installed (no browser downloads; it drives the agent's Chrome)"
  fi
  if cmp -s "$SMOKE_SCRIPT" "$TOOLS_DIR/cdp-smoke.mjs"; then
    ok "template: $(tilde "$TOOLS_DIR/cdp-smoke.mjs") up to date"
  else
    cp "$SMOKE_SCRIPT" "$TOOLS_DIR/cdp-smoke.mjs" || die 1 "cannot copy cdp-smoke.mjs"
    ok "template: $(tilde "$TOOLS_DIR/cdp-smoke.mjs") written"
  fi
  printf 'tools-install: ok\n'
}

cmd_mcp_register() {
  have claude || die 4 "claude CLI not on PATH; register by hand: claude mcp add --scope local $MCP_NAME -- npx -y @playwright/mcp@$PLAYWRIGHT_MCP_VERSION --cdp-endpoint http://127.0.0.1:$(current_port)"
  have npx || die 4 "npx is required"
  local port expected; port="$(current_port)"; expected="$(mcp_expected_args "$port")"
  if mcp_lookup; then
    if [ "$MCP_CMD" = "npx" ] && [ "$MCP_ARGS" = "$expected" ]; then
      ok "mcp: \"$MCP_NAME\" already registered (${MCP_SCOPE:-scope unknown}) → npx $expected"
      info "mcp status: ${MCP_STATUS:-unknown}"
      printf 'mcp-register: ok\n'; return 0
    fi
    if mcp_is_ours; then
      info "mcp: updating \"$MCP_NAME\" (was: $MCP_CMD $MCP_ARGS)"
      (cd "$WORKSPACE_PHYS" && claude mcp remove "$MCP_NAME" -s local >/dev/null 2>&1) || die 1 "claude mcp remove $MCP_NAME failed"
    else
      die 3 "mcp: another server named \"$MCP_NAME\" is already configured (${MCP_SCOPE:-unknown scope}, command: ${MCP_CMD:-?}); keep it and rerun with --mcp-name <other-name>"
    fi
  fi
  if [ "$F_NO_PREFETCH" -eq 0 ]; then
    if npx -y "@playwright/mcp@$PLAYWRIGHT_MCP_VERSION" --version >/dev/null 2>&1; then
      ok "mcp: @playwright/mcp@$PLAYWRIGHT_MCP_VERSION cached for npx"
    else
      warn "mcp: could not prefetch @playwright/mcp@$PLAYWRIGHT_MCP_VERSION (the first connection may be slow)"
    fi
  fi
  (cd "$WORKSPACE_PHYS" && claude mcp add --scope local "$MCP_NAME" -- npx -y "@playwright/mcp@$PLAYWRIGHT_MCP_VERSION" --cdp-endpoint "http://127.0.0.1:$port" >/dev/null 2>&1) \
    || die 1 "claude mcp add $MCP_NAME failed"
  ok "mcp: \"$MCP_NAME\" registered (local scope, this workspace only) → npx $expected"
  mcp_lookup && info "mcp status: ${MCP_STATUS:-unknown}"
  info "mcp: run /mcp (or start a new session) to load it"
  printf 'mcp-register: ok\n'
}

cmd_peekaboo_install() {
  require_darwin
  local mm; mm="$(macos_major)"
  [ "${mm:-0}" -ge "$PEEKABOO_MIN_MACOS_MAJOR" ] 2>/dev/null || die 4 "Peekaboo needs macOS $PEEKABOO_MIN_MACOS_MAJOR+ (this Mac: $(macos_version))"
  local c; for c in node npm codesign; do have "$c" || die 4 "$c is required"; done
  [ "$(node_major)" -ge "$PEEKABOO_MIN_NODE_MAJOR" ] 2>/dev/null \
    || warn "Node $(node --version 2>/dev/null): Peekaboo's npm package declares Node $PEEKABOO_MIN_NODE_MAJOR+; continuing"
  local v; v="$(pkg_version "$PEEKABOO_PKG_DIR/package.json")"
  if [ "$v" = "$PEEKABOO_VERSION" ]; then
    ok "peekaboo: package $v already in $(tilde "$PEEKABOO_PREFIX")"
  else
    mkdir -p "$PEEKABOO_PREFIX" || die 1 "cannot create $(tilde "$PEEKABOO_PREFIX")"
    info "peekaboo: installing @steipete/peekaboo@$PEEKABOO_VERSION into $(tilde "$PEEKABOO_PREFIX")${v:+ (was $v)}"
    npm install --prefix "$PEEKABOO_PREFIX" --save-exact --no-fund --no-audit --no-update-notifier --loglevel=error \
      "@steipete/peekaboo@$PEEKABOO_VERSION" >/dev/null || die 1 "npm install @steipete/peekaboo@$PEEKABOO_VERSION failed"
  fi
  # npm may skip the package's postinstall (it only does chmod +x): do it here.
  [ -f "$PEEKABOO_PKG_DIR/peekaboo" ] || die 1 "peekaboo binary missing in $(tilde "$PEEKABOO_PKG_DIR")"
  chmod +x "$PEEKABOO_PKG_DIR/peekaboo" || die 1 "cannot chmod +x the peekaboo binary"
  [ -f "$PEEKABOO_PKG_DIR/peekaboo-mcp.js" ] && chmod +x "$PEEKABOO_PKG_DIR/peekaboo-mcp.js"
  [ -x "$PEEKABOO_BIN" ] || die 1 "$(tilde "$PEEKABOO_BIN") missing after install"
  verify_binary "$PEEKABOO_PKG_DIR/peekaboo" || die 1 "the private Peekaboo failed verification and must not be used (remove $(tilde "$PEEKABOO_PREFIX"))"
  v="$(peekaboo_version_of "$PEEKABOO_BIN")"
  [ "$v" = "$PEEKABOO_VERSION" ] || die 1 "peekaboo --version reports '${v:-nothing}' (expected $PEEKABOO_VERSION)"
  ok "peekaboo: $v at $(tilde "$PEEKABOO_BIN") (Developer ID, team $PEEKABOO_TEAM_ID)"
  report_path_peekaboo
  printf 'peekaboo-install: ok\n'
}

PA_TMP=""
pa_cleanup() { [ -n "$PA_TMP" ] && [ -d "$PA_TMP" ] && rm -rf "$PA_TMP"; }
cmd_peekaboo_app() {
  require_darwin
  local c; for c in curl shasum ditto codesign spctl plutil; do have "$c" || die 4 "$c is required"; done
  local dest="$OPT_DEST"
  if [ -z "$dest" ]; then
    if [ -w /Applications ]; then dest=/Applications; else dest="$HOME/Applications"; fi
  fi
  mkdir -p "$dest" || die 1 "cannot create $(tilde "$dest")"
  local app="$dest/Peekaboo.app" cur=""
  if [ -d "$app" ]; then
    cur="$(app_version "$app")"
    if [ "$cur" = "$PEEKABOO_VERSION" ] && verify_app "$app" quiet; then
      ok "peekaboo-app: $cur already installed at $(tilde "$app") (signature verified)"
      printf 'peekaboo-app: ok\n'; return 0
    fi
    [ "$F_REPLACE" -eq 1 ] || die 3 "Peekaboo.app ${cur:-of unknown version} is already at $(tilde "$app"); not replaced (rerun with --replace)"
    if have pgrep && pgrep -x Peekaboo >/dev/null 2>&1; then die 3 "Peekaboo is running; quit it, then rerun"; fi
  fi
  PA_TMP="$(mktemp -d "${TMPDIR:-/tmp}/clawcode-peekaboo.XXXXXX")" || die 1 "mktemp failed"
  trap pa_cleanup EXIT
  local zip="Peekaboo-$PEEKABOO_VERSION.app.zip" base="$PEEKABOO_RELEASES/v$PEEKABOO_VERSION" expected actual
  curl -fsSL --retry 2 --max-time 60 -o "$PA_TMP/checksums.txt" "$base/checksums.txt" || die 1 "download failed: $base/checksums.txt"
  info "peekaboo-app: downloading $zip from github.com/openclaw/Peekaboo"
  curl -fsSL --retry 2 --max-time 900 -o "$PA_TMP/$zip" "$base/$zip" || die 1 "download failed: $base/$zip"
  expected="$(awk -v n="$zip" '$2 == n || $2 == ("*" n) { print $1; exit }' "$PA_TMP/checksums.txt")"
  [ -n "$expected" ] || die 1 "$zip is not listed in checksums.txt"
  actual="$(shasum -a 256 "$PA_TMP/$zip" | awk '{ print $1 }')"
  [ "$actual" = "$expected" ] || die 1 "sha256 mismatch for $zip (checksums.txt: $expected, file: $actual)"
  ok "sha256: $actual matches checksums.txt"
  mkdir "$PA_TMP/x" && ditto -x -k "$PA_TMP/$zip" "$PA_TMP/x" || die 1 "cannot unpack $zip"
  [ -d "$PA_TMP/x/Peekaboo.app" ] || die 1 "Peekaboo.app not found inside $zip"
  verify_app "$PA_TMP/x/Peekaboo.app" || die 1 "verification failed; nothing installed"
  local newv; newv="$(app_version "$PA_TMP/x/Peekaboo.app")"
  [ "$newv" = "$PEEKABOO_VERSION" ] || die 1 "downloaded app reports version '${newv:-?}' (expected $PEEKABOO_VERSION)"
  if [ -d "$app" ]; then mv "$app" "$PA_TMP/previous-Peekaboo.app" || die 1 "cannot move the old $(tilde "$app") aside"; fi
  if ! ditto "$PA_TMP/x/Peekaboo.app" "$app" || ! verify_app "$app" quiet; then
    rm -rf "$app"
    [ -d "$PA_TMP/previous-Peekaboo.app" ] && mv "$PA_TMP/previous-Peekaboo.app" "$app"
    die 1 "installing $(tilde "$app") failed; previous state restored"
  fi
  ok "peekaboo-app: $PEEKABOO_VERSION installed at $(tilde "$app")"
  info "peekaboo-app: optional menu-bar app (permission onboarding, visual feedback); the CLI works without it"
  printf 'peekaboo-app: ok\n'
}

cmd_smoke() {
  local failed=0 out rc port
  if [ "$F_PEEKABOO_ONLY" -eq 0 ]; then
    have node || die 4 "node is required"
    port="$(current_port)"
    if [ ! -f "$TOOLS_DIR/node_modules/playwright-core/package.json" ]; then
      err "browser: playwright-core missing in $(tilde "$TOOLS_DIR") (run tools-install)"; failed=1
    else
      out="$(node "$SMOKE_SCRIPT" --endpoint "http://127.0.0.1:$port" --tools-dir "$TOOLS_DIR" --url "${OPT_URL:-https://example.com}" 2>&1)"; rc=$?
      printf '%s\n' "$out"
      if [ $rc -eq 0 ]; then ok "browser: opened ${OPT_URL:-https://example.com} through 127.0.0.1:$port and closed the tab (Chrome keeps running)"
      else err "browser: smoke test failed (exit $rc)"; failed=1; fi
    fi
  fi
  if [ "$F_BROWSER_ONLY" -eq 0 ]; then
    if [ ! -x "$PEEKABOO_BIN" ]; then
      warn "peekaboo: not installed at $(tilde "$PEEKABOO_BIN")"
    else
      out="$("$PEEKABOO_BIN" permissions status 2>&1)"; rc=$?
      printf '%s\n' "$out" | sed 's/^/      /'
      if [ $rc -eq 0 ]; then ok "peekaboo: permissions status ran (grant anything missing in System Settings → Privacy & Security)"
      else warn "peekaboo: permissions status exited $rc; grant Screen Recording and Accessibility when macOS asks, then rerun"; fi
    fi
  fi
  [ $failed -eq 0 ] || { printf 'smoke: failed\n'; exit 1; }
  printf 'smoke: ok\n'
}

# --- AGENTS.md block ----------------------------------------------------------
block_sections() {
  local mode="$1" s=" header "
  case "$mode" in
    separate|both)
      if [ "$F_NO_BROWSER" -eq 0 ]; then
        s="${s}browser "
        [ "$F_NO_MCP" -eq 1 ] || s="${s}browser-mcp "
        s="${s}browser-tail "
      fi
      [ "$F_NO_PEEKABOO" -eq 1 ] || s="${s}mac " ;;
  esac
  case "$mode" in integrated|both) s="${s}integrated " ;; esac
  [ "$mode" = "both" ] && s="${s}both "
  printf '%srules ' "$s"
}
render_block() {
  local mode="$1" want
  want="$(block_sections "$mode")"
  [ -f "$TEMPLATE" ] || die 1 "template missing: $TEMPLATE"
  printf '%s (managed by /agent:computer; edits inside are replaced on the next setup) -->\n' "$BEGIN_MARK"
  CC_MODE="$mode" CC_LABEL="$LABEL" CC_PROFILE="$(tilde "$PROFILE_DIR")" CC_PORT="$(current_port)" \
  CC_MCP_NAME="$MCP_NAME" CC_TOOLS_DIR="$(tilde "$TOOLS_DIR")" CC_PEEKABOO_BIN="$(tilde "$PEEKABOO_BIN")" \
  CC_PEEKABOO_VERSION="$PEEKABOO_VERSION" \
  awk -v want="$want" '
    function repl(s, from, to,    out, i) {
      out = ""
      while ((i = index(s, from)) > 0) { out = out substr(s, 1, i - 1) to; s = substr(s, i + length(from)) }
      return out s
    }
    /^<!-- @section [a-z][a-z-]* -->$/ { sec = $3; next }
    /^<!-- @end -->$/ { sec = ""; next }
    sec != "" && index(want, " " sec " ") > 0 {
      line = $0
      line = repl(line, "{{MODE}}", ENVIRON["CC_MODE"])
      line = repl(line, "{{LABEL}}", ENVIRON["CC_LABEL"])
      line = repl(line, "{{PROFILE}}", ENVIRON["CC_PROFILE"])
      line = repl(line, "{{PORT}}", ENVIRON["CC_PORT"])
      line = repl(line, "{{MCP_NAME}}", ENVIRON["CC_MCP_NAME"])
      line = repl(line, "{{TOOLS_DIR}}", ENVIRON["CC_TOOLS_DIR"])
      line = repl(line, "{{PEEKABOO_BIN}}", ENVIRON["CC_PEEKABOO_BIN"])
      line = repl(line, "{{PEEKABOO_VERSION}}", ENVIRON["CC_PEEKABOO_VERSION"])
      print line
    }
  ' "$TEMPLATE"
  printf '%s\n' "$END_MARK"
}
count_begin() { awk -v b="$BEGIN_MARK" 'index($0, b) == 1 { n++ } END { print n + 0 }' "$1"; }
count_end() { awk -v e="$END_MARK" '$0 == e { n++ } END { print n + 0 }' "$1"; }
file_mode() {
  local m
  m="$(stat -c %a "$1" 2>/dev/null)"
  case "$m" in [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) printf '%s' "$m"; return 0 ;; esac
  m="$(stat -f %Lp "$1" 2>/dev/null)"
  case "$m" in [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) printf '%s' "$m"; return 0 ;; esac
  return 1
}
write_atomic() {   # $1 = target, stdin = content; keeps the target's mode
  local tmp="$1.tmp.$$" mode=""
  [ -f "$1" ] && mode="$(file_mode "$1")"
  cat > "$tmp" || { rm -f "$tmp"; return 1; }
  [ -n "$mode" ] && chmod "$mode" "$tmp"
  mv -f "$tmp" "$1" || { rm -f "$tmp"; return 1; }
}
first_line_of() { awk -v m="$2" -v exact="$3" '(exact == "1" && $0 == m) || (exact != "1" && index($0, m) == 1) { print NR; exit }' "$1"; }
cmd_agents_block() {
  local file="$WORKSPACE/AGENTS.md" mode="${OPT_MODE:-}" b="" e="" tmpblock="" new="" old=""
  case "$ACTION" in write|remove|print) ;; *) fail_args "agents-block needs write, remove or print" ;; esac
  if [ "$ACTION" != "remove" ]; then
    case "$mode" in integrated|separate|both) ;; *) fail_args "agents-block $ACTION needs --mode integrated|separate|both" ;; esac
  fi
  if [ "$ACTION" = "print" ]; then render_block "$mode"; return 0; fi
  [ -f "$file" ] || die 2 "AGENTS.md not found in $(tilde "$WORKSPACE") (run this inside the agent workspace)"
  b="$(count_begin "$file")"; e="$(count_end "$file")"
  if [ "$b" != "$e" ] || [ "$b" -gt 1 ]; then
    die 1 "AGENTS.md has $b begin / $e end computer markers; fix them by hand, then rerun"
  fi
  if [ "$b" -eq 1 ] && [ "$(first_line_of "$file" "$BEGIN_MARK" 0)" -ge "$(first_line_of "$file" "$END_MARK" 1)" ]; then
    die 1 "AGENTS.md computer markers are out of order; fix them by hand, then rerun"
  fi
  if [ "$ACTION" = "remove" ]; then
    if [ "$b" -eq 0 ]; then ok "agents-block: nothing to remove"; printf 'agents-block: ok\n'; return 0; fi
    awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
      skip { if ($0 == e) skip = 0; next }
      index($0, b) == 1 { if (held && prev != "") print prev; held = 0; skip = 1; next }
      { if (held) print prev; prev = $0; held = 1 }
      END { if (held) print prev }
    ' "$file" | write_atomic "$file" || die 1 "cannot write AGENTS.md"
    ok "agents-block: removed from $(tilde "$file")"
    printf 'agents-block: ok\n'; return 0
  fi
  tmpblock="$(mktemp "${TMPDIR:-/tmp}/clawcode-block.XXXXXX")" || die 1 "mktemp failed"
  render_block "$mode" > "$tmpblock"
  if [ "$b" -eq 0 ]; then
    new="$(cat "$file"; [ -n "$(tail -c 1 "$file")" ] && printf '\n'; printf '\n'; cat "$tmpblock"; printf x)"
  else
    new="$(awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v blk="$tmpblock" '
      skip { if ($0 == e) skip = 0; next }
      index($0, b) == 1 { while ((getline l < blk) > 0) print l; close(blk); skip = 1; next }
      { print }
    ' "$file"; printf x)"
  fi
  rm -f "$tmpblock"
  new="${new%x}"
  old="$(cat "$file"; printf x)"; old="${old%x}"
  if [ "$new" = "$old" ]; then
    ok "agents-block: unchanged in $(tilde "$file") (mode $mode)"
  else
    printf '%s' "$new" | write_atomic "$file" || die 1 "cannot write AGENTS.md"
    ok "agents-block: written to $(tilde "$file") (mode $mode)"
  fi
  printf 'agents-block: ok\n'
}

cmd_record() {
  local mode="${OPT_MODE:-}" browser=false peekaboo=false port mcp=true
  [ "$F_NO_MCP" -eq 1 ] && mcp=false
  case "$mode" in integrated|separate|both|off) ;; *) fail_args "record needs --mode integrated|separate|both|off" ;; esac
  if [ "$mode" = "separate" ] || [ "$mode" = "both" ]; then
    [ "$F_NO_BROWSER" -eq 1 ] || browser=true
    [ "$F_NO_PEEKABOO" -eq 1 ] || peekaboo=true
  fi
  port="$(current_port)"
  if [ "$browser" = true ]; then
    printf '{"mode":"%s","slug":"%s","browser":{"enabled":true,"port":%s,"mcp":%s,"mcpName":"%s"},"peekaboo":{"enabled":%s,"version":"%s"}}\n' \
      "$mode" "$SLUG" "$port" "$mcp" "$MCP_NAME" "$peekaboo" "$PEEKABOO_VERSION"
  else
    printf '{"mode":"%s","slug":"%s","browser":{"enabled":false},"peekaboo":{"enabled":%s,"version":"%s"}}\n' \
      "$mode" "$SLUG" "$peekaboo" "$PEEKABOO_VERSION"
  fi
}

cmd_status() {
  local pid="" port="" b="" listeners="" v="" app="" cfgmode=""
  if [ -f "$WORKSPACE/agent-config.json" ] && have jq; then
    cfgmode="$(jq -r '.computer.mode // empty' "$WORKSPACE/agent-config.json" 2>/dev/null)"
  fi
  info "mode: ${cfgmode:-not recorded} (agent-config.json computer.mode)"
  local owner=""
  [ -f "$OWNER_FILE" ] && owner="$(head -n 1 "$OWNER_FILE" 2>/dev/null)"
  if [ -n "$owner" ] && [ "$owner" != "$WORKSPACE_PHYS" ] && [ -d "$owner" ]; then
    warn "slug '$SLUG' belongs to another agent workspace ($owner): the browser below is that agent's; pass this agent's --slug"
  fi
  if ! is_darwin; then info "platform: $(uname -s 2>/dev/null) (the separate setup is macOS-only)"; printf 'status: ok\n'; return 0; fi
  if [ "$F_PEEKABOO_ONLY" -eq 0 ]; then
    if [ -f "$PLIST" ]; then
      port="$(plist_port "$PLIST")"; port="${port:-$DEFAULT_PORT}"
      if job_loaded; then
        pid="$(job_pid)"
        if [ -n "$pid" ]; then ok "launchagent: $LABEL loaded, running (pid $pid)"
        else warn "launchagent: $LABEL loaded, Chrome not running (launchctl kickstart $GUI_DOMAIN/$LABEL)"; fi
      else
        err "launchagent: $LABEL not loaded (launchctl bootstrap $GUI_DOMAIN \"$(tilde "$PLIST")\")"
      fi
      if b="$(cdp_browser "$port")" && [ -n "$b" ]; then
        listeners="$(port_listeners "$port" | tr '\n' ' ')"
        if [ -n "${pid:-}" ] && printf '%s\n' $listeners | grep -qx "$pid"; then ok "cdp: 127.0.0.1:$port → $b (listener is $LABEL)"
        elif [ -n "$listeners" ]; then warn "cdp: 127.0.0.1:$port → $b, but the listener (pid ${listeners% }) is not $LABEL"
        else ok "cdp: 127.0.0.1:$port → $b"; fi
      else
        err "cdp: no answer on 127.0.0.1:$port"
      fi
      if [ -d "$PROFILE_DIR" ]; then ok "profile: $(tilde "$PROFILE_DIR")"; else warn "profile: $(tilde "$PROFILE_DIR") missing (Chrome recreates it empty)"; fi
    else
      info "launchagent: not installed ($(tilde "$PLIST"))"
      port="$(current_port)"
    fi
    v="$(pkg_version "$TOOLS_DIR/node_modules/playwright-core/package.json")"
    if [ -n "$v" ]; then ok "tools: playwright-core $v in $(tilde "$TOOLS_DIR")"; else info "tools: playwright-core not installed"; fi
    if [ "$F_NO_MCP" -eq 0 ] && have claude; then
      if mcp_lookup; then
        if [ "$MCP_CMD" = "npx" ] && [ "$MCP_ARGS" = "$(mcp_expected_args "$port")" ]; then
          ok "mcp: \"$MCP_NAME\" (${MCP_SCOPE:-?}) → 127.0.0.1:$port · ${MCP_STATUS:-status unknown}"
        elif mcp_is_ours; then
          warn "mcp: \"$MCP_NAME\" points elsewhere ($MCP_ARGS); rerun mcp-register"
        else
          info "mcp: \"$MCP_NAME\" exists but is not the agent's browser MCP (${MCP_SCOPE:-?})"
        fi
      else
        info "mcp: \"$MCP_NAME\" not registered for this workspace"
      fi
    fi
  fi
  if [ "$F_BROWSER_ONLY" -eq 0 ]; then
    if [ -x "$PEEKABOO_BIN" ]; then
      v="$(peekaboo_version_of "$PEEKABOO_BIN")"
      if [ "$v" = "$PEEKABOO_VERSION" ]; then ok "peekaboo: $v at $(tilde "$PEEKABOO_BIN")"
      else warn "peekaboo: ${v:-unreadable version} at $(tilde "$PEEKABOO_BIN") (expected $PEEKABOO_VERSION)"; fi
    else
      info "peekaboo: private copy not installed"
    fi
    for app in "/Applications/Peekaboo.app" "$HOME/Applications/Peekaboo.app"; do
      [ -d "$app" ] && info "peekaboo-app: $(app_version "$app" || echo '?') at $(tilde "$app")"
    done
    report_path_peekaboo
  fi
  if [ -f "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.anthropic.claude_code_browser_extension.json" ]; then
    info "integrated: Claude in Chrome native host present (enabled at least once; check /chrome)"
  else
    info "integrated: Claude in Chrome not set up from Claude Code yet (/chrome)"
  fi
  printf 'status: ok\n'
}

cmd_disable() {
  require_darwin
  check_owner   # never stop, unregister or delete what belongs to another agent's slug
  if job_loaded; then
    launchctl bootout "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
    wait_unloaded 15 || die 1 "launchctl bootout $LABEL did not finish"
    ok "launchagent: unloaded $LABEL (the agent's Chrome is closed)"
  else
    info "launchagent: $LABEL not loaded"
  fi
  if [ -f "$PLIST" ]; then rm -f "$PLIST" || die 1 "cannot remove $(tilde "$PLIST")"; ok "plist: removed $(tilde "$PLIST")"
  else info "plist: none"; fi
  if [ "$F_KEEP_MCP" -eq 1 ]; then
    info "mcp: kept \"$MCP_NAME\" (--keep-mcp)"
  elif have claude; then
    if mcp_lookup; then
      if mcp_is_ours; then
        (cd "$WORKSPACE_PHYS" && claude mcp remove "$MCP_NAME" -s local >/dev/null 2>&1) || die 1 "claude mcp remove $MCP_NAME failed"
        ok "mcp: removed \"$MCP_NAME\" from this workspace (run /mcp to unload it)"
      else
        warn "mcp: \"$MCP_NAME\" is not the agent's browser MCP; left untouched"
      fi
    else
      info "mcp: \"$MCP_NAME\" not registered"
    fi
  else
    warn "mcp: claude CLI not on PATH; remove it by hand: claude mcp remove $MCP_NAME -s local"
  fi
  case "$PROFILE_DIR" in "$CLAWCODE_HOME/browser/"?*) ;; *) die 1 "refusing to touch unexpected profile path $PROFILE_DIR" ;; esac
  if [ "$F_DELETE_PROFILE" -eq 1 ]; then
    if have pgrep && pgrep -f -- "--user-data-dir=$PROFILE_DIR" >/dev/null 2>&1; then
      die 1 "a Chrome process still uses $(tilde "$PROFILE_DIR"); quit it, then rerun"
    fi
    rm -rf "$PROFILE_DIR" "$OWNER_FILE" "$PLIST_BACKUP" && ok "profile: deleted $(tilde "$PROFILE_DIR") (logins are gone)"
  elif [ -d "$PROFILE_DIR" ]; then
    info "profile: kept $(tilde "$PROFILE_DIR") (logins stay; delete with --delete-profile)"
  fi
  case "$PEEKABOO_PREFIX" in "$CLAWCODE_HOME/"?*) ;; *) die 1 "refusing to touch unexpected path $PEEKABOO_PREFIX" ;; esac
  if [ "$F_REMOVE_PEEKABOO" -eq 1 ]; then
    rm -rf "$PEEKABOO_PREFIX" && ok "peekaboo: removed $(tilde "$PEEKABOO_PREFIX") (it was shared by every agent of this macOS user)"
  elif [ -d "$PEEKABOO_PREFIX" ]; then
    info "peekaboo: kept $(tilde "$PEEKABOO_PREFIX") (shared, inert without the AGENTS.md rules)"
  fi
  [ -d "$TOOLS_DIR" ] && info "tools: kept $(tilde "$TOOLS_DIR") (shared)"
  printf 'disable: ok\n'
}

# ============================================================================
parse_args "$@"
case "$CMD" in
  ''|-h|--help|help) usage; exit 0 ;;
esac
resolve_context
case "$CMD" in
  paths)            cmd_paths ;;
  prereqs)          cmd_prereqs ;;
  pick-port)        cmd_pick_port ;;
  plist)            cmd_plist ;;
  browser-install)  cmd_browser_install ;;
  cdp-check)        cmd_cdp_check ;;
  tools-install)    cmd_tools_install ;;
  mcp-register)     cmd_mcp_register ;;
  peekaboo-install) cmd_peekaboo_install ;;
  peekaboo-app)     cmd_peekaboo_app ;;
  smoke)            cmd_smoke ;;
  agents-block)     cmd_agents_block ;;
  record)           cmd_record ;;
  status)           cmd_status ;;
  disable)          cmd_disable ;;
  *)                fail_args "unknown subcommand: $CMD (see --help)" ;;
esac
