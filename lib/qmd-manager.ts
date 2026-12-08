/**
 * QMD Memory Manager — spawns external qmd process for search.
 * Mirrors OpenClaw's qmd-manager.ts
 *
 * QMD is a local-first search tool that handles its own embeddings
 * via node-llama-cpp. No API keys needed.
 * https://github.com/tobi/qmd
 *
 * Index freshness: qmd only sees files when `qmd update` re-indexes its
 * collections, and vector search only finds them after `qmd embed`.
 * `startAutoRefresh()` runs both (throttled, off the event loop) whenever
 * memory files change, so new daily logs reach memory_search without a
 * restart. `ensureCollections()` also re-points the plugin-managed
 * collections when they reference another directory (qmd 2.x reads
 * `collection add <path> --name <name> --mask <glob>`; the older
 * `add <name> <path> --pattern` form registered `<cwd>/<name>` instead).
 */

import { spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { AgentConfig } from "./config.ts";
import { deriveProvenance } from "./scope/provenance.ts";
import { issueScopeToken } from "./scope/tokens.ts";
import type { SearchResult } from "./types.ts";

const DEFAULT_COMMAND = "qmd";
const DEFAULT_SEARCH_MODE = "vsearch";
const DEFAULT_MAX_RESULTS = 6;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SNIPPET_CHARS = 700;
const DEFAULT_REFRESH_INTERVAL_MS = 5 * 60_000;
const MIN_REFRESH_INTERVAL_MS = 10_000;
const DEFAULT_DEBOUNCE_MS = 10_000;
const DEFAULT_EMBED_TIMEOUT_MS = 5 * 60_000;
const UPDATE_TIMEOUT_MS = 2 * 60_000;
const COLLECTION_TIMEOUT_MS = 10_000;
const MAX_SCANNED_FILES = 5_000;
const STATE_FILE = "refresh-state.json";
const LOCK_DIR = "refresh.lock";

export interface QmdCollectionSpec {
  name: string;
  path: string;
  mask: string;
}

export interface QmdCollectionCheck {
  name: string;
  expected: string;
  /** Path qmd reports for the collection; null when missing or unknown. */
  actual: string | null;
  /** true = points at `expected`; false = missing or elsewhere; null = could not check. */
  ok: boolean | null;
  detail?: string;
}

export interface QmdRefreshState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  lastReason?: string;
  lastDurationMs?: number;
  /** Content hashes qmd reported as still needing vectors after the last run. */
  pendingEmbeddings?: number | null;
  /** Newest memory-file mtime (ms) covered by the last successful refresh. */
  indexedThroughMtimeMs?: number;
  /**
   * Path, size and mtime of every memory file the last successful refresh
   * covered, hashed: a deleted or renamed file changes it without leaving a
   * newer mtime behind.
   */
  indexedFingerprint?: string;
  collections?: QmdCollectionCheck[];
  collectionsCheckedAt?: string;
  repairs?: Array<{ at: string; name: string; from: string | null; to: string }>;
}

export interface QmdRefreshResult {
  ran: boolean;
  skipped?: "throttled" | "unchanged" | "locked" | "stopped";
  ok?: boolean;
  error?: string;
  pendingEmbeddings?: number | null;
}

