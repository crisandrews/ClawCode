# ClawCode Feature Documentation

Master index of every capability. The agent reads this first when it needs to recall how something works. Always keep entries in sync with the code.

## Core (always available)

| Feature | Doc | Commands | MCP tools |
|---|---|---|---|
| Memory system | [memory.md](memory.md) | — | `memory_search`, `memory_get` |
| Active memory (turn-start reflex) | [memory-context.md](memory-context.md) | — | `memory_context` |
| Dreaming | [dreaming.md](dreaming.md) | `dream` tool | `dream` |
| Agent status | _(retro-doc pending)_ | `/agent:status`, `/status` | `agent_status` |
| Live setup | [live-setup.md](live-setup.md) | `/agent:live setup\|status\|disable` | `live_setup_plan`, `live_setup_status` (available while disabled) |
| Agent config | _(retro-doc pending)_ | `/agent:settings` | `agent_config` |
| Doctor | [doctor.md](doctor.md) | `/agent:doctor [--fix]` | `agent_doctor` |
| Config hot-reload | [config-reload.md](config-reload.md) | — (automatic) | — |
| Skill manager | [skill-manager.md](skill-manager.md) | `/agent:skill install\|list\|remove` | `skill_install`, `skill_list`, `skill_remove` |
| Command discovery | [command-discovery.md](command-discovery.md) | `/help` (uses it) | `list_commands` |
| Channels | [channels.md](channels.md) | `/agent:channels [list\|status\|launch]` | `channels_detect` |
| Cron persistence | [crons.md](crons.md) | `/agent:crons [list\|add\|delete\|pause\|resume\|reconcile\|import]` | — |
| Channel-scope compat | [channel-scope-compat.md](channel-scope-compat.md) | `/agent:scope wizard` (opt-in) · audit via `/agent:doctor` | `agent_config` (refuses scope keys; use wizard) |
| Hooks (lifecycle) | [hooks.md](hooks.md) | — (automatic) | — |

## Optional (user enables)

| Feature | Doc | Config key | Default | Notes |
|---|---|---|---|---|
| HTTP bridge | [http-bridge.md](http-bridge.md) | `http.enabled` | `false` | Local HTTP server for status, webhooks, skills |
| LiveBridge | [live-bridge.md](live-bridge.md) | `liveBridge.enabled` | `false` | Existing leader voice channel, durable receipts and public task progress; loopback bearer required |
| Webhooks | [webhooks.md](webhooks.md) | `http.enabled` | `false` | External systems POST events to the agent (CI/CD, Cloudflare, IoT) |
| WebChat | [webchat.md](webchat.md) | `http.enabled` | `false` | Browser chat UI served by the HTTP bridge |
| Always-on service | [service.md](service.md) | — (installed via skill) | not installed | Run agent as launchd / systemd service 24/7 |
| Watchdog | [watchdog.md](watchdog.md) | — (installed via recipe) | not installed | External probe every 5 min + restart on failure; opt-in via `recipes/watchdog/` |
| Voice (TTS + STT) | [voice.md](voice.md) | `voice.enabled` | `false` | Speak text, transcribe audio — backends: sag, elevenlabs, openai-tts, say, whisper |
| QMD backend | [qmd.md](qmd.md) | `memory.backend: "qmd"` | builtin | External semantic search via qmd |
| Browser and Mac control | [computer.md](computer.md) | `computer.mode` (record written by the skill) | off | `/agent:computer setup\|status\|disable`: integrated (Claude in Chrome + computer use, approvals in person) or separate (own Chrome over CDP + Playwright MCP, private Peekaboo; no approvals), or both; macOS |
| Doorman sign-ins | [doorman.md](doorman.md) | — (Doorman is a separate service) | not installed | `/agent:doorman setup\|status`: owner-approved sign-ins through [Doorman](https://github.com/crisandrews/doorman); the session lands in the agent's Chrome (option B) and the agent never sees the password; macOS |

## Release verification

[Live integration 1.8.0 with ClaudeLive 0.8.2](live-verification.md) records isolated test results, reproduction commands and the outstanding native WhatsApp-to-voice pilot.

## Rules for agents

- **Before using a feature you're unsure about, read its doc file in this folder.**
- **If a user asks "what can you do?", scan this INDEX** for current capabilities — don't invent features that aren't here.
- **If a feature is marked optional + disabled**, say so honestly rather than pretending it works.

## Rules for contributors

- Follow [source-repository publication boundaries](PUBLICATION.md); personal agent data and raw operational investigations do not belong in the product repository.
- Every feature change must update its doc in the **same commit** as the code.
- New features add an entry here before merging.
- Removed features delete their doc and remove the entry here.
- "_(retro-doc pending)_" markers are a to-do, not a permanent state.
