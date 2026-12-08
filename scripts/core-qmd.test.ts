/**
 * QMD index freshness: collection registration/repair with qmd 2.x syntax,
 * throttled update+embed, automatic refresh on memory changes, doctor
 * reporting, and the MCP server wiring. Uses a fake `qmd` executable that
 * records its calls; no real qmd, models or user data are involved.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { QmdManager, parseDurationMs, parseQmdHit, qmdHandelize } from "../lib/qmd-manager.ts";
import { checkQmd, runDoctorFix } from "../lib/doctor.ts";
import { loadConfig } from "../lib/config.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal stand-in for qmd 2.x: collections live in a TSV under
// $XDG_CONFIG_HOME, every call is appended to $FAKE_QMD_LOG.
const FAKE_QMD = `#!/usr/bin/env bash
set -u
if [ "\${1:-}" = "--version" ]; then echo "qmd 2.5.3"; exit 0; fi
LOG="\${FAKE_QMD_LOG:?}"
CFG="\${XDG_CONFIG_HOME:-$HOME/.config}"
DB="$CFG/qmd/fake-collections.tsv"
mkdir -p "$(dirname "$DB")"; touch "$DB"
printf '%s\\t%s\\t%s\\n' "$*" "$CFG" "\${XDG_CACHE_HOME:-}" >> "$LOG"
case "\${1:-}" in
  collection)
    case "\${2:-}" in
      show)
        if [ -n "\${FAKE_QMD_SHOW_HANG:-}" ]; then exec sleep "$FAKE_QMD_SHOW_HANG"; fi
        line=$(awk -F'\\t' -v n="\${3:-}" '$1 == n' "$DB")
        if [ -z "$line" ]; then echo "Collection not found: \${3:-}" >&2; exit 1; fi
        printf 'Collection: %s\\n  Path:     %s\\n  Pattern:  %s\\n' "$(cut -f1 <<<"$line")" "$(cut -f2 <<<"$line")" "$(cut -f3 <<<"$line")" ;;
      add)
        p="\${3:-}"; shift 3; name=""; mask="**/*.md"
        while [ $# -gt 0 ]; do case "$1" in --name) name="$2"; shift 2;; --mask) mask="$2"; shift 2;; *) shift;; esac; done
        [ -n "$name" ] || name=$(basename "$p")
        if awk -F'\\t' -v n="$name" '$1 == n {f=1} END {exit !f}' "$DB"; then echo "Collection '$name' already exists." >&2; exit 1; fi
        printf '%s\\t%s\\t%s\\n' "$name" "$p" "$mask" >> "$DB"; echo "✓ Collection '$name' created successfully" ;;
      remove|rm)
        awk -F'\\t' -v n="\${3:-}" '$1 != n' "$DB" > "$DB.tmp" && mv "$DB.tmp" "$DB"; echo "✓ Removed collection '\${3:-}'" ;;
      *) echo "unknown collection subcommand" >&2; exit 1 ;;
    esac ;;
  update)
    sleep "\${FAKE_QMD_SLEEP:-0}"
    echo "✓ All collections updated."
    if [ -n "\${FAKE_QMD_PENDING:-}" ]; then echo; echo "Run 'qmd embed' to update embeddings (\${FAKE_QMD_PENDING} unique hashes need vectors)"; fi ;;
  embed)
    if [ -n "\${FAKE_QMD_EMBED_GRANDCHILD:-}" ]; then
      # A helper that keeps the output pipe open after the parent is gone.
      sleep 30 &
      echo $! > "$FAKE_QMD_EMBED_GRANDCHILD"
      wait
      exit 0
    fi
    sleep "\${FAKE_QMD_SLEEP:-0}"
    exit "\${FAKE_QMD_EMBED_EXIT:-0}" ;;
  search|vsearch|query)
    if [ -n "\${FAKE_QMD_SEARCH_JSON:-}" ]; then cat "$FAKE_QMD_SEARCH_JSON"; else echo "[]"; fi ;;
  *) echo "unknown command" >&2; exit 1 ;;
