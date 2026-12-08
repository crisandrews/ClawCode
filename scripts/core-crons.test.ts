/**
 * Cron registry self-healing: CronList parsing (old + current Claude Code
 * shapes), audit/relink/adopt, recreate-args, the compact SessionStart
 * envelope, CronDelete tombstoning and the doctor's audit-age reporting.
 * All registries, ids and prompts are synthetic.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkCronRegistry } from "../lib/doctor.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRITEBACK = path.join(repository, "skills", "crons", "writeback.sh");
const RECONCILE = path.join(repository, "hooks", "reconcile-crons.sh");
const POSTTOOL = path.join(repository, "hooks", "cron-posttool.sh");

// The CronList shape printed by current Claude Code: schedule in words when
// it can be rendered, ", next run …" before the colon, prompts cut with "…".
const CURRENT_CRONLIST = [
  "2fff8a50 — Every 30 minutes (recurring) [session-only], next run Nov 25 3:33pm: Run /agent:heartbeat",
  "fdcc4831 — 17 10,15,21 * * * (recurring) [session-only], next run Nov 25 9:47pm: Reminder: weekly review of X…",
  "d6a48f77 — Every day at 9:00 PM (recurring) [session-only], next run Nov 26 9:30pm: Daily summary task…",
  "6bf70155 — Weekdays at 7:45 AM (recurring) [session-only], next run Nov 26 8:15am: Morning briefing…",
  "f81ea967 — 21 15 2 12 * (one-shot) [session-only], next run Dec 2 3:21pm: One-week review reminder…",
].join("\n");

type Entry = Record<string, any>;
type Registry = { version: number; entries: Entry[]; audit?: any; auditFailure?: any };

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawcode-crons-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws"), home = path.join(root, "home");
  fs.mkdirSync(path.join(ws, "memory"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: ws, CLAUDE_PLUGIN_ROOT: repository };
  const run = (script: string, args: string[], input = "") => {
    const r = spawnSync("bash", [script, ...args], { cwd: ws, env, input, encoding: "utf8", timeout: 30_000 });
    return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  const wb = (args: string[], input = "") => run(WRITEBACK, args, input);
  const registry = (): Registry => JSON.parse(fs.readFileSync(path.join(ws, "memory", "crons.json"), "utf8"));
  const entry = (key: string) => registry().entries.find((e) => e.key === key);
  const upsert = (key: string, cron: string, prompt: string, opts: { recurring?: boolean; id?: string } = {}) => {
    const args = ["upsert", "--key", key, "--source", "user-manual", "--cron", cron, "--prompt", prompt, "--recurring", String(opts.recurring ?? true)];
    if (opts.id) args.push("--harness-task-id", opts.id);
    const r = wb(args);
    assert.equal(r.code, 0, r.err);
  };
  const posttool = (payload: unknown) => run(POSTTOOL, [], JSON.stringify(payload));
  const marker = path.join(ws, "memory", ".reconciling");
  assert.equal(wb(["seed-defaults"]).code, 0);
  return { ws, wb, run, registry, entry, upsert, posttool, marker };
}

/** Registry whose entries are linked to the five sample ids (dreaming paused). */
function linkedToSample(t: TestContext) {
  const w = workspace(t);
  assert.equal(w.wb(["set-alive", "--key", "heartbeat-default", "--harness-task-id", "2fff8a50"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  w.upsert("weekly-review", "17 10,15,21 * * *", "Reminder: weekly review of X with the made-up fixture checklist, long enough to be cut by CronList", { id: "fdcc4831" });
  w.upsert("daily-summary", "0 21 * * *", "Daily summary task for the fixture notebook", { id: "d6a48f77" });
  w.upsert("morning-briefing", "45 7 * * 1-5", "Morning briefing for the made-up fixture team", { id: "6bf70155" });
  w.upsert("one-week-review", "21 15 2 12 *", "One-week review reminder for the fixture plan", { recurring: false, id: "f81ea967" });
  return w;
}

function cronLib(): string {
  const source = fs.readFileSync(WRITEBACK, "utf8");
  const match = source.match(/^JQ_CRONLIB='([\s\S]*?)^'$/m);
  assert.ok(match, "JQ_CRONLIB block not found");
  return match[1];
}

test("audit parses the current CronList shape by task id (schedule in words, next run, cut prompts)", (t) => {
  const w = linkedToSample(t);
  const file = path.join(w.ws, "memory", "crons.json");
  const stale = w.registry();
  for (const e of stale.entries) e.lastSeenAlive = "2000-01-01T00:00:00Z";
  fs.writeFileSync(file, JSON.stringify(stale, null, 2));

  const r = w.wb(["audit"], CURRENT_CRONLIST);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^audit: alive=5\/5 orphaned=0 relinked=0 blocked=0 unknown=0$/m);
  const reg = w.registry();
  assert.equal(reg.audit.format, "schedule-text");
  assert.equal(reg.auditFailure, undefined);
  assert.deepEqual(reg.audit.orphanKeys, []);
  // Every linked entry was confirmed alive (the paused one is left alone),
  // and the registry crons/prompts are untouched.
  for (const e of reg.entries) {
    assert.equal(e.lastSeenAlive, e.paused ? "2000-01-01T00:00:00Z" : reg.audit.at, e.key);
  }
  assert.equal(w.entry("daily-summary")!.cron, "0 21 * * *");
  assert.equal(w.entry("weekly-review")!.prompt.startsWith("Reminder: weekly review of X with"), true);
});

test("audit still parses the old CronList shape, durable jobs without a tag, and mixed input", (t) => {
  const w = linkedToSample(t);
  const mixed = [
    "2fff8a50 — */30 * * * * (recurring) [session-only]: Run /agent:heartbeat",
    "fdcc4831 — 17 10,15,21 * * * (recurring) [durable]: Reminder: weekly review of X with the made-up fixture checklist, long enough to be cut by CronList",
    "d6a48f77 — Every day at 9:00 PM (recurring), next run Nov 26 9:30pm: Daily summary task…",
    "6bf70155 — 45 7 * * 1-5 (recurring) [session-only]: Morning briefing for the made-up fixture team",
    "f81ea967 — 21 15 2 12 * (one-shot) [session-only], next run Dec 2 3:21pm: One-week review reminder…",
    "",
  ].join("\r\n");
  const r = w.wb(["audit"], mixed);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /audit: alive=5\/5 orphaned=0 relinked=0 blocked=0 unknown=0/);

  const old = w.wb(["audit"], "2fff8a50 — */30 * * * * (recurring) [session-only]: Run /agent:heartbeat\n");
  assert.equal(old.code, 0, old.err);
  assert.match(old.out, /audit: alive=1\/5 orphaned=4/);
  assert.equal(w.registry().audit.format, "cron");
});

test("a raw cron with a weekday list plus next run (rejected by 1.8.0) is matched by id, colons in the prompt included", (t) => {
  const w = workspace(t);
  assert.equal(w.wb(["set-alive", "--key", "heartbeat-default", "--harness-task-id", "2fff8a50"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  w.upsert("twice-weekly", "0 14 * * 3,6", "Made-up twice-weekly fixture check: water the plants at 2:30 sharp", { id: "fba7b68a" });
  const listing = [
    "2fff8a50 — Every 30 minutes (recurring) [session-only], next run Nov 28 2:03pm: Run /agent:heartbeat",
    "fba7b68a — 0 14 * * 3,6 (recurring) [session-only], next run Nov 28 2:30pm: Made-up twice-weekly fixture check: water the…",
  ].join("\n");
  const r = w.wb(["audit"], listing);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^audit: alive=2\/2 orphaned=0 relinked=0 blocked=0 unknown=0$/m);
  assert.equal(w.registry().audit.format, "schedule-text");
});

test("audit relinks an entry whose id was never recorded, using the schedule in words and the cut prompt", (t) => {
  const w = workspace(t);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "heartbeat-default"]).code, 0);
  w.upsert("daily-summary", "0 21 * * *", "Daily summary task for the fixture notebook");
  w.upsert("breakfast", "0 8 * * *", "Daily summary task for the fixture breakfast");
  // Narrow no-break space before PM, as Intl.DateTimeFormat renders it.
  const line = "d6a48f77 — Every day at 9:00\u202fPM (recurring) [session-only], next run Nov 26 9:30pm: Daily summary task…";
  const r = w.wb(["audit"], line);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^relinked key=daily-summary id=d6a48f77$/m);
  // The 8:00 AM entry shares the visible prompt prefix but not the schedule: still an orphan.
  assert.match(r.out, /^orphan key=breakfast cron="0 8 \* \* \*"$/m);
  assert.match(r.out, /audit: alive=1\/2 orphaned=1 relinked=1 blocked=0 unknown=0/);
  assert.equal(w.entry("daily-summary")!.harnessTaskId, "d6a48f77");
});

