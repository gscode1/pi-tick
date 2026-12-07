// test/install-bundle.test.ts — the shared installer (issue #32): versioned
// install dir + atomic `current` switch + stable shim, downgrade guard,
// stale cleanup, concurrency; and the launchd bootstrap retry.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { withTempDir, setupEnv, teardownEnv, writeStub, withEnv } from "./_helpers.ts";
import { installBundle, compareSemver } from "../extensions/tick/install-bundle.mjs";
import { binDir } from "../extensions/tick/bundle.mjs";
import { launchdBackend } from "../extensions/tick/bin/backends/launchd.mjs";

const versionDirs = (data: string) => readdirSync(join(data, "cli")).filter((f) => f !== "current").sort();
const currentTarget = (data: string) => readlinkSync(join(data, "cli", "current"));
const runShim = (data: string, args: string[], entry = join(data, "pi-tick.mjs")) =>
  spawnSync(process.execPath, [entry, ...args], {
    env: { ...process.env, PI_TICK_DATA_DIR: data, PI_TICK_BACKEND: "launchd" },
    encoding: "utf8",
  });

test("compareSemver orders releases and prereleases", () => {
  assert.equal(compareSemver("0.3.0", "0.3.0"), 0);
  assert.ok(compareSemver("0.3.0", "0.2.9")! > 0);
  assert.ok(compareSemver("0.10.0", "0.9.0")! > 0);
  assert.ok(compareSemver("1.0.0-rc.1", "1.0.0")! < 0);
  assert.ok(compareSemver("1.0.0-rc.2", "1.0.0-rc.10")! < 0);
  assert.equal(compareSemver("nope", "1.0.0"), null);
});

test("fresh install creates the shim, a versioned dir and the current symlink; the shim runs the CLI", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    const res = await installBundle({ dataDir: data, version: "1.2.3" });
    assert.ok(res.ok && res.action === "installed", JSON.stringify(res));
    const shim = join(data, "pi-tick.mjs");
    assert.equal(statSync(shim).mode & 0o777, 0o755);
    assert.match(readFileSync(shim, "utf8"), /^#!\/usr\/bin\/env node\n/);
    const [name] = versionDirs(data);
    assert.match(name, /^1\.2\.3-[0-9a-f]{12}$/);
    assert.equal(currentTarget(data), name);
    assert.ok(lstatSync(join(data, "cli", "current")).isSymbolicLink());
    const manifest = JSON.parse(readFileSync(join(data, "cli", "current", "manifest.json"), "utf8"));
    assert.equal(manifest.version, "1.2.3");
    assert.ok(existsSync(join(data, "cli", "current", "backends", "launchd.mjs")));
    assert.equal(statSync(join(data, "cli", "current", "pi-tick.mjs")).mode & 0o777, 0o755);

    // Via the shim, via the real entry, and via a symlink with a different basename.
    for (const entry of [shim, join(data, "cli", "current", "pi-tick.mjs")]) {
      const r = runShim(data, ["--help"], entry);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /pi-tick/);
    }
    mkdirSync(join(dir, "bin"));
    symlinkSync(shim, join(dir, "bin", "pi-tick"));
    const viaLink = runShim(data, ["--help"], join(dir, "bin", "pi-tick"));
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.match(viaLink.stdout, /pi-tick/);
    // A real command (not just --help) runs end to end through the shim.
    const list = runShim(data, ["list", "--json"]);
    assert.equal(list.status, 0, list.stderr);
  });
});

test("re-sync with identical content is a no-op", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    await installBundle({ dataDir: data, version: "1.0.0" });
    const before = currentTarget(data);
    const mtime = statSync(join(data, "cli", "current", "manifest.json")).mtimeMs;
    const shimMtime = statSync(join(data, "pi-tick.mjs")).mtimeMs;
    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok && res.action === "unchanged", JSON.stringify(res));
    assert.equal(currentTarget(data), before);
    assert.equal(statSync(join(data, "cli", "current", "manifest.json")).mtimeMs, mtime);
    assert.equal(statSync(join(data, "pi-tick.mjs")).mtimeMs, shimMtime);
    assert.deepEqual(versionDirs(data), [before]);
  });
});

