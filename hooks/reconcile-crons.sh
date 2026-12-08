#!/usr/bin/env bash
# reconcile-crons.sh — SessionStart hook for ClawCode.
# Injects identity, seeds cron registry, cleans up legacy marker, and emits a
# deterministic reconcile envelope for the agent to execute (CronList →
# CronCreate missing → adopt unknown → report).
#
# Failure-mode contract: NEVER blocks session start. Any error path exits 0
# with a warning on stderr. See docs/crons.md.
set -uo pipefail

# User-local bindirs first so jq installed to ~/.local/bin (pip --user,
# Homebrew on Linuxbrew, manual installs) is visible inside systemd user
# services, launchd LaunchAgents, and any other context that spawns the
# hook with a minimal inherited PATH. Without this, `command -v jq`
# returns empty and the hook silently drops into degraded mode.
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

AGENT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(dirname "$HOOK_DIR")}"
WRITEBACK="$PLUGIN_ROOT/skills/crons/writeback.sh"

MEMORY_DIR="$AGENT_ROOT/memory"
REGISTRY="$MEMORY_DIR/crons.json"
LEGACY_MARKER="$AGENT_ROOT/.crons-created"
RECONCILING_MARKER="$MEMORY_DIR/.reconciling"
OPENCLAW_CRON="${CLAWCODE_OPENCLAW_CRON:-$HOME/.openclaw/cron/jobs.json}"
IMPORT_BACKLOG="$AGENT_ROOT/IMPORT_BACKLOG.md"

fallback_warn() {
  echo "[clawcode] Reconcile hook failed (${1:-unknown}). Run /agent:crons reconcile manually once the REPL is up." >&2
  exit 0
}

# SessionStart payload (JSON on stdin): only `.source` is used — startup,
# resume, clear or compact. Never wait on an interactive terminal.
HOOK_INPUT=""
if [[ ! -t 0 ]]; then
  HOOK_INPUT=$(cat 2>/dev/null || true)
fi
SESSION_SOURCE=""
if [[ -n "$HOOK_INPUT" ]] && command -v jq >/dev/null 2>&1; then
  SESSION_SOURCE=$(printf '%s' "$HOOK_INPUT" | jq -r '.source // empty' 2>/dev/null || true)
fi

# --- 0. SESSION BANNER (every session, English, additive) ---
# Emits a 4-line header so the agent knows which ClawCode version it is
# running and where to find docs / issues. Version is read at runtime
# from plugin.json; never hardcoded (same pattern as skills/about/SKILL.md).
# Wording is purely functional support copy — no engagement asks — to
# stay clear of Anthropic's Software Directory Policy §4.C on
# promotional content.
CLAWCODE_VERSION=""
if command -v jq >/dev/null 2>&1; then
  CLAWCODE_VERSION=$(jq -r '.version // empty' "$PLUGIN_ROOT/.claude-plugin/plugin.json" 2>/dev/null || true)
fi
if [[ -z "$CLAWCODE_VERSION" ]]; then
  CLAWCODE_VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PLUGIN_ROOT/.claude-plugin/plugin.json" 2>/dev/null | head -1)
fi
CLAWCODE_VERSION="${CLAWCODE_VERSION:-unknown}"
cat <<BANNER
=== CLAWCODE v${CLAWCODE_VERSION} · MIT License ===
Docs + advanced config: https://github.com/crisandrews/ClawCode
If something misbehaves: run /agent:doctor.
Report issues or share feedback at the same link.

BANNER

# --- 1. BOOTSTRAP path (first run, no identity files yet) ---
if [[ -f "$AGENT_ROOT/BOOTSTRAP.md" ]]; then
  echo '[clawcode] BOOTSTRAP.md detected — this is a first run. Follow the BOOTSTRAP.md instructions to discover your identity.'
  exit 0
fi

# --- 2. IDENTITY INJECTION (preserve existing behavior) ---
echo '=== YOUR IDENTITY (you MUST embody this) ==='
cat "$AGENT_ROOT/SOUL.md" 2>/dev/null || true
echo ''
cat "$AGENT_ROOT/IDENTITY.md" 2>/dev/null || true
echo ''
echo '=== USER CONTEXT ==='
cat "$AGENT_ROOT/USER.md" 2>/dev/null || true
echo ''