test("ambiguous live matches are blocked, never relinked or reported as orphans", (t) => {
  const w = workspace(t);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "heartbeat-default"]).code, 0);
  w.upsert("summary-a", "0 21 * * *", "Daily summary task for notebook A");
  w.upsert("summary-b", "0 21 * * *", "Daily summary task for notebook B");
  const r = w.wb(["audit"], "d6a48f77 — Every day at 9:00 PM (recurring) [session-only], next run Nov 26 9:30pm: Daily summary task…");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^blocked key=summary-a cron="0 21 \* \* \*" reason=ambiguous-live-match$/m);
  assert.match(r.out, /^blocked key=summary-b /m);
  assert.doesNotMatch(r.out, /^orphan key=/m);
  assert.match(r.out, /audit: alive=0\/2 orphaned=0 relinked=0 blocked=2 unknown=1/);
  assert.equal(w.entry("summary-a")!.harnessTaskId, null);
});

test("unparseable input exits 4, leaves entries and the last good audit untouched, and records the failure", (t) => {
  const w = linkedToSample(t);
  assert.equal(w.wb(["audit"], CURRENT_CRONLIST).code, 0);
  const before = w.registry();

  const drift = w.wb(["audit"], `${CURRENT_CRONLIST}\nJob list follows in a format nobody has seen\n`);
  assert.equal(drift.code, 4);
  assert.match(drift.err, /harness shape drift/);
  assert.match(drift.err, /Job list follows/);
  const after = w.registry();
  assert.deepEqual(after.entries, before.entries);
  assert.deepEqual(after.audit, before.audit);
  assert.equal(after.auditFailure.reason, "unparseable CronList line");

  const blank = w.wb(["audit"], "  \n\n");
  assert.equal(blank.code, 4);
  assert.equal(w.registry().auditFailure.reason, "blank input");
  const errors = fs.readFileSync(path.join(w.ws, "memory", "crons-errors.jsonl"), "utf8");
  assert.match(errors, /harness shape drift/);

  assert.equal(w.wb(["audit"], CURRENT_CRONLIST).code, 0);
  assert.equal(w.registry().auditFailure, undefined, "a successful audit clears the failure");
});

