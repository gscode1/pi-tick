// test/pi-tick.test.ts — CLI behavior: validation, runner, plist render
// (plist rendering now lives in the launchd backend module, imported below).

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlags, flagOptionalString, BOOLEAN_FLAGS } from "../extensions/tick/bin/argv.mjs";
import { validateId, validatePrompt, validateCwd } from "../extensions/tick/bin/validate.mjs";
import { formatSchedule, formatNextFire } from "../extensions/tick/bin/display.mjs";
import { augmentedPath } from "../extensions/tick/bin/bin-resolve.mjs";
import { cmdAdd } from "../extensions/tick/bin/commands/add.mjs";
import { cmdList } from "../extensions/tick/bin/commands/list.mjs";
import { cmdDelete } from "../extensions/tick/bin/commands/delete.mjs";
import { cmdEnable } from "../extensions/tick/bin/commands/enable.mjs";
import { cmdDisable } from "../extensions/tick/bin/commands/disable.mjs";
import { cmdRun } from "../extensions/tick/bin/commands/run.mjs";
import { cmdKill } from "../extensions/tick/bin/commands/kill.mjs";
import { cmdConfig } from "../extensions/tick/bin/commands/config.mjs";
import { getActiveRun, isPidAlive, killActiveRun } from "../extensions/tick/bin/run-registry.mjs";
import { loadConfig, saveConfig, PiTickError } from "../extensions/tick/bin/catalog.mjs";
import { configFile } from "../extensions/tick/bin/paths.mjs";
import { extractStderrSignature, extractTaskflowFailure } from "../extensions/tick/bin/runner.mjs";
import { launchdBackend, renderPlist, exactPlistFiles } from "../extensions/tick/bin/backends/launchd.mjs";
import { cronBackend } from "../extensions/tick/bin/backends/cron.mjs";
import { withTempDir, setupEnv, withEnv, teardownEnv, writeStub, readStubLog } from "./_helpers.ts";
import { join, sep, dirname } from "node:path";
import { existsSync, readFileSync, writeFileSync, statSync, mkdirSync, copyFileSync, chmodSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

function mockPi() {
  return `echo '{"type":"message_start","message":{"role":"assistant"}}'
echo '{"type":"message_update","message":{"role":"assistant"}}'
echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":42,"output":7}}}'
echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":100,"output":50}}}'
echo '{"type":"agent_end"}'
exit 0
`;
}

function mockPiFail(code = 1) {
  return `echo "something went wrong" >&2
exit ${code}
`;
}

function mockPiTaskflowFail() {
  const text = [
    "runId: 53a3f8e3",
    "duration: 9s",
    "taskflow run: dev-pr-review-mqltogta-da47a6",
    "failed at: preflight",
    "error: forge: tea not installed",
  ].join("\\n");
  return `echo '${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 2 } } })}'
echo '{"type":"agent_end"}'
exit 0
`;
}

// Mirror a real pi crash: write a named Error to stderr with a trailing
// stack frame, then exit non-zero. Used to assert the runner picks the
// `Error:` line as `RunRecord.error` instead of the trailing frame.
function mockPiCrashWithStack(message = "prompt must be a string") {
  return `printf 'TypeError: ${message}\\n    at ModuleJob.syncLink (node:internal/modules/esm/loader:1:1)\\n    at async Promise.all (index 0)\\n' >&2
exit 1
`;
}

function mockPiSlow(ms = 100) {
  return `sleep ${ms}
exit 0
`;
}

async function captureStdout(fn: (streams: { stdout: any, stderr: any }) => Promise<unknown> | unknown): Promise<string> {
  const out: string[] = [];
  const stdout = {
    write: (chunk: string | Uint8Array) => {
      out.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }
  } as typeof process.stdout;
  const stderr = {
    write: () => true
  } as typeof process.stderr;
  await fn({ stdout, stderr });
  return out.join("");
}

async function captureStderr(fn: (streams: { stdout: any, stderr: any }) => Promise<unknown> | unknown): Promise<string> {
  const out: string[] = [];
  const stdout = {
    write: () => true
  } as typeof process.stdout;
  const stderr = {
    write: (chunk: string | Uint8Array) => {
      out.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }
  } as typeof process.stderr;
  await fn({ stdout, stderr });
  return out.join("");
}

function stubbedLaunchctl() {
  // Log every call and exit 0.
  return `echo "launchctl $@" >> "$LOG"
exit 0
`;
}

function stubbedLaunchctlBootstrapFails() {
  return `echo "launchctl $@" >> "$LOG"
if [ "$1" = "bootstrap" ]; then
  echo "bootstrap failed" >&2
  exit 1
fi
exit 0
`;
}

// ─── Argv parsing ────────────────────────────────────────────────────────

test("parseFlags handles --key value pairs", () => {
  const r = parseFlags(["--prompt", "hello", "--kind", "daily"]);
  assert.equal(r.prompt, "hello");
  assert.equal(r.kind, "daily");
  assert.deepEqual(r._, []);
});

test("parseFlags handles --key=value", () => {
  const r = parseFlags(["--prompt=hi", "--time=09:00"]);
  assert.equal(r.prompt, "hi");
  assert.equal(r.time, "09:00");
});

test("parseFlags treats lone --flag as boolean true", () => {
  const r = parseFlags(["--enabled"]);
  assert.equal(r.enabled, true);
});

test("parseFlags preserves positional args", () => {
  const r = parseFlags(["my-job", "extra"]);
  assert.deepEqual(r._, ["my-job", "extra"]);
});

// ─── Validation ───────────────────────────────────────────────────────────

test("validateId accepts a valid id", () => {
  // No throw.
  validateId("nightly-recap_2.0");
});

test("validateId rejects an empty id", () => {
  assert.throws(() => validateId(""), /invalid id/);
  assert.throws(() => validateId("-leading-dash"), /invalid id/);
  assert.throws(() => validateId("with space"), /invalid id/);
  assert.throws(() => validateId("a".repeat(65)), /invalid id/);
});

test("validatePrompt rejects empty and oversized", () => {
  assert.throws(() => validatePrompt(""), /non-empty/);
  assert.throws(() => validatePrompt("x".repeat(16 * 1024 + 1)), /maximum/);
});

test("validateCwd rejects non-absolute and missing paths", () => {
  assert.throws(() => validateCwd("relative/path"), /absolute/);
  assert.throws(() => validateCwd("/this/does/not/exist/12345"), /does not exist/);
});

test("validateCwd accepts an existing directory", () => {
  validateCwd(tmpdir());
});

// ─── Plist render ─────────────────────────────────────────────────────────

test("renderPlist: once schedule has local Month/Day/Hour/Minute calendar fields", () => {
  const job = { id: "once", cwd: "/tmp", schedule: { kind: "once", value: { at: "2099-07-22T15:30:00.000Z" } } };
  const plist = renderPlist(job, { nodePath: "/usr/local/bin/node", cliPath: "/stable/cli.mjs" });
  assert.match(plist, /<key>Month<\/key>\s*<integer>7<\/integer>/);
  assert.match(plist, /<key>Day<\/key>\s*<integer>22<\/integer>/);
  const local = new Date("2099-07-22T15:30:00.000Z");
  assert.match(plist, new RegExp(`<key>Hour</key>\\s*<integer>${local.getHours()}</integer>`));
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/);
});

test("renderPlist: daily schedule has StartCalendarInterval dict with Hour/Minute", () => {
  const job = makeJob({ id: "daily-job", scheduleKind: "daily", scheduleValue: { time: "09:00" } });
  const plist = renderPlist(job, { nodePath: "/usr/local/bin/node", cliPath: "/stable/cli.mjs" });
  assert.match(plist, /<key>Label<\/key>\s*<string>dev\.pi\.tick\.daily-job<\/string>/);
  assert.match(plist, /<key>ProgramArguments<\/key>/);
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/stable\/cli\.mjs<\/string>/);
  assert.match(plist, /<string>run<\/string>/);
  assert.match(plist, /<string>daily-job<\/string>/);
  assert.match(plist, /<key>WorkingDirectory<\/key>\s*<string>\/tmp<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>/);
  assert.match(plist, /<key>StartCalendarInterval<\/key>/);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>9<\/integer>/);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>0<\/integer>/);
  assert.doesNotMatch(plist, /StartInterval/);
});

test("renderPlist: weekly schedule has StartCalendarInterval array with Weekday numbers", () => {
  const job = makeJob({ id: "weekly-job", scheduleKind: "weekly", scheduleValue: { days: ["sunday", "monday", "wednesday", "saturday"], time: "17:30" } });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c" });
  assert.match(plist, /<key>StartCalendarInterval<\/key>/);
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>0<\/integer>/); // sunday
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>1<\/integer>/); // monday
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>3<\/integer>/); // wednesday
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>6<\/integer>/); // saturday
  assert.match(plist, /<key>Hour<\/key>\s*<integer>17<\/integer>/);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/);
});

test("renderPlist: interval schedule uses StartInterval in seconds", () => {
  const job = makeJob({ id: "tick", scheduleKind: "interval", scheduleValue: { minutes: 2, seconds: 30 } });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c" });
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>150<\/integer>/);
  assert.doesNotMatch(plist, /StartCalendarInterval/);
});

test("renderPlist: envPath is baked into EnvironmentVariables.PATH (fixes launchd minimal PATH)", () => {
  const job = makeJob({ id: "envjob", scheduleKind: "interval", scheduleValue: { minutes: 1, seconds: 0 } });
  const envPath = "/opt/homebrew/bin:/Users/x/.local/bin:/usr/bin:/bin";
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c", envPath });
  assert.match(plist, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>PATH<\/key>/);
  assert.match(plist, /<string>\/opt\/homebrew\/bin:\/Users\/x\/\.local\/bin:\/usr\/bin:\/bin<\/string>/);
});

test("renderPlist: envVars are baked into EnvironmentVariables", () => {
  const job = makeJob({ id: "otel", scheduleKind: "interval", scheduleValue: { minutes: 1, seconds: 0 } });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c", envVars: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" } });
  assert.match(plist, /<key>OTEL_EXPORTER_OTLP_ENDPOINT<\/key>\s*<string>http:\/\/collector:4318<\/string>/);
});

test("renderPlist: no EnvironmentVariables block when envPath is absent", () => {
  const job = makeJob({ id: "noenv", scheduleKind: "interval", scheduleValue: { minutes: 1, seconds: 0 } });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c" });
  assert.doesNotMatch(plist, /EnvironmentVariables/);
});

test("augmentedPath: includes the running node's dir, Homebrew, and system dirs; deduped; no empties", () => {
  const p = augmentedPath("/usr/bin:/bin");
  const parts = p.split(":");
  // the node executing the tests is the most reliable anchor under launchd
  assert.ok(parts.includes(dirname(process.execPath)), "should include dir of process.execPath");
  assert.ok(parts.includes("/opt/homebrew/bin"), "should include Homebrew (Apple silicon)");
  assert.ok(parts.includes("/usr/local/bin"), "should include Homebrew (Intel)/usr-local");
  for (const sys of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    assert.ok(parts.includes(sys), `should include system dir ${sys}`);
  }
  assert.equal(parts.filter((d) => d === "").length, 0, "no empty segments");
  assert.equal(new Set(parts).size, parts.length, "no duplicate dirs");
});

test("augmentedPath: a minimal launchd PATH gains the tool dirs it was missing", () => {
  // Simulates launchd's default: tea/gh (Homebrew) absent.
  const p = augmentedPath("/usr/bin:/bin:/usr/sbin:/sbin");
  assert.ok(p.split(":").includes("/opt/homebrew/bin"));
});

