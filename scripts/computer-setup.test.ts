// Tests for skills/computer/scripts/computer.sh (the /agent:computer helper).
//
// Every external tool with side effects (launchctl, curl, npm, npx, claude,
// codesign, spctl, lsof, sw_vers, uname, pgrep) is replaced by a stub on PATH
// and HOME points at a temporary directory, so nothing here can load a real
// LaunchAgent, reach the network, register an MCP or touch the real home.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMPUTER_DEFAULTS, computerPaths } from "../lib/computer.ts";
import { slugifyWorkspace } from "../lib/service-generator.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, "../skills/computer/scripts/computer.sh");
const SMOKE = path.resolve(here, "../skills/computer/scripts/cdp-smoke.mjs");
const isDarwin = process.platform === "darwin";

const STUBS: Record<string, string> = {
  launchctl: String.raw`#!/bin/bash
echo "launchctl $*" >> "$STUB_STATE/calls.log"
st="$STUB_STATE/launchd"; mkdir -p "$st"
case "$1" in
  print)
    case "$2" in
      gui/*/*) label="${"$"}{2#gui/*/}"
        if [ -f "$st/$label.loaded" ]; then
          echo "$2 = {"
          if [ -f "$st/$label.stopped" ]; then echo "	state = not running"; else echo "	state = running"; echo "	pid = ${"$"}{STUB_PID:-4242}"; fi
          echo "}"; exit 0
        fi
        echo "Could not find service \"$label\"" >&2; exit 113 ;;
      gui/*) exit 0 ;;
    esac ;;
  bootstrap) label="$(basename "$3" .plist)"
    [ -f "$st/$label.loaded" ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }
    cp "$3" "$st/$label.loaded"; rm -f "$st/$label.stopped"; exit 0 ;;
  bootout) label="${"$"}{2#gui/*/}"
    [ -f "$st/$label.loaded" ] || { echo "Boot-out failed: 3: No such process" >&2; exit 3; }
    rm -f "$st/$label.loaded" "$st/$label.stopped"; exit 0 ;;
  kickstart) for a in "$@"; do case "$a" in gui/*/*) rm -f "$st/${"$"}{a#gui/*/}.stopped" ;; esac; done; exit 0 ;;
esac
exit 0
`,
  lsof: String.raw`#!/bin/bash
port=""; for a in "$@"; do case "$a" in -iTCP:*) port="${"$"}{a#-iTCP:}" ;; esac; done
for f in "$STUB_STATE"/launchd/*.loaded; do
  [ -f "$f" ] || continue
  lbl="$(basename "$f" .loaded)"; [ -f "$STUB_STATE/launchd/$lbl.stopped" ] && continue
  grep -q -- "--remote-debugging-port=$port<" "$f" && { echo "${"$"}{STUB_PID:-4242}"; exit 0; }
done
exit 1
`,
  curl: String.raw`#!/bin/bash
echo "curl $*" >> "$STUB_STATE/calls.log"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; --max-time|--retry) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac
done
case "$url" in
  http://127.0.0.1:*/json/version)
    [ -n "${"$"}{STUB_CDP_DOWN:-}" ] && exit 7
    port="${"$"}{url#http://127.0.0.1:}"; port="${"$"}{port%%/*}"
    for f in "$STUB_STATE"/launchd/*.loaded; do
      [ -f "$f" ] || continue
      lbl="$(basename "$f" .loaded)"; [ -f "$STUB_STATE/launchd/$lbl.stopped" ] && continue
      if grep -q -- "--remote-debugging-port=$port<" "$f"; then
        printf '{\n   "Browser": "Chrome/999.0.0.0",\n   "Protocol-Version": "1.3",\n   "webSocketDebuggerUrl": "ws://127.0.0.1:%s/devtools/browser/x"\n}\n' "$port"; exit 0
      fi
    done
    exit 7 ;;
  *) src="$STUB_STATE/downloads/$(basename "$url")"; [ -f "$src" ] || exit 22
     if [ -n "$out" ]; then cp "$src" "$out"; else cat "$src"; fi; exit 0 ;;
esac
`,
  npm: String.raw`#!/bin/bash
echo "npm $*" >> "$STUB_STATE/calls.log"
[ "$1" = "--version" ] && { echo 11.0.0; exit 0; }
[ "$1" = "install" ] || exit 0
shift; prefix=""; pkg=""
while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift 2 ;; --*) shift ;; *) pkg="$1"; shift ;; esac; done
[ -n "${"$"}{STUB_NPM_FAIL:-}" ] && exit 1
name="${"$"}{pkg%@*}"; ver="${"$"}{pkg##*@}"
d="$prefix/node_modules/$name"; mkdir -p "$d" "$prefix/node_modules/.bin"
printf '{"name":"%s","version":"%s"}\n' "$name" "$ver" > "$d/package.json"
if [ "$name" = "@steipete/peekaboo" ]; then
  reported="${"$"}{STUB_PEEKABOO_REPORTS:-$ver}"
  cat > "$d/peekaboo" <<EOF
#!/bin/bash
case "\$1" in
  --version) echo "Peekaboo $reported (HEAD/test, built: now)" ;;
  permissions) echo "Screen Recording: granted"; echo "Accessibility: granted" ;;
esac
EOF
  echo '#!/usr/bin/env node' > "$d/peekaboo-mcp.js"
  chmod 644 "$d/peekaboo" "$d/peekaboo-mcp.js"   # like npm skipping the postinstall chmod
  ln -sf ../@steipete/peekaboo/peekaboo "$prefix/node_modules/.bin/peekaboo"
  ln -sf ../@steipete/peekaboo/peekaboo-mcp.js "$prefix/node_modules/.bin/peekaboo-mcp"
fi
exit 0
`,
  npx: `#!/bin/bash\necho "npx $*" >> "$STUB_STATE/calls.log"\nexit 0\n`,
  claude: String.raw`#!/bin/bash
echo "claude $* [cwd=$PWD]" >> "$STUB_STATE/calls.log"
d="$STUB_STATE/mcp"; mkdir -p "$d"
[ "$1" = "--version" ] && { echo "2.1.999 (Claude Code)"; exit 0; }
[ "$1" = "mcp" ] || exit 0
case "$2" in
  get) n="$3"; f="$d/$n"
    [ -f "$f" ] || { echo "No MCP server named \"$n\". Run \`claude mcp add\` to add one."; exit 1; }
    echo "$n:"; echo "  Scope: $(sed -n 1p "$f")"; echo "  Status: ✓ Connected"; echo "  Type: stdio"
    echo "  Command: $(sed -n 2p "$f")"; echo "  Args: $(sed -n 3p "$f")"; echo "  Environment:"; echo
    echo "To remove this server, run: claude mcp remove $n -s local"; exit 0 ;;
  add) shift 2; name=""
    while [ $# -gt 0 ]; do case "$1" in --scope|-s) shift 2 ;; --) shift; break ;; *) name="$1"; shift ;; esac; done
    [ -f "$d/$name" ] && { echo "MCP server $name already exists in local config"; exit 1; }
    cmd="$1"; shift
    { echo "Local config (private to you in this project)"; echo "$cmd"; echo "$*"; echo "cwd=$PWD"; } > "$d/$name"; exit 0 ;;
  remove) n="$3"; [ -f "$d/$n" ] || { echo "No MCP server named \"$n\" in local scope"; exit 1; }
    rm -f "$d/$n"; exit 0 ;;
esac
exit 0
`,
  codesign: String.raw`#!/bin/bash
echo "codesign $*" >> "$STUB_STATE/calls.log"
case " $* " in
  *" --verify "*) [ -n "${"$"}{STUB_CODESIGN_FAIL:-}" ] && exit 1; exit 0 ;;
  *" -dv "*) echo "Identifier=boo.peekaboo.peekaboo" >&2; echo "TeamIdentifier=${"$"}{STUB_TEAM:-FWJYW4S8P8}" >&2; exit 0 ;;
esac
exit 0
`,
  spctl: String.raw`#!/bin/bash
echo "spctl $*" >> "$STUB_STATE/calls.log"
echo "accepted" >&2
echo "source=${"$"}{STUB_SPCTL_SOURCE:-Notarized Developer ID}" >&2
echo "origin=Developer ID Application: OpenClaw Foundation (${"$"}{STUB_TEAM:-FWJYW4S8P8})" >&2
exit 0
`,
  sw_vers: `#!/bin/bash\necho "\${STUB_MACOS:-26.3}"\n`,
  uname: `#!/bin/bash\ncase "$1" in -m) echo arm64 ;; *) echo "\${STUB_UNAME:-Darwin}" ;; esac\n`,
  pgrep: `#!/bin/bash\nexit 1\n`,
};