test("the 'scheduled tasks are turned off' header is reported, and 'No scheduled jobs.' orphans everything", (t) => {
  const w = linkedToSample(t);
  const header = "Scheduled tasks are turned off in this session, so these jobs will not run here. CronDelete can remove them.";
  const r = w.wb(["audit"], `${header}\n${CURRENT_CRONLIST}`);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^note: CronList says scheduled tasks are turned off/m);
  assert.deepEqual(w.registry().audit.notes, ["scheduled-tasks-disabled"]);

  const none = w.wb(["audit"], "No scheduled jobs.");
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /audit: alive=0\/5 orphaned=5 relinked=0 blocked=0 unknown=0/);
  assert.equal(w.registry().audit.format, "empty");
});

test("adopt-unknown adopts only rows it can replay losslessly and reports the rest", (t) => {
  const w = workspace(t);
  const input = [
    "aaaaaaa1 — Every 2 hours at :15 (recurring) [session-only], next run Nov 25 5:15pm: Check the made-up rain gauge",
    "aaaaaaa2 — Weekdays at 7:45 AM (recurring), next run Nov 26 7:52am: Stretch break",
    "aaaaaaa3 — Every day at 9:00 PM (recurring) [session-only], next run Nov 26 9:30pm: Daily summary task…",
    "aaaaaaa4 — 17 10,15,21 * * * (recurring) [session-only], next run Nov 25 9:47pm: Water the fixture plants",
    "aaaaaaa5 — Every 30 minutes (recurring) [session-only], next run Nov 25 3:33pm: Run /agent:heartbeat",
    "aaaaaaa6 — 0 9 * * 1 (recurring) [session-only]: Weekly made-up planning note",
    "aaaaaaa7 — Every Sunday at 12:00 AM (recurring) [session-only], next run Nov 30 12:04am: Rotate the fixture logs",
  ].join("\n");
  const r = w.wb(["adopt-unknown"], input);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^adopted key=harness-aaaaaaa1 cron="15 \*\/2 \* \* \*"$/m);
  assert.match(r.out, /^adopted key=harness-aaaaaaa2 cron="45 7 \* \* 1-5"$/m);
  assert.match(r.out, /^skipped id=aaaaaaa3 reason=prompt-truncated-in-cronlist$/m);
  assert.match(r.out, /^adopted key=harness-aaaaaaa4 cron="17 10,15,21 \* \* \*"$/m);
  assert.match(r.out, /^skipped id=aaaaaaa5 reason=duplicate-of-heartbeat-default$/m);
  assert.match(r.out, /^adopted key=harness-aaaaaaa6 cron="0 9 \* \* 1"$/m);
  assert.match(r.out, /^adopted key=harness-aaaaaaa7 cron="0 0 \* \* 0"$/m);
  assert.match(r.out, /^adopt-unknown: adopted=5 skipped=2$/m);

  const adopted = w.entry("harness-aaaaaaa2")!;
  assert.equal(adopted.source, "ad-hoc");
  assert.equal(adopted.prompt, "Stretch break");
  assert.equal(adopted.harnessTaskId, "aaaaaaa2");
  assert.equal(adopted.recurring, true);
  assert.ok(adopted.adoptedAt);
  assert.equal(w.entry("harness-aaaaaaa3"), undefined, "a cut prompt is never stored");

  const again = w.wb(["adopt-unknown"], input);
  assert.match(again.out, /adopt-unknown: adopted=0 skipped=2/);
  assert.equal(w.registry().entries.length, 2 + 5);

  const drift = w.wb(["adopt-unknown"], `${input}\nsomething else entirely`);
  assert.equal(drift.code, 4);
  assert.equal(w.registry().entries.length, 2 + 5, "drift adopts nothing");
});

