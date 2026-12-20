<h1 align="center">ClawCode</h1>

<p align="center">
  <img src="assets/clawcode.png" alt="ClawCode mascot" width="120">
</p>

<p align="center">
  <strong>Turn Claude Code into a persistent agent — memory, personality, voice, messaging, and more.</strong>
</p>

<p align="center">
  <a href="https://github.com/crisandrews/ClawCode/releases"><img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/crisandrews/ClawCode/main/.github/release.json&style=for-the-badge" alt="Release"></a>
  <a href="https://github.com/crisandrews/ClawCode/stargazers"><img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/crisandrews/ClawCode/main/.github/stars-count.json&style=for-the-badge" alt="Stars"></a>
  <img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/crisandrews/ClawCode/main/.github/clone-count.json&style=for-the-badge" alt="Clones">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022-blue?style=for-the-badge&logo=node.js&logoColor=white" alt="Node ≥ 22">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows%20%28WSL2%29-blue?style=for-the-badge" alt="Platform">
</p>

<p align="center">
  <a href="#quick-setup">Quick Setup</a> ·
  <a href="#why-it-exists">Why</a> ·
  <a href="#features">Features</a> ·
  <a href="#skills">Skills</a> ·
  <a href="#going-further">Going further</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="https://github.com/crisandrews/ClawCode/issues">Issues</a>
</p>

<p align="center">
  <a href="https://github.com/anthropics/claude-plugins-community"><img src="https://img.shields.io/badge/Listed%20on-Anthropic's%20claude--plugins--community-FF6B35?style=for-the-badge" alt="Listed on Anthropic's claude-plugins-community"></a>
</p>

---

## [What this is](#what-this-is)

ClawCode is a plugin for Claude Code. Install it and Claude Code remembers you between sessions: your name, the agent's own name and personality, the notes you and the agent wrote together last week. It adds memory with bilingual recall (Spanish ↔ English), messaging through WhatsApp, Telegram, Discord, iMessage and Slack, a browser chat, nightly memory consolidation, and a background service for 24/7 runs. Everything lives inside Claude Code's plugin system.

The agent remembers your dog's name, warns about allergies before suggesting food, and answers in 1 to 2 lines instead of paragraphs.

## [Why it exists](#why-it-exists)

Claude Code is stateless by default. Open a new session and the agent starts from zero: no memory of what you were working on yesterday, no name, no feel for who it is. Good agents should not do that. That gap is what ClawCode fills.

There are roughly two ways to build persistence on top of Claude. One is a *harness*: a separate runtime that wraps Claude's API with its own session, memory, and tool layer. OpenClaw is one example. Harnesses run on Claude's API directly; as of April 2026 they can no longer draw from a Claude subscription, so users need to pay for API usage separately.

ClawCode takes the other route. It extends Claude Code from inside as a plugin, so there's no separate runtime and no separate billing. A ClawCode user is just a Claude Code user with an extra layer on top. ClawCode inherits what Claude Code already does well (its harness, tool system, skills, hooks, MCP plumbing) and adds only what a persistent agent needs.

Coming from OpenClaw? `/agent:import` brings your agent's personality, memory, skills, and crons across.

## [Highlights](#highlights)

