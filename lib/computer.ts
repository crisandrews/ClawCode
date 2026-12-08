/**
 * Computer control (browser + Mac) — shared conventions for `/agent:computer`.
 *
 * The setup itself is performed by `skills/computer/scripts/computer.sh`
 * (bash, macOS). This module mirrors that script's names, paths and pinned
 * versions so `/agent:doctor` inspects exactly what the setup wrote, and it
 * adds read-only probes: launchd job state, CDP reachability, the private
 * Peekaboo version and the Playwright MCP registration.
 *
 * Nothing in this module writes files or changes system state.
 */

import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { execFileSync } from "child_process";
import { slugifyWorkspace } from "./service-generator.ts";

/** Pinned versions and defaults. Keep in sync with computer.sh (a test enforces it). */
export const COMPUTER_DEFAULTS = {
  port: 19222,
  mcpName: "playwright",
  playwrightMcpVersion: "0.0.86",
  playwrightCoreVersion: "1.63.0",
  peekabooVersion: "4.9.10",
  peekabooTeamId: "FWJYW4S8P8",
} as const;

/**
 * `integrated` = Claude in Chrome + built-in computer use (option A).
 * `separate`   = own Chrome over CDP + Playwright, private Peekaboo (option B).
 * `both`       = B for autonomous work, A when the human is at the terminal.
 */
export type ComputerMode = "off" | "integrated" | "separate" | "both";

/** The `computer` block of agent-config.json (written by the skill via agent_config). */
export interface ComputerConfig {
  mode?: ComputerMode;
  slug?: string;
  /** `mcp: false` = the owner skipped the Playwright MCP (scripts only). */
  browser?: { enabled?: boolean; port?: number; mcp?: boolean; mcpName?: string };
  peekaboo?: { enabled?: boolean; version?: string };
}

