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
const FIRED = path.join(repository, "hooks", "cron-fired.sh");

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

// --- one-shots: fired vs missed ------------------------------------------------

type FireTracking = { firedTracking?: { since: string } };
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Workspace with helpers for one-shots, the UserPromptSubmit fire hook and SessionStart; fire tracking not started. */
function oneShots(t: TestContext) {
  const w = workspace(t);
  const now = Math.floor(Date.now() / 1000);
  let minute = 0;
  const oneShot = (key: string, prompt: string, targetEpoch: number | null, id: string) => {
    const cron = `${minute++} 7 7 7 *`; // distinct per entry, like real one-shots
    const args = ["upsert", "--key", key, "--harness-task-id", id, "--source", "ad-hoc", "--cron", cron, "--prompt", prompt, "--recurring", "false"];
    if (targetEpoch !== null) args.push("--target-epoch", String(targetEpoch));
    const r = w.wb(args);
    assert.equal(r.code, 0, r.err);
  };
  // What Claude Code hands a UserPromptSubmit hook for a typed prompt or a scheduled task that fires.
  const fire = (prompt: string) => w.run(FIRED, [], JSON.stringify({ session_id: "s", transcript_path: "/dev/null", cwd: w.ws, hook_event_name: "UserPromptSubmit", prompt }));
  const sessionStart = (source: string) => w.run(RECONCILE, [], JSON.stringify({ hook_event_name: "SessionStart", source }));
  const trackingSince = () => (w.registry() as Registry & FireTracking).firedTracking?.since ?? null;
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) fs.writeFileSync(path.join(w.ws, name), `# ${name}\nFixture.\n`);
  return { ...w, now, oneShot, fire, sessionStart, trackingSince };
}

/** Workspace whose fire tracking began two hours ago (the fire hook first ran then). */
function tracked(t: TestContext) {
  const w = oneShots(t);
  assert.equal(w.trackingSince(), null, "seed-defaults does not start fire tracking");
  const first = w.fire("first made-up prompt of a session that loaded the fire hook");
  assert.equal(first.code, 0, first.err);
  assert.ok(w.trackingSince(), "the first prompt the fire hook sees starts tracking");
  const file = path.join(w.ws, "memory", "crons.json");
  const reg = w.registry() as Registry & FireTracking;
  reg.firedTracking = { since: isoSeconds(Date.now() - 2 * 3600_000) };
  fs.writeFileSync(file, JSON.stringify(reg, null, 2));
  return w;
}

test("a fired one-shot is retired by the UserPromptSubmit hook; one that never fired is reported as missed", (t) => {
  const w = tracked(t);
  w.oneShot("fired", "Reminder for the fixture owner: water the made-up plants", w.now - 1800, "f1f1f1f1");
  w.oneShot("never-fired", "Reminder for the fixture owner: call the made-up bakery", w.now - 1800, "f2f2f2f2");

  const hook = w.fire("Reminder for the fixture owner: water the made-up plants");
  assert.equal(hook.code, 0, hook.err);
  assert.equal(hook.out, "", "UserPromptSubmit stdout would be injected into the conversation");
  const fired = w.entry("fired")!;
  assert.ok(fired.firedAt, "firedAt recorded");
  assert.equal(fired.tombstone, fired.firedAt, "retired on the spot");
  assert.equal(fired.tombstoneReason, "fired");

  const prune = w.wb(["prune-expired"]);
  assert.equal(prune.code, 0, prune.err);
  assert.match(prune.out, /^missed key=never-fired due="\d{4}-\d{2}-\d{2} \d{2}:\d{2}"$/m);
  assert.doesNotMatch(prune.out, /key=fired\b/);
  assert.match(prune.out, /^prune-expired: pruned=0 missed=1 suspects=0$/m);
  const missed = w.entry("never-fired")!;
  assert.equal(missed.tombstoneReason, "missed");
  assert.ok(missed.tombstone && missed.missedAt);
  assert.match(missed.note, /\[missed .*: due \d{4}-\d{2}-\d{2} \d{2}:\d{2}, never fired\]/);
  // Retired either way: neither is expected by the audit, so no repair re-creates them.
  const audit = w.wb(["audit"], "No scheduled jobs.");
  assert.match(audit.out, /audit: alive=0\/2 orphaned=2 /, "only the two default crons are expected");

  const listed = w.wb(["missed"]);
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /^missed key=never-fired due="[^"]+" late=30m prompt="Reminder for the fixture owner: call the made-up bakery"$/m);
  assert.match(listed.out, /^missed: pending=1$/m);
  assert.match(checkCronRegistry(w.ws).message, /1 missed reminder\(s\) not yet reported \(never-fired\)/);
  assert.equal(checkCronRegistry(w.ws).status, "warn");

  // The next session start tells the agent to report it; /clear and compaction do not.
  const start = w.sessionStart("startup");
  assert.equal(start.code, 0, start.err);
  assert.match(start.out, /=== CLAWCODE MISSED REMINDERS ===\n.*never fired[\s\S]*missed key=never-fired due=/);
  assert.match(start.out, /missed --ack <key>/);
  assert.doesNotMatch(w.sessionStart("compact").out, /MISSED REMINDERS/);
  assert.doesNotMatch(w.sessionStart("clear").out, /MISSED REMINDERS/);

  const ack = w.wb(["missed", "--ack", "never-fired"]);
  assert.equal(ack.code, 0, ack.err);
  assert.equal(ack.out.trim(), "acked key=never-fired");
  assert.ok(w.entry("never-fired")!.missedNotifiedAt);
  assert.match(w.wb(["missed"]).out, /^missed: pending=0$/m);
  assert.doesNotMatch(w.sessionStart("startup").out, /MISSED REMINDERS/);
  assert.equal(checkCronRegistry(w.ws).message.includes("missed"), false);
  const again = w.wb(["missed", "--ack", "never-fired"]);
  assert.equal(again.code, 1);
  assert.match(again.err, /not a pending missed reminder/);
});

