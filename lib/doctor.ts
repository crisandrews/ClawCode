/**
 * Doctor — diagnostic checks for a ClawCode agent workspace.
 *
 * Each check is a small function that inspects one aspect of the workspace
 * and returns a DiagnosticCheck result (status + message + optional hint).
 * The runDoctor() function runs them all and returns a DiagnosticReport.
 *
 * Fixes are separated into runDoctorFix() — only safe, idempotent repairs
 * that can be applied without human judgment. Risky or ambiguous fixes
 * (malformed config, missing identity) are left as advisories.
 */

import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import { loadConfig, collectScopeConfigWarnings } from "./config.ts";
import { MemoryDB } from "./memory-db.ts";
import { QmdManager } from "./qmd-manager.ts";
import { runScopeAudit } from "./scope-audit.ts";
import { detectScopeRuntime } from "./scope/runtime.ts";
import { detectChannels, type ChannelName } from "./channel-detector.ts";
import {
  execGateConfigForChannel,
  DEFAULT_DENYLIST_TOOLS,
  DEFAULT_ALLOWLIST_TOOLS,
} from "./scope/exec-gate.ts";
import {
  trustFilePath,
  isOwnerTrusted,
  legacyGlobalTrustExists,
  trustDirBase,
} from "./scope/trust.ts";
import {
  COMPUTER_DEFAULTS,
  cdpEndpointFromArgs,
  computerPaths,
  findMcpRegistration,
  launchdJobState,
  plistCdpPort,
  probeCdp,
  readPeekabooVersion,
  readPlistXml,
  tildify,
  type CdpProbe,
  type ComputerConfig,
  type LaunchdJobState,
  type PeekabooProbe,
} from "./computer.ts";

export type CheckStatus = "ok" | "warn" | "error" | "info" | "off";

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: CheckStatus;
  message: string;
  hint?: string;
}

export interface DiagnosticReport {
  workspace: string;
  ranAt: string;
  checks: DiagnosticCheck[];
  summary: {
    ok: number;
    warn: number;
    error: number;
    info: number;
    off: number;
  };
}

export interface FixResult {
  id: string;
  applied: boolean;
  message: string;
}

export interface FixReport {
  workspace: string;
  ranAt: string;
  fixes: FixResult[];
  postCheck: DiagnosticReport;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

export function checkConfig(workspace: string): DiagnosticCheck {
  const configPath = path.join(workspace, "agent-config.json");
  if (!fs.existsSync(configPath)) {
    return {
      id: "config",
      label: "Config",
      status: "info",
      message: "agent-config.json not found — using defaults",
      hint: "Run /agent:settings to customize",
    };
  }
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    JSON.parse(raw);
    return {
      id: "config",
      label: "Config",
      status: "ok",
      message: "agent-config.json valid",
    };
  } catch (err) {
    return {
      id: "config",
      label: "Config",
      status: "error",
      message: `agent-config.json is malformed: ${err instanceof Error ? err.message : String(err)}`,
      hint: "Fix the JSON manually or delete and run /agent:settings",
    };
  }
}

const IDENTITY_FILES = ["SOUL.md", "IDENTITY.md", "USER.md"] as const;

export function checkIdentity(workspace: string): DiagnosticCheck {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const f of IDENTITY_FILES) {
    const p = path.join(workspace, f);
    if (!fs.existsSync(p)) {
      missing.push(f);
      continue;
    }
    try {
      const content = fs.readFileSync(p, "utf-8").trim();
      if (!content) empty.push(f);
    } catch {
      missing.push(f);
    }
  }
  if (missing.length > 0) {
    return {
      id: "identity",
      label: "Identity",
      status: "error",
      message: `Missing: ${missing.join(", ")}`,
      hint: "Run /agent:create for a fresh agent or /agent:import to bring an existing one",
    };
  }
  if (empty.length > 0) {
    return {
      id: "identity",
      label: "Identity",
      status: "warn",
      message: `Empty: ${empty.join(", ")}`,
      hint: "Fill in your personality before the agent feels generic",
    };
  }
  return {
    id: "identity",
    label: "Identity",
    status: "ok",
    message: "SOUL, IDENTITY, USER all present",
  };
}

export function checkMemoryDir(workspace: string): DiagnosticCheck {
  const memoryDir = path.join(workspace, "memory");
  if (!fs.existsSync(memoryDir)) {
    return {
      id: "memory-dir",
      label: "Memory dir",
      status: "warn",
      message: "memory/ does not exist",
      hint: "Run /agent:doctor --fix or create manually",
    };
  }
  try {
    // Writable test
    const testFile = path.join(memoryDir, `.doctor-write-test-${Date.now()}`);
    fs.writeFileSync(testFile, "x");
    fs.unlinkSync(testFile);
  } catch {
    return {
      id: "memory-dir",
      label: "Memory dir",
      status: "error",
      message: "memory/ exists but is not writable",
      hint: "Check permissions: chmod +w memory",
    };
  }

  // Count files + total size
  let files = 0;
  let totalSize = 0;
  try {
    for (const entry of fs.readdirSync(memoryDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        files++;
        try {
          totalSize += fs.statSync(path.join(memoryDir, entry.name)).size;
        } catch {}
      }
    }
  } catch {}

  const kb = (totalSize / 1024).toFixed(1);
  return {
    id: "memory-dir",
    label: "Memory dir",
    status: "ok",
    message: `writable · ${files} md files · ${kb} KB`,
  };
}

/**
 * better-sqlite3 load failures (wrong Node ABI, missing prebuilt binary,
 * wrong CPU architecture, module not installed) are dependency problems.
 * Deleting memory/.memory.sqlite never fixes them — it only throws the
 * index away — so they get their own advice.
 */
