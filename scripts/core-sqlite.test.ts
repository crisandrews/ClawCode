/** better-sqlite3 load + memory DB smoke test. Synthetic workspace only. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { MemoryDB } from "../lib/memory-db.ts";
import { checkSqlite, classifySqliteError, sqliteFailureHint } from "../lib/doctor.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

test("installed better-sqlite3 matches the declared major and loads with FTS5 on this Node", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repository, "package.json"), "utf8"));
  const declared = String(manifest.dependencies["better-sqlite3"]);
  const installed = String(require("better-sqlite3/package.json").version);
  assert.equal(installed.split(".")[0], declared.replace(/^[^\d]*/, "").split(".")[0], `declared ${declared}, installed ${installed}`);
  assert.ok(Number(installed.split(".")[0]) >= 13, "better-sqlite3 < 13 does not build on Node 26");

  const db = new Database(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE notes USING fts5(body)");
    db.prepare("INSERT INTO notes(body) VALUES (?)").run("a made-up note about green apples");
    const row = db.prepare("SELECT count(*) AS n FROM notes WHERE notes MATCH 'apples'").get() as { n: number };
    assert.equal(row.n, 1);
  } finally {
    db.close();
  }
});

test("memory DB indexes and searches a workspace, and doctor reports it healthy", (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "clawcode-sqlite-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
  // Undated names: dated files decay with age, which would push a fixed
  // fixture date below the default score threshold as time passes.
  const notes: Record<string, string> = {
    "garden.md": "# Notes\n\n- Planted a made-up row of turnips in the fixture garden.\n",
    "shed.md": "# Notes\n\n- Repaired a made-up bicycle chain in the fixture shed.\n",
    "books.md": "# Notes\n\n- Read a made-up novel about lighthouse keepers.\n",
  };
  for (const [name, body] of Object.entries(notes)) fs.writeFileSync(path.join(workspace, "memory", name), body);

  const db = new MemoryDB(workspace, [], { headless: true });
  try {
    const synced = db.sync();
    assert.equal(synced.indexed, 3);
    const results = db.search("turnips");
    assert.ok(results.length > 0, "search should find the indexed note");
    assert.equal(results[0].path, "memory/garden.md");
    assert.equal(db.stats().files, 3);
  } finally {
    db.close();
  }
  assert.ok(fs.existsSync(path.join(workspace, "memory", ".memory.sqlite")), "on-disk index created");

  const check = checkSqlite(workspace);
  assert.equal(check.status, "ok", check.message);
  assert.match(check.message, /3 files/);
});

test("doctor treats native-module load failures as dependency problems, never as a corrupt index", () => {
  const nativeFailures = [
    "The module '/x/node_modules/better-sqlite3/build/Release/better_sqlite3.node' was compiled against a different Node.js version using NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 147. Please try re-compiling or re-installing the module.",
    "Could not locate the bindings file. Tried:\n → /x/node_modules/better-sqlite3/build/better_sqlite3.node",
    "dlopen(/x/better_sqlite3.node, 0x0001): tried: '/x/better_sqlite3.node' (mach-o file, but is an incompatible architecture (have 'x86_64', need 'arm64'))",
    "Cannot find module 'better-sqlite3'",
    "Cannot find package 'better-sqlite3' imported from /x/lib/memory-db.ts",
  ];
  for (const message of nativeFailures) {
    assert.equal(classifySqliteError(message), "native-module", message);
    const hint = sqliteFailureHint(message, "/opt/fixture-plugin");
    assert.match(hint, /cd "\/opt\/fixture-plugin" && npm install/);
    assert.match(hint, /do NOT delete memory\/\.memory\.sqlite/);
    assert.match(hint, new RegExp(`Node ${process.version.replace(/\./g, "\\.")}`));
  }

  for (const message of ["database disk image is malformed", "SQLITE_CANTOPEN: unable to open database file", "file is not a database"]) {
    assert.equal(classifySqliteError(message), "database", message);
    assert.match(sqliteFailureHint(message, "/opt/fixture-plugin"), /memory\/\.memory\.sqlite/);
    assert.doesNotMatch(sqliteFailureHint(message, "/opt/fixture-plugin"), /npm install/);
  }
});