test("a newer bundled version switches current", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    await installBundle({ dataDir: data, version: "1.0.0" });
    const first = currentTarget(data);
    const res = await installBundle({ dataDir: data, version: "1.1.0" });
    assert.ok(res.ok && res.action === "installed");
    const second = currentTarget(data);
    assert.notEqual(second, first);
    assert.match(second, /^1\.1\.0-/);
    // The one it replaced is retained for processes still loading from it.
    assert.deepEqual(versionDirs(data), [first, second].sort());
    assert.equal(JSON.parse(readFileSync(join(data, "cli", "current", "manifest.json"), "utf8")).previous, first);
    assert.equal(runShim(data, ["--help"]).status, 0);
  });
});

test("an older bundled version is refused and leaves the install untouched", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    await installBundle({ dataDir: data, version: "2.0.0" });
    const before = currentTarget(data);
    const res = await installBundle({ dataDir: data, version: "1.9.9" });
    assert.ok(res.ok && res.action === "skipped", JSON.stringify(res));
    assert.match(res.reason!, /not downgrading/);
    assert.equal(currentTarget(data), before);
    assert.deepEqual(versionDirs(data), [before]);
  });
});

test("same version with different content installs (dev checkout); identical content does not", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    const src = join(dir, "bin");
    cpSync(binDir(), src, { recursive: true });
    await installBundle({ dataDir: data, version: "1.0.0", binDir: src });
    const first = currentTarget(data);
    appendFileSync(join(src, "tick-core.mjs"), "\n// dev edit\n");
    const res = await installBundle({ dataDir: data, version: "1.0.0", binDir: src });
    assert.ok(res.ok && res.action === "installed");
    assert.notEqual(currentTarget(data), first);
    assert.match(readFileSync(join(data, "cli", "current", "tick-core.mjs"), "utf8"), /dev edit/);
    assert.equal((await installBundle({ dataDir: data, version: "1.0.0", binDir: src }) as any).action, "unchanged");
  });
});

test("stale version dirs are pruned, keeping current and the one it replaced", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    const names: string[] = [];
    for (const v of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) {
      await installBundle({ dataDir: data, version: v });
      names.push(currentTarget(data));
    }
    assert.deepEqual(versionDirs(data), [names[2], names[3]].sort());
    // Something that is not one of ours is never deleted.
    mkdirSync(join(data, "cli", "keep-me"));
    await installBundle({ dataDir: data, version: "1.4.0" });
    assert.ok(existsSync(join(data, "cli", "keep-me")));
    assert.ok(!existsSync(join(data, "cli", names[2])));
  });
});

test("old flat-layout code is removed; jobs.json, runs.jsonl, logs and runs survive", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    mkdirSync(join(data, "backends"), { recursive: true });
    mkdirSync(join(data, "logs"));
    mkdirSync(join(data, "runs", "job"), { recursive: true });
    mkdirSync(join(data, "worktrees"));
    // Old flat install: the full CLI at pi-tick.mjs plus siblings.
    writeFileSync(join(data, "pi-tick.mjs"), "// old full cli\n");
    writeFileSync(join(data, "core.mjs"), "// never shipped by pi-tick: not ours, kept\n");
    writeFileSync(join(data, "tick-core.mjs"), "// old\n");
    writeFileSync(join(data, "backends", "cron.mjs"), "// old\n");
    writeFileSync(join(data, "jobs.json"), '{"version":1,"jobs":[]}');
    writeFileSync(join(data, "runs.jsonl"), '{"a":1}\n');
    writeFileSync(join(data, "config.json"), "{}");
    writeFileSync(join(data, "logs", "x.out.log"), "log");
    writeFileSync(join(data, "runs", "job", "t.jsonl"), "t");

    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok && res.action === "installed");
    assert.ok(existsSync(join(data, "core.mjs")));
    assert.ok(!existsSync(join(data, "tick-core.mjs")));
    assert.ok(!existsSync(join(data, "backends")));
    assert.match(readFileSync(join(data, "pi-tick.mjs"), "utf8"), /stable entry point/);
    assert.equal(readFileSync(join(data, "jobs.json"), "utf8"), '{"version":1,"jobs":[]}');
    assert.equal(readFileSync(join(data, "runs.jsonl"), "utf8"), '{"a":1}\n');
    assert.equal(readFileSync(join(data, "config.json"), "utf8"), "{}");
    assert.equal(readFileSync(join(data, "logs", "x.out.log"), "utf8"), "log");
    assert.equal(readFileSync(join(data, "runs", "job", "t.jsonl"), "utf8"), "t");
    assert.ok(existsSync(join(data, "worktrees")));
    assert.equal(runShim(data, ["list", "--json"]).status, 0);
  });
});