interface Fixture {
  root: string;
  home: string;
  workspace: string;
  state: string;
  chrome: string;
  stubBin: string;
  /** Runs computer.sh for `ws` (default: this fixture's workspace). */
  run: (args: string[], env?: Record<string, string>, ws?: string) => { status: number | null; out: string };
  calls: () => string[];
  paths: () => Record<string, string>;
}

function fixture(t: any, name = "My Agent"): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "computer-setup-test-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, name);
  const stubBin = path.join(root, "stub-bin");
  const state = path.join(root, "state");
  for (const d of [home, workspace, stubBin, state, path.join(root, "tmp")]) fs.mkdirSync(d, { recursive: true });
  for (const [tool, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(stubBin, tool), body, { mode: 0o755 });
  const chrome = path.join(root, "Fake Chrome & Co", "Google Chrome");
  fs.mkdirSync(path.dirname(chrome), { recursive: true });
  fs.writeFileSync(chrome, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# AGENTS.md\n\nHouse rules.\n");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !["CLAUDE_PROJECT_DIR", "CLAWCODE_HOME", "CLAUDE_CONFIG_DIR"].includes(k)) baseEnv[k] = v;
  }
  Object.assign(baseEnv, {
    PATH: `${stubBin}:${process.env.PATH}`,
    HOME: home,
    STUB_STATE: state,
    TMPDIR: path.join(root, "tmp"),
    CLAWCODE_CDP_WAIT_SECONDS: "2",
  });
  // Safety net: the side-effecting tools must resolve to the stubs.
  for (const tool of ["launchctl", "curl", "npm", "npx", "claude", "codesign", "spctl"]) {
    const which = spawnSync("bash", ["-c", `command -v ${tool}`], { env: baseEnv, encoding: "utf8" }).stdout.trim();
    assert.equal(which, path.join(stubBin, tool), `${tool} must be stubbed`);
  }
  const run = (args: string[], env: Record<string, string> = {}, ws = workspace) => {
    const r = spawnSync("bash", [SCRIPT, ...args, "--workspace", ws], {
      env: { ...baseEnv, ...env },
      encoding: "utf8",
      cwd: ws,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const calls = () => {
    const f = path.join(state, "calls.log");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : [];
  };
  const paths = () => {
    const r = run(["paths"]);
    assert.equal(r.status, 0, r.out);
    return Object.fromEntries(r.out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };
  return { root, home, workspace, state, chrome, stubBin, run, calls, paths };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}
async function holdPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(s));
  });
}
async function bindable(port: number): Promise<boolean> {
  try {
    const s = await holdPort(port);
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}
const otherAgentPlist = (port: number) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n    <key>Label</key>\n    <string>com.clawcode.chrome-other</string>\n    <key>ProgramArguments</key>\n    <array>\n        <string>/x/Google Chrome</string>\n        <string>--remote-debugging-port=${port}</string>\n    </array>\n</dict>\n</plist>\n`;

// ---------------------------------------------------------------------------

test("paths and pinned versions mirror lib/computer.ts (one naming convention)", (t) => {
  const f = fixture(t);
  const p = f.paths();
  const ts = computerPaths(f.workspace, { home: f.home });
  assert.equal(p.slug, "my-agent");
  assert.equal(p.label, "com.clawcode.chrome-my-agent");
  for (const [k, v] of Object.entries({
    slug: ts.slug, label: ts.label, plist: ts.plist, profile: ts.profileDir, owner_file: ts.ownerFile,
    tools: ts.toolsDir, out_log: ts.outLog, err_log: ts.errLog, peekaboo_prefix: ts.peekabooPrefix, peekaboo_bin: ts.peekabooBin,
  })) assert.equal(p[k], v, k);
  assert.equal(Number(p.default_port), COMPUTER_DEFAULTS.port);
  assert.equal(p.mcp_name, COMPUTER_DEFAULTS.mcpName);
  assert.equal(p.playwright_mcp_version, COMPUTER_DEFAULTS.playwrightMcpVersion);
  assert.equal(p.playwright_core_version, COMPUTER_DEFAULTS.playwrightCoreVersion);
  assert.equal(p.peekaboo_version, COMPUTER_DEFAULTS.peekabooVersion);
  assert.equal(p.peekaboo_team, COMPUTER_DEFAULTS.peekabooTeamId);
  // Same slug rule as the always-on service (com.clawcode.<slug>).
  for (const name of ["Agent.Two", "ÑANDÚ agent", "--x--", "v2_bot"]) {
    const dir = path.join(f.root, name);
    fs.mkdirSync(dir);
    const r = spawnSync("bash", [SCRIPT, "paths", "--workspace", dir], { env: { ...process.env, HOME: f.home }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^slug=${slugifyWorkspace(dir)}$`, "m"), name);
  }
  assert.equal(f.run(["paths", "--slug", "Bad Slug"]).status, 2);
  // ~/.clawcode/browser/tools is the shared playwright-core, never a profile.
  const toolsWs = path.join(f.root, "tools");
  fs.mkdirSync(toolsWs);
  assert.match(f.run(["paths"], {}, toolsWs).out, /^slug=tools-agent$/m);
  assert.equal(computerPaths(toolsWs, { home: f.home }).slug, "tools-agent");
  assert.equal(computerPaths(toolsWs, { home: f.home, slug: "tools" }).slug, "tools-agent");
  assert.equal(f.run(["paths", "--slug", "tools"]).status, 2);
  assert.equal(f.run(["browser-install", "--port", "80"]).status, 2);
  assert.equal(f.run(["frobnicate"]).status, 2);
});