- **[Persistent identity](#how-it-works)** — name, personality, emoji. The agent wakes up as itself on every session via lifecycle hooks that inject SOUL.md + IDENTITY.md at startup.
- **[Messaging channels](#messaging-channels)** — WhatsApp, Telegram, Discord, iMessage, Slack via MCP plugins. Same agent, every channel, no conflicts.
- **[Active memory](#memory)** — bilingual recall (ES ↔ EN) at the start of every turn. Ask "cómo se llama mi perro?" and it finds "Cookie" from English notes. Warns about allergies before suggesting food.
- **[Lifecycle hooks](#hooks)** — SessionStart injects identity + auto-creates crons. PreCompact flushes memory before context compression. Stop writes session summaries. SessionEnd tracks dream events.
- **[Dreaming](#dreaming)** — nightly 3-phase consolidation (Light → REM → Deep) with 6 weighted signals. Promotes important memories to long-term storage.
- **[Language adaptation](#how-it-works)** — detects the user's language and responds in kind. Switch mid-conversation and the agent switches too. Commands, status cards, and errors all adapt.
- **[Voice](#voice)** — TTS via sag, ElevenLabs, OpenAI, macOS `say`. STT via local Whisper or OpenAI API.
- **[Browser and Mac control](#browser-and-mac-control)** — guided choice between the integrated tools (Claude in Chrome + computer use, approvals in person) and the agent's own Chrome + Peekaboo (no approvals, works from any channel), or both. macOS.
- **[WebChat](#webchat)** — browser chat UI with SSE real-time delivery. Conversation logs in JSONL + Markdown (same format as WhatsApp).
- **[Slash commands everywhere](#messaging-channels)** — `/status`, `/help`, `/whoami`, `/new`, `/compact` work from CLI, WhatsApp, Telegram, Discord — same commands, formatting adapts per platform.
- **[Smart import from OpenClaw](#importing-agents)** — 3-tier classifier (GREEN/YELLOW/RED) for skills and crons. Step-by-step wizard with clickable options. Skipped items go to a backlog with recovery notes.
- **[Community skills](#community-skills)** — install from GitHub with `owner/repo@branch#subdir`. OS + dependency validation.
- **[Always-on](#always-on-service)** — launchd / systemd service. Enables dreaming + heartbeat 24/7.
- **[Webhooks](#webhooks)** — external systems (Cloudflare Workers, GitHub Actions, CI/CD, IoT) can POST events to the agent via HTTP. The agent processes them like any other message.
- **[Channel scope](#channel-scope)** — opt-in per-channel privacy layer. When you pair WhatsApp, you can choose: agent acts as owner (sees all chats), guest (sees nothing channel-derived), or auto (owner-only ceiling). Default is off — zero behavior change for users who don't opt in.
- **[Execution gate](#channel-scope)** — opt-in guardrail (companion to channel scope). When the current Claude Code turn was triggered by a non-owner message in a paired group chat, blocks destructive tools (`Bash`, `Write`, `Edit`, `Task`, and more) per a denylist/allowlist policy. Always-on protected paths fire even with the gate off — agent cannot self-modify hooks, agent-config, SSH/credential dirs, shell init, or persistence mechanisms. Default off.
- **[Doctor](#diagnostics)** — 9+ health checks (config, identity, memory, SQLite, QMD, bootstrap, HTTP, messaging, dreaming, scope). `--fix` auto-repairs safe issues.
- **[Terse by design](#how-it-works)** — the agent acts, doesn't narrate. Confirmations in 1-2 lines, no preambles, no recaps.

## [Prerequisites](#prerequisites)

- [Node.js](https://nodejs.org/) v22+
- Windows: Claude Code must be run from inside [WSL2](docs/wsl2.md) (not native PowerShell / cmd).
- Optional, macOS: Google Chrome and Node.js 22+ for the separate browser + Peekaboo option of [`/agent:computer`](#browser-and-mac-control).

## [Quick Setup](#quick-setup)

**1. Create a folder for your agent.**

Each agent lives in its own folder. Create one and open Claude Code there:

```sh
mkdir ~/my-agent && cd ~/my-agent
claude
```

**2. Install the plugin.**

Inside Claude Code, add Anthropic's official community marketplace:

```
/plugin marketplace add anthropics/claude-plugins-community
```

Then install the plugin:

```
/plugin install clawcode@claude-community
```

When prompted for scope, select **"Install for you, in this repo only (local scope)"** — this keeps the agent isolated to this folder.

Then reload plugins so the skills become available:

```
/reload-plugins
```

> **Bleeding-edge alternative.** The community marketplace syncs nightly from Anthropic's review pipeline, so brand-new fixes can take up to ~24h to land. If you want the absolute latest commit, install from this repo's marketplace instead — same plugin, different identifier. Run them one at a time:
>
> ```
> /plugin marketplace add crisandrews/ClawCode
> ```
>
> ```
> /plugin install agent@clawcode
> ```

**3. Create your agent:**

```
/agent:create
```

This starts the bootstrap ritual — a casual conversation where the agent discovers its name, personality, and emoji. You can also import an existing agent instead:

```
/agent:import
```

**4. Reload to apply the personality:**

```
/mcp
```

The agent now wakes up with its identity on every session.

## [How it works](#how-it-works)

ClawCode injects personality and behavior at four points in the session lifecycle:

| Hook | When | What happens |
| --- | --- | --- |
| **SessionStart** | Session opens | Reads SOUL.md + IDENTITY.md + USER.md and injects them as context. Checks if heartbeat + dreaming crons exist — creates them if missing. |
| **PreCompact** | Context getting full | Reminds agent to save important facts to `memory/YYYY-MM-DD.md` before compression erases them. |
| **Stop** | Session closing | Reminds agent to write a session summary (what was discussed, decisions, open items). |
| **SessionEnd** | Session closed | Logs a `session.end` event for the dreaming system. |

This means:
- **Every session starts with personality** — the agent never says "I'm Claude." It knows its name, vibe, and your info.
- **Memory survives compaction** — PreCompact flushes facts before they're lost.
- **Sessions are summarized** — the next session knows what happened in the last one.
- **Dreaming tracks sessions** — knows when you were active, when you paused.

The agent also **detects your language** from each message and responds in kind. Switch from Spanish to English mid-conversation — the agent switches too. Status cards, error messages, and commands all adapt.

Full details: [`docs/hooks.md`](docs/hooks.md)

## [Features](#features)

### [Memory](#memory)

The agent writes to `memory/YYYY-MM-DD.md` during sessions and searches it automatically at the start of every turn — no need to say "search memory." Bilingual (Spanish ↔ English, 40+ synonym pairs), date-aware ("hoy" resolves to today's date), and safety-critical (warns about allergies before suggesting food). Trivial messages (greetings, "ok", slash commands) skip the search — no wasted context.

Two backends: **builtin** (SQLite + FTS5, works out of the box) and **QMD** (local embeddings for semantic search — install with `bun install -g qmd`).

Full details: [`docs/memory.md`](docs/memory.md) · [`docs/memory-context.md`](docs/memory-context.md) · [`docs/qmd.md`](docs/qmd.md)

### [Dreaming](#dreaming)

Nightly cron (3 AM) runs 3-phase memory consolidation:

- **Light** — ingests recall signals from the day, deduplicates candidates
- **REM** — extracts recurring themes, identifies multi-day patterns, writes reflections to `DREAMS.md`
- **Deep** — ranks candidates with 6 weighted signals (relevance 0.30, frequency 0.24, query diversity 0.15, recency 0.15, consolidation 0.10, conceptual richness 0.06) and promotes winners to `memory/MEMORY.md`

Run manually: `dream(action='run')` or preview with `dream(action='dry-run')`.

Full details: [`docs/dreaming.md`](docs/dreaming.md)

### [Voice](#voice)

TTS via sag, ElevenLabs, OpenAI, or macOS `say`. STT via local Whisper or OpenAI Whisper API. The agent auto-selects the best available backend. Enable with `agent_config(action='set', key='voice.enabled', value='true')`.

Full details: [`docs/voice.md`](docs/voice.md)

### [WebChat](#webchat)

Browser-based chat UI with real-time SSE delivery. Enable the HTTP bridge, open `http://localhost:18790`. Dark/light mode, conversation logging in JSONL + Markdown (same format as WhatsApp plugin).

```
agent_config(action='set', key='http.enabled', value='true')
/mcp
```

Every browser tab gets its own `sessionId` (UUID v4, persisted in `localStorage`) that partitions per-session chat history and live agent replies — two browsers sharing the same `http.token` cannot read each other's conversations. `sessionId` is a privacy partition; `http.token` remains the auth boundary.

Full details: [`docs/webchat.md`](docs/webchat.md) · [`docs/http-bridge.md`](docs/http-bridge.md)

### LiveBridge (optional)

Attach a local voice application to the existing ClawCode leader through Channels,
with durable input receipts, attributed replies and a live task board. The leader
keeps its normal delegation; the bridge creates no workers or WhatsApp connection.
Use `/agent:live setup` or ask “Enable ClaudeLive for this agent”. Your ClawCode agent prepares
and applies the configuration with a protected local credential and a combined
launch command preserving existing channels. A new CLI launch is still needed
to load Channels flags. `/agent:live status` distinguishes configuration from
an actually verified connection; `/agent:live disable` preserves work and history. Steer/cancel are requests to the leader; native outcomes remain explicit.

Guided setup: [`docs/live-setup.md`](docs/live-setup.md). This optional integration pairs ClawCode 1.8.0+ with ClaudeLive 0.8.2+ and requires Node.js 24+ for the web. The generated launch environment is specific to the agent workspace; it does not overwrite global ClaudeLive plugin options. Wire contract: [`docs/live-bridge.md`](docs/live-bridge.md). Isolated test results and remaining pilot work: [`docs/live-verification.md`](docs/live-verification.md).

LiveBridge also records the verified native session, exposes delivery recovery, merges native task cards, and supports owner-adopted WhatsApp task publications. It remains opt-in and requires a native probe hook as well as the leader ACK. See the [continuity limits](docs/live-bridge.md#whatsapp-continuity-and-remaining-limits) before using it with a daily agent.

### [Messaging channels](#messaging-channels)

Reach your agent from WhatsApp, Telegram, Discord, iMessage, or Slack. Each messaging plugin is an independent MCP server — no conflicts with ClawCode.

```
/agent:messaging
```

Slash commands work from any channel — `/status`, `/help`, `/whoami`, `/new`, `/compact` all respond whether the user is in the CLI terminal or chatting via WhatsApp. Formatting adapts automatically (`*bold*` for WhatsApp, `**bold**` for Telegram, standard markdown for CLI).

Full details: [`docs/channels.md`](docs/channels.md)

### [Browser and Mac control](#browser-and-mac-control)

Let the agent use a web browser and Mac apps. `/agent:computer setup` explains two ways to do it and installs the one you pick, or both:

| | **A — Integrated** | **B — Separate, autonomous** |
| --- | --- | --- |
| How | Claude in Chrome (your own Chrome) + built-in computer use | The agent's own Chrome profile, started by a LaunchAgent with a local CDP port and driven by Playwright, plus a private Peekaboo 4.9.10 for Mac apps (the way OpenClaw agents work) |
| Pros | Native, well integrated, Anthropic safeguards | No approvals: works from WhatsApp, Telegram or remotely, unattended |
| Cons | Some approvals must be given in person: computer use approves each app per session, only in the terminal (not relayed to channels or Remote Control); Claude in Chrome asks per site | No per-site gate; page text can attempt prompt injection; any local process can use the CDP port; you log in by hand (the agent never types passwords); the agent asks before irreversible actions; the screen is shared and must stay unlocked |

Why both: A is the safer path when you are at the terminal, and B exists because those approvals can't be given from your phone. A common choice is both: B for autonomous work, A as the fallback.

```
/agent:computer setup     # explains A vs B, one question at a time
/agent:computer status
/agent:computer disable   # keeps the agent's Chrome profile unless you ask
```

Computer use and option B are macOS-only. The setup is idempotent, never replaces a Peekaboo already on your PATH, verifies Peekaboo's signature (and, for the optional Peekaboo.app, the release checksum and notarization), and writes the agent's browser/Mac rules into `AGENTS.md`. On macOS, `/agent:create` and `/agent:import` offer it at the end.

Full details: [`docs/computer.md`](docs/computer.md)

### [Signed-in websites (Doorman)](#signed-in-websites-doorman)

With option B someone still has to log into each site by hand at the Mac, because the agent never types passwords. [Doorman](https://github.com/crisandrews/doorman) removes that step without giving the agent the password: the agent asks for a sign-in, you approve it on your phone (your password manager fills in Doorman's page), and Doorman signs in with its own browser, checks that the password didn't leak and hands only the session to the agent's Chrome. Doorman is a separate, open-source macOS service; ClawCode ships the skill that talks to it.

```
/agent:doorman setup      # guided install, one step at a time (you run the sudo step)
/agent:doorman status
```

After that, ask the agent to sign in to a site from any channel: it sends you the approval link and continues once the session arrives. Only the owner can start a sign-in.

Full details: [`docs/doorman.md`](docs/doorman.md)

### [Channel scope](#channel-scope)

When the agent indexes messaging-channel logs into its memory (WhatsApp via `claude-whatsapp`), it can apply per-channel scope filtering so the agent only sees what the operator is allowed to see — mirroring the upstream plugin's own access governance.

**Default is off.** Users who don't opt in see no behavior change.

To opt in:

```
/agent:scope wizard
```

The wizard walks through: which channel, mode (`shadow` = log only, `enforce` = filter), and identity (`owner` = sees all, `guest` = sees nothing channel-derived, `auto` = owner-only ceiling). `owner` mode requires an out-of-band trust file you create via Bash — the agent cannot grant itself owner privileges.

Important caveats:

- **MCP scope is not a filesystem sandbox.** Native `Read`, `Grep`, or direct SQLite over channel log files always bypass the scope filter by design. Hard isolation lives at the OS/filesystem layer.
- The filter covers MCP tools (`memory_search`, `memory_get`, `memory_context`, `dream`, `voice_transcribe`, `chat_inbox_read`).
- A separate per-chat indexer reads upstream `messages.db` read-only and stores chat-id columns locally so per-chat allowlists work.
- **Trust files are per-workspace.** As of 1.7.0 the trust file lives under `~/.claude/agent/scope-trust/<workspace-fingerprint>/<channel>-<suffix>`, keyed by a fingerprint of the workspace path. Granting trust in workspace A does NOT unlock workspace B — open each workspace and run the wizard to grant trust there. Upgrading from 1.5/1.6: legacy global files are ignored; doctor surfaces them with a cleanup command.

**Execution gate** (independent opt-in, layered on top of read scope) — same wizard adds a separate question that activates a PreToolUse gate. When the current turn was triggered by a non-owner message in a paired channel, destructive tools (`Bash`, `Write`, `Edit`, `Task`, etc.) are blocked per a denylist (recommended) or allowlist policy. Shadow mode logs would-block decisions for review; enforce mode blocks them outright. Always-on protected paths refuse MCP writes to plugin internals, agent-config, scope-trust dir, SSH/credential dirs, shell init files, and persistence mechanisms — even with the gate off, so the agent cannot self-modify the gate. A separate per-workspace `<channel>-exec` trust file (created via Bash) unlocks the gate for a trusted machine without disabling read scope.

Full details: [`docs/channel-scope-compat.md`](docs/channel-scope-compat.md) · [`PRIVACY.md`](PRIVACY.md#channel-scope-per-channel-opt-in)

### [Importing agents](#importing-agents)

Have an existing OpenClaw agent? `/agent:import` brings it into Claude Code with a step-by-step wizard (clickable options, one question at a time):

1. **Bootstrap files** — copies SOUL.md, IDENTITY.md, USER.md, AGENTS.md, TOOLS.md, HEARTBEAT.md
2. **Memory** — imports MEMORY.md + recent daily logs (credentials are never copied)
3. **Memory backend** — asks: QMD (semantic search) or builtin (SQLite + FTS5)?
4. **Skills** — classifies each skill as GREEN (portable), YELLOW (needs adaptation), or RED (incompatible). You choose: all, specific ones, or skip.
5. **Crons** — same 3-tier classification for scheduled tasks. Prompts are adapted for Claude Code tools.
6. **Messaging** — offers WhatsApp, Telegram, Discord, iMessage setup.

Files are copied **clean** — no annotations, no comments. Adaptation details go to `IMPORT_BACKLOG.md` so the user can revisit skipped items later. The import event is logged to memory so the agent remembers what was imported.

### [Webhooks](#webhooks)

External systems can send events to the agent via `POST /v1/webhook` (requires HTTP bridge enabled). The agent queues them and processes on the next turn.

Use cases:
- **[Email catch-all](docs/webhooks.md#cloudflare-email-worker--real-time-email-catch-all)** — Cloudflare Email Worker forwards every incoming email to the agent in real-time
- **[Gmail push](docs/webhooks.md#gmail--real-time-push-notifications)** — Gmail notifies the agent via Pub/Sub when new emails arrive
- **[CI/CD](docs/webhooks.md#cicd-github-actions)** — GitHub Actions sends build results → agent summarizes and notifies via WhatsApp
- **[Scheduled tasks](docs/webhooks.md#cloudflare-worker--scheduled-tasks)** — Cloudflare Workers trigger agent actions on a cron schedule
- **Monitoring** — uptime checker sends alert → agent investigates and reports
- **IoT** — sensor data arrives → agent logs to memory and acts on thresholds

```sh
curl -X POST http://localhost:18790/v1/webhook \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-token" \
  -d '{"event": "deploy", "status": "success", "repo": "my-app"}'
```

**Security:** when the bridge is exposed to the network (`host: "0.0.0.0"`), a token is **required** — the bridge refuses to start without one.

Queue holds up to 1000 events. Drain with `GET /v1/webhooks` or the `chat_inbox_read` MCP tool.

Full details: [`docs/http-bridge.md`](docs/http-bridge.md)

### [Diagnostics](#diagnostics)

`/agent:doctor` runs 11 health checks: config validity, identity files, memory directory, SQLite integrity, QMD availability, bootstrap state, HTTP bridge, messaging plugins, dreaming, cron registry, jq availability — plus browser/Mac control when set up (LaunchAgent, CDP, Playwright MCP, Peekaboo). Returns a ✅/⚠️/❌ card. Use `--fix` to auto-repair safe issues (create missing `memory/`, reindex SQLite, remove stale `BOOTSTRAP.md`).

Full details: [`docs/doctor.md`](docs/doctor.md)

### [Cron persistence](#cron-persistence)

Reminders (heartbeat, dreaming, imports, and ad-hoc "remind me in 2h") survive session closes. ClawCode maintains a registry at `memory/crons.json` and reconciles it against the live harness on every SessionStart: anything missing gets recreated, anything live-but-unknown gets adopted. PostToolUse captures ad-hoc `CronCreate`/`CronDelete` automatically — you don't need a special command for "remind me" — and audits every `CronList` against the registry on its own. A one-shot reminder that comes due while Claude Code is closed never fires (Claude Code does not catch up); ClawCode notices — a UserPromptSubmit hook records which reminders actually fired — and tells you about the missed one at the next session start or heartbeat instead of dropping it silently.

Manage reminders through `/agent:crons` (aliases `/agent:reminders`, `list reminders`, `recordatorios`):

```
/agent:crons list                       # ✅⚠️⏸ status table
/agent:crons add "0 9 * * *" "email"    # add a reminder
/agent:crons delete 3                   # remove with AskUserQuestion confirm
/agent:crons pause heartbeat-default    # pause without deleting
/agent:crons reconcile                  # force sync
/agent:crons import                     # bring OpenClaw crons into the registry
```

Full details: [`docs/crons.md`](docs/crons.md)

## [Skills](#skills)

| Skill | Description |
| --- | --- |
| `/agent:create` | Create a new agent with bootstrap ritual |
| `/agent:import [id]` | Import an existing agent (personality + memory + skills + crons) |
| `/agent:doctor [--fix]` | Diagnose agent health. `--fix` applies safe auto-repairs |
| `/agent:settings` | View/modify agent config (guided) |
| `/agent:scope` | Channel-scope opt-in: `wizard`, `status`, `enable`, `disable`, `audit`, `test` |
| `/agent:skill install\|list\|remove` | Install community skills from GitHub |
| `/agent:channels` | Messaging channel status and launch command |
| `/agent:service install\|status\|uninstall\|logs` | Always-on background service |
| `/agent:voice status\|setup` | TTS / STT backends |
| `/agent:computer setup\|status\|disable` | Browser and Mac control: integrated (Claude in Chrome + computer use) or separate (own Chrome + Playwright, private Peekaboo), or both |
| `/agent:doorman setup\|status` | Signed-in websites through Doorman: guided setup, status and owner-approved sign-ins; the agent never sees the password |
| `/agent:messaging` | Set up WhatsApp, Telegram, Discord, iMessage, Slack |
| `/agent:crons` / `/agent:reminders` | Manage reminders: list, add, delete, pause, reconcile, import |
| `/agent:heartbeat` | Memory consolidation and periodic checks |
| `/agent:update` | Check for new Claude Code / ClawCode releases and print safe update commands |
| `/agent:status` | Agent status dashboard |
| `/agent:usage` | Resource usage |
| `/agent:new` | Save session and prepare for `/clear` |
| `/agent:compact` | Save context before compression |
| `/whoami` | Sender info and agent identity |
| `/help` | List all available commands (dynamic) |

## [Going further](#going-further)

### [Community skills](#community-skills)

Install skills from GitHub:

```
/agent:skill install alice/pomodoro
/agent:skill install alice/skills@main#weather
/agent:skill list
/agent:skill remove pomodoro
```

Full details: [`docs/skill-manager.md`](docs/skill-manager.md)

### [Always-on service](#always-on-service)

Run the agent as a background service (launchd on macOS, systemd on Linux):

```
/agent:service install
/agent:service status
/agent:service logs
```

The service defaults are tuned for 24/7 daemon use: PTY wrap so lifecycle hooks survive graceful shutdown, crash-loop guard, persistent logs under `~/.clawcode/logs/`, a resume-on-restart wrapper so the agent rehydrates its last conversation after a restart, and a self-heal sidecar that recovers from stuck deferred-tool loops automatically. Full details in [`docs/service.md`](docs/service.md).

Optional companion: [`docs/watchdog.md`](docs/watchdog.md) — opt-in external health probe + auto-restart for always-on services.

### [Keeping up to date](#keeping-up-to-date)

Run `/agent:update` to check whether Claude Code or ClawCode has a newer release available. The skill compares installed versions against npm and the upstream git tags, prints the safe update commands for each, and never applies them itself. The heartbeat cron does the same check once per UTC day with per-version dedupe, so a new release pings you once and then stays quiet.

### [Configuration](#configuration)

All settings in `agent-config.json`. Edit directly or use `agent_config`:

```
agent_config(action='get')
agent_config(action='set', key='memory.backend', value='qmd')
```

`get` masks secret-like values (`http.token`, keys, passwords, credentials in URLs) so they never reach the transcript; the file keeps the real values. Non-critical settings apply live. Critical settings need `/mcp` — the agent tells you which. Live setup additionally requires a new Claude process when its channel flags or launch environment change; use `/agent:live status` for its exact state and restart requirements.

Full details: [`docs/config-reload.md`](docs/config-reload.md)

## [Updating, uninstalling, and cache](#updating-uninstalling-and-cache)

**Update to the latest version.** Use the command set that matches how you installed. Run each line one at a time — Claude Code's slash commands don't batch.

If you installed from the community marketplace (`clawcode@claude-community`):

```
/plugin marketplace update anthropics/claude-plugins-community
```

```
/plugin update clawcode@claude-community
```

```
/reload-plugins
```

If you installed from this repo's marketplace (`agent@clawcode`):

```
/plugin marketplace update crisandrews/ClawCode
```

```
/plugin update agent@clawcode
```

```
/reload-plugins
```

If `/plugin update` says "already at latest version" but you know there's a new one, use the manual method: type `/plugin`, find your installed plugin in the list, press Enter, and select **Update**.

Your personality, memory, skills, and config are preserved — only the plugin code updates. No data loss.

**Uninstall:**

```
/plugin uninstall clawcode@claude-community   # if installed from community marketplace
/plugin uninstall agent@clawcode              # if installed from this repo's marketplace
```

Your agent files (SOUL.md, IDENTITY.md, memory/, skills/) stay in the folder — they're yours. Only the plugin code is removed.

**Clear cache (if reinstall fails or behaves unexpectedly).** The cache path depends on which marketplace you installed from. Close Claude, then in terminal:

```sh
rm -rf ~/.claude/plugins/cache/claude-community/clawcode   # community marketplace install
rm -rf ~/.claude/plugins/cache/clawcode                    # own marketplace install
```

Reopen Claude and install again.

### [Multiple agents](#multiple-agents)

Each agent is its own folder with its own personality, memory, and config:

```
~/agent-work/      ← Agent #1
~/agent-personal/  ← Agent #2
```

Install the plugin in each folder with local scope. Switch: `cd ~/other-agent && claude`.

## [Personality files](#personality-files)

Every agent has these files in its root. They're injected as context at session start via the SessionStart hook.

| File | What it defines |
| --- | --- |
| `SOUL.md` | Core truths, boundaries, philosophy — the agent's deepest identity |
| `IDENTITY.md` | Name, emoji, creature type, vibe, birth date |
| `USER.md` | Your info: name, timezone, language, preferences |
| `AGENTS.md` | Operational rules, safety boundaries, local skill triggers |
| `TOOLS.md` | Platform-specific formatting (WhatsApp uses `*bold*`, Telegram uses `**bold**`) |
| `HEARTBEAT.md` | What to check every 30 min (review daily logs, consolidate memory) |
| `BOOTSTRAP.md` | First-run ritual (deleted after onboarding) |

The agent never says "I'm Claude" — it uses its name from IDENTITY.md. Even when asked directly "are you Claude?", it answers: "I'm [name] — built on Claude, but with my own memory, personality, and name."

## [Session & data](#session--data)

```
~/my-agent/
├── SOUL.md, IDENTITY.md, USER.md     # Agent personality
├── AGENTS.md, TOOLS.md, HEARTBEAT.md # Behavioral rules
├── agent-config.json                 # Settings
├── memory/
│   ├── MEMORY.md                     # Long-term curated memory
│   ├── YYYY-MM-DD.md                 # Daily logs (append-only)
│   ├── .memory.sqlite                # Search index (auto-generated)
│   └── .dreams/                      # Dream tracking data
├── .webchat/logs/conversations/      # WebChat logs (JSONL + MD)
├── skills/                           # Installed + imported skills
└── IMPORT_BACKLOG.md                 # Skipped import items (if any)
```

**Conversation logs** are stored in two formats per channel:
- **JSONL** — one JSON object per line, ideal for programmatic access and memory indexing
- **Markdown** — human-readable chat transcript

## [Troubleshooting](#troubleshooting)

Run `/agent:doctor` first — it checks everything in one shot. Add `--fix` to auto-repair safe issues.

- **"Failed to reconnect to plugin:agent:clawcode" (or `:clawcode:clawcode` on community installs)** — Dependencies didn't install. Check Node.js v22+ (`node --version`). Then try manually depending on where you installed from: close Claude, run `cd ~/.claude/plugins/cache/clawcode/agent/*/  && npm install` (own marketplace) or `cd ~/.claude/plugins/cache/claude-community/clawcode/*/  && npm install` (community), then reopen Claude.
- **Agent has no personality** — Run `/mcp` to reload. The SessionStart hook injects identity from SOUL.md + IDENTITY.md.
- **Memory search returns nothing** — Index builds on first search. For QMD: `agent_config(action='set', key='memory.backend', value='qmd')`.
- **Agent doesn't remember things** — The active memory reflex uses bilingual synonyms but not everything. Try different keywords.
- **Config change didn't take effect** — Non-critical settings apply live. Critical ones need `/mcp`. The agent tells you which.
- **Messaging channels** — Run `/agent:channels status` for installed/authenticated/active status.
- **Crons don't persist across restarts** — Known limitation: `durable: true` is currently session-only in Claude Code. Crons are recreated automatically at each session start via the SessionStart hook (default heartbeat + dreaming). For 24/7, use `/agent:service install`.
- **`/plugin update clawcode@agent` stays silent for minutes** — Not hung. Claude Code is downloading and installing the new version in the background; no progress indicator is shown during the fetch. Wait; a status line should appear when it's ready (can take a few minutes on the first update). Once it finishes, `/plugins-reload` is a good follow-up to make sure the running session picks up the new cache before the next turn.

## [Important](#important)

- **Crons only run while Claude Code is open** — for 24/7, use `/agent:service install`.
- **WebChat + WhatsApp logs** are indexable via `memory.extraPaths` in config.
- **Each agent folder is fully self-contained** — portable, backupable, deletable.

## [Further reading](#further-reading)

Per-feature documentation in [`docs/`](docs/INDEX.md).

## [Philosophy](#philosophy)

Build within Claude Code's limits. Use its plugin system, its hooks, its MCP servers. Don't patch Claude Code's internals; don't disable its features from the outside. If a feature needs restraint (the in-process auto-updater during daemon mode, for example), reach for the environment variable Claude Code itself documents, not a workaround. Respect the terms of service. The platform is where the agent lives, not something to work around.

## [Thanks](#thanks)

Most of v1.4.0 and v1.4.1 came from [@JD2005L](https://github.com/JD2005L), running ClawCode as a 24/7 systemd service and sending back a dozen PRs of fixes, hardening, and features from the front lines: the WORKSPACE resolution fix, the service crash-loop PTY wrap, the resume-on-restart wrapper, the hardening defaults, the `/agent:update` skill, cross-user import discovery, the reconcile fast-path, and the self-heal sidecar. Thank you.

## [Disclaimer](#disclaimer)

ClawCode is an independent, open-source project. Claude is a trademark of Anthropic, PBC. ClawCode is not affiliated with or endorsed by Anthropic.