/** "30s" / "5m" / "1h" / "250ms" / number (ms) → ms; undefined when unparseable. */
export function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string") return undefined;
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  switch ((m[2] ?? "ms").toLowerCase()) {
    case "h": return n * 3_600_000;
    case "m": return n * 60_000;
    case "s": return n * 1000;
    default: return n;
  }
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export class QmdManager {
  private command: string;
  private searchMode: string;
  private maxResults: number;
  private timeoutMs: number;
  private pluginRoot: string;
  private qmdHome: string;
  private extraPaths: string[];
  private initialized = false;
  private refreshIntervalMs: number;
  private debounceMs: number;
  private embedTimeoutMs: number;
  private inFlight: Promise<QmdRefreshResult> | null = null;
  private rerunRequested = false;
  private lastAttemptMs = 0;
  private stopped = false;
  private autoStarted = false;
  private watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private deferredTimer: NodeJS.Timeout | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  /** When this process took the refresh lock (ms), or null while it holds none. */
  private lockStartedMs: number | null = null;

  constructor(pluginRoot: string, config: AgentConfig) {
    this.pluginRoot = pluginRoot;
    this.command = config.memory.qmd?.command ?? DEFAULT_COMMAND;
    this.searchMode = config.memory.qmd?.searchMode ?? DEFAULT_SEARCH_MODE;
    this.maxResults = config.memory.qmd?.limits?.maxResults ?? DEFAULT_MAX_RESULTS;
    this.timeoutMs = config.memory.qmd?.limits?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const update = config.memory.qmd?.update;
    this.refreshIntervalMs = Math.max(
      MIN_REFRESH_INTERVAL_MS,
      parseDurationMs(update?.interval) ?? DEFAULT_REFRESH_INTERVAL_MS
    );
    this.debounceMs = parseDurationMs(update?.debounceMs) ?? DEFAULT_DEBOUNCE_MS;
    this.embedTimeoutMs = parseDurationMs(update?.embedTimeoutMs) ?? DEFAULT_EMBED_TIMEOUT_MS;
    this.extraPaths = (config.memory.extraPaths || []).map((p) => {
      if (p.startsWith("~/")) return path.join(process.env.HOME || "", p.slice(2));
      return path.resolve(p);
    });

    // QMD home directory (isolated per agent, like OpenClaw)
    this.qmdHome = path.join(pluginRoot, ".qmd");
  }

  /**
   * Check if qmd binary is available.
   */
  static isAvailable(command: string = DEFAULT_COMMAND): boolean {
    try {
      const result = spawnSync(command, ["--version"], {
        timeout: 5000,
        stdio: "pipe",
      });
      return result.status === 0;
    } catch {
      return false;
    }
  }

  /** Read the persisted refresh state of a workspace (doctor / status). */
  static readState(workspace: string): QmdRefreshState {
    try {
      return JSON.parse(fs.readFileSync(path.join(workspace, ".qmd", STATE_FILE), "utf-8"));
    } catch {
      return {};
    }
  }

  /** Collections this agent's memory needs, with the paths they must point at. */
  desiredCollections(): QmdCollectionSpec[] {
    const specs: QmdCollectionSpec[] = [];
    const memoryDir = path.join(this.pluginRoot, "memory");
    if (fs.existsSync(memoryDir)) specs.push({ name: "memory", path: memoryDir, mask: "**/*.md" });
    if (fs.existsSync(path.join(this.pluginRoot, "MEMORY.md"))) {
      specs.push({ name: "root-memory", path: this.pluginRoot, mask: "MEMORY.md" });
    }
    // Extra collections (e.g., whatsapp logs). Only .md — not the .jsonl
    // duplicates claude-whatsapp writes next to them.
    for (const extraPath of this.extraPaths) {
      if (!fs.existsSync(extraPath)) continue;
      specs.push({ name: `extra-${path.basename(extraPath)}`, path: extraPath, mask: "**/*.md" });
    }
    return specs;
  }

  /**
   * Where qmd says a collection points. "unreadable" = qmd answered but not in
   * a shape we know (e.g. a version without `collection show`); "unavailable"
   * = qmd did not answer (timeout, busy, spawn error) — nothing is changed then.
   */
  private lookupCollection(
    name: string
  ): { kind: "path"; path: string } | { kind: "missing" } | { kind: "unreadable" } | { kind: "unavailable" } {
    let out = "";
    try {
      out = this.runQmd(["collection", "show", name], { timeout: COLLECTION_TIMEOUT_MS, withStderr: true });
    } catch {
      return { kind: "unavailable" };
    }
    const m = out.match(/^\s*Path:\s*(.+?)\s*$/m);
    if (m) return { kind: "path", path: m[1] };
    if (/not found/i.test(out)) return { kind: "missing" };
    return { kind: "unreadable" };
  }

  /** Where qmd says a collection points: string, null (missing) or undefined (could not tell). */
  private collectionPath(name: string): string | null | undefined {
    const found = this.lookupCollection(name);
    return found.kind === "path" ? found.path : found.kind === "missing" ? null : undefined;
  }

  /** Validate the plugin-managed collections without changing anything. */
  checkCollections(): QmdCollectionCheck[] {
    return this.desiredCollections().map((spec) => {
      const expected = realOrResolved(spec.path);
      const actual = this.collectionPath(spec.name);
      if (actual === undefined) {
        return { name: spec.name, expected, actual: null, ok: null, detail: "could not read the collection from qmd" };
      }
      if (actual === null) return { name: spec.name, expected, actual: null, ok: false, detail: "collection missing" };
      const ok = realOrResolved(actual) === expected;
      return { name: spec.name, expected, actual, ok, ...(ok ? {} : { detail: `points at ${actual}` }) };
    });
  }

  /**
   * Make every plugin-managed collection exist and point at this agent's
   * directories; re-register any that points elsewhere. Only the names this
   * manager owns (memory, root-memory, extra-<dir>) are touched.
   */
  ensureCollections(): QmdCollectionCheck[] {
    this.ensureHome();
    const now = new Date().toISOString();
    const repairs: NonNullable<QmdRefreshState["repairs"]> = [];
    const checks = this.desiredCollections().map((spec) => {
      const expected = realOrResolved(spec.path);
      const found = this.lookupCollection(spec.name);
      if (found.kind === "unavailable") {
        // qmd busy or not answering: change nothing now; startup or doctor --fix retries later.
        return { name: spec.name, expected, actual: null, ok: null, detail: "qmd did not answer `collection show`" } as QmdCollectionCheck;
      }
      const actual: string | null = found.kind === "path" ? found.path : null;
      const add = () =>
        this.runQmd(["collection", "add", spec.path, "--name", spec.name, "--mask", spec.mask], {
          timeout: UPDATE_TIMEOUT_MS,
          withStderr: true,
        });
      try {
        if (found.kind === "unreadable") {
          // Cannot inspect (older qmd?) — register; an "already exists" error is fine.
          add();
          return { name: spec.name, expected, actual: null, ok: null, detail: "could not read the collection from qmd" } as QmdCollectionCheck;
        }
        if (actual !== null && realOrResolved(actual) === expected) {
          return { name: spec.name, expected, actual, ok: true } as QmdCollectionCheck;
        }
        if (actual !== null) this.runQmd(["collection", "remove", spec.name], { timeout: COLLECTION_TIMEOUT_MS, withStderr: true });
        add();
        const after = this.collectionPath(spec.name);
        const ok = typeof after === "string" ? realOrResolved(after) === expected : after === undefined ? null : false;
        if (actual !== null && ok) repairs.push({ at: now, name: spec.name, from: actual, to: spec.path });
        return {
          name: spec.name,
          expected,
          actual: typeof after === "string" ? after : null,
          ok,
          ...(ok ? {} : { detail: actual === null ? "could not create the collection" : `still points at ${after ?? actual}` }),
        } as QmdCollectionCheck;
      } catch (err) {
        return { name: spec.name, expected, actual, ok: null, detail: `qmd error: ${err instanceof Error ? err.message : String(err)}` } as QmdCollectionCheck;
      }
    });
    this.writeState((s) => ({
      ...s,
      collections: checks,
      collectionsCheckedAt: now,
      ...(repairs.length > 0 ? { repairs: [...(s.repairs ?? []), ...repairs].slice(-20) } : {}),
    }));
    return checks;
  }

  /**
   * Initialize QMD: create directories and make sure the collections point
   * at this agent's memory. Indexing/embedding is left to refresh() so the
   * MCP server is not blocked at startup.
   */
  initialize(): void {
    if (this.initialized) return;
    this.ensureHome();
    try {
      this.ensureCollections();
    } catch {
      // Collection problems surface through /agent:doctor; search still works on what exists.
    }
    this.initialized = true;
  }

  private ensureHome(): void {
    fs.mkdirSync(path.join(this.qmdHome, "xdg-config"), { recursive: true });
    fs.mkdirSync(path.join(this.qmdHome, "xdg-cache"), { recursive: true });
  }

  private qmdEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      XDG_CONFIG_HOME: path.join(this.qmdHome, "xdg-config"),
      XDG_CACHE_HOME: path.join(this.qmdHome, "xdg-cache"),
    };
  }

  /**
   * Run a qmd command with proper environment.
   */
  private runQmd(
    args: string[],
    options?: { timeout?: number; input?: string; withStderr?: boolean }
  ): string {
    const result = spawnSync(this.command, args, {
      env: this.qmdEnv(),
      timeout: options?.timeout ?? this.timeoutMs,
      input: options?.input,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8",
    });

    if (result.error) {
      throw new Error(`QMD error: ${result.error.message}`);
    }

    return (result.stdout ?? "") + (options?.withStderr ? `\n${result.stderr ?? ""}` : "");
  }

  /** Async qmd call for long work (update/embed): never blocks the event loop. */
  private runQmdAsync(
    args: string[],
    timeoutMs: number
  ): Promise<{ code: number | null; output: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      let output = "";
      let timedOut = false;
      let child: ReturnType<typeof spawn>;
      // Own process group (POSIX) so a timeout also stops whatever a qmd
      // wrapper script started, not just the wrapper.
      const group = process.platform !== "win32";
      try {
        child = spawn(this.command, args, { env: this.qmdEnv(), stdio: ["ignore", "pipe", "pipe"], detached: group });
      } catch (err) {
        resolve({ code: null, output: err instanceof Error ? err.message : String(err), timedOut: false });
        return;
      }
      if (group && child.pid) this.recordLockChild(child.pid);
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let escalate: NodeJS.Timeout | null = null;
      const finish = (code: number | null, extra = "") => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (escalate) clearTimeout(escalate);
        resolve({ code, output: extra ? `${output}\n${extra}` : output, timedOut });
      };
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString("utf-8")).slice(-20_000);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      // On timeout: SIGTERM, then SIGKILL, then give up waiting — a child
      // that ignores signals must never keep the refresh (and its lock) open.
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (group && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          try {
            child.kill(signal);
          } catch {}
        }
      };
      timer = setTimeout(() => {
        timedOut = true;
        kill("SIGTERM");
        escalate = setTimeout(() => {
          kill("SIGKILL");
          escalate = setTimeout(() => finish(null, "qmd did not exit after SIGKILL"), 5_000);
          escalate.unref?.();
        }, 10_000);
        escalate.unref?.();
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => finish(null, err.message));
      child.on("close", (code) => finish(code));
    });
  }

  private statePath(): string {
    return path.join(this.qmdHome, STATE_FILE);
  }

  private writeState(mutate: (s: QmdRefreshState) => QmdRefreshState): void {
    try {
      this.ensureHome();
      const next = mutate(QmdManager.readState(this.pluginRoot));
      const tmp = `${this.statePath()}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
      fs.renameSync(tmp, this.statePath());
    } catch {
      // State is advisory (throttle + doctor); never fail a refresh over it.
    }
  }

  /** Newest mtime among the files the collections index (bounded scan). */
  newestMemoryMtimeMs(): number {
    return this.memorySnapshot().newest;
  }

  /**
   * The files the collections index (bounded scan): their newest mtime, and a
   * fingerprint of every path, size and mtime. The fingerprint is what tells
   * a refresh that memory changed: deleting or renaming a file leaves no
   * newer mtime behind, yet qmd still holds the old document until `update`.
   */
  memorySnapshot(): { newest: number; fingerprint: string } {
    let newest = 0;
    let seen = 0;
    const files: string[] = [];
    const note = (full: string) => {
      try {
        const st = fs.statSync(full);
        newest = Math.max(newest, st.mtimeMs);
        files.push(`${full}\0${st.size}\0${st.mtimeMs}`);
      } catch {}
    };
    const visit = (dir: string, depth: number) => {
      if (seen > MAX_SCANNED_FILES || depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".md")) {
          seen++;
          note(full);
        }
      }
    };
    for (const spec of this.desiredCollections()) {
      if (spec.mask === "MEMORY.md") note(path.join(spec.path, "MEMORY.md"));
      else visit(spec.path, 0);
    }
    const fingerprint = crypto.createHash("sha256").update(files.sort().join("\n")).digest("hex");
    return { newest, fingerprint };
  }

  /** Cross-process lock so two sessions on one workspace never index at once. */
  private acquireLock(): boolean {
    const lock = path.join(this.qmdHome, LOCK_DIR);
    const maxAge = this.embedTimeoutMs + UPDATE_TIMEOUT_MS + 60_000;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(lock);
        this.lockStartedMs = Date.now();
        try {
          fs.writeFileSync(path.join(lock, "owner"), `${process.pid} ${this.lockStartedMs}\n`);
        } catch {}
        return true;
      } catch {
        let stale = false;
        try {
          // "<server pid> <started ms> [<qmd process group>]": the lock is in
          // use while its server runs, or while the qmd run it started does —
          // a server that exits mid-run (its session closed) leaves that run
          // going, and starting a second one next to it would have two
          // indexers writing qmd's database at once.
          const [pid, started, group] = fs.readFileSync(path.join(lock, "owner"), "utf-8").trim().split(/\s+/).map(Number);
          const exists = (target: number) => {
            try {
              process.kill(target, 0);
              return true;
            } catch (err) {
              return (err as NodeJS.ErrnoException).code === "EPERM";
            }
          };
          const alive = exists(pid) || (Number.isInteger(group) && group > 1 && exists(-group));
          stale = !alive || !Number.isFinite(started) || Date.now() - started > maxAge;
        } catch {
          try {
            stale = Date.now() - fs.statSync(lock).mtimeMs > maxAge;
          } catch {
            stale = true;
          }
        }
        if (!stale) return false;
        try {
          fs.rmSync(lock, { recursive: true, force: true });
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  /** Whether the refresh lock on disk is still the one this process took. */
  private ownsLock(): boolean {
    if (this.lockStartedMs === null) return false;
    try {
      const [pid, started] = fs.readFileSync(path.join(this.qmdHome, LOCK_DIR, "owner"), "utf-8").trim().split(/\s+/).map(Number);
      return pid === process.pid && started === this.lockStartedMs;
    } catch {
      return true; // no readable owner: nobody has taken it over (they would have written one)
    }
  }

  /** Note the qmd process group now running in the refresh lock (see acquireLock). */
  private recordLockChild(group: number): void {
    if (!this.ownsLock()) return;
    try {
      fs.writeFileSync(path.join(this.qmdHome, LOCK_DIR, "owner"), `${process.pid} ${this.lockStartedMs} ${group}\n`);
    } catch {}
  }

  /** Remove the refresh lock — only if it is still ours (another server may have taken over a stale one). */
  private releaseLock(): void {
    const ours = this.ownsLock();
    this.lockStartedMs = null;
    if (!ours) return;
    try {
      fs.rmSync(path.join(this.qmdHome, LOCK_DIR), { recursive: true, force: true });
    } catch {}
  }

  /**
   * Re-index (`qmd update`) and embed (`qmd embed`) when memory changed.
   * Throttled to one run per `memory.qmd.update.interval` (default 5m): a
   * request inside the window is deferred to its end, concurrent requests
   * share one run, and unchanged memory is skipped unless `force`.
   */
  refresh(opts: { force?: boolean; reason?: string } = {}): Promise<QmdRefreshResult> {
    if (this.stopped) return Promise.resolve({ ran: false, skipped: "stopped" });
    if (this.inFlight) {
      this.rerunRequested = true;
      return this.inFlight;
    }
    const state = QmdManager.readState(this.pluginRoot);
    const lastAttempt = Math.max(this.lastAttemptMs, Date.parse(state.lastAttemptAt ?? "") || 0);
    const elapsed = Date.now() - lastAttempt;
    if (!opts.force && elapsed < this.refreshIntervalMs) {
      this.scheduleDeferred(this.refreshIntervalMs - elapsed);
      return Promise.resolve({ ran: false, skipped: "throttled" });
    }
    const { newest, fingerprint } = this.memorySnapshot();
    const pending = typeof state.pendingEmbeddings === "number" && state.pendingEmbeddings > 0;
    const failed = !!state.lastError;
    const covered = state.indexedFingerprint === fingerprint;
    if (!opts.force && state.lastSuccessAt && covered && !pending && !failed) {
      return Promise.resolve({ ran: false, skipped: "unchanged" });
    }
    if (!this.acquireLock()) return Promise.resolve({ ran: false, skipped: "locked" });

    this.lastAttemptMs = Date.now();
    const run = (async (): Promise<QmdRefreshResult> => {
      const started = Date.now();
      const startedIso = new Date(started).toISOString();
      this.writeState((s) => ({ ...s, lastAttemptAt: startedIso, lastReason: opts.reason ?? "manual" }));
      let result: QmdRefreshResult;
      try {
        const update = await this.runQmdAsync(["update"], UPDATE_TIMEOUT_MS);
        let pendingAfter: number | null = Number(update.output.match(/\((\d+) unique hashes need vectors\)/)?.[1] ?? 0);
        let error: string | null = null;
        if (update.code !== 0) {
          error = update.timedOut ? "qmd update timed out" : `qmd update failed (exit ${update.code})`;
        } else {
          const embed = await this.runQmdAsync(["embed"], this.embedTimeoutMs);
          if (embed.code === 0) pendingAfter = 0;
          else error = embed.timedOut ? `qmd embed timed out after ${Math.round(this.embedTimeoutMs / 1000)}s` : `qmd embed failed (exit ${embed.code})`;
        }
        const finished = new Date().toISOString();
        this.writeState((s) => ({
          ...s,
          lastAttemptAt: startedIso,
          lastDurationMs: Date.now() - started,
          lastError: error,
          pendingEmbeddings: pendingAfter,
          ...(error ? {} : { lastSuccessAt: finished, indexedThroughMtimeMs: newest, indexedFingerprint: fingerprint }),
        }));
        result = { ran: true, ok: !error, ...(error ? { error } : {}), pendingEmbeddings: pendingAfter };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.writeState((s) => ({ ...s, lastError: error, lastDurationMs: Date.now() - started }));
        result = { ran: true, ok: false, error };
      } finally {
        this.releaseLock();
      }
      return result;
    })();
    this.inFlight = run;
    run.finally(() => {
      this.inFlight = null;
      if (this.rerunRequested && !this.stopped) {
        this.rerunRequested = false;
        this.scheduleDeferred(this.refreshIntervalMs);
      }
    });
    return run;
  }

  private scheduleDeferred(delayMs: number): void {
    if (this.stopped || !this.autoStarted || this.deferredTimer) return;
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = null;
      void this.refresh({ reason: "deferred" });
    }, Math.max(1000, delayMs));
    this.deferredTimer.unref?.();
  }

  /**
   * Keep the index fresh while the MCP server runs: refresh shortly after
   * startup, after memory files change (debounced) and on a periodic check
   * (which is a cheap no-op when nothing changed).
   */
  startAutoRefresh(opts: { startupDelayMs?: number } = {}): void {
    if (this.autoStarted || this.stopped) return;
    this.autoStarted = true;
    const onChange = (_event: string, filename: string | Buffer | null) => {
      const name = typeof filename === "string" ? filename : filename?.toString();
      if (name && !name.endsWith(".md")) return;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        void this.refresh({ reason: "memory-changed" });
      }, this.debounceMs);
      this.debounceTimer.unref?.();
    };
    for (const spec of this.desiredCollections()) {
      try {
        this.watchers.push(
          fs.watch(spec.path, { persistent: false, recursive: spec.mask !== "MEMORY.md" && spec.name !== "memory" }, onChange)
        );
      } catch {
        // Watcher unavailable (NFS, limits) — the periodic check still covers it.
      }
    }
    this.periodicTimer = setInterval(() => void this.refresh({ reason: "periodic" }), this.refreshIntervalMs);
    this.periodicTimer.unref?.();
    const startup = setTimeout(() => void this.refresh({ reason: "startup" }), opts.startupDelayMs ?? 3000);
    startup.unref?.();
  }

  stopAutoRefresh(): void {
    this.stopped = true;
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {}
    }
    this.watchers = [];
    for (const t of [this.debounceTimer, this.deferredTimer]) if (t) clearTimeout(t);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.debounceTimer = this.deferredTimer = this.periodicTimer = null;
  }


  /** The qmd search command in use (`search`, `vsearch` or `query`). */
  get mode(): string {
    return this.searchMode;
  }

  /**
   * Search memory using QMD.
   *
   * qmd 2.x is called as `qmd <mode> --json -n <limit> -- <query>`. `-n` is
   * its result cap (there is no `--limit`: that flag was ignored and its
   * value became the first word of the query, e.g. "6 what did we decide",
   * which makes BM25 `search` return nothing), and `--` keeps a query that
   * starts with "-" from being read as an option.
   */
  search(query: string, maxResults?: number): SearchResult[] {
    if (!this.initialized) {
      this.initialize();
    }

    const limit = maxResults ?? this.maxResults;

    try {
      const output = this.runQmd(
        [this.searchMode, "--json", "-n", String(limit), "--", query],
        { timeout: this.timeoutMs }
      );

      if (!output.trim()) return [];

      // QMD returns JSON array of results
      const raw = JSON.parse(output);
      if (!Array.isArray(raw)) return [];

      const specs = this.desiredCollections();
      const renamed = new Map<string, Map<string, string[]>>();
      const results: SearchResult[] = [];
      for (const item of raw as any[]) {
        const location = parseQmdHit(item);
        const target = this.hitTarget(item, specs, renamed);
        // Codex P1 5b: when QMD returns an absolute path under one of
        // our configured extraPaths, normalize it to `extra:<root>/<rel>`
        // so deriveProvenance can attribute it to the right channel.
        // Falling through to `path.relative(pluginRoot, ...)` produces
        // a `../...` path that always derives as legacy and dropped
        // channel attribution for QMD-routed hits. A hit that cannot be
        // placed inside the workspace or an extraPath (unknown collection,
        // path outside both) is dropped: with its text it would otherwise
        // reach the scope filter as `legacy_unprovenanced`, which enforce
        // mode lets through.
        if (!target) continue;
        const filePath = target.logical;
        let snippet = location.snippet;
        if (!snippet.trim() && target.file) {
          // A hit without text (an output shape we do not know) still gets the
          // lines it points at — only from the workspace or a configured extraPath.
          snippet = readLines(target.file, location.startLine, location.endLine);
        }
        if (snippet.length > MAX_SNIPPET_CHARS) {
          snippet = snippet.slice(0, MAX_SNIPPET_CHARS - 3) + "...";
        }
        const { startLine, endLine } = location;
        const score = typeof item.score === "number" ? item.score : typeof item.similarity === "number" ? item.similarity : 0.5;

        // Phase 2 — passive provenance metadata. QMD doesn't know
        // about the chunks table, so we derive from the resolved
        // file path. Channel attribution comes from path-pattern
        // (extra:<channel>/...). No enforcement happens here.
        const provenance = deriveProvenance(filePath);
        const scopeToken = issueScopeToken(provenance);

        results.push({
          path: filePath,
          startLine,
          endLine,
          snippet,
          score,
          citation: `${filePath}#L${startLine}-L${endLine}`,
          provenance,
          scopeToken,
        });
      }
      return results;
    } catch (err) {
      // QMD failed — return empty (caller should fall back to builtin)
      return [];
    }
  }

  /**
   * Where a hit lives: `logical` is the path the rest of the plugin uses
   * (`memory/…`, `MEMORY.md`, `extra:<dir>/…`) and decides scope provenance;
   * `file` is the file on disk when it exists. Null when the hit cannot be
   * placed inside the workspace or a configured extraPath.
   *
   * Older qmd printed an absolute `path`; qmd 2.x prints
   * `file: "qmd://<collection>/<path inside the collection>"`, where the
   * collection is one this manager registered (memory, root-memory,
   * extra-<dir>). qmd also rewrites file names (see qmdHandelize), so a name
   * that does not exist as printed is looked up among the collection's files.
   * A known collection keeps its logical prefix even when the file is not
   * found (renamed since indexing, ambiguous, beyond the scan limit), so a
   * channel log never loses its channel attribution.
   */
  private hitTarget(
    item: any,
    specs: QmdCollectionSpec[],
    renamed: Map<string, Map<string, string[]>>
  ): { logical: string; file: string | null } | null {
    const direct = typeof item?.path === "string" && item.path ? item.path : null;
    const shown = typeof item?.file === "string" && item.file ? item.file : null;
    const raw = direct ?? shown;
    if (!raw) return null;
    const placed = (abs: string, exists: boolean, logical = this.toLogicalPath(abs)) => {
      if (logical.startsWith("..") || path.isAbsolute(logical)) return null;
      return { logical, file: exists ? abs : null };
    };
    const uri = raw.match(/^qmd:\/\/([^/]+)\/(.+)$/);
    if (!uri) {
      // Absolute (older qmd), or "./<path>" from `--full-path` relative to qmd's
      // working directory (ours). Anything else cannot be placed.
      const abs = path.isAbsolute(raw) ? raw : raw.startsWith("./") || raw.startsWith("../") ? path.resolve(raw) : null;
      return abs ? placed(path.resolve(abs), fs.existsSync(abs)) : null;
    }
    const name = uri[1];
    const rel = uri[2];
    const spec = specs.find((s) => s.name === name) ?? specs.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!spec) return null;
    const base = path.resolve(spec.path);
    const inside = (p: string) => p === base || p.startsWith(base + path.sep);
    const shownPath = path.resolve(base, rel);
    if (!inside(shownPath)) return null;
    // The logical path follows the collection, exactly like the builtin index:
    // extra-<dir> → `extra:<dir>/<rel>`, memory/root-memory → workspace-relative.
    const logicalIn = (abs: string) =>
      spec.name.startsWith("extra-")
        ? `extra:${path.basename(base)}/${path.relative(base, abs).split(path.sep).join("/")}`
        : path.relative(this.pluginRoot, abs);
    const candidates = [rel];
    try {
      const decoded = decodeURIComponent(rel);
      if (decoded !== rel) candidates.push(decoded);
    } catch {}
    for (const candidate of candidates) {
      const p = path.resolve(base, candidate);
      if (inside(p) && fs.existsSync(p)) return placed(p, true, logicalIn(p));
    }
    let index = renamed.get(spec.name);
    if (!index) {
      index = this.renamedIndex(spec);
      renamed.set(spec.name, index);
    }
    const matches = index.get(rel) ?? [];
    if (matches.length === 1) {
      const p = path.join(base, matches[0]);
      return placed(p, true, logicalIn(p));
    }
    return placed(shownPath, false, logicalIn(shownPath));
  }

  /** Collection files keyed by the name qmd shows for them (bounded scan). */
  private renamedIndex(spec: QmdCollectionSpec): Map<string, string[]> {
    const index = new Map<string, string[]>();
    const add = (rel: string) => {
      const key = qmdHandelize(rel);
      if (!key) return;
      index.set(key, [...(index.get(key) ?? []), rel]);
    };
    if (!spec.mask.includes("*")) {
      if (fs.existsSync(path.join(spec.path, spec.mask))) add(spec.mask);
      return index;
    }
    let seen = 0;
    const visit = (dir: string, prefix: string, depth: number) => {
      if (seen > MAX_SCANNED_FILES || depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(path.join(dir, entry.name), rel, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".md")) {
          seen++;
          add(rel);
        }
      }
    };
    visit(spec.path, "", 0);
    return index;
  }

  /**
   * Map an absolute filesystem path returned by QMD back to the
   * logical path used everywhere else (the same shape `MemoryDB`
   * stores in `chunks.path`):
   *   - Under `pluginRoot` → workspace-relative (e.g. `memory/x.md`)
   *   - Under one of `extraPaths` → `extra:<basename>/<relative>`
   *   - Anything else → fall back to plugin-relative
   *
   * Codex P1 5b: previously this used `path.relative(pluginRoot, …)`
   * unconditionally, producing `../…` for paths that lived outside
   * the workspace and stripping channel attribution from QMD hits.
   */
  private toLogicalPath(absPath: string): string {
    const resolved = path.resolve(absPath);
    const inWorkspace = path.relative(this.pluginRoot, resolved);
    // Try every configured extraPath first — also one that lives inside the
    // workspace, so its files keep their `extra:` (channel) attribution the
    // same way the builtin index records them; longest root-prefix wins so
    // nested roots resolve to the most specific one.
    let best: { prefixLen: number; logical: string } | null = null;
    for (const root of this.extraPaths) {
      const realRoot = path.resolve(root);
      if (
        resolved === realRoot ||
        resolved.startsWith(realRoot + path.sep)
      ) {
        const rel = path.relative(realRoot, resolved);
        const logical = `extra:${path.basename(realRoot)}${rel ? "/" + rel : ""}`;
        if (!best || realRoot.length > best.prefixLen) {
          best = { prefixLen: realRoot.length, logical };
        }
      }
    }
    if (best) return best.logical;
    // Workspace-relative otherwise; a path that climbs out comes back as
    // `../…` (or absolute) and callers treat it as outside.
    return inWorkspace || resolved;
  }
}