// `git ls-tree -r --name-only v0.3.0 extensions/tick/bin` (v0.3.0 was the last
// release that installed flat), relative to bin/. Pins the real layout so the
// historical allowlist in install-bundle.mjs can't silently drift from it.
const V030_FLAT_FILES = [
  "agents/command.mjs", "agents/index.mjs", "agents/pi.mjs", "argv.mjs",
  "backend-info.mjs", "backends/cron.mjs", "backends/index.mjs", "backends/launchd.mjs",
  "bin-resolve.mjs", "callback.mjs", "catalog.mjs", "commands/add.mjs",
  "commands/config.mjs", "commands/delete.mjs", "commands/disable.mjs",
  "commands/doctor.mjs", "commands/enable.mjs", "commands/help.mjs", "commands/kill.mjs",
  "commands/list.mjs", "commands/log.mjs", "commands/run.mjs", "commands/show.mjs",
  "commands/transcripts.mjs", "display.mjs", "errors.mjs", "format.mjs", "guard.mjs",
  "paths.mjs", "pi-tick.mjs", "run-registry.mjs", "runner.mjs", "schedule.mjs",
  "tick-core.mjs", "transcript-view.mjs", "validate.mjs", "worktree.mjs",
];

function seedFlatLayout(data: string) {
  for (const rel of [...V030_FLAT_FILES, "schedule-math.mjs"]) {
    mkdirSync(dirname(join(data, rel)), { recursive: true });
    writeFileSync(join(data, rel), `// old ${rel}\n`);
  }
}

function seedUserFiles(data: string) {
  for (const d of ["commands", "agents", "backends"]) mkdirSync(join(data, d), { recursive: true });
  writeFileSync(join(data, "my-callback.mjs"), "// user on-complete script\n");
  for (const d of ["commands", "agents", "backends"]) writeFileSync(join(data, d, "mine.mjs"), "// user\n");
  writeFileSync(join(data, "jobs.json"), '{"version":1,"jobs":[]}');
}

function assertUserFilesKept(data: string) {
  assert.equal(readFileSync(join(data, "my-callback.mjs"), "utf8"), "// user on-complete script\n");
  for (const d of ["commands", "agents", "backends"]) {
    assert.equal(readFileSync(join(data, d, "mine.mjs"), "utf8"), "// user\n");
  }
  assert.equal(readFileSync(join(data, "jobs.json"), "utf8"), '{"version":1,"jobs":[]}');
}

test("flat-layout cleanup removes every v0.3.0 file plus legacy schedule-math, keeps user files", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    seedFlatLayout(data);
    seedUserFiles(data);
    // core.mjs never existed in any pi-tick release, so it is not ours.
    writeFileSync(join(data, "core.mjs"), "// unknown\n");
    mkdirSync(join(data, "logs"));
    writeFileSync(join(data, "logs", "x.out.log"), "log");

    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok && res.action === "installed", JSON.stringify(res));
    for (const rel of [...V030_FLAT_FILES.filter((f) => f !== "pi-tick.mjs"), "schedule-math.mjs"]) {
      assert.ok(!existsSync(join(data, rel)), `${rel} should have been removed`);
    }
    assert.match(readFileSync(join(data, "pi-tick.mjs"), "utf8"), /stable entry point/);
    assertUserFilesKept(data);
    assert.ok(existsSync(join(data, "core.mjs")));
    assert.equal(readFileSync(join(data, "logs", "x.out.log"), "utf8"), "log");
    assert.equal(runShim(data, ["list", "--json"]).status, 0);
    // Dirs that held only our files are gone; those holding user files stay with just them.
    for (const d of ["commands", "agents", "backends"]) assert.deepEqual(readdirSync(join(data, d)), ["mine.mjs"]);
  });
});

