/** agent_config output never shows secrets; the plugin keeps the real values. Synthetic values only. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  containsRedactionPlaceholder,
  isSecretKeyName,
  isSecretKeyPath,
  maskSecret,
  redactConfigForDisplay,
  redactValueForDisplay,
} from "../lib/config-redact.ts";
import { loadConfig } from "../lib/config.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeSecret = (label: string) => `${label}-${randomBytes(12).toString("hex")}`;

test("secret-like values are masked in a display copy; references and settings stay readable", () => {
  const bridgeToken = fakeSecret("bridge");
  const apiKey = fakeSecret("voice");
  const config = {
    http: { enabled: true, port: 18790, host: "127.0.0.1", token: bridgeToken },
    liveBridge: { enabled: false, tokenEnv: "FIXTURE_LIVE_TOKEN", tokenFile: "/opt/fixture/.clawcode-live/token", port: 18791 },
    voice: { enabled: true, elevenlabs: { voiceId: "fixture-voice", apiKey }, defaultVoice: "alloy" },
    memory: { backend: "qmd", qmd: { command: "qmd", limits: { maxResults: 6 } }, extraPaths: ["~/fixture-logs"] },
    custom: {
      db_password: "fixture-pass-123",
      webhookUrl: "https://fixture-user:fixture-pass@hooks.example.test/path?x=1",
      note: "Bearer abcdefghijklmnop",
      modelKeyLike: "sk-proj-abcdefghijklmnopqrstuvwx",
      maxTokens: 4096,
      credentials: { user: "fixture-user", pass: "fixture-pass" },
      list: ["plain", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
      emptyToken: "",
      keywords: ["one", "two"],
    },
  };
  const original = JSON.parse(JSON.stringify(config));
  const shown = redactConfigForDisplay(config);
  const text = JSON.stringify(shown);

  for (const secret of [bridgeToken, apiKey, "fixture-pass-123", "fixture-pass", "abcdefghijklmnop", "sk-proj-abcdefghijklmnopqrstuvwx", "ghp_abcdefghijklmnopqrstuvwxyz0123"]) {
    assert.equal(text.includes(secret), false, `${secret} leaked`);
  }
  assert.equal(shown.http.token, maskSecret(bridgeToken));
  assert.equal(shown.http.token, `[redacted · ${bridgeToken.length} chars]`);
  assert.equal(shown.voice.elevenlabs.apiKey, maskSecret(apiKey));
  assert.equal(shown.custom.webhookUrl, `https://fixture-user:${maskSecret("fixture-pass")}@hooks.example.test/path?x=1`);
  assert.equal(shown.custom.credentials.user, maskSecret("fixture-user"), "everything under a secret-named key is masked");
  assert.deepEqual(shown.custom.list, ["plain", maskSecret("ghp_abcdefghijklmnopqrstuvwxyz0123")]);

  // Non-secrets stay as they are.
  assert.equal(shown.http.port, 18790);
  assert.equal(shown.http.enabled, true);
  assert.equal(shown.liveBridge.tokenEnv, "FIXTURE_LIVE_TOKEN", "an env var NAME is not a secret");
  assert.equal(shown.liveBridge.tokenFile, "/opt/fixture/.clawcode-live/token", "a path is not a secret");
  assert.equal(shown.voice.elevenlabs.voiceId, "fixture-voice");
  assert.equal(shown.custom.maxTokens, 4096);
  assert.equal(shown.custom.emptyToken, "", "an empty token means 'not set' and stays visible");
  assert.deepEqual(shown.custom.keywords, ["one", "two"]);
  assert.deepEqual(shown.memory, config.memory);

  assert.deepEqual(config, original, "the input is never mutated");
});

test("key-name and placeholder helpers", () => {
  for (const name of ["token", "apiKey", "api_key", "OPENAI_API_KEY", "clientSecret", "password", "passphrase", "privateKey", "authorization", "cookie", "sessionKey", "key", "auth"]) {
    assert.equal(isSecretKeyName(name), true, name);
  }
  for (const name of ["tokenEnv", "tokenFile", "passwordFile", "apiKeyEnv", "secretsDir", "port", "voiceId", "keywords", "author", "publicKey", "host"]) {
    assert.equal(isSecretKeyName(name), false, name);
  }
  assert.equal(isSecretKeyPath("http.token"), true);
  assert.equal(isSecretKeyPath("voice.elevenlabs.apiKey"), true);
  assert.equal(isSecretKeyPath("memory.backend"), false);
  assert.equal(redactValueForDisplay("http.token", "abc-123-xyz"), maskSecret("abc-123-xyz"));
  assert.deepEqual(redactValueForDisplay("http", { token: "abc-123-xyz", port: 1 }), { token: maskSecret("abc-123-xyz"), port: 1 });
  assert.equal(redactValueForDisplay("memory.backend", "qmd"), "qmd");
  assert.equal(containsRedactionPlaceholder({ http: { token: maskSecret("x") } }), true);
  assert.equal(containsRedactionPlaceholder({ http: { token: "x" } }), false);
});

async function server(t: TestContext, config: Record<string, unknown>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawcode-config-redact-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), tmp = path.join(root, "tmp");
  for (const dir of [workspace, home, tmp]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) fs.writeFileSync(path.join(workspace, name), `# ${name}\nFixture.\n`);
  const configPath = path.join(workspace, "agent-config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const env: Record<string, string> = {
    HOME: home, CLAUDE_PROJECT_DIR: workspace, CLAUDE_PLUGIN_ROOT: repository, OLDPWD: workspace,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: tmp, TERM: "dumb",
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", import.meta.resolve("tsx"), path.join(repository, "server.ts")], cwd: workspace, env, stderr: "pipe" });
  const client = new Client({ name: "config-redact-fixture", version: "1.0.0" }, { capabilities: {} });
  t.after(async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); });
  await client.connect(transport, { timeout: 15_000 });
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "agent_config", arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n");
    return { text, isError: result.isError === true };
  };
  return { workspace, configPath, call };
}

test("agent_config get/set over MCP never print the bridge token, and the real value is kept", { timeout: 30_000 }, async (t) => {
  const token = fakeSecret("bridge");
  const apiKey = fakeSecret("voice");
  const s = await server(t, {
    memory: { backend: "builtin", citations: "auto" },
    http: { enabled: false, port: 18790, host: "127.0.0.1", token },
    voice: { enabled: false, elevenlabs: { voiceId: "fixture-voice", apiKey } },
  });

  const get = await s.call({ action: "get" });
  assert.equal(get.isError, false);
  assert.equal(get.text.includes(token), false, "token leaked through agent_config get");
  assert.equal(get.text.includes(apiKey), false, "api key leaked through agent_config get");
  assert.ok(get.text.includes(`"token": "[redacted · ${token.length} chars]"`), get.text);
  assert.ok(get.text.includes(`"voiceId": "fixture-voice"`));
  assert.match(get.text, /masked here; agent-config\.json keeps the real values/);
  assert.equal(loadConfig(s.workspace).http?.token, token, "internal readers still get the real token");

  const rotated = fakeSecret("rotated");
  const set = await s.call({ action: "set", key: "http.token", value: rotated });
  assert.equal(set.isError, false, set.text);
  assert.equal(set.text.includes(rotated), false, "set must not echo the new secret");
  assert.match(set.text, /Set `http\.token` = `"\[redacted · \d+ chars\]"`/);
  assert.equal(JSON.parse(fs.readFileSync(s.configPath, "utf8")).http.token, rotated, "the real value is written");

  // Pasting the masked output back must not overwrite the real secret.
  const before = fs.readFileSync(s.configPath, "utf8");
  const pasted = await s.call({ action: "set", key: "http", value: JSON.stringify({ enabled: false, port: 18790, token: `[redacted · ${rotated.length} chars]` }) });
  assert.equal(pasted.isError, true);
  assert.match(pasted.text, /masked placeholder/);
  assert.equal(fs.readFileSync(s.configPath, "utf8"), before);

  const plain = await s.call({ action: "set", key: "memory.citations", value: "on" });
  assert.match(plain.text, /Set `memory\.citations` = `"on"`/);
});
