#!/usr/bin/env bash
# cron-fired.sh — UserPromptSubmit hook for ClawCode.
# Records that a scheduled one-shot reminder actually fired.
#
# Claude Code submits a scheduled task's prompt as a turn when the task fires
# (UserPromptSubmit runs for session-scoped scheduled tasks too), and deletes
# a one-shot after it runs. This hook hands every submitted prompt to
# `writeback.sh mark-fired`, which stamps `firedAt` on the matching registry
# one-shot and retires it. Without that evidence, prune-expired could not tell
# a fired reminder from one whose time passed while Claude Code was closed —
# it retired both silently. Now the second kind is reported as missed.
#
# The first prompt this hook hands over also starts fire tracking
# (firedTracking.since in the registry). Claude Code registers hooks when a
# session starts, so a session that was already running when the plugin was
# installed or updated never runs this hook; tracking (and missed reports)
# begin only once a session that loaded it sees a prompt.
#
# Contract (UserPromptSubmit):
#   - SILENT: plain stdout of this event is added to Claude's context, so
#     nothing is ever printed; writeback output goes to /dev/null.
#   - Never blocks or rejects a prompt: always exit 0.
#   - Cheap for ordinary prompts: mark-fired decides "no match" with one jq
#     pass and no lock; only a matching prompt writes the registry.
#
# See docs/crons.md (fired / missed one-shots).
set -uo pipefail

export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

AGENT_ROOT="${CLAUDE_PROJECT_DIR:-$PWD}"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(dirname "$HOOK_DIR")}"
WRITEBACK="$PLUGIN_ROOT/skills/crons/writeback.sh"
REGISTRY="$AGENT_ROOT/memory/crons.json"

command -v jq >/dev/null 2>&1 || exit 0
[[ -f "$REGISTRY" ]] || exit 0

PAYLOAD=$(cat 2>/dev/null || true)
[[ -z "$PAYLOAD" ]] && exit 0

printf '%s' "$PAYLOAD" | CLAUDE_PROJECT_DIR="$AGENT_ROOT" bash "$WRITEBACK" mark-fired >/dev/null 2>&1 || true
exit 0