esac
`;

function fixture(t: TestContext, config: Record<string, unknown> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawcode-qmd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "workspace");
  fs.mkdirSync(path.join(ws, "memory"), { recursive: true });
  fs.writeFileSync(path.join(ws, "memory", "2026-01-05.md"), "# Log\n\n- made-up entry\n");
  fs.writeFileSync(path.join(ws, "MEMORY.md"), "# Long-term\n\n- made-up fact\n");
  const bin = path.join(root, "bin", "qmd");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, FAKE_QMD, { mode: 0o755 });
  const log = path.join(root, "qmd-calls.log");
  fs.writeFileSync(path.join(ws, "agent-config.json"), JSON.stringify({ memory: { backend: "qmd", citations: "auto", qmd: { command: bin, ...config } } }, null, 2));
  process.env.FAKE_QMD_LOG = log;
  delete process.env.FAKE_QMD_PENDING;
  delete process.env.FAKE_QMD_EMBED_EXIT;
  delete process.env.FAKE_QMD_SLEEP;
  delete process.env.FAKE_QMD_SHOW_HANG;
  delete process.env.FAKE_QMD_EMBED_GRANDCHILD;
  delete process.env.FAKE_QMD_SEARCH_JSON;
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []).map((l) => {
    const [args, cfg, cache] = l.split("\t");
    return { args, cfg, cache };
  });
  const commands = () => calls().map((c) => c.args).filter((a) => a !== "--version");
  const tsv = path.join(ws, ".qmd", "xdg-config", "qmd", "fake-collections.tsv");
  const manager = () => new QmdManager(ws, loadConfig(ws));
  return { root, ws, bin, log, calls, commands, tsv, manager };
}

test("collections are registered with qmd 2.x syntax, in the agent's own QMD home", (t) => {
  const f = fixture(t);
  const mgr = f.manager();
  mgr.initialize();
  const adds = f.commands().filter((c) => c.startsWith("collection add"));
  assert.deepEqual(adds, [
    `collection add ${path.join(f.ws, "memory")} --name memory --mask **/*.md`,
    `collection add ${f.ws} --name root-memory --mask MEMORY.md`,
  ]);
  for (const call of f.calls()) {
    assert.equal(call.cfg, path.join(f.ws, ".qmd", "xdg-config"));
    assert.equal(call.cache, path.join(f.ws, ".qmd", "xdg-cache"));
  }
  assert.ok(mgr.checkCollections().every((c) => c.ok === true));
  assert.equal(f.commands().some((c) => c === "update" || c === "embed"), false, "initialize no longer blocks on indexing");
});

test("a collection pointing at another directory is re-registered and the repair recorded", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.tsv), { recursive: true });
  fs.writeFileSync(f.tsv, `memory\t/opt/old-plugin/1.0.0/memory\t**/*.md\n`);
  const mgr = f.manager();
  assert.deepEqual(mgr.checkCollections().find((c) => c.name === "memory")?.ok, false);
  const doctorBefore = checkQmd(f.ws);
  assert.equal(doctorBefore.status, "warn");
  assert.match(doctorBefore.message, /collection "memory" points at \/opt\/old-plugin\/1\.0\.0\/memory/);

  mgr.initialize();
  assert.ok(f.commands().includes("collection remove memory"));
  const checks = mgr.checkCollections();
  assert.ok(checks.every((c) => c.ok === true), JSON.stringify(checks));
  const state = QmdManager.readState(f.ws);
  assert.equal(state.repairs?.[0]?.from, "/opt/old-plugin/1.0.0/memory");
  assert.equal(state.repairs?.[0]?.to, path.join(f.ws, "memory"));
  // Other collections are never touched.
  fs.appendFileSync(f.tsv, `notes\t/opt/someone-else\t**/*.md\n`);
  f.manager().ensureCollections();
  assert.match(fs.readFileSync(f.tsv, "utf8"), /^notes\t\/opt\/someone-else/m);
});

test("refresh runs update then embed, records state, and is throttled", async (t) => {
  const f = fixture(t, { update: { interval: "1h" } });
  const mgr = f.manager();
  mgr.initialize();
  const first = await mgr.refresh({ reason: "test" });
  assert.deepEqual([first.ran, first.ok, first.pendingEmbeddings], [true, true, 0]);
  const ran = f.commands().filter((c) => c === "update" || c === "embed");
  assert.deepEqual(ran, ["update", "embed"]);
  const state = QmdManager.readState(f.ws);
  assert.ok(state.lastSuccessAt && state.lastAttemptAt);
  assert.equal(state.lastError, null);
  assert.ok((state.indexedThroughMtimeMs ?? 0) > 0);

  // Inside the interval: throttled, even after a change (it is deferred, not dropped).
  fs.writeFileSync(path.join(f.ws, "memory", "2026-01-06.md"), "# Log\n\n- another made-up entry\n");
  assert.equal((await mgr.refresh()).skipped, "throttled");
  // A different manager (e.g. after /mcp) honors the persisted throttle too.
  assert.equal((await f.manager().refresh()).skipped, "throttled");
  assert.equal(f.commands().filter((c) => c === "update").length, 1);
  // force bypasses it.
  assert.equal((await mgr.refresh({ force: true })).ran, true);
  assert.equal(f.commands().filter((c) => c === "update").length, 2);
});

test("unchanged memory is skipped; pending embeddings and failures are retried and reported", async (t) => {
  const f = fixture(t, { update: { interval: "10s" } });
  const mgr = f.manager();
  mgr.initialize();
  assert.equal((await mgr.refresh()).ok, true);
  // Pretend the interval elapsed.
  const stateFile = path.join(f.ws, ".qmd", "refresh-state.json");
  const age = (ms: number) => {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    s.lastAttemptAt = new Date(Date.now() - ms).toISOString();
    s.lastSuccessAt = s.lastSuccessAt ? new Date(Date.now() - ms).toISOString() : s.lastSuccessAt;
    fs.writeFileSync(stateFile, JSON.stringify(s));
  };
  age(60_000);
  assert.equal((await f.manager().refresh()).skipped, "unchanged");

  process.env.FAKE_QMD_PENDING = "3";
  process.env.FAKE_QMD_EMBED_EXIT = "1";
  const failed = await f.manager().refresh({ force: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /qmd embed failed/);
  let state = QmdManager.readState(f.ws);
  assert.equal(state.pendingEmbeddings, 3);
  const doctor = checkQmd(f.ws);
  assert.equal(doctor.status, "warn");
  assert.match(doctor.message, /last refresh failed: qmd embed failed/);
  assert.match(doctor.message, /3 awaiting embeddings/);

  // A failed or incomplete run is retried even though no file changed.
  delete process.env.FAKE_QMD_EMBED_EXIT;
  age(60_000);
  const retried = await f.manager().refresh();
  assert.deepEqual([retried.ran, retried.ok, retried.pendingEmbeddings], [true, true, 0]);
  state = QmdManager.readState(f.ws);
  assert.equal(state.lastError, null);
  assert.equal(checkQmd(f.ws).status, "ok");
});

test("concurrent refresh requests share one run; a held lock is respected", async (t) => {
  const f = fixture(t);
  process.env.FAKE_QMD_SLEEP = "0.3";
  const mgr = f.manager();
  mgr.initialize();
  const [a, b] = await Promise.all([mgr.refresh({ force: true }), mgr.refresh({ force: true })]);
  assert.equal(a, b);
  assert.equal(f.commands().filter((c) => c === "update").length, 1);

  const other = f.manager();
  fs.mkdirSync(path.join(f.ws, ".qmd", "refresh.lock"));
  fs.writeFileSync(path.join(f.ws, ".qmd", "refresh.lock", "owner"), `${process.pid} ${Date.now()}\n`);
  assert.equal((await other.refresh({ force: true })).skipped, "locked");
  // A lock whose owner is gone is taken over.
  fs.writeFileSync(path.join(f.ws, ".qmd", "refresh.lock", "owner"), `999999 ${Date.now()}\n`);
  assert.equal((await other.refresh({ force: true })).ran, true);
});

test("deleting or renaming a memory file counts as a change, not as unchanged memory", async (t) => {
  const f = fixture(t, { update: { interval: "10s" } });
  const mgr = f.manager();
  mgr.initialize();
  const newest = path.join(f.ws, "memory", "2026-01-06.md");
  fs.writeFileSync(newest, "# Log\n\n- second made-up entry\n");
  assert.equal((await mgr.refresh({ force: true })).ok, true);
  const stateFile = path.join(f.ws, ".qmd", "refresh-state.json");
  const elapse = () => {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    s.lastAttemptAt = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(stateFile, JSON.stringify(s));
  };
  const updates = () => f.commands().filter((c) => c === "update").length;
  const before = updates();
  elapse();
  assert.equal((await f.manager().refresh()).skipped, "unchanged");

  // Renamed: same text and mtime under a new path — qmd still has the old one.
  const renamed = path.join(f.ws, "memory", "2026-01-06-renamed.md");
  fs.renameSync(newest, renamed);
  elapse();
  assert.equal((await f.manager().refresh()).ran, true);
  assert.equal(updates(), before + 1);
  elapse();
  assert.equal((await f.manager().refresh()).skipped, "unchanged");

  // Deleted: the newest mtime only goes back, yet the index must drop the file.
  fs.rmSync(renamed);
  elapse();
  assert.equal((await f.manager().refresh()).ran, true);
  assert.equal(updates(), before + 2);
});

test("a qmd run outlives its server: the refresh lock stays held until that run ends", { timeout: 30_000, skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t);
  const mgr = f.manager();
  mgr.initialize();
  // While a refresh runs, the lock names the qmd process group next to the server.
  process.env.FAKE_QMD_SLEEP = "0.5";
  const running = mgr.refresh({ force: true });
  const owner = path.join(f.ws, ".qmd", "refresh.lock", "owner");
  let fields: number[] = [];
  for (let i = 0; i < 40 && fields.length < 3; i++) {
    await delay(25);
    try {
      fields = fs.readFileSync(owner, "utf8").trim().split(/\s+/).map(Number);
    } catch {}
  }
  assert.equal(fields[0], process.pid);
  assert.ok(fields[2] > 1, "the qmd process group is recorded in the lock");
  assert.equal((await running).ok, true);
  assert.equal(fs.existsSync(owner), false, "lock released after the run");
  delete process.env.FAKE_QMD_SLEEP;

  // A server that exited mid-run (its session closed): its pid is gone, the
  // qmd process group it started is still working.
  const orphan = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const gone = new Promise((resolve) => orphan.once("exit", resolve));
  t.after(() => {
    try {
      process.kill(-orphan.pid!, "SIGKILL");
    } catch {}
  });
  fs.mkdirSync(path.dirname(owner), { recursive: true });
  fs.writeFileSync(owner, `999999 ${Date.now()} ${orphan.pid}\n`);
  assert.equal((await f.manager().refresh({ force: true })).skipped, "locked");
  process.kill(-orphan.pid!, "SIGKILL");
  await gone;
  assert.equal((await f.manager().refresh({ force: true })).ran, true, "taken over once that run is gone");
});

test("a timed-out qmd run is killed with everything it started, so the refresh and its lock are released", { timeout: 30_000 }, async (t) => {
  const f = fixture(t, { update: { embedTimeoutMs: 300 } });
  const pidFile = path.join(f.root, "helper.pid");
  process.env.FAKE_QMD_EMBED_GRANDCHILD = pidFile;
  const mgr = f.manager();
  mgr.initialize();
  const result = await Promise.race([mgr.refresh({ force: true }), delay(8_000).then(() => null)]);
  assert.ok(result, "refresh still waiting on a process that holds qmd's output pipe");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /qmd embed timed out/);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 40 && alive(); i++) await delay(50);
  assert.equal(alive(), false, "the process qmd started was left running");
  assert.equal(fs.existsSync(path.join(f.ws, ".qmd", "refresh.lock")), false, "refresh lock released");
  assert.match(QmdManager.readState(f.ws).lastError ?? "", /qmd embed timed out/);

  delete process.env.FAKE_QMD_EMBED_GRANDCHILD;
  assert.equal((await mgr.refresh({ force: true })).ok, true, "the next refresh runs normally");
});

test("when qmd does not answer `collection show`, startup re-registers nothing", { timeout: 40_000 }, (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.ws, "MEMORY.md")); // one collection, so one 10 s timeout
  process.env.FAKE_QMD_SHOW_HANG = "20";
  const checks = f.manager().ensureCollections();
  assert.deepEqual(checks.map((c) => [c.name, c.ok]), [["memory", null]]);
  assert.match(checks[0].detail ?? "", /did not answer/);
  assert.deepEqual(f.commands(), ["collection show memory"], "no add/remove while qmd is not answering");
});

test("auto-refresh picks up a new memory file without a restart", async (t) => {
  const f = fixture(t, { update: { interval: "10s", debounceMs: 200 } });
  const mgr = f.manager();
  mgr.initialize();
  t.after(() => mgr.stopAutoRefresh());
  mgr.startAutoRefresh({ startupDelayMs: 50 });
  const updates = () => f.commands().filter((c) => c === "update").length;
  const until = async (n: number, label: string, timeout = 15_000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (updates() >= n && f.commands().filter((c) => c === "embed").length >= n) return;
      await delay(50);
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  await until(1, "startup refresh");
  // Next change lands inside the 10 s window: deferred to its end, then run.
  fs.writeFileSync(path.join(f.ws, "memory", "2026-01-07.md"), "# Log\n\n- written mid-session\n");
  await until(2, "refresh after the memory change", 20_000);
  // The fake qmd logs a call when it starts; the state is written once the run ends.
  const written = fs.statSync(path.join(f.ws, "memory", "2026-01-07.md")).mtimeMs;
  for (let i = 0; i < 100 && (QmdManager.readState(f.ws).indexedThroughMtimeMs ?? 0) < written; i++) await delay(50);
  assert.ok((QmdManager.readState(f.ws).indexedThroughMtimeMs ?? 0) >= written);
});

test("doctor --fix re-points collections and forces a refresh", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.tsv), { recursive: true });
  fs.writeFileSync(f.tsv, `memory\t/opt/old-plugin/1.0.0/memory\t**/*.md\n`);
  const report = await runDoctorFix(f.ws);
  const fix = report.fixes.find((x) => x.id === "qmd");
  assert.ok(fix?.applied, JSON.stringify(fix));
  assert.match(fix!.message, /collections point at this workspace; re-indexed and embedded/);
  const after = report.postCheck.checks.find((c) => c.id === "qmd");
  assert.equal(after?.status, "ok", after?.message);
  assert.match(after!.message, new RegExp(`collection memory → ${path.join(f.ws, "memory").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(after!.message, /last refresh \d+s ago/);
});