const SQLITE_NATIVE_ERROR_RE =
  /NODE_MODULE_VERSION|compiled against a different Node\.js version|Could not locate the bindings file|Cannot find (?:module|package) ['"]?better-sqlite3|better_sqlite3\.node|ERR_DLOPEN_FAILED|Module did not self-register|No native build was found|invalid ELF header|wrong architecture|incompatible architecture|dlopen\(/i;

export function classifySqliteError(message: string): "native-module" | "database" {
  return SQLITE_NATIVE_ERROR_RE.test(message) ? "native-module" : "database";
}

/** Directory the plugin runs from (where its node_modules live). */
export function pluginRootDir(): string {
  return (
    process.env.CLAUDE_PLUGIN_ROOT ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  );
}

export function sqliteFailureHint(message: string, pluginRoot: string = pluginRootDir()): string {
  if (classifySqliteError(message) === "native-module") {
    return (
      `better-sqlite3 cannot load its native binary under Node ${process.version} (ABI ${process.versions.modules}). ` +
      `This is a dependency problem — do NOT delete memory/.memory.sqlite. ` +
      `Reinstall the plugin dependencies with the Node that runs Claude Code: cd "${pluginRoot}" && npm install ` +
      `(if it persists: rm -rf node_modules && npm install). better-sqlite3 13+ ships prebuilt binaries, so no compiler is needed. Then run /mcp.`
    );
  }
  return "The index file looks damaged or unreadable: move memory/.memory.sqlite aside (or delete it) and run /mcp — it is rebuilt from memory/*.md";
}

export function checkSqlite(workspace: string): DiagnosticCheck {
  let db: MemoryDB | null = null;
  try {
    db = new MemoryDB(workspace);
    const stats = db.stats();
    return {
      id: "sqlite",
      label: "SQLite",
      status: "ok",
      message: `integrity OK · ${stats.files} files, ${stats.chunks} chunks indexed`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const native = classifySqliteError(message) === "native-module";
    return {
      id: "sqlite",
      label: "SQLite",
      status: "error",
      message: `${native ? "native module failed to load" : "failed to open"}: ${message.split("\n")[0]}`,
      hint: sqliteFailureHint(message),
    };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function checkQmd(workspace: string): DiagnosticCheck {
  let backend: string = "builtin";
  let qmdCommand: string = "qmd";
  let cfg: ReturnType<typeof loadConfig> | null = null;
  try {
    cfg = loadConfig(workspace);
    backend = cfg.memory.backend;
    qmdCommand = cfg.memory.qmd?.command ?? "qmd";
  } catch {
    // config error already reported by checkConfig
  }

  if (backend !== "qmd") {
    return {
      id: "qmd",
      label: "QMD",
      status: "off",
      message: "not configured (using builtin)",
    };
  }

  if (!QmdManager.isAvailable(qmdCommand)) {
    return {
      id: "qmd",
      label: "QMD",
      status: "error",
      message: `backend=qmd but binary "${qmdCommand}" not found in PATH`,
      hint: "Install with `bun install -g qmd` or set memory.qmd.command",
    };
  }

  // Collections must point at THIS workspace (a collection registered from
  // the plugin directory indexes nothing the agent writes), and the index
  // must have caught up with the memory files.
  const parts = [`binary "${qmdCommand}" available`];
  const problems: string[] = [];
  const hints: string[] = [];
  let checks: ReturnType<QmdManager["checkCollections"]> = [];
  let newest = 0;
  try {
    const mgr = new QmdManager(workspace, cfg!);
    checks = mgr.checkCollections();
    newest = mgr.newestMemoryMtimeMs();
  } catch {}
  const wrong = checks.filter((c) => c.ok === false);
  const memory = checks.find((c) => c.name === "memory");
  if (memory?.ok) parts.push(`collection memory → ${memory.expected}`);
  if (wrong.length > 0) {
    problems.push(
      wrong
        .map((c) => (c.actual ? `collection "${c.name}" points at ${c.actual} (expected ${c.expected})` : `collection "${c.name}" missing`))
        .join("; ")
    );
    hints.push("run /agent:doctor --fix to re-register the collections (or /mcp — startup repairs them)");
  }

  const state = QmdManager.readState(workspace);
  const now = Date.now();
  const successMs = Date.parse(state.lastSuccessAt ?? "");
  const attemptMs = Date.parse(state.lastAttemptAt ?? "");
  if (!Number.isNaN(successMs)) parts.push(`last refresh ${formatAge(now - successMs)} ago`);
  else parts.push("never refreshed by ClawCode");
  if (typeof state.pendingEmbeddings === "number" && state.pendingEmbeddings > 0) {
    parts.push(`${state.pendingEmbeddings} awaiting embeddings`);
  }
  if (state.lastError && (Number.isNaN(successMs) || attemptMs >= successMs)) {
    problems.push(`last refresh failed: ${state.lastError}`);
    hints.push("check `qmd update` / `qmd embed` by hand, or raise memory.qmd.update.embedTimeoutMs");
  }
  const STALE_MS = 6 * 60 * 60 * 1000;
  const behind = newest > 0 && newest > (state.indexedThroughMtimeMs ?? 0);
  if (behind && (Number.isNaN(successMs) || now - successMs > STALE_MS)) {
    problems.push(`memory changed ${formatAge(now - newest)} ago but the index is ${Number.isNaN(successMs) ? "not refreshed yet" : `${formatAge(now - successMs)} old`}`);
    hints.push("the MCP server refreshes QMD automatically while it runs; /agent:doctor --fix forces a refresh now");
  }

  if (problems.length > 0) {
    return {
      id: "qmd",
      label: "QMD",
      status: "warn",
      message: `${parts.join(" · ")} — ${problems.join(" · ")}`,
      hint: [...new Set(hints)].join("; "),
    };
  }
  return {
    id: "qmd",
    label: "QMD",
    status: "ok",
    message: parts.join(" · "),
  };
}

export function checkBootstrap(workspace: string): DiagnosticCheck {
  const bootstrapPath = path.join(workspace, "BOOTSTRAP.md");
  if (!fs.existsSync(bootstrapPath)) {
    return {
      id: "bootstrap",
      label: "Bootstrap",
      status: "ok",
      message: "complete",
    };
  }
  // BOOTSTRAP.md exists — is the agent already set up?
  const identityPath = path.join(workspace, "IDENTITY.md");
  let identityFilled = false;
  try {
    const content = fs.readFileSync(identityPath, "utf-8");
    // Heuristic: filled identity has a Name that's not the placeholder
    identityFilled =
      !!content.match(/\*\*Name:\*\*\s*([^\s<][^\n]+)/) &&
      !content.includes("Replace this with");
  } catch {}

  if (identityFilled) {
    return {
      id: "bootstrap",
      label: "Bootstrap",
      status: "warn",
      message: "BOOTSTRAP.md still present despite identity being filled",
      hint: "Run /agent:doctor --fix to clean it up",
    };
  }

  return {
    id: "bootstrap",
    label: "Bootstrap",
    status: "info",
    message: "BOOTSTRAP.md present — first-run ritual pending",
    hint: "Chat with the agent to complete bootstrap",
  };
}

/** Ping the HTTP bridge if config says it's enabled. */
export async function checkHttpBridge(
  workspace: string
): Promise<DiagnosticCheck> {
  let enabled = false;
  let port = 18790;
  let host = "127.0.0.1";
  try {
    const cfg = loadConfig(workspace);
    enabled = cfg.http?.enabled ?? false;
    port = cfg.http?.port ?? 18790;
    host = cfg.http?.host ?? "127.0.0.1";
  } catch {}

  if (!enabled) {
    return {
      id: "http",
      label: "HTTP bridge",
      status: "off",
      message: "disabled",
      hint: "Enable via /agent:settings to get WebChat + webhooks",
    };
  }

  // Probe /health with a 1-second timeout
  try {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.request(
        { host, port, path: "/health", method: "GET", timeout: 1000 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });

    if (ok) {
      return {
        id: "http",
        label: "HTTP bridge",
        status: "ok",
        message: `listening on http://${host}:${port}`,
      };
    }
    return {
      id: "http",
      label: "HTTP bridge",
      status: "error",
      message: `enabled but not reachable on ${host}:${port}`,
      hint: "Run /mcp to restart the MCP server",
    };
  } catch {
    return {
      id: "http",
      label: "HTTP bridge",
      status: "error",
      message: `probe failed on ${host}:${port}`,
    };
  }
}

/** Detect which messaging plugins are installed (advisory). */
export function checkMessaging(workspace: string): DiagnosticCheck {
  const home = process.env.HOME || "";
  const pluginCache = path.join(home, ".claude", "plugins", "cache");
  const known = [
    "whatsapp",
    "telegram",
    "discord",
    "imessage",
    "slack",
    "fakechat",
  ];
  const found: string[] = [];

  try {
    if (fs.existsSync(pluginCache)) {
      const entries = fs.readdirSync(pluginCache);
      for (const name of known) {
        if (entries.some((e) => e.includes(name))) found.push(name);
      }
    }
  } catch {}

  if (found.length === 0) {
    return {
      id: "messaging",
      label: "Messaging",
      status: "off",
      message: "no channel plugins detected",
      hint: "Run /agent:messaging to set up WhatsApp/Telegram/etc.",
    };
  }

  return {
    id: "messaging",
    label: "Messaging",
    status: "info",
    message: `detected: ${found.join(", ")}`,
  };
}

export function checkDreaming(workspace: string): DiagnosticCheck {
  const recallPath = path.join(
    workspace,
    "memory",
    ".dreams",
    "short-term-recall.json"
  );
  const dreamsMd = path.join(workspace, "DREAMS.md");

  let uniqueMemories = 0;
  let lastUpdate = "";

  try {
    const raw = JSON.parse(fs.readFileSync(recallPath, "utf-8"));
    uniqueMemories = Object.keys(raw.entries || {}).length;
    lastUpdate = raw.updatedAt || "";
  } catch {
    return {
      id: "dreaming",
      label: "Dreaming",
      status: "off",
      message: "no recall data yet",
    };
  }

  const dreamed = fs.existsSync(dreamsMd);
  const parts: string[] = [];
  parts.push(`${uniqueMemories} memories tracked`);
  if (dreamed) parts.push("DREAMS.md exists");
  if (lastUpdate) parts.push(`last update ${lastUpdate.slice(0, 10)}`);

  return {
    id: "dreaming",
    label: "Dreaming",
    status: "info",
    message: parts.join(" · "),
  };
}

/** Compact human age: 45s, 12m, 5h, 3d. */
export function formatAge(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "?";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function checkCronRegistry(workspace: string): DiagnosticCheck {
  const registryPath = path.join(workspace, "memory", "crons.json");

  if (!fs.existsSync(registryPath)) {
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "info",
      message: "memory/crons.json not yet created",
      hint: "will be seeded on first SessionStart reconcile",
    };
  }

  let parsed: {
    version?: number;
    entries?: unknown[];
    migration?: unknown;
    audit?: {
      at?: string;
      expected?: number;
      alive?: number;
      orphaned?: number;
      relinked?: number;
      blocked?: number;
      unknown?: number;
      orphanKeys?: string[];
      blockedKeys?: string[];
    };
    auditFailure?: { at?: string; reason?: string };
  };
  try {
    parsed = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
  } catch (err) {
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "error",
      message: `memory/crons.json invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      hint: "reconcile will quarantine this file and rebuild defaults on next session",
    };
  }

  if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "error",
      message: "memory/crons.json missing expected shape (version=1, entries[])",
      hint: "reconcile will quarantine this file and rebuild defaults on next session",
    };
  }

  const entries = parsed.entries as Array<{
    key?: string;
    paused?: boolean;
    tombstone?: string | null;
    harnessTaskId?: string | null;
    missedAt?: string | null;
    firedAt?: string | null;
    missedNotifiedAt?: string | null;
  }>;

  // Disjoint buckets, counted like the SessionStart envelope: a paused entry
  // that was later deleted is tombstoned, not paused.
  const active = entries.filter((e) => !e.tombstone && !e.paused).length;
  const paused = entries.filter((e) => e.paused && !e.tombstone).length;
  const tombstoned = entries.filter((e) => e.tombstone).length;

  // Stale tombstones: older than 30 days.
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const staleTombstones = entries.filter((e) => {
    if (!e.tombstone) return false;
    const ts = Date.parse(e.tombstone);
    return !Number.isNaN(ts) && now - ts > THIRTY_DAYS_MS;
  }).length;

  const parts = [
    `${active} active`,
    ...(paused > 0 ? [`${paused} paused`] : []),
    ...(tombstoned > 0 ? [`${tombstoned} tombstoned`] : []),
  ];

  // One-shots that never fired (writeback.sh prune-expired retired them as
  // missed) and that nobody has acknowledged telling the user about yet
  // (`writeback.sh missed --ack`). Same 7-day window as `writeback.sh missed`.
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  const missedUntold = entries.filter((e) => {
    if (!e.missedAt || e.firedAt || e.missedNotifiedAt) return false;
    const at = Date.parse(e.missedAt);
    return !Number.isNaN(at) && now - at < SEVEN_DAYS_MS;
  });
  if (missedUntold.length > 0) {
    const keys = missedUntold.map((e) => e.key ?? "?");
    parts.push(`${missedUntold.length} missed reminder(s) not yet reported (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", …" : ""})`);
  }

  // Last persisted audit (written by `writeback.sh audit` — the mechanical
  // CronList-vs-registry diff). Doctor stays offline: it reports the stored
  // result, it does not call CronList itself. The stored result is only as
  // current as its timestamp, so its age is always shown; orphans in an old
  // audit are reported as "as of <date>" instead of "not firing", and a
  // newer failed attempt (CronList format drift / blank input) is reported
  // as such — the stored numbers predate it and may no longer be true.
  const audit = parsed.audit;
  const auditAtMs = typeof audit?.at === "string" ? Date.parse(audit.at) : NaN;
  const auditAt = typeof audit?.at === "string" ? audit.at.slice(0, 16) : null;
  const auditAge = Number.isNaN(auditAtMs) ? null : now - auditAtMs;
  const failure = parsed.auditFailure;
  const failureAtMs = typeof failure?.at === "string" ? Date.parse(failure.at) : NaN;
  const failedSinceAudit =
    !Number.isNaN(failureAtMs) && (Number.isNaN(auditAtMs) || failureAtMs > auditAtMs);
  const STALE_AUDIT_MS = 24 * 60 * 60 * 1000;
  const auditStale = auditAge !== null && auditAge > STALE_AUDIT_MS;
  const auditLabel = auditAt ? `last audit ${auditAt} (${formatAge(auditAge)} ago)` : "never audited";

  if (failedSinceAudit) {
    const stored =
      audit && auditAt
        ? `stored result ${audit.alive ?? "?"}/${audit.expected ?? "?"} alive` +
          (typeof audit.orphaned === "number" && audit.orphaned > 0 ? `, ${audit.orphaned} orphaned` : "") +
          ` is from ${auditAt} (${formatAge(auditAge)} ago) and may be stale`
        : "no successful audit stored";
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "warn",
      message: `${parts.join(" · ")} — audit FAILING since ${String(failure?.at).slice(0, 16)} (${formatAge(now - failureAtMs)} ago): ${failure?.reason ?? "unknown reason"}; ${stored}`,
      hint:
        "CronList output could not be checked, so self-healing of expired reminders is paused. Run /agent:crons list to retry; " +
        "if it still exits 4, update ClawCode and report the unrecognized CronList line",
    };
  }

  const orphaned = typeof audit?.orphaned === "number" ? audit.orphaned : 0;
  const blocked = typeof audit?.blocked === "number" ? audit.blocked : 0;
  if (audit && (orphaned > 0 || blocked > 0)) {
    const fmtKeys = (keys: unknown) =>
      Array.isArray(keys)
        ? keys.slice(0, 8).join(", ") + (keys.length > 8 ? ", …" : "")
        : "";
    const problems = [
      ...(orphaned > 0
        ? [
            auditStale
              ? `${orphaned} orphaned as of that audit (${fmtKeys(audit.orphanKeys)}) — re-check, may be outdated`
              : `${orphaned} ORPHANED (${fmtKeys(audit.orphanKeys)}) — not firing`,
          ]
        : []),
      ...(blocked > 0
        ? [
            `${blocked} BLOCKED (${fmtKeys(audit.blockedKeys)}) — ambiguous live duplicates`,
          ]
        : []),
    ];
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "warn",
      message: `${parts.join(" · ")} — ${auditLabel}: ${problems.join(" · ")}`,
      hint:
        orphaned > 0
          ? "run /agent:crons reconcile to re-create orphans (heartbeat also self-heals them)" +
            (blocked > 0
              ? "; blocked entries need manual review via /agent:crons list (link or CronDelete the duplicates)"
              : "")
          : "blocked entries need manual review via /agent:crons list (link the right live id with writeback.sh set-alive, or CronDelete the extras)",
    };
  }

  if (audit && auditAt) {
    parts.push(
      `${auditLabel}: ${audit.alive ?? "?"}/${audit.expected ?? "?"} alive` +
        (typeof audit.unknown === "number" && audit.unknown > 0
          ? ` · ${audit.unknown} live-but-unregistered (adopt pending)`
          : "")
    );
    if (auditStale) {
      return {
        id: "cron-registry",
        label: "Cron registry",
        status: "warn",
        message: `${parts.join(" · ")} — audit is stale`,
        hint:
          "the heartbeat audits every beat, so an old audit means it is not running (its cron may have expired): run /agent:crons reconcile",
      };
    }
  } else {
    parts.push("not yet audited (runs on reconcile/heartbeat/list)");
  }

  if (missedUntold.length > 0) {
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "warn",
      message: parts.join(" · "),
      hint:
        "one-shot reminders whose time passed while Claude Code was closed or busy; they were not sent. The next session start and the heartbeat tell the user — or list them with: bash skills/crons/writeback.sh missed",
    };
  }

  if (staleTombstones > 0) {
    return {
      id: "cron-registry",
      label: "Cron registry",
      status: "warn",
      message: `${parts.join(" · ")} (${staleTombstones} stale >30d)`,
      hint: "informational: tombstoned entries are inert (kept so reconcile never resurrects them); remove them from memory/crons.json by hand only if the list bothers you",
    };
  }

  return {
    id: "cron-registry",
    label: "Cron registry",
    status: "ok",
    message: parts.join(" · "),
  };
}

export function checkJq(): DiagnosticCheck {
  // jq is required by hooks/reconcile-crons.sh and hooks/cron-posttool.sh.
  try {
    execSync("command -v jq", { stdio: "ignore" });
    return {
      id: "jq",
      label: "jq",
      status: "ok",
      message: "jq available in PATH",
    };
  } catch {
    return {
      id: "jq",
      label: "jq",
      status: "warn",
      message: "jq not found in PATH — cron persistence runs in degraded mode",
      hint: "install: brew install jq (macOS) or apt install jq (Linux)",
    };
  }
}

// ---------------------------------------------------------------------------
// Browser and Mac control (/agent:computer)
// ---------------------------------------------------------------------------

/** Injectable probes so tests never touch launchd, real ports or binaries. */
export interface ComputerProbeDeps {
  platform?: NodeJS.Platform;
  home?: string;
  /** Path of Claude Code's global config (.claude.json); default honors CLAUDE_CONFIG_DIR. */
  claudeConfigFile?: string;
  launchd?: (label: string) => LaunchdJobState;
  cdp?: (port: number) => Promise<CdpProbe>;
  peekaboo?: (bin: string) => PeekabooProbe;
}

const COMPUTER_MODES = new Set(["off", "integrated", "separate", "both"]);

function computerMcpCheck(
  workspace: string,
  mcpName: string,
  port: number,
  configFile?: string
): DiagnosticCheck {
  const reg = findMcpRegistration(workspace, mcpName, { configFile });
  const expected = `http://127.0.0.1:${port}`;
  if (!reg) {
    return {
      id: "computer-mcp",
      label: "Playwright MCP",
      status: "error",
      message: `"${mcpName}" not registered for this workspace`,
      hint: "Rerun /agent:computer setup (registers it with --scope local), then /mcp",
    };
  }
  const endpoint = cdpEndpointFromArgs(reg.args);
  const pinned = reg.args.find((a) => a.startsWith("@playwright/mcp@"));
  if (endpoint === expected) {
    return {
      id: "computer-mcp",
      label: "Playwright MCP",
      status: "ok",
      message: `"${mcpName}" (${reg.scope}) → ${endpoint}${pinned ? ` · ${pinned}` : ""}`,
    };
  }
  return {
    id: "computer-mcp",
    label: "Playwright MCP",
    status: "warn",
    message: `"${mcpName}" (${reg.scope}) points at ${endpoint ?? "no --cdp-endpoint"}, expected ${expected}`,
    hint: "Rerun /agent:computer setup to re-register it, then /mcp",
  };
}

/**
 * Checks for the separate (option B) setup: LaunchAgent loaded, CDP reachable,
 * Playwright MCP registered for this workspace, private Peekaboo binary and
 * version. Collapses to a single row when nothing is set up, and to an info
 * row for integrated-only mode (Claude in Chrome + computer use have no local
 * state to verify). Read-only: never starts, loads or installs anything.
 */
export async function checkComputerControl(
  workspace: string,
  deps: ComputerProbeDeps = {}
): Promise<DiagnosticCheck[]> {
  const platform = deps.platform ?? process.platform;
  let cfg: ComputerConfig | undefined;
  try {
    const raw = loadConfig(workspace).computer;
    cfg = raw && typeof raw === "object" ? raw : undefined;
  } catch {}
  const mode = cfg?.mode && COMPUTER_MODES.has(cfg.mode) ? cfg.mode : undefined;

  if (platform !== "darwin") {
    return [
      {
        id: "computer",
        label: "Computer control",
        status: mode === "separate" || mode === "both" ? "warn" : "off",
        message:
          mode === "separate" || mode === "both"
            ? `computer.mode=${mode} but the separate setup is macOS-only`
            : "macOS only",
      },
    ];
  }

  const home = deps.home ?? os.homedir();
  const paths = computerPaths(workspace, { slug: cfg?.slug, home });
  const plistXml = readPlistXml(paths.plist);
  const plistExists = plistXml !== undefined;
  const peekabooExists = fs.existsSync(paths.peekabooBin);
  const wantsSeparate = mode === "separate" || mode === "both";
  const browserExpected = wantsSeparate && cfg?.browser?.enabled !== false;
  const peekabooExpected = wantsSeparate && cfg?.peekaboo?.enabled !== false;

  // The private Peekaboo is shared by every agent of this macOS user (and
  // `disable` keeps it), so only this agent's own plist counts as evidence
  // of an unrecorded setup.
  if (!wantsSeparate && !plistExists) {
    if (mode === "integrated") {
      return [
        {
          id: "computer",
          label: "Computer control",
          status: "info",
          message:
            "integrated (Claude in Chrome + built-in computer use) — approvals are given in person; no local setup to check",
        },
      ];
    }
    return [
      {
        id: "computer",
        label: "Computer control",
        status: "off",
        message: mode === "off" ? "disabled" : "not set up",
        hint: "Run /agent:computer setup (macOS) to choose integrated, separate or both",
      },
    ];
  }

  const checks: DiagnosticCheck[] = [];
  const unrecorded = !wantsSeparate
    ? "found on disk but agent-config.json has no computer.mode=separate|both — rerun /agent:computer setup to adopt it (idempotent)"
    : undefined;

  if (browserExpected || plistExists) {
    // 1. LaunchAgent
    if (!plistExists) {
      checks.push({
        id: "computer-launchagent",
        label: "Browser LaunchAgent",
        status: "error",
        message: `${paths.label}: plist missing (${tildify(paths.plist, home)})`,
        hint: "Run /agent:computer setup to recreate it",
      });
    } else {
      const job = (deps.launchd ?? launchdJobState)(paths.label);
      if (job.loaded && job.running) {
        checks.push({
          id: "computer-launchagent",
          label: "Browser LaunchAgent",
          status: "ok",
          message: `${paths.label} loaded, running${job.pid ? ` (pid ${job.pid})` : ""}`,
        });
      } else if (job.loaded) {
        checks.push({
          id: "computer-launchagent",
          label: "Browser LaunchAgent",
          status: "warn",
          message: `${paths.label} loaded but Chrome is not running (quit by hand?)`,
          hint: `launchctl kickstart gui/$(id -u)/${paths.label}`,
        });
      } else {
        checks.push({
          id: "computer-launchagent",
          label: "Browser LaunchAgent",
          status: "error",
          message: `${paths.label} not loaded`,
          hint: `launchctl bootstrap gui/$(id -u) "${paths.plist}" — or rerun /agent:computer setup`,
        });
      }
    }

    // 2. CDP
    const port = cfg?.browser?.port ?? (plistXml ? plistCdpPort(plistXml) : undefined) ?? COMPUTER_DEFAULTS.port;
    const cdp = await (deps.cdp ?? ((p: number) => probeCdp(p)))(port);
    checks.push(
      cdp.ok
        ? {
            id: "computer-cdp",
            label: "Browser CDP",
            status: "ok",
            message: `${cdp.browser ?? "CDP"} on 127.0.0.1:${port}`,
          }
        : {
            id: "computer-cdp",
            label: "Browser CDP",
            status: "error",
            message: `not reachable on 127.0.0.1:${port} (${cdp.error ?? "no answer"})`,
            hint: `curl -s http://127.0.0.1:${port}/json/version · restart: launchctl kickstart -k gui/$(id -u)/${paths.label}`,
          }
    );

    // 3. Playwright MCP registration (registration only; the live connection
    //    is visible in /mcp or `claude mcp get`). Skipped when the owner chose
    //    scripts only (`browser.mcp: false`).
    if (!(wantsSeparate && cfg?.browser?.mcp === false)) {
      checks.push(
        computerMcpCheck(workspace, cfg?.browser?.mcpName || COMPUTER_DEFAULTS.mcpName, port, deps.claudeConfigFile)
      );
    }
  }

  if (peekabooExpected || (!wantsSeparate && peekabooExists)) {
    if (!peekabooExists) {
      checks.push({
        id: "computer-peekaboo",
        label: "Peekaboo",
        status: "error",
        message: `private binary missing (${tildify(paths.peekabooBin, home)})`,
        hint: "Rerun /agent:computer setup to reinstall it",
      });
    } else {
      const want = cfg?.peekaboo?.version || COMPUTER_DEFAULTS.peekabooVersion;
      const probe = (deps.peekaboo ?? ((b: string) => readPeekabooVersion(b)))(paths.peekabooBin);
      if (!probe.ok) {
        checks.push({
          id: "computer-peekaboo",
          label: "Peekaboo",
          status: "error",
          message: `${tildify(paths.peekabooBin, home)} does not run: ${probe.error ?? "unknown error"}`,
          hint: "Rerun /agent:computer setup (reinstalls and restores the execute bit)",
        });
      } else if (probe.version !== want) {
        checks.push({
          id: "computer-peekaboo",
          label: "Peekaboo",
          status: "warn",
          message: `private ${probe.version}, expected ${want} (${tildify(paths.peekabooBin, home)})`,
          hint: "Rerun /agent:computer setup to pin the expected version",
        });
      } else {
        checks.push({
          id: "computer-peekaboo",
          label: "Peekaboo",
          status: "ok",
          message: `${probe.version} (private, ${tildify(paths.peekabooBin, home)})`,
        });
      }
    }
  }

  // Present on disk but never recorded (e.g. a hand-made setup): surface it
  // once, on the first row, without hiding that row's own hint.
  if (unrecorded && checks.length > 0) {
    const first = checks[0];
    if (first.status === "ok") first.status = "warn";
    first.hint = first.hint ? `${first.hint} · ${unrecorded}` : unrecorded;
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Scope checks (Phase 0 of channel-scope compatibility plan)
// ---------------------------------------------------------------------------

/**
 * Surface signals that channel-derived content is reachable through
 * shared memory ahead of any scope enforcement. Pure read-only summary
 * over `runScopeAudit`.
 */
export function checkScopePreEnforceAudit(
  workspace: string
): DiagnosticCheck {
  let report;
  try {
    report = runScopeAudit(workspace);
  } catch (err) {
    return {
      id: "scope-pre-enforce-audit",
      label: "Scope audit",
      status: "warn",
      message: `audit failed: ${err instanceof Error ? err.message : String(err)}`,
      hint: "Run `/agent:scope audit` for diagnostic detail",
    };
  }
  const s = report.summary;
  // Tier the status: actual content leaks (signals 1-3) warrant a WARN;
  // implementation hints alone (signals 4-6) are INFO; nothing → OK.
  if (s.anySignals) {
    const parts: string[] = [];
    if (s.extraPathChunkCount > 0)
      parts.push(`${s.extraPathChunkCount} chunk(s) under extra:`);
    if (s.promotedLineCount > 0)
      parts.push(`${s.promotedLineCount} promoted line(s) cite extra:`);
    if (s.recallEntryCount > 0)
      parts.push(`${s.recallEntryCount} recall entry/entries`);
    return {
      id: "scope-pre-enforce-audit",
      label: "Scope audit",
      status: "warn",
      message: parts.join(" · "),
      hint: "Channel-derived content reachable via memory_search. Future `/agent:scope wizard` (Phase 4a-1+) will let you opt into per-channel enforcement; meanwhile see docs/channel-scope-compat.md.",
    };
  }
  if (s.anyImplementationHints) {
    const parts: string[] = [];
    if (s.hotPathLogCount > 0)
      parts.push(`${s.hotPathLogCount} log statement(s) in hot paths`);
    if (s.mcpResourceCount > 0)
      parts.push(`${s.mcpResourceCount} MCP resource declaration(s)`);
    if (s.exportCommandCount > 0)
      parts.push(`${s.exportCommandCount} export/backup command(s)`);
    return {
      id: "scope-pre-enforce-audit",
      label: "Scope audit",
      status: "info",
      message: `no content leaked yet · code hints: ${parts.join(" · ")}`,
      hint: "Code-level signals to review before scope enforcement ships. See docs/channel-scope-compat.md.",
    };
  }
  return {
    id: "scope-pre-enforce-audit",
    label: "Scope audit",
    status: "ok",
    message: "no channel-derived content found in shared memory",
  };
}

/**
 * Always-present reminder that the planned scope filter only covers
 * MCP tool surfaces; native filesystem reads (Read, Grep, direct
 * SQLite) bypass the filter by design.
 */
export function checkScopeBypasses(_workspace: string): DiagnosticCheck {
  return {
    id: "scope-bypasses",
    label: "Scope bypasses",
    status: "info",
    message: "MCP scope ≠ filesystem sandbox",
    hint: "Native Read/Grep/SQLite directos sobre logs no se filtran (intencional). Ver docs/channel-scope-compat.md.",
  };
}

/**
 * Surface count of quarantined memory snapshots under
 * ~/.claude/agent/quarantine/ so the user remembers they exist.
 */
export function checkScopeQuarantinePending(
  _workspace: string
): DiagnosticCheck {
  const home = os.homedir();
  const quarantineDir = path.join(home, ".claude", "agent", "quarantine");
  if (!fs.existsSync(quarantineDir)) {
    return {
      id: "scope-quarantine-pending",
      label: "Scope quarantine",
      status: "off",
      message: "no quarantined content",
    };
  }
  let count = 0;
  try {
    for (const entry of fs.readdirSync(quarantineDir, {
      withFileTypes: true,
    })) {
      if (
        entry.isFile() &&
        entry.name.startsWith("MEMORY.") &&
        entry.name.endsWith(".md")
      ) {
        count++;
      }
    }
  } catch {
    // Permission denied or not readable — treat as no content.
  }
  if (count === 0) {
    return {
      id: "scope-quarantine-pending",
      label: "Scope quarantine",
      status: "off",
      message: "no quarantined content",
    };
  }
  return {
    id: "scope-quarantine-pending",
    label: "Scope quarantine",
    status: "info",
    message: `${count} archived snapshot(s) in ${quarantineDir}`,
    hint: "Review with: ls ~/.claude/agent/quarantine/",
  };
}

/**
 * Phase 4a-2.6 v12 (Codex 12th-pass LOW v11-F3): surface the
 * synthetic-indexer counters persisted by `MemoryDB.bumpIndexerMetric`.
 * Reads the `scope_indexer_metrics` table directly (no MemoryDB
 * instantiation — doctor must be safe to run in any state). Returns
 * "off" if the workspace has never run the indexer, "info" / "warn"
 * when there's something to surface.
 */
export function checkScopeIndexerHealth(workspace: string): DiagnosticCheck {
  const dbPath = path.join(workspace, "memory", ".memory.sqlite");
  if (!fs.existsSync(dbPath)) {
    return {
      id: "scope-indexer-health",
      label: "Scope indexer health",
      status: "off",
      message: "no memory DB yet",
    };
  }
  let pairsCapped = 0;
  let reservedPrefixSkipped = 0;
  let scopedUnknownSkipped = 0;
  try {
    // Reuse the MemoryDB accessor so the metrics-table CREATE IF NOT
    // EXISTS contract is honored — opening the file directly with
    // better-sqlite3 in readonly mode would fail when the table
    // doesn't exist yet. Codex 13th-pass LOW v12-F4: use the new
    // `headless: true` flag so doctor doesn't allocate fs.watch
    // handles or rewrite mode bits on every diagnostic run.
    const memDb = new MemoryDB(workspace, [], {
      quietBoot: true,
      headless: true,
    });
    try {
      pairsCapped = memDb.getIndexerMetric("pairs_capped");
      reservedPrefixSkipped = memDb.getIndexerMetric(
        "reserved_prefix_skipped"
      );
      // Codex Phase 4a-3 post-impl-round3 LOW #10.
      scopedUnknownSkipped = memDb.getIndexerMetric(
        "scoped_unknown_channel_skipped"
      );
    } finally {
      memDb.close();
    }
  } catch {
    return {
      id: "scope-indexer-health",
      label: "Scope indexer health",
      status: "off",
      message: "metrics unreadable",
    };
  }
  if (
    pairsCapped === 0 &&
    reservedPrefixSkipped === 0 &&
    scopedUnknownSkipped === 0
  ) {
    return {
      id: "scope-indexer-health",
      label: "Scope indexer health",
      status: "ok",
      message: "no truncation or reserved-prefix collisions",
    };
  }
  // Codex 13th-pass LOW v12-F3: counters are cumulative event counts
  // (a single problem chat-day or colliding file may bump the counter
  // multiple times across re-runs), so word the message that way.
  // The user can't infer "N distinct issues" from these.
  const parts: string[] = [];
  if (pairsCapped > 0)
    parts.push(
      `${pairsCapped} cumulative chat-day truncation event(s) past the per-pair cap`
    );
  if (reservedPrefixSkipped > 0)
    parts.push(
      `${reservedPrefixSkipped} cumulative file-collision event(s) at the reserved prefix`
    );
  if (scopedUnknownSkipped > 0)
    parts.push(
      `${scopedUnknownSkipped} cumulative scoped file(s) skipped under unknown channel(s)`
    );
  // Codex 13th-pass MEDIUM v12-F1: pairsCapped is privacy-relevant
  // (an owner won't find tail messages from a truncated day), so
  // promote to `warn` rather than `info`. A truly informational state
  // (capped=0, collision=0) is `ok` above.
  // Codex 14th-pass LOW v13-F1: when BOTH counters are non-zero,
  // build a compound hint instead of dropping the truncation
  // remediation in favor of the collision one.
  const status: DiagnosticCheck["status"] = "warn";
  const hints: string[] = [];
  if (reservedPrefixSkipped > 0) {
    hints.push(
      "rename the extraPath that contains 'messages-db/' or files at extra:claude-whatsapp/messages-db/...; the prefix is reserved for the synthetic per-chat indexer"
    );
  }
  if (pairsCapped > 0) {
    hints.push(
      "a very high-volume chat-day was truncated to the safety bound; tail messages from that day aren't in the synthetic chunk and won't surface in memory_search results"
    );
  }
  if (scopedUnknownSkipped > 0) {
    hints.push(
      "memory/.scoped/<channel>/ exists for a channel name the runtime doesn't recognize; remove the directory or rename to a known channel (whatsapp/telegram/discord/imessage/webchat)"
    );
  }
  return {
    id: "scope-indexer-health",
    label: "Scope indexer health",
    status,
    message: parts.join("; "),
    hint: hints.join("; "),
  };
}

/**
 * Phase 5: scope status row. Reads `loadConfig().scope` and asks
 * `detectScopeRuntime(cfg)` for the live snapshot. Per-channel info
 * row showing mode, identity, armed state, and whether the access
 * path was auto-discovered.
 *
 * Always uses the config-aware runtime path — calling the no-arg
 * `detectScopeRuntime()` would always return `anyArmed: false`
 * (intentional Phase-0-stub compatibility shim).
 */
export function checkScopeStatus(workspace: string): DiagnosticCheck {
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-status",
      label: "Scope status",
      status: "off",
      message: "config unreadable",
    };
  }
  // Codex round 3 LOW: surface typo'd values that `coerceMode` /
  // `coerceIdentity` would have silently swallowed. The user's bad
  // input is fail-closed to off/auto/deny by config-load — but they
  // need to know that, otherwise they think scope is on.
  let warnings: ReturnType<typeof collectScopeConfigWarnings> = [];
  try {
    warnings = collectScopeConfigWarnings(workspace);
  } catch {
    /* ignore — typo diagnostics are best-effort */
  }
  if (!cfg.scope) {
    if (warnings.length > 0) {
      // Raw scope block exists but every value typo'd — `loadConfig`
      // returned `scope: undefined`. Still surface the typos.
      return {
        id: "scope-status",
        label: "Scope status",
        status: "warn",
        message: formatScopeWarnings(warnings),
        hint: "Invalid scope values fail-closed to off — fix the typos and re-run /agent:scope status.",
      };
    }
    return {
      id: "scope-status",
      label: "Scope status",
      status: "ok",
      message: "Channel scope: not configured (per-channel opt-in)",
      hint: "Run `/agent:scope wizard` to opt in, or see docs/channel-scope-compat.md",
    };
  }
  let runtime;
  try {
    runtime = detectScopeRuntime(cfg, workspace);
  } catch {
    return {
      id: "scope-status",
      label: "Scope status",
      status: "off",
      message: "runtime detection failed",
    };
  }
  const channels: string[] = [];
  // Codex round 1 MEDIUM #1: a channel configured with mode=shadow or
  // enforce that fails to arm (e.g. access.json missing) is a broken
  // opt-in, not informational. Bump status to warn so the user notices.
  let hasMisconfiguredArm = false;
  for (const [ch, state] of Object.entries(runtime.channels)) {
    if (!state) continue;
    const s = state as {
      mode: string;
      armed: boolean;
      configured: boolean;
      reason?: string;
    };
    if (!s.configured) continue;
    const tag = s.armed ? "armed" : "disarmed";
    if (!s.armed && s.mode !== "off") hasMisconfiguredArm = true;
    channels.push(
      `${ch}: ${s.mode}/${tag}${s.reason ? ` (${s.reason})` : ""}`
    );
  }
  const warnMsg = warnings.length > 0 ? formatScopeWarnings(warnings) : null;
  if (channels.length === 0) {
    if (warnMsg) {
      return {
        id: "scope-status",
        label: "Scope status",
        status: "warn",
        message: warnMsg,
        hint: "Invalid scope values fail-closed to off — fix the typos and re-run /agent:scope status.",
      };
    }
    return {
      id: "scope-status",
      label: "Scope status",
      status: "ok",
      message: "Channel scope configured but no channels armed",
    };
  }
  if (hasMisconfiguredArm) {
    const message = warnMsg
      ? `${channels.join("; ")} | ${warnMsg}`
      : channels.join("; ");
    return {
      id: "scope-status",
      label: "Scope status",
      status: "warn",
      message,
      hint:
        "A channel is set to shadow/enforce but failed to arm — check governance (e.g. access.json) and run /agent:scope status. The MCP filter is NOT active for that channel.",
    };
  }
  if (warnMsg) {
    return {
      id: "scope-status",
      label: "Scope status",
      status: "warn",
      message: `${channels.join("; ")} | ${warnMsg}`,
      hint: "Invalid scope values fail-closed to off — fix the typos and re-run /agent:scope status.",
    };
  }
  return {
    id: "scope-status",
    label: "Scope status",
    status: "info",
    message: channels.join("; "),
    hint: runtime.anyArmed
      ? "MCP-level filter active. Native Read/Grep/SQLite still bypass — see docs/channel-scope-compat.md"
      : "Configured with mode=off — run /agent:scope wizard to opt in",
  };
}

function formatScopeWarnings(
  warnings: ReturnType<typeof collectScopeConfigWarnings>
): string {
  return (
    "invalid: " +
    warnings
      .map((w) => `${w.channel}.${w.field}=${JSON.stringify(w.raw)}`)
      .join(", ")
  );
}

/**
 * Phase 5: proactive offer to run `/agent:scope wizard` when:
 *   (a) at least one channel detector reports installed + authenticated,
 *   (b) `loadConfig().scope?.<channel>?.mode` is undefined or "off",
 *   (c) the dismiss-marker `~/.claude/agent/.scope-wizard-dismissed`
 *       does NOT exist.
 *
 * Severity is `info` (a suggestion, not a defect). Marker is
 * permanent; users can re-run by removing it. Codex pre-impl WATCH:
 * non-expiring dismissal matches existing per-user marker patterns
 * in this repo.
 */
/**
 * Test-only injection point. Production callers pass no second arg
 * and the real `detectChannels` is used. Tests can substitute a
 * fake to exercise positive-offer paths without depending on the
 * caller's environment having claude-whatsapp paired.
 */
export type _DetectChannelsFn = (...args: unknown[]) => Array<{
  name: string;
  installed: string;
  authenticated: string;
}>;

export function checkScopeWizardAvailable(
  workspace: string,
  _detectChannelsForTest?: _DetectChannelsFn
): DiagnosticCheck {
  // Marker dismisses the offer permanently.
  // `CLAW_SCOPE_DISMISS_MARKER` env var overrides the default path —
  // used by tests to avoid touching the real user's ~/.claude. Codex
  // round 1 LOW #7.
  const markerPath =
    process.env.CLAW_SCOPE_DISMISS_MARKER ||
    path.join(os.homedir(), ".claude", "agent", ".scope-wizard-dismissed");
  if (fs.existsSync(markerPath)) {
    return {
      id: "scope-wizard-available",
      label: "Scope wizard",
      status: "off",
      message: "dismissed",
    };
  }
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-wizard-available",
      label: "Scope wizard",
      status: "off",
      message: "config unreadable",
    };
  }
  // Codex round 1 MEDIUM #2: only offer the wizard for channels with
  // implemented adapters. Today only WhatsApp ships an adapter; the
  // wizard flow itself only describes WA. Telegram/Discord/iMessage
  // detectors may report installed+authenticated but enabling scope
  // for them would be a no-op (mode != off + no adapter = disarmed).
  const SUPPORTED_OFFER_CHANNELS = new Set(["whatsapp"]);
  let installed: string[] = [];
  try {
    const detector = _detectChannelsForTest ?? detectChannels;
    const channels = detector({ cwd: workspace });
    for (const c of channels) {
      // Codex pre-impl LOW #9: tri-state strings, not booleans.
      if (
        SUPPORTED_OFFER_CHANNELS.has(c.name) &&
        c.installed === "yes" &&
        c.authenticated === "yes"
      ) {
        installed.push(c.name);
      }
    }
  } catch {
    // Detector failure is non-fatal — the offer just doesn't fire.
    return {
      id: "scope-wizard-available",
      label: "Scope wizard",
      status: "off",
      message: "detector unavailable",
    };
  }
  // Only offer for channels that are installed + authenticated AND
  // currently `mode: off` (or unconfigured). Skip channels that already
  // have a non-off mode set.
  const offerCandidates = installed.filter((ch) => {
    const sc = cfg.scope?.[ch as keyof typeof cfg.scope] as
      | { mode?: string }
      | undefined;
    return !sc || !sc.mode || sc.mode === "off";
  });
  if (offerCandidates.length === 0) {
    return {
      id: "scope-wizard-available",
      label: "Scope wizard",
      status: "ok",
      message: "no eligible channel for the wizard",
    };
  }
  // Dismiss instruction lives in the MESSAGE (not the hint) because
  // `formatReport` suppresses hints on `info` rows. Codex round 2 LOW.
  return {
    id: "scope-wizard-available",
    label: "Scope wizard",
    status: "info",
    message:
      `${offerCandidates.join(", ")} paired but scope is off — run /agent:scope wizard to opt in (dismiss with: touch ${markerPath})`,
  };
}

// ---------------------------------------------------------------------------
// Phase 5 ship-readiness doctor checks (round-8 follow-up)
// Plan line 561 lists `scope-stale`, `scope-owner-assertion`,
// `scope-schema-drift`. v8 of Phase 5 hadn't implemented them. v9 adds
// all three.
// ---------------------------------------------------------------------------

/**
 * scope-stale — detect when access.json mtime changed without the
 * runtime cache being invalidated. Today the runtime caches detection
 * for 5s (RUNTIME_TTL_MS) and the lifecycle watcher invalidates on
 * `~/.claude/plugins/installed_plugins.json` change. But upstream
 * editing access.json directly (e.g. user adds a new allowFrom JID)
 * doesn't trigger the watcher. This check surfaces the discrepancy:
 * if access.json was modified more than RUNTIME_TTL_MS ago but the
 * runtime cache hasn't observed it, flag warn so the user knows to
 * restart the MCP or wait for the cache window to elapse.
 *
 * Plan line 561 specifically asked for cadence "on-startup +
 * on-config-change + on-MCP-tool-call". This implementation runs at
 * doctor time, which covers on-startup and on-config-change-via-doctor
 * paths. The on-MCP-tool-call cadence is implicit via the 5s TTL.
 */
export function checkScopeStale(workspace: string): DiagnosticCheck {
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-stale",
      label: "Scope staleness",
      status: "off",
      message: "config unreadable",
    };
  }
  if (!cfg.scope) {
    return {
      id: "scope-stale",
      label: "Scope staleness",
      status: "off",
      message: "scope not configured",
    };
  }
  // For each configured channel with mode != off, check the
  // governance file mtime against the runtime cache. The cache key
  // includes the config fingerprint so config changes already
  // invalidate it; this check is about FILE changes outside the
  // config (e.g. access.json edited directly).
  const stale: string[] = [];
  const futureMtime: string[] = [];
  // Codex round-9 LOW: clock-skew guard. A 5-second tolerance covers
  // typical NTP wobble; anything beyond is a real anomaly worth surfacing.
  const CLOCK_SKEW_TOLERANCE_MS = 5_000;
  for (const channel of ["whatsapp"] as const) {
    const sc = cfg.scope[channel];
    if (!sc || !sc.mode || sc.mode === "off") continue;
    const accessPath =
      sc.accessJsonPath && sc.accessJsonPath !== "auto"
        ? sc.accessJsonPath
        : null;
    if (!accessPath) continue; // auto-resolved paths re-detect on each call
    try {
      const stat = fs.statSync(accessPath);
      const ageMs = Date.now() - stat.mtimeMs;
      // Codex round-9 LOW: future-mtime detection. Negative age means
      // the file is "from the future" — clock skew between this host
      // and whatever wrote the file, or a host clock that was just
      // adjusted backwards. Either way the user should know.
      if (ageMs < -CLOCK_SKEW_TOLERANCE_MS) {
        futureMtime.push(
          `${channel} (access.json mtime ${Math.round(-ageMs / 1000)}s in the future)`
        );
        continue;
      }
      // Codex round-9 LOW: use `>=` to capture the exact 5s boundary
      // instead of silently passing it. Heuristic: flag stale if mtime
      // is between RUNTIME_TTL_MS (5s) and 1h ago.
      if (ageMs >= 5_000 && ageMs < 3_600_000) {
        stale.push(`${channel} (access.json modified ${Math.round(ageMs / 1000)}s ago)`);
      }
    } catch {
      /* file missing → handled by other checks */
    }
  }
  if (futureMtime.length > 0) {
    return {
      id: "scope-stale",
      label: "Scope staleness",
      status: "warn",
      message: `clock skew detected: ${futureMtime.join("; ")}`,
      hint: "Governance file mtime is in the future — possible NTP issue or host clock adjustment. Stale-detection heuristics rely on monotonic local time.",
    };
  }
  if (stale.length > 0) {
    return {
      id: "scope-stale",
      label: "Scope staleness",
      status: "info",
      message: `recent governance edit: ${stale.join("; ")}`,
      hint: "The runtime cache may serve a snapshot up to 5s old; if you JUST edited access.json, wait or run /mcp restart to force a re-read.",
    };
  }
  return {
    id: "scope-stale",
    label: "Scope staleness",
    status: "ok",
    message: "no recent governance edits detected",
  };
}