/** qmd 2.x snippet header: `@@ -<first line>,<line count> @@ (<n> before, <m> after)`. */
const QMD_SNIPPET_HEADER = /^@@ -(\d+)(?:,(\d+))? @@[^\n]*(?:\r?\n|$)/;

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Text and line range of one qmd hit. qmd 2.x (`--json`) returns
 * `{file, line, snippet}`, the snippet starting with a diff-style header that
 * gives the first line and how many lines the excerpt covers; older builds
 * returned `{path, content|text, start_line, end_line}`. Both are read — the
 * plugin only knew the old field names, so every 2.x hit came back with an
 * empty snippet and `#L1-L1`.
 */
export function parseQmdHit(item: any): { startLine: number; endLine: number; snippet: string } {
  let snippet = String(item?.snippet ?? item?.content ?? item?.text ?? "");
  const header = snippet.match(QMD_SNIPPET_HEADER);
  let startLine: number | undefined;
  let endLine: number | undefined;
  if (header) {
    snippet = snippet.slice(header[0].length);
    startLine = Math.max(1, Number(header[1]));
    const count = header[2] === undefined ? 1 : Math.max(1, Number(header[2]));
    endLine = startLine + count - 1;
  } else {
    startLine = positiveInt(item?.start_line) ?? positiveInt(item?.startLine) ?? positiveInt(item?.line) ?? 1;
    endLine = positiveInt(item?.end_line) ?? positiveInt(item?.endLine) ?? startLine;
    if (endLine < startLine) endLine = startLine;
  }
  return { startLine, endLine, snippet: snippet.replace(/\s+$/, "") };
}