test("pick-port skips busy ports and ports reserved by other agents, and keeps this agent's port", async (t) => {
  const f = fixture(t);
  const base = await freePort();
  const held = await holdPort(base);
  t.after(() => held.close());
  const la = path.join(f.home, "Library", "LaunchAgents");
  fs.mkdirSync(la, { recursive: true });
  fs.writeFileSync(path.join(la, "com.clawcode.chrome-other.plist"), otherAgentPlist(base + 1));
  let expected = base + 2;
  while (!(await bindable(expected))) expected++;
  const r = f.run(["pick-port", "--port", String(base)]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out.trim(), String(expected));

  // An installed agent keeps its own (free) port on re-runs, without --port.
  const mine = await freePort();
  fs.writeFileSync(f.paths().plist, otherAgentPlist(mine).replace("chrome-other", "chrome-my-agent"));
  assert.equal(f.run(["pick-port"]).out.trim(), String(mine));
});

test("plist matches the reference job, escapes XML and passes plutil", async (t) => {
  const f = fixture(t);
  const port = await freePort();
  const r = f.run(["plist", "--chrome", f.chrome, "--port", String(port)]);
  assert.equal(r.status, 0, r.out);
  const xml = r.out;
  const p = f.paths();
  const esc = (s: string) => s.replace(/&/g, "&amp;");
  assert.match(xml, /<key>Label<\/key>\s*<string>com\.clawcode\.chrome-my-agent<\/string>/);
  const args = [...xml.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]);
  assert.deepEqual(args.slice(1, 7), [
    esc(f.chrome),
    `--user-data-dir=${p.profile}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
  ]);
  assert.ok(xml.includes("Fake Chrome &amp; Co"), "ampersand must be escaped");
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.ok(xml.includes(`<string>${p.out_log}</string>`) && xml.includes(`<string>${p.err_log}</string>`));
  if (isDarwin) {
    const file = path.join(f.root, "check.plist");
    fs.writeFileSync(file, xml);
    const lint = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  }
});

test("browser-install is idempotent and reloads the job only when it changes", async (t) => {
  const f = fixture(t);
  const port = await freePort();
  const first = f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /ok {4}plist: written/);
  assert.match(first.out, new RegExp(`cdp: 127\\.0\\.0\\.1:${port} → Chrome/999\\.0\\.0\\.0 \\(listener is com\\.clawcode\\.chrome-my-agent, pid 4242\\)`));
  assert.match(first.out, /browser-install: ok/);
  const p = f.paths();
  assert.equal(fs.readFileSync(p.owner_file, "utf8").trim(), f.workspace);
  assert.equal(fs.statSync(p.profile).mode & 0o777, 0o700);
  assert.ok(f.calls().some((c) => c.startsWith("launchctl bootstrap gui/") && c.endsWith(p.plist)));
  const plistBefore = fs.readFileSync(p.plist, "utf8");
  const mtime = fs.statSync(p.plist).mtimeMs;

  const before = f.calls().length;
  const second = f.run(["browser-install", "--chrome", f.chrome]);
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /plist: unchanged/);
  assert.match(second.out, /already loaded and running \(pid 4242\)/);
  const newCalls = f.calls().slice(before);
  assert.ok(!newCalls.some((c) => /launchctl (bootstrap|bootout|kickstart)/.test(c)), newCalls.join("\n"));
  assert.equal(fs.readFileSync(p.plist, "utf8"), plistBefore);
  assert.equal(fs.statSync(p.plist).mtimeMs, mtime);

  // A loaded job whose Chrome was quit by hand is started again, not reloaded.
  fs.writeFileSync(path.join(f.state, "launchd", "com.clawcode.chrome-my-agent.stopped"), "");
  const mark = f.calls().length;
  const third = f.run(["browser-install", "--chrome", f.chrome]);
  assert.equal(third.status, 0, third.out);
  assert.ok(f.calls().slice(mark).some((c) => c.startsWith("launchctl kickstart")));
  assert.ok(!f.calls().slice(mark).some((c) => /launchctl (bootstrap|bootout)/.test(c)));

  // Changing the port rewrites the plist, keeps a backup and reloads the job.
  const port2 = await freePort();
  const mark2 = f.calls().length;
  const fourth = f.run(["browser-install", "--chrome", f.chrome, "--port", String(port2)]);
  assert.equal(fourth.status, 0, fourth.out);
  assert.ok(fs.readFileSync(p.plist, "utf8").includes(`--remote-debugging-port=${port2}<`));
  assert.equal(fs.readFileSync(path.join(path.dirname(p.profile), "my-agent.plist.bak"), "utf8"), plistBefore);
  const reload = f.calls().slice(mark2).filter((c) => /launchctl (bootout|bootstrap)/.test(c));
  assert.deepEqual(reload.map((c) => c.split(" ")[1]), ["bootout", "bootstrap"]);
});

test("browser-install adopts an equivalent hand-written plist without restarting Chrome", async (t) => {
  if (!isDarwin) return t.skip("semantic plist comparison uses plutil (macOS)");
  const f = fixture(t);
  const port = await freePort();
  const p = f.paths();
  // Same job as the generated one, formatted the way a hand-made setup was.
  const handWritten = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.clawcode.chrome-my-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${f.chrome.replace(/&/g, "&amp;")}</string>
    <string>--user-data-dir=${p.profile}</string>
    <string>--remote-debugging-address=127.0.0.1</string>
    <string>--remote-debugging-port=${port}</string>
    <string>--no-first-run</string>
    <string>--no-default-browser-check</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${p.out_log}</string>
  <key>StandardErrorPath</key><string>${p.err_log}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(p.plist), { recursive: true });
  fs.writeFileSync(p.plist, handWritten);
  fs.mkdirSync(path.join(f.state, "launchd"), { recursive: true });
  fs.copyFileSync(p.plist, path.join(f.state, "launchd", "com.clawcode.chrome-my-agent.loaded"));
  const r = f.run(["browser-install"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /plist: unchanged/);
  assert.equal(fs.readFileSync(p.plist, "utf8"), handWritten, "the file is left as it was");
  assert.ok(!f.calls().some((c) => /launchctl (bootstrap|bootout|kickstart)/.test(c)));
});

test("browser-install refuses a slug owned by another live workspace and fails clearly without CDP", async (t) => {
  const f = fixture(t);
  const p = f.paths();
  const other = path.join(f.root, "other-agent");
  fs.mkdirSync(other);
  fs.mkdirSync(path.dirname(p.owner_file), { recursive: true });
  fs.writeFileSync(p.owner_file, other + "\n");
  const port = await freePort();
  const r = f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /already belongs to another agent workspace/);
  assert.equal(fs.existsSync(p.plist), false);

  fs.writeFileSync(p.owner_file, path.join(f.root, "deleted-agent") + "\n");
  const down = f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)], { STUB_CDP_DOWN: "1", CLAWCODE_CDP_WAIT_SECONDS: "1" });
  assert.equal(down.status, 1, down.out);
  assert.match(down.out, /taking it over/);
  assert.match(down.out, /cdp: no answer on 127\.0\.0\.1:\d+ after 1s/);
  assert.match(down.out, /browser-install: failed/);
});

test("mcp-register adds once, updates its own entry and never replaces another server", async (t) => {
  const f = fixture(t);
  const port = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]).status, 0);
  const add = f.run(["mcp-register"]);
  assert.equal(add.status, 0, add.out);
  const entry = () => fs.readFileSync(path.join(f.state, "mcp", "playwright"), "utf8").split("\n");
  assert.deepEqual(entry().slice(1, 4), ["npx", `-y @playwright/mcp@${COMPUTER_DEFAULTS.playwrightMcpVersion} --cdp-endpoint http://127.0.0.1:${port}`, `cwd=${f.workspace}`]);
  assert.ok(f.calls().some((c) => c.startsWith(`npx -y @playwright/mcp@${COMPUTER_DEFAULTS.playwrightMcpVersion} --version`)), "prefetch");

  const mark = f.calls().length;
  const again = f.run(["mcp-register"]);
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /already registered/);
  assert.ok(!f.calls().slice(mark).some((c) => /claude mcp (add|remove)/.test(c)));

  const port2 = await freePort();
  assert.equal(f.run(["browser-install", "--port", String(port2)]).status, 0);
  const upd = f.run(["mcp-register", "--no-prefetch"]);
  assert.equal(upd.status, 0, upd.out);
  assert.match(upd.out, /updating "playwright"/);
  assert.equal(entry()[2], `-y @playwright/mcp@${COMPUTER_DEFAULTS.playwrightMcpVersion} --cdp-endpoint http://127.0.0.1:${port2}`);

  const foreign = ["User config (available in all your projects)", "node", "my-own-server.js", ""].join("\n");
  fs.writeFileSync(path.join(f.state, "mcp", "browser"), foreign);
  const conflict = f.run(["mcp-register", "--mcp-name", "browser"]);
  assert.equal(conflict.status, 3, conflict.out);
  assert.match(conflict.out, /another server named "browser"/);
  assert.equal(fs.readFileSync(path.join(f.state, "mcp", "browser"), "utf8"), foreign);
});