/**
 * scope-owner-assertion — UX safety: when the agent is acting as
 * channel owner (identity=owner + trust file present), surface that
 * fact so the user remembers they granted full-channel memory access.
 * Plan line 561.
 */
export function checkScopeOwnerAssertion(
  workspace: string
): DiagnosticCheck {
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-owner-assertion",
      label: "Scope owner assertion",
      status: "off",
      message: "config unreadable",
    };
  }
  if (!cfg.scope) {
    return {
      id: "scope-owner-assertion",
      label: "Scope owner assertion",
      status: "off",
      message: "scope not configured",
    };
  }
  const owners: string[] = [];
  for (const channel of ["whatsapp"] as const) {
    const sc = cfg.scope[channel];
    if (!sc || sc.identity !== "owner") continue;
    // Phase 8 / Codex round-1 HIGH #7: use the same workspace-bound
    // trust predicate the resolver consults so the doctor row agrees
    // with the actual unlock state. Building the legacy direct path
    // here would surface "acting as owner" even when the resolver
    // ignores it (hard cutover semantics).
    if (isOwnerTrusted(workspace, channel, "owner")) {
      owners.push(channel);
    }
  }
  if (owners.length === 0) {
    return {
      id: "scope-owner-assertion",
      label: "Scope owner assertion",
      status: "ok",
      message: "agent not acting as owner for any channel",
    };
  }
  return {
    id: "scope-owner-assertion",
    label: "Scope owner assertion",
    status: "info",
    message: `agent acting as owner for: ${owners.join(", ")}`,
    hint: "Trust file + identity=owner grants the agent full memory access for this channel's chunks. Revoke via: rm <trust-file> AND /agent:scope wizard to set identity=auto.",
  };
}