test("mark-fired only takes a due, unfired one-shot with the same prompt", (t) => {
  const w = tracked(t);
  const file = path.join(w.ws, "memory", "crons.json");
  w.oneShot("future", "Made-up reminder A", w.now + 3600, "a0000001");
  w.oneShot("early", "Made-up reminder B", w.now + 60, "a0000002");
  w.oneShot("older", "Made-up reminder C", w.now - 600, "a0000003");
  w.oneShot("newer", "Made-up reminder C", w.now - 5, "a0000004");
  w.oneShot("no-target", "Made-up reminder D", null, "a0000005");
  w.upsert("recurring", "0 9 * * *", "Made-up reminder E");

  // An ordinary prompt changes nothing (no write, no lock left behind).
  const before = fs.readFileSync(file, "utf8");
  for (const prompt of ["hola, ¿cómo estás?", "Made-up reminder A", "Made-up reminder E"]) {
    assert.equal(w.fire(prompt).code, 0);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before, "a future one-shot or a recurring cron is never marked");
  assert.equal(fs.existsSync(path.join(w.ws, "memory", ".crons-lock")), false);

  // One-shots set for :00/:30 run up to 90 s early.
  w.fire("Made-up reminder B");
  assert.equal(w.entry("early")!.tombstoneReason, "fired");
  // Same prompt twice: each fire takes one entry, the most recently due first.
  w.fire("  Made-up   reminder C\r\n");
  assert.ok(w.entry("newer")!.firedAt);
  assert.equal(w.entry("older")!.firedAt ?? null, null);
  w.fire("Made-up reminder C");
  assert.ok(w.entry("older")!.firedAt);
  // Due now vs. due in two minutes with the same prompt: the fire belongs to the one already due.
  w.oneShot("due-now", "Made-up reminder G", w.now - 5, "a0000007");
  w.oneShot("due-soon", "Made-up reminder G", w.now + 120, "a0000008");
  w.fire("Made-up reminder G");
  assert.ok(w.entry("due-now")!.firedAt);
  assert.equal(w.entry("due-soon")!.firedAt ?? null, null);
  // A legacy one-shot without targetEpoch is matched by its prompt alone.
  w.fire("Made-up reminder D");
  assert.equal(w.entry("no-target")!.tombstoneReason, "fired");
  assert.equal(w.entry("future")!.tombstone, null);
  assert.equal(w.entry("recurring")!.tombstone, null);

  // Due while Claude was busy: prune retired it as missed, then the queued prompt ran.
  w.oneShot("busy", "Made-up reminder F", w.now - 60, "a0000006");
  assert.match(w.wb(["prune-expired"]).out, /^missed key=busy /m);
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed key=busy /m);
  assert.doesNotMatch(w.wb(["missed"]).out, /key=busy/, "a miss newer than the grace period is not reported yet");
  w.fire("Made-up reminder F");
  const busy = w.entry("busy")!;
  assert.equal(busy.tombstoneReason, "fired-late");
  assert.ok(busy.firedAt && busy.missedAt);
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed: pending=0$/m);

  // Re-creating a retired key (e.g. a re-import) starts clean: no stale fire state.
  const revive = w.wb(["upsert", "--key", "busy", "--source", "ad-hoc", "--cron", "59 7 7 7 *", "--prompt", "Made-up reminder F again", "--recurring", "false", "--target-epoch", String(w.now + 7200)]);
  assert.equal(revive.code, 0, revive.err);
  const revived = w.entry("busy")!;
  assert.deepEqual([revived.tombstone, revived.firedAt, revived.missedAt, revived.missedNotifiedAt, revived.tombstoneReason], [null, undefined, undefined, undefined, undefined]);
  assert.match(w.wb(["prune-expired"]).out, /pruned=0 missed=0/, "a revived future one-shot is not retired");
});