// ─── Interval offset (issue 22) ──────────────────────────────────────────

test("renderPlist: no-offset interval is byte-identical to the pre-offset plist", () => {
  // Hard-coded snapshot of a 2m interval plist with no offset. Any
  // whitespace change in renderPlist will fail this string-equal
  // check, surfacing unintended drift. Pass an explicit logsDir so
  // the output is independent of the host's PI_TICK_DATA_DIR.
  const PLIST_NO_OFFSET_INTERVAL_120 = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.pi.tick.back-compat</string>
  <key>ProgramArguments</key>
  <array>
    <string>/n</string>
    <string>/c</string>
    <string>run</string>
    <string>back-compat</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/tmp</string>
  <key>StandardOutPath</key>
  <string>/test-logs/back-compat.out.log</string>
  <key>StandardErrorPath</key>
  <string>/test-logs/back-compat.err.log</string>
  <key>StartInterval</key>
  <integer>120</integer>
</dict>
</plist>
`;
  // Old-shape value (no `offset` key) — the defensive read should
  // collapse it to no StartCalendarInterval.
  const job = makeJob({
    id: "back-compat",
    scheduleKind: "interval",
    scheduleValue: { minutes: 2, seconds: 0 },
  });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c", logsDir: () => "/test-logs" });
  assert.equal(plist, PLIST_NO_OFFSET_INTERVAL_120);
});

test("renderPlist: interval with explicit 0/0 offset is byte-identical to omitted offset", () => {
  const jobImplicit = makeJob({
    id: "x",
    scheduleKind: "interval",
    scheduleValue: { minutes: 2, seconds: 0 },
  });
  const jobExplicit = makeJob({
    id: "x",
    scheduleKind: "interval",
    scheduleValue: { minutes: 2, seconds: 0, offset: { minutes: 0, seconds: 0 } },
  });
  const plistImplicit = renderPlist(jobImplicit, { nodePath: "/n", cliPath: "/c" });
  const plistExplicit = renderPlist(jobExplicit, { nodePath: "/n", cliPath: "/c" });
  assert.equal(plistImplicit, plistExplicit);
});

test("formatSchedule: interval with no offset returns 'every Xm' (humanized display)", () => {
  // Old-shape value (no offset key) — human-readable display above 60s.
  const s = { kind: "interval", value: { minutes: 2, seconds: 0 } };
  assert.equal(formatSchedule(s), "every 2m");
});

test("formatSchedule: interval with explicit 0/0 offset matches the no-offset string", () => {
  const noOffset = formatSchedule({ kind: "interval", value: { minutes: 2, seconds: 0 } });
  const zeroOffset = formatSchedule({ kind: "interval", value: { minutes: 2, seconds: 0, offset: { minutes: 0, seconds: 0 } } });
  assert.equal(noOffset, zeroOffset);
  assert.equal(noOffset, "every 2m");
});

test("formatSchedule: interval with non-zero offset appends '+Xm offset' (humanized)", () => {
  const out = formatSchedule({ kind: "interval", value: { minutes: 2, seconds: 0, offset: { minutes: 15, seconds: 0 } } });
  assert.equal(out, "every 2m +15m offset");
});

test("formatNextFire: interval with offset is offset-agnostic by design", (t) => {
  // Freeze the clock: the two calls below must see the same "now", or a
  // millisecond tick between them makes a and b differ.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // The display column is a best-effort hint and must not pretend to
  // model the offset — the plist is the source of truth and re-enable
  // shifts the phase. Both shapes must produce the same output.
  const a = formatNextFire({ kind: "interval", value: { minutes: 2, seconds: 0 } });
  const b = formatNextFire({ kind: "interval", value: { minutes: 2, seconds: 0, offset: { minutes: 15, seconds: 0 } } });
  assert.equal(a, b);
  // And it's `now + interval`, not `now + interval + offset`.
  const expectedMs = Date.now() + (2 * 60 + 0) * 1000;
  const actualMs = new Date(a).getTime();
  // ±2s tolerance for the time between Date.now() calls.
  assert.ok(Math.abs(actualMs - expectedMs) < 2000, `expected ~${expectedMs}, got ${actualMs}`);
});

test("cmdAdd persists the offset when --offset-minutes/--offset-seconds are set", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () => cmdAdd([
        "phased",
        "--prompt", "p",
        "--cwd", "/tmp",
        "--kind", "interval",
        "--minutes", "30",
        "--offset-minutes", "15",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.deepEqual(cat.jobs[0].schedule.value.offset, { minutes: 15, seconds: 0 });
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd persists a 0/0 offset by default when flags are absent", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd([
        "nophase",
        "--prompt", "p",
        "--cwd", "/tmp",
        "--kind", "interval",
        "--minutes", "2",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.deepEqual(cat.jobs[0].schedule.value.offset, { minutes: 0, seconds: 0 });
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd rejects negative offset values", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await assert.rejects(
        () => withEnv(env, () => cmdAdd([
          "bad", "--prompt", "p", "--cwd", "/tmp",
          "--kind", "interval", "--minutes", "2",
          "--offset-minutes", "-1",
        ], { stdout: process.stdout as any, stderr: process.stderr as any })),
        /--offset-minutes/,
      );
    } finally {
      teardownEnv(env);
    }
  });
});

// tick_create argv shape: --offset-minutes is pushed when set, omitted
// when absent. Mirrors how the LLM tool constructs argv from
// scheduleValue (the schema for offsetMinutes/offsetSeconds is verified
// at the TypeBox level separately; this test pins the argv logic).
test("tick_create-style argv: --offset-minutes 15 persists offset, --offset-seconds omitted when not set", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      // scheduleValue { offsetMinutes: 15, offsetSeconds: undefined } →
      // tick_create pushes only --offset-minutes 15 (offsetSeconds === null
      // is treated the same as undefined by the tool). We construct the
      // argv that tick_create.execute would build and pass it directly
      // to cmdAdd.
      await withEnv(env, () => cmdAdd([
        "tool-argv",
        "--prompt", "p",
        "--cwd", "/tmp",
        "--kind", "interval",
        "--minutes", "30",
        "--offset-minutes", "15",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.deepEqual(cat.jobs[0].schedule.value.offset, { minutes: 15, seconds: 0 });
    } finally {
      teardownEnv(env);
    }
  });
});

test("renderPlist: XML-escapes special characters", () => {
  const job = makeJob({ id: "weird", scheduleKind: "daily", scheduleValue: { time: "09:00" }, cwd: "/tmp/<weird> & \"quoted\"" });
  const plist = renderPlist(job, { nodePath: "/n", cliPath: "/c" });
  assert.match(plist, /&lt;weird&gt;/);
  assert.match(plist, /&amp;/);
  assert.match(plist, /&quot;quoted&quot;/);
});

// ─── cmdAdd / cmdList / cmdDelete (disabled) ─────────────────────────────

function makeJob(o: Partial<{
  id: string; prompt: string; cwd: string;
  scheduleKind: "interval" | "daily" | "weekly";
  scheduleValue: Record<string, unknown>;
  enabled: boolean; model: string | null;
}> = {}) {
  const sk = o.scheduleKind ?? "daily";
  return {
    id: o.id ?? "test-job",
    prompt: o.prompt ?? "hello",
    cwd: o.cwd ?? "/tmp",
    schedule: sk === "interval"
      ? { kind: "interval", value: o.scheduleValue ?? { minutes: 5, seconds: 0 } }
      : sk === "weekly"
        ? { kind: "weekly", value: o.scheduleValue ?? { days: ["monday"], time: "09:00" } }
        : { kind: "daily", value: o.scheduleValue ?? { time: "09:00" } },
    enabled: o.enabled ?? false,
    model: o.model ?? null,
    piPath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastRun: null,
  };
}

test("cmdAdd creates a disabled job in the catalog", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () => cmdAdd([
        "test-job",
        "--prompt", "do the thing",
        "--cwd", "/tmp",
        "--kind", "daily",
        "--time", "09:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 1);
      assert.equal(cat.jobs[0].id, "test-job");
      assert.equal(cat.jobs[0].enabled, false);
      assert.equal(cat.jobs[0].schedule.kind, "daily");
      assert.equal((statSync(join(dir, "jobs.json")).mode & 0o777), 0o600);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd rejects a duplicate id with a clear error", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd([
        "test-job", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      await withEnv(env, () => cmdAdd([
        "test-job", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "10:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => {
          assert.ok(err instanceof PiTickError);
          assert.equal(err.code, 4);
        },
      );
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 1);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd rejects invalid id, prompt, cwd, time", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      // Bad id
      await withEnv(env, () => cmdAdd([
        "-bad", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
      // Empty prompt
      await withEnv(env, () => cmdAdd([
        "ok", "--prompt", "", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
      // Missing cwd
      await withEnv(env, () => cmdAdd([
        "ok", "--prompt", "x", "--cwd", "/no/such/path/1234", "--kind", "daily", "--time", "09:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
      // Bad time
      await withEnv(env, () => cmdAdd([
        "ok", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "9:00",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd --enabled enables and loads plist via stubbed launchctl", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo "fake node"`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    // No `pi` stub on PATH — so enable should fail at resolvePiPath().
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);

      await withEnv(env, () => cmdAdd([
        "with-enabled",
        "--prompt", "do it",
        "--cwd", "/tmp",
        "--kind", "daily",
        "--time", "09:00",
        "--enabled",
      ], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
      const log = readStubLog(env, "launchctl.log");
      // bootstrap was not called (enable failed at resolvePiPath)
      assert.equal(log.includes("bootstrap"), false);
      // Enable failure rolls the catalog entry back (issue #28), so a retry works.
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      const j = cat.jobs.find((j: { id: string }) => j.id === "with-enabled");
      assert.equal(j, undefined);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd --enabled succeeds end-to-end with stubbed node/pi/launchctl", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);

      const code = await withEnv(env, () => cmdAdd([
        "happy-job",
        "--prompt", "do it",
        "--cwd", "/tmp",
        "--kind", "daily",
        "--time", "09:00",
        "--enabled",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      const j = cat.jobs.find((j: { id: string }) => j.id === "happy-job");
      assert.equal(j.enabled, true);
      // Both piPath and nodePath are resolved and stored at enable time
      // (nodePath runs the stable scheduler CLI; piPath is executed directly).
      assert.ok(j.piPath && j.piPath.length > 0, "piPath is set");
      assert.ok(j.nodePath && j.nodePath.length > 0, "nodePath is set");
      const pp = join(plistDir, "dev.pi.tick.happy-job.plist");
      assert.ok(existsSync(pp));
      const log = readStubLog(env, "launchctl.log");
      assert.match(log, /bootstrap gui\/\d+ \S+dev\.pi\.tick\.happy-job\.plist/);
      assert.match(log, /bootout/);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdDelete on a disabled job removes the catalog entry", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["a", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const code = await withEnv(env, () => cmdDelete(["a"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdDelete on a missing job is idempotent (exit 0)", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const err = await captureStderr(({ stdout, stderr }) => withEnv(env, () => cmdDelete(["nope"], { stdout, stderr })));
      assert.match(err, /no such job/);
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #90: on case-insensitive APFS `delete Foo` used to unlink job foo's plist.
test("cmdDelete with a wrong-case id refuses and leaves the real job's plist (#90)", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      mkdirSync(plistDir, { recursive: true });
      await withEnv(env, () => cmdAdd(["foo", "--prompt", "x", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const plist = join(plistDir, "dev.pi.tick.foo.plist");
      writeFileSync(plist, "<plist/>");
      await withLaunchdBackend(() => withEnv(env, () => cmdDelete(["Foo"], { stdout: process.stdout as any, stderr: process.stderr as any }))).then(
        () => assert.fail("expected refusal"),
        (err) => {
          assert.ok(err instanceof PiTickError);
          assert.notEqual(err.code, 0);
          assert.match(err.message, /did you mean 'foo'/);
        },
      );
      assert.ok(existsSync(plist), "plist untouched");
      assert.equal(JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8")).jobs.length, 1);
      assert.equal(readStubLog(env, "launchctl.log"), "", "launchctl not called");
    } finally {
      teardownEnv(env);
    }
  });
});

test("exactPlistFiles only matches the exact-case file name (#90)", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    mkdirSync(plistDir, { recursive: true });
    writeFileSync(join(plistDir, "dev.pi.tick.foo.plist"), "x");
    writeFileSync(join(plistDir, "dev.pi.tick.foo.plist.disabled"), "x");
    const saved = process.env.PI_TICK_PLIST_DIR;
    process.env.PI_TICK_PLIST_DIR = plistDir;
    try {
      assert.equal(exactPlistFiles("Foo").length, 0);
      assert.deepEqual(exactPlistFiles("foo").map((p: string) => p.split(sep).pop()), ["dev.pi.tick.foo.plist", "dev.pi.tick.foo.plist.disabled"]);
      // unregisterAndDelete for a wrong-case id must not unlink anything, even
      // on a case-insensitive filesystem (the files are found by exact name only).
      const savedPath = process.env.PATH;
      const env = setupEnv({ dataDir: dir, plistDir });
      writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
      process.env.PATH = env.PATH;
      try {
        await launchdBackend.unregisterAndDelete("Foo");
      } finally {
        process.env.PATH = savedPath;
        teardownEnv(env);
      }
      assert.equal(exactPlistFiles("foo").length, 2);
    } finally {
      if (saved === undefined) delete process.env.PI_TICK_PLIST_DIR; else process.env.PI_TICK_PLIST_DIR = saved;
    }
  });
});

test("cmdDelete on an enabled job unloads and unlinks the plist", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);
      await withEnv(env, () => cmdAdd(["x", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", "--enabled"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const pp = join(plistDir, "dev.pi.tick.x.plist");
      assert.ok(existsSync(pp));
      await withEnv(env, () => cmdDelete(["x"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.ok(!existsSync(pp));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdDelete removes logs/<id>.{out,err}.log and runs/<id>/", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["z", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const outLog = join(env.PI_TICK_DATA_DIR, "logs", "z.out.log");
      const errLog = join(env.PI_TICK_DATA_DIR, "logs", "z.err.log");
      const runsDir = join(env.PI_TICK_DATA_DIR, "runs", "z");
      mkdirSync(runsDir, { recursive: true, mode: 0o700 });
      writeFileSync(outLog, "hello", "utf8");
      writeFileSync(errLog, "boom", "utf8");
      writeFileSync(join(runsDir, "2026-01-01T00-00-00-000Z_abcd1234.jsonl"), "{}\n", "utf8");
      assert.ok(existsSync(outLog));
      assert.ok(existsSync(errLog));
      assert.ok(existsSync(runsDir));

      // Force the cron backend so the test does not depend on launchd stubs.
      const savedBackend = process.env.PI_TICK_BACKEND;
      process.env.PI_TICK_BACKEND = "cron";
      const code = await withEnv(env, () => cmdDelete(["z"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      if (savedBackend === undefined) delete process.env.PI_TICK_BACKEND;
      else process.env.PI_TICK_BACKEND = savedBackend;

      assert.equal(code, 0);
      assert.ok(!existsSync(outLog), "out log removed");
      assert.ok(!existsSync(errLog), "err log removed");
      assert.ok(!existsSync(runsDir), "transcript dir removed");

      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdDelete with no logs or transcripts still exits 0", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["q", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const code = await withEnv(env, () => cmdDelete(["q"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs.length, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── enable / disable ────────────────────────────────────────────────────

test("cmdDisable on enabled job unloads and renames plist to .disabled", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);
      await withEnv(env, () => cmdAdd(["y", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", "--enabled"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      await withEnv(env, () => cmdDisable(["y"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.ok(!existsSync(join(plistDir, "dev.pi.tick.y.plist")));
      assert.ok(existsSync(join(plistDir, "dev.pi.tick.y.plist.disabled")));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs[0].enabled, false);
    } finally {
      teardownEnv(env);
    }
  });
});

async function withLaunchdBackend<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PI_TICK_BACKEND;
  process.env.PI_TICK_BACKEND = "launchd";
  try { return await fn(); }
  finally { if (saved === undefined) delete process.env.PI_TICK_BACKEND; else process.env.PI_TICK_BACKEND = saved; }
}

for (const disableFirst of [true, false]) {
  test(`cmdDelete after enable${disableFirst ? " + disable" : ""} leaves no plist files for the id`, async () => {
    await withTempDir(async (dir) => {
      const plistDir = join(dir, "agents");
      const env = setupEnv({ dataDir: dir, plistDir });
      writeStub(env, "node", `echo fake`);
      writeStub(env, "pi", `echo fake-pi`);
      writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
      try {
        const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
        copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
        chmodSync(join(dir, "pi-tick.mjs"), 0o755);
        const io = { stdout: process.stdout as any, stderr: process.stderr as any };
        await withLaunchdBackend(async () => {
          await withEnv(env, () => cmdAdd(["d1", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", "--enabled"], io));
          if (disableFirst) {
            await withEnv(env, () => cmdDisable(["d1"], io));
            assert.ok(existsSync(join(plistDir, "dev.pi.tick.d1.plist.disabled")));
          }
          const code = await withEnv(env, () => cmdDelete(["d1"], io));
          assert.equal(code, 0);
        });
        assert.ok(!existsSync(join(plistDir, "dev.pi.tick.d1.plist")));
        assert.ok(!existsSync(join(plistDir, "dev.pi.tick.d1.plist.disabled")));
      } finally {
        teardownEnv(env);
      }
    });
  });
}

test("cmdDelete of an id missing from the catalog removes only that id's orphan plist files", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      mkdirSync(plistDir, { recursive: true });
      writeFileSync(join(plistDir, "dev.pi.tick.orph.plist.disabled"), "x");
      writeFileSync(join(plistDir, "dev.pi.tick.other.plist.disabled"), "x");
      writeFileSync(join(plistDir, "dev.pi.tick.other.plist"), "x");
      let out = "";
      const sink = { write: (c: string) => { out += c; return true; } } as any;
      await withLaunchdBackend(async () => {
        const code = await withEnv(env, () => cmdDelete(["orph"], { stdout: sink, stderr: sink }));
        assert.equal(code, 0);
      });
      assert.ok(!existsSync(join(plistDir, "dev.pi.tick.orph.plist.disabled")));
      assert.ok(existsSync(join(plistDir, "dev.pi.tick.other.plist.disabled")));
      assert.ok(existsSync(join(plistDir, "dev.pi.tick.other.plist")));
      assert.match(out, /orphan/);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdDisable on disabled job is a no-op", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["z", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const code = await withEnv(env, () => cmdDisable(["z"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      // No .plist.disabled was created
      assert.ok(!existsSync(join(dir, "agents", "dev.pi.tick.z.plist.disabled")));
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdEnable on missing job throws PiTickError(4)", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdEnable(["nope"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.fail("expected cmdEnable to throw");
    } catch (err) {
      assert.ok(err instanceof PiTickError, "should be PiTickError");
      assert.equal(err.code, 4);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdEnableInternal rollback handles both sync and async unregister gracefully", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    writeStub(env, "crontab", `if [ "$1" = "-l" ]; then exit 0; elif [ "$1" = "-" ]; then cat >/dev/null; else exit 0; fi`);
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);

      for (const backend of ["launchd", "cron"]) {
        const backendObj = backend === "launchd" ? launchdBackend : cronBackend;
        const originalRegister = backendObj.register;
        
        await withEnv({ ...env, PI_TICK_BACKEND: backend }, async () => {
          await cmdAdd(["rolljob", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any });
          
          try {
            backendObj.register = async (job, opts) => {
              const res = await originalRegister.call(backendObj, job, opts);
              // simulate concurrent delete
              const catalogFile = join(dir, "jobs.json");
              const cat = JSON.parse(readFileSync(catalogFile, "utf8"));
              cat.jobs = cat.jobs.filter((j) => j.id !== job.id);
              writeFileSync(catalogFile, JSON.stringify(cat));
              return res;
            };
            
            await assert.rejects(
              () => cmdEnable(["rolljob"], { stdout: process.stdout as any, stderr: process.stderr as any }),
              (err) => err instanceof PiTickError && err.code === 4,
              "should throw PiTickError(4) without TypeError"
            );
          } finally {
            backendObj.register = originalRegister;
          }
        });
      }
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdEnable surfaces launchctl bootstrap failure", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctlBootstrapFails(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      chmodSync(join(dir, "pi-tick.mjs"), 0o755);
      await withEnv(env, () => cmdAdd(["bad", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      await withEnv(env, () => cmdEnable(["bad"], { stdout: process.stdout as any, stderr: process.stderr as any })).then(
        () => assert.fail("expected throw"),
        (err) => assert.ok(err instanceof PiTickError),
      );
      assert.ok(!existsSync(join(plistDir, "dev.pi.tick.bad.plist")));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs[0].enabled, false);
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #53 — when launchctl itself fails to spawn (missing PATH, sandbox,
// EACCES), spawnSync returns { status: null, error: <Error> } with empty
// stderr/stdout. Before the fix, register() surfaced "unknown error"
// instead of the real ENOENT/EACCES reason. PI_TICK_LAUNCHCTL pointed at a
// nonexistent path reproduces a genuine spawn failure (no shell stub needed).
test("launchdBackend.register surfaces the real launchctl spawn error (ENOENT), not 'unknown error'", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    const missingLaunchctl = join(dir, "no-such-launchctl-binary");
    try {
      const r = await withEnv(
        { ...env, PI_TICK_LAUNCHCTL: missingLaunchctl },
        () => launchdBackend.register(
          { id: "spawnfail", cwd: "/tmp", schedule: { kind: "daily", value: { time: "09:00" } } },
          { nodePath: "/usr/bin/node", cliPath: "/opt/pi-tick.mjs", logsDir: join(dir, "logs") },
        ),
      );
      assert.equal(r.ok, false);
      assert.match(r.error, /ENOENT/);
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #62 — register/unregister/unregisterAndDelete/listRegistered are
// uniformly async on both backends now (launchd's own work is synchronous,
// but the port contract no longer hides that behind the await). Every
// caller already awaits these, so the only thing worth pinning directly is
// that launchd actually returns a real Promise, the same shape cron always
// has.
test("launchdBackend port methods return real Promises, matching cronBackend's contract", async () => {
  for (const backend of [launchdBackend, cronBackend]) {
    for (const method of ["register", "unregister", "unregisterAndDelete", "listRegistered"]) {
      assert.equal(typeof backend[method], "function", `${backend.name}.${method} is a function`);
    }
  }
  // launchd's register/unregister/unregisterAndDelete/listRegistered must
  // each be declared `async` — calling them returns a thenable even though
  // the work inside is synchronous.
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => {
        assert.ok(launchdBackend.listRegistered() instanceof Promise, "listRegistered returns a Promise");
      });
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── Runner ──────────────────────────────────────────────────────────────

test("cmdRun on a non-existent job exits 4", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () => cmdRun(["nope"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 4);
    } finally {
      teardownEnv(env);
    }
  });
});

// ISO timestamp `offsetMs` from now, used as a once job's `at` (issue #25:
// external triggers are only honored near the scheduled slot).
function onceAt(offsetMs: number) { return new Date(Date.now() + offsetMs).toISOString(); }

async function seedDisabled(env: any, dir: string, piStub: string, extra: any = {}) {
  const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
  await withEnv(env, () => {
    const cat = catMod.loadCatalog();
    cat.jobs.push({
      id: "d", prompt: "p", cwd: dir, schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
      enabled: false, model: null, piPath: piStub, createdAt: "x", updatedAt: "x", lastRun: null, ...extra,
    });
    catMod.saveCatalog(cat);
  });
  return catMod;
}

test("cmdRun external (scheduler) run of a disabled job is skipped, exits 0, records no run", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      await seedDisabled(env, dir, piStub);
      const code = await withEnv(env, () => cmdRun(["d"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      assert.ok(!existsSync(join(dir, "runs.jsonl")));
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun --manual on a disabled job runs it and records a manual run without enabling it", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await seedDisabled(env, dir, piStub);
      const code = await withEnv(env, () => cmdRun(["d", "--manual"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const runs = readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(runs.length, 1);
      assert.equal(JSON.parse(runs[0]).triggerKind, "manual");
      assert.equal(await withEnv(env, () => catMod.loadCatalog().jobs[0].enabled), false);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun --manual on a consumed once job runs but keeps it disabled and consumed; scheduler still skips it", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    const launchctlStub = writeStub(env, "launchctl", "exit 0");
    try {
      const consumedAt = "2026-01-01T00:00:00.000Z";
      const catMod = await seedDisabled(env, dir, piStub, {
        schedule: { kind: "once", value: { at: "2099-01-01T00:05:00.000Z" } },
        onceConsumedAt: consumedAt,
      });
      const io = { stdout: process.stdout as any, stderr: process.stderr as any };
      const launchEnv = { ...env, PI_TICK_BACKEND: "launchd", PI_TICK_LAUNCHCTL: launchctlStub };
      assert.equal(await withEnv(launchEnv, () => cmdRun(["d", "--manual"], io)), 0);
      let job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
      assert.equal(job.enabled, false);
      assert.equal(job.onceConsumedAt, consumedAt);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["d"], io)), 0);
      const runs = readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(runs.length, 1);
      assert.equal(JSON.parse(runs[0]).triggerKind, "manual");
      job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
      assert.equal(job.enabled, false);
      assert.equal(job.onceConsumedAt, consumedAt);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun on a job with missing cwd exits 6", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      // Seed inside withEnv so the catalog lives in the tempdir.
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "nocwd", prompt: "p", cwd: "/no/such/path/abc", schedule: { kind: "daily", value: { time: "09:00" } },
          enabled: true, model: null, piPath: "/bin/true", createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["nocwd"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 6);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun with a happy-path mock pi spawns the right argv and writes a RunRecord", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "h", prompt: "do thing", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });

      const code = await withEnv(env, () => cmdRun(["h"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const runs = readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(runs.length, 1);
      const rec = JSON.parse(runs[0]);
      assert.equal(rec.jobId, "h");
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.triggerKind, "external");
      // Summed over the run's assistant messages.
      assert.equal(rec.tokens.input, 142);
      assert.equal(rec.tokens.output, 57);
      await withEnv(env, () => {
        const cat2 = catMod.loadCatalog();
        assert.ok(cat2.jobs[0].lastRun);
        assert.equal(cat2.jobs[0].lastRun.exitCode, 0);
      });
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun manually runs a once job without consuming it, then external execution consumes it once", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    const launchctlStub = writeStub(env, "launchctl", "exit 0");
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "once", prompt: "do thing", cwd: dir,
          schedule: { kind: "once", value: { at: onceAt(-5 * 60_000) } },
          enabled: true, onceConsumedAt: null, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const io = { stdout: process.stdout as any, stderr: process.stderr as any };
      const launchEnv = { ...env, PI_TICK_BACKEND: "launchd", PI_TICK_LAUNCHCTL: launchctlStub };
      assert.equal(await withEnv(launchEnv, () => cmdRun(["once", "--manual"], io)), 0);
      assert.equal(await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0].enabled), true);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["once"], io)), 0);
      const consumed = await withEnv(launchEnv, () => catMod.loadCatalog());
      assert.equal(consumed.jobs[0].enabled, false);
      assert.match(consumed.jobs[0].onceConsumedAt, /^20/);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["once"], io)), 0);
      const runs = readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(runs.length, 2);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun unregisters a once job only after the run is recorded (bootout kills the job's own process under launchd)", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    // On bootout, record how many runs were already persisted and whether the
    // active plist still existed.
    const probe = join(dir, "bootout-probe.txt");
    const plist = join(dir, "agents", "dev.pi.tick.once.plist");
    const launchctlStub = writeStub(env, "launchctl",
      `if [ "$1" = bootout ]; then echo "runs=$(wc -l < "${join(dir, "runs.jsonl")}" | tr -d ' ') plist=$([ -e "${plist}" ] && echo present || echo renamed)" >> "${probe}"; fi\nexit 0`);
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "once", prompt: "do thing", cwd: dir,
          schedule: { kind: "once", value: { at: onceAt(-5 * 60_000) } },
          enabled: true, onceConsumedAt: null, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      mkdirSync(join(dir, "agents"), { recursive: true });
      writeFileSync(plist, "<plist/>");
      const io = { stdout: process.stdout as any, stderr: process.stderr as any };
      const launchEnv = { ...env, PI_TICK_BACKEND: "launchd", PI_TICK_LAUNCHCTL: launchctlStub };
      assert.equal(await withEnv(launchEnv, () => cmdRun(["once"], io)), 0);
      assert.equal(readFileSync(probe, "utf8").trim(), "runs=1 plist=renamed");
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun sends slash-command jobs through RPC instead of print mode", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", `echo "$@" >> "$LOG"
IFS= read -r line
printf '%s' "$line" > "$LOG.stdin"
echo '{"type":"response","command":"prompt","success":true}'
cat >/dev/null
exit 0
`, { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "slash", prompt: "/tick run job1", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null, timeoutMs: 2000,
        });
        catMod.saveCatalog(cat);
      });

      await withEnv(env, () => cmdRun(["slash"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.match(args, /--mode rpc --no-session/);
      assert.doesNotMatch(args, / -p /);
      const stdin = readFileSync(join(env.__stubDir, "pi-args.log.stdin"), "utf8").trim();
      assert.deepEqual(JSON.parse(stdin), { type: "prompt", message: "/tick run job1", streamingBehavior: "steer" });
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun sends /tf jobs through constrained print mode", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "tf", prompt: "/tf:audit-arch-to-issues force=true maxOpenIssues=10", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });

      await withEnv(env, () => cmdRun(["tf"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.equal(args, "-p --mode json --tools taskflow --no-session");
      const stdin = readFileSync(join(env.__stubDir, "pi-args.log.stdin"), "utf8");
      assert.match(stdin, /"action":"run","name":"audit-arch-to-issues"/);
      assert.match(stdin, /"force":"true"/);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun keeps RPC stdin open until agent_end", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", `IFS= read -r line
echo '{"type":"response","command":"prompt","success":true}'
echo '{"type":"agent_start"}'
sleep 0.3
echo '{"message":{"usage":{"input":1,"output":2}},"type":"message_end"}'
sleep 0.3
echo '{"type":"agent_end"}'
cat >/dev/null
exit 0
`);
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "rpc-agent", prompt: "/tf:job1", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null, timeoutMs: 2000,
        });
        catMod.saveCatalog(cat);
      });

      const started = Date.now();
      const code = await withEnv(env, () => cmdRun(["rpc-agent"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      assert.ok(Date.now() - started >= 550, "runner must not close stdin before agent_end");
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #48 — trigger kind is now threaded through an explicit --manual
// argv flag (read by cmdRun via parseFlags), not process.env. This removes
// the race where a concurrent in-process dispatch() call could observe
// another call's temporarily-overridden PI_SCHEDULER_MANUAL.
test("cmdRun --manual sets triggerKind=manual", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "m", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });

      await withEnv(env, () => cmdRun(["m", "--manual"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.triggerKind, "manual");
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun without --manual sets triggerKind=external", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "e", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });

      await withEnv(env, () => cmdRun(["e"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.triggerKind, "external");
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun treats taskflow failure text as a failed run", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPiTaskflowFail());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "tf", prompt: "/tf:dev-pr-review", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["tf"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 1);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.exitCode, 1);
      assert.equal(rec.reason, "taskflow_failed");
      assert.equal(rec.error, "forge: tea not installed");
      await withEnv(env, () => {
        const cat2 = catMod.loadCatalog();
        assert.equal(cat2.jobs[0].lastRun.exitCode, 1);
        assert.equal(cat2.jobs[0].lastRun.reason, "taskflow_failed");
      });
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun propagates a non-zero child exit code", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPiFail(2));
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "f", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["f"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 2);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.exitCode, 2);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── stderr / semantic failure parsing (issue #8) ───────────────────────

test("extractTaskflowFailure extracts the taskflow error line", () => {
  const text = "taskflow run: x\nfailed at: locate\nerror: forge: tea not installed";
  assert.equal(extractTaskflowFailure(text), "forge: tea not installed");
});

test("extractTaskflowFailure catches final summary format", () => {
  const text = "Taskflow `dev-issue-to-pr` failed.\n\n- Failed at: `plan-gate`\n- Reason: subagent exceeded wall-clock timeout of `300s`";
  assert.equal(extractTaskflowFailure(text), "subagent exceeded wall-clock timeout of `300s`");
});

test("extractStderrSignature picks the Error: line over a trailing stack frame", () => {
  const buf = [
    "node:internal/process/task_queues:96",
    "    'processTicksAndRejections'",
    "Error: prompt must be a string",
    "    at ModuleJob.syncLink (node:internal/modules/esm/loader:1:1)",
    "    at async Promise.all (index 0)",
  ].join("\n");
  assert.equal(extractStderrSignature(buf), "Error: prompt must be a string");
});

test("extractStderrSignature falls back to first stack frame message when no Error: line is present", () => {
  const buf = [
    "Cannot read properties of undefined (reading 'x')",
    "    at foo (file.js:1:1)",
    "    at bar (file.js:2:2)",
  ].join("\n");
  assert.equal(
    extractStderrSignature(buf),
    "Cannot read properties of undefined (reading 'x')",
  );
});

test("extractStderrSignature returns null when only 'at' frames / garbage are present", () => {
  const buf = [
    "}",
    "    at ModuleJob.syncLink (node:internal/modules/esm/loader:1:1)",
  ].join("\n");
  assert.equal(extractStderrSignature(buf), null);
});

// Issue #51 — the fallback path used to scan top-down, so a Node startup
// notice (ExperimentalWarning, etc.) printed before the real crash was
// recorded as the failure reason. Scan bottom-up: the actual exception is
// always at or near the end.
test("extractStderrSignature ignores a leading ExperimentalWarning and returns the trailing exception", () => {
  const buf = [
    "(node:12345) ExperimentalWarning: --experimental-strip-types is an experimental feature",
    "",
    "TypeError: boom",
  ].join("\n");
  assert.equal(extractStderrSignature(buf), "TypeError: boom");
});

test("extractStderrSignature fallback (no named error) returns the LAST meaningful line, not the first", () => {
  const buf = [
    "(node:12345) ExperimentalWarning: --experimental-strip-types is an experimental feature",
    "some intermediate diagnostic noise",
    "Cannot read properties of undefined (reading 'x')",
  ].join("\n");
  assert.equal(
    extractStderrSignature(buf),
    "Cannot read properties of undefined (reading 'x')",
  );
});

test("cmdRun surfaces the Error: line as the run record's error when child crashes with a stack", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPiCrashWithStack());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "crash", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["crash"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 1);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.exitCode, 1);
      // The Error: line wins over the trailing `    at ModuleJob.syncLink …` frame.
      assert.equal(rec.error, "TypeError: prompt must be a string");
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun appends to runs.jsonl and preserves its mode 0600", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "g", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      await withEnv(env, () => cmdRun(["g"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const mode = statSync(join(dir, "runs.jsonl")).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── Runtime controls (Phase 2) ─────────────────────────────────────────

// A pi stub that never produces output, just sleeps. Used to force
// timeouts and idle-timeout kills without races from real work.
function mockPiSleep(seconds: number): string {
  return `sleep ${seconds}\nexit 0\n`;
}

// A pi stub that floods stdout. Used to trip maxOutputBytes. The data
// is plain text, not JSONL — the runner accepts both because the
// transcript is just a raw byte stream and JSON parsing is best-effort.
function mockPiFlood(bytes: number): string {
  // `head -c N < /dev/zero | tr '\\0' 'x'` would work, but `tr` may not
  // be on the test PATH. Use `yes` (always present) and `head -c`.
  return `head -c ${bytes} < /dev/zero | tr '\\0' 'x'\nexit 0\n`;
}

test("cmdAdd stores runtime controls on the job", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () =>
        cmdAdd([
          "rc",
          "--prompt", "p",
          "--cwd", "/tmp",
          "--kind", "interval",
          "--minutes", "5",
          "--timeout-ms", "1000",
          "--idle-timeout-ms", "2000",
          "--max-output-bytes", "3000",
          "--kill-grace-ms", "4000",
        ], { stdout: process.stdout as any, stderr: process.stderr as any }),
      );
      assert.equal(code, 0);
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      const j = cat.jobs[0];
      assert.equal(j.timeoutMs, 1000);
      assert.equal(j.idleTimeoutMs, 2000);
      assert.equal(j.maxOutputBytes, 3000);
      assert.equal(j.killGraceMs, 4000);
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #55 — cmdAdd used to evaluate DEFAULT_* eagerly and bake today's
// default into the catalog forever. Storing null instead lets the runner's
// default change in a future release without rewriting every job. The
// runner (runJob) treats a non-finite value — including null — as "use the
// current default", so behavior at run time is unchanged.
test("cmdAdd stores null (not evaluated defaults) for runtime controls when flags are absent", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["d", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      const j = cat.jobs[0];
      assert.equal(j.timeoutMs, null);
      assert.equal(j.idleTimeoutMs, null);
      assert.equal(j.maxOutputBytes, null);
      assert.equal(j.killGraceMs, null);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd allows --max-output-bytes 0 but rejects --kill-grace-ms 0", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd([
        "x", "--prompt", "p", "--cwd", "/tmp",
        "--kind", "daily", "--time", "09:00", "--timeout-ms", "0", "--max-output-bytes", "0",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      assert.equal(cat.jobs[0].timeoutMs, 0);
      assert.equal(cat.jobs[0].maxOutputBytes, 0);
      await assert.rejects(
        () => withEnv(env, () => cmdAdd([
          "y", "--prompt", "p", "--cwd", "/tmp",
          "--kind", "daily", "--time", "09:00", "--kill-grace-ms", "0",
        ], { stdout: process.stdout as any, stderr: process.stderr as any })),
        /non-negative integer/,
      );
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun emits reason=exit_code on a clean run", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "ok", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["ok"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "exit_code");
      assert.equal(rec.exitCode, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun clears escalation timer on fast exit, preventing event-loop leak", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    // Sleep 30s so the child doesn't exit on its own before the initial timeout.
    const piStub = writeStub(env, "pi", mockPiSleep(30));
    try {
      // The executable entry point (spawned below as a real subprocess), not
      // a symbol import — kept separate from catMod's catalog.mjs import.
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "fast-exit", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
          timeoutMs: 100, // Very short initial timeout to trigger killChild quickly
          idleTimeoutMs: 0,
          maxOutputBytes: 2_000_000,
          killGraceMs: 5000, // Long grace period so the escalation timer would hang the event loop if not cleared
        });
        catMod.saveCatalog(cat);
      });
      
      const startMs = Date.now();
      // Spawn as a completely separate process to verify event loop closure.
      // If the timer leaks, this will block for ~5000ms.
      const res = spawnSync(process.execPath, [cliPath, "run", "fast-exit"], {
        env: { ...process.env, ...env },
        encoding: "utf8",
      });
      const elapsedMs = Date.now() - startMs;
      
      // GNU `timeout` convention: 124 = killed by the timer.
      assert.equal(res.status, 124);
      // The process should return quickly, proving it didn't wait 5s for the timer.
      assert.ok(elapsedMs < 2000, `process should exit quickly, took ${elapsedMs}ms`);
      
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "timeout");
      assert.equal(rec.exitCode, 124);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun kills hanging child and emits reason=timeout", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    // Sleep 30s; runner must kill us at ~200ms.
    const piStub = writeStub(env, "pi", mockPiSleep(30));
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "hang", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
          timeoutMs: 200,
          idleTimeoutMs: 0,
          maxOutputBytes: 2_000_000,
          killGraceMs: 200,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["hang"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      // GNU `timeout` convention: 124 = killed by the timer.
      assert.equal(code, 124);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "timeout");
      assert.equal(rec.exitCode, 124);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun kills idle child and emits reason=idle_timeout", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    // Silent sleep. Wall timeout 10s (long) and idle timeout 200ms
    // (short) prove idle is the cause of death.
    const piStub = writeStub(env, "pi", mockPiSleep(10));
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "idle", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
          timeoutMs: 10_000,
          idleTimeoutMs: 200,
          maxOutputBytes: 2_000_000,
          killGraceMs: 200,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["idle"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 124);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "idle_timeout");
      assert.equal(rec.exitCode, 124);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun kills noisy child and emits reason=output_cap", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    // Produce 64KB of 'x' characters. Cap is 1KB so the runner must
    // kill us well before the 64KB finishes streaming.
    const piStub = writeStub(env, "pi", mockPiFlood(64 * 1024));
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "noisy", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
          timeoutMs: 10_000,
          idleTimeoutMs: 0,
          maxOutputBytes: 1024,
          killGraceMs: 200,
        });
        catMod.saveCatalog(cat);
      });
      const code = await withEnv(env, () => cmdRun(["noisy"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 124);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "output_cap");
      // The transcript must exist and be non-empty (partial output
      // was captured before the kill) AND must not exceed the cap.
      assert.ok(rec.transcriptPath);
      const tBytes = statSync(rec.transcriptPath).size;
      assert.ok(tBytes > 0, `expected partial transcript, got ${tBytes} bytes`);
      assert.ok(tBytes <= 1024, `transcript ${tBytes} bytes exceeded the cap`);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── Kill (issue #47) ────────────────────────────────────────────────────

test("cmdKill on a job with no active run reports an error and exits 4", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () => cmdKill(["nope"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 4);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdKill terminates a running job's process tree (SIGTERM)", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    // Sleeps far longer than the test should take; cmdKill must end it early.
    const piStub = writeStub(env, "pi", mockPiSleep(30));
    try {
      const catalogMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      const registryMod = await import(new URL("../extensions/tick/bin/run-registry.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catalogMod.loadCatalog();
        cat.jobs.push({
          id: "killme", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catalogMod.saveCatalog(cat);
      });

      const started = Date.now();
      const runPromise = withEnv(env, () => cmdRun(["killme"], { stdout: process.stdout as any, stderr: process.stderr as any }));

      // Wait for the active-run record (and its childPid) to land, then kill it.
      let active: any = null;
      for (let i = 0; i < 50 && !active?.childPid; i++) {
        active = await withEnv(env, () => registryMod.readActiveRun("killme"));
        if (!active?.childPid) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(active?.childPid, "active-run record has a childPid to kill");
      assert.ok(isPidAlive(active.childPid), "the pi child is actually running before the kill");

      const killCode = await withEnv(env, () => cmdKill(["killme"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(killCode, 0);

      const runCode = await runPromise;
      const elapsedMs = Date.now() - started;
      // The stub sleeps 30s; if the kill didn't actually work this would
      // time out the test runner long before reaching this assertion.
      assert.ok(elapsedMs < 10_000, `expected the run to end quickly after kill, took ${elapsedMs}ms`);
      assert.ok(runCode !== 0, "killed run must not report a clean exit");
      assert.ok(!isPidAlive(active.childPid), "the pi child is no longer running after the kill");

      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.reason, "killed");
      assert.equal(rec.error, "killed");
    } finally {
      teardownEnv(env);
    }
  });
});

test("killActiveRun escalates to SIGKILL when the child ignores SIGTERM", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      // A real `process.on("SIGTERM", ...)` handler, run under the real
      // node binary (not a shell stub) — deterministic ignore semantics.
      // A shell `trap '' TERM` was tried here first: it reliably protects
      // the shell process itself, but a *backgrounded* `sleep` it forks
      // does NOT inherit that disposition on this platform, so the run
      // still ended on plain SIGTERM once `wait` unblocked — defeating
      // the point of the test. A Node child sidesteps that shell-specific
      // signal-inheritance ambiguity entirely.
      const stubScript = join(env.__stubDir, "pi-stubborn.mjs");
      const readyFile = join(dir, "stubborn-ready");
      writeFileSync(stubScript, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\nwriteFileSync(${JSON.stringify(readyFile)}, "ready");\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
      const catalogMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      const registryMod = await import(new URL("../extensions/tick/bin/run-registry.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        const cat = catalogMod.loadCatalog();
        cat.jobs.push({
          id: "stubborn", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: stubScript, nodePath: process.execPath,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catalogMod.saveCatalog(cat);
      });

      const runPromise = withEnv(env, () => cmdRun(["stubborn"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      let active: any = null;
      for (let i = 0; i < 50 && !active?.childPid; i++) {
        active = await withEnv(env, () => registryMod.readActiveRun("stubborn"));
        if (!active?.childPid) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(active?.childPid);
      // Wait for the actual handler, not a fixed delay: Node startup under
      // the parallel suite can take longer than 150ms on a busy machine.
      for (let i = 0; i < 250 && !existsSync(readyFile); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(existsSync(readyFile), "SIGTERM handler is ready");

      const result = await withEnv(env, () => killActiveRun("stubborn", { graceMs: 300, pollMs: 20 }));
      assert.equal(result.ok, true);
      assert.equal(result.signal, "SIGKILL", "SIGTERM was ignored, so the escalation must fire");
      assert.ok(!isPidAlive(active.childPid));

      await runPromise;
      // Issue #16: a run ended by `kill` is recorded as such, not exit_code.
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").pop()!);
      assert.equal(rec.reason, "killed");
      assert.notEqual(rec.exitCode, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

test("list --json includes runtime control fields", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd([
        "rc", "--prompt", "p", "--cwd", "/tmp",
        "--kind", "interval", "--minutes", "5",
        "--timeout-ms", "1000", "--idle-timeout-ms", "2000",
        "--max-output-bytes", "3000", "--kill-grace-ms", "4000",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      // Capture stdout while cmdList runs.
      let captured = "";
      const stdout = {
        write: (chunk: string | Uint8Array) => {
          captured += typeof chunk === "string" ? chunk : chunk.toString();
          return true;
        }
      } as typeof process.stdout;
      await withEnv(env, () => cmdList(["--json"], { stdout, stderr: process.stderr as any }));
      const jobs = JSON.parse(captured);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].timeoutMs, 1000);
      assert.equal(jobs[0].idleTimeoutMs, 2000);
      assert.equal(jobs[0].maxOutputBytes, 3000);
      assert.equal(jobs[0].killGraceMs, 4000);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── Tick-scoped config (issue: --model precedence) ──────────────────────

// Mock pi that records its full argv to a log file so each test can assert
// which `--model` (if any) was passed. We pass the log path via the prompt
// itself since stub scripts have no other way to learn it.
function mockPiRecordArgs() {
  return `echo "$@" >> "$LOG"
cat > "$LOG.stdin"
echo '{"type":"agent_end"}'
exit 0
`;
}

test("loadConfig returns { defaultModel: null } when config.json is missing", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => {
        assert.equal(existsSync(configFile()), false);
        const cfg = loadConfig();
        assert.equal(cfg.defaultModel, null);
      });
    } finally {
      teardownEnv(env);
    }
  });
});

test("config set / get / unset round-trip", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const captures: string[] = [];
      const stdout = {
        write: (chunk: string | Uint8Array) => {
          captures.push(typeof chunk === "string" ? chunk : chunk.toString());
          return true;
        }
      } as typeof process.stdout;
      const reset = () => { captures.length = 0; };
      let valueAfterSet: string | null = "sentinel";
      let valueAfterUnset: string | null = "sentinel";
      await withEnv(env, async () => {
        reset();
        await cmdConfig(["set", "default-model", "my-cool-model"], { stdout, stderr: process.stderr as any });
        valueAfterSet = loadConfig().defaultModel;
        reset();
        await cmdConfig(["get", "default-model"], { stdout, stderr: process.stderr as any });
        const getAfterSet = captures.join("");
        reset();
        await cmdConfig(["unset", "default-model"], { stdout, stderr: process.stderr as any });
        valueAfterUnset = loadConfig().defaultModel;
        reset();
        await cmdConfig(["get", "default-model"], { stdout, stderr: process.stderr as any });
        const getAfterUnset = captures.join("");
        // Save for assertions outside withEnv.
        captures.length = 0;
        captures.push(getAfterSet, "|", getAfterUnset);
      });
      assert.equal(valueAfterSet, "my-cool-model");
      assert.equal(valueAfterUnset, null);
      const [getAfterSet, getAfterUnset] = captures.join("").split("|");
      assert.equal(getAfterSet, "my-cool-model\n");
      assert.equal(getAfterUnset, "\n");
    } finally {
      teardownEnv(env);
    }
  });
});

test("config set trims whitespace and rejects empty values", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      let saved: string | null = "sentinel";
      await withEnv(env, async () => {
        await cmdConfig(["set", "default-model", "  spaced-model  "], { stdout: process.stdout as any, stderr: process.stderr as any });
        saved = loadConfig().defaultModel;
      });
      assert.equal(saved, "spaced-model");
      await assert.rejects(
        withEnv(env, () => cmdConfig(["set", "default-model", "   "], { stdout: process.stdout as any, stderr: process.stderr as any })),
        /non-empty/,
      );
      await assert.rejects(
        withEnv(env, () => cmdConfig(["set", "default-model", ""], { stdout: process.stdout as any, stderr: process.stderr as any })),
        /non-empty/,
      );
      await assert.rejects(
        withEnv(env, () => cmdConfig(["set", "default-model"], { stdout: process.stdout as any, stderr: process.stderr as any })),
        /requires a value/,
      );
    } finally {
      teardownEnv(env);
    }
  });
});

test("config rejects unknown subcommand and unknown key", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await assert.rejects(withEnv(env, () => cmdConfig([], { stdout: process.stdout as any, stderr: process.stderr as any })), /subcommand/);
      await assert.rejects(withEnv(env, () => cmdConfig(["get"], { stdout: process.stdout as any, stderr: process.stderr as any })), /unknown or missing key/);
      await assert.rejects(withEnv(env, () => cmdConfig(["set", "nope", "x"], { stdout: process.stdout as any, stderr: process.stderr as any })), /unknown or missing key/);
      await assert.rejects(withEnv(env, () => cmdConfig(["wat", "default-model"], { stdout: process.stdout as any, stderr: process.stderr as any })), /unknown subcommand/);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun applies tick default-model to a job with model: null", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const logPath = join(env.__stubDir, "pi-args.log");
    const piStub = writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        // Pin the tick default; job stays at model: null.
        saveConfig({ defaultModel: "tick-default" });
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "dm", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });

      await withEnv(env, () => cmdRun(["dm"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.match(args, /--model tick-default/);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.model, "tick-default");
      // Sanity: log file actually got written.
      assert.ok(existsSync(logPath));
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun with explicit job.model overrides the tick default-model", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        saveConfig({ defaultModel: "tick-default" });
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "ov", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: "job-wins", piPath: piStub,
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      await withEnv(env, () => cmdRun(["ov"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.match(args, /--model job-wins/);
      assert.doesNotMatch(args, /tick-default/);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.model, "job-wins");
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun omits --model when neither job nor tick default is set", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        // No saveConfig call → no tick default.
        assert.equal(existsSync(configFile()), false);
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "nm", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: join(env.__stubDir, "pi"),
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      await withEnv(env, () => cmdRun(["nm"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.doesNotMatch(args, /--model/);
      const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim());
      assert.equal(rec.model, null);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdRun omits --model when tick default exists but config file is removed mid-flight", async () => {
  // Edge case: loadConfig() must tolerate a missing file at run time too.
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
    try {
      const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
      await withEnv(env, () => {
        // No config file at all → loadConfig returns {defaultModel: null}.
        assert.equal(existsSync(configFile()), false);
        const cat = catMod.loadCatalog();
        cat.jobs.push({
          id: "x", prompt: "p", cwd: dir,
          schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
          enabled: true, model: null, piPath: join(env.__stubDir, "pi"),
          createdAt: "x", updatedAt: "x", lastRun: null,
        });
        catMod.saveCatalog(cat);
      });
      await withEnv(env, () => cmdRun(["x"], { stdout: process.stdout as any, stderr: process.stderr as any }));
      const args = readStubLog(env, "pi-args.log").trim();
      assert.doesNotMatch(args, /--model/);
    } finally {
      teardownEnv(env);
    }
  });
});

// Issue #63 — pi-tick.mjs used to `export * from "./tick-core.mjs"`, so any
// of tick-core's ~90 re-exported internals (most of them owned by other
// modules) was reachable through the CLI wrapper. It now exports only what
// it itself needs: dispatch and the error class it catches. This pins that
// boundary so a future `export *` doesn't quietly widen it back out.
test("pi-tick.mjs exports only dispatch and PiTickError, not tick-core's full internals", async () => {
  const mod = await import(
    new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname
  );
  assert.deepEqual(Object.keys(mod).sort(), ["PiTickError", "dispatch"]);
});

test("scripts/sync-cli.mjs installs every bundle file into PI_TICK_DATA_DIR", async () => {
  const { listBundleFiles, bundledPath } = await import("../extensions/tick/bundle.mjs");
  await withTempDir(async (dir) => {
    const script = join(dirname(bundledPath("pi-tick.mjs")), "..", "..", "..", "scripts", "sync-cli.mjs");
    const r = spawnSync(process.execPath, [script], {
      env: { ...process.env, PI_TICK_DATA_DIR: dir }, encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const files = listBundleFiles();
    assert.ok(files.length > 10);
    for (const rel of files) {
      assert.ok(existsSync(join(dir, "cli", "current", rel)), `missing installed ${rel}`);
    }
  });
});

// Issue #20 — runtime limits must be plain digit strings <= 2^31-1.
for (const [flag, val] of [
  ["--timeout-ms", "4294967295"],
  ["--timeout-ms", "2147483648"],
  ["--idle-timeout-ms", "2147483648"],
  ["--kill-grace-ms", "2147483648"],
  ["--max-output-bytes", "2147483648"],
  ["--timeout-ms", ""],
  ["--idle-timeout-ms", "   "],
  ["--max-output-bytes", ""],
  ["--timeout-ms", "1e3"],
  ["--timeout-ms", "1.5"],
  ["--timeout-ms", "-1"],
] as const) {
  test(`cmdAdd rejects ${flag}=${JSON.stringify(val)}`, async () => {
    await withTempDir(async (dir) => {
      const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
      try {
        await assert.rejects(
          () => withEnv(env, () => cmdAdd([
            "bad", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", `${flag}=${val}`,
          ], { stdout: process.stdout as any, stderr: process.stderr as any })),
          /non-negative integer|at most/,
        );
      } finally {
        teardownEnv(env);
      }
    });
  });
}

test("cmdAdd accepts the 2^31-1 boundary", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const code = await withEnv(env, () => cmdAdd([
        "edge", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", "--timeout-ms", "2147483647",
      ], { stdout: process.stdout as any, stderr: process.stderr as any }));
      assert.equal(code, 0);
    } finally {
      teardownEnv(env);
    }
  });
});

// ─── Issue #28: CLI input handling ───────────────────────────────────────

const IO = { stdout: process.stdout as any, stderr: process.stderr as any };
const captureIO = () => {
  const o = { out: "", err: "" };
  return { o, io: { stdout: { write: (c: string) => { o.out += c; return true; } } as any, stderr: { write: (c: string) => { o.err += c; return true; } } as any } };
};
const baseAdd = ["--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"];
const readCat = (dir: string) => JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));

test("parseFlags: known boolean flags never consume the next token", () => {
  for (const f of ["enabled", "manual", "failed", "json", "raw", "no-meta"]) {
    assert.ok(BOOLEAN_FLAGS.has(f), f);
  }
  let r = parseFlags(["--enabled", "a7", "--kind", "daily"]);
  assert.equal(r.enabled, true);
  assert.deepEqual(r._, ["a7"]);
  r = parseFlags(["--failed", "job1"]);
  assert.equal(r.failed, true);
  assert.deepEqual(r._, ["job1"]);
  r = parseFlags(["--manual", "job1"]);
  assert.equal(r.manual, true);
  assert.deepEqual(r._, ["job1"]);
  r = parseFlags(["--json", "--raw", "--no-meta", "x"]);
  assert.deepEqual([r.json, r.raw, r["no-meta"]], [true, true, true]);
  assert.deepEqual(r._, ["x"]);
});

test("parseFlags: --flag=value may start with -- and boolean --flag=true stays a string", () => {
  assert.equal(parseFlags(["--prompt=--help"]).prompt, "--help");
  assert.equal(parseFlags(["--prompt=a=b"]).prompt, "a=b");
  assert.equal(parseFlags(["--enabled=true"]).enabled, "true");
});

test("parseFlags: -- ends options", () => {
  const r = parseFlags(["a", "--", "--enabled", "--x=1", "-y"]);
  assert.deepEqual(r._, ["a", "--enabled", "--x=1", "-y"]);
  assert.equal(r.enabled, undefined);
});

test("parseFlags: value flag followed by another flag stays bare; single-dash value is consumed", () => {
  const r = parseFlags(["--model", "--enabled"]);
  assert.equal(r.model, true);
  assert.equal(r.enabled, true);
  assert.equal(parseFlags(["--prompt", "-x"]).prompt, "-x");
});

test("flagOptionalString: absent, bare and empty", () => {
  assert.equal(flagOptionalString({}, "model"), undefined);
  assert.equal(flagOptionalString({ model: "m" }, "model"), "m");
  assert.throws(() => flagOptionalString({ model: true }, "model"), /--model requires a value/);
  assert.throws(() => flagOptionalString({ model: "  " }, "model"), /non-empty/);
});

test("cmdAdd: bare --model is rejected and nothing is stored", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      for (const argv of [["m1", ...baseAdd, "--model"], ["m1", "--model", ...baseAdd], ["m1", ...baseAdd, "--model="]]) {
        await withEnv(env, () => cmdAdd(argv, IO)).then(
          () => assert.fail("expected throw"),
          (err) => { assert.ok(err instanceof PiTickError); assert.match(err.message, /--model/); },
        );
      }
      assert.equal(existsSync(join(dir, "jobs.json")), false);
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd: --model <id> is stored", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["m2", ...baseAdd, "--model", "openai/gpt-x"], captureIO().io));
      assert.equal(readCat(dir).jobs[0].model, "openai/gpt-x");
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd: bare schedule value flags are rejected (--minutes must not mean 1)", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["b1", "--prompt", "p", "--cwd", "/tmp", "--kind", "interval", "--minutes"], IO)).then(
        () => assert.fail("expected throw"),
        (err) => assert.match(err.message, /--minutes requires a value/),
      );
      assert.equal(existsSync(join(dir, "jobs.json")), false);
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd: --prompt=--help works, and -- allows the id after options", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["h1", "--prompt=--help", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], captureIO().io));
      await withEnv(env, () => cmdAdd([...baseAdd, "--", "h2"], captureIO().io));
      const jobs = readCat(dir).jobs;
      assert.equal(jobs.find((j: any) => j.id === "h1").prompt, "--help");
      assert.ok(jobs.find((j: any) => j.id === "h2"));
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd: --enabled before the id keeps the id positional", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      await withEnv(env, () => cmdAdd(["--enabled", "a7", ...baseAdd], captureIO().io));
      const j = readCat(dir).jobs.find((j: any) => j.id === "a7");
      assert.equal(j.enabled, true);
    } finally { teardownEnv(env); }
  });
});

test("cmdLog --failed <id> and cmdRun --manual <id> keep the id", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const rec = (jobId: string, exitCode: number) => JSON.stringify({
        jobId, runId: `r-${jobId}-${exitCode}`, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), exitCode,
      });
      writeFileSync(join(dir, "runs.jsonl"), [rec("lg", 1), rec("lg", 0), rec("other", 1)].join("\n") + "\n");
      const { cmdLog } = await import("../extensions/tick/bin/commands/log.mjs");
      const c = captureIO();
      await withEnv(env, () => cmdLog(["--failed", "lg"], c.io));
      assert.match(c.o.out, /r-lg-1/);
      assert.doesNotMatch(c.o.out, /r-lg-0|r-other-1/);
      const r = captureIO();
      const code = await withEnv(env, () => cmdRun(["--manual", "nope"], r.io));
      assert.equal(code, 4);
      assert.match(r.o.err, /no such job: nope/);
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd --enabled: failed enable rolls back so a retry succeeds; message says not created", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "launchctl", stubbedLaunchctl(), { log: "launchctl.log" });
    try {
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
      // No pi stub: enable fails.
      const argv = ["rb", ...baseAdd, "--enabled"];
      await withEnv(env, () => cmdAdd(argv, IO)).then(
        () => assert.fail("expected throw"),
        (err) => { assert.ok(err instanceof PiTickError); assert.match(err.message, /was not created/); },
      );
      assert.equal(readCat(dir).jobs.length, 0);
      // Retry after fixing the cause (pi now present) works instead of "already exists".
      writeStub(env, "pi", `echo fake-pi`);
      await withEnv(env, () => cmdAdd(argv, captureIO().io));
      assert.equal(readCat(dir).jobs.find((j: any) => j.id === "rb").enabled, true);
    } finally { teardownEnv(env); }
  });
});

test("cmdAdd --enabled on an existing id fails 'already exists' and keeps the original job", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => cmdAdd(["keep", ...baseAdd], captureIO().io));
      const before = readCat(dir).jobs[0];
      await withEnv(env, () => cmdAdd(["keep", ...baseAdd, "--enabled"], IO)).then(
        () => assert.fail("expected throw"),
        (err) => assert.match(err.message, /already exists/),
      );
      assert.deepEqual(readCat(dir).jobs, [before]);
    } finally { teardownEnv(env); }
  });
});