test("tools-install and peekaboo-install are idempotent, restore execute bits and verify the signer", (t) => {
  const f = fixture(t);
  const p = f.paths();
  const tools1 = f.run(["tools-install"]);
  assert.equal(tools1.status, 0, tools1.out);
  assert.equal(fs.readFileSync(path.join(p.tools, "cdp-smoke.mjs"), "utf8"), fs.readFileSync(SMOKE, "utf8"));
  const tools2 = f.run(["tools-install"]);
  assert.match(tools2.out, /already in/);
  assert.equal(f.calls().filter((c) => c.startsWith("npm install") && c.includes("playwright-core@")).length, 1);
  assert.ok(f.calls().some((c) => c.includes(`--save-exact`) && c.endsWith(`playwright-core@${COMPUTER_DEFAULTS.playwrightCoreVersion}`)));

  // A Peekaboo already on PATH (e.g. another platform's) is reported, not touched.
  const onPath = path.join(f.stubBin, "peekaboo");
  fs.writeFileSync(onPath, '#!/bin/bash\necho "Peekaboo 3.0.0-beta3 (main/x)"\n', { mode: 0o755 });
  const before = fs.readFileSync(onPath, "utf8");
  const pk1 = f.run(["peekaboo-install"]);
  assert.equal(pk1.status, 0, pk1.out);
  assert.match(pk1.out, new RegExp(`peekaboo: ${COMPUTER_DEFAULTS.peekabooVersion} at ~/\\.clawcode/peekaboo/node_modules/\\.bin/peekaboo`));
  assert.match(pk1.out, /peekaboo on PATH: .*3\.0\.0-beta3.*left untouched/);
  assert.equal(fs.readFileSync(onPath, "utf8"), before);
  const pkg = path.join(p.peekaboo_prefix, "node_modules", "@steipete", "peekaboo");
  assert.ok(fs.statSync(path.join(pkg, "peekaboo")).mode & 0o111, "execute bit restored");
  assert.ok(fs.statSync(path.join(pkg, "peekaboo-mcp.js")).mode & 0o111);
  const pk2 = f.run(["peekaboo-install"]);
  assert.equal(pk2.status, 0, pk2.out);
  assert.match(pk2.out, /already in/);
  assert.equal(f.calls().filter((c) => c.includes("@steipete/peekaboo@")).length, 1);

  const team = f.run(["peekaboo-install"], { STUB_TEAM: "ABCDE12345" });
  assert.equal(team.status, 1, team.out);
  assert.match(team.out, /unexpected signing team 'ABCDE12345'/);
  const old = f.run(["peekaboo-install"], { STUB_MACOS: "14.6" });
  assert.equal(old.status, 4, old.out);
});

