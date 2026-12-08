#!/usr/bin/env bash
# cron-posttool.sh — PostToolUse hook for CronCreate, CronDelete and CronList.
# Captures ad-hoc cron creations into the registry automatically; tombstones
# deletes; and audits every CronList result against the registry so the model
# never has to paste the listing into `writeback.sh audit` itself (see the
# CronList section below). Runs in strict guard mode:
#
#   - Recursion guard (CronCreate ONLY): skip capture if memory/.reconciling
#     is fresh (<10 min) — reconcile/import/resume replay registry crons and
#     register them themselves. CronDelete is never suppressed: a delete is
#     the user's intent, and a suppressed delete left the entry active so the
#     next reconcile resurrected it. (PAUSE records the pause before its
#     CronDelete, so that delete matches no entry.)
#   - Idempotency: skip if harnessTaskId already tracked.
#   - Non-blocking: any failure exits 0 silently.
#
# See docs/crons.md for the full rationale.
set -uo pipefail

# See reconcile-crons.sh for the full rationale. Same PATH prefix so jq
# installed to ~/.local/bin is visible to this hook too.
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

AGENT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(dirname "$HOOK_DIR")}"
WRITEBACK="$PLUGIN_ROOT/skills/crons/writeback.sh"

MEMORY_DIR="$AGENT_ROOT/memory"
REGISTRY="$MEMORY_DIR/crons.json"
RECONCILING_MARKER="$MEMORY_DIR/.reconciling"
PENDING_LOG="$MEMORY_DIR/crons-pending.jsonl"
MAX_MARKER_AGE_SEC=600  # 10 minutes — stale marker is ignored

# Silent exit on any unexpected condition — hooks must never block.
command -v jq >/dev/null 2>&1 || exit 0

PAYLOAD=$(cat 2>/dev/null || true)
[[ -z "$PAYLOAD" ]] && exit 0

TOOL_NAME=$(printf '%s' "$PAYLOAD" | jq -r '.tool_name // empty' 2>/dev/null || true)
case "$TOOL_NAME" in
  CronCreate|CronDelete|CronList) ;;
  *) exit 0 ;;
esac