export interface ComputerPaths {
  slug: string;
  /** launchd label of the agent's own Chrome. */
  label: string;
  plist: string;
  clawcodeHome: string;
  profileDir: string;
  /** Records which workspace owns the slug (prevents two agents sharing a profile). */
  ownerFile: string;
  toolsDir: string;
  logDir: string;
  outLog: string;
  errLog: string;
  peekabooPrefix: string;
  peekabooBin: string;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** `~/.clawcode/browser/tools` holds the shared playwright-core: never a profile. */
const RESERVED_SLUG = "tools";

export function isValidComputerSlug(slug: string): boolean {
  return slug !== RESERVED_SLUG && SLUG_RE.test(slug);
}

export function computerSlug(workspace: string): string {
  const slug = slugifyWorkspace(workspace);
  return slug === RESERVED_SLUG ? `${slug}-agent` : slug;
}

export function computerPaths(
  workspace: string,
  opts: { slug?: string; home?: string; clawcodeHome?: string } = {}
): ComputerPaths {
  const home = opts.home ?? os.homedir();
  const slug = opts.slug && isValidComputerSlug(opts.slug) ? opts.slug : computerSlug(workspace);
  const clawcodeHome = opts.clawcodeHome ?? path.join(home, ".clawcode");
  const label = `com.clawcode.chrome-${slug}`;
  const browserRoot = path.join(clawcodeHome, "browser");
  const logDir = path.join(clawcodeHome, "logs");
  const peekabooPrefix = path.join(clawcodeHome, "peekaboo");
  return {
    slug,
    label,
    plist: path.join(home, "Library", "LaunchAgents", `${label}.plist`),
    clawcodeHome,
    profileDir: path.join(browserRoot, slug),
    ownerFile: path.join(browserRoot, `${slug}.owner`),
    toolsDir: path.join(browserRoot, "tools"),
    logDir,
    outLog: path.join(logDir, `chrome-${slug}.out.log`),
    errLog: path.join(logDir, `chrome-${slug}.err.log`),
    peekabooPrefix,
    peekabooBin: path.join(peekabooPrefix, "node_modules", ".bin", "peekaboo"),
  };
}

// ---------------------------------------------------------------------------
// LaunchAgent plist parsing
// ---------------------------------------------------------------------------

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Read a plist as XML text (converts binary plists with plutil when available). */
export function readPlistXml(file: string): string | undefined {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  if (raw.subarray(0, 6).toString("latin1") !== "bplist") return raw.toString("utf-8");
  try {
    return execFileSync("plutil", ["-convert", "xml1", "-o", "-", file], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** The ProgramArguments strings of a launchd plist (XML form). */
export function parsePlistProgramArguments(xml: string): string[] {
  const m = xml.match(/<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!m) return [];
  const out: string[] = [];
  const re = /<string>([\s\S]*?)<\/string>/g;
  let s: RegExpExecArray | null;
  while ((s = re.exec(m[1])) !== null) out.push(xmlUnescape(s[1]));
  return out;
}

export function plistCdpPort(xml: string): number | undefined {
  for (const arg of parsePlistProgramArguments(xml)) {
    const m = /^--remote-debugging-port=(\d{1,5})$/.exec(arg);
    if (m) {
      const port = Number(m[1]);
      if (port > 0 && port <= 65535) return port;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Read-only probes
// ---------------------------------------------------------------------------

export interface LaunchdJobState {
  loaded: boolean;
  running: boolean;
  pid?: number;
}

/** Parse `launchctl print gui/<uid>/<label>` output (first-level state/pid lines). */
export function parseLaunchctlPrint(out: string): LaunchdJobState {
  const state = /^\s*state = (\S+)/m.exec(out)?.[1];
  const pidText = /^\s*pid = (\d+)/m.exec(out)?.[1];
  const pid = pidText ? Number(pidText) : undefined;
  return { loaded: true, running: state === "running" || pid !== undefined, pid };
}

export function launchdJobState(label: string): LaunchdJobState {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  try {
    const out = execFileSync("launchctl", ["print", `gui/${uid}/${label}`], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseLaunchctlPrint(out);
  } catch {
    return { loaded: false, running: false };
  }
}

export interface CdpProbe {
  ok: boolean;
  browser?: string;
  error?: string;
}

/** GET http://127.0.0.1:<port>/json/version — the same check the setup prints. */
export function probeCdp(port: number, timeoutMs = 1500): Promise<CdpProbe> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/json/version", method: "GET", timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk) => {
          if (body.length < 65536) body += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve({ ok: false, error: `HTTP ${res.statusCode}` });
            return;
          }
          try {
            const parsed = JSON.parse(body);
            const browser = typeof parsed.Browser === "string" ? parsed.Browser : undefined;
            if (!browser && typeof parsed.webSocketDebuggerUrl !== "string") {
              resolve({ ok: false, error: "not a CDP endpoint" });
              return;
            }
            resolve({ ok: true, browser });
          } catch {
            resolve({ ok: false, error: "invalid JSON from /json/version" });
          }
        });
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => resolve({ ok: false, error: err.code || err.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
    req.end();
  });
}

/** "Peekaboo 4.9.10 (HEAD/abc, built: …)" → "4.9.10". */
export function parsePeekabooVersion(text: string): string | undefined {
  return /Peekaboo\s+v?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/.exec(text)?.[1];
}

export interface PeekabooProbe {
  ok: boolean;
  version?: string;
  error?: string;
}

export function readPeekabooVersion(bin: string, timeoutMs = 8000): PeekabooProbe {
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const version = parsePeekabooVersion(out);
    return version ? { ok: true, version } : { ok: false, error: "unrecognized --version output" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.split("\n")[0] : String(err) };
  }
}

// ---------------------------------------------------------------------------
// MCP registration lookup (read-only; never prints env or secrets)
// ---------------------------------------------------------------------------

export interface McpRegistration {
  scope: "local" | "project" | "user";
  command?: string;
  args: string[];
}

/** Claude Code's global config file: $CLAUDE_CONFIG_DIR/.claude.json or ~/.claude.json. */
export function claudeConfigFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? path.join(dir, ".claude.json") : path.join(home, ".claude.json");
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

function toRegistration(scope: McpRegistration["scope"], entry: any): McpRegistration | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  return {
    scope,
    command: typeof entry.command === "string" ? entry.command : undefined,
    args: Array.isArray(entry.args) ? entry.args.filter((a: unknown) => typeof a === "string") : [],
  };
}

/** Same precedence as Claude Code: local (per project) > project (.mcp.json) > user. */
export function findMcpRegistration(
  workspace: string,
  name: string,
  opts: { configFile?: string } = {}
): McpRegistration | undefined {
  const global = readJson(opts.configFile ?? claudeConfigFile());
  const keys = new Set<string>([workspace, path.resolve(workspace)]);
  try {
    keys.add(fs.realpathSync(workspace));
  } catch {}
  for (const key of keys) {
    const hit = toRegistration("local", global?.projects?.[key]?.mcpServers?.[name]);
    if (hit) return hit;
  }
  const project = toRegistration("project", readJson(path.join(workspace, ".mcp.json"))?.mcpServers?.[name]);
  if (project) return project;
  return toRegistration("user", global?.mcpServers?.[name]);
}

/** The `--cdp-endpoint` value of a Playwright MCP command line, if any. */
export function cdpEndpointFromArgs(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cdp-endpoint") return args[i + 1];
    const m = /^--cdp-endpoint=(.+)$/.exec(args[i]);
    if (m) return m[1];
  }
  return undefined;
}

/** "~/…" for display when the path is under the home directory. */
export function tildify(p: string, home = os.homedir()): string {
  return home && (p === home || p.startsWith(home + path.sep)) ? "~" + p.slice(home.length) : p;
}
