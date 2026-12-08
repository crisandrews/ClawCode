---
name: computer
description: Browser and Mac control — guided setup of the integrated option (Claude in Chrome + built-in computer use), the separate approval-free option (the agent's own Chrome over CDP driven by Playwright, plus a private Peekaboo for Mac apps), or both. Triggers on /agent:computer, /agent:computer setup, /agent:computer status, /agent:computer disable, "browser control", "control my Mac", "set up computer use", "set up the browser", "controlar el navegador", "controlar el Mac", "configurar navegador", "configurar computer use".
user-invocable: true
argument-hint: setup|status|disable
---

# Browser and Mac control

Two ways for this agent to use a browser and Mac apps. Both are opt-in and owner-only; the owner chooses one or both. Full reference: `docs/computer.md`.

| | A — Integrated | B — Separate, autonomous (OpenClaw-style) |
|---|---|---|
| What | Claude in Chrome (the owner's Chrome) + built-in computer use | The agent's own Chrome profile, started by a LaunchAgent with a local CDP port and driven by Playwright; a private Peekaboo 4.9.10 for Mac apps |
| Pros | Native and well integrated; Anthropic safeguards (per-site and per-app approval, warnings for broad-reach apps, prompt-injection checks, Esc to stop) | No approvals: works from messaging channels, remotely and unattended |
| Cons / risks | Some approvals must be given in person. Computer use approves each app per session, only in the terminal (not relayed to channels or Remote Control; the CLI has no denied-apps list yet). Claude in Chrome asks per site | No per-site gate; page text can attempt prompt injection; any local process can use the CDP port; the owner logs in by hand (the agent never types passwords); the agent must ask before irreversible actions; the screen is shared and must stay unlocked |

**Both**: B for autonomous and remote work, A as the fallback when the owner is at the terminal.

## Dispatch

| User says | Action |
|---|---|
| `/agent:computer` or `/agent:computer status` | Status flow |
| `/agent:computer setup` | Setup flow |
| `/agent:computer disable` | Disable flow |

All system work goes through one helper, run from the agent workspace:

```bash
C="$CLAUDE_PLUGIN_ROOT/skills/computer/scripts/computer.sh"
bash "$C" <subcommand> [options]     # bash "$C" --help lists everything
```

It prints `ok|info|warn|error <what>: <detail>` lines and a final `<subcommand>: ok|failed`. Relay the gist, not every line. Exit codes: `0` ok · `1` failed (show the `error` line) · `2` bad arguments (your mistake: fix and rerun) · `3` needs the owner's decision (ask, never force) · `4` unsupported platform or missing prerequisite (show the fix). Every subcommand is idempotent, so rerunning after a fix is safe.

## Setup flow

Owner operation, in the terminal session. If the request arrives from a messaging channel, reply that setup needs the owner at the Mac (Chrome login and macOS prompts happen there) and offer the status card instead. Use `AskUserQuestion` for every choice, **one question at a time**; translate all text to the owner's language.

### 1. Platform

Run `uname -s`. On anything but `Darwin`, say that computer use and option B are macOS-only; offer only the Claude in Chrome part of A (step 4.1) and stop after it.

### 2. Explain, then ask

Show the comparison card above in a few lines (keep the cons and risks; they are the point). Then:

```
AskUserQuestion(
  question: "How should this agent control the browser and the Mac?",
  options: [
    { label: "Integrated (A)", description: "Claude in Chrome + built-in computer use. Native and safer, but approvals are given in person at the terminal or in Chrome." },
    { label: "Separate (B)", description: "Own Chrome profile + Playwright, private Peekaboo. No approvals, works from channels; read the risks." },
    { label: "Both", description: "B for autonomous/remote work, A as fallback at the terminal." },
    { label: "Cancel", description: "Change nothing." }
  ]
)
```

Remember the choice as MODE: `integrated`, `separate` or `both`. On Cancel, stop.

### 3. Option B (separate or both)

**3.1 Prerequisites.** `bash "$C" prereqs`. The `result browser=… peekaboo=…` line says which parts can be installed. On exit 4, show the `error` lines with their fixes (install Chrome, Node.js 22+, log in at the Mac) and stop option B; if MODE was `both`, continue with step 4 only and use MODE=`integrated` from here on.

**3.2 Parts.** Ask, offering only the parts prereqs allows:

```
AskUserQuestion(
  question: "Which parts of the separate setup?",
  options: [
    { label: "Browser + Mac apps", description: "Own Chrome over CDP + Playwright, and a private Peekaboo 4.9.10." },
    { label: "Browser only", description: "Own Chrome profile driven by Playwright." },
    { label: "Mac apps only", description: "Private Peekaboo 4.9.10 for native apps." }
  ]
)
```

Keep PARTS flags for the later commands: browser only → `--no-peekaboo`; Mac apps only → `--no-browser`.

**3.3 Browser** (unless Mac apps only), in order:

1. `bash "$C" browser-install` — writes and loads `~/Library/LaunchAgents/com.clawcode.chrome-<slug>.plist` (port 19222, or the next free one), waits for CDP. A new Chrome window with its own Dock icon appears.
   - Exit 3 (the slug belongs to another agent workspace): ask for a different slug (suggest `<slug>-2`), then rerun with `--slug <new>` and pass the same `--slug` to every later command of this setup. Once `record` has stored it, status, disable and later setups read it from `agent-config.json` on their own.
2. `bash "$C" tools-install` — playwright-core 1.63.0 in `~/.clawcode/browser/tools` plus the `cdp-smoke.mjs` template.
3. `bash "$C" mcp-register` — registers `playwright` (pinned `@playwright/mcp@0.0.86 --cdp-endpoint http://127.0.0.1:<port>`) with `--scope local` for this workspace. Its "Connected" status means the MCP process starts; it attaches to Chrome on first use.
   - Exit 3 (another server already uses the name): ask

     ```
     AskUserQuestion(
       question: "There is already an MCP server called \"playwright\". What should the agent's browser use?",
       options: [
         { label: "Use the name browser-<slug>", description: "Keeps your existing server untouched." },
         { label: "Skip the MCP", description: "The agent drives its Chrome with node scripts only." }
       ]
     )
     ```

     For the first option rerun with `--mcp-name browser-<slug>` and pass it to `agents-block` and `record` too (later commands read it from the record). For "Skip the MCP", pass `--no-mcp` to `agents-block` and `record` instead.

**3.4 Mac apps** (unless Browser only):

1. `bash "$C" peekaboo-install` — private CLI in `~/.clawcode/peekaboo`, signature (team FWJYW4S8P8) and version verified. Any `peekaboo` already on PATH is reported and left untouched.
2. Ask about the optional app:

   ```
   AskUserQuestion(
     question: "Also install the optional Peekaboo menu-bar app?",
     options: [
       { label: "No, CLI only", description: "Fewer moving parts; macOS permissions come from the app that runs Claude Code." },
       { label: "Yes, install Peekaboo.app", description: "Permission onboarding and visual feedback. Downloaded from github.com/openclaw/Peekaboo and verified (sha256, codesign, notarization) before install." }
     ]
   )
   ```

   If yes: `bash "$C" peekaboo-app`. Exit 3 (a different version is installed, or it is running): ask whether to replace it; only then rerun with `--replace` (after the owner quits Peekaboo if needed).

**3.5 Smoke tests.** `bash "$C" smoke` (add `--browser-only` or `--peekaboo-only` per PARTS). It opens example.com in a new tab of the agent's Chrome through playwright-core, prints the title, closes only that tab, then runs `peekaboo permissions status`. Missing macOS permissions are expected at this point; they are granted in step 6.

### 4. Option A (integrated or both)

These steps are interactive in Claude Code; you cannot do them for the owner. Print them:

1. **Claude in Chrome:** install the Claude extension from the Chrome Web Store, then run `/chrome` and turn on "Enabled by default" (or start with `claude --chrome`). It needs a claude.ai login (`/login`), not an API key. Chrome asks per site; "allow for this session" is available.
2. **Computer use** (macOS, Pro/Max/Ultra plans, interactive sessions only): `/mcp` → `computer-use` → Enable (saved per project). Grant Accessibility and Screen Recording to the terminal app when prompted. Each app is approved per session, at the terminal only.

### 5. Rules and record

1. `bash "$C" agents-block write --mode <MODE> [PARTS flags] [--mcp-name … | --no-mcp]` — writes the managed `## Browser and Mac control` block into this workspace's `AGENTS.md` (replaced in place on reruns).
2. `bash "$C" record --mode <MODE> [PARTS flags] [--mcp-name … | --no-mcp]` prints one JSON line. Store it verbatim: `agent_config(action='set', key='computer', value='<that JSON>')`. The doctor uses it to know what to check.

### 6. What the owner does once

For option B, tell the owner (short, numbered):

1. **Log in by hand** in the new Chrome window (its own Dock icon, profile `~/.clawcode/browser/<slug>`) to the sites the agent should use. The agent never types passwords.
2. **macOS permissions:** when macOS asks for Screen Recording or Accessibility (for the app that runs Claude Code, or Peekaboo.app if installed), allow it in System Settings → Privacy & Security, then restart that app. Check with `bash "$C" smoke --peekaboo-only`.
3. **Keep the Mac unlocked** while the agent works; the screen is shared.

End with: "Run `/mcp` to apply." (loads the Playwright MCP and the new config; a new session works too).

## Status flow

1. `bash "$C" status` (it reads `computer.mode` from `agent-config.json`). Add `--no-mcp` for a fast check; the MCP lookup health-checks the server.
2. Render a compact card: mode · LaunchAgent · CDP · MCP · Peekaboo · Peekaboo.app · integrated hints. For problems, include the helper's suggested command.
3. On messaging channels: one line per component, no paths.

`/agent:doctor` runs the same checks offline (LaunchAgent loaded, CDP reachable, MCP registered, Peekaboo version).

## Disable flow

1. `bash "$C" status --no-mcp` to see what exists.
2. Ask what to turn off (offer what applies):

   ```
   AskUserQuestion(
     question: "What should I disable?",
     options: [
       { label: "The separate setup (B)", description: "Stops the agent's Chrome, removes its LaunchAgent and MCP entry. Integrated tools stay." },
       { label: "Everything", description: "Also removes the browser and Mac rules from AGENTS.md." },
       { label: "Cancel", description: "Change nothing." }
     ]
   )
   ```

3. If B is being disabled, ask a second question: keep the agent's Chrome profile (its logins)? "Keep (recommended)" / "Delete it".
4. `bash "$C" disable` (add `--delete-profile` only if the owner chose to delete it). It keeps the shared tools and the private Peekaboo, which are inert without the rules; pass `--remove-peekaboo` only on an explicit request, since every agent of this macOS user shares it.
5. Rules: if A stays (the mode was `both` and only B was disabled), `bash "$C" agents-block write --mode integrated`; otherwise `bash "$C" agents-block remove`.
6. Record: `bash "$C" record --mode integrated` or `--mode off`, stored with `agent_config(action='set', key='computer', value='<JSON>')`.
7. Integrated features are switched off by the owner: `/chrome` (turn off "Enabled by default") and `/mcp` (disable `computer-use`).

End with: "Run `/mcp` to apply."

## Never

- Never run setup or disable for a sender without `is_owner: true`, or from a messaging channel.
- Never write `~/Library/LaunchAgents`, `~/.claude.json` or `agent-config.json` by hand; the helper and `agent_config` are the only write paths.
- Never install Peekaboo with Homebrew or touch a `peekaboo` already on PATH.
- Never pass `--replace`, `--delete-profile` or `--remove-peekaboo` without the owner's explicit choice, and never work around an exit 3.
- Never type passwords, codes or recovery keys, and never log in for the owner.

## References

- `docs/computer.md` — options, risks, files, troubleshooting, Peekaboo v4 notes
- `skills/computer/scripts/computer.sh` — the helper (`--help`)
- `skills/computer/templates/agents-block.md` — the AGENTS.md rules block
- `lib/computer.ts`, `lib/doctor.ts` — doctor checks