test("durations accept the documented forms", () => {
  assert.equal(parseDurationMs("5m"), 300_000);
  assert.equal(parseDurationMs("30s"), 30_000);
  assert.equal(parseDurationMs("1h"), 3_600_000);
  assert.equal(parseDurationMs("250ms"), 250);
  assert.equal(parseDurationMs(1500), 1500);
  assert.equal(parseDurationMs("soon"), undefined);
});

test("the MCP server registers collections and refreshes QMD on its own", { timeout: 30_000 }, async (t) => {
  const f = fixture(t, { update: { interval: "10s", debounceMs: 200 } });
  const home = path.join(f.root, "home");
  fs.mkdirSync(home);
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) fs.writeFileSync(path.join(f.ws, name), `# ${name}\nFixture.\n`);
  const env: Record<string, string> = {
    HOME: home, CLAUDE_PROJECT_DIR: f.ws, CLAUDE_PLUGIN_ROOT: repository, OLDPWD: f.ws,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: path.join(f.root, "tmp"),
    FAKE_QMD_LOG: f.log, TERM: "dumb",
  };
  fs.mkdirSync(env.TMPDIR);
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", import.meta.resolve("tsx"), path.join(repository, "server.ts")], cwd: f.ws, env, stderr: "pipe" });
  const client = new Client({ name: "qmd-refresh-fixture", version: "1.0.0" }, { capabilities: {} });
  t.after(async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); });
  await client.connect(transport, { timeout: 15_000 });

  const end = Date.now() + 20_000;
  while (Date.now() < end && !f.commands().includes("embed")) await delay(100);
  const seen = f.commands();
  assert.ok(seen.includes(`collection add ${path.join(f.ws, "memory")} --name memory --mask **/*.md`), seen.join("\n"));
  assert.ok(seen.indexOf("update") >= 0 && seen.indexOf("embed") > seen.indexOf("update"), seen.join("\n"));
  // The fake qmd logs `embed` when it starts; the server records the refresh
  // only once that run ends. Asking the doctor before then is a race that slow
  // CI runners lose ("never refreshed by ClawCode").
  while (Date.now() < end && !QmdManager.readState(f.ws).lastSuccessAt) await delay(100);
  assert.ok(QmdManager.readState(f.ws).lastSuccessAt, JSON.stringify(QmdManager.readState(f.ws)));

  const result = await client.callTool({ name: "agent_doctor", arguments: { action: "check" } });
  const text = (result.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n");
  assert.match(text, /QMD\s+binary ".*" available · collection memory → .* · last refresh \d+s ago/);
});