test("schedule words mirror Claude Code's rendering and map back to an equivalent cron", () => {
  const lib = cronLib();
  const cases: Array<[string, string]> = [
    ["*/30 * * * *", "Every 30 minutes"],
    ["* * * * *", "Every minute"],
    ["*/1 * * * *", "Every minute"],
    ["0 * * * *", "Every hour"],
    ["5 * * * *", "Every hour at :05"],
    ["0 */2 * * *", "Every 2 hours"],
    ["15 */2 * * *", "Every 2 hours at :15"],
    ["30 */1 * * *", "Every hour at :30"],
    ["0 21 * * *", "Every day at 9:00 PM"],
    ["0 0 * * *", "Every day at 12:00 AM"],
    ["30 12 * * *", "Every day at 12:30 PM"],
    ["45 7 * * 1-5", "Weekdays at 7:45 AM"],
    ["0 9 * * 1", "Every Monday at 9:00 AM"],
    ["0 9 * * 7", "Every Sunday at 9:00 AM"],
    ["17 10,15,21 * * *", "17 10,15,21 * * *"],
    ["21 15 2 12 *", "21 15 2 12 *"],
    ["0 9 * * 1,3", "0 9 * * 1,3"],
  ];
  const program = `${lib} $cases | map({cron: .[0], words: (.[0] | humanize), back: (.[0] | humanize | dehumanize)}) | map(. + {again: (.back | humanize)})`;
  const r = spawnSync("jq", ["-n", "-c", "--argjson", "cases", JSON.stringify(cases), program], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout) as Array<{ cron: string; words: string; back: string | null; again: string }>;
  rows.forEach((row, i) => {
    assert.equal(row.words, cases[i][1], `humanize(${row.cron})`);
    assert.ok(row.back, `dehumanize(${row.words}) must recover a cron`);
    assert.equal(row.again, row.words, `${row.cron} → ${row.words} → ${row.back} must mean the same schedule`);
  });
});