test("peekaboo-app installs only a checksum- and signature-verified app and never replaces silently", (t) => {
  if (!isDarwin) return t.skip("uses ditto (macOS)");
  const f = fixture(t);
  const v = COMPUTER_DEFAULTS.peekabooVersion;
  const src = path.join(f.root, "src", "Peekaboo.app", "Contents");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>\n`);
  const dl = path.join(f.state, "downloads");
  fs.mkdirSync(dl, { recursive: true });
  const zip = path.join(dl, `Peekaboo-${v}.app.zip`);
  assert.equal(spawnSync("ditto", ["-c", "-k", "--keepParent", path.join(f.root, "src", "Peekaboo.app"), zip]).status, 0);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  const dest = path.join(f.root, "Applications");

  fs.writeFileSync(path.join(dl, "checksums.txt"), `${"0".repeat(64)}  Peekaboo-${v}.app.zip\n`);
  const bad = f.run(["peekaboo-app", "--dest", dest]);
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /sha256 mismatch/);
  assert.equal(fs.existsSync(path.join(dest, "Peekaboo.app")), false);

  fs.writeFileSync(path.join(dl, "checksums.txt"), `${sha}  Peekaboo-${v}.app.zip\n`);
  const notNotarized = f.run(["peekaboo-app", "--dest", dest], { STUB_SPCTL_SOURCE: "Developer ID" });
  assert.equal(notNotarized.status, 1, notNotarized.out);
  assert.equal(fs.existsSync(path.join(dest, "Peekaboo.app")), false);

  const good = f.run(["peekaboo-app", "--dest", dest]);
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /sha256: [0-9a-f]{64} matches checksums\.txt/);
  assert.ok(fs.existsSync(path.join(dest, "Peekaboo.app", "Contents", "Info.plist")));
  const again = f.run(["peekaboo-app", "--dest", dest]);
  assert.match(again.out, /already installed/);

  fs.writeFileSync(path.join(dest, "Peekaboo.app", "Contents", "Info.plist"), fs.readFileSync(path.join(src, "Info.plist"), "utf8").replace(v, "3.9.0"));
  const other = f.run(["peekaboo-app", "--dest", dest]);
  assert.equal(other.status, 3, other.out);
  assert.match(other.out, /not replaced \(rerun with --replace\)/);
  const replaced = f.run(["peekaboo-app", "--dest", dest, "--replace"]);
  assert.equal(replaced.status, 0, replaced.out);
  assert.match(fs.readFileSync(path.join(dest, "Peekaboo.app", "Contents", "Info.plist"), "utf8"), new RegExp(v.replace(/\./g, "\\.")));
});

test("agents-block writes, updates and removes one managed block and refuses broken markers", async (t) => {
  const f = fixture(t);
  const file = path.join(f.workspace, "AGENTS.md");
  const original = fs.readFileSync(file, "utf8");
  fs.chmodSync(file, 0o600);
  const port = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]).status, 0);

  const w1 = f.run(["agents-block", "write", "--mode", "separate", "--no-peekaboo"]);
  assert.equal(w1.status, 0, w1.out);
  let text = fs.readFileSync(file, "utf8");
  assert.ok(text.startsWith(original), "existing content is kept");
  assert.ok(text.includes("com.clawcode.chrome-my-agent") && text.includes(`127.0.0.1:${port}`));
  assert.ok(!text.includes("Mac apps") && !text.includes("Integrated tools"));
  for (const line of ["Drive it with the `playwright` MCP", "For scripted flows use `node`", "Health check: `curl -s http://127.0.0.1:", "**Rules (always):**"]) {
    assert.ok(text.includes(line), `missing: ${line}`);
  }
  assert.ok(text.includes("Never type, paste or store passwords"));
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(text), "no placeholder left");
  assert.match(f.run(["agents-block", "write", "--mode", "separate", "--no-peekaboo"]).out, /unchanged/);

  assert.equal(f.run(["agents-block", "write", "--mode", "both"]).status, 0);
  text = fs.readFileSync(file, "utf8");
  assert.equal(text.split("<!-- clawcode:computer:begin").length - 1, 1, "still one block");
  assert.ok(text.includes("Mac apps") && text.includes("Integrated tools") && text.includes("Prefer the separate setup"));
  assert.ok(text.includes("app launch --bundle-id <id> --wait-ready --foreground") && !/\{\{[A-Z_]+\}\}/.test(text));
  // Every section in the template is reachable from some mode/flag combination.
  const template = fs.readFileSync(path.resolve(here, "../skills/computer/templates/agents-block.md"), "utf8");
  const sections = [...template.matchAll(/^<!-- @section ([a-z][a-z-]*) -->$/gm)].map((m) => m[1]);
  assert.deepEqual(sections.sort(), ["both", "browser", "browser-mcp", "browser-tail", "header", "integrated", "mac", "rules"]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "file mode kept");

  // Scripts only (the owner skipped the MCP): no MCP instructions in the rules.
  assert.equal(f.run(["agents-block", "write", "--mode", "separate", "--no-peekaboo", "--no-mcp"]).status, 0);
  text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("Drive it with the") && text.includes("For scripted flows use `node`"));

  assert.equal(f.run(["agents-block", "write", "--mode", "integrated"]).status, 0);
  text = fs.readFileSync(file, "utf8");
  assert.ok(text.includes("Integrated tools") && !text.includes("Own browser") && !text.includes("Prefer the separate setup"));

  assert.equal(f.run(["agents-block", "remove"]).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), original, "remove restores the file byte for byte");
  assert.match(f.run(["agents-block", "remove"]).out, /nothing to remove/);

  fs.writeFileSync(file, original + "<!-- clawcode:computer:end -->\n\n<!-- clawcode:computer:begin -->\n");
  const broken = f.run(["agents-block", "write", "--mode", "both"]);
  assert.equal(broken.status, 1, broken.out);
  assert.match(broken.out, /out of order/);
  assert.equal(f.run(["agents-block", "write"]).status, 2, "mode is required");
});