test("flat-layout cleanup drops code dirs that held only pi-tick's files", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    seedFlatLayout(data);
    await installBundle({ dataDir: data, version: "1.0.0" });
    for (const d of ["commands", "agents", "backends"]) assert.ok(!existsSync(join(data, d)), d);
  });
});

test("an up-to-date re-sync and a later upgrade keep user .mjs files", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    await installBundle({ dataDir: data, version: "1.0.0" });
    seedUserFiles(data);
    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok && res.action === "unchanged", JSON.stringify(res));
    assertUserFilesKept(data);
    const up = await installBundle({ dataDir: data, version: "1.1.0" });
    assert.ok(up.ok && up.action === "installed");
    assertUserFilesKept(data);
  });
});

test("a re-sync keeps a user file that shares a historical flat name (callback.mjs)", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    await installBundle({ dataDir: data, version: "1.0.0" });
    writeFileSync(join(data, "callback.mjs"), "echo hi\n");
    for (const version of ["1.0.0", "1.1.0"]) {
      const res = await installBundle({ dataDir: data, version });
      assert.ok(res.ok, JSON.stringify(res));
      assert.equal(readFileSync(join(data, "callback.mjs"), "utf8"), "echo hi\n");
    }
  });
});

test("flat-layout cleanup only unlinks regular files (symlinks and dirs with an owned name survive)", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    const target = join(dir, "elsewhere.mjs");
    writeFileSync(target, "// precious\n");
    symlinkSync(target, join(data, "tick-core.mjs"));
    mkdirSync(join(data, "format.mjs"));
    writeFileSync(join(data, "format.mjs", "inner.txt"), "x");
    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok, JSON.stringify(res));
    assert.ok(lstatSync(join(data, "tick-core.mjs")).isSymbolicLink());
    assert.equal(readFileSync(target, "utf8"), "// precious\n");
    assert.ok(existsSync(join(data, "format.mjs", "inner.txt")));
  });
});

test("concurrent installs serialize: one version dir, no temp leftovers, working shim", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    const results = await Promise.all(Array.from({ length: 8 }, () => installBundle({ dataDir: data, version: "1.0.0" })));
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal(results.filter((r) => r.ok && r.action === "installed").length, 1);
    assert.equal(versionDirs(data).length, 1);
    assert.deepEqual([...readdirSync(data), ...readdirSync(join(data, "cli"))].filter((f) => f.includes(".tmp") || f.startsWith(".current")), []);
    assert.equal(runShim(data, ["--help"]).status, 0);
  });
});

test("the installed CLI carries @gscode1/agent-adapters: it runs with NODE_PATH unset and no node_modules above it", async () => {
  await withTempDir(async (dir) => {
    const data = join(dir, "data");
    const res = await installBundle({ dataDir: data, version: "1.0.0" });
    assert.ok(res.ok, JSON.stringify(res));
    for (let d = dir; d !== dirname(d); d = dirname(d)) assert.ok(!existsSync(join(d, "node_modules")), `node_modules above ${d}`);
    const pkgDir = join(data, "cli", "current", "node_modules", "@gscode1", "agent-adapters");
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const pinned = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies["@gscode1/agent-adapters"];
    assert.deepEqual([pkg.type, pkg.version], ["module", pinned]);
    assert.ok(existsSync(join(pkgDir, "dist", "proc.js")));
    const env: Record<string, string | undefined> = { ...process.env, PI_TICK_DATA_DIR: data, PI_TICK_BACKEND: "launchd" };
    delete env.NODE_PATH;
    const shim = spawnSync(process.execPath, [join(data, "pi-tick.mjs"), "--help"], { cwd: dir, env, encoding: "utf8" });
    assert.equal(shim.status, 0, shim.stderr);
    // The adapters' parsers and process helpers load from the bundled copy.
    const probe = `const { agents } = await import(${JSON.stringify(join(pkgDir, "dist", "index.js"))});
const proc = await import(${JSON.stringify(join(pkgDir, "dist", "proc.js"))});
await import(${JSON.stringify(join(data, "cli", "current", "agents", "index.mjs"))});
const r = await import(${JSON.stringify(join(data, "cli", "current", "agents", "fold.mjs"))});
process.stdout.write(String(typeof agents.pi.fold === "function" && typeof proc.killTree === "function" && typeof r.createFoldLifecycle === "function"));`;
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: dir, env, encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stdout, "true");
  });
});

