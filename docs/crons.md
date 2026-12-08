# Cron persistence

ClawCode maintains a workspace-level **cron registry** at `memory/crons.json`. It is the source of truth for every scheduled task the user wants alive across sessions.

## Why this exists

Claude Code's `CronCreate` tool creates in-memory scheduled tasks that **die when the session ends**. The tool description itself says so:

> Jobs live only in this Claude session — nothing is written to disk, and the job is gone when Claude exits.

The `durable: true` parameter promises `.claude/scheduled_tasks.json` persistence, but in practice it's a no-op — only a stale `.lock` file is left behind. This meant that heartbeat, dreaming, imported OpenClaw reminders, and ad-hoc "remind me in 2h" crons all silently disappeared between sessions.

The registry + reconcile pattern solves this: every cron the user creates is tracked in `memory/crons.json`; at the start of every session, a hook calls `CronList` against the harness, sees what's missing, and recreates it.

## User commands

All via `/agent:crons` — but the skill **also auto-loads on natural-language requests** for any future-time commitment, in any conversation language and on any channel (CLI, WhatsApp, Telegram, etc.):

- "recordame en 5 minutos comprar pan" / "remind me in 5 minutes to buy bread"
- "avísame mañana a las 9" / "wake me up tomorrow at 9"
- "todos los lunes a las 8 hazme acordar X" / "every Monday at 8 remind me X"
- "cada 30 minutos chequeá Y" / "every 30 minutes check Y"

| Command | What it does |
|---|---|
| `/agent:crons list` | Show all reminders with status (✅ alive, ⚠️ missing, ⏸ paused). |
| `/agent:crons add` (or natural language) | Create a reminder. Persists across sessions. The agent calls `bin/cron-from.sh` for time math; never invents the cron expression. |
| `/agent:crons delete <key|N>` | Remove with `AskUserQuestion` confirmation. |
| `/agent:crons pause <key>` | Stop without deleting (registry entry kept). |
| `/agent:crons resume <key>` | Re-enable a paused reminder. |
| `/agent:crons reconcile` | Force a manual sync (same as SessionStart does automatically). |
| `/agent:crons import` | Import OpenClaw crons from `~/.openclaw/cron/jobs.json`. |

## Time arithmetic — `bin/cron-from.sh`

Reminders coming from natural language ("in 3 minutes", "tomorrow at 9am", "every Monday") need to be turned into a 5-field cron expression. **The agent never does this math itself.** LLMs miscompute timezones inconsistently (sometimes UTC, sometimes local), and the cron daemon interprets expressions in the host's LOCAL time — a mismatch silently fires reminders 4+ hours late or never.

The `bin/cron-from.sh` helper is the single source of truth. It:
- Reads the host clock as epoch seconds (timezone-independent)
- Reformats into cron fields using the host's local timezone
- Returns single-line JSON: `{"cron": "...", "human_local": "...", "iso_local": "...", "epoch": ..., "recurring": ..., "kind": "..."}`

| User intent | Helper call | Example output cron |
|---|---|---|
| "in 3 minutes" | `cron-from.sh relative 3 minutes` | `25 13 19 4 *` |
| "in 2 hours" | `cron-from.sh relative 2 hours` | `25 15 19 4 *` |
| "at 14:30" today | `cron-from.sh absolute "14:30"` | `30 14 19 4 *` (rolls to tomorrow if past) |
| "tomorrow at 9am" | `cron-from.sh absolute "09:00" tomorrow` | `0 9 20 4 *` |
| "every day at 8am" | `cron-from.sh recurring daily "08:00"` | `0 8 * * *` |
| "every Monday at 9am" | `cron-from.sh recurring weekly mon "09:00"` | `0 9 * * 1` |
| "every 30 minutes" | `cron-from.sh recurring every 30 minutes` | `*/30 * * * *` |
| "every 2 hours" | `cron-from.sh recurring every 2 hours` | `0 */2 * * *` |

The skill (`skills/crons/SKILL.md`) instructs the agent to map user intent to one of these calls and pass the helper's `.cron` output verbatim to `CronCreate`. The `.human_local` field is used for the user-facing confirmation, so the time the agent shows always matches what the daemon will actually fire.