test("disable unloads the job and removes only our MCP entry, keeping the profile unless asked", async (t) => {
  const f = fixture(t);
  const p = f.paths();
  const port = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]).status, 0);
  assert.equal(f.run(["mcp-register", "--no-prefetch"]).status, 0);
  fs.writeFileSync(path.join(p.profile, "Cookies"), "logins");

  const d1 = f.run(["disable"]);
  assert.equal(d1.status, 0, d1.out);
  assert.ok(f.calls().some((c) => c.startsWith("launchctl bootout gui/") && c.endsWith("/com.clawcode.chrome-my-agent")));
  assert.equal(fs.existsSync(p.plist), false);
  assert.equal(fs.existsSync(path.join(f.state, "mcp", "playwright")), false);
  assert.equal(fs.readFileSync(path.join(p.profile, "Cookies"), "utf8"), "logins");
  assert.match(d1.out, /profile: kept/);
  assert.match(f.run(["disable"]).out, /not loaded[\s\S]*plist: none[\s\S]*disable: ok/);

  // Someone else's server with the same name is left alone.
  const foreign = ["Project config (shared via .mcp.json)", "node", "x.js", ""].join("\n");
  fs.writeFileSync(path.join(f.state, "mcp", "playwright"), foreign);
  const d2 = f.run(["disable", "--delete-profile"]);
  assert.equal(d2.status, 0, d2.out);
  assert.match(d2.out, /not the agent's browser MCP; left untouched/);
  assert.equal(fs.readFileSync(path.join(f.state, "mcp", "playwright"), "utf8"), foreign);
  assert.equal(fs.existsSync(p.profile), false);
  assert.equal(fs.existsSync(p.owner_file), false);
});

