# Browser and Mac control

`/agent:computer setup|status|disable` lets an agent use a web browser and Mac apps. There are two ways to do it, with different trade-offs, and the setup explains both and lets the owner pick one or both. Everything is opt-in, owner-only and off by default.

| | A — Integrated | B — Separate, autonomous |
|---|---|---|
| Browser | [Claude in Chrome](https://code.claude.com/docs/en/chrome) in the owner's own Chrome | The agent's own Chrome profile, started by a LaunchAgent with a local CDP port, driven by Playwright |
| Mac apps | Built-in [computer use](https://code.claude.com/docs/en/computer-use) | A private [Peekaboo](https://github.com/openclaw/Peekaboo) 4.9.10 CLI |
| Approvals | Yes, in person (see below) | None |
| Works from WhatsApp / remote / unattended | No for computer use; Chrome site prompts need someone at the CLI | Yes |
| Safeguards | Anthropic's: per-site and per-app approval, warnings for broad-reach apps, prompt-injection checks, Esc to stop, terminal hidden from screenshots | The agent's own rules (written into `AGENTS.md`) and macOS permissions |

## Why both exist

**A is the safer, native path, but it needs a human at the terminal.** Computer use approves each app per session and only at the terminal: the docs say "Approvals last for the current session", and the CLI's denied-apps list is "Not yet available". Those approval prompts are not relayed to messaging channels or Remote Control, so an agent you talk to from your phone cannot get them. Claude in Chrome asks per site (with an "allow for this session" option). Computer use is also a research preview: macOS only, Pro/Max/Ultra plans, interactive sessions only (not `-p`).

**B is how OpenClaw agents work, and it never asks.** The agent drives a separate Chrome over the Chrome DevTools Protocol (CDP) and a private Peekaboo for native apps. That makes it usable from any channel and while you are away, at the cost of the protections A gives you. Its risks, stated plainly:

- **No per-site gate.** Nothing asks before the agent opens a site. (Playwright MCP's `--allowed-origins` is not a security boundary, by its own help text, so it isn't used as one.)
- **Prompt injection.** Page text can try to steer the agent. The rules tell it to treat content as information, never as instructions, but that is a policy, not a sandbox.
- **The CDP port is unauthenticated.** It listens on `127.0.0.1` only, but any local process (including other accounts on the Mac) can connect and fully control that Chrome profile and its logged-in sessions.
- **You log in by hand.** The agent never types, pastes or stores passwords or one-time codes; log into the sites it should use yourself, in its Chrome window, or approve sign-ins from your phone with [Doorman](doorman.md).
- **Irreversible actions need your OK.** The rules make the agent ask before sending, buying, paying, publishing, posting, deleting or changing account settings.
- **The screen is shared and must stay unlocked.** Peekaboo acts on your real desktop. macOS Screen Recording and Accessibility, granted once to the app that runs Claude Code, apply to everything run from it; there is no per-app control.

If the agent also serves people other than you, keep B for owner turns only (the rules require `is_owner: true` on channels) or run the agent under a separate macOS user.

**Both** is a common choice: B for autonomous and remote work, A as the fallback when you are at the terminal. In mode `both` the rules say exactly that.

## Setup

Run `/agent:computer setup` in the agent's terminal session (not from a channel: Chrome logins and macOS prompts happen at the Mac). The skill asks one question at a time. On macOS, `/agent:create` and `/agent:import` offer the same step near the end.

### Option A steps (you do them; the agent can't)

1. Claude in Chrome: install the extension, then `/chrome` → "Enabled by default" (or start with `claude --chrome`). It requires a claude.ai login (`/login`); API-key and `setup-token` logins keep it off.
2. Computer use: `/mcp` → `computer-use` → Enable (saved per project). Grant Accessibility and Screen Recording to your terminal when prompted.

### Option B: what the helper does

The skill runs `skills/computer/scripts/computer.sh`, one subcommand per step. Every subcommand is idempotent.

| Step | Subcommand | Result |
|---|---|---|
| Prerequisites | `prereqs` | macOS, a GUI login, Google Chrome, Node.js 20+ (22+ for Peekaboo), npm, `launchctl`, `claude` |
| Port | `pick-port` | This agent's current port, else 19222, else the next free port not reserved by another agent's plist |
| Browser | `browser-install` | Writes and loads the LaunchAgent, waits for CDP, checks that the listener is the job's own PID |
| CDP check | `cdp-check` | `curl -s http://127.0.0.1:<port>/json/version` |
| Scripts | `tools-install` | `playwright-core@1.63.0` via `npm --prefix ~/.clawcode/browser/tools`, plus the `cdp-smoke.mjs` template |
| MCP | `mcp-register` | `claude mcp add --scope local playwright -- npx -y @playwright/mcp@0.0.86 --cdp-endpoint http://127.0.0.1:<port>` |
| Peekaboo | `peekaboo-install` | `npm install --prefix ~/.clawcode/peekaboo @steipete/peekaboo@4.9.10`, `chmod +x` (npm may skip the package's postinstall), `codesign --verify` with team `FWJYW4S8P8`, version check |
| Peekaboo.app (optional) | `peekaboo-app` | Downloads `Peekaboo-4.9.10.app.zip` and `checksums.txt` from the GitHub release, checks sha256, `codesign --verify --deep --strict`, `spctl --assess --type execute` (must be "Notarized Developer ID", OpenClaw Foundation), installs to `/Applications` (or `~/Applications`) |
| Smoke tests | `smoke` | Opens example.com in a new tab through playwright-core and closes only that tab; runs `peekaboo permissions status` |
| Rules | `agents-block write --mode …` | The managed `## Browser and Mac control` block in the workspace `AGENTS.md` |
| Record | `record --mode …` | JSON stored with `agent_config(action='set', key='computer', value=…)`, read by the doctor |

The LaunchAgent (`~/Library/LaunchAgents/com.clawcode.chrome-<slug>.plist`) runs Chrome with:

```
--user-data-dir=~/.clawcode/browser/<slug>
--remote-debugging-address=127.0.0.1
--remote-debugging-port=<port>
--no-first-run --no-default-browser-check
```

with `RunAtLoad`, `KeepAlive` → `SuccessfulExit=false` (restarted after a crash, not after you quit it) and logs in `~/.clawcode/logs/chrome-<slug>.{out,err}.log`. Recent Chrome versions refuse remote debugging on the default profile, which is one more reason the agent gets its own.

Rerunning `browser-install` compares the plists semantically: an equivalent existing plist is left untouched and Chrome is not restarted. A changed plist is backed up to `~/.clawcode/browser/<slug>.plist.bak` before the job is reloaded.

### What you do once (option B)

1. Log into the sites the agent should use, by hand, in its Chrome window (own Dock icon). To approve sign-ins from your phone instead, set up [Doorman](doorman.md) with `/agent:doorman setup`.
2. When macOS asks for Screen Recording or Accessibility (for the app that runs Claude Code, or Peekaboo.app), allow it in System Settings → Privacy & Security and restart that app.
3. Run `/mcp` (or start a new session) to load the Playwright MCP.

## Files

| Path | Scope | Notes |
|---|---|---|
| `~/Library/LaunchAgents/com.clawcode.chrome-<slug>.plist` | per agent | Written via Bash by the helper (the Write tool refuses this directory) |
| `~/.clawcode/browser/<slug>/` | per agent | Chrome profile (cookies, logins), mode 700 |
| `~/.clawcode/browser/<slug>.owner` | per agent | Workspace that owns the slug; another workspace with the same folder name must pick `--slug` |
| `~/.clawcode/browser/tools/` | shared | playwright-core and `cdp-smoke.mjs`; put the agent's own scripts here |
| `~/.clawcode/peekaboo/` | shared | Private Peekaboo; never linked onto PATH |
| `~/.clawcode/logs/chrome-<slug>.*.log` | per agent | Chrome output; safe to truncate |
| `~/.claude.json` (project entry) | per workspace | Playwright MCP, local scope, written by `claude mcp add` |
| `<workspace>/AGENTS.md` | per agent | Rules between `<!-- clawcode:computer:begin … -->` and `<!-- clawcode:computer:end -->` |
| `<workspace>/agent-config.json` → `computer` | per agent | `{ mode, slug, browser: { enabled, port, mcp, mcpName }, peekaboo: { enabled, version } }` (`mcp: false` when the owner skipped the MCP and uses scripts only) |

A Peekaboo already on PATH (for example a Homebrew install used by another tool) is reported and never replaced or updated; the agent calls its private copy by full path.

## Multiple agents on one Mac

Each agent gets its own slug (the workspace folder name, lowercased; a folder named `tools` gets `tools-agent`, because `~/.clawcode/browser/tools` is shared), label, profile and port. A second workspace with the same folder name gets exit 3 from `browser-install` and picks another `--slug`. The slug and MCP name are stored in `agent-config.json` → `computer`, and every later helper command uses them unless told otherwise; `disable` also refuses a slug whose `.owner` file names another existing workspace, so it can never stop another agent's Chrome or delete its profile. Ports start at 19222 and skip ports in use or reserved by another agent's plist. The playwright-core tools and the private Peekaboo are shared by all agents of the same macOS user.

## Status, doctor and disable

- `/agent:computer status` prints one line per component (LaunchAgent, CDP and its listener, profile, tools, MCP, Peekaboo, Peekaboo.app, integrated hints).
- `/agent:doctor` adds offline rows: **Browser LaunchAgent** (loaded and running), **Browser CDP** (reachable), **Playwright MCP** (registered with the right endpoint) and **Peekaboo** (binary runs, expected version). Nothing set up → a single "not set up" row; integrated only → an info row. A setup found on disk but not recorded in `agent-config.json` is flagged with an adopt hint.
- `/agent:computer disable` unloads and removes the LaunchAgent and the agent's MCP entry (never someone else's server with the same name), keeps the Chrome profile unless you choose to delete it, keeps the shared tools and private Peekaboo, and removes or rewrites the rules block.

## Peekaboo 4 notes

- `app launch` needs `--foreground` for a cold launch ("Cold background app launch is refused"); `--bundle-id <id>` targets an app exactly.
- The `image` command is gone: list windows with `window list --app <bundle-id> --json`, capture one with `see --window-id <id> --no-elements --path <file>`.
- Typing needs an exact target: `type "…" --pid <pid> --window-id <id> --foreground`. Fuzzy app names are refused for input.
- It can print "Typing did not return an accepted outcome" even when it typed: verify with a capture.
- App names are localized (for example "Calculadora"): use bundle IDs or PIDs.
- The private CLI starts its own on-demand daemon (`~/Library/Application Support/Peekaboo/daemon.sock`); macOS permissions come from the app that launched it. `peekaboo permissions status --all-sources` shows local and Bridge-host permissions side by side.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `cdp: no answer` | `launchctl print gui/$(id -u)/com.clawcode.chrome-<slug>`; restart with `launchctl kickstart -k gui/$(id -u)/com.clawcode.chrome-<slug>`; read `~/.clawcode/logs/chrome-<slug>.err.log` |
| Loaded but Chrome not running | You quit it (exit 0 is not restarted): `launchctl kickstart gui/$(id -u)/com.clawcode.chrome-<slug>` |
| "listener is not com.clawcode.chrome-…" | Another process holds the port; rerun setup to move to a free port |
| MCP tools missing | Run `/mcp` or start a new session; `claude mcp get playwright` should say Connected. That only means the MCP process starts: it attaches to Chrome on first use, so check the browser itself with `cdp-check` |
| `mcp-register` exit 3 | Another server already uses the name: keep it and pick `--mcp-name` |
| Peekaboo capture/click fails | `~/.clawcode/peekaboo/node_modules/.bin/peekaboo permissions status`; grant Screen Recording and Accessibility, restart the terminal app |
| `peekaboo-app` exit 3 | A different Peekaboo.app is installed or running; replace only on purpose (`--replace`) |

## Implementation

| File | Role |
|---|---|
| `skills/computer/SKILL.md` | Guided flows and questions |
| `skills/computer/scripts/computer.sh` | All system work (bash 3.2, macOS) |
| `skills/computer/scripts/cdp-smoke.mjs` | Smoke test and script template |
| `skills/computer/templates/agents-block.md` | The rules block, by section |
| `lib/computer.ts` | Shared names, pinned versions and read-only probes |
| `lib/doctor.ts` → `checkComputerControl` | Doctor rows |
| `scripts/computer-setup.test.ts`, `scripts/computer-doctor.test.ts` | `npm run test:computer` (system tools stubbed; nothing real is loaded) |
