// Doctor checks and config persistence for /agent:computer.
// Probes are injected (launchd, peekaboo) or local (a throwaway HTTP server
// playing Chrome's /json/version), so no real job, port or binary is touched.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { checkComputerControl, runDoctor, type ComputerProbeDeps } from "../lib/doctor.ts";
import { loadConfig, saveConfig } from "../lib/config.ts";
import {
  cdpEndpointFromArgs,
  computerPaths,
  findMcpRegistration,
  parseLaunchctlPrint,
  parsePeekabooVersion,
  parsePlistProgramArguments,
  plistCdpPort,
  probeCdp,
} from "../lib/computer.ts";

function fixture(t: any, config?: unknown) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "computer-doctor-test-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "Test Agent");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  if (config !== undefined) fs.writeFileSync(path.join(workspace, "agent-config.json"), JSON.stringify(config));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = computerPaths(workspace, { home });
  const claudeConfigFile = path.join(home, ".claude.json");
  return { root, home, workspace, paths, claudeConfigFile };
}

function writePlist(file: string, port: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>x</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/Applications/Google Chrome.app/Contents/MacOS/Google Chrome</string>\n    <string>--user-data-dir=/tmp/a &amp; b</string>\n    <string>--remote-debugging-port=${port}</string>\n  </array>\n</dict>\n</plist>\n`
  );
}
function writeMcp(file: string, workspace: string, args: string[]) {
  fs.writeFileSync(
    file,
    JSON.stringify({
      projects: { [workspace]: { mcpServers: { playwright: { type: "stdio", command: "npx", args, env: { SECRET: "never-read" } } } } },
    })
  );
}
function writePeekaboo(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\necho 'Peekaboo 4.9.10 (HEAD/test, built: now)'\n", { mode: 0o755 });
}
async function fakeChrome(t: any): Promise<number> {
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/999.0.0.0", webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser/x" }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  return (server.address() as any).port;
}
const running: ComputerProbeDeps["launchd"] = () => ({ loaded: true, running: true, pid: 4242 });
const byId = (checks: { id: string }[]) => Object.fromEntries(checks.map((c) => [c.id, c])) as Record<string, any>;

test("doctor shows a single 'not set up' row when nothing exists, and info for integrated mode", async (t) => {
  const f = fixture(t);
  const off = await checkComputerControl(f.workspace, { platform: "darwin", home: f.home, claudeConfigFile: f.claudeConfigFile });
  assert.deepEqual(off.map((c) => [c.id, c.status]), [["computer", "off"]]);
  assert.match(off[0].hint!, /\/agent:computer setup/);

  const g = fixture(t, { computer: { mode: "integrated" } });
  const integ = await checkComputerControl(g.workspace, { platform: "darwin", home: g.home, claudeConfigFile: g.claudeConfigFile });
  assert.deepEqual(integ.map((c) => [c.id, c.status]), [["computer", "info"]]);
  assert.match(integ[0].message, /approvals are given in person/);

  const linux = await checkComputerControl(g.workspace, { platform: "linux" });
  assert.equal(linux[0].status, "off");
  const h = fixture(t, { computer: { mode: "both" } });
  assert.equal((await checkComputerControl(h.workspace, { platform: "linux" }))[0].status, "warn");

  // The private Peekaboo is shared by all agents of the user and kept by
  // disable: on its own it is not this agent's setup.
  const k = fixture(t, { computer: { mode: "off" } });
  writePeekaboo(k.paths.peekabooBin);
  const kept = await checkComputerControl(k.workspace, { platform: "darwin", home: k.home, claudeConfigFile: k.claudeConfigFile });
  assert.deepEqual(kept.map((c) => [c.id, c.status, c.message]), [["computer", "off", "disabled"]]);
  const other = fixture(t);
  writePeekaboo(other.paths.peekabooBin);
  assert.equal((await checkComputerControl(other.workspace, { platform: "darwin", home: other.home, claudeConfigFile: other.claudeConfigFile }))[0].message, "not set up");
});

test("doctor reports LaunchAgent, CDP, MCP and Peekaboo as ok for a healthy separate setup", async (t) => {
  const f = fixture(t);
  const port = await fakeChrome(t);
  fs.writeFileSync(
    path.join(f.workspace, "agent-config.json"),
    JSON.stringify({ computer: { mode: "both", slug: f.paths.slug, browser: { enabled: true, port, mcpName: "playwright" }, peekaboo: { enabled: true, version: "4.9.10" } } })
  );
  writePlist(f.paths.plist, port);
  writeMcp(f.claudeConfigFile, f.workspace, ["-y", "@playwright/mcp@0.0.86", "--cdp-endpoint", `http://127.0.0.1:${port}`]);
  writePeekaboo(f.paths.peekabooBin);
  const checks = await checkComputerControl(f.workspace, {
    platform: "darwin",
    home: f.home,
    claudeConfigFile: f.claudeConfigFile,
    launchd: running,
  });
  assert.deepEqual(
    checks.map((c) => [c.id, c.status]),
    [["computer-launchagent", "ok"], ["computer-cdp", "ok"], ["computer-mcp", "ok"], ["computer-peekaboo", "ok"]],
    JSON.stringify(checks, null, 2)
  );
  const c = byId(checks);
  assert.match(c["computer-launchagent"].message, /com\.clawcode\.chrome-test-agent loaded, running \(pid 4242\)/);
  assert.match(c["computer-cdp"].message, new RegExp(`Chrome/999\\.0\\.0\\.0 on 127\\.0\\.0\\.1:${port}`));
  assert.match(c["computer-mcp"].message, /"playwright" \(local\) → http:\/\/127\.0\.0\.1:\d+ · @playwright\/mcp@0\.0\.86/);
  assert.match(c["computer-peekaboo"].message, /^4\.9\.10 \(private, ~\/\.clawcode\/peekaboo\/node_modules\/\.bin\/peekaboo\)$/);
  assert.equal(JSON.stringify(checks).includes("never-read"), false, "MCP env values are never surfaced");
});

