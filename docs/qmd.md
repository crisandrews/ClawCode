# QMD — optional semantic memory backend

QMD ([github.com/tobi/qmd](https://github.com/tobi/qmd)) is an external tool that adds local semantic search with embeddings on top of your memory files. ClawCode uses the builtin SQLite+FTS5 backend by default; QMD is an opt-in upgrade.

**It's local.** No API keys. Models run on your machine (`node-llama-cpp` + `llama.cpp` bundled).

## Why you might want it

Builtin (FTS5+BM25) does keyword matching. It works great for:

- Exact phrases (`"shrimp allergy"`)
- Named entities (`Cookie`, `Leo`, `blue`)
- Terms that appear verbatim in memory

Where it struggles:

- Paraphrases (`"what does my dog eat"` doesn't match `"Cookie loves carrots"` without the bilingual synonym for `dog`)
- Conceptual similarity (`"breakfast ideas"` doesn't match `"I had pancakes"`)
- Long, multi-concept questions

QMD with vector embeddings handles paraphrase and concept proximity out of the box. If your memory is dense and you ask broad questions, QMD pulls its weight.

## What it adds

- **Embedding index** of your memory files, built once and updated on change
- **Vector + BM25 hybrid search** (configurable)
- **Reranking** with a small cross-encoder for top-N refinement (in `vsearch` and `query` modes)
- **Session transcript indexing** (optional)

All local. All offline after the one-time model download (~100 MB).

## Install

```
bun install -g qmd
```

Or see [github.com/tobi/qmd/releases](https://github.com/tobi/qmd/releases) for binary downloads.

Verify:

```
qmd --version
```

First run downloads the embedding model — takes a minute, cached permanently at `~/.cache/qmd/`.

## Enable

Via agent_config:

```
agent_config(action='set', key='memory.backend', value='qmd')
```

Or edit `agent-config.json`:

```json
{
  "memory": {
    "backend": "qmd",
    "citations": "auto",
    "qmd": {
      "searchMode": "vsearch",
      "includeDefaultMemory": true,
      "limits": {
        "maxResults": 6,
        "timeoutMs": 15000
      }
    }
  }
}
```

Then run `/mcp` — `memory.backend` is a **critical** config key and requires a reload (see [config-reload.md](config-reload.md)).

Confirm with `/agent:doctor` — the QMD check should show ✅, the `memory` collection pointing at this workspace's `memory/` and the time of the last refresh.

## Keeping the index fresh

qmd only returns what it has indexed: a new daily log is invisible to `qmd search` until `qmd update` re-indexes the collections, and invisible to `vsearch`/`query` until `qmd embed` has vectors for it. While the MCP server runs, ClawCode does both on its own:

- shortly after startup, after memory files change (debounced by `update.debounceMs`, default 10 s), and on a periodic check every `update.interval` (default `5m`) that is a cheap no-op when nothing changed — "changed" covers files added, edited, renamed or deleted (the path, size and mtime of every indexed file are compared with the last successful refresh);
- at most once per `update.interval` — a change inside the window is picked up when it ends — and never two at once (a lock in `.qmd/` also covers two sessions on one workspace, and stays held while a qmd run started by a session that has since closed is still working);
- in the background: `qmd update` (2 min limit) then `qmd embed` (`update.embedTimeoutMs`, default 5 min; a timed-out embed resumes on the next refresh), so tool calls are never blocked. A run that hits its limit is stopped together with any process it started, so it can never hold the refresh open.

The outcome is kept in `.qmd/refresh-state.json` and shown by `/agent:doctor` (`last refresh 4m ago`, pending embeddings, last error). `/agent:doctor --fix` forces a refresh. No heartbeat step or external script is needed.

### Collection paths

ClawCode registers its collections in the agent's isolated QMD home (`<workspace>/.qmd`): `memory` → `<workspace>/memory` (`**/*.md`), `root-memory` → `<workspace>` (`MEMORY.md`, if present) and `extra-<dir>` for each `memory.extraPaths` entry, using qmd's `collection add <path> --name <name> --mask <glob>`. At every startup it checks where each of these collections points (`qmd collection show`) and re-registers any that points elsewhere — for example at a plugin directory left behind by an older version, which made qmd index nothing the agent writes. If qmd does not answer that check in time (busy, hung), nothing is changed and the next startup or `/agent:doctor --fix` tries again. Doctor warns while a collection is missing or misplaced. Collections with other names are never touched.

## Search modes

| Mode | Speed | Quality | What it does |
|---|---|---|---|
| `search` | Fast | Good | Basic vector + BM25 hybrid |
| `vsearch` | Medium | Excellent | Vector search with cross-encoder reranking — **recommended default** |
| `query` | Slow | Best | Full query expansion + rerank |

Default: `vsearch`. Change with:

```
agent_config(action='set', key='memory.qmd.searchMode', value='query')
```

`searchMode` is **hot-reloadable** — no `/mcp` needed.

## Fallback behavior

QMD is resilient. If any call fails (qmd binary not found, timeout, model download failed), ClawCode transparently falls back to the builtin FTS5 search. The user never sees an error — they just get keyword-quality results for that query.

To check whether you're actually using QMD:

- `agent_status` reports `Memory backend: QMD (<mode>)` or `builtin (SQLite + FTS5)`
- `memory_search` results are tagged with the backend that produced them

If you expect QMD but keep seeing builtin, run `/agent:doctor` — it probes the binary and reports why.

## Config keys

```json
{
  "memory": {
    "backend": "qmd",
    "qmd": {
      "command": "qmd",
      "searchMode": "vsearch",
      "includeDefaultMemory": true,
      "sessions": {
        "enabled": false,
        "retentionDays": 30
      },
      "update": {
        "interval": "5m",
        "debounceMs": 1000,
        "embedTimeoutMs": 30000
      },
      "limits": {
        "maxResults": 6,
        "timeoutMs": 15000
      }
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `command` | `"qmd"` | Path to the binary. Use absolute path if not in PATH. |
| `searchMode` | `"vsearch"` | `"search"` / `"vsearch"` / `"query"` |
| `includeDefaultMemory` | `true` | Index `memory/*.md` + `MEMORY.md` (should always be on) |
| `sessions.enabled` | `false` | Index Claude Code session transcripts too |
| `sessions.retentionDays` | — | Drop session entries older than this |
| `update.interval` | `"5m"` | Minimum time between refreshes (`qmd update` + `qmd embed`) and the period of the change check. Accepts `30s`, `5m`, `1h` or milliseconds; minimum 10 s |
| `update.debounceMs` | `10000` | Delay after a memory file changes before refreshing |
| `update.embedTimeoutMs` | `300000` | Time limit for one `qmd embed` run |
| `limits.maxResults` | `6` | Cap on results returned |
| `limits.timeoutMs` | `15000` | Overall search timeout |

## How ClawCode talks to QMD

`lib/qmd-manager.ts` shells out to the `qmd` CLI as `qmd <searchMode> --json -n <limit> -- <query>` (`-n` is qmd's result cap; `--` keeps a query that starts with `-` from being read as an option). Results come back as JSON on stdout. qmd 2.x prints each hit as `file` (`qmd://<collection>/<path>`), `line`, `score` and a `snippet` whose first line is a header such as `@@ -114,4 @@ (113 before, 96 after)` — the excerpt starts at line 114 and covers 4 lines. We strip the header, keep the text, cite `#L114-L117`, and map the collection path back to the workspace path the rest of the plugin uses (`memory/…`, `MEMORY.md`, `extra:<dir>/…`, the same logical paths as the builtin index), including file names qmd rewrote (its `handelize`: runs of spaces and punctuation become `-`, emoji become hex code points, `___` becomes `/`). A hit from one of the plugin's collections keeps that logical path even when its file is gone or cannot be identified, so channel logs keep their channel provenance; a hit that cannot be placed in the workspace or an `extraPath` (another collection, a path outside both) is dropped rather than returned with text and no provenance. The older `{path, content, start_line, end_line}` shape is still read. Hits then go through the same `SearchResult` shape and `searchMemory` entry point as builtin — so code that calls `memory_search` has no idea which backend served the result.

When both backends would find something, QMD wins — we only fall back to builtin when QMD returns empty or errors.

## First-run cost

| Operation | Cost |
|---|---|
| Binary download / install | ~20 MB |
| Embedding model download (first run) | ~100 MB, one-time |
| Index build (first search) | Depends on memory size — typically seconds |
| Per-query latency | 100-500ms for `search`, 1-3s for `vsearch`, 2-10s for `query` |

On modern laptops, `vsearch` feels interactive. On older hardware, `search` is safer.

## Use it with builtin (both on)

You can't literally run both backends for the same query — `memory.backend` is a single value. But:

- Builtin is always initialized, even when `backend: "qmd"` (for fallback)
- QMD's search uses the same memory files, no conflict
- Switching between them requires `/mcp`

## Limitations

- **Not part of the npm install.** You have to install `qmd` separately.
- **No Windows support yet** — qmd targets macOS and Linux.
- **Embeddings have a size threshold.** Very short chunks (< 5 words) don't embed usefully — QMD may silently skip them.
- **Reranking latency is real.** `query` mode isn't for interactive use on slow hardware.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `/agent:doctor` shows QMD `❌ binary not found` | `qmd` not in PATH, or different command name | Install via `bun install -g qmd`, or set `memory.qmd.command` to the absolute path |
| Queries fall back to builtin silently | QMD timeout or error | Check logs, increase `limits.timeoutMs`, try `searchMode: "search"` for speed |
| First search takes 60s+ | Model download in progress | One-time. Subsequent queries fast. |
| `agent_status` shows `QMD (vsearch)` but results look keyword-ish | QMD serving fallback internally | Restart with `/mcp`, check memory has been indexed |
| `memory_search` lists `qmd://memory/…#L1-L1` hits with no text | Plugin older than this fix reading qmd 2.x output with the old field names | Update the plugin; the citations become `memory/<file>#L<start>-L<end>` with the excerpt |
| Recent daily logs never show up in `memory_search` | Index not refreshed, or the `memory` collection points at another directory | `/agent:doctor` shows the collection path and the last refresh; `/agent:doctor --fix` re-points the collection and refreshes now |
| Changed `memory.backend` but still see `builtin` | Didn't `/mcp` after change | Critical key — requires reload. Run `/mcp` now. |
| `sessions.enabled: true` exploding memory | Too many transcripts indexed | Set `retentionDays` or disable sessions |