test("validateCwd rejects a regular file; validatePrompt rejects whitespace-only", () => {
  const f = join(tmpdir(), `pi-tick-cwdfile-${process.pid}`);
  writeFileSync(f, "x");
  try {
    assert.throws(() => validateCwd(f), /not a directory/);
  } finally { rmSync(f, { force: true }); }
  assert.throws(() => validatePrompt("   \n\t "), /non-empty/);
  validatePrompt("  ok  ");
});

// ─── Issues #25 / #29: once-slot guard and corrupt config ───────────────────

async function seedOnce(env: any, dir: string, piStub: string, at: string, extra: any = {}) {
  const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
  await withEnv(env, () => {
    const cat = catMod.loadCatalog();
    cat.jobs.push({
      id: "o", prompt: "p", cwd: dir, schedule: { kind: "once", value: { at } },
      enabled: true, onceConsumedAt: null, model: null, piPath: piStub,
      createdAt: "x", updatedAt: "x", lastRun: null, ...extra,
    });
    catMod.saveCatalog(cat);
  });
  return catMod;
}

// Launchd env with a launchctl stub that logs every call, plus a plist present
// so unregister has something to remove.
function onceEnv(env: any, dir: string) {
  const log = join(dir, "launchctl.log");
  const stub = writeStub(env, "launchctl", `echo "$@" >> "${log}"\nexit 0`);
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(join(dir, "agents", "dev.pi.tick.o.plist"), "<plist/>");
  return { launchEnv: { ...env, PI_TICK_BACKEND: "launchd", PI_TICK_LAUNCHCTL: stub }, log };
}