test("doctor flags each broken piece with a concrete hint", async (t) => {
  const f = fixture(t, { computer: { mode: "separate", browser: { enabled: true, port: 1 }, peekaboo: { enabled: true } } });
  // Nothing on disk although the config says separate.
  let c = byId(await checkComputerControl(f.workspace, { platform: "darwin", home: f.home, claudeConfigFile: f.claudeConfigFile, cdp: async () => ({ ok: false, error: "ECONNREFUSED" }) }));
  assert.equal(c["computer-launchagent"].status, "error");
  assert.match(c["computer-launchagent"].message, /plist missing/);
  assert.equal(c["computer-cdp"].status, "error");
  assert.match(c["computer-cdp"].hint, /launchctl kickstart -k gui\/\$\(id -u\)\/com\.clawcode\.chrome-test-agent/);
  assert.equal(c["computer-mcp"].status, "error");
  assert.equal(c["computer-peekaboo"].status, "error");

  // Present but unloaded / stopped / pointing elsewhere / wrong version.
  writePlist(f.paths.plist, 1);
  writeMcp(f.claudeConfigFile, f.workspace, ["-y", "@playwright/mcp@0.0.86", "--cdp-endpoint", "http://127.0.0.1:9999"]);
  fs.mkdirSync(path.dirname(f.paths.peekabooBin), { recursive: true });
  fs.writeFileSync(f.paths.peekabooBin, "#!/bin/sh\necho 'Peekaboo 4.8.0'\n", { mode: 0o755 });
  const deps: ComputerProbeDeps = { platform: "darwin", home: f.home, claudeConfigFile: f.claudeConfigFile, cdp: async () => ({ ok: false, error: "timeout" }) };
  c = byId(await checkComputerControl(f.workspace, { ...deps, launchd: () => ({ loaded: false, running: false }) }));
  assert.equal(c["computer-launchagent"].status, "error");
  assert.match(c["computer-launchagent"].hint, /launchctl bootstrap gui\/\$\(id -u\)/);
  assert.equal(c["computer-mcp"].status, "warn");
  assert.match(c["computer-mcp"].message, /points at http:\/\/127\.0\.0\.1:9999, expected http:\/\/127\.0\.0\.1:1/);
  assert.equal(c["computer-peekaboo"].status, "warn");
  assert.match(c["computer-peekaboo"].message, /private 4\.8\.0, expected 4\.9\.10/);
  c = byId(await checkComputerControl(f.workspace, { ...deps, launchd: () => ({ loaded: true, running: false }) }));
  assert.equal(c["computer-launchagent"].status, "warn");
  assert.match(c["computer-launchagent"].hint, /launchctl kickstart gui/);
  c = byId(await checkComputerControl(f.workspace, { ...deps, launchd: running, peekaboo: () => ({ ok: false, error: "EACCES" }) }));
  assert.equal(c["computer-peekaboo"].status, "error");
  assert.match(c["computer-peekaboo"].message, /does not run: EACCES/);
});

test("doctor skips the MCP row when the owner chose scripts only", async (t) => {
  const f = fixture(t);
  const port = await fakeChrome(t);
  fs.writeFileSync(
    path.join(f.workspace, "agent-config.json"),
    JSON.stringify({ computer: { mode: "separate", browser: { enabled: true, port, mcp: false }, peekaboo: { enabled: false } } })
  );
  writePlist(f.paths.plist, port);
  writePeekaboo(f.paths.peekabooBin); // shared by other agents; not chosen here
  const checks = await checkComputerControl(f.workspace, { platform: "darwin", home: f.home, claudeConfigFile: f.claudeConfigFile, launchd: running });
  assert.deepEqual(checks.map((c) => [c.id, c.status]), [["computer-launchagent", "ok"], ["computer-cdp", "ok"]]);
});

