#!/usr/bin/env bash
# writeback.sh — sole writer for memory/crons.json
# Called by hooks/reconcile-crons.sh, hooks/cron-posttool.sh, and skills/crons/SKILL.md.
# See docs/crons.md for the registry schema and the full lifecycle.
set -uo pipefail

# Same PATH prefix as the hooks so jq is visible when writeback.sh is
# invoked from a systemd/launchd context that strips ~/.local/bin from
# the inherited PATH. Callers in interactive shells are unaffected.
export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

AGENT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
MEMORY_DIR="$AGENT_ROOT/memory"
REGISTRY="$MEMORY_DIR/crons.json"
LOCK_DIR="$MEMORY_DIR/.crons-lock"
ERRORS_LOG="$MEMORY_DIR/crons-errors.jsonl"
SUBCMD="${1:-}"
shift || true

iso_now() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }

# --- BSD/GNU date shims (used by prune-expired's suspect report) ---
# Value-checked probes, GNU first: on GNU `date -r 1` means "mtime of a file
# named 1", so an exit-code-only probe misclassifies GNU as BSD when such a
# file exists in $PWD. Same convention as bin/cron-from.sh.
_detect_date_flavor() {
  if [[ "$(date -u -d "@1" +%s 2>/dev/null)" == "1" ]]; then echo gnu
  elif [[ "$(date -u -r 1 +%s 2>/dev/null)" == "1" ]]; then echo bsd
  else echo none; fi
}

_epoch_fmt() { # <epoch> <fmt>
  if [[ "$DATE_FLAVOR" == "bsd" ]]; then
    date -r "$1" +"$2" 2>/dev/null
  else
    date -d "@$1" +"$2" 2>/dev/null
  fi
}

_parse_local_to_epoch() { # "YYYY-MM-DD HH:MM" (host-local time)
  if [[ "$DATE_FLAVOR" == "bsd" ]]; then
    date -j -f "%Y-%m-%d %H:%M" "$1" +%s 2>/dev/null
  else
    date -d "$1" +%s 2>/dev/null
  fi
}

# Refresh the .reconciling marker ONLY while it is still fresh (<10 min,
# matching hooks/cron-pretool.sh MAX_RECONCILE_AGE_SEC). A blind touch would
# resurrect a STALE marker left by a crashed reconcile — silently reopening
# the CronCreate stamp bypass and the PostToolUse capture suppression for
# whoever runs set-alive/audit next (e.g. a routine LIST). Stale markers are
# left alone; cron-pretool removes them on its next gated call.
_refresh_reconciling_if_fresh() {
  local marker="$MEMORY_DIR/.reconciling"
  [[ -f "$marker" ]] || return 0
  local marker_mtime now_s age
  marker_mtime=$(stat -c %Y "$marker" 2>/dev/null || stat -f %m "$marker" 2>/dev/null || echo 0)
  now_s=$(date +%s)
  age=$((now_s - marker_mtime))
  if [[ $age -ge 0 && $age -lt 600 ]]; then
    touch "$marker" 2>/dev/null || true
  fi
}

ensure_memory_dir() {
  mkdir -p "$MEMORY_DIR"
}

# --- CronList parsing (shared by audit + adopt-unknown) ---------------------
# Claude Code has printed two CronList shapes, one line per job:
#   old: <8hex> — <cron-expr> (recurring|one-shot) [session-only|durable]: <full prompt>
#   new: <8hex> — <schedule> (recurring|one-shot)[ [session-only]][, next run <time>]: <prompt>
# In the new shape <schedule> is the cron rendered in words when Claude Code
# can ("Every 30 minutes", "Weekdays at 7:45 AM") and the raw cron otherwise;
# the tag is omitted for durable jobs, and the prompt is cut to its first line
# and ~80 columns with a trailing "…". Jobs are therefore matched by task id;
# the schedule and prompt text are informational, used only to relink an
# entry whose id was never recorded (see cmd_audit). An optional header line
# ("Scheduled tasks are turned off in this session…") is reported, not parsed
# as a job. Anything else that is not blank is genuine drift.
#
# The structured result is accepted too: a PostToolUse hook receives CronList's
# result as JSON, {"jobs": [{"id", "cron", "humanSchedule", "prompt",
# "recurring", "durable", "nextFireAt"}, …]} (or a bare array of jobs), with
# the raw cron and the FULL prompt — hooks/cron-posttool.sh pipes that here,
# so the model no longer has to paste the text listing into `audit`.
# "recurring" is there (true) for recurring jobs only: Claude Code leaves it
# out for one-shots, so anything but true is a one-shot. Input
# whose first character is "{" or "[" is read as JSON; a job without a string
# id, schedule or prompt (or any other shape) is drift, exactly like an
# unparseable text line.
JQ_CRONLIB='
def _ws: gsub("[\\s\u00a0\u2007\u202f]+"; " ") | sub("^ "; "") | sub(" $"; "");
def _pad2: tostring | if length < 2 then "0" + . else . end;
def cron_shaped:
  (_ws | split(" ")) as $f
  | ($f | length) == 5
    and ($f[0] | test("^[-0-9*/,]+$")) and ($f[1] | test("^[-0-9*/,]+$"))
    and ($f[2:] | all(test("^[-0-9A-Za-z*/,?#]+$")));
def _t12($m; $h):
  "\(if ($h % 12) == 0 then 12 else ($h % 12) end):\($m | _pad2) \(if $h < 12 then "AM" else "PM" end)";
def _days: ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
# Mirror of how Claude Code (2.1.33x) renders a cron in CronList. Only used to
# compare a registry cron with a schedule shown in words; unknown shapes stay raw.
def humanize:
  . as $raw
  | (_ws | split(" ")) as $n
  | if ($n | length) != 5 then $raw
    else
      $n[0] as $s | $n[1] as $o | $n[2] as $a | $n[3] as $u | $n[4] as $d
      | ($o == "*" and $a == "*" and $u == "*" and $d == "*") as $hourly
      | if $hourly and $s == "*" then "Every minute"
        elif $hourly and ($s | test("^\\*/[0-9]+$")) then
          ($s[2:] | tonumber) as $c | if $c == 1 then "Every minute" else "Every \($c) minutes" end
        elif ($s | test("^[0-9]+$")) and $hourly then
          ($s | tonumber) as $l | if $l == 0 then "Every hour" else "Every hour at :\($l | _pad2)" end
        elif ($s | test("^[0-9]+$")) and ($o | test("^\\*/[0-9]+$")) and $a == "*" and $u == "*" and $d == "*" then
          ($o[2:] | tonumber) as $l | ($s | tonumber) as $c
          | (if $c == 0 then "" else " at :\($c | _pad2)" end) as $p
          | if $l == 1 then "Every hour\($p)" else "Every \($l) hours\($p)" end
        elif (($s | test("^[0-9]+$")) | not) or (($o | test("^[0-9]+$")) | not) then $raw
        else
          ($s | tonumber) as $m | ($o | tonumber) as $h
          | if $a == "*" and $u == "*" and $d == "*" then "Every day at \(_t12($m; $h))"
            elif $a == "*" and $u == "*" and ($d | test("^[0-9]$")) then "Every \(_days[($d | tonumber) % 7]) at \(_t12($m; $h))"
            elif $a == "*" and $u == "*" and $d == "1-5" then "Weekdays at \(_t12($m; $h))"
            else $raw end
        end
    end;
# Inverse of humanize for adopt-unknown: a cron with the same meaning, or null.
def dehumanize:
  _ws as $h
  | if ($h | cron_shaped) then $h
    elif $h == "Every minute" then "* * * * *"
    elif ($h | test("^Every [0-9]+ minutes$")) then "*/\($h | capture("^Every (?<n>[0-9]+)").n) * * * *"
    elif $h == "Every hour" then "0 * * * *"
    elif ($h | test("^Every hour at :[0-9]{2}$")) then "\($h | capture(":(?<m>[0-9]{2})$").m | tonumber) * * * *"
    elif ($h | test("^Every [0-9]+ hours( at :[0-9]{2})?$")) then
      ($h | capture("^Every (?<n>[0-9]+) hours(?: at :(?<m>[0-9]{2}))?$")) as $c
      | "\(($c.m // "0") | tonumber) */\($c.n) * * *"
    elif ($h | test("^(Every day|Every (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)|Weekdays) at [0-9]{1,2}:[0-9]{2} ?[AaPp][Mm]$")) then
      ($h | capture("^(?<when>.+) at (?<hh>[0-9]{1,2}):(?<mm>[0-9]{2}) ?(?<ap>[AaPp][Mm])$")) as $c
      | ((($c.hh | tonumber) % 12) + (if ($c.ap | ascii_upcase) == "PM" then 12 else 0 end)) as $hour
      | (if $c.when == "Every day" then "*" elif $c.when == "Weekdays" then "1-5"
         else (_days | index($c.when[6:]) | tostring) end) as $dow
      | "\($c.mm | tonumber) \($hour) * * \($dow)"
    else null end;
