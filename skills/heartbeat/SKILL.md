---
name: heartbeat
description: Run agent heartbeat — periodic checks, memory consolidation, proactive work. Triggers on /agent:heartbeat, "heartbeat", "heartbeat check", "periodic check", "consolidar memoria".
user-invocable: true
---

# Heartbeat

Run the agent's periodic checks. Triggered every 30 minutes by a local cron, or manually.

## How it works

1. **Cron health (ALWAYS — even outside active hours).** This is infrastructure, not a user-facing check; it is what heals orphaned reminders in long-running sessions (see issue #32). This step manages its own state: it reads AND writes the `cronAudit` field of `memory/heartbeat-state.json` itself, here, regardless of whether the later steps run. Every heartbeat:
   - Load the tools once per session if needed: `ToolSearch(query="select:CronList,CronCreate")`.
   - Call `CronList` — that is the whole check. ClawCode's PostToolUse hook does the bookkeeping on that result by itself, in this order: retires one-shots that fired or were missed (`prune-expired`, so the repair below can never resurrect them), audits the jobs against the registry by task id with their full prompts (`audit`, saved to `memory/crons.json` → `.audit`) and lists missed reminders. It returns a `[clawcode] CronList auto-audit` block next to the CronList output: `orphan key=…` / `blocked key=…` / `relinked key=…` lines, the `audit: alive=K/N orphaned=X relinked=L blocked=B unknown=M` summary and, if any, `missed key=…` lines. **Do not paste the listing into `writeback.sh audit`** — it is already done.
     - Block missing (hooks not running): fall back to doing it by hand — `bash "$CLAUDE_PLUGIN_ROOT/skills/crons/writeback.sh" prune-expired`, pipe the FULL CronList output to `… writeback.sh audit`, then `… writeback.sh missed`.
     - Block says `auto-audit FAILED` (exit 4: CronList shape not recognized): stop, surface it, do not create anything.
   - Missed reminders (`missed key=… due=… prompt=…` lines): each is a one-shot that never fired (Claude Code was closed or busy at its time). Inside active hours (step 2's window), tell the user: one short line each, in their language, on the channel the reminder was meant for (e.g. "Recordatorio perdido: <what>, debía salir a las <due>"; `writeback.sh missed --show <key>` prints the full prompt; don't run its task yourself, offer to), then `writeback.sh missed --ack <key>` so it is never repeated. Outside active hours leave them unacknowledged — the first beat inside the window reports them.
   - If `orphaned=0` and `blocked=0`: clear `cronAudit.pending` in `memory/heartbeat-state.json` if set — done, say nothing.
   - If `orphaned>0`: repair `orphan key=` lines ONLY (NEVER `blocked key=` lines — those have ambiguous live duplicates; recreating them would add a third copy). `touch "$CLAUDE_PROJECT_DIR/memory/.reconciling"` (the registry's crons are replayed verbatim, so the cron-from.sh stamp gate must be bypassed), then for each orphan key: `bash "$CLAUDE_PLUGIN_ROOT/skills/crons/writeback.sh" recreate-args --key <key>` (one JSON line with the exact arguments — never copy the prompt from CronList, which cuts it) → `CronCreate` with that cron/prompt/recurring verbatim and `durable: true` → `writeback.sh set-alive --key <key> --harness-task-id <new id>`; continue past individual failures. Then `rm -f "$CLAUDE_PROJECT_DIR/memory/.reconciling"` immediately and call `CronList` again — the hook re-audits; read its new summary line.
   - **Notification throttle:** write the keys still orphaned-after-repair or blocked into `cronAudit.pending` (with a timestamp) in `memory/heartbeat-state.json`. Notify the user ONLY when the same key(s) were already in `cronAudit.pending` from the previous beat — one notice (orphans: "couldn't re-create X, run /agent:crons reconcile"; blocked: "X has duplicate live reminders, review with /agent:crons list"), then record it as notified so it doesn't repeat every beat.

2. **Check active hours** — read `agent-config.json` for `heartbeat.activeHours`. If outside the window, skip the remaining steps silently (the cron-health step above already ran).

3. **Load state** — read `memory/heartbeat-state.json` (if exists) to know when each check last ran. Avoid repeating checks done less than 30 min ago.

4. **Read HEARTBEAT.md** — this is the checklist. Follow it strictly. Do not infer or repeat old tasks from prior conversations. If nothing in the checklist needs attention, skip to step 7.

5. **Execute checks** — rotate through the items in HEARTBEAT.md, doing 2-4 per heartbeat (not all every time). For each:
   - Memory consolidation: review last 3 daily logs → distill insights → update MEMORY.md
   - Dream review: `dream(action='status')` → note high-recall items not yet promoted
   - Custom checks: whatever the user added to HEARTBEAT.md (emails, health, projects, etc.)

   - Memory index: nothing to do. With the QMD backend the MCP server re-indexes and embeds new memory files by itself (`/agent:doctor` shows when it last did); don't run `qmd` from the heartbeat.

6. **Proactive work** (do without asking):
   - Organize memory files
   - Remove outdated entries from MEMORY.md
   - Check `IMPORT_BACKLOG.md` if it exists — remind user about pending items
   - Verify installed skills are accessible

7. **Update state** — write `memory/heartbeat-state.json` with timestamps for each check performed.

8. **Notify or stay quiet:**
   - If something needs the user's attention → notify (via reply tool if on a messaging channel, or print if CLI)
   - If nothing noteworthy → do nothing. No "heartbeat completed" messages.

## Self-managing the checklist

The agent should **edit HEARTBEAT.md during normal conversations** when something needs periodic attention:

- User says "revísame los emails cada rato" → agent adds `- **Email inbox** — check for urgent unread` to HEARTBEAT.md
- User installs a new skill with periodic needs → agent adds a check for it
- A reminder is due daily → agent adds it to HEARTBEAT.md instead of creating a separate cron
- When a check is no longer needed → agent removes it from HEARTBEAT.md

**Rule:** batch similar checks into HEARTBEAT.md instead of creating multiple cron jobs. Heartbeats are cheaper (one turn, multiple checks) than separate crons (one turn each).

## Active hours

```json
{
  "heartbeat": {
    "activeHours": {
      "start": "08:00",
      "end": "23:00",
      "timezone": "America/Santiago"
    }
  }
}
```

Outside this window, heartbeats skip silently. Configure via `/agent:settings`.

## Scheduling

Created automatically on first session (SessionStart hook):
- Default: `*/30 * * * *` (every 30 minutes)
- Only fires while Claude Code is open and REPL is idle
- For 24/7 heartbeats, use `/agent:service install`
