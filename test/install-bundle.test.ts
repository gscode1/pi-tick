// test/install-bundle.test.ts — the versioned, atomic install of the CLI
// bundle (extensions/tick/install-bundle.mjs), shared by the extension's
// session_start sync and scripts/sync-cli.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  statSync, symlinkSync, writeFileSync, rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withTempDir, setupEnv, teardownEnv, withEnv } from "./_helpers.ts";
import { listBundleFiles, bundleSourceDir } from "../extensions/tick/bundle.mjs";
import {
  installBundle, compareSemver, SHIM_SOURCE, releasesDir, currentLink, readInstalledRelease,
} from "../extensions/tick/install-bundle.mjs";
import { SCHEDULE_VERSION, loadCatalog } from "../extensions/tick/bin/catalog.mjs";

const SYNC_SCRIPT = fileURLToPath(new URL("../scripts/sync-cli.mjs", import.meta.url));

// Run `fn` with PI_TICK_DATA_DIR pointing at <dir>/data.
async function inData<T>(dir: string, fn: (dataDir: string) => T | Promise<T>): Promise<T> {
  const dataDir = join(dir, "data");
  const env = setupEnv({ dataDir, plistDir: join(dir, "agents") });
  try {
    return await withEnv(env, () => fn(dataDir));
  } finally {
    teardownEnv(env);
  }
}

// A copy of the real bin/ that a test can edit freely.
function copyBin(dir: string, name = "bin"): string {
  const dest = join(dir, name);
  cpSync(bundleSourceDir(), dest, { recursive: true });
  return dest;
}

function tweak(bin: string, marker: string) {
  const f = join(bin, "format.mjs");
  writeFileSync(f, readFileSync(f, "utf8") + `\n// ${marker}\n`);
}

function releases(dataDir: string): string[] {
  return readdirSync(join(dataDir, "releases")).filter((n) => !n.startsWith(".")).sort();
}

function currentName(dataDir: string): string {
  return readlinkSync(join(dataDir, "current")).split("/").pop()!;
}

function runShim(dataDir: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(dataDir, "pi-tick.mjs"), ...args], {
    env: { ...process.env, PI_TICK_DATA_DIR: dataDir, ...extraEnv },
    encoding: "utf8",
  });
}

test("compareSemver orders versions and prereleases; unparseable is null", () => {
  assert.equal(compareSemver("0.3.0", "0.3.0"), 0);
  assert.ok(compareSemver("0.10.0", "0.9.9")! > 0);
  assert.ok(compareSemver("1.0.0", "2.0.0")! < 0);
  assert.ok(compareSemver("1.0.0", "1.0.0-rc.1")! > 0);
  assert.ok(compareSemver("1.0.0-rc.2", "1.0.0-rc.10")! < 0);
  assert.ok(compareSemver("1.0.0-alpha", "1.0.0-beta")! < 0);
  assert.equal(compareSemver("1.0.0+build", "1.0.0"), 0);
  assert.equal(compareSemver("nope", "1.0.0"), null);
});

