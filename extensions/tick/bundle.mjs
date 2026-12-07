// bundle.mjs — the manifest for the synced stable CLI.
//
// The standalone pi-tick CLI (synced to ~/.pi/agent/tick/ so launchd/cron can
// invoke it as a subprocess) needs every .mjs file in tick-core.mjs's static
// import closure installed alongside pi-tick.mjs. That list used to be
// hand-transcribed in three places — the extension's bundled*Path()
// functions, paths.mjs's installed*Path() functions, and one syncOneFile
// call per file — and a module split that forgot one of the three broke
// scheduled runs with a "Cannot find module" only a real launchd/cron fire
// would surface (issue #60).
//
// Deriving the manifest by walking bin/ removes the chance to forget: any
// .mjs file dropped under bin/ (including bin/backends/) is part of the
// bundle automatically.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "./bin/paths.mjs";

export function binDir() {
  return join(dirname(fileURLToPath(import.meta.url)), "bin");
}

// Every .mjs file under bin/, as paths relative to bin/ (e.g. "pi-tick.mjs",
// "backends/cron.mjs"). Sorted for determinism.
export function listBundleFiles(root = binDir()) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith(".mjs")) out.push(relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

// The runtime dependency the bin/ modules import by name.
export const ADAPTERS_PACKAGE = "@gscode1/agent-adapters";

// The installed CLI runs from the data dir, where no node_modules lies above
// it, so the package ships inside each version dir as
// node_modules/@gscode1/agent-adapters/ (package.json, needed for
// "type": "module", and dist/**/*.js). Returns [path in the version dir,
// absolute source path] pairs, sorted. Resolved from here, as bin/ resolves it.
export function listPackageFiles() {
  const entry = createRequire(import.meta.url).resolve(ADAPTERS_PACKAGE); // <root>/dist/index.js
  const root = dirname(dirname(entry));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (pkg.name !== ADAPTERS_PACKAGE) throw new Error(`${ADAPTERS_PACKAGE} not found at ${root}`);
  const dest = join("node_modules", ADAPTERS_PACKAGE);
  const out = [[join(dest, "package.json"), join(root, "package.json")]];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".js")) out.push([join(dest, relative(root, full)), full]);
    }
  };
  walk(join(root, "dist"));
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// Absolute path to a bundled (source-tree) file, given its bin/-relative path.
export function bundledPath(rel, root = binDir()) {
  return join(root, rel);
}

// Absolute path to where a bundled file is installed under the data dir,
// given its bin/-relative path. The code lives in a versioned directory that
// `<dataDir>/cli/current` points at (see install-bundle.mjs), mirroring bin/'s
// layout 1:1 (e.g. "backends/cron.mjs" is
// "<dataDir>/cli/current/backends/cron.mjs"). This path through the `current`
// link is for reading and tests; processes that load code resolve the link
// once via realpath (see pi-tick-shim.mjs).
export function installedPath(rel) {
  return join(dataDir(), "cli", "current", rel);
}