# --- 3. JQ PRESENCE CHECK (degraded mode if jq absent) ---
if ! command -v jq >/dev/null 2>&1; then
  echo '[clawcode] WARNING: jq not installed. Cron persistence runs in degraded defaults-only mode.' >&2
  echo 'Install jq (macOS: brew install jq | Linux: apt install jq) for full registry behavior.' >&2
  cat <<'DEGRADED'

=== CLAWCODE RECONCILE (degraded — jq missing) ===
STEP 1: ToolSearch with query "select:CronList,CronCreate,CronDelete".
STEP 2: Call CronList. Scan output for the heartbeat and dreaming cron expressions.
STEP 3: If heartbeat is not present, call CronCreate with cron "*/30 * * * *", prompt "Run /agent:heartbeat", durable true, recurring true.
STEP 4: If dreaming is not present, call CronCreate with cron "0 3 * * *", prompt "Use the dream tool: dream(action=run)", durable true, recurring true.
STEP 5: Print "[clawcode] Reconcile done (degraded)".
DEGRADED
  exit 0
fi

# --- 4. SEED DEFAULTS / VALIDATE REGISTRY ---
# seed-defaults is idempotent when valid; when corrupt, writeback.sh quarantines
# to crons.json.corrupt-<ts> and rebuilds from defaults. Run unconditionally so
# every SessionStart guarantees a valid registry on exit.
if ! bash "$WRITEBACK" seed-defaults 2>&1; then
  fallback_warn "seed-defaults returned non-zero"
fi

# --- 4b. PRUNE EXPIRED ONE-SHOTS (best-effort; never blocks the reconcile) ---
# Tombstones recurring=false entries whose explicit targetEpoch already
# passed, so fired dated reminders stop being resurrected every session, and
# reports legacy date-shaped entries (created before targetEpoch existed) as
# suspects for the user to verify. Failures here must NOT route through
# fallback_warn — that would abort the envelope and skip the whole reconcile,
# strictly worse than reconciling with unpruned entries.
PRUNE_OUT=$(bash "$WRITEBACK" prune-expired 2>&1) || {
  echo "[clawcode] prune-expired failed (non-fatal): $PRUNE_OUT" >&2
  PRUNE_OUT=""
}
if [[ -n "$PRUNE_OUT" ]]; then
  PRUNED_LINES=$(printf '%s\n' "$PRUNE_OUT" | grep '^pruned key=' || true)
  SUSPECT_LINES=$(printf '%s\n' "$PRUNE_OUT" | grep '^suspect key=' || true)
  if [[ -n "$PRUNED_LINES" ]]; then
    echo "[clawcode] Pruned expired one-shot reminder(s) from the registry:"
    printf '%s\n' "$PRUNED_LINES" | sed 's/^/  /'
  fi
  if [[ -n "$SUSPECT_LINES" ]]; then
    echo "[clawcode] Date-shaped reminders that look already expired (NOT auto-removed — verify with the user, then /agent:crons delete <key>):"
    printf '%s\n' "$SUSPECT_LINES" | sed 's/^/  /'
  fi
fi

# --- 4c. MISSED ONE-SHOT REMINDERS (best-effort, independent of the envelope) ---
# prune-expired retires a one-shot whose time passed without firing as
# "missed" (hooks/cron-fired.sh stamps firedAt when Claude Code submits a
# reminder's prompt; Claude Code never catches up a one-shot that came due
# while it was closed). They are shown here until the user has been told
# (`writeback.sh missed --ack`). Skipped after /clear and compaction: the same
# Claude Code process may still be holding a prompt that came due while it
# was busy, and the heartbeat reports whatever is still missed later. At
# startup/resume nothing can still be queued, so no grace period applies.
if [[ "$SESSION_SOURCE" != "clear" && "$SESSION_SOURCE" != "compact" ]]; then
  MISSED_LINES=$(bash "$WRITEBACK" missed --grace 0 2>/dev/null | grep '^missed key=' || true)
  if [[ -n "$MISSED_LINES" ]]; then
    cat <<MISSED