function capture() {
  const chunks: string[] = [];
  const w = { write: (s: string) => { chunks.push(s); return true; } } as any;
  return { io: { stdout: w, stderr: w }, text: () => chunks.join("") };
}

const readRuns = (dir: string) => existsSync(join(dir, "runs.jsonl"))
  ? readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];

test("external once trigger within the grace window runs, consumes and unregisters", async () => {
  const { ONCE_LATE_GRACE_MS } = await import("../extensions/tick/bin/commands/run.mjs");
  // slightly late, slightly early, nearly 24h late
  for (const offset of [-30_000, 30_000, -(ONCE_LATE_GRACE_MS - 60_000)]) {
    await withTempDir(async (dir) => {
      const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
      const piStub = writeStub(env, "pi", mockPi());
      try {
        const catMod = await seedOnce(env, dir, piStub, onceAt(offset));
        const { launchEnv, log } = onceEnv(env, dir);
        assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], capture().io)), 0);
        assert.equal(readRuns(dir).length, 1);
        const job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
        assert.equal(job.enabled, false);
        assert.match(job.onceConsumedAt, /^20/);
        assert.equal(job.onceMissedAt, undefined);
        assert.match(readFileSync(log, "utf8"), /bootout/);
      } finally { teardownEnv(env); }
    });
  }
});