test("fresh install: release layout, current symlink, stable shim that runs the CLI", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const res = installBundle();
    assert.equal(res.ok, true);
    assert.equal(res.action, "installed");

    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.match(res.name, new RegExp(`^${pkg.version.replace(/\./g, "\\.")}-[0-9a-f]{12}$`));
    assert.deepEqual(releases(dataDir), [res.name]);
    assert.equal(currentName(dataDir), res.name);
    assert.ok(lstatSync(join(dataDir, "current")).isSymbolicLink());

    // Every bundle file is in the release, byte-equal.
    for (const rel of listBundleFiles()) {
      assert.deepEqual(readFileSync(join(dataDir, "current", rel)), readFileSync(join(bundleSourceDir(), rel)), rel);
    }
    // Stable entry: executable shim with fixed content.
    const shim = join(dataDir, "pi-tick.mjs");
    assert.equal(readFileSync(shim, "utf8"), SHIM_SOURCE);
    assert.ok((statSync(shim).mode & 0o111) !== 0, "shim is executable");
    assert.equal(readInstalledRelease()!.name, res.name);

    // The shim runs the CLI: stdout + exit 0, and a failing command keeps its exit code.
    const ok = runShim(dataDir, ["list"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /no jobs/);
    const bad = runShim(dataDir, ["--bogus"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown subcommand/);

    // Through a user symlink (README: ~/.local/bin/pi-tick -> stable path), as a direct executable.
    const link = join(dir, "pi-tick");
    symlinkSync(shim, link);
    const viaLink = spawnSync(link, ["list"], {
      env: { ...process.env, PI_TICK_DATA_DIR: dataDir, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.match(viaLink.stdout, /no jobs/);
  }));
});

test("shim: imports resolve from the real release dir, so one run never mixes versions", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = join(dir, "mini");
    mkdirSync(bin);
    writeFileSync(join(bin, "dep.mjs"), `export const v = "one";\n`);
    writeFileSync(join(bin, "pi-tick.mjs"), [
      `import { v } from "./dep.mjs";`,
      `console.log(JSON.stringify({ v, url: import.meta.url, argv: process.argv.slice(2), main: process.argv[1] }));`,
      `process.exit(7);`,
    ].join("\n"));
    const r1 = installBundle({ binDir: bin, version: "1.0.0" });
    const out = runShim(dataDir, ["a", "--b"]);
    assert.equal(out.status, 7, "exit code preserved");
    const info = JSON.parse(out.stdout);
    assert.equal(info.v, "one");
    assert.deepEqual(info.argv, ["a", "--b"]);
    const realRelease = realpathSync(join(dataDir, "releases", r1.name));
    assert.ok(info.url.includes(realRelease), `module URL ${info.url} is inside the real release dir`);
    assert.ok(!info.url.includes("/current/"), "not loaded through the current symlink");
    assert.ok(info.main.startsWith(realRelease));

    // New release flips current; the old one is still intact for a run that began on it.
    writeFileSync(join(bin, "dep.mjs"), `export const v = "two";\n`);
    const r2 = installBundle({ binDir: bin, version: "1.0.1" });
    assert.notEqual(r1.name, r2.name);
    assert.equal(JSON.parse(runShim(dataDir, []).stdout).v, "two");
    assert.equal(readFileSync(join(dataDir, "releases", r1.name, "dep.mjs"), "utf8"), `export const v = "one";\n`);
  }));
});

test("shim without an installed release fails clearly (exit 1)", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    installBundle();
    rmSync(join(dataDir, "current"));
    const r = runShim(dataDir, ["list"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no installed release/);
  }));
});

test("re-sync with identical content is a no-op", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const first = installBundle();
    const ino = statSync(join(dataDir, "releases", first.name)).ino;
    const shimIno = statSync(join(dataDir, "pi-tick.mjs")).ino;
    const second = installBundle();
    assert.equal(second.action, "unchanged");
    assert.equal(second.name, first.name);
    assert.deepEqual(releases(dataDir), [first.name]);
    assert.equal(statSync(join(dataDir, "releases", first.name)).ino, ino);
    assert.equal(statSync(join(dataDir, "pi-tick.mjs")).ino, shimIno, "shim not rewritten");
    assert.deepEqual(second.pruned, []);
  }));
});

test("new content creates a new release and flips current atomically (no temp leftovers)", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = copyBin(dir);
    const a = installBundle({ binDir: bin, version: "1.0.0" });
    tweak(bin, "change");
    const b = installBundle({ binDir: bin, version: "1.0.0" }); // equal version, different hash: allowed
    assert.equal(b.action, "installed");
    assert.notEqual(a.name, b.name);
    assert.equal(b.previous, a.name);
    assert.equal(currentName(dataDir), b.name);
    assert.deepEqual(releases(dataDir), [a.name, b.name].sort());
    assert.match(readFileSync(join(dataDir, "current", "format.mjs"), "utf8"), /\/\/ change/);
    assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".tmp")), []);
    assert.deepEqual(readdirSync(releasesDir()).filter((f) => f.startsWith(".")), []);
  }));
});