=== CLAWCODE MISSED REMINDERS ===
These one-shot reminders never fired — Claude Code was not running (or was busy) at their time — and were taken off the schedule; nothing will send them later:
$(printf '%s\n' "$MISSED_LINES" | sed 's/^/  /')
Tell the user about each one now, in their language, on the channel the reminder was meant for when its prompt names one (for example: "Recordatorio perdido: <what>, debía salir el <due>"; the full prompt is printed by: bash "$WRITEBACK" missed --show <key>). If a reminder asked you to do something (send a message, run a task), do NOT do it on your own: say it did not run and offer to do it now. Outside the user's active hours (heartbeat.activeHours in agent-config.json) leave them for the heartbeat, which reports them inside the window. After telling the user, acknowledge each one so it is not reported again:
  bash "$WRITEBACK" missed --ack <key>

MISSED
  fi
fi

# --- 5. LEGACY MARKER CLEANUP (after we know registry exists) ---
if [[ -f "$REGISTRY" && -f "$LEGACY_MARKER" ]]; then
  rm -f "$LEGACY_MARKER" 2>/dev/null || true
fi

# --- 6. DETECT MIGRATION (progressive enhancement — silent unless evidence) ---
MIGRATION_NEEDED=0
MIGRATION_AGENT=""
if [[ -f "$IMPORT_BACKLOG" && -f "$OPENCLAW_CRON" ]]; then
  MIGRATION_ANSWERED=$(jq -r '.migration.openclawAnsweredAt // "null"' "$REGISTRY" 2>/dev/null || echo "null")
  if [[ "$MIGRATION_ANSWERED" == "null" ]]; then
    MIGRATION_AGENT=$(grep -m1 "^Agent:" "$IMPORT_BACKLOG" 2>/dev/null | sed 's/^Agent:[[:space:]]*//' || true)
    if [[ -n "$MIGRATION_AGENT" && -s "$OPENCLAW_CRON" ]]; then
      MIGRATION_NEEDED=1
    fi
  fi
fi

# --- 6b. FAST-PATH CHECK (DISABLED) ---
# This used to skip the envelope when every active entry already had a
# `harnessTaskId`. The assumption was: harnessTaskId means the cron is alive
# in the harness, so no need to recreate.
#
# BUG (verified empirically 2026-04-19 on Claude Code v2.1.114): harness
# `durable: true` is broken — every CronCreate response says "durable":false
# regardless of input. Crons die on /exit. The registry keeps the stale
# harnessTaskId from the dead session, so the fast-path mistakenly believes
# everything is bootstrapped and never re-emits the envelope. Crons never
# fire after restart even though the registry "knows" about them.
#
# Until upstream durable is fixed, the bash hook cannot distinguish "alive"
# from "stale" harness IDs (CronList is an agent tool, not callable here).
# So we always emit the envelope and let the agent's CronList check decide
# what to recreate. Cost: 1 extra CronList + at most N CronCreates per
# SessionStart, all of which are cheap and idempotent. Worth it to guarantee
# persistence works.
#
# When upstream durable lands, this fast-path can be re-enabled with a
# different staleness signal (e.g. comparing the registry's lastSeenAlive to
# the session start time, or a writeback-stamped sessionId).

