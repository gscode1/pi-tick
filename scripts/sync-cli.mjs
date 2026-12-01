#!/usr/bin/env node
// scripts/sync-cli.mjs — install the bundled CLI at the stable path.
//
// `npm run sync` (or `node scripts/sync-cli.mjs`) is the dev-loop shortcut
// for getting edited files into the install location that the slash
// commands and launchd plist / crontab reference, without having to
// reinstall the package or open a pi session.
//
// In production, the extension's session_start handler does the same
// install. Both call the shared installer, extensions/tick/install-bundle.mjs.

import { installBundle } from "../extensions/tick/install-bundle.mjs";
import { stableCliPath } from "../extensions/tick/bin/paths.mjs";

const res = await installBundle();
if (!res.ok) {
  process.stderr.write(`sync-cli: ${res.reason}\n`);
  process.exit(1);
}
if (res.action === "skipped") {
  process.stdout.write(`sync-cli: skipped: ${res.reason}\n`);
} else {
  const verb = res.action === "installed" ? "synced" : "up-to-date";
  process.stdout.write(`sync-cli: ${verb} ${stableCliPath()} (${res.version})\n`);
}