The helper supports BSD `date` (macOS) and GNU `date` (Linux) — detected at runtime. DST transitions are handled by the system tzdata.

## Registry schema

`memory/crons.json`:

```jsonc
{
  "version": 1,
  "updatedAt": "2026-04-13T15:00:00Z",
  "migration": { "openclawOffered": false, "openclawAnsweredAt": null },
  "firedTracking": { "since": "2026-12-01T12:00:00Z" },
  "audit": {
    "at": "2026-04-13T15:00:00Z",
    "expected": 5,
    "alive": 5,
    "orphaned": 0,
    "relinked": 0,
    "blocked": 0,
    "unknown": 0,
    "orphanKeys": [],
    "blockedKeys": [],
    "format": "schedule-text",
    "notes": []
  },
  "entries": [
    {
      "key": "heartbeat-default",
      "cron": "*/30 * * * *",
      "prompt": "Run /agent:heartbeat",
      "recurring": true,
      "source": "default-heartbeat",
      "note": "Default 30-min heartbeat",
      "createdAt": "2026-04-13T15:00:00Z",
      "lastSeenAlive": "2026-04-13T15:00:00Z",
      "harnessTaskId": "abc12345",
      "paused": false,
      "tombstone": null,
      "adoptedAt": null,
      "targetEpoch": null
    }
  ]
}
```

### Field reference

| Field | Meaning |
|---|---|
| `key` | Stable logical ID. Defaults use fixed keys; OpenClaw uses `openclaw-<uuid>`; ad-hoc uses `harness-<taskId>`. |
| `cron` | 5-field cron expression in local time. |
| `prompt` | The prompt the cron will enqueue when it fires. |
| `recurring` | `true` = fires every match; `false` = one-shot. |
| `source` | Enum: `default-heartbeat`, `default-dreaming`, `openclaw-import`, `agent-onboarding`, `backlog-reminder`, `ad-hoc`, `user-manual`. |
| `harnessTaskId` | The 8-hex ID assigned by Claude Code when the cron was created. Changes every reconcile. |
| `lastSeenAlive` | Last time the reconcile flow confirmed this cron was alive in `CronList`. |
| `paused` | `true` → skipped by reconcile until resumed. |
| `tombstone` | ISO timestamp set when the user deletes the entry, or when a one-shot is retired (fired, missed or expired — see `tombstoneReason`). Non-null entries are skipped by reconcile (resurrection-proof). Kept indefinitely; `/agent:doctor` warns when tombstones are older than 30 days. |
| `adoptedAt` | Non-null if the entry came from `adopt-unknown` (a cron that existed in harness but not in registry — e.g., hook crashed). |
| `tombstoneReason` | Optional. `cron-delete` when the PostToolUse hook tombstoned the entry after a `CronDelete` (lets `pause` undo a delete that was really the first half of a legacy-order PAUSE). For one-shots: `fired` (its prompt was submitted — see "One-shot fire tracking"), `missed` (its time passed and it never fired), `fired-late` (retired as missed, then the queued prompt ran after all), `expired` (time passed before fire tracking began, or tracking has not begun; no evidence either way). |
| `firedAt` | One-shots only: when Claude Code submitted the reminder's prompt (stamped by `hooks/cron-fired.sh` through `writeback.sh mark-fired`). |
| `missedAt` | One-shots only: when `prune-expired` found the reminder's time had passed without it firing. |
| `missedNotifiedAt` | When the agent acknowledged telling the user about a missed reminder (`writeback.sh missed --ack <key>`); until then it is listed by `writeback.sh missed`, the SessionStart hook and the heartbeat. |
| `targetEpoch` | For one-shots: epoch seconds of the intended firing time, recorded at creation from `cron-from.sh`'s real date math (stamp line 3). `null` for recurring entries and for entries created before this field existed. This is what lets `prune-expired` retire fired one-shots safely — a 5-field cron carries no year, so date math alone cannot decide expiry. |

