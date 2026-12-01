// install-bundle.mjs — the one installer for the standalone pi-tick CLI.
//
// Used by the extension's session_start handler, scripts/sync-cli.mjs and
// scripts/install.mjs (issue #32). Layout under the data dir:
//
//   pi-tick.mjs                      stable shim (0755); plists/crontab/symlinks point here
//   cli/<version>-<hash12>/          immutable install of bin/ (+ manifest.json)
//   cli/current -> <version>-<hash12>   atomically swapped symlink
//   install.lock                     serializes concurrent installers
//
// Properties:
//  - whole-install atomicity: a version dir is built in a temp dir and
//    renamed into place, then `current` is swapped with rename(2). A process
//    resolves `current` once (the shim does realpath) so it never mixes files
//    from two versions.
//  - downgrade guard: an install whose package.json version is older than the
//    installed one is skipped. Same version + different content installs
//    (dev checkouts); same content is a no-op.
//  - cleanup: after a switch, version dirs other than the current target and
//    the one it replaced are deleted, and the old flat layout (top-level
//    .mjs files, and .mjs files in the code dirs bin/ has such as backends/)
//    is removed. Data files (jobs.json, runs.jsonl, logs/, runs/, ...) are
//    never touched.
//
// Intentionally NOT under bin/, so it is not itself part of the bundle.

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "./bin/paths.mjs";
import { withFileLock } from "./bin/catalog.mjs";
import { binDir, bundledPath, listBundleFiles } from "./bundle.mjs";

const HASH_LEN = 12;
const MANIFEST = "manifest.json";
// Directory names this installer creates: "<version>-<12 hex>". Pruning only
// ever deletes names of this shape, so nothing else in cli/ can be removed.
const VERSION_DIR_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]*-[0-9a-f]{12}$/;
const STALE_TMP_MS = 60 * 60 * 1000;

const here = dirname(fileURLToPath(import.meta.url));

// ─── versions ────────────────────────────────────────────────────────────

export function bundleVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch { /* fall through */ }
  return "0.0.0";
}

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(v));
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

// <0, 0, >0 like a comparator; null when either side is not semver.
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (!pa.pre.length || !pb.pre.length) {
    if (pa.pre.length === pb.pre.length) return 0;
    return pa.pre.length ? -1 : 1; // a release outranks its prereleases
  }
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// ─── fs helpers ──────────────────────────────────────────────────────────

const uniq = () => `${process.pid}-${randomUUID().slice(0, 8)}`;

function fsyncPath(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch { /* best effort (e.g. directories on some platforms) */ } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* */ }
  }
}

function writeFileDurable(path, data, mode) {
  const fd = openSync(path, "w", mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Write `data` to `dest` via a sibling temp file + rename.
function writeAtomic(dest, data, mode) {
  const tmp = `${dest}.${uniq()}.tmp`;
  try {
    writeFileDurable(tmp, data, mode);
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* */ }
    throw err;
  }
}

function readManifest(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
    if (m && typeof m.version === "string" && typeof m.hash === "string") return m;
  } catch { /* */ }
  return null;
}

// The currently installed version: where `cli/current` points and its manifest.
function readCurrent(cliDir) {
  let link;
  try { link = readlinkSync(join(cliDir, "current")); } catch { return null; }
  const dir = resolve(cliDir, link);
  const manifest = readManifest(dir);
  return manifest ? { name: basename(dir), dir, manifest } : null;
}

function hashBundle(entries) {
  const h = createHash("sha256");
  for (const [rel, data] of entries) {
    h.update(rel);
    h.update("\0");
    h.update(createHash("sha256").update(data).digest());
  }
  return h.digest("hex");
}

// ─── install steps ───────────────────────────────────────────────────────

// Build the version dir in a temp dir and rename it into place. A dir that
// already exists with the same content hash (switching back to a retained
// version) is reused instead of rebuilt.
function ensureVersionDir(cliDir, name, entries, manifest) {
  const final = join(cliDir, name);
  const existing = readManifest(final);
  if (existing && existing.hash === manifest.hash) return final;
  const tmp = join(cliDir, `.tmp-${uniq()}`);
  mkdirSync(tmp, { mode: 0o700 });
  try {
    const dirs = new Set([tmp]);
    for (const [rel, data] of entries) {
      const dest = join(tmp, rel);
      const parent = dirname(dest);
      if (!dirs.has(parent)) {
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        dirs.add(parent);
      }
      // pi-tick.mjs is directly executable; every other module is imported.
      writeFileDurable(dest, data, rel === "pi-tick.mjs" ? 0o755 : 0o644);
    }
    writeFileDurable(join(tmp, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", 0o644);
    for (const d of dirs) fsyncPath(d);
    if (existing || statExists(final)) rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
    fsyncPath(cliDir);
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    throw err;
  }
  return final;
}

function statExists(p) {
  try { lstatSync(p); return true; } catch { return false; }
}

// Point cli/current at `name` (a relative link, so the data dir stays
// relocatable) by renaming a fresh symlink over it: readers see the old or
// the new target, never a missing link.
function switchCurrent(cliDir, name) {
  const tmp = join(cliDir, `.current.${uniq()}`);
  symlinkSync(name, tmp);
  try {
    renameSync(tmp, join(cliDir, "current"));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* */ }
    throw err;
  }
  fsyncPath(cliDir);
}

function ensureShim(root) {
  const want = readFileSync(join(here, "pi-tick-shim.mjs"));
  const dest = join(root, "pi-tick.mjs");
  let same = false;
  try {
    same = readFileSync(dest).equals(want) && (statSync(dest).mode & 0o777) === 0o755;
  } catch { /* missing */ }
  if (!same) writeAtomic(dest, want, 0o755);
  return !same;
}

// Remove the pre-#32 flat layout: top-level *.mjs other than the shim, and
// .mjs files in the code directories bin/ contains (agents/, backends/,
// commands/, derived from the bundle), dropping those directories once empty.
// Data files and directories are left alone.
function removeFlatLayout(root, files) {
  const removed = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mjs") && entry.name !== "pi-tick.mjs") {
      try { unlinkSync(join(root, entry.name)); removed.push(entry.name); } catch { /* */ }
    }
  }
  const codeDirs = new Set(files.filter((f) => f.includes("/")).map((f) => f.split("/")[0]));
  for (const d of codeDirs) {
    const dir = join(root, d);
    let st;
    try { st = lstatSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    removeMjsTree(dir, `${d}/`, removed);
    try { rmdirSync(dir); } catch { /* not empty: holds something that isn't ours */ }
  }
  return removed;
}