test("external once trigger more than 24h late is skipped, marked missed, recorded and unregistered; no child spawned", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const marker = join(dir, "pi-spawned");
    const piStub = writeStub(env, "pi", `echo spawned > "${marker}"\n` + mockPi());
    try {
      const catMod = await seedOnce(env, dir, piStub, onceAt(-(25 * 60 * 60 * 1000)));
      const { launchEnv, log } = onceEnv(env, dir);
      const c = capture();
      assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], c.io)), 0);
      assert.equal(existsSync(marker), false);
      assert.match(c.text(), /missed its slot/);
      const job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
      assert.equal(job.enabled, false);
      assert.match(job.onceConsumedAt, /^20/);
      assert.match(job.onceMissedAt, /^20/);
      assert.match(readFileSync(log, "utf8"), /bootout/);
      const runs = readRuns(dir);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].reason, "once_missed");
      assert.equal(runs[0].jobId, "o");
      assert.equal(runs[0].triggerKind, "external");
      // list shows it as missed; a repeat fire is a no-op that adds no record.
      const out = capture();
      await withEnv(launchEnv, () => cmdList([], out.io));
      assert.match(out.text(), /missed/);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], capture().io)), 0);
      assert.equal(readRuns(dir).length, 1);
      assert.equal(existsSync(marker), false);
    } finally { teardownEnv(env); }
  });
});