test("one-shots due before fire tracking began are retired silently, as before", (t) => {
  const w = oneShots(t);
  w.oneShot("legacy", "Made-up legacy reminder", w.now - 3600, "c0000001");
  const prune = w.wb(["prune-expired"]);
  assert.match(prune.out, /^pruned key=legacy$/m);
  assert.match(prune.out, /^prune-expired: pruned=1 missed=0 suspects=0$/m);
  const legacy = w.entry("legacy")!;
  assert.equal(legacy.tombstoneReason, "expired");
  assert.match(legacy.note, /\[auto-pruned .*: one-shot targetEpoch passed\]/);
  assert.equal(legacy.missedAt ?? null, null);
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed: pending=0$/m);

  // Tracking starts with the first prompt the hook sees, never backdated;
  // a reminder due before that is still retired silently.
  assert.equal(w.fire("made-up first prompt").code, 0);
  const since = Date.parse(w.trackingSince()!);
  assert.ok(Math.abs(since - Date.now()) < 120_000, "since = when the fire hook first ran");
  w.oneShot("before-tracking", "Made-up reminder due before tracking began", w.now - 1800, "c0000002");
  assert.match(w.wb(["prune-expired"]).out, /^prune-expired: pruned=1 missed=0 suspects=0$/m);
  assert.equal(w.entry("before-tracking")!.tombstoneReason, "expired");
  assert.equal(w.wb(["seed-defaults"]).code, 0);
  assert.equal(Date.parse(w.trackingSince()!), since, "seed-defaults never moves since");
});

test("a session that never loaded the fire hook reports nothing as missed (plugin updated under a running session)", (t) => {
  // Claude Code registers hooks when a session starts. A session that was
  // already running when the plugin files were replaced keeps firing its
  // one-shots without the UserPromptSubmit hook (no firedAt), yet runs the
  // new SessionStart script on /clear and compaction, and the heartbeat runs
  // the new prune-expired/missed by hand. None of that may start tracking.
  const w = oneShots(t);
  const keys = ["inc-1", "inc-2", "inc-3", "inc-4", "inc-5", "inc-6"];
  keys.forEach((key, i) => w.oneShot(key, `Made-up reminder ${i + 1} that fired in the old session`, w.now - (i + 1) * 1800, `d000000${i + 1}`));
  const compact = w.sessionStart("compact");
  assert.equal(compact.code, 0, compact.err);
  assert.match(compact.out, /Pruned expired one-shot reminder\(s\)[^\n]*\n(  pruned key=inc-\d\n){6}/);
  for (const source of ["clear", "compact"]) {
    const start = w.sessionStart(source);
    assert.equal(start.code, 0, start.err);
    assert.doesNotMatch(start.out, /MISSED REMINDERS|missed key=/);
  }
  // The heartbeat's by-hand path (no CronList hook in that session either).
  const prune = w.wb(["prune-expired"]);
  assert.equal(prune.code, 0, prune.err);
  assert.match(prune.out, /^prune-expired: pruned=0 missed=0 suspects=0$/m);
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed: pending=0$/m);
  for (const key of keys) {
    const e = w.entry(key)!;
    assert.equal(e.tombstoneReason, "expired", key);
    assert.equal(e.missedAt ?? null, null, key);
  }
  assert.equal(w.trackingSince(), null, "nothing in a session without the fire hook starts tracking");

  // After the restart the new session loads the hook: nothing is reported at
  // startup, and its first prompt starts tracking.
  const restart = w.sessionStart("startup");
  assert.equal(restart.code, 0, restart.err);
  assert.doesNotMatch(restart.out, /MISSED REMINDERS/);
  assert.equal(checkCronRegistry(w.ws).message.includes("missed"), false);
  assert.equal(w.trackingSince(), null);
  const first = w.fire("made-up first prompt after the restart");
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out, "", "the hook stays silent when it starts tracking");
  assert.ok(w.trackingSince());
});