test("downgrade is refused with a reason; force overrides", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = copyBin(dir);
    const newer = installBundle({ binDir: bin, version: "9.0.0" });
    tweak(bin, "older checkout");
    const refused = installBundle({ binDir: bin, version: "8.9.9" });
    assert.equal(refused.action, "refused");
    assert.match(refused.reason!, /9\.0\.0.*newer.*8\.9\.9/);
    assert.equal(currentName(dataDir), newer.name, "current unchanged");
    assert.deepEqual(releases(dataDir), [newer.name], "nothing written for the refused bundle");

    const forced = installBundle({ binDir: bin, version: "8.9.9", force: true });
    assert.equal(forced.action, "installed");
    assert.equal(currentName(dataDir), forced.name);
  }));
});

test("scripts/sync-cli.mjs: refuses a downgrade (exit 2) and --force installs", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const newer = installBundle({ version: "99.0.0" });
    const env = { ...process.env, PI_TICK_DATA_DIR: dataDir };
    const refused = spawnSync(process.execPath, [SYNC_SCRIPT], { env, encoding: "utf8" });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /99\.0\.0.*newer/);
    assert.match(refused.stderr, /--force/);
    assert.equal(currentName(dataDir), newer.name);

    const forced = spawnSync(process.execPath, [SYNC_SCRIPT, "--force"], { env, encoding: "utf8" });
    assert.equal(forced.status, 0, forced.stderr);
    assert.notEqual(currentName(dataDir), newer.name);
    assert.match(forced.stdout, /synced/);

    const again = spawnSync(process.execPath, [SYNC_SCRIPT], { env, encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /up-to-date/);
    assert.equal(runShim(dataDir, ["list"]).status, 0);
  }));
});

test("a module removed from the bundle is absent from the new release", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = copyBin(dir);
    writeFileSync(join(bin, "extra.mjs"), "export const x = 1;\n");
    mkdirSync(join(bin, "sub"));
    writeFileSync(join(bin, "sub", "deep.mjs"), "export const y = 1;\n");
    const a = installBundle({ binDir: bin, version: "1.0.0" });
    assert.ok(existsSync(join(dataDir, "releases", a.name, "extra.mjs")));
    assert.ok(existsSync(join(dataDir, "current", "sub", "deep.mjs")));

    rmSync(join(bin, "extra.mjs"));
    rmSync(join(bin, "sub"), { recursive: true });
    const b = installBundle({ binDir: bin, version: "1.0.1" });
    assert.ok(!existsSync(join(dataDir, "releases", b.name, "extra.mjs")));
    assert.ok(!existsSync(join(dataDir, "current", "extra.mjs")));
    assert.ok(!existsSync(join(dataDir, "current", "sub")));
  }));
});

test("pruning keeps current plus one previous, never current", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = copyBin(dir);
    const names: string[] = [];
    for (let i = 0; i < 5; i++) {
      tweak(bin, `rev ${i}`);
      names.push(installBundle({ binDir: bin, version: "1.0.0" }).name);
    }
    assert.deepEqual(releases(dataDir), [names[3], names[4]].sort());
    assert.equal(currentName(dataDir), names[4]);
    // The release a long-running older process may still use (previous) is intact.
    assert.ok(existsSync(join(dataDir, "releases", names[3], "pi-tick.mjs")));
    // Re-installing the previous content (rollback with equal version) keeps both ends valid.
    const back = installBundle({ binDir: bin, version: "1.0.0" });
    assert.equal(back.action, "unchanged");
    assert.deepEqual(releases(dataDir), [names[3], names[4]].sort());
  }));
});

test("a damaged release is rebuilt; a foreign dir under releases/ is never pruned", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    const bin = copyBin(dir);
    const a = installBundle({ binDir: bin, version: "1.0.0" });
    mkdirSync(join(dataDir, "releases", "not-a-release"));
    writeFileSync(join(dataDir, "releases", "not-a-release", "keep.txt"), "x");

    rmSync(join(dataDir, "releases", a.name, "tick-core.mjs")); // simulate damage
    const again = installBundle({ binDir: bin, version: "1.0.0" });
    assert.equal(again.name, a.name);
    assert.ok(existsSync(join(dataDir, "releases", a.name, "tick-core.mjs")), "rebuilt");
    assert.equal(runShim(dataDir, ["list"]).status, 0);

    for (let i = 0; i < 4; i++) { tweak(bin, `n${i}`); installBundle({ binDir: bin, version: "1.0.0" }); }
    assert.ok(existsSync(join(dataDir, "releases", "not-a-release", "keep.txt")));
  }));
});

