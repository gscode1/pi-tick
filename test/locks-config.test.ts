// Issue #94 — persistence/locking defects: live lock reaped by age, config.json
// clobbered by `config set/unset`, first-use race on jobs.json, `kill <id>`
// accepting a path-like id.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  withCatalogLock,
  PiTickError,
  ensureDataDirs,
  loadCatalog,
  saveCatalog,
} from "../extensions/tick/bin/catalog.mjs";
import { cmdConfig } from "../extensions/tick/bin/commands/config.mjs";
import { cmdKill } from "../extensions/tick/bin/commands/kill.mjs";
import { configFile } from "../extensions/tick/bin/paths.mjs";
import { withTempDir, setupEnv, withEnv, teardownEnv } from "./_helpers.ts";
import { join } from "node:path";
import { readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

async function inEnv(fn: (dir: string) => Promise<void> | void) {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    try {
      await withEnv(env, () => fn(dir));
    } finally {
      teardownEnv(env);
    }
  });
}

const sink = () => ({ write: () => true }) as any;
const io = { stdout: sink(), stderr: sink() };

function makeOld(path: string) {
  const past = new Date(Date.now() - 60_000);
  utimesSync(path, past, past);
}

test("a lock past staleMs is not reaped while its owner pid is alive (a)", async () => {
  await inEnv(async (dir) => {
    const lockPath = join(dir, "jobs.json.lock");
    writeFileSync(lockPath, `${process.pid}:live-holder`, { mode: 0o600 });
    makeOld(lockPath);
    await assert.rejects(
      withCatalogLock(async () => 0, { acquireMs: 300, staleMs: 100, retryMs: 10 }),
      (e: unknown) => e instanceof PiTickError && /could not acquire/.test(e.message),
    );
    assert.equal(readFileSync(lockPath, "utf8"), `${process.pid}:live-holder`);
  });
});

test("a lock past staleMs is reaped when its owner pid is dead (a)", async () => {
  await inEnv(async (dir) => {
    // A pid that is certainly gone: a child we spawned and waited for.
    const child = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => child.on("close", r));
    const lockPath = join(dir, "jobs.json.lock");
    writeFileSync(lockPath, `${child.pid}:dead-holder`, { mode: 0o600 });
    makeOld(lockPath);
    let ran = false;
    await withCatalogLock(async () => { ran = true; }, { acquireMs: 2000, staleMs: 100, retryMs: 10 });
    assert.equal(ran, true);
  });
});

test("config set on an invalid config.json fails and leaves the file untouched (b)", async () => {
  await inEnv(async () => {
    ensureDataDirs();
    writeFileSync(configFile(), "{bad");
    await assert.rejects(cmdConfig(["set", "default-model", "x"], io), /invalid/);
    await assert.rejects(cmdConfig(["unset", "default-model"], io), /invalid/);
    assert.equal(readFileSync(configFile(), "utf8"), "{bad");
  });
});

test("config set/unset keep keys this version does not know (b)", async () => {
  await inEnv(async () => {
    ensureDataDirs();
    writeFileSync(configFile(), JSON.stringify({ worktreeDir: "/w", futureKey: { a: 1 } }));
    await cmdConfig(["set", "default-model", "m"], io);
    assert.deepEqual(JSON.parse(readFileSync(configFile(), "utf8")), { worktreeDir: "/w", futureKey: { a: 1 }, defaultModel: "m" });
    await cmdConfig(["unset", "default-model"], io);
    assert.deepEqual(JSON.parse(readFileSync(configFile(), "utf8")), { worktreeDir: "/w", futureKey: { a: 1 }, defaultModel: null });
  });
});

test("ensureDataDirs never replaces an existing jobs.json (c)", async () => {
  await inEnv(async (dir) => {
    ensureDataDirs();
    saveCatalog({ version: 1, jobs: [{ id: "keep-me" }] } as any);
    ensureDataDirs();
    assert.deepEqual(loadCatalog().jobs.map((j: any) => j.id), ["keep-me"]);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  });
});

test("kill rejects an id that is not a valid job id (e)", async () => {
  await inEnv(async () => {
    await assert.rejects(cmdKill(["../x"], io), /invalid id/);
  });
});