test("the first prompt the fire hook sees starts tracking; later prompts write nothing", (t) => {
  const w = oneShots(t);
  const file = path.join(w.ws, "memory", "crons.json");
  assert.equal(w.trackingSince(), null, "a fresh registry has not started tracking");

  // A payload without a prompt is not a UserPromptSubmit: it starts nothing.
  for (const payload of [{ hook_event_name: "UserPromptSubmit" }, { prompt: null }, "not json"]) {
    const r = w.run(FIRED, [], typeof payload === "string" ? payload : JSON.stringify(payload));
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(w.trackingSince(), null);

  const before = w.registry();
  const direct = w.wb(["mark-fired"], JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "made-up ordinary prompt" }));
  assert.equal(direct.code, 0, direct.err);
  assert.match(direct.out, /^tracking since=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
  const after = w.registry() as Registry & FireTracking;
  assert.equal(after.firedTracking!.since, direct.out.match(/since=(\S+)/)![1]);
  assert.deepEqual(after.entries, before.entries, "starting tracking touches no entry");

  // From then on an ordinary prompt is a no-op: no write, no lock left behind.
  const bytes = fs.readFileSync(file, "utf8");
  for (const prompt of ["made-up second prompt", "made-up third prompt"]) assert.equal(w.fire(prompt).code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(fs.existsSync(path.join(w.ws, "memory", ".crons-lock")), false);

  // An unreadable since is treated as not started and replaced.
  const reg = w.registry() as Registry & { firedTracking?: unknown };
  reg.firedTracking = "garbage";
  fs.writeFileSync(file, JSON.stringify(reg, null, 2));
  assert.match(w.wb(["mark-fired"], JSON.stringify({ prompt: "made-up prompt" })).out, /^tracking since=/m);
  assert.ok(Date.parse(w.trackingSince()!));

  // When the first prompt the hook sees is a fire, it records both.
  const w2 = oneShots(t);
  w2.oneShot("due", "Made-up reminder due now", w2.now - 5, "e0000001");
  const both = w2.wb(["mark-fired"], JSON.stringify({ prompt: "Made-up reminder due now" }));
  assert.match(both.out, /^tracking since=\S+\nfired key=due$/m);
  assert.equal(w2.entry("due")!.tombstoneReason, "fired");
  assert.ok(w2.trackingSince());
});

test("once tracking has started, a reminder that comes due while Claude Code is closed is reported at the next start", (t) => {
  const w = oneShots(t);
  assert.equal(w.sessionStart("startup").code, 0);
  assert.equal(w.fire("made-up prompt in a session that loaded the fire hook").code, 0);
  assert.ok(w.trackingSince());
  // Say that session began an hour ago. Ten minutes in, two reminders came
  // due: one fired (the hook saw its prompt), the other came due after
  // Claude Code was closed.
  const sinceEpoch = w.now - 3600;
  const file = path.join(w.ws, "memory", "crons.json");
  const reg = w.registry() as Registry & FireTracking;
  reg.firedTracking = { since: isoSeconds(sinceEpoch * 1000) };
  fs.writeFileSync(file, JSON.stringify(reg, null, 2));
  w.oneShot("delivered", "Made-up reminder that fires", sinceEpoch + 600, "f0000001");
  w.oneShot("lost", "Made-up reminder nobody was there to fire", sinceEpoch + 600, "f0000002");
  assert.equal(w.fire("Made-up reminder that fires").code, 0);
  assert.equal(w.entry("delivered")!.tombstoneReason, "fired");

  const start = w.sessionStart("startup");
  assert.equal(start.code, 0, start.err);
  assert.match(start.out, /=== CLAWCODE MISSED REMINDERS ===[\s\S]*missed key=lost due=/);
  assert.doesNotMatch(start.out, /key=delivered/);
  const lost = w.entry("lost")!;
  assert.equal(lost.tombstoneReason, "missed");
  assert.ok(lost.missedAt);
  assert.match(checkCronRegistry(w.ws).message, /1 missed reminder\(s\) not yet reported \(lost\)/);
});

test("a one-shot that may have fired early, before tracking began, is never reported as missed", (t) => {
  // Claude Code runs one-shots set for :00/:30 up to 90 s early: one due at
  // 12:30 can run at 12:28:30 in a session without the fire hook, and after a
  // restart at 12:29 the first prompt (12:29:10) starts tracking. Only a
  // one-shot whose earliest possible run came after that can be missed.
  const w = tracked(t);
  const since = Date.parse(w.trackingSince()!) / 1000;
  w.oneShot("ran-early-unseen", "Made-up reminder that ran early in the old session", since + 100, "a1000001");
  w.oneShot("really-missed", "Made-up reminder due well after tracking began", since + 600, "a1000002");
  const prune = w.wb(["prune-expired"]);
  assert.equal(prune.code, 0, prune.err);
  assert.match(prune.out, /^pruned key=ran-early-unseen$/m);
  assert.match(prune.out, /^missed key=really-missed /m);
  assert.equal(w.entry("ran-early-unseen")!.tombstoneReason, "expired");
  assert.equal(w.entry("ran-early-unseen")!.missedAt ?? null, null);
  assert.equal(w.entry("really-missed")!.tombstoneReason, "missed");
});

test("missed --ack-all acknowledges what the listing shows, and old misses age out", (t) => {
  const w = tracked(t);
  w.oneShot("m1", "Made-up reminder one", w.now - 3600, "b0000001");
  const m2 = "Made-up \"quoted\" reminder two, long enough to be cut in the listing because it keeps going and going past the limit of one hundred and sixty characters, on purpose";
  w.oneShot("m2", m2, w.now - 1800, "b0000002");
  w.oneShot("m3", "Made-up reminder three, due a minute ago", w.now - 60, "b0000003");
  assert.match(w.wb(["prune-expired"]).out, /missed=3/);
  const listing = w.wb(["missed"]).out;
  assert.match(listing, /^missed key=m1 due="[^"]+" late=1h00m prompt="Made-up reminder one"$/m);
  assert.match(listing, /^missed key=m2 due="[^"]+" late=30m prompt="Made-up \u201dquoted\u201d reminder two[^"]*\u2026"$/m);
  const file = path.join(w.ws, "memory", "crons.json");
  const reg = w.registry();
  reg.entries.find((e) => e.key === "m1")!.missedAt = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(reg, null, 2));
  assert.doesNotMatch(w.wb(["missed"]).out, /key=m1/, "missed more than 7 days ago");
  assert.equal(w.wb(["missed", "--show", "m2"]).out, `${m2}\n`, "--show prints the whole prompt");
  assert.equal(w.wb(["missed", "--show", "harness-nope"]).code, 1);
  // --ack-all takes what the listing shows (m3 is inside the 15-minute grace)…
  const all = w.wb(["missed", "--ack-all"]);
  assert.equal(all.out.trim(), "acked key=m2");
  assert.match(w.wb(["missed"]).out, /^missed: pending=0$/m);
  // …while an explicit --ack works for any untold one, as listed by `missed --grace 0`.
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed key=m3 /m);
  assert.equal(w.wb(["missed", "--ack", "m3"]).out.trim(), "acked key=m3");
  assert.match(w.wb(["missed", "--grace", "0"]).out, /^missed: pending=0$/m);
  assert.equal(w.wb(["missed", "--grace", "soon"]).code, 2);
  for (const flag of ["--ack", "--grace", "--show"]) {
    const r = w.wb(["missed", flag]);
    assert.equal(r.code, 2, `${flag} without a value must exit, not loop`);
    assert.match(r.err, /needs a value/);
  }
  assert.equal(w.wb(["missed", "--ack", ""]).code, 2);
});

