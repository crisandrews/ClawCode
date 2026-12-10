# Hooks — Agent Lifecycle Events

ClawCode hooks into Claude Code's lifecycle events to inject identity, flush memory, and track sessions. These run automatically — the user doesn't invoke them.

## SessionStart

**When:** Every time a Claude Code session begins.

**What it does:**
1. Checks for `BOOTSTRAP.md` — if present, this is a first-run; triggers the bootstrap ritual
2. Injects identity by reading `SOUL.md`, `IDENTITY.md`, and `USER.md` into the conversation context
3. Reconciles the cron registry (`memory/crons.json`): seeds the default heartbeat (*/30 min) and dreaming (3 AM) entries, retires one-shot reminders that fired or expired, lists the ones that never fired (Claude Code was closed at their time) for the agent to report, and emits an envelope instructing the agent to recreate any registry cron missing from the harness — see [crons.md](crons.md) for the full lifecycle

This is how the agent "wakes up as itself" every session. Without this hook, Claude would start as a generic assistant with no personality.

## UserPromptSubmit

**When:** Every submitted prompt — typed, from a messaging channel, or a scheduled task firing (Claude Code submits a cron's prompt as a turn).

**What it does:** `hooks/cron-fired.sh` hands the prompt to `writeback.sh mark-fired`. When it is the prompt of a due one-shot reminder in `memory/crons.json`, the entry gets `firedAt` and is retired, so the plugin can tell a reminder that went out from one that never did (see [crons.md](crons.md#one-shot-fire-tracking-fired-vs-missed)). The first prompt it sees also starts fire tracking (`firedTracking.since`): a session that was already running when the plugin was installed or updated does not run this hook until Claude Code restarts, so tracking — and missed-reminder reports — begin only once fires can actually be recorded. Silent (this event's output would be added to the conversation), never blocks a prompt, and writes nothing for ordinary prompts once tracking has started.

## PostToolUse (cron tools)

**When:** After `CronCreate`, `CronDelete` or `CronList` succeeds.

**What it does:** `hooks/cron-posttool.sh` captures ad-hoc `CronCreate` calls into the registry and tombstones on `CronDelete`. On `CronList` it retires done one-shots (sparing any the listing still shows, and only when it recognizes the whole listing), audits the tool's structured result against the registry (`writeback.sh audit`), lists missed reminders, and returns the summary to the agent next to the CronList output (`[clawcode] CronList auto-audit …`) — so the heartbeat and `/agent:crons list` only call `CronList` instead of pasting its output into a shell command.

## PreCompact

**When:** Claude Code is about to compress the conversation context (context window getting full).

**What it does:**
- Reminds the agent to save important information from the current conversation to `memory/YYYY-MM-DD.md` before it gets compacted
- Append-only — never overwrites existing entries

This prevents memory loss during long sessions. Without it, context compression could silently discard facts the user shared.

## Stop

**When:** Every time Claude finishes a response, so at the end of every turn, not only when the session closes.

**What it does:**
- Prints a one-line reminder to write a brief session summary to `memory/YYYY-MM-DD.md` (what was discussed, decisions made, open items). Claude Code shows a Stop hook's output in the transcript view, not to the model, so this is a note for you: the agent doesn't act on it. To save a summary, use `/agent:new` or ask the agent.
- Runs `hooks/live-observe.mjs`. When LiveBridge's hook observation is on, it records that the turn ended (metadata only, never the transcript); otherwise it does nothing. See [live-bridge.md](live-bridge.md).

## SessionEnd

**When:** The Claude Code session closes.

**What it does:**
- Appends a `session.end` event to `memory/.dreams/events.jsonl` with a UTC timestamp
- Used by the dreaming system to track session boundaries

## Configuration

Hooks are defined in `hooks/hooks.json` inside the plugin. They run as shell commands — no Node.js or MCP server needed. Claude Code executes them directly.

## Troubleshooting

- **Agent has no personality** — SessionStart hook may not have fired. Run `/mcp` to reconnect, or check that SOUL.md and IDENTITY.md exist.
- **Memory not saved before compaction** — PreCompact hook may have been skipped if compaction happened too fast. Check `memory/YYYY-MM-DD.md` for today's entries.
- **No session.end events** — Check `memory/.dreams/events.jsonl`. If empty, the SessionEnd hook isn't firing — may need `/mcp` reconnect.