test("later commands reuse the slug and MCP name setup saved; disable never touches another agent's slug", async (t) => {
  const f = fixture(t);
  // Another agent, in a workspace folder with the same name, owns the default slug.
  const other = path.join(f.root, "elsewhere", "My Agent");
  fs.mkdirSync(other, { recursive: true });
  const portA = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(portA)], {}, other).status, 0);
  const a = f.paths();
  fs.writeFileSync(path.join(a.profile, "Cookies"), "the other agent's logins");
  const loadedA = path.join(f.state, "launchd", "com.clawcode.chrome-my-agent.loaded");
  assert.ok(fs.existsSync(loadedA));

  // This agent's setup: the default slug is taken (exit 3), so it picks another
  // slug and MCP name, and records them.
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(portA)]).status, 3);
  const names = ["--slug", "my-agent-2", "--mcp-name", "browser-my-agent-2"];
  const portB = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(portB), ...names]).status, 0);
  assert.equal(f.run(["mcp-register", "--no-prefetch", ...names]).status, 0);
  const rec = f.run(["record", "--mode", "separate", "--no-peekaboo", ...names]);
  assert.equal(rec.status, 0, rec.out);
  fs.writeFileSync(path.join(f.workspace, "agent-config.json"), JSON.stringify({ computer: JSON.parse(rec.out) }, null, 2));

  // Later commands without flags use the saved names, not the defaults.
  const b = f.paths();
  assert.equal(b.slug, "my-agent-2");
  assert.equal(b.mcp_name, "browser-my-agent-2");
  assert.doesNotMatch(f.run(["status", "--no-mcp"]).out, /belongs to another agent workspace/);
  const d = f.run(["disable", "--delete-profile"]);
  assert.equal(d.status, 0, d.out);
  assert.ok(f.calls().some((c) => c.endsWith("/com.clawcode.chrome-my-agent-2")));
  assert.ok(!f.calls().some((c) => c.startsWith("launchctl bootout") && c.endsWith("/com.clawcode.chrome-my-agent")));
  assert.equal(fs.existsSync(path.join(f.state, "mcp", "browser-my-agent-2")), false);
  assert.equal(fs.existsSync(b.profile), false);
  // The other agent's Chrome, plist and logins are untouched.
  assert.ok(fs.existsSync(loadedA));
  assert.ok(fs.existsSync(a.plist));
  assert.equal(fs.readFileSync(path.join(a.profile, "Cookies"), "utf8"), "the other agent's logins");

  // Without the record, the default slug is the other agent's: status says so
  // and disable refuses before changing anything.
  fs.rmSync(path.join(f.workspace, "agent-config.json"));
  assert.match(f.run(["status", "--no-mcp"]).out, /belongs to another agent workspace/);
  const mark = f.calls().length;
  const refused = f.run(["disable", "--delete-profile"]);
  assert.equal(refused.status, 3, refused.out);
  assert.match(refused.out, /already belongs to another agent workspace/);
  assert.ok(!f.calls().slice(mark).some((c) => c.startsWith("launchctl bootout")));
  assert.ok(fs.existsSync(loadedA));
  assert.equal(fs.readFileSync(path.join(a.profile, "Cookies"), "utf8"), "the other agent's logins");
});