test("recreate-args prints the exact CronCreate arguments, including multi-line prompts", (t) => {
  const w = workspace(t);
  const prompt = "Line one of a made-up fixture task.\n  Line two keeps \"quotes\" and $dollars.\nLine three.";
  w.upsert("multi-line", "0 9 * * 1", prompt, { recurring: false });
  const r = w.wb(["recreate-args", "--key", "multi-line"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim().split("\n").length, 1, "exactly one JSON line");
  assert.deepEqual(JSON.parse(r.out), { key: "multi-line", cron: "0 9 * * 1", prompt, recurring: false, durable: true });

  assert.equal(w.wb(["recreate-args", "--key", "missing"]).code, 1);
  assert.equal(w.wb(["tombstone", "--key", "multi-line"]).code, 0);
  const gone = w.wb(["recreate-args", "--key", "multi-line"]);
  assert.equal(gone.code, 1);
  assert.match(gone.err, /tombstoned/);
});

test("the SessionStart envelope carries counts only and stays small for large registries", (t) => {
  const w = workspace(t);
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) fs.writeFileSync(path.join(w.ws, name), `# ${name}\nFixture.\n`);
  const filler = "made-up instruction text ".repeat(60);
  for (let i = 1; i <= 40; i++) {
    w.upsert(`fixture-${i}`, `${i % 60} 9 * * *`, `UNIQUE-PROMPT-MARKER-${i}\nYou are a fixture agent.\n${filler}\nEnd of task ${i}.`);
  }
  for (const key of ["fixture-1", "fixture-2"]) assert.equal(w.wb(["pause", "--key", key]).code, 0);
  for (const key of ["fixture-3", "fixture-4", "fixture-5"]) assert.equal(w.wb(["tombstone", "--key", key]).code, 0);

  // A stale marker (20 min) is cleared; the hook never creates one itself.
  fs.writeFileSync(w.marker, "");
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(w.marker, old, old);
  const r = w.run(RECONCILE, []);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^EXPECTED: 37 active reminder\(s\) in memory\/crons\.json \(2 paused, 3 deleted — both skipped\)\.$/m);
  assert.ok(Buffer.byteLength(r.out) < 8 * 1024, `envelope is ${Buffer.byteLength(r.out)} bytes`);
  assert.doesNotMatch(r.out, /UNIQUE-PROMPT-MARKER/);
  assert.match(r.out, /recreate-args --key <key>/);
  assert.match(r.out, /a \\n inside the prompt is a line break/);
  assert.equal(fs.existsSync(w.marker), false, "stale marker removed, no new marker created");

  // A fresh marker may belong to a concurrent import/reconcile: kept.
  fs.writeFileSync(w.marker, "");
  assert.equal(w.run(RECONCILE, []).code, 0);
  assert.equal(fs.existsSync(w.marker), true);
});

test("CronDelete tombstones the entry even while a reconcile marker is fresh", (t) => {
  const w = workspace(t);
  w.upsert("plant-reminder", "0 18 * * *", "Water the made-up fixture plants", { id: "cafe0001" });
  w.upsert("legacy-shape", "0 19 * * *", "Feed the made-up fixture fish", { id: "cafe0002" });
  w.upsert("text-shape", "0 20 * * *", "Close the made-up fixture window", { id: "cafe0003" });
  w.upsert("kept", "0 21 * * *", "Read a made-up fixture chapter", { id: "cafe0004" });
  fs.writeFileSync(w.marker, "");

  // Current harness response: {"id": …}
  assert.equal(w.posttool({ tool_name: "CronDelete", tool_input: { id: "cafe0001" }, tool_response: { id: "cafe0001" } }).code, 0);
  assert.ok(w.entry("plant-reminder")!.tombstone, "deleted during a reconcile must be tombstoned");
  assert.equal(w.entry("plant-reminder")!.tombstoneReason, "cron-delete");
  // Earlier shapes.
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "cafe0002" }, tool_response: { cancelled: true } });
  assert.ok(w.entry("legacy-shape")!.tombstone);
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "cafe0003" }, tool_response: "Cancelled job cafe0003." });
  assert.ok(w.entry("text-shape")!.tombstone);
  // Explicit failures never tombstone.
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "cafe0004" }, tool_response: { cancelled: false } });
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "cafe0004" }, tool_response: "No scheduled job with id 'cafe0004'" });
  assert.equal(w.entry("kept")!.tombstone, null);

  // CronCreate capture is still suppressed by a fresh marker (reconcile replays)…
  const create = (id: string, response: unknown) =>
    w.posttool({ tool_name: "CronCreate", tool_input: { cron: "5 4 * * *", prompt: `Made-up task ${id}`, recurring: true }, tool_response: response });
  create("beef0001", { id: "beef0001", humanSchedule: "Every day at 4:05 AM", recurring: true, durable: false });
  assert.equal(w.entry("harness-beef0001"), undefined);
  // …and captured without it, including the text form "Scheduled one-shot task <id>".
  fs.rmSync(w.marker);
  create("beef0002", "Scheduled one-shot task beef0002 (5 4 * * *). Session-only (not written to disk, dies when Claude exits).");
  assert.equal(w.entry("harness-beef0002")?.harnessTaskId, "beef0002");
});