def _jobre: "^(?<id>[0-9a-f]{8}) [\u2014\u2013-] (?<schedule>.+?) \\((?<kind>recurring|one-shot)\\)(?: \\[(?<tag>[^\\]]*)\\])?(?:, next run (?<next>.+?))?:(?: (?<prompt>.*))?$";
def parse_cronjobs:
  (if type == "object" and ((.jobs // null) | type) == "array" then .jobs
   elif type == "array" then .
   else null end) as $jobs
  | if $jobs == null then
      {rows: [], notes: [], bad: ["unrecognized CronList result: \(tojson | .[:160])"], empty: false, source: "json"}
    else
      reduce $jobs[] as $j ({rows: [], notes: [], bad: [], empty: (($jobs | length) == 0), source: "json"};
        if ($j | type) == "object" and (($j.id // null) | type) == "string" and ($j.id | length) > 0
           and ((($j.cron // $j.humanSchedule // null) | type) == "string")
           and ((($j.prompt // null) | type) == "string") then
          .rows += [{
            id: $j.id,
            schedule: (($j.cron // $j.humanSchedule) | _ws),
            cron: (if (($j.cron // "") | type) == "string" and ($j.cron // "" | cron_shaped) then ($j.cron | _ws) else null end),
            recurring: ($j.recurring == true),
            tag: (if $j.durable == true then "durable" else null end),
            nextRun: ($j.nextFireAt // null),
            prompt: $j.prompt,
            truncated: false
          }]
        else .bad += ["unrecognized CronList job: \($j | tojson | .[:160])"] end)
    end;
def parse_cronlist:
  split("\n")
  | map(sub("\r$"; "") | sub("[\\s\u00a0\u202f]+$"; ""))
  | map(select(test("\\S")))
  | reduce .[] as $line ({rows: [], notes: [], bad: [], empty: false};
      if ($line | test("^\\s*No scheduled jobs\\.?$")) then .empty = true
      elif ($line | test("^Scheduled tasks are turned off in this session")) then .notes += ["scheduled-tasks-disabled"]
      else
        ((($line | capture(_jobre)) // null)) as $m
        | if $m == null then .bad += [$line]
          else .rows += [{
            id: $m.id,
            schedule: ($m.schedule | _ws),
            cron: (if ($m.schedule | cron_shaped) then ($m.schedule | _ws) else null end),
            recurring: ($m.kind == "recurring"),
            tag: $m.tag,
            nextRun: $m.next,
            prompt: ($m.prompt // ""),
            truncated: (($m.prompt // "") | endswith("\u2026"))
          }] end
      end);
# Relink compatibility between a live row and a registry entry (no id match).
def _prompt_ok($r; $e):
  ($e.prompt // "" | _ws) as $full
  | ($r.prompt | _ws) as $shown
  | if $r.truncated then ($full | startswith($shown | sub("\u2026$"; "") | sub(" $"; "")))
    else $full == $shown end;
def _sched_ok($r; $e):
  ($e.cron // "" | _ws) as $c
  | ($r.schedule | _ws) as $s
  | ($c | humanize | _ws) as $words
  | if $s == $c then true
    elif ($s | cron_shaped) then false
    elif ($words | ascii_downcase) == ($s | ascii_downcase) then true
    elif ($words != $c) and ($s | test("^(Every |Weekdays at )"; "i")) then false
    else true end;
def compatible($r; $e): ($r.recurring == $e.recurring) and _sched_ok($r; $e) and _prompt_ok($r; $e);
# --- fired / missed one-shots (mark-fired, prune-expired, missed) ---
# When fire tracking began (.firedTracking.since, stamped by mark-fired the
# first time hooks/cron-fired.sh runs), as epoch seconds; null while it has
# not started (absent, or not a readable timestamp).
def _tracking_since:
  (.firedTracking | objects | .since | strings | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601?) // null;
# How early a one-shot may fire: Claude Code runs one-shots set for :00 or
# :30 up to 90 s early; twice that, to be safe.
def _early_s: 180;
# A one-shot is due once its targetEpoch is at most _early_s away. Entries
# without a targetEpoch (created before it existed) cannot be checked and
# count as due.
def _due($now): ((.targetEpoch // null) == null) or (.targetEpoch <= ($now + _early_s));
# The registry entry a submitted prompt ($raw, as typed or fired) fired, or
# null. Candidates: unfired, unpaused one-shots — active, or already retired
# as missed — whose prompt equals the submitted one (whitespace-insensitive).
# Cheap for ordinary prompts: no candidate, or a prompt far longer than any
# candidate, is decided before the prompt is normalized (gsub over a pasted
# 300 KB prompt takes jq tens of seconds). Preference: the active entry due
# most recently (targetEpoch <= now), then the earliest one due within the
# next 180 s (an early :00/:30 fire), then an active entry without a
# targetEpoch, then one prune-expired already retired as missed (it came due
# while the REPL was busy and ran afterwards).
def _fired_candidates:
  [.entries[]
   | select(.recurring == false and (.paused != true) and ((.firedAt // null) == null)
            and (.tombstone == null or .tombstoneReason == "missed"))];
def _fired_pick($raw; $now):
  _fired_candidates as $c0
  | if ($c0 | length) == 0 or ($raw | type) != "string" then null
    elif ($raw | length) > (2 * ([$c0[] | (.prompt // "") | length] | max) + 64) then null
    else
      ($raw | _ws) as $p
      | [$c0[] | select(((.prompt // "") | _ws) == $p)] as $c
      | (([$c[] | select(.tombstone == null and (.targetEpoch // null) != null and .targetEpoch <= $now)] | sort_by(.targetEpoch) | last)
         // ([$c[] | select(.tombstone == null and (.targetEpoch // null) != null and .targetEpoch > $now and _due($now))] | sort_by(.targetEpoch) | first)
         // ([$c[] | select(.tombstone == null and (.targetEpoch // null) == null)] | first)
         // ([$c[] | select(.tombstone != null and .tombstoneReason == "missed" and _due($now))] | sort_by(.targetEpoch) | last))
      | if . == null then null else .key end
    end;
# Missed one-shots the user has not been told about: retired as missed, not
# fired late since, not acknowledged, and missed within the last 7 days.
def _missed_untold($now):
  (.missedAt // null) != null and ((.firedAt // null) == null)
  and ((.missedNotifiedAt // null) == null)
  and (($now - ((.missedAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601?) // $now)) < 604800);
# …that are also due at least $grace seconds ago: a prompt that came due while
# Claude was busy fires once it is idle, so a very recent miss may still turn
# into a late fire.
def _missed_pending($now; $grace):
  _missed_untold($now) and ((.targetEpoch // 0) <= ($now - $grace));
def _late($secs):
  ($secs | if . < 0 then 0 else . end | floor) as $s
  | if $s < 3600 then "\(($s / 60) | floor)m"
    elif $s < 86400 then "\(($s / 3600) | floor)h\((($s % 3600) / 60) | floor | tostring | if length < 2 then "0" + . else . end)m"
    else "\(($s / 86400) | floor)d\((($s % 86400) / 3600) | floor)h" end;
# One-line prompt excerpt for missed/report lines (double quotes become ” so the line stays parseable).
def _excerpt: (.prompt // "") | _ws | gsub("\""; "\u201d") | if length > 160 then .[:159] + "\u2026" else . end;
'

# True when "$1" has no non-whitespace character. A regex test on purpose:
# bash 3.2 (macOS /bin/bash) makes "${var//[[:space:]]/}" quadratic — about
# 10 s for a 6 KB CronList listing and minutes for CronList's structured
# result (~20 KB), which would stall every audit and every prompt.
_is_blank() {
  local re='[^[:space:]]'
  ! [[ $1 =~ $re ]]
}

# Write "$1" to a fresh temp file and print its path. Large JSON (the parsed
# CronList carries every full prompt) goes to jq with --slurpfile, never as
# an argument: Linux caps one argv string at 128 KiB, macOS the whole argv
# near 1 MiB, and past that every audit would fail.
_json_tmp() {
  local f
  f=$(mktemp "${TMPDIR:-/tmp}/clawcode-crons.XXXXXX") || return 1
  printf '%s' "$1" > "$f" || { rm -f "$f"; return 1; }
  printf '%s' "$f"
}

# Parse stdin (CronList output) into {rows, notes, bad, empty} JSON: the
# structured result when the input starts with "{" or "[", the text listing
# otherwise.
_parse_cronlist() {
  local input json_re='^[[:space:]]*[[{]'
  input=$(cat)
  if [[ $input =~ $json_re ]]; then
    printf '%s' "$input" | jq -c "$JQ_CRONLIB parse_cronjobs"
  else
    printf '%s\n' "$input" | jq -R -s -c "$JQ_CRONLIB parse_cronlist"
  fi
}

# Record a failed audit attempt WITHOUT touching entries or the last good
# .audit, so offline readers (doctor) can tell a stale audit from a current
# one. Caller holds the lock. Best-effort.
_record_audit_failure() {
  local reason="$1" now updated
  now=$(iso_now)
  updated=$(jq --arg now "$now" --arg reason "$reason" \
    '.auditFailure = {at: $now, reason: $reason}' "$REGISTRY" 2>/dev/null || true)
  if [[ -n "$updated" ]] && printf '%s' "$updated" \
      | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
    printf '%s\n' "$updated" | write_atomic
  fi
}

ensure_jq() {
  if ! command -v jq >/dev/null 2>&1; then
    echo "writeback.sh: jq is required but not installed" >&2
    exit 3
  fi
}

acquire_lock() {
  ensure_memory_dir
  local retries=3
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    retries=$((retries - 1))
    if [[ $retries -le 0 ]]; then
      echo "writeback.sh: failed to acquire lock after 3 retries" >&2
      exit 2
    fi
    sleep 0.5
  done
  trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT
}

log_error() {
  mkdir -p "$MEMORY_DIR" 2>/dev/null || true
  printf '{"ts":"%s","subcommand":"%s","error":%s}\n' \
    "$(iso_now)" "$SUBCMD" "$(jq -Rn --arg e "$1" '$e')" >> "$ERRORS_LOG" 2>/dev/null || true
}

write_atomic() {
  local tmp="$REGISTRY.tmp.$$"
  cat > "$tmp"
  mv "$tmp" "$REGISTRY"
}

_write_fresh_registry() {
  # Caller must hold lock.
  local now
  now=$(iso_now)
  cat > "$REGISTRY" <<EOF
{
  "version": 1,
  "updatedAt": "$now",
  "migration": { "openclawOffered": false, "openclawAnsweredAt": null },
  "entries": [
    {
      "key": "heartbeat-default",
      "cron": "*/30 * * * *",
      "prompt": "Run /agent:heartbeat",
      "recurring": true,
      "source": "default-heartbeat",
      "note": "Default 30-min heartbeat",
      "createdAt": "$now",
      "lastSeenAlive": null,
      "harnessTaskId": null,
      "paused": false,
      "tombstone": null,
      "adoptedAt": null,
      "targetEpoch": null
    },
    {
      "key": "dreaming-default",
      "cron": "0 3 * * *",
      "prompt": "Use the dream tool: dream(action=run)",
      "recurring": true,
      "source": "default-dreaming",
      "note": "Default 3am dreaming",
      "createdAt": "$now",
      "lastSeenAlive": null,
      "harnessTaskId": null,
      "paused": false,
      "tombstone": null,
      "adoptedAt": null,
      "targetEpoch": null
    }
  ]
}
EOF
}

_ensure_registry() {
  # Caller must hold lock. Quarantines invalid files, bootstraps fresh if needed.
  if [[ -f "$REGISTRY" ]]; then
    if ! jq -e '.version == 1 and has("entries")' "$REGISTRY" >/dev/null 2>&1; then
      local corrupt_path="$REGISTRY.corrupt-$(date +%s)"
      mv "$REGISTRY" "$corrupt_path"
      echo "writeback.sh: registry corrupt, quarantined to $corrupt_path; rebuilding from defaults" >&2
      _write_fresh_registry
    fi
  else
    _write_fresh_registry
  fi
}

_add_default_if_missing() {
  # Caller must hold lock and have a valid registry.
  local key="$1" cron="$2" prompt="$3" source="$4" note="$5"
  local now
  now=$(iso_now)
  jq --arg key "$key" --arg cron "$cron" --arg prompt "$prompt" \
     --arg source "$source" --arg note "$note" --arg now "$now" '
    if (.entries | any(.key == $key)) then .
    else .entries += [{
      key: $key,
      cron: $cron,
      prompt: $prompt,
      recurring: true,
      source: $source,
      note: $note,
      createdAt: $now,
      lastSeenAlive: null,
      harnessTaskId: null,
      paused: false,
      tombstone: null,
      adoptedAt: null,
      targetEpoch: null
    }] end |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
}

# ------------------- subcommands -------------------

# seed-defaults deliberately does not start fire tracking (.firedTracking):
# it runs from the SessionStart hook, and a session that was already running
# when the plugin was installed or updated runs the new SessionStart script
# (on /clear or compaction) without the UserPromptSubmit hook that records
# fires. Tracking starts in mark-fired, the first time that hook runs.
cmd_seed_defaults() {
  acquire_lock
  _ensure_registry
  _add_default_if_missing "heartbeat-default" "*/30 * * * *" "Run /agent:heartbeat" "default-heartbeat" "Default 30-min heartbeat"
  _add_default_if_missing "dreaming-default" "0 3 * * *" "Use the dream tool: dream(action=run)" "default-dreaming" "Default 3am dreaming"
}

cmd_upsert() {
  local key="" harness_id="" source="" cron="" prompt="" recurring="true" note="" target_epoch=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      --harness-task-id) harness_id="$2"; shift 2;;
      --source) source="$2"; shift 2;;
      --cron) cron="$2"; shift 2;;
      --prompt) prompt="$2"; shift 2;;
      --recurring) recurring="$2"; shift 2;;
      --note) note="$2"; shift 2;;
      --target-epoch) target_epoch="$2"; shift 2;;
      *) echo "writeback.sh upsert: unknown flag $1" >&2; exit 2;;
    esac
  done

  [[ -z "$cron" ]] && { echo "upsert: --cron required" >&2; exit 2; }
  [[ -z "$prompt" ]] && { echo "upsert: --prompt required" >&2; exit 2; }
  [[ -z "$source" ]] && { echo "upsert: --source required" >&2; exit 2; }
  if [[ -n "$target_epoch" && ! "$target_epoch" =~ ^[0-9]+$ ]]; then
    echo "upsert: --target-epoch must be epoch seconds (got '$target_epoch')" >&2; exit 2
  fi

  if [[ -z "$key" ]]; then
    [[ -z "$harness_id" ]] && { echo "upsert: either --key or --harness-task-id required" >&2; exit 2; }
    key="harness-$harness_id"
  fi

  acquire_lock
  _ensure_registry

  # Duplicate guard: reject if an active (tombstone=null) entry with the
  # same cron + prompt already exists under a different key. Blocks the
  # "PostToolUse hook captured as harness-<id>, then manual upsert with a
  # custom key" pattern that silently creates double-firing reminders.
  # openclaw-import is exempt — legitimate imports may carry repeated
  # payloads across agents during a one-shot batch.
  if [[ "$source" != "openclaw-import" ]]; then
    local existing_key
    existing_key=$(jq -r --arg cron "$cron" --arg prompt "$prompt" --arg key "$key" '
      .entries
      | map(select(.tombstone == null and .cron == $cron and .prompt == $prompt and .key != $key))
      | first
      | .key // empty
    ' "$REGISTRY")

    if [[ -n "$existing_key" ]]; then
      log_error "duplicate: same cron+prompt already present as '$existing_key'"
      echo "writeback.sh upsert: refused — an active entry with the same cron+prompt already exists as '$existing_key'." >&2
      echo "  • If this is a stale entry, tombstone it first: writeback.sh tombstone --key '$existing_key'" >&2
      echo "  • If you intended to register an ad-hoc CronCreate, the PostToolUse hook already captured it automatically — remove this manual upsert call (see skills/crons/SKILL.md ⛔ rule #4)." >&2
      exit 5
    fi
  fi

  local now
  now=$(iso_now)

  jq --arg key "$key" --arg src "$source" --arg cron "$cron" --arg prompt "$prompt" \
     --arg recurring "$recurring" --arg note "$note" --arg harness "$harness_id" \
     --arg tepoch "$target_epoch" \
     --arg now "$now" '
    ((.entries | any(.key == $key)) as $exists |
    (if $exists then
      .entries |= map(
        if .key == $key then
          .harnessTaskId = (if $harness == "" then .harnessTaskId else $harness end) |
          .cron = $cron |
          .prompt = $prompt |
          .recurring = ($recurring == "true") |
          .source = $src |
          .note = (if $note == "" then .note else $note end) |
          .targetEpoch = (if $tepoch == "" then (.targetEpoch // null) else ($tepoch | tonumber) end) |
          .lastSeenAlive = $now |
          (if .tombstone != null then
             .tombstone = null | .createdAt = $now
             | del(.tombstoneReason, .firedAt, .missedAt, .missedNotifiedAt)
           else . end)
        else . end
      )
    else
      .entries += [{
        key: $key,
        cron: $cron,
        prompt: $prompt,
        recurring: ($recurring == "true"),
        source: $src,
        note: $note,
        createdAt: $now,
        lastSeenAlive: $now,
        harnessTaskId: (if $harness == "" then null else $harness end),
        paused: false,
        tombstone: null,
        adoptedAt: null,
        targetEpoch: (if $tepoch == "" then null else ($tepoch | tonumber) end)
      }]
    end)) |
    (if $src == "openclaw-import" and (.migration.openclawAnsweredAt == null) then
      .migration.openclawAnsweredAt = "auto-imported" | .migration.openclawOffered = true
    else . end) |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
}

cmd_tombstone() {
  local key="" harness_id="" reason=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      --harness-task-id) harness_id="$2"; shift 2;;
      --reason) reason="$2"; shift 2;;
      *) echo "tombstone: unknown flag $1" >&2; exit 2;;
    esac
  done

  if [[ -z "$key" && -z "$harness_id" ]]; then
    echo "tombstone: --key or --harness-task-id required" >&2; exit 2
  fi

  acquire_lock
  [[ -f "$REGISTRY" ]] || return 0  # nothing to tombstone

  # Already-tombstoned entries keep their original timestamp. --reason is
  # recorded as .tombstoneReason (hooks/cron-posttool.sh passes
  # "cron-delete"; cmd_pause uses it to undo a delete that was really the
  # first half of a legacy-order PAUSE).
  local now
  now=$(iso_now)
  jq --arg key "$key" --arg harness "$harness_id" --arg reason "$reason" --arg now "$now" '
    .entries |= map(
      if .tombstone == null and (($key != "" and .key == $key) or ($harness != "" and .harnessTaskId == $harness)) then
        .tombstone = $now |
        (if $reason != "" then .tombstoneReason = $reason else . end)
      else . end
    ) |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
}

cmd_set_alive() {
  local key="" harness_id=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      --harness-task-id) harness_id="$2"; shift 2;;
      *) echo "set-alive: unknown flag $1" >&2; exit 2;;
    esac
  done

  [[ -z "$key" ]] && { echo "set-alive: --key required" >&2; exit 2; }
  [[ -z "$harness_id" ]] && { echo "set-alive: --harness-task-id required" >&2; exit 2; }

  acquire_lock
  [[ -f "$REGISTRY" ]] || { echo "set-alive: no registry found" >&2; exit 1; }

  if ! jq -e --arg key "$key" '.entries | any(.key == $key)' "$REGISTRY" >/dev/null; then
    echo "set-alive: key '$key' not found in registry" >&2
    exit 1
  fi

  local now
  now=$(iso_now)
  jq --arg key "$key" --arg harness "$harness_id" --arg now "$now" '
    .entries |= map(
      if .key == $key then
        .harnessTaskId = $harness | .lastSeenAlive = $now
      else . end
    ) |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic

  # Sliding reconcile marker: set-alive runs after every recreated cron
  # during the SessionStart reconcile envelope, so refreshing the marker
  # here keeps the hooks' 10-minute bypass window open exactly as long as
  # the reconcile keeps making real progress (chat interleaving between
  # batches no longer expires it). Refresh ONLY if present AND still fresh —
  # set-alive outside a reconcile must never create the bypass, and a stale
  # marker from a crashed reconcile must not be silently resurrected.
  _refresh_reconciling_if_fresh
}

cmd_audit() {
  # Mechanical diff of CronList output (stdin) against the registry.
  # This is the completion check Issue #32 asked for: the agent-executed
  # reconcile can partially fail (turn budget, interleaved chat, per-entry
  # errors), and until now nothing verified the post-reconcile state.
  #
  # stdin contract: the FULL CronList output, in either Claude Code shape
  # (see "CronList parsing" above), or the literal "No scheduled jobs.", or
  # CronList's structured result ({"jobs": […]}) as hooks/cron-posttool.sh
  # receives it.
  # Jobs are matched to entries by task id; schedule and prompt text are
  # informational. STRICT on drift: blank stdin, or any non-empty line that
  # is neither a job line nor the known "Scheduled tasks are turned off"
  # header, is exit 4 — entries and the last good .audit are left untouched
  # (only .auditFailure is recorded) so a broken pipe can never mark every
  # reminder orphaned.
  #
  # Effects (single jq pass, atomic, lock-held):
  #   - active entries whose harnessTaskId is alive → lastSeenAlive=now
  #   - safe relink: an orphaned entry compatible with EXACTLY ONE unclaimed
  #     live row — a row no other orphan is compatible with — gets that row's
  #     id instead of a recreate ("CronCreate succeeded, set-alive never
  #     ran"). Compatible = same recurring flag, same prompt (a prompt shown
  #     cut with "…" must be a prefix of the registry prompt), and a schedule
  #     that is the entry's cron, or that cron rendered in words the way
  #     Claude Code renders it; wording this script does not know is treated
  #     as informational (compatible).
  #   - BLOCKED (never guess, never auto-recreate): an orphaned entry with
  #     ≥1 compatible unclaimed live row that cannot be relinked
  #     unambiguously. Auto-recreating those would add a THIRD copy next to
  #     live duplicates from prior partial successes — they are surfaced for
  #     manual resolution.
  #   - persists top-level .audit = {at, expected, alive, orphaned, relinked,
  #     blocked, unknown, orphanKeys[], blockedKeys[], format, notes[]} for
  #     offline readers, and clears .auditFailure.
  # stdout: "relinked key=… id=…" / "orphan key=… cron=…" /
  #   "blocked key=… cron=… reason=ambiguous-live-match" / "note: …" lines,
  #   then one "audit: alive=K/N orphaned=X relinked=L blocked=B unknown=M"
  #   summary.
  # Repair contract for callers: recreate ONLY "orphan key=" lines (exact
  #   arguments: writeback.sh recreate-args --key <key>); report "blocked
  #   key=" lines to the user; skip adopt-unknown while blocked>0.
  # Exit 0 (report-only; orphans are data, not an error). Exit 4 on drift.
  acquire_lock
  if [[ ! -f "$REGISTRY" ]]; then
    echo "audit: alive=0/0 orphaned=0 relinked=0 blocked=0 unknown=0 (no registry)"
    return 0
  fi
  if ! jq -e '.version == 1 and has("entries")' "$REGISTRY" >/dev/null 2>&1; then
    echo "audit: registry invalid; skipped (next seed-defaults quarantines it)" >&2
    return 0
  fi

  local input
  input=$(cat)

  if _is_blank "$input"; then
    log_error "audit: blank stdin (expected CronList output or 'No scheduled jobs.')"
    _record_audit_failure "blank input"
    echo "writeback.sh audit: blank input — pipe the FULL CronList output (or the literal 'No scheduled jobs.'). Nothing was persisted." >&2
    exit 4
  fi

  local parsed
  parsed=$(printf '%s\n' "$input" | _parse_cronlist 2>/dev/null || true)
  if [[ -z "$parsed" ]]; then
    log_error "audit: CronList parser failed"
    echo "writeback.sh audit: could not parse the CronList output (jq failed). Nothing was persisted." >&2
    exit 1
  fi

  local bad_count
  bad_count=$(printf '%s' "$parsed" | jq '.bad | length')
  if [[ "$bad_count" != "0" ]]; then
    log_error "audit: harness shape drift: $bad_count unparseable CronList line(s)"
    _record_audit_failure "unparseable CronList line"
    echo "writeback.sh audit: harness shape drift — $bad_count non-empty line(s) matched neither CronList shape:" >&2
    printf '%s' "$parsed" | jq -r '.bad[:3][] | "  " + .[:200]' >&2
    echo "Nothing was persisted. See docs/crons.md (CronList contract)." >&2
    exit 4
  fi

  local now
  now=$(iso_now)
  local updated
  local parsed_file
  parsed_file=$(_json_tmp "$parsed") || { echo "writeback.sh audit: could not write a temp file; registry left untouched" >&2; exit 1; }
  updated=$(jq --slurpfile parsedS "$parsed_file" --arg now "$now" "$JQ_CRONLIB"'
    $parsedS[0] as $parsed |
    ($parsed.rows) as $live |
    ($live | map(.id)) as $liveIds |
    def isLive($h): $h != null and ($liveIds | any(. == $h));
    ([.entries[].harnessTaskId | select(. != null)]) as $claimed |
    ([.entries[] | select(.paused == false and .tombstone == null)]) as $active |
    ([$active[] | select(isLive(.harnessTaskId) | not)]) as $orphans |
    ([$live[] | select(.id as $i | ($claimed | any(. == $i)) | not)]) as $unclaimed |
    ($orphans | map(. as $e | {key: $e.key, cands: [$unclaimed[] | select(compatible(.; $e)) | .id]})) as $orphanCands |
    ($unclaimed | map(. as $r | {id: $r.id, claimants: [$orphans[] | select(compatible($r; .)) | .key]})) as $rowClaims |
    .entries |= map(
      if (.paused == false and .tombstone == null) then
        if isLive(.harnessTaskId) then
          .lastSeenAlive = $now
        else
          .key as $k |
          (([$orphanCands[] | select(.key == $k)] | first | .cands) // []) as $cands |
          if ($cands | length) == 1
             and ((([$rowClaims[] | select(.id == $cands[0])] | first | .claimants) // []) | length) == 1 then
            .harnessTaskId = $cands[0] | .lastSeenAlive = $now | ._relinked = true
          elif ($cands | length) >= 1 then
            ._blocked = true
          else
            .
          end
        end
      else . end
    ) |
    ([.entries[] | select(.paused == false and .tombstone == null)]) as $activeAfter |
    ([$activeAfter[] | select(._blocked == true) | {key: .key, cron: .cron}]) as $blockedRows |
    ([$activeAfter[] | select((._blocked != true) and (isLive(.harnessTaskId) | not)) | {key: .key, cron: .cron}]) as $orphanRows |
    ([.entries[].harnessTaskId | select(. != null)]) as $claimedAfter |
    ([$liveIds[] | select(. as $i | ($claimedAfter | any(. == $i)) | not)]) as $unknownIds |
    ([.entries[] | select(._relinked == true) | {key: .key, id: .harnessTaskId}]) as $relinked |
    .entries |= map(del(._relinked) | del(._blocked)) |
    del(.auditFailure) |
    .audit = {
      at: $now,
      expected: ($activeAfter | length),
      alive: (($activeAfter | length) - ($orphanRows | length) - ($blockedRows | length)),
      orphaned: ($orphanRows | length),
      relinked: ($relinked | length),
      blocked: ($blockedRows | length),
      unknown: ($unknownIds | length),
      orphanKeys: ($orphanRows | map(.key)),
      blockedKeys: ($blockedRows | map(.key)),
      format: (if ($live | length) == 0 then "empty"
               elif ($parsed.source // "") == "json" then "json"
               elif ($live | all(.cron != null and (.nextRun == null) and (.truncated | not))) then "cron"
               else "schedule-text" end),
      notes: ($parsed.notes | unique)
    } |
    ._report = {orphanRows: $orphanRows, blockedRows: $blockedRows, relinked: $relinked, audit: .audit} |
    .updatedAt = $now
  ' "$REGISTRY" 2>/dev/null || true)
  rm -f "$parsed_file"

  # Write safety (same rationale as prune-expired): only install a full,
  # valid registry — a failed jq piped into write_atomic would replace the
  # registry with an empty file.
  if [[ -z "$updated" ]] || ! printf '%s' "$updated" \
      | jq -e '.version == 1 and (.entries | type == "array") and has("_report")' >/dev/null 2>&1; then
    log_error "audit: transform produced invalid registry; write aborted"
    echo "writeback.sh audit: transform failed; registry left untouched" >&2
    exit 1
  fi

  local report final
  report=$(printf '%s' "$updated" | jq -c '._report')
  final=$(printf '%s' "$updated" | jq 'del(._report)' 2>/dev/null || true)
  if [[ -z "$final" ]] || ! printf '%s' "$final" \
      | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
    log_error "audit: report strip produced invalid registry; write aborted"
    echo "writeback.sh audit: transform failed; registry left untouched" >&2
    exit 1
  fi
  printf '%s\n' "$final" | write_atomic

  # Keep the reconcile bypass window sliding through verification + retry,
  # but never resurrect a stale marker (see _refresh_reconciling_if_fresh).
  _refresh_reconciling_if_fresh

  printf '%s' "$report" | jq -r '
    (.relinked[] | "relinked key=\(.key) id=\(.id)"),
    (.orphanRows[] | "orphan key=\(.key) cron=\"\(.cron)\""),
    (.blockedRows[] | "blocked key=\(.key) cron=\"\(.cron)\" reason=ambiguous-live-match"),
    (.audit.notes[] | select(. == "scheduled-tasks-disabled") | "note: CronList says scheduled tasks are turned off in this session — listed jobs will not fire here"),
    "audit: alive=\(.audit.alive)/\(.audit.expected) orphaned=\(.audit.orphaned) relinked=\(.audit.relinked) blocked=\(.audit.blocked) unknown=\(.audit.unknown)"
  '
}

cmd_adopt_unknown() {
  # Reads CronList output from stdin (either shape). For each live task id
  # not claimed by any registry entry, inserts an entry as source=ad-hoc,
  # adoptedAt=<now> — but ONLY when the row can be replayed losslessly:
  # the prompt is shown in full (not cut with "…") and the schedule is a
  # cron expression or words that map back to one (dehumanize). Anything
  # else is reported, never stored half-known: a guessed prompt or schedule
  # would be re-created wrong on every later reconcile. Rows identical to an
  # active entry (same cron + prompt) are skipped too — adopting them would
  # cement a live duplicate.
  # stdout: "adopted key=… cron=…" / "skipped id=… reason=…" lines, then
  #   "adopt-unknown: adopted=A skipped=S".
  # Exit 4 on drift (same strict parse as audit); blank input is a no-op.
  acquire_lock
  _ensure_registry

  local input
  input=$(cat)
  if _is_blank "$input"; then
    return 0
  fi

  local parsed
  parsed=$(printf '%s\n' "$input" | _parse_cronlist 2>/dev/null || true)
  if [[ -z "$parsed" ]]; then
    log_error "adopt-unknown: CronList parser failed"
    echo "writeback.sh adopt-unknown: could not parse the CronList output (jq failed)." >&2
    exit 1
  fi
  if [[ "$(printf '%s' "$parsed" | jq '.bad | length')" != "0" ]]; then
    log_error "harness shape drift: CronList output did not match either known shape"
    echo "writeback.sh adopt-unknown: harness shape drift — CronList output did not match the expected format. Nothing was adopted. See docs/crons.md." >&2
    printf '%s' "$parsed" | jq -r '.bad[:3][] | "  " + .[:200]' >&2
    exit 4
  fi
  if [[ "$(printf '%s' "$parsed" | jq '.rows | length')" == "0" ]]; then
    echo "adopt-unknown: adopted=0 skipped=0"
    return 0
  fi

  local now updated
  now=$(iso_now)
  local parsed_file
  parsed_file=$(_json_tmp "$parsed") || { echo "writeback.sh adopt-unknown: could not write a temp file; registry left untouched" >&2; exit 1; }
  updated=$(jq --slurpfile parsedS "$parsed_file" --arg now "$now" "$JQ_CRONLIB"'
    $parsedS[0] as $parsed |
    ([.entries[].harnessTaskId | select(. != null)]) as $claimed |
    ([.entries[] | select(.paused == false and .tombstone == null)]) as $active |
    ([$parsed.rows[] | select(.id as $i | ($claimed | any(. == $i)) | not)]) as $unknown |
    ($unknown | map(
      . as $r |
      ($r.cron // ($r.schedule | dehumanize)) as $cron |
      ([$active[] | select(.recurring == $r.recurring and ((.cron // "") | _ws) == ($cron // "") and ((.prompt // "") | _ws) == ($r.prompt | _ws))] | first | .key) as $dup |
      if $r.truncated then {id: $r.id, skip: "prompt-truncated-in-cronlist"}
      elif ($r.prompt | startswith("[skipped here:")) then {id: $r.id, skip: "prompt-hidden-in-cronlist"}
      elif ($r.prompt | test("\\S") | not) then {id: $r.id, skip: "prompt-empty"}
      elif $cron == null then {id: $r.id, skip: "schedule-not-recoverable"}
      elif $dup != null then {id: $r.id, skip: "duplicate-of-\($dup)"}
      else {id: $r.id, entry: {
        key: ("harness-" + $r.id),
        cron: $cron,
        prompt: $r.prompt,
        recurring: $r.recurring,
        source: "ad-hoc",
        note: "Adopted from CronList",
        createdAt: $now,
        lastSeenAlive: $now,
        harnessTaskId: $r.id,
        paused: false,
        tombstone: null,
        adoptedAt: $now,
        targetEpoch: null
      }} end
    )) as $plan |
    ([$plan[] | select(.entry != null) | .entry]) as $new |
    ([$new[].key]) as $newKeys |
    .entries = ([.entries[] | select(.key as $k | ($newKeys | any(. == $k)) | not)] + $new) |
    (if ($new | length) > 0 then .updatedAt = $now else . end) |
    ._report = $plan
  ' "$REGISTRY" 2>/dev/null || true)
  rm -f "$parsed_file"

  if [[ -z "$updated" ]] || ! printf '%s' "$updated" \
      | jq -e '.version == 1 and (.entries | type == "array") and has("_report")' >/dev/null 2>&1; then
    log_error "adopt-unknown: transform produced invalid registry; write aborted"
    echo "writeback.sh adopt-unknown: transform failed; registry left untouched" >&2
    exit 1
  fi

  local report
  report=$(printf '%s' "$updated" | jq -c '._report')
  if printf '%s' "$report" | jq -e 'any(.[]; .entry != null)' >/dev/null 2>&1; then
    local final
    final=$(printf '%s' "$updated" | jq 'del(._report)' 2>/dev/null || true)
    if [[ -z "$final" ]] || ! printf '%s' "$final" \
        | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
      log_error "adopt-unknown: report strip produced invalid registry; write aborted"
      echo "writeback.sh adopt-unknown: transform failed; registry left untouched" >&2
      exit 1
    fi
    printf '%s\n' "$final" | write_atomic
  fi
  printf '%s' "$report" | jq -r '
    (.[] | select(.entry != null) | "adopted key=\(.entry.key) cron=\"\(.entry.cron)\""),
    (.[] | select(.skip != null) | "skipped id=\(.id) reason=\(.skip)"),
    "adopt-unknown: adopted=\([.[] | select(.entry != null)] | length) skipped=\([.[] | select(.skip != null)] | length)"
  '
}

cmd_pause() {
  # Records the pause FIRST and prints the task id that was linked, so the
  # caller's CronDelete afterwards matches no entry (PostToolUse tombstones
  # by harness id, and pause clears it). Legacy order (CronDelete, then
  # pause) still works: a tombstone stamped by that CronDelete within the
  # last 10 minutes is undone here, because pausing an entry means keeping it.
  local key=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      *) echo "pause: unknown flag $1" >&2; exit 2;;
    esac
  done
  [[ -z "$key" ]] && { echo "pause: --key required" >&2; exit 2; }

  acquire_lock
  [[ -f "$REGISTRY" ]] || { echo "pause: no registry found" >&2; exit 1; }

  if ! jq -e --arg key "$key" '.entries | any(.key == $key)' "$REGISTRY" >/dev/null; then
    echo "pause: key '$key' not found in registry" >&2
    exit 1
  fi

  local previous
  previous=$(jq -r --arg key "$key" '[.entries[] | select(.key == $key)][0].harnessTaskId // "none"' "$REGISTRY")

  local now now_epoch
  now=$(iso_now)
  now_epoch=$(date +%s)
  jq --arg key "$key" --arg now "$now" --argjson nowE "$now_epoch" '
    .entries |= map(
      if .key == $key then
        .paused = true | .harnessTaskId = null |
        (if .tombstone != null and .tombstoneReason == "cron-delete"
            and ((($nowE - ((.tombstone | fromdateiso8601?) // 0)) | . >= 0 and . < 600)) then
           .tombstone = null | del(.tombstoneReason)
         else . end)
      else . end
    ) |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
  echo "paused key=$key previousTaskId=$previous"
}

cmd_resume() {
  local key="" harness_id=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      --harness-task-id) harness_id="$2"; shift 2;;
      *) echo "resume: unknown flag $1" >&2; exit 2;;
    esac
  done
  [[ -z "$key" ]] && { echo "resume: --key required" >&2; exit 2; }

  acquire_lock
  [[ -f "$REGISTRY" ]] || { echo "resume: no registry found" >&2; exit 1; }

  if ! jq -e --arg key "$key" '.entries | any(.key == $key)' "$REGISTRY" >/dev/null; then
    echo "resume: key '$key' not found in registry" >&2
    exit 1
  fi

  local now
  now=$(iso_now)
  jq --arg key "$key" --arg harness "$harness_id" --arg now "$now" '
    .entries |= map(
      if .key == $key then
        .paused = false |
        (if $harness == "" then . else .harnessTaskId = $harness | .lastSeenAlive = $now end)
      else . end
    ) |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
}

cmd_migration_mark() {
  local value=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --value) value="$2"; shift 2;;
      *) echo "migration-mark: unknown flag $1" >&2; exit 2;;
    esac
  done

  [[ -z "$value" ]] && { echo "migration-mark: --value required" >&2; exit 2; }

  acquire_lock
  _ensure_registry

  local now
  now=$(iso_now)
  jq --arg value "$value" --arg now "$now" '
    .migration.openclawAnsweredAt = $value |
    .migration.openclawOffered = true |
    .updatedAt = $now
  ' "$REGISTRY" | write_atomic
}

cmd_live_ids() {
  # The task ids of a CronList result (stdin, either harness shape or the
  # structured result — see "CronList parsing"), comma-separated, for
  # `prune-expired --keep-ids`. Exit 4 when the input is blank or is not
  # entirely a CronList listing this script recognizes — the rule `audit`
  # applies — so the caller can skip pruning: ids missing from an unknown
  # shape would let prune-expired retire a one-shot that is still queued
  # behind a busy turn as missed. Read-only, no lock.
  [[ $# -eq 0 ]] || { echo "live-ids: takes no flags (CronList output on stdin)" >&2; exit 2; }
  local input parsed
  input=$(cat)
  _is_blank "$input" && exit 4
  parsed=$(printf '%s\n' "$input" | _parse_cronlist 2>/dev/null || true)
  [[ -n "$parsed" ]] || exit 4
  printf '%s' "$parsed" | jq -e '(.bad | length) == 0' >/dev/null 2>&1 || exit 4
  printf '%s' "$parsed" | jq -r '[.rows[].id] | join(",")'
}

cmd_recreate_args() {
  # Prints the exact CronCreate arguments for one registry entry as a single
  # JSON line: {"key","cron","prompt","recurring","durable":true}. The
  # reconcile/heartbeat repair loops call this per orphan key, so prompts are
  # copied verbatim from the registry (never from a truncated CronList line
  # or retyped) and the SessionStart envelope no longer has to carry them.
  # Read-only. Exit 1 if the key is unknown or tombstoned.
  local key=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --key) key="$2"; shift 2;;
      *) echo "recreate-args: unknown flag $1" >&2; exit 2;;
    esac
  done
  [[ -z "$key" ]] && { echo "recreate-args: --key required" >&2; exit 2; }
  [[ -f "$REGISTRY" ]] || { echo "recreate-args: no registry found" >&2; exit 1; }

  local out
  out=$(jq -c --arg key "$key" '
    [.entries[] | select(.key == $key)] | first // empty
    | if .tombstone != null then {tombstoned: true}
      else {key, cron, prompt, recurring: (.recurring != false), durable: true} end
  ' "$REGISTRY" 2>/dev/null || true)
  if [[ -z "$out" ]]; then
    echo "recreate-args: key '$key' not found in registry" >&2; exit 1
  fi
  if [[ "$out" == '{"tombstoned":true}' ]]; then
    echo "recreate-args: key '$key' is tombstoned (deleted); do not re-create it" >&2; exit 1
  fi
  printf '%s\n' "$out"
}

cmd_prune_expired() {
  # Retires one-shot entries that are done, deciding only from explicit
  # metadata — never from date heuristics — and reports (NEVER mutates)
  # legacy date-shaped entries that look expired but predate the targetEpoch
  # field. Shaped by the 2026-06-09 adversarial review: a 5-field cron
  # carries no year, so date-math alone cannot safely decide expiry. Without
  # this, every SessionStart reconcile resurrects already-fired dated
  # reminders (they next fire a full year later).
  #
  # A one-shot is done when:
  #   fired   — firedAt is set (hooks/cron-fired.sh saw Claude Code submit
  #             its prompt; mark-fired normally retires it on the spot):
  #             retired, "pruned key=… fired=<at>".
  #   missed  — its targetEpoch passed, it never fired, and fire tracking
  #             (.firedTracking.since, stamped the first time
  #             hooks/cron-fired.sh ran) covered every moment it could have
  #             fired — from _early_s before its targetEpoch on, since a
  #             one-shot can run early, in a session that may not have had
  #             the hook yet: retired with tombstoneReason=missed and
  #             missedAt, "missed key=…".
  #             Claude Code does not catch up a one-shot whose time passed
  #             while it was closed, so these are reminders the user never
  #             got; `missed` lists them until the user has been told.
  #   expired — its targetEpoch passed but it could have fired before fire
  #             tracking began, or tracking has not begun (no evidence
  #             either way): retired as before, "pruned key=…".
  # All three are tombstoned, so no reconcile or repair can resurrect them.
  #
  # --keep-ids <id,id,…>: task ids that are live in the harness right now
  # (hooks/cron-posttool.sh passes the ids of the CronList it just saw). A
  # one-shot still listed is not done even if its time passed — a prompt that
  # came due while Claude was busy waits until the turn ends — so it is left
  # alone unless it already has firedAt.
  local keep_ids=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --keep-ids)
        if [[ $# -lt 2 ]]; then echo "prune-expired: --keep-ids needs a value" >&2; exit 2; fi
        keep_ids="$2"; shift 2;;
      *) echo "prune-expired: unknown flag $1" >&2; exit 2;;
    esac
  done
  local keep_json
  keep_json=$(printf '%s' "$keep_ids" | jq -R -s -c 'split("[\\s,]+"; null) | map(select(length > 0))' 2>/dev/null || echo '[]')
  [[ -n "$keep_json" ]] || keep_json='[]'
  acquire_lock
  [[ -f "$REGISTRY" ]] || { echo "prune-expired: pruned=0 missed=0 suspects=0 (no registry)"; return 0; }
  if ! jq -e '.version == 1 and has("entries")' "$REGISTRY" >/dev/null 2>&1; then
    echo "prune-expired: registry invalid; skipped (next seed-defaults quarantines it)" >&2
    return 0
  fi

  local now_epoch now_iso since_epoch
  now_epoch=$(date +%s)
  now_iso=$(iso_now)
  since_epoch=$(jq -r "$JQ_CRONLIB"'_tracking_since // empty' "$REGISTRY" 2>/dev/null || true)
  [[ "$since_epoch" =~ ^[0-9]+$ ]] || since_epoch="null"

  # --- 1. Done one-shots (authoritative, zero heuristics) ---
  local plan
  plan=$(jq -c --argjson now "$now_epoch" --argjson since "$since_epoch" --argjson keep "$keep_json" "$JQ_CRONLIB"'
    [ .entries[]
      | select(.paused == false and .tombstone == null and .recurring == false)
      | select(((.firedAt // null) != null)
               or ((.harnessTaskId // null) as $h | ($h != null and ($keep | any(. == $h))) | not))
      | if (.firedAt // null) != null then {key, kind: "fired", firedAt}
        elif (.targetEpoch // null) != null and .targetEpoch < $now then
          if $since != null and (.targetEpoch - _early_s) >= $since then {key, kind: "missed", targetEpoch}
          else {key, kind: "expired"} end
        else empty end
    ]
  ' "$REGISTRY" 2>/dev/null || true)

  local pruned_count=0 missed_count=0
  if [[ -n "$plan" && "$plan" != "[]" ]]; then
    local updated
    updated=$(jq --argjson plan "$plan" --arg now "$now_iso" '
      ($plan | map({(.key): .kind}) | add // {}) as $kinds |
      .entries |= map(
        if .paused == false and .tombstone == null and .recurring == false and ($kinds[.key] // null) != null then
          $kinds[.key] as $kind
          | .tombstone = $now
          | if $kind == "fired" then .tombstoneReason = "fired"
            elif $kind == "missed" then
              .tombstoneReason = "missed" | .missedAt = $now
              | .note = (((.note // "") | if . == "" then "" else . + " " end)
                         + "[missed " + $now + ": due " + (.targetEpoch | strflocaltime("%Y-%m-%d %H:%M")) + ", never fired]")
            else
              .tombstoneReason = "expired"
              | .note = (((.note // "") | if . == "" then "" else . + " " end)
                         + "[auto-pruned " + $now + ": one-shot targetEpoch passed]")
            end
        else . end
      ) |
      .updatedAt = $now
    ' "$REGISTRY" 2>/dev/null || true)
    # Write safety: only install a full, valid registry — a failed jq piped
    # straight into write_atomic would replace the registry with an empty
    # file (later quarantined, all tombstone history lost).
    if [[ -n "$updated" ]] && printf '%s' "$updated" \
        | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
      printf '%s\n' "$updated" | write_atomic
      local line
      while IFS= read -r line; do
        case "$line" in
          "missed key="*) missed_count=$((missed_count + 1)); echo "$line" ;;
          "pruned key="*) pruned_count=$((pruned_count + 1)); echo "$line" ;;
        esac
      done < <(printf '%s' "$plan" | jq -r '.[]
        | if .kind == "fired" then "pruned key=\(.key) fired=\(.firedAt)"
          elif .kind == "missed" then "missed key=\(.key) due=\"\(.targetEpoch | strflocaltime("%Y-%m-%d %H:%M"))\""
          else "pruned key=\(.key)" end')
    else
      log_error "prune-expired: transform produced invalid registry; write aborted"
      echo "prune-expired: transform failed; registry left untouched" >&2
    fi
  fi

  # --- 2. Legacy suspect report (REPORT-ONLY) ---
  # Entries created before targetEpoch existed: date-shaped cron (numeric
  # min/hour/dom/month, dow *) whose first occurrence after createdAt has
  # already passed. The year is genuinely ambiguous for these, so they are
  # surfaced for the user to verify and delete — never auto-tombstoned.
  # Annual-protection: recurring entries are flagged only when created
  # within 7 days of the computed occurrence (a "remind me tonight" that
  # the capture default marked recurring); intentional annuals stay quiet.
  local suspect_count=0
  DATE_FLAVOR=$(_detect_date_flavor)
  if [[ "$DATE_FLAVOR" != "none" ]]; then
    local entry key cron created_iso created_epoch recurring cy
    local m h d mo y cand rt_m rt_d first_occ
    while IFS= read -r entry; do
      [[ -z "$entry" ]] && continue
      cron=$(jq -r '.cron' <<<"$entry" 2>/dev/null) || continue
      [[ "$cron" =~ ^([0-9]{1,2})\ ([0-9]{1,2})\ ([0-9]{1,2})\ ([0-9]{1,2})\ \*$ ]] || continue
      m="${BASH_REMATCH[1]}"; h="${BASH_REMATCH[2]}"; d="${BASH_REMATCH[3]}"; mo="${BASH_REMATCH[4]}"
      key=$(jq -r '.key' <<<"$entry" 2>/dev/null)
      recurring=$(jq -r '.recurring' <<<"$entry" 2>/dev/null)
      created_iso=$(jq -r '.createdAt // empty' <<<"$entry" 2>/dev/null)
      [[ -z "$created_iso" ]] && continue
      created_epoch=$(jq -rn --arg t "$created_iso" '($t | fromdateiso8601?) // empty' 2>/dev/null)
      [[ -z "$created_epoch" ]] && continue
      cy=$(_epoch_fmt "$created_epoch" "%Y")
      [[ -z "$cy" ]] && continue
      first_occ=""
      for y in "$cy" "$((cy + 1))" "$((cy + 2))"; do
        cand=$(_parse_local_to_epoch "$(printf '%04d-%02d-%02d %02d:%02d' "$y" "$((10#$mo))" "$((10#$d))" "$((10#$h))" "$((10#$m))")")
        [[ -z "$cand" ]] && continue
        # Round-trip guard, month/day only (the hour may legally shift
        # across a DST gap): BSD `date -j -f` NORMALIZES invalid calendar
        # dates (Feb 30 → Mar 2) instead of failing like GNU.
        rt_m=$(_epoch_fmt "$cand" "%-m"); rt_d=$(_epoch_fmt "$cand" "%-d")
        [[ "$rt_m" == "$((10#$mo))" && "$rt_d" == "$((10#$d))" ]] || continue
        if (( cand > created_epoch )); then first_occ="$cand"; break; fi
      done
      [[ -z "$first_occ" ]] && continue
      (( now_epoch > first_occ )) || continue
      if [[ "$recurring" == "false" ]] || (( first_occ - created_epoch <= 604800 )); then
        suspect_count=$((suspect_count + 1))
        echo "suspect key=$key cron=\"$cron\" expected=$(_epoch_fmt "$first_occ" "%Y-%m-%d %H:%M")"
      fi
    done < <(jq -c '.entries[] | select(.paused == false and .tombstone == null and ((.targetEpoch // null) == null))' "$REGISTRY" 2>/dev/null || true)
  fi

  echo "prune-expired: pruned=$pruned_count missed=$missed_count suspects=$suspect_count"
}

cmd_mark_fired() {
  # Records that a scheduled one-shot fired. stdin: a UserPromptSubmit hook
  # payload ({"prompt": …}); hooks/cron-fired.sh pipes every submitted prompt
  # here, and Claude Code submits a scheduled task's prompt as a turn when it
  # fires (UserPromptSubmit runs for those turns too). When the prompt equals
  # an unfired one-shot that is due (see _fired_pick), that entry gets
  # firedAt and is retired on the spot (tombstoneReason=fired) — Claude Code
  # deletes a one-shot after it runs, so nothing may re-create it. An entry
  # prune-expired had already retired as missed is marked fired late instead
  # (tombstoneReason=fired-late), which takes it off the missed list.
  #
  # The first payload a registry sees also starts fire tracking: it stamps
  # .firedTracking.since. Fires can only be recorded by a session that loaded
  # hooks/cron-fired.sh, and Claude Code registers hooks when a session
  # starts — a session already running when the plugin was installed or
  # updated never runs this hook, yet runs the new SessionStart script on
  # /clear or compaction. Its one-shots fire unrecorded, so tracking must not
  # start there: prune-expired reports a one-shot as missed only when it came
  # due after `since`, and retires the earlier ones silently as before.
  #
  # The common case (an ordinary prompt once tracking runs) is decided with
  # one jq pass, without the lock, and writes nothing. stdout: "fired
  # key=<key>" and/or "tracking since=<iso>", or nothing. Always exit 0
  # unless the arguments are wrong.
  [[ $# -eq 0 ]] || { echo "mark-fired: takes no flags (payload on stdin)" >&2; exit 2; }
  [[ -f "$REGISTRY" ]] || return 0
  local payload now_epoch now_iso todo
  payload=$(cat)
  _is_blank "$payload" && return 0
  now_epoch=$(date +%s)
  todo=$(printf '%s' "$payload" | jq -r --slurpfile reg "$REGISTRY" --argjson now "$now_epoch" "$JQ_CRONLIB"'
    select((.prompt | type) == "string")
    | .prompt as $raw
    | $reg[0]
    | select(type == "object" and .version == 1 and (.entries | type) == "array")
    | [ (if _tracking_since == null then "start" else empty end),
        (if _fired_pick($raw; $now) == null then empty else "fire" end) ]
    | join(" ")
  ' 2>/dev/null || true)
  _is_blank "$todo" && return 0

  acquire_lock
  now_iso=$(iso_now)
  local updated
  updated=$(printf '%s' "$payload" | jq --slurpfile reg "$REGISTRY" --argjson now "$now_epoch" --arg nowIso "$now_iso" "$JQ_CRONLIB"'
    .prompt as $raw
    | $reg[0]
    | (_tracking_since == null) as $start
    | if $start then .firedTracking = (((.firedTracking | objects) // {}) + {since: $nowIso}) else . end
    | _fired_pick($raw; $now) as $k
    | if $k == null then . + {_fired: null}
      else
        .entries |= map(
          if .key == $k then
            .firedAt = $nowIso
            | if .tombstone == null then .tombstone = $nowIso | .tombstoneReason = "fired"
              else .tombstoneReason = "fired-late" end
          else . end)
        | ._fired = $k
      end
    | ._started = $start
    | if $start or $k != null then .updatedAt = $nowIso else . end
  ' 2>/dev/null || true)
  if [[ -z "$updated" ]] || ! printf '%s' "$updated" \
      | jq -e '.version == 1 and (.entries | type == "array") and has("_fired") and has("_started")' >/dev/null 2>&1; then
    log_error "mark-fired: transform produced invalid registry; write aborted"
    return 0
  fi
  local key started
  key=$(printf '%s' "$updated" | jq -r '._fired // empty')
  started=$(printf '%s' "$updated" | jq -r '._started')
  [[ -n "$key" || "$started" == "true" ]] || return 0
  local final
  final=$(printf '%s' "$updated" | jq 'del(._fired, ._started)' 2>/dev/null || true)
  if [[ -z "$final" ]] || ! printf '%s' "$final" \
      | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
    log_error "mark-fired: final registry invalid; write aborted"
    return 0
  fi
  printf '%s\n' "$final" | write_atomic
  [[ "$started" == "true" ]] && echo "tracking since=$now_iso"
  [[ -n "$key" ]] && echo "fired key=$key"
  return 0
}

cmd_missed() {
  # One-shot reminders that never fired (prune-expired retired them as
  # missed) and that the user has not been told about yet.
  #   missed [--grace <sec>]   list them: "missed key=… due=\"YYYY-MM-DD HH:MM\"
  #                            late=<…> prompt=\"<excerpt>\"" lines, then
  #                            "missed: pending=N". Read-only.
  #   missed --show <key>      print that reminder's full prompt (the listing
  #                            shows the first 160 characters). Read-only.
  #   missed --ack <key> …     record that the user was told (repeatable; any
  #                            untold missed reminder, whatever its age).
  #   missed --ack-all         acknowledge everything the listing shows (with
  #                            the same --grace).
  # --grace (default 900 s) hides reminders due less than that long ago: a
  # prompt that comes due while Claude is busy fires once it is idle, and
  # that late fire takes it off this list. The SessionStart hook passes
  # --grace 0 at startup/resume, when no earlier prompt can still be queued.
  # Reminders missed more than 7 days ago are no longer listed.
  local grace=900 ack_all=0 ack_keys="" show_key=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --grace|--show|--ack)
        if [[ $# -lt 2 || -z "$2" ]]; then echo "missed: $1 needs a value" >&2; exit 2; fi
        case "$1" in
          --grace) grace="$2";;
          --show) show_key="$2";;
          --ack) ack_keys="$ack_keys$2"$'\n';;
        esac
        shift 2;;
      --ack-all) ack_all=1; shift;;
      *) echo "missed: unknown flag $1" >&2; exit 2;;
    esac
  done
  [[ "$grace" =~ ^[0-9]+$ ]] || { echo "missed: --grace must be a number of seconds" >&2; exit 2; }
  if [[ ! -f "$REGISTRY" ]]; then
    echo "missed: pending=0"
    return 0
  fi
  local now_epoch
  now_epoch=$(date +%s)

  if [[ -n "$show_key" ]]; then
    local shown
    shown=$(jq -r --arg k "$show_key" '[.entries[] | select(.key == $k and (.missedAt // null) != null)] | first | .prompt // empty' "$REGISTRY" 2>/dev/null || true)
    [[ -n "$shown" ]] || { echo "missed: '$show_key' is not a missed reminder" >&2; exit 1; }
    printf '%s\n' "$shown"
    return 0
  fi

  if [[ $ack_all -eq 0 && -z "$ack_keys" ]]; then
    jq -r --argjson now "$now_epoch" --argjson grace "$grace" "$JQ_CRONLIB"'
      [.entries[] | select(_missed_pending($now; $grace))] as $p
      | ($p | sort_by(.targetEpoch // 0)[]
         | "missed key=\(.key) due=\"\((.targetEpoch // 0) | strflocaltime("%Y-%m-%d %H:%M"))\" late=\(_late($now - (.targetEpoch // $now))) prompt=\"\(_excerpt)\""),
        "missed: pending=\($p | length)"
    ' "$REGISTRY" 2>/dev/null || { echo "missed: registry unreadable" >&2; exit 1; }
    return 0
  fi

  acquire_lock
  local now_iso keys_json updated unknown
  now_iso=$(iso_now)
  keys_json=$(printf '%s' "$ack_keys" | jq -R -s -c 'split("\n") | map(select(length > 0))')
  unknown=$(jq -r --argjson now "$now_epoch" --argjson grace "$grace" --argjson keys "$keys_json" "$JQ_CRONLIB"'
    [.entries[] | select(_missed_untold($now)) | .key] as $untold
    | $keys[] | select(. as $k | ($untold | any(. == $k)) | not)
  ' "$REGISTRY" 2>/dev/null || true)
  updated=$(jq --argjson now "$now_epoch" --argjson grace "$grace" --argjson keys "$keys_json" \
      --argjson all "$ack_all" --arg nowIso "$now_iso" "$JQ_CRONLIB"'
    .entries |= map(
      if ($all == 1 and _missed_pending($now; $grace)) or (_missed_untold($now) and (.key as $k | $keys | any(. == $k))) then
        .missedNotifiedAt = $nowIso | ._acked = true
      else . end)
    | ([.entries[] | select(._acked == true) | .key]) as $acked
    | .entries |= map(del(._acked))
    | (if ($acked | length) > 0 then .updatedAt = $nowIso else . end)
    | ._acked = $acked
  ' "$REGISTRY" 2>/dev/null || true)
  if [[ -z "$updated" ]] || ! printf '%s' "$updated" \
      | jq -e '.version == 1 and (.entries | type == "array") and has("_acked")' >/dev/null 2>&1; then
    log_error "missed: transform produced invalid registry; write aborted"
    echo "missed: transform failed; registry left untouched" >&2
    exit 1
  fi
  if [[ "$(printf '%s' "$updated" | jq '._acked | length')" != "0" ]]; then
    local final
    final=$(printf '%s' "$updated" | jq 'del(._acked)' 2>/dev/null || true)
    if [[ -z "$final" ]] || ! printf '%s' "$final" \
        | jq -e '.version == 1 and (.entries | type == "array")' >/dev/null 2>&1; then
      log_error "missed: final registry invalid; write aborted"
      echo "missed: transform failed; registry left untouched" >&2
      exit 1
    fi
    printf '%s\n' "$final" | write_atomic
  fi
  printf '%s' "$updated" | jq -r '._acked[] | "acked key=\(.)"'
  if [[ -n "$unknown" ]]; then
    printf '%s\n' "$unknown" | while IFS= read -r k; do
      echo "missed: '$k' is not a pending missed reminder (already acknowledged, fired late, or unknown)" >&2
    done
    exit 1
  fi
}

# ------------------- dispatch -------------------

ensure_jq

case "$SUBCMD" in
  seed-defaults)  cmd_seed_defaults "$@";;
  upsert)         cmd_upsert "$@";;
  tombstone)      cmd_tombstone "$@";;
  set-alive)      cmd_set_alive "$@";;
  adopt-unknown)  cmd_adopt_unknown "$@";;
  audit)          cmd_audit "$@";;
  pause)          cmd_pause "$@";;
  resume)         cmd_resume "$@";;
  migration-mark) cmd_migration_mark "$@";;
  prune-expired)  cmd_prune_expired "$@";;
  recreate-args)  cmd_recreate_args "$@";;
  live-ids)       cmd_live_ids "$@";;
  mark-fired)     cmd_mark_fired "$@";;
  missed)         cmd_missed "$@";;
  ""|-h|--help)
    cat <<USAGE
writeback.sh — sole writer for memory/crons.json

Usage:
  writeback.sh seed-defaults
  writeback.sh upsert --source <src> --cron <expr> --prompt <p> --recurring <bool>
                      [--key <k>] [--harness-task-id <id>] [--note <n>]
                      [--target-epoch <epoch-seconds>]
  writeback.sh tombstone {--key <k> | --harness-task-id <id>} [--reason <r>]
  writeback.sh set-alive --key <k> --harness-task-id <id>
  writeback.sh adopt-unknown < <cronlist-output>
  writeback.sh audit < <cronlist-output>
  writeback.sh pause --key <k>
  writeback.sh resume --key <k> [--harness-task-id <id>]
  writeback.sh migration-mark --value <imported|declined|auto-imported>
  writeback.sh prune-expired [--keep-ids <live task ids, comma-separated>]
  writeback.sh recreate-args --key <k>     (one JSON line: exact CronCreate args)
  writeback.sh live-ids < <cronlist-output>   (task ids for --keep-ids; exit 4 on drift)
  writeback.sh mark-fired < <UserPromptSubmit payload>   (hooks/cron-fired.sh)
  writeback.sh missed [--grace <sec>] [--show <k>] [--ack <k>]... [--ack-all]

Env:
  CLAUDE_PROJECT_DIR  Root of the agent workspace (default: \$PWD).
USAGE
    exit 0
    ;;
  *)
    echo "writeback.sh: unknown subcommand '$SUBCMD'" >&2
    echo "Run writeback.sh --help for usage." >&2
    exit 2
    ;;
esac