test("external once trigger before the slot (beyond early grace) is skipped without consuming", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      const catMod = await seedOnce(env, dir, piStub, onceAt(2 * 60 * 60 * 1000));
      const { launchEnv, log } = onceEnv(env, dir);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], capture().io)), 0);
      assert.equal(readRuns(dir).length, 0);
      const job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
      assert.equal(job.enabled, true);
      assert.equal(job.onceConsumedAt, null);
      assert.equal(existsSync(log), false);
    } finally { teardownEnv(env); }
  });
});

test("external trigger of an already-consumed once job unregisters the stale entry", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      await seedOnce(env, dir, piStub, onceAt(-5 * 60_000), { enabled: false, onceConsumedAt: "2026-01-01T00:00:00.000Z" });
      const { launchEnv, log } = onceEnv(env, dir);
      assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], capture().io)), 0);
      assert.equal(readRuns(dir).length, 0);
      assert.match(readFileSync(log, "utf8"), /bootout/);
    } finally { teardownEnv(env); }
  });
});

test("manual run of a once job ignores the slot: never consumes, never unregisters", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const piStub = writeStub(env, "pi", mockPi());
    try {
      for (const at of [onceAt(-(400 * 24 * 60 * 60 * 1000)), onceAt(24 * 60 * 60 * 1000)]) {
        const catMod = await seedOnce(env, dir, piStub, at);
        const { launchEnv, log } = onceEnv(env, dir);
        assert.equal(await withEnv(launchEnv, () => cmdRun(["o", "--manual"], capture().io)), 0);
        const job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
        assert.equal(job.enabled, true);
        assert.equal(job.onceConsumedAt, null);
        assert.equal(existsSync(log), false);
        await withEnv(launchEnv, () => { const cat = catMod.loadCatalog(); cat.jobs = []; catMod.saveCatalog(cat); });
      }
      assert.equal(readRuns(dir).length, 2);
    } finally { teardownEnv(env); }
  });
});