// --- memory_search through QMD: text, line range and workspace paths ---------
// Hits below have the exact shape qmd 2.5.3 prints with `--json`
// (docid/score/file/line/title/snippet, snippet headed by "@@ -<start>,<count> @@").

function searchFixture(t: TestContext, hits: unknown[]) {
  const f = fixture(t);
  const logs = path.join(f.root, "whatsapp-logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "chat one.md"), "# Chat\n\nmade-up message from the fixture chat\n");
  const cfgFile = path.join(f.ws, "agent-config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.memory.extraPaths = [logs];
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(path.join(f.ws, "memory", "2026-01-05.md"), "# Log\n\n- made-up entry about the fixture garden\n- second made-up line\n");
  fs.writeFileSync(path.join(f.ws, "memory", "notas de voz ñandú.md"), "# Notas\nmade-up voice note\nthird line\n");
  const out = path.join(f.root, "hits.json");
  fs.writeFileSync(out, JSON.stringify(hits, null, 2));
  process.env.FAKE_QMD_SEARCH_JSON = out;
  return f;
}

test("qmd 2.x hits keep their text, line range and workspace path", (t) => {
  const f = searchFixture(t, [
    { docid: "#71c8f0", score: 0.62, file: "qmd://memory/2026-01-05.md", line: 3, title: "Log", snippet: "@@ -3,2 @@ (2 before, 1 after)\n- made-up entry about the fixture garden\n- second made-up line\n" },
    { docid: "#fca836", score: 0.6, file: "qmd://memory/notas-de-voz-ñandú.md", line: 2, title: "Notas", snippet: "@@ -1,3 @@ (0 before, 1 after)\n# Notas\nmade-up voice note\nthird line" },
    { docid: "#015a56", score: 0.58, file: "qmd://root-memory/MEMORY.md", line: 3, title: "Long-term", snippet: "@@ -3 @@ (2 before, 0 after)\n- made-up fact" },
    { docid: "#e3dc4d", score: 0.57, file: "qmd://extra-whatsapp-logs/chat-one.md", line: 3, title: "Chat", snippet: "@@ -2,2 @@ (1 before, 0 after)\n\nmade-up message from the fixture chat\n" },
    { docid: "#5e4345", score: 0.4, file: "qmd://memory/deleted-since-indexing.md", line: 7, title: "x", snippet: "@@ -7,1 @@ (6 before, 0 after)\nstale made-up text" },
  ]);
  const results = f.manager().search("made-up question", 6);
  const searchCall = f.commands().find((c) => c.startsWith("vsearch"));
  // `-n` is qmd's result cap; the old `--limit 6` was ignored and "6" became part of the query.
  assert.equal(searchCall, "vsearch --json -n 6 -- made-up question");

  assert.deepEqual(results.map((r) => r.citation), [
    "memory/2026-01-05.md#L3-L4",
    "memory/notas de voz ñandú.md#L1-L3",
    "MEMORY.md#L3-L3",
    "extra:whatsapp-logs/chat one.md#L2-L3",
    "memory/deleted-since-indexing.md#L7-L7",
  ]);
  assert.equal(results[0].snippet, "- made-up entry about the fixture garden\n- second made-up line");
  assert.equal(results[1].snippet, "# Notas\nmade-up voice note\nthird line");
  assert.equal(results[2].snippet, "- made-up fact");
  assert.equal(results[4].snippet, "stale made-up text");
  for (const r of results) assert.doesNotMatch(r.snippet, /^@@/, r.citation);
  assert.deepEqual(results.map((r) => r.provenance?.class.kind), ["local", "local", "local", "channel", "local"]);
  assert.equal(results[3].provenance?.sourceChannel, "whatsapp");
  assert.deepEqual(results.map((r) => r.score), [0.62, 0.6, 0.58, 0.57, 0.4]);
});

test("older qmd output, hits without text; hits that cannot be placed are dropped", (t) => {
  const f = searchFixture(t, []);
  const file = path.join(f.ws, "memory", "2026-01-05.md");
  fs.writeFileSync(process.env.FAKE_QMD_SEARCH_JSON!, JSON.stringify([
    { path: file, content: "- made-up entry about the fixture garden", start_line: 3, end_line: 3, score: 0.9 },
    { file: "qmd://memory/2026-01-05.md", line: 4 },
    { file: "qmd://someone-elses/notes.md", line: 2, snippet: "@@ -2,1 @@\nnot ours" },
    { file: "qmd://memory/../../../etc/hosts", line: 1, snippet: "@@ -1,1 @@\nnot ours either" },
    { path: "/etc/hosts", content: "outside the workspace", start_line: 1 },
  ]));
  const results = f.manager().search("made-up question");
  // Text with no place in the workspace or an extraPath would reach the scope
  // filter as legacy_unprovenanced, which enforce mode lets through.
  assert.deepEqual(results.map((r) => r.citation), [
    "memory/2026-01-05.md#L3-L3",
    "memory/2026-01-05.md#L4-L4",
  ]);
  assert.equal(results[0].snippet, "- made-up entry about the fixture garden");
  assert.equal(results[1].snippet, "- second made-up line", "a hit without text gets the line it points at");
});

test("channel logs keep their channel attribution, also when qmd renamed the file or it is gone", (t) => {
  const f = searchFixture(t, []);
  // An extraPath inside the workspace is still a channel source, as in the builtin index.
  const inner = path.join(f.ws, "claude-whatsapp");
  fs.mkdirSync(path.join(inner, "logs"), { recursive: true });
  fs.writeFileSync(path.join(inner, "logs", "Familia 🏠.md"), "# Familia\nmade-up family chat line\n");
  const cfgFile = path.join(f.ws, "agent-config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.memory.extraPaths = [...cfg.memory.extraPaths, inner];
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(process.env.FAKE_QMD_SEARCH_JSON!, JSON.stringify([
    { file: "qmd://extra-claude-whatsapp/logs/Familia-1f3e0.md", line: 2, snippet: "@@ -2,1 @@\nmade-up family chat line" },
    { file: "qmd://extra-whatsapp-logs/renamed-since-indexing.md", line: 4, snippet: "@@ -4,1 @@\nmade-up message that moved" },
  ]));
  const results = f.manager().search("made-up question");
  assert.deepEqual(results.map((r) => r.path), ["extra:claude-whatsapp/logs/Familia 🏠.md", "extra:whatsapp-logs/renamed-since-indexing.md"]);
  for (const r of results) {
    assert.equal(r.provenance?.class.kind, "channel", r.path);
    assert.equal(r.provenance?.sourceChannel, "whatsapp", r.path);
  }
});

test("snippet headers and qmd's file-name rewriting are parsed like qmd 2.5.3 prints them", () => {
  assert.deepEqual(parseQmdHit({ snippet: "@@ -114,4 @@ (113 before, 96 after)\r\nline a\nline b\n" }), { startLine: 114, endLine: 117, snippet: "line a\nline b" });
  assert.deepEqual(parseQmdHit({ snippet: "@@ -9 @@\nonly" }), { startLine: 9, endLine: 9, snippet: "only" });
  assert.deepEqual(parseQmdHit({ snippet: "no header", line: 12 }), { startLine: 12, endLine: 12, snippet: "no header" });
  assert.deepEqual(parseQmdHit({ text: "old", startLine: "5", endLine: 2 }), { startLine: 5, endLine: 5, snippet: "old" });
  assert.deepEqual(parseQmdHit({}), { startLine: 1, endLine: 1, snippet: "" });
  // Real file names next to what qmd 2.5.3's own handelize() returned for them.
  for (const [real, shown] of [
    ["notas de voz ñandú.md", "notas-de-voz-ñandú.md"],
    ["Chat (Juan Pérez) & co.md", "Chat-Juan-Pérez-co.md"],
    ["Ünïcode Día #3, v2.md", "Ünïcode-Día-3-v2.md"],
    ["it's_here!.md", "it-s-here.md"],
    ["a__b  c--d.md", "a-b-c-d.md"],
    ["sub/Prueba.md", "sub/Prueba.md"],
    ["🎉 party.md", "1f389-party.md"],
    ["Familia 🏠.md", "Familia-1f3e0.md"],
    ["a___b.md", "a/b.md"],
    ["Cancio\u0301n.md", "Cancio-n.md"],
    ["v1.2 notes.md", "v1-2-notes.md"],
    ["$route.md", "$route.md"],
    ["dir with space/x y.md", "dir-with-space/x-y.md"],
    ["2026-11-12.md", "2026-11-12.md"],
    ["MEMORY.md", "MEMORY.md"],
  ]) {
    assert.equal(qmdHandelize(real), shown, real);
  }
});

test("memory_search over MCP returns QMD text and line citations", { timeout: 30_000 }, async (t) => {
  const f = searchFixture(t, [
    { docid: "#71c8f0", score: 0.62, file: "qmd://memory/2026-01-05.md", line: 3, title: "Log", snippet: "@@ -3,2 @@ (2 before, 1 after)\n- made-up entry about the fixture garden\n- second made-up line\n" },
  ]);
  const home = path.join(f.root, "home");
  fs.mkdirSync(home);
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) fs.writeFileSync(path.join(f.ws, name), `# ${name}\nFixture.\n`);
  const env: Record<string, string> = {
    HOME: home, CLAUDE_PROJECT_DIR: f.ws, CLAUDE_PLUGIN_ROOT: repository, OLDPWD: f.ws,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: path.join(f.root, "tmp"),
    FAKE_QMD_LOG: f.log, FAKE_QMD_SEARCH_JSON: process.env.FAKE_QMD_SEARCH_JSON!, TERM: "dumb",
  };
  fs.mkdirSync(env.TMPDIR);
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", import.meta.resolve("tsx"), path.join(repository, "server.ts")], cwd: f.ws, env, stderr: "pipe" });
  const client = new Client({ name: "qmd-search-fixture", version: "1.0.0" }, { capabilities: {} });
  t.after(async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); });
  await client.connect(transport, { timeout: 15_000 });
  const result = await client.callTool({ name: "memory_search", arguments: { query: "fixture garden", maxResults: 3 } });
  const text = (result.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n");
  assert.match(text, /^Found 1 results for: "fixture garden" \(QMD \(vsearch\) \|/);
  assert.match(text, /\[1\] memory\/2026-01-05\.md#L3-L4 \(score: 0\.620\)\n- made-up entry about the fixture garden\n- second made-up line/);
  assert.ok(f.commands().includes("vsearch --json -n 3 -- fixture garden"), f.commands().join("\n"));
});