// ─── launchd bootstrap retry ────────────────────────────────────────────

function retrySetup(dir: string) {
  const plistDir = join(dir, "agents");
  const env = setupEnv({ dataDir: dir, plistDir });
  const count = join(dir, "bootstrap.count");
  const failUntil = join(dir, "fail-until");
  writeFileSync(count, "0");
  writeFileSync(failUntil, "0");
  writeStub(env, "launchctl", `if [ "$1" = bootstrap ]; then
  n=$(cat '${count}'); n=$((n+1)); echo $n > '${count}'
  if [ "$n" -le "$(cat '${failUntil}')" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
fi
exit 0`);
  const job = (time: string) => ({ id: "retry", cwd: "/tmp", schedule: { kind: "daily", value: { time } } });
  const opts = { nodePath: "/usr/bin/node", cliPath: "/opt/pi-tick.mjs", logsDir: join(dir, "logs") };
  return {
    env, job, opts,
    plist: join(plistDir, "dev.pi.tick.retry.plist"),
    calls: () => Number(readFileSync(count, "utf8")),
    reset: (n: number, failN: number) => { writeFileSync(count, String(n)); writeFileSync(failUntil, String(failN)); },
  };
}

test("launchd register: bootstrap that fails once succeeds on the retry", async () => {
  await withTempDir(async (dir) => {
    const s = retrySetup(dir);
    try {
      await withEnv(s.env, async () => {
        s.reset(0, 1);
        const r = await launchdBackend.register(s.job("09:00") as any, s.opts);
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(s.calls(), 2, "first attempt failed, second succeeded");
        assert.ok(existsSync(s.plist));
      });
    } finally { teardownEnv(s.env); }
  });
});

test("launchd register: after all retries fail the previous plist is restored", async () => {
  await withTempDir(async (dir) => {
    const s = retrySetup(dir);
    try {
      await withEnv(s.env, async () => {
        assert.ok((await launchdBackend.register(s.job("09:00") as any, s.opts)).ok);
        const before = readFileSync(s.plist, "utf8");
        s.reset(0, 100);
        const r = await launchdBackend.register(s.job("10:30") as any, { ...s.opts, bootstrapRetries: 2, bootstrapRetryDelayMs: 1 });
        assert.equal(r.ok, false);
        assert.match((r as any).error, /bootstrap failed/);
        assert.equal(readFileSync(s.plist, "utf8"), before, "previous plist restored");
        assert.equal(s.calls(), 4, "initial + 2 retries + reload of the restored plist");
      });
    } finally { teardownEnv(s.env); }
  });
});

test("launchd register: a launchctl that cannot be spawned is not retried", async () => {
  await withTempDir(async (dir) => {
    const s = retrySetup(dir);
    try {
      await withEnv(s.env, async () => {
        process.env.PI_TICK_LAUNCHCTL = join(dir, "does-not-exist");
        s.reset(0, 0);
        const r = await launchdBackend.register(s.job("09:00") as any, s.opts);
        assert.equal(r.ok, false);
        assert.equal(s.calls(), 0);
      });
    } finally { teardownEnv(s.env); }
  });
});