test("corrupt config.json: run still executes with the default model, once job runs (not lost), warning printed once", async () => {
  const catalog = await import("../extensions/tick/bin/catalog.mjs");
  for (const bad of ['{"defaultModel": "x"', "[1,2]", "null", '"str"']) {
    await withTempDir(async (dir) => {
      const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
      const piStub = writeStub(env, "pi", mockPiRecordArgs(), { log: "pi-args.log" });
      try {
        const catMod = await seedOnce(env, dir, piStub, onceAt(-5 * 60_000));
        const { launchEnv } = onceEnv(env, dir);
        await withEnv(launchEnv, () => writeFileSync(configFile(), bad));
        catalog.resetConfigWarning();
        const c = capture();
        assert.equal(await withEnv(launchEnv, () => cmdRun(["o"], c.io)), 0);
        const runs = readRuns(dir);
        assert.equal(runs.length, 1);
        assert.equal(runs[0].exitCode, 0);
        assert.equal(runs[0].model, null);
        assert.doesNotMatch(readStubLog(env, "pi-args.log"), /--model/);
        const job = await withEnv(launchEnv, () => catMod.loadCatalog().jobs[0]);
        assert.match(job.onceConsumedAt, /^20/); // consumed because it ran
        // Warned exactly once, and further loads in the process stay quiet.
        assert.equal((c.text().match(/config file .* is invalid/g) ?? []).length, 1);
        const w = capture();
        await withEnv(launchEnv, () => { catalog.loadConfig({ stderr: w.io.stderr }); catalog.loadConfig({ stderr: w.io.stderr }); });
        assert.equal(w.text(), "");
      } finally { teardownEnv(env); }
    });
  }
});