# --- CronList: retire done one-shots, audit, list missed reminders. ---
# The tool's structured result ({"jobs": [...]}: raw cron, FULL prompt) goes
# straight to `writeback.sh audit` (a text result, as older Claude Code
# versions may send, is passed as text). Order matters: prune-expired first,
# so a one-shot that fired or was missed is retired before the audit could
# call it an orphan and a repair re-created it for next year. The summary is
# returned to Claude as additionalContext next to the CronList output and is
# persisted in memory/crons.json (.audit), so the heartbeat, /agent:crons
# list, the reconcile envelope and /agent:doctor only call CronList and read
# it. Any failure is reported in the same block so the caller can fall back
# to piping the output by hand; nothing here ever blocks the tool call.
if [[ "$TOOL_NAME" == "CronList" ]]; then
  [[ -f "$REGISTRY" ]] || exit 0  # nothing to audit before SessionStart seeds the registry
  LISTING=$(printf '%s' "$PAYLOAD" | jq -r '
    .tool_response
    | if type == "string" then .
      elif type == "object" or type == "array" then tojson
      else empty end' 2>/dev/null || true)
  if [[ -z "$LISTING" ]]; then
    CONTEXT="[clawcode] CronList auto-audit did not run: the hook received no CronList result. Pipe the FULL CronList output to: bash \"$WRITEBACK\" audit"
  else
    # Ids live in this very listing: a one-shot still listed is queued, not
    # missed, even if its time passed (it waits for the current turn to end).
    LIVE_IDS=$(printf '%s' "$PAYLOAD" | jq -r '
      .tool_response
      | if type == "object" and ((.jobs // null) | type) == "array" then [.jobs[] | (.id? // empty) | strings]
        elif type == "array" then [.[] | (.id? // empty) | strings]
        elif type == "string" then [split("\n")[] | (capture("^(?<id>[0-9a-f]{8}) ").id? // empty)]
        else [] end
      | join(",")' 2>/dev/null || true)
    bash "$WRITEBACK" prune-expired --keep-ids "$LIVE_IDS" >/dev/null 2>&1 || true
    AUDIT_ERR_FILE=$(mktemp "${TMPDIR:-/tmp}/clawcode-audit.XXXXXX" 2>/dev/null || echo "")
    if [[ -n "$AUDIT_ERR_FILE" ]]; then
      AUDIT_OUT=$(printf '%s' "$LISTING" | bash "$WRITEBACK" audit 2>"$AUDIT_ERR_FILE")
      AUDIT_CODE=$?
      AUDIT_ERR=$(head -c 600 "$AUDIT_ERR_FILE" 2>/dev/null || true)
      rm -f "$AUDIT_ERR_FILE" 2>/dev/null || true
    else
      AUDIT_OUT=$(printf '%s' "$LISTING" | bash "$WRITEBACK" audit 2>/dev/null)
      AUDIT_CODE=$?
      AUDIT_ERR=""
    fi
    MISSED_OUT=$(bash "$WRITEBACK" missed 2>/dev/null | grep '^missed key=' || true)
    if [[ $AUDIT_CODE -eq 0 ]]; then
      CONTEXT="[clawcode] CronList auto-audit (PostToolUse hook; already saved to memory/crons.json — do NOT pipe this listing to writeback.sh audit):"
      CONTEXT="$CONTEXT"$'\n'"$AUDIT_OUT"
    elif [[ $AUDIT_CODE -eq 4 ]]; then
      CONTEXT="[clawcode] CronList auto-audit FAILED (exit 4, CronList shape not recognized; nothing was saved). Create nothing; report it to the user. writeback.sh said:"$'\n'"$AUDIT_ERR"
    else
      CONTEXT="[clawcode] CronList auto-audit did not complete (writeback.sh audit exit $AUDIT_CODE). Pipe the FULL CronList output to: bash \"$WRITEBACK\" audit"$'\n'"$AUDIT_ERR"
    fi
    if [[ -n "$MISSED_OUT" ]]; then
      CONTEXT="$CONTEXT"$'\n'"Missed one-shot reminders (never fired; tell the user, then: bash \"$WRITEBACK\" missed --ack <key>):"$'\n'"$MISSED_OUT"
    fi
  fi
  jq -nc --arg ctx "$CONTEXT" '{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $ctx}}' 2>/dev/null || true
  exit 0
fi

# --- Recursion guard: suppress CronCreate capture during reconcile/import. ---
if [[ "$TOOL_NAME" == "CronCreate" && -f "$RECONCILING_MARKER" ]]; then
  marker_mtime=$(stat -c %Y "$RECONCILING_MARKER" 2>/dev/null || stat -f %m "$RECONCILING_MARKER" 2>/dev/null || echo 0)
  now=$(date +%s)
  age=$((now - marker_mtime))
  if [[ $age -ge 0 && $age -lt $MAX_MARKER_AGE_SEC ]]; then
    exit 0
  fi
  # Stale: clean up and fall through.
  rm -f "$RECONCILING_MARKER" 2>/dev/null || true
fi

# --- Dispatch ---
if [[ "$TOOL_NAME" == "CronCreate" ]]; then
  CRON=$(printf '%s' "$PAYLOAD"       | jq -r '.tool_input.cron // empty'      2>/dev/null || true)
  PROMPT=$(printf '%s' "$PAYLOAD"     | jq -r '.tool_input.prompt // empty'    2>/dev/null || true)
  # NOT `.tool_input.recurring // true`: jq's `//` swallows boolean false, so
  # that idiom stored every one-shot as recurring=true — which made fired
  # one-shots invisible to writeback.sh prune-expired (it requires
  # recurring==false) and resurrected them on every reconcile.
  RECURRING=$(printf '%s' "$PAYLOAD"  | jq -r 'if (.tool_input | has("recurring")) then (.tool_input.recurring | tostring) else "true" end' 2>/dev/null || echo "true")

  [[ -z "$CRON" || -z "$PROMPT" ]] && exit 0

  # Extract 8hex task_id. The harness response shape changed across versions:
  #   v2.1.114+: tool_response is an object: {"id":"abc12345","humanSchedule":...,"durable":false}
  #   v2.1.113-: tool_response is a string: "Scheduled <id> (<cron>)",
  #              "Scheduled recurring job <id> ..." or "Scheduled one-shot task <id> ..."
  # Try object form first (modern), fall back to string regex (legacy).
  TASK_ID=$(printf '%s' "$PAYLOAD" | jq -r '.tool_response.id // empty' 2>/dev/null || true)
  if [[ -z "$TASK_ID" ]]; then
    RESPONSE=$(printf '%s' "$PAYLOAD" | jq -r '.tool_response | if type == "string" then . else tojson end' 2>/dev/null || true)
    if [[ "$RESPONSE" =~ Scheduled[[:space:]]+((recurring|one-shot)[[:space:]]+(job|task)[[:space:]]+)?([0-9a-f]{8}) ]]; then
      TASK_ID="${BASH_REMATCH[4]}"
    fi
  fi
  [[ -z "$TASK_ID" ]] && exit 0  # No task_id found → tool may have failed; do nothing.

  # Idempotency check: skip if harnessTaskId already tracked under any key.
  if [[ -f "$REGISTRY" ]]; then
    if jq -e --arg id "$TASK_ID" '.entries | any(.harnessTaskId == $id)' "$REGISTRY" >/dev/null 2>&1; then
      exit 0
    fi
  fi

  # Audit trail.
  mkdir -p "$MEMORY_DIR" 2>/dev/null || true
  printf '{"ts":"%s","tool":"CronCreate","task_id":"%s","cron":%s,"prompt":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$TASK_ID" \
    "$(printf '%s' "$CRON"   | jq -Rs .)" \
    "$(printf '%s' "$PROMPT" | jq -Rs .)" \
    >> "$PENDING_LOG" 2>/dev/null || true

  # Explicit expiry metadata: bin/cron-from.sh stamps line 3 of
  # memory/.cron-last-stamp with the one-shot's target epoch (empty for
  # recurring). Trust it only when the stamp's cron matches the captured
  # cron — the same binding rule the pretool gate enforces. This is what
  # lets writeback.sh prune-expired retire fired one-shots instead of
  # reconcile resurrecting them a year later.
  TARGET_EPOCH=""
  STAMP_FILE="$MEMORY_DIR/.cron-last-stamp"
  if [[ -f "$STAMP_FILE" ]]; then
    STAMP_CRON=$(sed -n 1p "$STAMP_FILE" 2>/dev/null || true)
    STAMP_TARGET=$(sed -n 3p "$STAMP_FILE" 2>/dev/null || true)
    if [[ "$STAMP_CRON" == "$CRON" && "$STAMP_TARGET" =~ ^[0-9]+$ ]]; then
      TARGET_EPOCH="$STAMP_TARGET"
    fi
  fi

  # Two explicit invocations instead of a ${VAR:+...} conditional expansion:
  # bash word-splits that correctly (two argv words) but zsh would pass a
  # single "--target-epoch <n>" word — this hook is bash, but the explicit
  # form costs nothing and can't be mis-run or mis-read.
  if [[ -n "$TARGET_EPOCH" ]]; then
    bash "$WRITEBACK" upsert \
      --harness-task-id "$TASK_ID" \
      --source ad-hoc \
      --cron "$CRON" \
      --prompt "$PROMPT" \
      --recurring "$RECURRING" \
      --target-epoch "$TARGET_EPOCH" >/dev/null 2>&1 || exit 0
  else
    bash "$WRITEBACK" upsert \
      --harness-task-id "$TASK_ID" \
      --source ad-hoc \
      --cron "$CRON" \
      --prompt "$PROMPT" \
      --recurring "$RECURRING" >/dev/null 2>&1 || exit 0
  fi

elif [[ "$TOOL_NAME" == "CronDelete" ]]; then
  TASK_ID=$(printf '%s' "$PAYLOAD" | jq -r '.tool_input.id // empty' 2>/dev/null || true)
  [[ -z "$TASK_ID" ]] && exit 0

  # PostToolUse fires only after the tool succeeded (failures such as an
  # unknown id go to PostToolUseFailure), so tombstone unless the response
  # explicitly says the job was not cancelled. Response shapes seen so far:
  #   current: {"id":"<id>"} (+ "endedLoopWakeup"), shown as "Cancelled job <id>."
  #   earlier: {"cancelled":true,...} or text containing "Cancelled"
  # Requiring one specific success shape is what silently stopped deletes
  # from tombstoning when the harness switched to {"id":...}.
  VERDICT=$(printf '%s' "$PAYLOAD" | jq -r --arg id "$TASK_ID" '
    .tool_response as $r
    | ($r | if type == "string" then . else tojson end) as $text
    | if ($r | type) == "object" and (($r.cancelled == false) or ($r.error != null and $r.error != false)) then "failed"
      elif ($r | type) == "object" and ($r.id != null) and ($r.id != $id) then "failed"
      elif ($text | test("No scheduled job|not found|Cannot delete"; "i")) and ($text | test("Cancel+ed"; "i") | not) then "failed"
      else "ok" end
  ' 2>/dev/null || echo "ok")
  [[ "$VERDICT" == "failed" ]] && exit 0

  bash "$WRITEBACK" tombstone --harness-task-id "$TASK_ID" --reason cron-delete >/dev/null 2>&1 || exit 0
fi

exit 0