/**
 * The path qmd 2.x shows for a file, relative to its collection: a port of
 * `handelize` in qmd's store.js. Per segment, emoji and other symbols become
 * their hex code points ("🏠" → "1f3e0"), runs of anything but letters,
 * digits and "$" become "-" (combining accents included), leading/trailing
 * dashes go, and the extension is kept; "___" separates folders. Case and
 * accented letters are kept. "" when nothing is left.
 */
export function qmdHandelize(rel: string): string {
  const emojiToHex = (segment: string) =>
    segment.replace(/(?:\p{So}\p{Mn}?|\p{Sk})+/gu, (run) =>
      [...run]
        .filter((c) => /\p{So}|\p{Sk}/u.test(c))
        .map((c) => c.codePointAt(0)!.toString(16))
        .join("-")
    );
  const clean = (text: string) => text.replace(/[^\p{L}\p{N}$]+/gu, "-").replace(/^-+|-+$/g, "");
  return rel
    .replace(/___/g, "/")
    .split("/")
    .map((segment, idx, all) => {
      segment = emojiToHex(segment);
      if (idx < all.length - 1) return clean(segment);
      const ext = segment.match(/(\.[a-z0-9]+)$/i)?.[1] ?? "";
      return clean(ext ? segment.slice(0, -ext.length) : segment) + ext;
    })
    .filter(Boolean)
    .join("/");
}

/** Lines [from, to] of a file, at most MAX_SNIPPET_CHARS; "" on any error. */
function readLines(file: string, from: number, to: number): string {
  try {
    const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
    return lines.slice(Math.max(0, from - 1), Math.max(from, to)).join("\n").slice(0, MAX_SNIPPET_CHARS).replace(/\s+$/, "");
  } catch {
    return "";
  }
}