test("migration from the flat layout removes old code files and preserves every data file", async () => {
  await withTempDir((dir) => inData(dir, (dataDir) => {
    // Old layout: every bundle file copied flat, plus historic leftovers.
    for (const rel of listBundleFiles()) {
      const dest = join(dataDir, rel);
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, readFileSync(join(bundleSourceDir(), rel)));
    }
    writeFileSync(join(dataDir, "core.mjs"), "// stale\n");
    writeFileSync(join(dataDir, "schedule-math.mjs"), "// stale\n");

    // Data that must survive.
    const data: Record<string, string> = {
      "jobs.json": JSON.stringify({ version: 1, jobs: [] }),
      "jobs.json.lock": "lock",
      "runs.jsonl": "{}\n",
      "runs.jsonl.1": "{}\n",
      "config.json": "{}",
      "crontab.lock": "",
      "logs/job.out.log": "log",
      "runs/job/2026_abc.jsonl": "{}",
      "active/job.json": "{}",
      "worktrees/job/abc/file.txt": "wt",
      "backends/user-notes.txt": "mine",   // unknown file inside a code dir
      "notes.mjs": "// user file with .mjs ext, not in the bundle",
    };
    for (const [rel, body] of Object.entries(data)) {
      mkdirSync(join(dataDir, rel, ".."), { recursive: true });
      writeFileSync(join(dataDir, rel), body);
    }

    const res = installBundle();
    assert.equal(res.action, "installed");
    assert.ok(res.removedLegacy.includes("tick-core.mjs"));
    assert.ok(res.removedLegacy.includes("backends/cron.mjs"));

    for (const rel of listBundleFiles()) {
      if (rel === "pi-tick.mjs") continue;
      assert.ok(!existsSync(join(dataDir, rel)), `${rel} removed from the flat layout`);
    }
    assert.ok(!existsSync(join(dataDir, "core.mjs")));
    assert.ok(!existsSync(join(dataDir, "schedule-math.mjs")));
    assert.ok(!existsSync(join(dataDir, "commands")), "emptied code dirs are removed");
    for (const [rel, body] of Object.entries(data)) {
      assert.equal(readFileSync(join(dataDir, rel), "utf8"), body, `${rel} preserved`);
    }
    assert.equal(readFileSync(join(dataDir, "pi-tick.mjs"), "utf8"), SHIM_SOURCE);
    const r = runShim(dataDir, ["list"]);
    assert.equal(r.status, 0, r.stderr);
  }));
});

test("catalog guard: version newer than SCHEDULE_VERSION is refused; current, older and missing load", async () => {
  await withTempDir((dir) => inData(dir, async (dataDir) => {
    mkdirSync(dataDir, { recursive: true });
    const write = (obj: unknown) => writeFileSync(join(dataDir, "jobs.json"), JSON.stringify(obj));

    write({ version: SCHEDULE_VERSION + 1, jobs: [] });
    assert.throws(() => loadCatalog(), /version \d+, newer than this pi-tick supports/);

    write({ version: SCHEDULE_VERSION, jobs: [] });
    assert.deepEqual(loadCatalog().jobs, []);
    write({ version: 0, jobs: [] });
    assert.deepEqual(loadCatalog().jobs, []);
    write({ jobs: [] });
    assert.deepEqual(loadCatalog().jobs, []);

    // End to end through the CLI: refused with a non-zero exit and a clear message.
    installBundle();
    write({ version: SCHEDULE_VERSION + 1, jobs: [] });
    const r = runShim(dataDir, ["list"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /newer than this pi-tick supports/);
  }));
});
