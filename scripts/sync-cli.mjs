#!/usr/bin/env node
// scripts/sync-cli.mjs — install the bundled CLI into the data dir.
//
// `npm run sync` (or `node scripts/sync-cli.mjs [--force]`) is the dev-loop
// shortcut for getting edited files into the install location that the slash
// commands and launchd plist / crontab reference, without reinstalling the
// package or opening a pi session.
//
// It runs the same installer as the extension's session_start handler
// (extensions/tick/install-bundle.mjs): a new versioned release is written
// and `current` is switched atomically. An installed release with a HIGHER
// version than this checkout is not replaced; --force overrides that.
//
// Exit codes: 0 installed/up-to-date, 1 error, 2 refused (downgrade).

import { installBundle, currentLink } from "../extensions/tick/install-bundle.mjs";
import { stableCliPath } from "../extensions/tick/bin/paths.mjs";

const force = process.argv.slice(2).includes("--force");
const res = installBundle({ force });

if (!res.ok) {
  process.stderr.write(`sync-cli: ${res.reason}\n`);
  process.exit(1);
}
if (res.action === "refused") {
  process.stderr.write(`sync-cli: ${res.reason}\nsync-cli: re-run with --force to install this older bundle anyway\n`);
  process.exit(2);
}
const verb = res.action === "unchanged" ? "up-to-date" : "synced";
process.stdout.write(`sync-cli: ${verb} ${stableCliPath()} -> ${currentLink()} (${res.name})\n`);
if (res.pruned.length) process.stdout.write(`sync-cli: pruned ${res.pruned.join(", ")}\n`);
if (res.removedLegacy.length) process.stdout.write(`sync-cli: removed ${res.removedLegacy.length} old flat-layout file(s)\n`);