test("corrupt config.json: `config get` and `config set` both report the problem; the file is not overwritten (#94)", async () => {
  const catalog = await import("../extensions/tick/bin/catalog.mjs");
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => { catalog.ensureDataDirs(); writeFileSync(configFile(), "{oops"); });
      catalog.resetConfigWarning();
      const c = capture();
      await assert.rejects(
        async () => withEnv(env, () => cmdConfig(["get", "default-model"], c.io)),
        (e: any) => e instanceof PiTickError && /invalid/.test(e.message),
      );
      await assert.rejects(
        async () => withEnv(env, () => cmdConfig(["set", "default-model", "m1"], c.io)),
        (e: any) => e instanceof PiTickError && /invalid/.test(e.message),
      );
      assert.equal(readFileSync(join(dir, "config.json"), "utf8"), "{oops");
    } finally { teardownEnv(env); }
  });
});

test("config get rejects prototype keys instead of crashing", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const c = captureIO();
      await assert.rejects(withEnv(env, () => cmdConfig(["get", "constructor"], c.io)), /unknown config key|invalid|unknown/i);
    } finally { teardownEnv(env); }
  });
});

test("doctor --fix <id> keeps the id positional", () => {
  assert.ok(BOOLEAN_FLAGS.has("fix"));
  const r = parseFlags(["--fix", "job1"]);
  assert.equal(r.fix, true);
  assert.deepEqual(r._, ["job1"]);
});

test("cmdLog: --limit 0 means all, non-integer is rejected, old id matches are found", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const rec = (jobId: string, n: number) => JSON.stringify({
        jobId, runId: `r-${jobId}-${n}`, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), exitCode: 0,
      });
      const lines = [rec("old", 0)];
      for (let i = 0; i < 3000; i++) lines.push(rec("busy", i));
      writeFileSync(join(dir, "runs.jsonl"), lines.join("\n") + "\n");
      const { cmdLog } = await import("../extensions/tick/bin/commands/log.mjs");
      const a = captureIO();
      await withEnv(env, () => cmdLog(["--limit", "0"], a.io));
      assert.match(a.o.out, /r-old-0/);
      await assert.rejects(withEnv(env, () => cmdLog(["--limit", "1.5"], captureIO().io)), /non-negative integer/);
      const b = captureIO();
      await withEnv(env, () => cmdLog(["old"], b.io));
      assert.match(b.o.out, /r-old-0/);
    } finally { teardownEnv(env); }
  });
});

test("cmdTranscripts: fractional limit rejected; --limit 0 is not 'none'", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const { cmdTranscripts } = await import("../extensions/tick/bin/commands/transcripts.mjs");
      const { transcriptJobDir } = await import("../extensions/tick/bin/catalog.mjs");
      await withEnv(env, () => {
        const d = transcriptJobDir("tj");
        mkdirSync(d, { recursive: true, mode: 0o700 });
        writeFileSync(join(d, "2026-01-01T00-00-00-000Z_abcd1234.jsonl"), "x\n");
      });
      const a = captureIO();
      await withEnv(env, () => cmdTranscripts(["tj", "--limit", "0"], a.io));
      assert.doesNotMatch(a.o.out, /no transcripts/);
      await assert.rejects(withEnv(env, () => cmdTranscripts(["tj", "--limit", "2.5"], captureIO().io)), /non-negative integer/);
    } finally { teardownEnv(env); }
  });
});

test("cmdShow renders command-job output verbatim even when the run record is missing", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      const { cmdShow } = await import("../extensions/tick/bin/commands/show.mjs");
      const catMod = await import("../extensions/tick/bin/catalog.mjs");
      const { transcriptJobDir } = catMod;
      await withEnv(env, async () => {
        await cmdAdd(["cj", "--prompt", "true", "--agent", "command", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], captureIO().io);
        const d = transcriptJobDir("cj");
        mkdirSync(d, { recursive: true, mode: 0o700 });
        writeFileSync(join(d, "2026-01-01T00-00-00-000Z_abcd1234.jsonl"), "hello plain output\n");
      });
      const c = captureIO();
      await withEnv(env, () => cmdShow(["cj", "--no-meta"], c.io));
      assert.match(c.o.out, /hello plain output/);
      assert.doesNotMatch(c.o.out, /no renderable content/);
    } finally { teardownEnv(env); }
  });
});

// Issue #88 — the CLI must not drop queued stdout when exiting into a pipe.
async function seedBigCatalog(dir: string) {
  const catMod = await import(new URL("../extensions/tick/bin/catalog.mjs", import.meta.url).pathname);
  const cat = catMod.loadCatalog();
  for (let i = 0; i < 60; i++) {
    cat.jobs.push({
      id: `big-${i}`, prompt: "x".repeat(2000), cwd: dir,
      schedule: { kind: "interval", value: { minutes: 1, seconds: 0 } },
      enabled: true, model: null, createdAt: "x", updatedAt: "x", lastRun: null,
    });
  }
  catMod.saveCatalog(cat);
}

test("CLI delivers >64KiB of stdout intact to a slow pipe reader (#88)", async () => {
  const { spawn } = await import("node:child_process");
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => seedBigCatalog(dir));
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      // The CLI writes into a real OS pipe whose reader (`cat`) only starts
      // after a delay, like `pi-tick list --json | (sleep 1; jq)`.
      const child = spawn("/bin/sh", ["-c", '"$PT_NODE" "$PT_CLI" list --json | (sleep 1; cat)'], {
        env: { ...process.env, ...env, PT_NODE: process.execPath, PT_CLI: cliPath },
        stdio: ["ignore", "pipe", "inherit"],
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c) => chunks.push(c));
      const exited = new Promise<number | null>((r) => child.on("close", r));
      const code = await exited;
      const out = Buffer.concat(chunks).toString("utf8");
      assert.equal(code, 0);
      assert.ok(out.length > 65536, `expected >64KiB, got ${out.length}`);
      assert.doesNotThrow(() => JSON.parse(out));
    } finally { teardownEnv(env); }
  });
});

test("CLI exits promptly without crashing when the pipe reader closes early (#88)", async () => {
  const { spawn } = await import("node:child_process");
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => seedBigCatalog(dir));
      const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
      let stderr = "";
      const child = spawn(process.execPath, [cliPath, "list", "--json"], {
        env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
      });
      child.stderr.on("data", (c) => { stderr += c; });
      const exited = new Promise<number | null>((r) => child.on("close", r));
      child.stdout.once("data", () => child.stdout.destroy()); // like `| head -c1`
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      const code = await exited;
      clearTimeout(timer);
      assert.notEqual(code, null, "CLI hung and had to be killed");
      assert.doesNotMatch(stderr, /EPIPE|Unhandled/);
    } finally { teardownEnv(env); }
  });
});

// ─── Argument parsing strictness (#89) ──────────────────────────────────

function sink() {
  const o = { out: "", err: "" };
  return { o, io: { stdout: { write: (s: string) => { o.out += s; return true; } } as any, stderr: { write: (s: string) => { o.err += s; return true; } } as any } };
}

test("dispatch: --help/-h after a subcommand prints help and does not run the command", async () => {
  const { dispatch } = await import("../extensions/tick/bin/tick-core.mjs");
  const { loadCatalog } = await import("../extensions/tick/bin/catalog.mjs");
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, async () => {
        await cmdAdd(["h1", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00"], sink().io);
        for (const argv of [["delete", "h1", "--help"], ["rm", "h1", "-h"], ["run", "h1", "--manual", "--help"], ["enable", "h1", "--help"]]) {
          const c = sink();
          assert.equal(await dispatch(argv, c.io), 0, argv.join(" "));
          assert.match(c.o.out, /Usage:/);
        }
        const job = loadCatalog().jobs.find((j: any) => j.id === "h1");
        assert.ok(job, "job must survive");
        assert.equal(job.enabled, false);
      });
    } finally { teardownEnv(env); }
  });
});

test("dispatch: prototype member names are unknown subcommands", async () => {
  const { dispatch } = await import("../extensions/tick/bin/tick-core.mjs");
  for (const sub of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const c = sink();
    assert.equal(await dispatch([sub], c.io), 1, sub);
    assert.match(c.o.err, /unknown subcommand/);
  }
});

test("agentAdapter rejects prototype member names", async () => {
  const { agentAdapter } = await import("../extensions/tick/bin/agents/index.mjs");
  for (const id of ["constructor", "__proto__", "toString"]) assert.throws(() => agentAdapter(id), /unknown agent/);
});

test("add: unknown flags and extra positionals are usage errors, nothing is saved", async () => {
  const { loadCatalog } = await import("../extensions/tick/bin/catalog.mjs");
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, async () => {
        const base = ["--cwd", "/tmp", "--kind", "daily", "--time", "09:00"];
        const bad: Array<[string[], RegExp]> = [
          [["x1", "--prompt", "summarize", "the", "git", "log", ...base], /unexpected argument 'the'/],
          [["x2", "--prompt", "p", "--enable", ...base], /unknown option --enable/],
          [["x3", "--prompt", "p", "--retry", "3", ...base], /unknown option --retry/],
          [["x4", "--prompt", "p", "--timeout", "1000", ...base], /unknown option --timeout/],
          [["x5", "--prompt", "p", "--enabled", "false", ...base], /unexpected argument 'false'/],
        ];
        for (const [argv, re] of bad) {
          await assert.rejects(cmdAdd(argv, sink().io), (e: any) => e instanceof PiTickError && e.code === 2 && re.test(e.message), argv.join(" "));
        }
        assert.equal(loadCatalog().jobs.length, 0);
      });
    } finally { teardownEnv(env); }
  });
});

test("other commands reject unknown flags, extra positionals and non-boolean boolean values", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, async () => {
        const cases: Array<[Function, string[], RegExp]> = [
          [cmdRun, ["j", "--manual=1"], /--manual takes no value/],
          [cmdRun, ["j", "--manual", "--nope"], /unknown option --nope/],
          [cmdDelete, ["a", "b"], /unexpected argument 'b'/],
          [cmdKill, ["a", "--grace"], /unknown option --grace/],
          [cmdList, ["extra"], /unexpected argument 'extra'/],
          [cmdConfig, ["get", "default-model", "x", "y"], /unexpected argument 'y'/],
        ];
        for (const [fn, argv, re] of cases) {
          await assert.rejects(Promise.resolve().then(() => fn(argv, sink().io)), (e: any) => e instanceof PiTickError && e.code === 2 && re.test(e.message), argv.join(" "));
        }
      });
    } finally { teardownEnv(env); }
  });
});