Top-level `audit` (written by `writeback.sh audit`, absent until the first audit runs): the last mechanical CronList-vs-registry diff — `at`, `expected` (active entries), `alive`, `orphaned` (safe to auto-recreate), `relinked` (entries re-bound to a surviving harness id instead of recreated), `blocked` (entries with AMBIGUOUS live duplicates — never auto-recreated, surfaced for manual resolution), `unknown` (live harness crons not in the registry), `orphanKeys[]`, `blockedKeys[]`, `format` (`json` = CronList's structured result, raw crons and full prompts, as audited by the PostToolUse hook; `cron` = every text job showed a raw cron and a full prompt; `schedule-text` = newer text CronList with schedules in words / cut prompts; `empty`) and `notes[]` (`scheduled-tasks-disabled` when CronList said scheduled tasks are off in that session). This is what `/agent:doctor` reads offline to warn about reminders that are registered but not firing (issue #32's silent-orphan failure mode).

Top-level `firedTracking` (`{since}`, absent until tracking starts): when this registry started recording `firedAt` — the first prompt `hooks/cron-fired.sh` saw, i.e. the first session that actually loaded the hook. Not SessionStart: Claude Code registers hooks when a session starts, so a session that was already running when the plugin was installed or updated runs the new SessionStart script (on `/clear` or compaction) but not the new UserPromptSubmit hook, and its one-shots fire without leaving `firedAt`. One-shots that could have run before `since` — due less than 180 s after it, because one-shots run up to 90 s early — or while it is absent carry no evidence either way, so `prune-expired` retires those silently (`expired`) instead of reporting them as missed.

Top-level `auditFailure` (`{at, reason}`): written when an audit attempt exits 4 (unparseable CronList or blank input) — entries and the last good `audit` are left untouched — and cleared by the next successful audit. Doctor uses it to say "audit failing since …" instead of presenting an old `audit` as current.

## How it works

### Components

