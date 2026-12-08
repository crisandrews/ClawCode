#!/usr/bin/env node
// cdp-smoke.mjs — connect to the agent's own Chrome over CDP, open a page in a
// new tab, print its title, then close that tab and the CDP connection.
// Chrome itself keeps running (connectOverCDP never owns the browser process).
//
// Also the template for the agent's own scripts: `computer.sh tools-install`
// copies it next to playwright-core in ~/.clawcode/browser/tools.
//
// Usage:
//   node cdp-smoke.mjs [--endpoint http://127.0.0.1:19222] [--url https://example.com]
//                      [--tools-dir ~/.clawcode/browser/tools] [--timeout 30000]
//
// Exit codes: 0 ok · 1 connect/navigation failed · 2 bad arguments ·
//             4 playwright-core not installed in the tools dir
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else out[a.slice(2)] = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const endpoint = args.endpoint || "http://127.0.0.1:19222";
const url = args.url || "https://example.com";
const timeout = Number(args.timeout || 30000);
const toolsDir =
  args["tools-dir"] ||
  process.env.CLAWCODE_BROWSER_TOOLS ||
  path.join(os.homedir(), ".clawcode", "browser", "tools");

let host;
try {
  host = new URL(endpoint).hostname;
} catch {
  console.log(`error endpoint: not a URL: ${endpoint}`);
  process.exit(2);
}
// The agent's Chrome only listens on loopback; refuse anything else.
if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
  console.log(`error endpoint: ${endpoint} is not a loopback address`);
  process.exit(2);
}

let chromium;
try {
  // Resolve playwright-core from the tools dir, wherever this script lives.
  ({ chromium } = createRequire(path.join(toolsDir, "package.json"))("playwright-core"));
} catch {
  console.log(`error playwright-core: not found in ${toolsDir} (run computer.sh tools-install)`);
  process.exit(4);
}

let browser;
let page;
try {
  browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
  // The first context is Chrome's own profile (cookies and logins live there).
  const context = browser.contexts()[0] ?? (await browser.newContext());
  page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  console.log(`ok    title: ${await page.title()}`);
  console.log(`ok    url: ${page.url()}`);
} catch (err) {
  console.log(`error cdp-smoke: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  process.exitCode = 1;
} finally {
  await page?.close().catch(() => {});
  // Disconnects only; the browser and its other tabs stay open.
  await browser?.close().catch(() => {});
}