test("record prints the agent_config value and non-macOS hosts are refused for side effects", (t) => {
  const f = fixture(t);
  const both = JSON.parse(f.run(["record", "--mode", "both"]).out);
  assert.deepEqual(both, {
    mode: "both", slug: "my-agent",
    browser: { enabled: true, port: COMPUTER_DEFAULTS.port, mcp: true, mcpName: "playwright" },
    peekaboo: { enabled: true, version: COMPUTER_DEFAULTS.peekabooVersion },
  });
  assert.equal(JSON.parse(f.run(["record", "--mode", "integrated"]).out).browser.enabled, false);
  assert.equal(JSON.parse(f.run(["record", "--mode", "separate", "--no-peekaboo"]).out).peekaboo.enabled, false);
  assert.equal(JSON.parse(f.run(["record", "--mode", "both", "--no-mcp"]).out).browser.mcp, false);
  assert.equal(f.run(["record"]).status, 2);
  for (const sub of ["browser-install", "peekaboo-install", "prereqs", "disable"]) {
    assert.equal(f.run([sub, "--chrome", f.chrome], { STUB_UNAME: "Linux" }).status, 4, sub);
  }
  assert.equal(f.calls().filter((c) => c.startsWith("launchctl")).length, 0);
});

test("smoke drives cdp-smoke.mjs through playwright-core from the tools dir and closes only its page", async (t) => {
  const f = fixture(t);
  const p = f.paths();
  const port = await freePort();
  assert.equal(f.run(["browser-install", "--chrome", f.chrome, "--port", String(port)]).status, 0);
  // A fake playwright-core that records what the smoke script does.
  const mod = path.join(p.tools, "node_modules", "playwright-core");
  fs.mkdirSync(mod, { recursive: true });
  const trace = path.join(f.root, "trace.log");
  fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: "playwright-core", version: COMPUTER_DEFAULTS.playwrightCoreVersion, main: "index.js" }));
  fs.writeFileSync(path.join(mod, "index.js"), `
const fs = require("fs"); const log = (m) => fs.appendFileSync(${JSON.stringify(trace)}, m + "\\n");
module.exports.chromium = { async connectOverCDP(ep) { log("connect " + ep); return {
  contexts: () => [{ async newPage() { log("newPage"); let u = "";
    return { async goto(x) { u = x; log("goto " + x); }, async title() { return "Example Domain"; }, url: () => u, async close() { log("page.close"); } }; } }],
  async newContext() { throw new Error("unexpected"); },
  async close() { log("browser.close"); } }; } };`);
  const r = f.run(["smoke"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ok {4}title: Example Domain/);
  assert.match(r.out, /peekaboo: not installed/);
  assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n"), [
    `connect http://127.0.0.1:${port}`, "newPage", "goto https://example.com", "page.close", "browser.close",
  ]);
  const remote = spawnSync(process.execPath, [SMOKE, "--endpoint", "http://192.0.2.1:9222", "--tools-dir", p.tools], { encoding: "utf8" });
  assert.equal(remote.status, 2, "non-loopback endpoints are refused");
  const missing = spawnSync(process.execPath, [SMOKE, "--tools-dir", path.join(f.root, "nowhere")], { encoding: "utf8" });
  assert.equal(missing.status, 4);
});