- **`bin/cron-from.sh`** — deterministic cron expression generator (see "Time arithmetic" above). Pure bash + jq; no LLM math. Single source of truth for converting natural-language times into cron expressions in host-local TZ.
- **`skills/crons/writeback.sh`** — the sole writer to the registry. Subcommands: `seed-defaults`, `upsert`, `tombstone`, `set-alive`, `adopt-unknown`, `audit`, `pause`, `resume`, `migration-mark`, `prune-expired`, `mark-fired` (stdin: a UserPromptSubmit payload; the first one also starts fire tracking), `missed [--grace <s>] [--ack <k>]… [--ack-all]`, plus the read-only `recreate-args --key <k>` (one JSON line with the exact `CronCreate` arguments of an entry — repair loops use it so prompts are copied from the registry, never from a truncated `CronList` line) and `live-ids` (the task ids of a `CronList` result on stdin, comma-separated; exit 4 when `audit` would reject the listing). Atomic write (tmp-file + mv), lockfile-protected (`memory/.crons-lock/`). `set-alive` and `audit` also refresh the `.reconciling` marker mtime when the marker exists **and is still fresh (<10 min)**, so the hooks' bypass window slides as long as a reconcile keeps making real progress — a stale marker left by a crashed reconcile is never resurrected. `prune-expired` retires `recurring=false` entries that are done — `fired` (`firedAt` set), `missed` (`targetEpoch` passed without firing, due at least 180 s after `firedTracking.since`) or `expired` (it could have run before fire tracking began) — and reports legacy date-shaped entries (no `targetEpoch`) as suspects without mutating them. `missed` lists missed reminders the user has not been told about and `--ack` records that they were. `audit` is the mechanical completion check: it takes the FULL `CronList` output on stdin in either harness shape, or CronList's structured result (`{"jobs": […]}`, what the PostToolUse hook receives — see "CronList contract" below; blank input, any line that is neither a job line nor the known "scheduled tasks are turned off" header, or a job without a string id/schedule/prompt = exit 4, entries untouched, only `auditFailure` recorded), matches jobs to entries **by task id** (schedule and prompt text are informational), refreshes `lastSeenAlive` for confirmed-alive entries, safely relinks an orphaned entry when exactly one unclaimed live job is compatible with it and no other orphan is — the "CronCreate succeeded but set-alive never ran" case; compatible = same recurring flag, same prompt (a prompt shown cut with `…` must be a prefix of the registry prompt) and a schedule equal to the entry's cron or to that cron rendered in words the way Claude Code renders it (unknown wording counts as compatible, so ambiguity ends up blocked rather than duplicated) — and classifies the rest: `orphan` (no matching live cron; safe for callers to recreate) vs `blocked` (matching live duplicates exist but the link is ambiguous; callers must NEVER auto-recreate these — that would add a third copy — and must skip `adopt-unknown` while any exist). Persists the `.audit` summary and prints `orphan key=…` / `blocked key=…` lines plus `audit: alive=K/N orphaned=X relinked=L blocked=B unknown=M`.
- **`hooks/reconcile-crons.sh`** — SessionStart. Seeds defaults, prunes expired one-shots (best-effort, never blocks the reconcile), lists missed reminders for the agent to report (at startup/resume; not after `/clear` or compaction), cleans legacy `.crons-created` and a stale (≥10 min) `.reconciling` marker, detects migration need, emits a reconcile envelope for the agent to execute. The envelope carries **counts only** (active / paused / deleted, counted with `jq`) — never the prompts, which made it grow past what survives context compaction on large registries; the agent fetches each orphan's arguments with `recreate-args`.
- **`hooks/cron-posttool.sh`** — PostToolUse. Captures ad-hoc `CronCreate` (as `source: ad-hoc`) and tombstones on `CronDelete`. On `CronList` it does the bookkeeping the heartbeat, `/agent:crons list`, the reconcile envelope and `/agent:doctor` used to ask the model for: `prune-expired`, then `audit` fed with the tool's structured result (`{"jobs": [{id, cron, humanSchedule, prompt, recurring, durable, nextFireAt}]}` — raw crons and full prompts, so relinking compares exact values; a text result is passed as text), then `missed`; it returns the outcome as `additionalContext` next to the CronList output (`[clawcode] CronList auto-audit …`: `orphan`/`blocked`/`relinked` lines, the `audit:` summary, `missed key=` lines) and the audit is persisted as `.audit`. The model only calls `CronList` and reads that block — no more pasting ~30 listing lines into a Bash heredoc every heartbeat. Exit 4 is reported in the block as `auto-audit FAILED`; if the block is missing (hooks not running) callers fall back to piping the output by hand. Repair of orphans is unchanged (`recreate-args` → `CronCreate` → `set-alive`). Also persists the helper's target epoch (stamp line 3) as `targetEpoch` when the stamp cron matches the created cron. Tolerant of the current and legacy harness response formats (`CronDelete` now answers `{"id": …}`; PostToolUse only fires on success, so it tombstones unless the response explicitly reports a failure). Capture of `CronCreate` is suppressed while the `memory/.reconciling` marker is fresh (prevents duplicates during reconcile / import / resume batches); `CronDelete` is **never** suppressed — a suppressed delete left the entry active and the next reconcile resurrected it.
- **`hooks/cron-fired.sh`** — UserPromptSubmit. Pipes every submitted prompt to `writeback.sh mark-fired`, which stamps `firedAt` on the due one-shot with that prompt and retires it. Silent (this event's stdout would be added to the conversation), never blocks a prompt, and writes nothing for ordinary prompts (one jq pass, no lock).
- **`hooks/cron-pretool.sh`** — PreToolUse. Gates `CronCreate` so the cron expression must come from a recent `bin/cron-from.sh` invocation. Reads `memory/.cron-last-stamp` (three lines: cron, epoch, target epoch; the gate consumes the first two), exits 2 with a pedagogical stderr message if the stamp is missing, stale (>120s), or its cron doesn't match `tool_input.cron` — every rejection also teaches the mid-reconcile recovery (re-touch the marker and retry). Same `.reconciling` bypass as the posttool hook — SessionStart reconcile replays crons from the registry and must not be gated.
- **`skills/crons/SKILL.md`** — agent-facing dispatcher. Routes subcommand phrasings (and natural-language requests) to the right flow, calls `bin/cron-from.sh` for time math, then `CronCreate` / `CronDelete` as needed.

### Session-start flow

```
1. hooks/reconcile-crons.sh (SessionStart)
   a. Inject identity (SOUL/IDENTITY/USER)
   b. writeback.sh seed-defaults  (idempotent if valid; quarantines+rebuilds if corrupt)
   b2. writeback.sh prune-expired  (best-effort: retires fired, missed and
       expired one-shots; reports legacy date-shaped suspects in the banner)
   b3. writeback.sh missed --grace 0  (startup/resume only): print the
       "=== CLAWCODE MISSED REMINDERS ===" block — tell the user, then
       writeback.sh missed --ack <key>
   c. Remove legacy .crons-created marker
   d. Detect migration (IMPORT_BACKLOG.md + ~/.openclaw/cron/jobs.json + unanswered)
   e. Remove a stale (>=10 min) memory/.reconciling left by an earlier session
   f. Build the reconcile envelope (counts only — no prompts); emit atomically

2. Agent executes the envelope (audit-first; every count below is computed
   mechanically by writeback.sh, never by the agent)
   - ToolSearch → CronList  (the PostToolUse hook runs prune-expired +
     writeback.sh audit on the result and returns the summary: refresh
     lastSeenAlive, relink survivors, print orphan keys; "auto-audit FAILED"
     / exit 4 = format drift → stop. Without the hook: pipe it to audit)
   - touch memory/.reconciling, then for each remaining orphan key:
     writeback.sh recreate-args → CronCreate (verbatim args) → writeback.sh
     set-alive (each set-alive/audit refreshes the still-fresh .reconciling
     marker, so the bypass window slides while the reconcile progresses;
     individual failures don't abort the loop)
   - CronList again (re-audited by the hook); retry the orphans once if needed
   - adopt-unknown only if the audit saw unknown>0 AND blocked=0 (adopting
     ambiguous duplicates would cement them), then one final audit
   - print the last audit line verbatim as the completion summary; if
     orphans or blocked entries remain, tell the user explicitly →
     rm .reconciling
   - The envelope is declared a SINGLE unit of work: an interleaved chat
     reply must resume the pending steps in the same turn (issue #32 +
     the 2026-06-09 mid-reconcile stall)
   - If migration STEP 9 is present, agent calls AskUserQuestion and handles answer
```

### Ad-hoc capture flow

```
User: "remind me in 4 hours to exercise"
  → Agent calls CronCreate(cron="...", prompt="...", durable=true)
  → PostToolUse hook fires → cron-posttool.sh
    - If memory/.reconciling is fresh (<10 min since last refresh): skip (we're reconciling)
    - Else: parse task_id from response → upsert into registry as source=ad-hoc,
      carrying targetEpoch from the stamp's line 3 (when the stamp cron matches)
```

### One-shot fire tracking (fired vs missed)

Claude Code deletes a one-shot after it runs and never catches up one whose time passed while it was closed (`--resume` does not restore past one-shots either). Before fire tracking, `prune-expired` could only see that `targetEpoch` had passed, so a reminder that never went out was retired exactly like one that did — silently. Now:

```
CronCreate (one-shot) ─► entry {recurring:false, targetEpoch}
   │
   ├─ fires: Claude Code submits its prompt as a turn
   │    → UserPromptSubmit → hooks/cron-fired.sh → writeback.sh mark-fired
   │    → firedAt=now, tombstone=now, tombstoneReason=fired     (done; never re-created)
   │
   └─ never fires (Claude Code closed, or the job was lost)
        → next prune-expired (SessionStart, heartbeat, list, reconcile)
        → tombstone=now, tombstoneReason=missed, missedAt=now  (out of the schedule, so
          no repair re-creates it for next year)
        → listed by `writeback.sh missed` until acknowledged:
          SessionStart prints "=== CLAWCODE MISSED REMINDERS ===", the heartbeat
          tells the user in their language ("Missed reminder: X, was due at Y"),
          then `writeback.sh missed --ack <key>`
```

Matching rules in `mark-fired`: the submitted prompt must equal the entry's prompt (whitespace-insensitive); only unpaused, unfired one-shots that are due count (`targetEpoch` at most 180 s ahead — one-shots set for `:00`/`:30` run up to 90 s early); among several with the same prompt the one due most recently (`targetEpoch` ≤ now) is taken, then the earliest one due within the next 180 s, then one without `targetEpoch`. Ordinary prompts cost one jq pass and no lock, and a prompt far longer than every pending one-shot is ruled out before its whitespace is normalized. A one-shot that the current `CronList` still lists is left alone by the CronList hook's prune even past its time (`prune-expired --keep-ids`, ids from `live-ids`): it is queued behind a busy turn, not missed. A listing the parser does not fully recognize prunes nothing, since its ids cannot be trusted. A prompt that came due while Claude was busy runs once it is idle: if `prune-expired` had already retired it as missed, the late fire marks it `fired-late` and it leaves the missed list. That is also why `missed` hides misses younger than 15 minutes by default (`--grace`), and why the SessionStart hook skips the report after `/clear` and compaction. Reminders missed more than 7 days ago stop being listed. Missed reminders that asked the agent to act (send a message, run a task) are reported, never executed late on the agent's own initiative.

### Failure modes (all non-blocking)

| Failure | Behavior |
|---|---|
| `memory/crons.json` corrupt | Writeback quarantines to `.corrupt-<ts>` and rebuilds from defaults. |
| `jq` not installed | Reconcile emits a degraded envelope with only the two defaults. |
| CronCreate fails for one entry | Logged to `memory/crons-errors.jsonl`. Next reconcile retries. |
| Hook itself errors | Exit 0 with a warning. Session start is never blocked. |
| `CronList` format changes upstream | Both known shapes are parsed (see "CronList contract"). Anything else aborts loudly (`harness shape drift`): `audit` and `adopt-unknown` exit 4 on blank input or ANY non-empty line that is neither a job line nor the known header, with entries untouched (`audit` records `auditFailure` so doctor shows the audit as failing, not its old numbers as current). |
| `CronDelete` while a reconcile/import marker is active | Still tombstones the entry (only `CronCreate` capture is suppressed by the marker), so the next reconcile cannot resurrect a deleted reminder. PAUSE records the pause before its `CronDelete`; a legacy-order pause (delete first) is undone by `writeback.sh pause` when the tombstone came from that delete less than 10 minutes earlier. |
| Live job unknown to the registry, with a prompt cut by `CronList` | `adopt-unknown` adopts only jobs it can replay losslessly (full prompt; schedule that is a cron or words that map back to one) and prints `skipped id=… reason=…` for the rest instead of storing a guessed prompt. |
| Reconcile envelope partially executed (agent stalled, turn ended, per-entry failures) | `writeback.sh audit` is the mechanical completion check: the envelope re-audits after recreation and retries once; orphans that survive are persisted in `.audit`, surfaced to the user, warned about by `/agent:doctor`, and self-healed by the heartbeat's always-on cron-health step (every 30 min) — a long-running session no longer waits days for the next SessionStart. |
| Two sessions on same workspace | The lock (`memory/.crons-lock/`) serializes individual registry writes only — it does NOT stop both sessions from reconciling and double-creating harness crons. Fire tracking is per workspace as well: if one session runs `hooks/cron-fired.sh` while another — started before the plugin was installed or updated — does not, the one-shots that fire in the second session leave no `firedAt` and are reported as missed. Restart every session of the agent after an update. Known limitation; a registry session-lease is the planned fix. |
| Same cron + prompt re-inserted under a different key | `writeback.sh upsert` refuses with exit 5 and a pedagogical message pointing at the existing entry. Prevents the "hook captured as `harness-<id>` then manual upsert with custom key" duplicate pattern. `--source openclaw-import` is exempt (batch imports may carry repeated payloads). |
| `CronCreate` called without a fresh `cron-from.sh` stamp | `hooks/cron-pretool.sh` blocks with exit 2 and a stderr message instructing the agent to run the helper. Covers the three failure modes of skipping the helper: no stamp at all, stamp stale (>120s), or stamp cron doesn't match `tool_input.cron`. Bypassed only when `memory/.reconciling` marker is fresh (<10 min since its last refresh). |
| Reconcile outlives the 10-min marker (chat interleaved between batches) | `writeback.sh set-alive` refreshes the marker mtime on every recreated entry, so the bypass window slides with real progress. If it still expires, every pretool rejection teaches the recovery: re-touch `memory/.reconciling` and retry. Note the sliding window also extends PostToolUse capture suppression for ad-hoc creates issued mid-reconcile. |
| One-shot came due while Claude Code was closed (or the job was lost) | Never fired, so no `firedAt`: `prune-expired` retires it as `missed` and `writeback.sh missed` keeps it listed — reported at the next SessionStart and by the heartbeat — until the agent acknowledges telling the user. Before fire tracking it was retired silently (`[auto-pruned …]`). |
| One-shot reminder already fired | `hooks/cron-fired.sh` retires it the moment its prompt is submitted; `prune-expired` (run by every SessionStart reconcile) also retires `recurring=false` entries that fired or whose `targetEpoch` passed, so they stop being resurrected a year later. Legacy date-shaped entries without `targetEpoch` are only REPORTED as suspects in the banner — the year of a 5-field cron is ambiguous, so they are never auto-removed; the user verifies and runs `/agent:crons delete <key>`. Intentional annuals (created >7 days before their date) are not flagged. |

## Harness assumptions (verified empirically 2026-04-13)

Probed `CronCreate` / `CronList` / `CronDelete` schemas + live calls:

1. **Full Cron\* tool surface:** exactly three tools exist — `CronCreate`, `CronList`, `CronDelete`.
2. **`CronCreate` main description contradicts its `durable` parameter.** Main text says *"nothing is written to disk"*; the flag claims to persist. Empirical check confirms the main description is authoritative.
3. **`CronCreate` response format:** `Scheduled <recurring|one-shot> job <8hex-id> (<cron-expr>). Session-only (not written to disk, dies when Claude exits). Auto-expires after 7 days. Use CronDelete to cancel sooner.` (Newer: `Scheduled recurring job <id> (<schedule>). Next run: … ` / `Scheduled one-shot task <id> (…)`; the hook reads `tool_response.id`.)
4. **`CronList` response format (text, one line per job):** `<8hex-id> — <cron-expr> (recurring|one-shot) [session-only|durable]: <prompt>`. Empty = the literal string `No scheduled jobs.`. Changed later — see "CronList contract" below.
5. **Task IDs are 8 hex chars** (~4B namespace).
6. **`CronList` includes the full `prompt`** → adoption is lossless. No longer true in newer versions (prompts are cut), so adoption is now restricted to rows that are still lossless.

### CronList contract (both shapes, re-verified on Claude Code 2.1.33x)

```
old: <8hex> — <cron-expr> (recurring|one-shot) [session-only|durable]: <full prompt>
new: <8hex> — <schedule> (recurring|one-shot)[ [session-only]][, next run <time>]: <prompt>
```

In the new shape `<schedule>` is the cron rendered in words when Claude Code can (`Every 30 minutes`, `Every day at 9:00 PM`, `Weekdays at 7:45 AM`, `Every Monday at 8:00 AM`, `Every hour at :15`) and the raw cron otherwise (`17 10,15,21 * * *`, one-shot dates such as `21 15 2 12 *`); the `[session-only]` tag is omitted for durable jobs; `next run` includes the scheduler's per-job offset; and the prompt is cut to its first line and about 80 columns, ending in `…`. A header line `Scheduled tasks are turned off in this session, …` may precede the jobs. `writeback.sh` parses both shapes with one jq parser, matches by task id, and treats schedule and prompt text as informational.

What the model sees is that text; a PostToolUse hook receives the tool's structured result instead (verified in Claude Code 2.1.322–2.1.334 transcripts, `toolUseResult` of `CronList`):

```json
{"jobs": [{"id": "88e98bc3", "cron": "*/30 * * * *", "humanSchedule": "Every 30 minutes",
           "prompt": "Run /agent:heartbeat", "recurring": true, "durable": false,
           "nextFireAt": 1794413281332.27}]}
```

(`{"jobs": []}` when empty; `recurring` is present, `true`, for recurring jobs only — one-shots leave it out.) It carries the raw cron and the full, uncut prompt; `hooks/cron-posttool.sh` hands it to `audit` as is, and `audit` / `adopt-unknown` read it whenever stdin starts with `{` or `[`. `CronDelete` answers `{"id": "<id>"}` (shown as `Cancelled job <id>.`); an unknown id fails validation and goes to PostToolUseFailure, not PostToolUse.
7. **Recurring tasks auto-expire after 7 days** in the harness. Reconcile recreates them.
8. **A fired task's prompt is submitted as a turn.** It reaches `UserPromptSubmit` hooks like a typed prompt (Claude Code documents that the event fires for session-scoped scheduled tasks), and the transcript entry carries `turnOrigin: "scheduled"` and `scheduledTaskId`. One-shots delete themselves after running; missed fires are not caught up.

## What the fix does NOT do

- **Does not revive crons created before the fix was installed.** Pre-fix ad-hoc crons were never persisted anywhere — they can't be recovered. Users need to recreate them.
- **Does not run crons while Claude Code is closed.** For 24/7, use `/agent:service install` (launchd/systemd wrapper).
- **Does not bypass the 7-day harness auto-expiration.** Each session's reconcile recreates them, so effectively they always appear alive — but if a workspace goes untouched >7 days, the harness forgets them; the next session resurrects.

## User-facing management

### Doctor check

`/agent:doctor` now reports on the registry, including the last persisted audit and its age:

```
Cron registry · 5 active · 1 paused · 2 tombstoned · last audit 2026-06-11T16:10 (12m ago): 5/5 alive
jq · jq available in PATH
```

If the last audit recorded orphans (registry says active, harness fires nothing — the issue #32 failure mode), doctor warns with the orphaned keys and points at `/agent:crons reconcile`; when that audit is more than 24 h old the orphans are reported "as of that audit — re-check" rather than as current. An audit older than 24 h is itself a warning (the heartbeat audits every beat, so it means the heartbeat is not running). If an audit attempt failed after the last good one (`auditFailure`: CronList format drift or blank input), doctor reports "audit FAILING since …" and labels the stored numbers as possibly stale instead of presenting them as current. If it recorded blocked entries (ambiguous live duplicates that auto-repair refuses to touch), doctor warns with those keys and points at `/agent:crons list` for manual resolution (link the right live id with `writeback.sh set-alive`, or `CronDelete` the extras). If stale tombstones (>30 days) are found, doctor flags a warn. This is informational: tombstoned entries are inert and deliberately kept (they are what makes deletion resurrection-proof). Nothing purges them automatically; remove them from `memory/crons.json` by hand only if the list bothers you.

### Audit trail

- `memory/crons-pending.jsonl` — one line per captured PostToolUse event (for debugging).
- `memory/crons-errors.jsonl` — any writeback failures during reconcile.
- `memory/crons.json.corrupt-<ts>` — quarantined bad registries (manual cleanup when safe).

## Relation to other features

- **Service / 24/7:** `/agent:service install` wraps Claude Code in launchd/systemd. With it, the REPL is always running, so crons fire on schedule. Without it, crons only fire while a REPL is open (as documented). Registry persistence solves a different problem (reminders surviving restarts) — the service is orthogonal.
- **Heartbeat / dreaming:** the two built-in recurring tasks (`heartbeat-default` every 30 min, `dreaming-default` at 3 AM) are seeded automatically. User can pause/resume/delete them like any other reminder.
- **Import flow (`/agent:import`):** Step B uses `writeback.sh seed-defaults`. Step D.5 and E.3 use `writeback.sh upsert` with explicit `--source openclaw-import` / `--source backlog-reminder` keys, and suppress PostToolUse via the `.reconciling` marker to avoid duplicate capture.