test("doctor surfaces a setup found on disk but never recorded, and reads the port from the plist", async (t) => {
  const f = fixture(t, { memory: { backend: "builtin" } });
  const port = await fakeChrome(t);
  writePlist(f.paths.plist, port);
  writeMcp(f.claudeConfigFile, f.workspace, ["-y", "@playwright/mcp@0.0.86", `--cdp-endpoint=http://127.0.0.1:${port}`]);
  const checks = await checkComputerControl(f.workspace, { platform: "darwin", home: f.home, claudeConfigFile: f.claudeConfigFile, launchd: running });
  const c = byId(checks);
  assert.equal(checks[0].id, "computer-launchagent");
  assert.equal(checks[0].status, "warn");
  assert.match(checks[0].hint!, /rerun \/agent:computer setup to adopt it/);
  assert.equal(c["computer-cdp"].status, "ok", "port read from the plist");
  assert.equal(c["computer-mcp"].status, "ok", "--cdp-endpoint=<url> form is understood");
  assert.equal(c["computer-peekaboo"], undefined, "no Peekaboo row when it was neither chosen nor installed");
});

test("agent-config keeps the computer block through load/save (agent_config writes)", (t) => {
  const record = { mode: "both", slug: "test-agent", browser: { enabled: true, port: 19223, mcpName: "playwright" }, peekaboo: { enabled: true, version: "4.9.10" } };
  const f = fixture(t, { memory: { backend: "builtin" }, computer: record });
  const loaded = loadConfig(f.workspace);
  assert.deepEqual(loaded.computer, record);
  // agent_config(action='set', ...) is load → mutate → save; the record must survive it.
  (loaded as any).voice = { enabled: true };
  saveConfig(f.workspace, loaded);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.workspace, "agent-config.json"), "utf8")).computer, record);
});

test("runDoctor includes the computer row", async (t) => {
  const f = fixture(t);
  const prevHome = process.env.HOME;
  process.env.HOME = f.home; // os.homedir() → the fixture, never the real home
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });
  fs.mkdirSync(path.join(f.workspace, "memory"), { recursive: true });
  const report = await runDoctor(f.workspace);
  const row = report.checks.find((c) => c.id === "computer");
  assert.ok(row, report.checks.map((c) => c.id).join(","));
  assert.equal(row!.status, "off");
});

test("parsers: plist arguments, launchctl print, Peekaboo version, MCP lookup precedence, CDP probe", async (t) => {
  const xml = `<plist><dict><key>ProgramArguments</key>\n<array>\n<string>/a b/Chrome</string>\n<string>--user-data-dir=/x &amp; y</string>\n<string>--remote-debugging-port=19224</string>\n</array></dict></plist>`;
  assert.deepEqual(parsePlistProgramArguments(xml), ["/a b/Chrome", "--user-data-dir=/x & y", "--remote-debugging-port=19224"]);
  assert.equal(plistCdpPort(xml), 19224);
  assert.equal(plistCdpPort("<plist/>"), undefined);
  assert.deepEqual(parseLaunchctlPrint("gui/501/x = {\n\tstate = running\n\tpid = 91805\n\t\tstate = active\n}"), { loaded: true, running: true, pid: 91805 });
  assert.deepEqual(parseLaunchctlPrint("gui/501/x = {\n\tstate = not running\n\tlast exit code = 0\n}"), { loaded: true, running: false, pid: undefined });
  assert.equal(parsePeekabooVersion("Peekaboo 4.9.10 (HEAD/fa2f76ed2, built: 2026-11-21T06:59:21+00:00)"), "4.9.10");
  assert.equal(parsePeekabooVersion("Peekaboo 3.0.0-beta3 (main/69376fa4-dirty)"), "3.0.0-beta3");
  assert.equal(parsePeekabooVersion("nope"), undefined);
  assert.equal(cdpEndpointFromArgs(["--cdp-endpoint", "http://127.0.0.1:1"]), "http://127.0.0.1:1");
  assert.equal(cdpEndpointFromArgs(["--headless"]), undefined);

  const f = fixture(t);
  fs.writeFileSync(path.join(f.workspace, ".mcp.json"), JSON.stringify({ mcpServers: { playwright: { command: "node", args: ["project.js"] } } }));
  fs.writeFileSync(f.claudeConfigFile, JSON.stringify({ mcpServers: { playwright: { command: "node", args: ["user.js"] } } }));
  assert.equal(findMcpRegistration(f.workspace, "playwright", { configFile: f.claudeConfigFile })?.scope, "project");
  fs.rmSync(path.join(f.workspace, ".mcp.json"));
  assert.equal(findMcpRegistration(f.workspace, "playwright", { configFile: f.claudeConfigFile })?.scope, "user");
  writeMcp(f.claudeConfigFile, f.workspace, ["x"]);
  assert.equal(findMcpRegistration(f.workspace, "playwright", { configFile: f.claudeConfigFile })?.scope, "local");
  assert.equal(findMcpRegistration(f.workspace, "other", { configFile: f.claudeConfigFile }), undefined);

  const port = await fakeChrome(t);
  assert.deepEqual(await probeCdp(port), { ok: true, browser: "Chrome/999.0.0.0" });
  const closed = await new Promise<number>((r) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => r(p));
    });
  });
  assert.equal((await probeCdp(closed, 500)).ok, false);
});