test("hooks.json runs the fire tracker on every submitted prompt", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repository, "hooks", "hooks.json"), "utf8")).hooks;
  const commands = (hooks.UserPromptSubmit ?? []).flatMap((g: any) => g.hooks.map((h: any) => h.command));
  assert.ok(commands.includes("bash ${CLAUDE_PLUGIN_ROOT}/hooks/cron-fired.sh"), JSON.stringify(commands));
});

// --- CronList: the PostToolUse hook audits it, the model only calls it ----------

/** What a PostToolUse hook receives for CronList: the tool's structured result. */
const cronListCall = (toolResponse: unknown) => ({
  session_id: "s", transcript_path: "/dev/null", hook_event_name: "PostToolUse",
  tool_name: "CronList", tool_input: {}, tool_response: toolResponse, tool_use_id: "toolu_fixture",
});
const job = (id: string, cron: string, prompt: string, extra: Record<string, unknown> = {}) =>
  ({ id, cron, humanSchedule: cron, prompt, recurring: true, durable: false, nextFireAt: 1794413281332.27, ...extra });

test("calling CronList is enough: the PostToolUse hook prunes, audits with full prompts and reports", (t) => {
  const w = tracked(t);
  assert.equal(w.wb(["set-alive", "--key", "heartbeat-default", "--harness-task-id", "2fff8a50"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  const longPrompt = "Reminder: weekly review of X with the made-up checklist\nSecond line that the text listing never shows";
  w.upsert("weekly-review", "17 10,15,21 * * *", longPrompt); // id never recorded: relinked by its full prompt
  w.upsert("daily-summary", "0 21 * * *", "Daily summary task for the fixture notebook", { id: "d6a48f77" });
  w.oneShot("never-fired", "Reminder: call the made-up bakery", w.now - 1800, "f2f2f2f2");

  const r = w.posttool(cronListCall({ jobs: [
    job("2fff8a50", "*/30 * * * *", "Run /agent:heartbeat", { humanSchedule: "Every 30 minutes" }),
    job("fdcc4831", "17 10,15,21 * * *", longPrompt),
  ] }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim().split("\n").length, 1, "one JSON line on stdout");
  const out = JSON.parse(r.out);
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  const ctx: string = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /^\[clawcode\] CronList auto-audit .*do NOT pipe this listing/);
  assert.match(ctx, /^relinked key=weekly-review id=fdcc4831$/m);
  assert.match(ctx, /^orphan key=daily-summary cron="0 21 \* \* \*"$/m);
  // The past-due one-shot was retired as missed BEFORE the audit, so it is not an orphan to re-create.
  assert.doesNotMatch(ctx, /^orphan key=never-fired/m);
  assert.match(ctx, /^audit: alive=2\/3 orphaned=1 relinked=1 blocked=0 unknown=0$/m);
  assert.match(ctx, /^missed key=never-fired due="[^"]+" late=30m prompt="Reminder: call the made-up bakery"$/m);

  const reg = w.registry();
  assert.equal(reg.audit.format, "json");
  assert.deepEqual(reg.audit.orphanKeys, ["daily-summary"]);
  assert.equal(w.entry("weekly-review")!.harnessTaskId, "fdcc4831");
  assert.equal(w.entry("heartbeat-default")!.lastSeenAlive, reg.audit.at);
  assert.equal(w.entry("never-fired")!.tombstoneReason, "missed");

  // Repair is unchanged: recreate-args gives the exact arguments for the orphan.
  assert.deepEqual(JSON.parse(w.wb(["recreate-args", "--key", "daily-summary"]).out), { key: "daily-summary", cron: "0 21 * * *", prompt: "Daily summary task for the fixture notebook", recurring: true, durable: true });
  // After the agent re-creates it, the next CronList is re-audited by the hook.
  assert.equal(w.wb(["set-alive", "--key", "daily-summary", "--harness-task-id", "0a0a0a0a"]).code, 0);
  const again = JSON.parse(w.posttool(cronListCall({ jobs: [
    job("2fff8a50", "*/30 * * * *", "Run /agent:heartbeat"),
    job("fdcc4831", "17 10,15,21 * * *", longPrompt),
    job("0a0a0a0a", "0 21 * * *", "Daily summary task for the fixture notebook"),
  ] })).out).hookSpecificOutput.additionalContext;
  assert.match(again, /^audit: alive=3\/3 orphaned=0 relinked=0 blocked=0 unknown=0$/m);
});

test("a past-due one-shot that CronList still lists is queued, not missed", (t) => {
  const w = tracked(t);
  assert.equal(w.wb(["set-alive", "--key", "heartbeat-default", "--harness-task-id", "2fff8a50"]).code, 0);
  assert.equal(w.wb(["pause", "--key", "dreaming-default"]).code, 0);
  w.oneShot("queued", "Reminder: made-up call while Claude was busy", w.now - 1200, "9a9a9a9a");
  const ctx = JSON.parse(w.posttool(cronListCall({ jobs: [
    job("2fff8a50", "*/30 * * * *", "Run /agent:heartbeat"),
    job("9a9a9a9a", "0 7 7 7 *", "Reminder: made-up call while Claude was busy", { recurring: false }),
  ] })).out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^audit: alive=2\/2 orphaned=0 /m);
  assert.doesNotMatch(ctx, /missed key=queued/);
  assert.equal(w.entry("queued")!.tombstone, null);
  // Once it runs, the UserPromptSubmit hook retires it as fired.
  w.fire("Reminder: made-up call while Claude was busy");
  assert.equal(w.entry("queued")!.tombstoneReason, "fired");
  // Without the live id (e.g. after a restart), the same entry would be missed.
  w.oneShot("gone", "Reminder: made-up call that never ran", w.now - 1200, "8b8b8b8b");
  assert.match(w.wb(["prune-expired", "--keep-ids", "2fff8a50, 9a9a9a9a"]).out, /^missed key=gone /m);
  assert.equal(w.wb(["prune-expired", "--keep-ids"]).code, 2);
});

test("the CronList hook also takes a text result, and reports what it cannot audit", (t) => {
  const w = linkedToSample(t);
  const text = JSON.parse(w.posttool(cronListCall(CURRENT_CRONLIST)).out).hookSpecificOutput.additionalContext;
  assert.match(text, /^audit: alive=5\/5 orphaned=0 relinked=0 blocked=0 unknown=0$/m);
  assert.equal(w.registry().audit.format, "schedule-text");
  const empty = JSON.parse(w.posttool(cronListCall({ jobs: [] })).out).hookSpecificOutput.additionalContext;
  assert.match(empty, /^audit: alive=0\/5 orphaned=5 /m);
  assert.equal(w.registry().audit.format, "empty");

  // A one-shot past its time but possibly still queued: an unrecognized
  // listing cannot say, so the hook must not prune it as missed.
  const now = Math.floor(Date.now() / 1000);
  assert.equal(w.wb(["upsert", "--key", "queued", "--harness-task-id", "9c9c9c9c", "--source", "ad-hoc", "--cron", "5 7 7 7 *", "--prompt", "Made-up queued reminder", "--recurring", "false", "--target-epoch", String(now - 600)]).code, 0);
  const before = w.registry();
  for (const weird of [{ tasks: [] }, { jobs: [{ id: "abc", cron: "* * * * *" }] }, `${CURRENT_CRONLIST}\nan unexpected line`]) {
    const r = w.posttool(cronListCall(weird));
    assert.equal(r.code, 0, "never blocks the tool call");
    const ctx = JSON.parse(r.out).hookSpecificOutput.additionalContext;
    assert.match(ctx, /auto-audit FAILED \(exit 4/);
    if (typeof weird !== "string") assert.match(ctx, /unrecognized CronList (result|job)/);
  }
  const after = w.registry();
  assert.deepEqual(after.entries, before.entries, "nothing persisted or pruned on drift");
  assert.equal(w.entry("queued")!.tombstone, null);
  assert.deepEqual(after.audit, before.audit);
  assert.match(after.auditFailure.reason, /unparseable/);

  const missing = JSON.parse(w.posttool({ ...cronListCall(null), tool_response: undefined }).out).hookSpecificOutput.additionalContext;
  assert.match(missing, /auto-audit did not run/);
  fs.rmSync(path.join(w.ws, "memory", "crons.json"));
  const noRegistry = w.posttool(cronListCall({ jobs: [] }));
  assert.equal(noRegistry.code, 0);
  assert.equal(noRegistry.out, "", "before SessionStart seeds the registry there is nothing to audit");
});

test("audit and adopt-unknown read CronList's structured result losslessly", (t) => {
  const w = workspace(t);
  const prompt = "Made-up task with a long body\nthat CronList's text listing would cut after eighty columns, ending in an ellipsis";
  const r = w.wb(["adopt-unknown"], JSON.stringify({ jobs: [job("c0c0c0c0", "45 7 * * 1-5", prompt, { humanSchedule: "Weekdays at 7:45 AM" })] }));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^adopted key=harness-c0c0c0c0 cron="45 7 \* \* 1-5"$/m);
  assert.equal(w.entry("harness-c0c0c0c0")!.prompt, prompt, "full prompt, never a cut one");
  const audit = w.wb(["audit"], JSON.stringify([job("c0c0c0c0", "45 7 * * 1-5", prompt)]));
  assert.equal(audit.code, 0, audit.err);
  assert.match(audit.out, /audit: alive=1\/3 orphaned=2 relinked=0 blocked=0 unknown=0/);
  const drift = w.wb(["audit"], "{\"jobs\": [{\"id\": 7}]}");
  assert.equal(drift.code, 4);
  assert.match(drift.err, /harness shape drift/);
});

test("live-ids reads task ids only from a listing it fully recognizes", (t) => {
  const w = workspace(t);
  assert.deepEqual(w.wb(["live-ids"], JSON.stringify({ jobs: [job("2fff8a50", "*/30 * * * *", "Run /agent:heartbeat"), job("9a9a9a9a", "0 7 7 7 *", "x")] })), { code: 0, out: "2fff8a50,9a9a9a9a\n", err: "" });
  assert.equal(w.wb(["live-ids"], CURRENT_CRONLIST).out, "2fff8a50,fdcc4831,d6a48f77,6bf70155,f81ea967\n");
  assert.equal(w.wb(["live-ids"], "No scheduled jobs.").out, "\n");
  for (const drift of ["", JSON.stringify({ tasks: [] }), JSON.stringify({ jobs: [{ id: 7 }] }), `${CURRENT_CRONLIST}\nan unexpected line`]) {
    assert.equal(w.wb(["live-ids"], drift).code, 4, drift.slice(0, 40));
  }
  assert.equal(w.wb(["live-ids", "--x"]).code, 2);
});

test("a structured CronList job without \"recurring\" is a one-shot, the way Claude Code sends one", (t) => {
  // Current Claude Code includes "recurring": true for recurring jobs and
  // leaves the key out for one-shots.
  const oneShotJob = (id: string, cron: string, prompt: string) => {
    const j: Record<string, unknown> = job(id, cron, prompt);
    delete j.recurring;
    return j;
  };
  const w = workspace(t);
  // Relinked: an unrecorded one-shot entry matches its live job.
  w.upsert("one-week-review", "21 15 2 12 *", "One-week review reminder for the fixture plan", { recurring: false });
  const audit = w.wb(["audit"], JSON.stringify({ jobs: [oneShotJob("f81ea967", "21 15 2 12 *", "One-week review reminder for the fixture plan")] }));
  assert.equal(audit.code, 0, audit.err);
  assert.match(audit.out, /^relinked key=one-week-review id=f81ea967$/m);
  // Adopted as a one-shot, never as a cron that repeats every year.
  const adopt = w.wb(["adopt-unknown"], JSON.stringify({ jobs: [oneShotJob("c1c1c1c1", "13 10 9 12 *", "Made-up one-shot created outside the registry")] }));
  assert.equal(adopt.code, 0, adopt.err);
  assert.match(adopt.out, /^adopted key=harness-c1c1c1c1 /m);
  assert.equal(w.entry("harness-c1c1c1c1")!.recurring, false);
});

test("hooks.json sends CronList results to the cron PostToolUse hook", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repository, "hooks", "hooks.json"), "utf8")).hooks;
  const group = (hooks.PostToolUse ?? []).find((g: any) => g.hooks.some((h: any) => h.command.includes("cron-posttool.sh")));
  assert.ok(group, "cron-posttool.sh registered");
  assert.ok(new RegExp(`^(${group.matcher})$`).test("CronList"));
  assert.ok(["CronCreate", "CronDelete"].every((n) => new RegExp(`^(${group.matcher})$`).test(n)));
});