function removeMjsTree(dir, prefix, removed) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      removeMjsTree(full, `${prefix}${entry.name}/`, removed);
      try { rmdirSync(full); } catch { /* */ }
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      try { unlinkSync(full); removed.push(prefix + entry.name); } catch { /* */ }
    }
  }
}

// Delete version dirs other than the current target and the one it replaced
// (a running process may still lazily load from it), plus abandoned temp
// dirs/links from crashed installs.
function pruneVersions(cliDir, keep) {
  const pruned = [];
  for (const entry of readdirSync(cliDir, { withFileTypes: true })) {
    const full = join(cliDir, entry.name);
    if (entry.isDirectory() && VERSION_DIR_RE.test(entry.name)) {
      if (keep.has(entry.name)) continue;
      try { rmSync(full, { recursive: true, force: true }); pruned.push(entry.name); } catch { /* */ }
    } else if (entry.name.startsWith(".tmp-") || entry.name.startsWith(".current.")) {
      try {
        if (Date.now() - lstatSync(full).mtimeMs > STALE_TMP_MS) rmSync(full, { recursive: true, force: true });
      } catch { /* */ }
    }
  }
  return pruned;
}

// ─── entry point ─────────────────────────────────────────────────────────

// Install the bundled CLI into the data dir. Never throws for ordinary
// failures; returns
//   { ok: true, action: "installed" | "unchanged", version, dir, pruned, removed }
//   { ok: true, action: "skipped", reason, version, installedVersion }   (downgrade)
//   { ok: false, reason }
// Options (tests): dataDir, binDir (source tree to install), version.
export async function installBundle(opts = {}) {
  try {
    const root = opts.dataDir ?? dataDir();
    const src = opts.binDir ?? binDir();
    const files = listBundleFiles(src);
    if (!files.includes("pi-tick.mjs")) {
      return { ok: false, reason: `bundled CLI not found under ${src}` };
    }
    const version = opts.version ?? bundleVersion();
    const entries = files.map((rel) => [rel, readFileSync(bundledPath(rel, src))]);
    const hash = hashBundle(entries);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return await withFileLock(
      join(root, "install.lock"),
      () => installLocked(root, files, entries, version, hash),
      { acquireMs: 30_000, staleMs: 60_000, what: "install" },
    );
  } catch (err) {
    return { ok: false, reason: `install failed: ${err && err.message ? err.message : err}` };
  }
}

function installLocked(root, files, entries, version, hash) {
  const cliDir = join(root, "cli");
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  const current = readCurrent(cliDir);

  if (current) {
    const cmp = compareSemver(current.manifest.version, version);
    if (cmp !== null && cmp > 0) {
      return {
        ok: true,
        action: "skipped",
        version,
        installedVersion: current.manifest.version,
        reason: `installed pi-tick ${current.manifest.version} is newer than bundled ${version}; not downgrading`,
      };
    }
  }

  const name = `${version}-${hash.slice(0, HASH_LEN)}`;
  let action = "unchanged";
  let dir = current?.dir;
  if (!current || current.manifest.hash !== hash || current.manifest.version !== version) {
    const previous = current && current.name !== name ? current.name : current?.manifest.previous ?? null;
    const manifest = {
      version,
      hash,
      files: files.slice(),
      installedAt: new Date().toISOString(),
      previous,
    };
    dir = ensureVersionDir(cliDir, name, entries, manifest);
    // Reusing a retained dir keeps its old manifest; record the real previous
    // so the prune below spares what a running process may still be loading.
    const stored = readManifest(dir);
    if (stored && stored.previous !== previous) {
      writeAtomic(join(dir, MANIFEST), JSON.stringify({ ...stored, previous }, null, 2) + "\n", 0o644);
    }
    switchCurrent(cliDir, name);
    action = "installed";
  }

  // Shim after `current` exists (the old flat pi-tick.mjs keeps working until
  // the new layout is in place), then the leftovers of the old layout.
  const shimmed = ensureShim(root);
  const removed = removeFlatLayout(root, files);
  let pruned = [];
  if (action === "installed" || shimmed || removed.length) {
    const live = readManifest(dir);
    pruned = pruneVersions(cliDir, new Set([basename(dir), live?.previous].filter(Boolean)));
  }
  return { ok: true, action, version, dir, pruned, removed };
}