# --- 7. COUNT THE EXPECTED SET ---
# Counted with jq, never `wc -l`: prompts may contain newlines, which made
# the old header report hundreds of "entries" for a few dozen reminders.
# The envelope deliberately carries counts only — no prompts. Listing every
# entry inline grew past what survives context compaction (large registries
# produced tens of KB and the steps got cut); the per-key arguments are
# fetched on demand with `writeback.sh recreate-args`.
COUNTS=""
if [[ -f "$REGISTRY" ]]; then
  COUNTS=$(jq -r '
    [ ([.entries[] | select(.paused == false and .tombstone == null)] | length),
      ([.entries[] | select(.paused == true and .tombstone == null)] | length),
      ([.entries[] | select(.tombstone != null)] | length) ] | @tsv
  ' "$REGISTRY" 2>/dev/null || true)
fi
EXPECTED_COUNT=0 PAUSED_COUNT=0 TOMBSTONED_COUNT=0
if [[ -n "$COUNTS" ]]; then
  read -r EXPECTED_COUNT PAUSED_COUNT TOMBSTONED_COUNT <<< "$COUNTS"
fi

if [[ -z "$EXPECTED_COUNT" || "$EXPECTED_COUNT" == "0" ]]; then
  echo '[clawcode] Cron registry has no expected entries. Nothing to reconcile.' >&2
  exit 0
fi

# --- 8. PLAN_ID (informational, for log traceability) ---
PLAN_ID=""
if command -v shasum >/dev/null 2>&1; then
  PLAN_ID=$(date +%s | shasum | cut -c1-8)
elif command -v sha256sum >/dev/null 2>&1; then
  PLAN_ID=$(date +%s | sha256sum | cut -c1-8)
else
  PLAN_ID=$(date +%s)
fi

# --- 9. RECURSION MARKER ---
# Not touched here any more: STEP 4 touches memory/.reconciling right before
# it replays registry crons, so a reconcile that never reaches STEP 4 (an
# interrupted or compacted session) leaves no marker suppressing ad-hoc
# CronCreate capture for the next 10 minutes. A STALE marker (>=10 min, the
# hooks' own expiry) left behind by an earlier session is cleared here; a
# fresh one may belong to a concurrent reconcile/import and is left alone.
if [[ -f "$RECONCILING_MARKER" ]]; then
  # GNU stat first, value-checked (BSD `stat -f` means --file-system on GNU).
  MARKER_MTIME=$(stat -c %Y "$RECONCILING_MARKER" 2>/dev/null || true)
  [[ "$MARKER_MTIME" =~ ^[0-9]+$ ]] || MARKER_MTIME=$(stat -f %m "$RECONCILING_MARKER" 2>/dev/null || true)
  if [[ "$MARKER_MTIME" =~ ^[0-9]+$ ]] && (( $(date +%s) - MARKER_MTIME >= 600 )); then
    rm -f "$RECONCILING_MARKER" 2>/dev/null || true
  fi
fi

# --- 10. BUILD ENVELOPE IN VARIABLE (read -d '' avoids $()-paren-matching bug) ---
# Note: steps use "first/second/third" instead of a)/b)/c) to avoid paren
# parsing inside $() wrapping. Envelope is written to a single variable so
# emission is atomic (either the whole thing or nothing). See plan §Delta #10.
ENVELOPE=""
IFS='' read -r -d '' ENVELOPE <<ENV || true

=== CLAWCODE RECONCILE ===
PLAN_ID: $PLAN_ID
EXPECTED: $EXPECTED_COUNT active reminder(s) in memory/crons.json ($PAUSED_COUNT paused, $TOMBSTONED_COUNT deleted — both skipped).

The cron registry at memory/crons.json is the source of truth; this envelope carries counts only. Execute the following steps in order.

IMPORTANT: these steps are a SINGLE unit of work. If you reply to an interleaved message mid-reconcile, you MUST resume at the next pending STEP in the same turn — never end the turn while the last audit reports orphaned>0 and STEP 5's retry has not run. Until then you are NOT done.

STEP 1: Call ToolSearch with query "select:CronList,CronCreate,CronDelete".
STEP 2: Call CronList. ClawCode's PostToolUse hook audits the result by itself and adds a "[clawcode] CronList auto-audit" block next to the output — do NOT pipe the listing to audit yourself. The audit matches jobs to entries by task id, refreshes lastSeenAlive, relinks entries that survived under a new id, persists the result, and prints "orphan key=…" / "blocked key=…" lines plus "audit: alive=K/N orphaned=X relinked=L blocked=B unknown=M".
STEP 3: Read that block. Only if it is missing (hooks not running), pipe the FULL CronList output (verbatim) to: bash $WRITEBACK audit — it prints the same lines.
        "blocked key=" lines mark entries with AMBIGUOUS live duplicates — NEVER recreate those (it would add a third copy); report them in STEP 7.
        If the block says "auto-audit FAILED" (or audit exits 4: unparseable CronList / blank input), STOP — create nothing, skip to STEP 7 and report the drift to the user instead of a summary.
STEP 4: If the audit reported orphaned=0, skip to STEP 6. Otherwise first run: touch "$RECONCILING_MARKER"
        (it lets registry crons through the cron-from.sh gate and keeps PostToolUse from capturing them as new reminders). Then for EACH "orphan key=" line (orphan lines ONLY — never blocked lines):
        - Run: bash $WRITEBACK recreate-args --key <key>
          It prints one JSON line {"key","cron","prompt","recurring","durable"}. Pass its cron, prompt and recurring values to CronCreate verbatim, JSON-decoded (a \n inside the prompt is a line break) — never retype, shorten or translate the prompt — with durable=true.
        - Capture the 8-hex id from the CronCreate response ("Scheduled recurring job <id>" / "Scheduled one-shot task <id>").
        - Run: bash $WRITEBACK set-alive --key <key> --harness-task-id <id>
        - If one CronCreate fails, CONTINUE with the remaining entries; report failures in STEP 7.
STEP 5: If STEP 4 ran: call CronList again and read the new audit block (same as STEP 3). If it STILL reports orphaned>0, repeat STEP 4 once for exactly the remaining orphan keys, then call CronList once more.
STEP 6: If the latest audit reported unknown>0 AND blocked=0: pipe the latest CronList output to: bash $WRITEBACK adopt-unknown
        (it adopts only jobs whose full prompt and schedule are recoverable from CronList, and prints "skipped id=… reason=…" for the rest), then call CronList one final time so the persisted audit state is current.
        If blocked>0, SKIP adoption entirely — adopting ambiguous live duplicates would cement them as separate reminders.
STEP 7: Print one line, quoting the LAST audit summary line verbatim:
        [clawcode] Reconcile $PLAN_ID done: <last audit line> recreated=<N> failed=<F>
        If orphaned>0 remains, additionally tell the user in plain language: "<X> reminder(s) could not be re-created — run /agent:crons reconcile or /agent:doctor."
        If blocked>0, additionally tell the user: "<B> reminder(s) have ambiguous live duplicates in the harness — review with /agent:crons list, then link the right one (bash $WRITEBACK set-alive --key <key> --harness-task-id <id>) or delete the extras with CronDelete."
STEP 8: Remove the recursion marker (also when STEP 4 was skipped): rm -f "$RECONCILING_MARKER"
ENV

# --- 11. MIGRATION OFFER (conditional, appended to same envelope) ---
if [[ $MIGRATION_NEEDED -eq 1 ]]; then
  MIGRATION_BLOCK=""
  IFS='' read -r -d '' MIGRATION_BLOCK <<MIG || true

STEP 9 (MIGRATION OFFER — IMPORT_BACKLOG.md and OpenClaw source both present; migration not yet answered):
After STEPS 1-8 complete, call AskUserQuestion with:
  question: "Detecté que este workspace tenía crons del agente $MIGRATION_AGENT que se perdieron por un bug en versiones anteriores. ¿Los re-importo ahora?"
  header: "Migración"
  options:
    - label: "Sí, re-importar ahora"
      description: "Corre /agent:crons import con la fuente original (~/.openclaw/cron/jobs.json). Los reminders quedan registrados para sobrevivir cierres de sesión."
    - label: "Después"
      description: "No preguntar ahora. Podés correr /agent:crons manualmente cuando quieras."
    - label: "No, nunca"
      description: "Marca el workspace como 'no migrar'. No se vuelve a preguntar."

Based on the user's answer:
  "Sí, re-importar ahora" → run /agent:crons import, then: bash $WRITEBACK migration-mark --value imported
  "Después" → do nothing (hook will re-offer next session).
  "No, nunca" → bash $WRITEBACK migration-mark --value declined
MIG
  ENVELOPE="$ENVELOPE$MIGRATION_BLOCK"
fi

# --- 12. EMIT ENVELOPE ATOMICALLY ---
if [[ -n "$ENVELOPE" ]]; then
  printf '%s\n' "$ENVELOPE"
else
  fallback_warn "envelope build produced empty string"
fi

exit 0