test("large inputs stay fast: a 40-job structured CronList, a 300 KB prompt, a 1.6 MB result", { timeout: 90_000 }, (t) => {
  // bash 3.2 (macOS /bin/bash) makes "${var//[[:space:]]/}" quadratic: the
  // structured CronList result (~20 KB for 15 real jobs) stalled the audit for
  // minutes. Blank checks are regex tests now.
  const w = workspace(t);
  const body = "made-up instruction words ".repeat(80);
  const jobs = Array.from({ length: 40 }, (_, i) => job((0xe0000000 + i).toString(16), `${i} 9 * * *`, `${body}#${i}`));
  let t0 = Date.now();
  const r = w.posttool(cronListCall({ jobs }));
  const auditMs = Date.now() - t0;
  assert.equal(r.code, 0, r.err);
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /audit: alive=0\/2 orphaned=2 relinked=0 blocked=0 unknown=40/);
  assert.ok(auditMs < 15_000, `CronList hook took ${auditMs} ms`);

  // A pending one-shot does not make long prompts slow: a prompt far longer
  // than any candidate is ruled out before jq normalizes its whitespace.
  const now = Math.floor(Date.now() / 1000);
  assert.equal(w.wb(["upsert", "--key", "pending", "--source", "ad-hoc", "--cron", "1 2 3 4 *", "--prompt", "Made-up pending reminder", "--recurring", "false", "--target-epoch", String(now - 60)]).code, 0);
  t0 = Date.now();
  const f = w.run(FIRED, [], JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "pasted made-up text ".repeat(15000) }));
  const firedMs = Date.now() - t0;
  assert.equal(f.code, 0);
  assert.equal(f.out, "");
  assert.ok(firedMs < 5_000, `UserPromptSubmit hook took ${firedMs} ms on a 300 KB prompt`);
  assert.equal(w.entry("pending")!.firedAt ?? null, null);

  // The parsed listing reaches jq through a file: a 1.6 MB structured result
  // (past what one argv string may carry) is still audited.
  const huge = Array.from({ length: 40 }, (_, i) => job((0xf0000000 + i).toString(16), `${i} 10 * * *`, `${"long made-up prompt body ".repeat(1600)}#${i}`));
  const big = w.wb(["audit"], JSON.stringify({ jobs: huge }));
  assert.equal(big.code, 0, big.err);
  assert.match(big.out, /unknown=40/);
});