/**
 * scope-schema-drift — detect when upstream access.json or messages.db
 * schemas have unrecognized fields/columns. Phase 4a-2.6 v9 implemented
 * the messages.db schema check (rejected on unknown columns). This
 * doctor check surfaces the same condition so the user knows there
 * may be silent loss of per-chat indexing after an upstream upgrade.
 * Plan line 561.
 */
export function checkScopeSchemaDrift(
  workspace: string
): DiagnosticCheck {
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-schema-drift",
      label: "Scope schema drift",
      status: "off",
      message: "config unreadable",
    };
  }
  if (!cfg.scope) {
    return {
      id: "scope-schema-drift",
      label: "Scope schema drift",
      status: "off",
      message: "scope not configured",
    };
  }
  const drifts: string[] = [];
  // Codex round-9 BUG fix: previously a single broad `try/catch`
  // swallowed BOTH lazy-require failures AND schema probe failures,
  // returning silent `ok` even when imports broke in a packaged dist
  // layout. v10 splits the require step from the probe step: a require
  // failure surfaces as `warn` ("probe unavailable") so the user knows
  // we couldn't check. A probe failure (handle null on existing file)
  // remains `warn` ("unsupported schema").
  let openMessagesDb:
    | ((channelDir: string) => { close: () => void } | null)
    | null = null;
  let resolveWhatsappChannelDir:
    | ((c: unknown, ws?: string) => string | null)
    | null = null;
  try {
    openMessagesDb = require("./scope/messages-db.ts").openMessagesDb;
    resolveWhatsappChannelDir =
      require("./scope/runtime.ts").resolveWhatsappChannelDir;
  } catch (err) {
    return {
      id: "scope-schema-drift",
      label: "Scope schema drift",
      status: "warn",
      message: `probe unavailable: ${
        err instanceof Error ? err.message : String(err)
      }`,
      hint: "Schema-drift detection requires the messages-db reader to load. If this fires on a packaged dist, that's a packaging bug — drift can no longer be detected by doctor until fixed.",
    };
  }
  for (const channel of ["whatsapp"] as const) {
    const sc = cfg.scope[channel];
    if (!sc || !sc.mode || sc.mode === "off") continue;
    try {
      const channelDir = resolveWhatsappChannelDir!(cfg, workspace);
      if (channelDir) {
        const handle = openMessagesDb!(channelDir);
        if (!handle) {
          // Could be missing OR schema mismatch. Distinguish by
          // checking the file actually exists.
          const dbPath = path.join(channelDir, "messages.db");
          if (fs.existsSync(dbPath)) {
            drifts.push(`${channel} messages.db unsupported schema`);
          }
        } else {
          handle.close();
        }
      }
    } catch (err) {
      // Probe-time failure on this specific channel (corrupt DB,
      // permission denied). Surface as a per-channel drift entry so
      // the user knows we tried and couldn't.
      drifts.push(
        `${channel} probe failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
  if (drifts.length > 0) {
    return {
      id: "scope-schema-drift",
      label: "Scope schema drift",
      status: "warn",
      message: drifts.join("; "),
      hint: "Upstream schema changed in a way ClawCode doesn't recognize. Per-chat indexing is paused for this channel until support is added. File issue at github.com/crisandrews/ClawCode/issues.",
    };
  }
  return {
    id: "scope-schema-drift",
    label: "Scope schema drift",
    status: "ok",
    message: "no schema drift detected",
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const EXEC_GATE_CHANNELS: ChannelName[] = [
  "whatsapp",
  "telegram",
  "discord",
  "imessage",
  "webchat",
];

/**
 * Surface per-channel exec-gate state alongside the read-scope status
 * row. Distinguishes `mode` (off / shadow / enforce), `policy`
 * (denylist / allowlist), tool-set source (custom vs defaults), and
 * the `<channel>-exec` trust file presence.
 *
 * Info severity: the gate is opt-in and "off" is a legitimate state
 * (matches the read-scope plan's per-channel opt-in posture).
 */
export function checkScopeExecGateStatus(workspace: string): DiagnosticCheck {
  let cfg;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return {
      id: "scope-execgate-status",
      label: "Scope execGate status",
      status: "off",
      message: "config unreadable",
    };
  }
  if (!cfg.scope) {
    return {
      id: "scope-execgate-status",
      label: "Scope execGate status",
      status: "off",
      message: "Channel scope not configured",
    };
  }
  const rows: string[] = [];
  let anyArmed = false;
  for (const channel of EXEC_GATE_CHANNELS) {
    if (!cfg.scope[channel]) continue;
    const cfgGate = (cfg.scope[channel] as { execGate?: unknown }).execGate;
    if (cfgGate === undefined) continue; // channel configured but no execGate block
    const eg = execGateConfigForChannel(cfg.scope, channel);
    if (eg.mode === "off") {
      rows.push(`${channel}: off`);
      continue;
    }
    anyArmed = true;
    // Tool-set source: defaults vs custom. Defaults applied when raw
    // tools field is omitted/empty; if the raw user list is non-empty
    // and differs from defaults, surface that.
    const defaults =
      eg.policy === "allowlist"
        ? DEFAULT_ALLOWLIST_TOOLS
        : DEFAULT_DENYLIST_TOOLS;
    const isDefault =
      eg.tools.length === defaults.length &&
      defaults.every((t) => eg.tools.includes(t));
    const toolDesc = isDefault ? "defaults" : `custom(${eg.tools.length})`;
    // Trust file: report VALIDITY (same predicate the resolver uses)
    // not just file presence. Codex Step 3 round-1 MEDIUM: a present-
    // but-invalid trust file (wrong mode, wrong uid, symlink) would
    // surface `trust=yes` in the doctor row while the resolver kept
    // gating the call — misleading.
    //
    // `isOwnerTrusted(channel, "exec")` mirrors the same lstat + uid
    // + mode 0o077 check the resolver consults via `effects.isOwnerTrusted`.
    let trustValid = false;
    let trustFileExists = false;
    try {
      const tp = trustFilePath(workspace, channel, "exec");
      trustFileExists = fs.existsSync(tp);
      trustValid = isOwnerTrusted(workspace, channel, "exec");
    } catch {
      /* ignore */
    }
    // Distinguish three cases for the user: not present / present-but-invalid / valid.
    const trustLabel = trustValid
      ? "yes"
      : trustFileExists
        ? "invalid"
        : "no";
    rows.push(
      `${channel}: ${eg.mode}/${eg.policy}/${toolDesc}/trust=${trustLabel}`
    );
  }
  if (rows.length === 0) {
    return {
      id: "scope-execgate-status",
      label: "Scope execGate status",
      status: "off",
      message: "no channels have execGate configured",
      hint: "Run `/agent:scope wizard` to opt in to execution-gate protection for a paired channel.",
    };
  }
  return {
    id: "scope-execgate-status",
    label: "Scope execGate status",
    status: "info",
    message: rows.join("; "),
    hint: anyArmed
      ? "ExecGate active: destructive tools blocked for non-owner-inbound turns within the lookback window. Native shell bypass (manual terminal commands) is unaffected — that lives at the OS layer."
      : undefined,
  };
}

/**
 * Surface recent shadow-mode would-block events from
 * `memory/.execgate-shadow.jsonl`. Useful right before the user flips
 * shadow → enforce: they get a count + earliest+latest timestamps so
 * they can review what enforce would have blocked.
 *
 * `warn` severity when there are recent events (within last 7 days);
 * `ok` when there are none; `off` when shadow log doesn't exist.
 */
export function checkScopeExecGateShadowEvents(
  workspace: string
): DiagnosticCheck {
  const logPath = path.join(workspace, "memory", ".execgate-shadow.jsonl");
  if (!fs.existsSync(logPath)) {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "off",
      message: "no shadow log (no shadow events recorded)",
    };
  }
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "off",
      message: "shadow log unreadable",
    };
  }
  if (!stat.isFile()) {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "off",
      message: "shadow log path is not a regular file",
    };
  }
  let body = "";
  try {
    body = fs.readFileSync(logPath, "utf-8");
  } catch {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "off",
      message: "shadow log read failed",
    };
  }
  const lines = body.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "ok",
      message: "shadow log present but empty",
    };
  }
  let firstTs: string | null = null;
  let lastTs: string | null = null;
  let parsedCount = 0;
  let channelMix = new Set<string>();
  let toolMix = new Set<string>();
  // Parse each line defensively — a corrupt entry shouldn't crash doctor.
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const ts = typeof obj.ts === "string" ? obj.ts : null;
      if (!ts) continue;
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
      parsedCount++;
      if (typeof obj.channel === "string") channelMix.add(obj.channel);
      if (typeof obj.toolName === "string") toolMix.add(obj.toolName);
    } catch {
      /* skip malformed line */
    }
  }
  if (parsedCount === 0) {
    return {
      id: "scope-execgate-shadow-events",
      label: "Scope execGate shadow events",
      status: "warn",
      message: `${lines.length} non-empty line(s) but none parseable`,
      hint: "The shadow log appears corrupt. Inspect memory/.execgate-shadow.jsonl manually.",
    };
  }
  // 7-day recency window.
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const nowIso = new Date().toISOString();
  const cutoffIso = new Date(Date.now() - sevenDaysMs).toISOString();
  const recent = lastTs !== null && lastTs >= cutoffIso;
  const summary = `${parsedCount} event(s) (${Array.from(channelMix).join(",") || "?"}; tools=${Array.from(toolMix).slice(0, 5).join(",") || "?"}${toolMix.size > 5 ? "…" : ""}; first=${firstTs ?? "?"}; last=${lastTs ?? "?"})`;
  return {
    id: "scope-execgate-shadow-events",
    label: "Scope execGate shadow events",
    status: recent ? "warn" : "info",
    message: summary,
    hint: recent
      ? "Review these events before flipping to enforce. If they look benign, run `/agent:scope wizard` to upgrade. If unexpected, investigate the channel/sender combo before enforcing."
      : "No recent shadow events. Safe to consider flipping shadow → enforce via `/agent:scope wizard`.",
  };
}

/**
 * Phase 8 Step 2: detect pre-1.7.0 flat-layout legacy trust markers under
 * `<scope-trust-dir>/<channel>-{owner,exec}`. Reports a warn with the
 * exact paths + an `rm` recovery hint until the user removes them. The
 * 1.7+ workspace-bound layout is `<scope-trust-dir>/<fingerprint>/...`
 * so any FILE at the direct-child level is a 1.6 leftover.
 *
 * Codex Phase 8 Step 2 pre-impl Q3 semantics:
 *   - Base dir absent → "ok" (clean post-1.7 install, no migration debt).
 *   - Base dir is a symlink → advisory "warn" (don't follow — security boundary).
 *   - Walk direct children only (no recursion).
 *   - Match `<channel>-owner` or `<channel>-exec` exactly.
 *   - Gate each match through `legacyGlobalTrustExists` so stale 0o644
 *     leftovers or symlinked markers don't surface noise.
 *   - Hint includes the literal `rm` command the user should run.
 */
export function checkScopeTrustLegacy(_workspace: string): DiagnosticCheck {
  const base = trustDirBase();
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(base);
  } catch {
    return {
      id: "scope-trust-legacy",
      label: "Scope trust legacy files",
      status: "ok",
      message: "no scope-trust dir (clean post-1.7 state)",
    };
  }
  if (stat.isSymbolicLink()) {
    return {
      id: "scope-trust-legacy",
      label: "Scope trust legacy files",
      status: "warn",
      message: `scope-trust dir is a symlink (${base}) — not following`,
      hint:
        "If you intentionally symlinked this dir, ignore. Otherwise replace it with a regular directory: " +
        `rm "${base}" && mkdir -p "${base}" && chmod 700 "${base}"`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      id: "scope-trust-legacy",
      label: "Scope trust legacy files",
      status: "warn",
      message: `scope-trust path exists but is not a directory: ${base}`,
      hint: `Remove the non-directory and re-run /agent:scope wizard: rm "${base}"`,
    };
  }

  // Direct children only — no recursion. The 1.7+ layout puts files
  // under <fingerprint>/<channel>-<suffix>, so direct-level FILES are
  // the 1.6 legacy artifacts we're looking for.
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return {
      id: "scope-trust-legacy",
      label: "Scope trust legacy files",
      status: "warn",
      message: `scope-trust dir unreadable: ${base}`,
      hint: "Check filesystem permissions on the scope-trust dir.",
    };
  }

  const FLAT_NAME = /^([a-z]+)-(owner|exec)$/;
  const detected: string[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue; // 1.7+ fingerprint subdirs are dirs — skip
    const m = e.name.match(FLAT_NAME);
    if (!m) continue;
    const channel = m[1] as ChannelName;
    const suffix = m[2] as "owner" | "exec";
    // Gate through the same predicate the resolver would use under 1.6
    // semantics. Skip stale 0o644 leftovers + symlinked markers so we
    // don't surface noise for files that wouldn't have unlocked anyway.
    if (!legacyGlobalTrustExists(channel, suffix)) continue;
    detected.push(path.join(base, e.name));
  }

  if (detected.length === 0) {
    return {
      id: "scope-trust-legacy",
      label: "Scope trust legacy files",
      status: "ok",
      message: "no 1.6 legacy trust files detected",
    };
  }

  const list = detected.map((p) => `  ${p}`).join("\n");
  const rmCmd = `rm -f ${detected.map((p) => `"${p}"`).join(" ")}`;
  return {
    id: "scope-trust-legacy",
    label: "Scope trust legacy files",
    status: "warn",
    message: `${detected.length} legacy global trust file(s) detected (1.6 layout — no longer unlock in 1.7+):\n${list}`,
    hint:
      "These files no longer grant trust. Run `/agent:scope wizard` from each workspace where you want trust re-granted, then remove the legacy files: " +
      rmCmd,
  };
}

export async function runDoctor(
  workspace: string
): Promise<DiagnosticReport> {
  const checks: DiagnosticCheck[] = [];
  checks.push(checkConfig(workspace));
  checks.push(checkIdentity(workspace));
  checks.push(checkMemoryDir(workspace));
  checks.push(checkSqlite(workspace));
  checks.push(checkQmd(workspace));
  checks.push(checkBootstrap(workspace));
  checks.push(await checkHttpBridge(workspace));
  checks.push(checkMessaging(workspace));
  checks.push(checkDreaming(workspace));
  checks.push(checkCronRegistry(workspace));
  checks.push(checkJq());
  checks.push(...(await checkComputerControl(workspace)));
  checks.push(checkScopePreEnforceAudit(workspace));
  checks.push(checkScopeBypasses(workspace));
  checks.push(checkScopeQuarantinePending(workspace));
  checks.push(checkScopeIndexerHealth(workspace));
  checks.push(checkScopeStatus(workspace));
  checks.push(checkScopeWizardAvailable(workspace));
  // Phase 5 ship-readiness round-8 follow-up
  checks.push(checkScopeStale(workspace));
  checks.push(checkScopeOwnerAssertion(workspace));
  checks.push(checkScopeSchemaDrift(workspace));
  // Phase 7 Step 3: execGate per-channel status + shadow-event review.
  checks.push(checkScopeExecGateStatus(workspace));
  checks.push(checkScopeExecGateShadowEvents(workspace));
  // Phase 8 Step 2: 1.6 → 1.7 trust-file migration advisory.
  checks.push(checkScopeTrustLegacy(workspace));

  const summary = { ok: 0, warn: 0, error: 0, info: 0, off: 0 };
  for (const c of checks) summary[c.status]++;

  return {
    workspace,
    ranAt: new Date().toISOString(),
    checks,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Fixes — safe, idempotent, no human judgment required
// ---------------------------------------------------------------------------

/** Create memory/ if missing. */
function fixMemoryDir(workspace: string): FixResult {
  const memoryDir = path.join(workspace, "memory");
  if (fs.existsSync(memoryDir)) {
    return { id: "memory-dir", applied: false, message: "already exists" };
  }
  try {
    fs.mkdirSync(memoryDir, { recursive: true });
    fs.mkdirSync(path.join(memoryDir, ".dreams"), { recursive: true });
    return { id: "memory-dir", applied: true, message: "created memory/ and memory/.dreams/" };
  } catch (err) {
    return {
      id: "memory-dir",
      applied: false,
      message: `failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Rebuild the SQLite index (sync). Safe — sync is idempotent. */
function fixSqliteSync(workspace: string): FixResult {
  try {
    const db = new MemoryDB(workspace);
    const result = db.sync();
    db.close();
    return {
      id: "sqlite",
      applied: true,
      message: `indexed ${result.indexed}, unchanged ${result.unchanged}, removed ${result.removed}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: "sqlite",
      applied: false,
      message:
        `sync failed: ${message.split("\n")[0]}` +
        (classifySqliteError(message) === "native-module" ? ` — ${sqliteFailureHint(message)}` : ""),
    };
  }
}

/**
 * QMD backend only: re-point plugin-managed collections at this workspace
 * and force one refresh (`qmd update` + `qmd embed`). Waits up to
 * `waitMs`; a longer embed keeps running in the background.
 */
async function fixQmd(workspace: string, waitMs = 60_000): Promise<FixResult> {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig(workspace);
  } catch {
    return { id: "qmd", applied: false, message: "config unreadable" };
  }
  if (cfg.memory.backend !== "qmd") return { id: "qmd", applied: false, message: "backend is not qmd" };
  if (!QmdManager.isAvailable(cfg.memory.qmd?.command ?? "qmd")) {
    return { id: "qmd", applied: false, message: "qmd binary not available" };
  }
  try {
    const mgr = new QmdManager(workspace, cfg);
    const checks = mgr.ensureCollections();
    const bad = checks.filter((c) => c.ok === false).map((c) => c.name);
    const refresh = mgr.refresh({ force: true, reason: "doctor-fix" });
    const outcome = await Promise.race([
      refresh,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs).unref?.()),
    ]);
    const collections = bad.length > 0 ? `collections still wrong: ${bad.join(", ")}` : "collections point at this workspace";
    if (outcome === null) return { id: "qmd", applied: true, message: `${collections}; refresh still running in the background` };
    if (!outcome.ran) return { id: "qmd", applied: bad.length === 0, message: `${collections}; refresh skipped (${outcome.skipped})` };
    return {
      id: "qmd",
      applied: outcome.ok === true,
      message: `${collections}; ${outcome.ok ? "re-indexed and embedded" : `refresh failed: ${outcome.error}`}`,
    };
  } catch (err) {
    return { id: "qmd", applied: false, message: `failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Delete BOOTSTRAP.md if identity looks filled in (bootstrap already complete). */
function fixStaleBootstrap(workspace: string): FixResult {
  const bootstrapPath = path.join(workspace, "BOOTSTRAP.md");
  if (!fs.existsSync(bootstrapPath)) {
    return { id: "bootstrap", applied: false, message: "no BOOTSTRAP.md to remove" };
  }
  // Only remove if the identity check would say "filled"
  const identityPath = path.join(workspace, "IDENTITY.md");
  let identityFilled = false;
  try {
    const content = fs.readFileSync(identityPath, "utf-8");
    identityFilled =
      !!content.match(/\*\*Name:\*\*\s*([^\s<][^\n]+)/) &&
      !content.includes("Replace this with");
  } catch {}

  if (!identityFilled) {
    return {
      id: "bootstrap",
      applied: false,
      message: "IDENTITY.md not yet filled — keeping BOOTSTRAP.md",
    };
  }

  try {
    fs.unlinkSync(bootstrapPath);
    return { id: "bootstrap", applied: true, message: "removed stale BOOTSTRAP.md" };
  } catch (err) {
    return {
      id: "bootstrap",
      applied: false,
      message: `failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runDoctorFix(
  workspace: string
): Promise<FixReport> {
  const fixes: FixResult[] = [];
  fixes.push(fixMemoryDir(workspace));
  fixes.push(fixSqliteSync(workspace));
  fixes.push(await fixQmd(workspace));
  fixes.push(fixStaleBootstrap(workspace));

  const postCheck = await runDoctor(workspace);
  return {
    workspace,
    ranAt: new Date().toISOString(),
    fixes,
    postCheck,
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const ICONS: Record<CheckStatus, string> = {
  ok: "✅",
  warn: "⚠️",
  error: "❌",
  info: "ℹ️",
  off: "⏸️",
};

export function formatReport(report: DiagnosticReport): string {
  const lines: string[] = [];
  lines.push("🩺 Agent Diagnostics");
  lines.push("");
  const labelWidth = Math.max(
    ...report.checks.map((c) => c.label.length),
    12
  );
  for (const c of report.checks) {
    const padded = c.label.padEnd(labelWidth);
    lines.push(`${ICONS[c.status]}  ${padded}  ${c.message}`);
    if (c.hint && c.status !== "ok" && c.status !== "info") {
      lines.push(`   ${" ".repeat(labelWidth)}  → ${c.hint}`);
    }
  }
  lines.push("");
  const s = report.summary;
  const hasProblems = s.error > 0 || s.warn > 0;
  if (!hasProblems) {
    lines.push("All checks passed. Nothing to fix.");
  } else {
    const parts: string[] = [];
    if (s.error > 0) parts.push(`${s.error} error${s.error > 1 ? "s" : ""}`);
    if (s.warn > 0) parts.push(`${s.warn} warning${s.warn > 1 ? "s" : ""}`);
    lines.push(`${parts.join(", ")}. Run \`/agent:doctor --fix\` to attempt auto-repair.`);
  }
  return lines.join("\n");
}

export function formatFixReport(report: FixReport): string {
  const lines: string[] = [];
  lines.push("🔧 Doctor fix");
  lines.push("");
  const applied = report.fixes.filter((f) => f.applied);
  const skipped = report.fixes.filter((f) => !f.applied);
  if (applied.length === 0) {
    lines.push("No fixes applied (nothing auto-fixable).");
  } else {
    for (const f of applied) lines.push(`✅ ${f.id}: ${f.message}`);
  }
  if (skipped.length > 0) {
    lines.push("");
    lines.push("Skipped:");
    for (const f of skipped) lines.push(`⏸️  ${f.id}: ${f.message}`);
  }
  lines.push("");
  lines.push("--- Post-fix diagnostics ---");
  lines.push("");
  lines.push(formatReport(report.postCheck));
  return lines.join("\n");
}