test("pause keeps the entry whether it runs before or after the CronDelete", (t) => {
  const w = workspace(t);
  w.upsert("new-order", "0 7 * * *", "Made-up morning stretch", { id: "dada0001" });
  w.upsert("legacy-order", "0 8 * * *", "Made-up second stretch", { id: "dada0002" });
  w.upsert("deleted", "0 9 * * *", "Made-up third stretch", { id: "dada0003" });

  const paused = w.wb(["pause", "--key", "new-order"]);
  assert.equal(paused.out.trim(), "paused key=new-order previousTaskId=dada0001");
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "dada0001" }, tool_response: { id: "dada0001" } });
  assert.deepEqual([w.entry("new-order")!.paused, w.entry("new-order")!.tombstone], [true, null]);

  fs.writeFileSync(w.marker, "");
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "dada0002" }, tool_response: { id: "dada0002" } });
  assert.ok(w.entry("legacy-order")!.tombstone);
  assert.equal(w.wb(["pause", "--key", "legacy-order"]).code, 0);
  assert.deepEqual([w.entry("legacy-order")!.paused, w.entry("legacy-order")!.tombstone], [true, null]);

  // A plain delete with no pause afterwards stays deleted.
  w.posttool({ tool_name: "CronDelete", tool_input: { id: "dada0003" }, tool_response: { id: "dada0003" } });
  assert.ok(w.entry("deleted")!.tombstone);
  assert.equal(w.entry("deleted")!.paused, false);
});

test("doctor shows the audit's age and never presents an old or failing audit as current", (t) => {
  const w = linkedToSample(t);
  const file = path.join(w.ws, "memory", "crons.json");
  const write = (mutate: (r: Registry) => void) => {
    const reg = w.registry();
    mutate(reg);
    fs.writeFileSync(file, JSON.stringify(reg, null, 2));
  };
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, "Z");

  assert.equal(w.wb(["audit"], CURRENT_CRONLIST).code, 0);
  let check = checkCronRegistry(w.ws);
  assert.equal(check.status, "ok", check.message);
  assert.match(check.message, /last audit \S+ \(\d+s ago\): 5\/5 alive/);
  // Same buckets as the SessionStart envelope: paused-then-deleted counts as deleted only.
  w.upsert("paused-then-deleted", "0 6 * * *", "Made-up fixture reminder that was paused, then deleted");
  assert.equal(w.wb(["pause", "--key", "paused-then-deleted"]).code, 0);
  assert.equal(w.wb(["tombstone", "--key", "paused-then-deleted"]).code, 0);
  assert.match(checkCronRegistry(w.ws).message, /^5 active · 1 paused · 1 tombstoned · last audit /);

  write((r) => { r.audit = { ...r.audit, at: iso(10 * 60_000), alive: 3, orphaned: 2, orphanKeys: ["daily-summary", "weekly-review"] }; });
  check = checkCronRegistry(w.ws);
  assert.equal(check.status, "warn");
  assert.match(check.message, /\(10m ago\): 2 ORPHANED \(daily-summary, weekly-review\) — not firing/);

  write((r) => { r.audit = { ...r.audit, at: iso(14 * 24 * 3600_000) }; });
  check = checkCronRegistry(w.ws);
  assert.equal(check.status, "warn");
  assert.match(check.message, /\(14d ago\): 2 orphaned as of that audit/);
  assert.doesNotMatch(check.message, /not firing/);

  write((r) => { r.auditFailure = { at: iso(60_000), reason: "unparseable CronList line" }; });
  check = checkCronRegistry(w.ws);
  assert.equal(check.status, "warn");
  assert.match(check.message, /audit FAILING since .* \(1m ago\): unparseable CronList line; stored result 3\/5 alive, 2 orphaned is from .* \(14d ago\) and may be stale/);
  assert.doesNotMatch(check.message, /ORPHANED/);

  write((r) => { delete r.auditFailure; r.audit = { ...r.audit, at: iso(3 * 24 * 3600_000), alive: 5, orphaned: 0, orphanKeys: [] }; });
  check = checkCronRegistry(w.ws);
  assert.equal(check.status, "warn");
  assert.match(check.message, /\(3d ago\): 5\/5 alive — audit is stale/);
});
