// test/cron-schedule.test.ts — the `cron` schedule kind: 5-field expression
// parsing/validation, launchd StartCalendarInterval expansion (including the
// Vixie DOM/DOW OR/AND semantics and the entry cap), cron-backend passthrough,
// next/previous-fire math (including DST transitions), doctor/retries/tool
// integration, and the CLI path.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, copyFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import {
  parseCronExpr,
  cronCalendarDicts,
  nextCronFire,
  prevCronFire,
  MAX_CRON_CALENDAR_ENTRIES,
} from "../extensions/tick/bin/cron-expr.mjs";
import {
  buildSchedule,
  validateCron,
  nextFireAt,
  previousFireAt,
  validateKind,
} from "../extensions/tick/bin/schedule.mjs";
import { renderPlist, launchdBackend } from "../extensions/tick/bin/backends/launchd.mjs";
import { buildCronLine, cronBackend } from "../extensions/tick/bin/backends/cron.mjs";
import { cmdAdd, createTick, scheduleOptsFromScheduleValue } from "../extensions/tick/bin/commands/add.mjs";
import { cmdList } from "../extensions/tick/bin/commands/list.mjs";
import { diagnoseJob } from "../extensions/tick/bin/commands/doctor.mjs";
import { retryPolicy } from "../extensions/tick/bin/retry.mjs";
import { formatSchedule } from "../extensions/tick/bin/display.mjs";
import { withTempDir, setupEnv, withEnv, teardownEnv, writeStub } from "./_helpers.ts";

const POPTS = { nodePath: "/n", cliPath: "/c", logsDir: () => "/l" };
const cronJob = (expr: string) => ({ id: "cj", cwd: "/tmp", schedule: { kind: "cron", value: { expr } } });

function withBackend<T>(backend: string, fn: () => T): T {
  const prev = process.env.PI_TICK_BACKEND;
  process.env.PI_TICK_BACKEND = backend;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.PI_TICK_BACKEND; else process.env.PI_TICK_BACKEND = prev;
  }
}

function withTz<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
}

// ─── Parsing and validation ──────────────────────────────────────────────

test("parseCronExpr parses the supported grammar", () => {
  const p = parseCronExpr("0 8-22 * * 1-5");
  assert.deepEqual(p.minutes, [0]);
  assert.deepEqual(p.hours, [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
  assert.deepEqual(p.dows, [1, 2, 3, 4, 5]);
  assert.equal(p.domStar, true);
  assert.equal(p.dowStar, false);
  assert.equal(p.domsFull, true);
  assert.equal(p.monthsFull, true);

  assert.deepEqual(parseCronExpr("0 */3 * * *").hours, [0, 3, 6, 9, 12, 15, 18, 21]);
  assert.deepEqual(parseCronExpr("0 */3 * * 1-5").dows, [1, 2, 3, 4, 5]);
  const t = parseCronExpr("30 9,14 * * 1,3,5");
  assert.deepEqual(t.minutes, [30]);
  assert.deepEqual(t.hours, [9, 14]);
  assert.deepEqual(t.dows, [1, 3, 5]);
  assert.deepEqual(parseCronExpr("0 10,14,17 * * 1-5").hours, [10, 14, 17]);
  assert.deepEqual(parseCronExpr("30 9 * * 1-5").minutes, [30]);
  // a-b/n steps and lists of mixed items
  assert.deepEqual(parseCronExpr("0-30/10 * * * *").minutes, [0, 10, 20, 30]);
  assert.deepEqual(parseCronExpr("5,10-12,40-50/5 * * * *").minutes, [5, 10, 11, 12, 40, 45, 50]);
  // A step at the field max keeps only the start (standard cron).
  assert.deepEqual(parseCronExpr("*/59 * * * *").minutes, [0, 59]);
  assert.deepEqual(parseCronExpr("2-59/59 * * * *").minutes, [2]);
  // Whitespace is normalized to single spaces.
  assert.equal(parseCronExpr("  0   8-22 *  *  1-5 ").expr, "0 8-22 * * 1-5");
});

test("parseCronExpr: weekday 0 and 7 both mean Sunday and deduplicate", () => {
  assert.deepEqual(parseCronExpr("0 9 * * 7").dows, [0]);
  assert.deepEqual(parseCronExpr("0 9 * * 0,7").dows, [0]);
  assert.deepEqual(parseCronExpr("0 9 * * 5-7").dows, [0, 5, 6]);
  assert.deepEqual(parseCronExpr("0 9 * * */1").dows, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(parseCronExpr("0 9 * * 0-7").dowsFull, true);
});

test("parseCronExpr rejects invalid expressions", () => {
  const bad: Array<[string, RegExp]> = [
    ["", /non-empty/],
    ["* * * *", /expected 5 fields/],
    ["* * * * * *", /expected 5 fields/],
    ["60 * * * *", /minute .*out of range 0-59/],
    ["* 24 * * *", /hour .*out of range 0-23/],
    ["* * 0 * *", /day-of-month .*out of range 1-31/],
    ["* * 32 * *", /day-of-month .*out of range 1-31/],
    ["* * * 0 *", /month .*out of range 1-12/],
    ["* * * 13 *", /month .*out of range 1-12/],
    ["* * * * 8", /day-of-week .*out of range 0-7/],
    ["5-1 * * * *", /reversed/],
    ["*/0 * * * *", /step must be 1-59/],
    ["*/60 * * * *", /step must be 1-59/],
    ["0 */24 * * *", /step must be 1-23/],
    ["0 0 * * */8", /step must be 1-7/],
    ["005 * * * *", /bad minute item/],
    ["*/100 * * * *", /bad minute item/],
    ["1/2 * * * *", /needs a range/],
    ["1,,2 * * * *", /bad minute item/],
    ["1, * * * *", /bad minute item/],
    ["MON * * * *", /bad minute item/],
    ["0 9 * * MON-FRI", /bad day-of-week item/],
    ["1-2-3 * * * *", /bad minute item/],
    ["*/-1 * * * *", /bad minute item/],
    ["* * * * 1-5/0", /step must be 1-7/],
  ];
  for (const [expr, re] of bad) {
    assert.throws(() => parseCronExpr(expr), re, expr);
  }
  assert.throws(() => parseCronExpr(undefined as any), /non-empty/);
  assert.throws(() => parseCronExpr(42 as any), /non-empty/);
});

test("validateKind accepts cron; buildSchedule stores the normalized expression", () => {
  validateKind("cron");
  withBackend("launchd", () => {
    assert.deepEqual(buildSchedule("cron", { cron: " 0   8-22 * * 1-5 " }), {
      kind: "cron",
      value: { expr: "0 8-22 * * 1-5" },
    });
  });
});

test("validateCron rejects bare/missing values and never-firing expressions", () => {
  assert.throws(() => validateCron(true as any), /--cron requires a value/);
  assert.throws(() => validateCron(undefined), /--kind cron requires --cron/);
  assert.throws(() => validateCron("0 0 31 2 *"), /never fires/);
  assert.throws(() => validateCron("0 0 30 2 *"), /never fires/);
  assert.throws(() => validateCron("0 0 31 4 *"), /never fires/);
  // Feb 29 does fire (next in 2028) and must be accepted, including rare
  // 28-year leap-day weekday intersections on the cron backend.
  assert.equal(validateCron("0 0 29 2 *"), "0 0 29 2 *");
  withBackend("cron", () => {
    assert.equal(validateCron("0 0 29 2 */7"), "0 0 29 2 */7");
  });
});

// ─── launchd calendar expansion ──────────────────────────────────────────

test("cronCalendarDicts: 0 8-22 * * 1-5 expands to exactly 75 weekday hourly dicts", () => {
  const { dicts, error } = cronCalendarDicts(parseCronExpr("0 8-22 * * 1-5"));
  assert.equal(error, undefined);
  assert.equal(dicts!.length, 75);
  const expected = new Set<string>();
  for (let wd = 1; wd <= 5; wd++) for (let h = 8; h <= 22; h++) expected.add(`${wd}:${h}`);
  const seen = new Set<string>();
  for (const d of dicts!) {
    assert.deepEqual(Object.keys(d).sort(), ["Hour", "Minute", "Weekday"]);
    assert.equal(d.Minute, 0);
    const key = `${d.Weekday}:${d.Hour}`;
    assert.ok(!seen.has(key), `duplicate dict ${key}`);
    seen.add(key);
  }
  assert.deepEqual(seen, expected);
});

test("cronCalendarDicts: hour steps, lists, and Sunday dedup", () => {
  const every3 = cronCalendarDicts(parseCronExpr("0 */3 * * *")).dicts!;
  assert.deepEqual(every3, [0, 3, 6, 9, 12, 15, 18, 21].map((h) => ({ Hour: h, Minute: 0 })));
  assert.equal(cronCalendarDicts(parseCronExpr("0 */3 * * 1-5")).dicts!.length, 40);
  assert.equal(cronCalendarDicts(parseCronExpr("30 9,14 * * 1,3,5")).dicts!.length, 6);
  // 0 and 7 are the same Sunday: one dict, not two.
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 9 * * 0,7")).dicts, [{ Weekday: 0, Hour: 9, Minute: 0 }]);
  // Month + day enumeration; full-range fields are omitted as wildcards.
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 0 1 1,6 *")).dicts, [
    { Month: 1, Day: 1, Hour: 0, Minute: 0 },
    { Month: 6, Day: 1, Hour: 0, Minute: 0 },
  ]);
  // Every minute: a single empty dict (launchd wildcard).
  assert.deepEqual(cronCalendarDicts(parseCronExpr("* * * * *")).dicts, [{}]);
});

test("cronCalendarDicts: DOM/DOW OR semantics (both restricted) split into two dict groups", () => {
  // Standard cron: fires on the 13th OR on Friday — never AND.
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 9 13 * 5")).dicts, [
    { Day: 13, Hour: 9, Minute: 0 },
    { Weekday: 5, Hour: 9, Minute: 0 },
  ]);
  // A full day-of-month set collapses the OR to every day.
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 9 1-31 * 5")).dicts, [{ Hour: 9, Minute: 0 }]);
  // A non-star step range (1-31/2) IS restricted: OR with Friday.
  const orStep = cronCalendarDicts(parseCronExpr("0 9 1-31/2 * 5")).dicts!;
  assert.equal(orStep.length, 17);
  assert.deepEqual(orStep[0], { Day: 1, Hour: 9, Minute: 0 });
  assert.deepEqual(orStep[16], { Weekday: 5, Hour: 9, Minute: 0 });
});

test("cronCalendarDicts: launchd rejects */n day-step intersections (launchd ORs Day and Weekday) while keeping single-axis */n", () => {
  // launchd.plist(5) always ORs Day and Weekday, even inside a single dict,
  // whereas Vixie cron ANDs `0 9 */2 * 5` (odd-numbered Fridays only).
  // Reject on launchd rather than mis-firing on every odd day and every Friday.
  assert.match(
    cronCalendarDicts(parseCronExpr("0 9 */2 * 5")).error!,
    /StartCalendarInterval ORs Day and Weekday/,
  );
  assert.match(
    cronCalendarDicts(parseCronExpr("0 9 13 * */2")).error!,
    /StartCalendarInterval ORs Day and Weekday/,
  );
  assert.match(
    cronCalendarDicts(parseCronExpr("0 9 */2 * */2")).error!,
    /StartCalendarInterval ORs Day and Weekday/,
  );
  withBackend("launchd", () => {
    assert.throws(() => buildSchedule("cron", { cron: "0 9 */2 * 5" }), /StartCalendarInterval ORs Day and Weekday/);
  });
  // Single-axis `*/n` (the other day field is full) needs only one day key and works on launchd.
  assert.deepEqual(
    cronCalendarDicts(parseCronExpr("0 10 */10 * *")).dicts,
    [1, 11, 21, 31].map((d) => ({ Day: d, Hour: 10, Minute: 0 })),
  );
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 9 */1 * 5")).dicts, [{ Weekday: 5, Hour: 9, Minute: 0 }]);
  assert.deepEqual(cronCalendarDicts(parseCronExpr("0 9 13 * *")).dicts, [{ Day: 13, Hour: 9, Minute: 0 }]);
});

test("cronCalendarDicts: entry cap protects launchd from cartesian explosion", () => {
  assert.equal(MAX_CRON_CALENDAR_ENTRIES, 1024);
  // Full ranges (0-59, 0-23) render as wildcards and stay cheap; genuinely
  // wide non-full sets are what the cap rejects. 59 minutes x 23 hours.
  const wide = cronCalendarDicts(parseCronExpr("0-58 0-22 * * *"));
  assert.match(wide.error!, /expands to 1357 launchd calendar entries \(max 1024\)/);
  assert.match(cronCalendarDicts(parseCronExpr("0-58 8-22 * * 1-5")).error!, /expands to 4425/);
  // 12 x 15 x 5 = 900 stays under the cap.
  assert.equal(cronCalendarDicts(parseCronExpr("*/5 8-22 * * 1-5")).dicts!.length, 900);
  // Every minute is one empty dict, not 60 x 24 entries.
  assert.equal(cronCalendarDicts(parseCronExpr("0-59 0-23 * * *")).dicts!.length, 1);
});

test("launchd scheduleError and renderPlist enforce the cap and render cron dicts", () => {
  withBackend("launchd", () => {
    assert.equal(launchdBackend.scheduleError(cronJob("0 8-22 * * 1-5").schedule), null);
    assert.match(launchdBackend.scheduleError(cronJob("0-58 0-22 * * *").schedule)!, /max 1024/);
    assert.match(launchdBackend.scheduleError(cronJob("not a cron").schedule)!, /expected 5 fields/);
    assert.throws(() => renderPlist(cronJob("0-58 0-22 * * *"), POPTS), /max 1024/);
    // buildSchedule rejects the wide expression at add time on launchd.
    assert.throws(() => buildSchedule("cron", { cron: "0-58 0-22 * * *" }), /max 1024/);
  });
  const plist = renderPlist(cronJob("0 8-22 * * 1-5"), POPTS);
  assert.ok(plist.includes("<key>StartCalendarInterval</key>"));
  assert.ok(!plist.includes("<key>StartInterval</key>"));
  const scheduleBody = plist.split("<key>StartCalendarInterval</key>")[1];
  const dicts = [...scheduleBody.matchAll(/<dict>/g)].length;
  assert.equal(dicts, 75);
  // Every-minute renders one empty dict, still valid plist shape.
  const everyMinute = renderPlist(cronJob("* * * * *"), POPTS);
  assert.match(everyMinute, /<key>StartCalendarInterval<\/key>\s*<array>\s*<dict\/>\s*<\/array>/);
});

// ─── cron backend passthrough ────────────────────────────────────────────

test("buildCronLine passes the validated expression through unchanged", () => {
  const out = buildCronLine(cronJob("0 8-22 * * 1-5"), POPTS);
  assert.ok(!out.error, out.error);
  assert.match(out.line!, /^0 8-22 \* \* 1-5 (?:\. '[^']+' && )?'\/n' '\/c' run 'cj'/);
  // `*/n` must NOT be expanded to a list: dropping the star flag would flip
  // Vixie cron's DOM/DOW day matching from AND to OR on the cron backend.
  const star = buildCronLine(cronJob("0 9 */2 * 5"), POPTS);
  assert.match(star.line!, /^0 9 \*\/2 \* 5 /);
  // Weekday 7 is valid cron (Sunday) and passes through.
  assert.match(buildCronLine(cronJob("0 9 * * 7"), POPTS).line!, /^0 9 \* \* 7 /);
  assert.match(buildCronLine(cronJob("bogus"), POPTS).error!, /expected 5 fields/);
});

test("cron backend scheduleError: syntax only, no expansion cap", () => {
  assert.equal(cronBackend.scheduleError!(cronJob("0 8-22 * * 1-5").schedule), null);
  assert.match(cronBackend.scheduleError!(cronJob("61 * * * *").schedule)!, /out of range/);
  // One crontab line regardless of width — the cap is launchd-only.
  assert.equal(cronBackend.scheduleError!(cronJob("0-58 0-22 * * *").schedule), null);
  withBackend("cron", () => {
    assert.deepEqual(buildSchedule("cron", { cron: "0-58 0-22 * * *" }), {
      kind: "cron",
      value: { expr: "0-58 0-22 * * *" },
    });
  });
});

// ─── next / previous fire ────────────────────────────────────────────────

const cronSched = (expr: string) => ({ kind: "cron", value: { expr } });

test("nextFireAt: weekday hourly window (UTC)", () => {
  withTz("UTC", () => {
    const s = cronSched("0 8-22 * * 1-5");
    // Thu 2026-11-26 07:59:30 -> 08:00 same day.
    assert.equal(nextFireAt(s, new Date("2026-11-26T07:59:30Z")), "2026-11-26T08:00:00.000Z");
    // Exactly on a fire -> the next one (strictly after now).
    assert.equal(nextFireAt(s, new Date("2026-11-26T08:00:00Z")), "2026-11-26T09:00:00.000Z");
    // Thu 22:00 is the last fire of the day -> Fri 08:00.
    assert.equal(nextFireAt(s, new Date("2026-11-26T22:00:00Z")), "2026-11-27T08:00:00.000Z");
    // Fri 22:30 -> skips the weekend -> Mon 2026-11-30 08:00.
    assert.equal(nextFireAt(s, new Date("2026-11-27T22:30:00Z")), "2026-11-30T08:00:00.000Z");
    assert.equal(nextFireAt(s, new Date("2026-11-28T12:00:00Z")), "2026-11-30T08:00:00.000Z");
  });
});

test("nextFireAt: steps, lists, OR days, and Feb 29 (UTC)", () => {
  withTz("UTC", () => {
    assert.equal(nextFireAt(cronSched("0 */3 * * *"), new Date("2026-03-10T10:20:30Z")), "2026-03-10T12:00:00.000Z");
    // Tue 10:00 -> Wed 09:30 (mon,wed,fri at 09:30/14:30).
    assert.equal(nextFireAt(cronSched("30 9,14 * * 1,3,5"), new Date("2026-03-10T10:00:00Z")), "2026-03-11T09:30:00.000Z");
    // OR: the 13th OR Friday. Sat 2026-11-14 -> Fri 2026-11-20 (before Dec 13).
    assert.equal(nextFireAt(cronSched("0 9 13 * 5"), new Date("2026-11-14T00:00:00Z")), "2026-11-20T09:00:00.000Z");
    // Thu 2026-12-10 -> Fri 2026-12-11 (before Sun 2026-12-13).
    assert.equal(nextFireAt(cronSched("0 9 13 * 5"), new Date("2026-12-10T00:00:00Z")), "2026-12-11T09:00:00.000Z");
    // Feb 29: next occurrence from 2026 is 2028.
    assert.equal(nextFireAt(cronSched("0 0 29 2 *"), new Date("2026-11-26T10:00:00Z")), "2028-02-29T00:00:00.000Z");
  });
});

test("next/previousFireAt: */n day star ANDs the bitmaps like Vixie cron (UTC)", () => {
  withTz("UTC", () => {
    const s = cronSched("0 9 */2 * 5");
    // Fridays in Nov 2026: 6, 13, 20, 27. Odd-numbered: 13, 27.
    // From Sat 2026-11-14 the next odd Friday is the 27th (20 is even).
    assert.equal(nextFireAt(s, new Date("2026-11-14T00:00:00Z")), "2026-11-27T09:00:00.000Z");
    // From Fri 2026-11-13 after the fire: skip even Friday 20 -> 27th.
    assert.equal(nextFireAt(s, new Date("2026-11-13T09:00:00Z")), "2026-11-27T09:00:00.000Z");
    // Previous fire from Mon 2026-11-30: Fri 27 (odd); from Sat 2026-11-21:
    // Fri 13 (20 is even).
    assert.equal(previousFireAt(s, new Date("2026-11-30T07:00:00Z")).at, "2026-11-27T09:00:00.000Z");
    assert.equal(previousFireAt(s, new Date("2026-11-21T00:00:00Z")).at, "2026-11-13T09:00:00.000Z");
    // Symmetric DOW step: the 13th AND Sun/Tue/Thu/Sat {0,2,4,6}.
    // 2026-12-13 is a Sunday -> matches; 2026-11-13 is a Friday -> skipped.
    assert.equal(nextFireAt(cronSched("0 9 13 * */2"), new Date("2026-11-14T00:00:00Z")), "2026-12-13T09:00:00.000Z");
    // Plain `*` (full bitmap) still degenerates to the other field alone.
    assert.equal(nextFireAt(cronSched("0 9 */1 * 5"), new Date("2026-11-14T00:00:00Z")), "2026-11-20T09:00:00.000Z");
  });
});

test("nextFireAt: wall-clock matching in Asia/Shanghai", () => {
  withTz("Asia/Shanghai", () => {
    const s = cronSched("0 8-22 * * 1-5");
    // 2026-11-27T14:30Z = Fri 22:30 local -> Mon 08:00 local = 2026-11-30T00:00Z.
    assert.equal(nextFireAt(s, new Date("2026-11-27T14:30:00Z")), "2026-11-30T00:00:00.000Z");
    // 2026-11-26T00:30Z = Thu 08:30 local -> 09:00 local = 01:00Z.
    assert.equal(nextFireAt(s, new Date("2026-11-26T00:30:00Z")), "2026-11-26T01:00:00.000Z");
  });
});

test("next/previousFireAt: DST spring-forward gap and fall-back repeated hour (America/New_York)", () => {
  withTz("America/New_York", () => {
    const gap = cronSched("30 2 * * *");
    // 2026-03-08 clocks jump 02:00 -> 03:00 EDT (07:00Z); 02:30 does not exist today.
    // At 03:10 EDT (07:10Z), next real 02:30 is 2026-03-09 02:30 EDT (06:30Z), never 03:30 EDT today.
    assert.equal(nextFireAt(gap, new Date("2026-03-08T07:10:00Z")), "2026-03-09T06:30:00.000Z");
    // And previous real 02:30 is 2026-03-07 02:30 EST (07:30Z).
    assert.equal(previousFireAt(gap, new Date("2026-03-08T07:10:00Z")).at, "2026-03-07T07:30:00.000Z");

    const halfHourly = cronSched("*/30 * * * *");
    // 2026-11-01 fall-back repeats 01:00-01:59 (05:00Z-05:59Z EDT, then 06:00Z-06:59Z EST).
    // At 01:15 EST (second occurrence, 06:15Z): next is 01:30 EST (06:30Z), never 05:30Z in the past.
    assert.equal(nextFireAt(halfHourly, new Date("2026-11-01T06:15:00Z")), "2026-11-01T06:30:00.000Z");
    // And previous is 01:00 EST (06:00Z), not 05:00Z an hour earlier.
    assert.equal(previousFireAt(halfHourly, new Date("2026-11-01T06:15:00Z")).at, "2026-11-01T06:00:00.000Z");
  });
});

test("previousFireAt: cron is calibrated and walks back over weekends", () => {
  withTz("UTC", () => {
    const s = cronSched("0 8-22 * * 1-5");
    // Mon 07:00 -> previous fire was Fri 22:00.
    const prev = previousFireAt(s, new Date("2026-11-30T07:00:00Z"));
    assert.equal(prev.calibrated, true);
    assert.equal(prev.at, "2026-11-27T22:00:00.000Z");
    // The current minute counts (at-or-before semantics, like other kinds).
    assert.equal(previousFireAt(s, new Date("2026-11-26T10:00:30Z")).at, "2026-11-26T10:00:00.000Z");
    assert.equal(previousFireAt(cronSched("0 */3 * * *"), new Date("2026-03-10T10:20:00Z")).at, "2026-03-10T09:00:00.000Z");
  });
});

test("next/previous fire agree with the parsed sets directly", () => {
  withTz("UTC", () => {
    const p = parseCronExpr("15,45 8-22 * * 1-5");
    const now = new Date("2026-11-27T22:45:00Z"); // Fri, last fire of the day
    assert.equal(nextCronFire(p, now)!.toISOString(), "2026-11-30T08:15:00.000Z");
    assert.equal(prevCronFire(p, now)!.toISOString(), "2026-11-27T22:45:00.000Z");
    // A never-firing expression has no next fire (rejected at add time).
    assert.equal(nextCronFire(parseCronExpr("0 0 31 2 *"), now), null);
  });
});

// ─── doctor + retries + tool intake ──────────────────────────────────────

test("doctor and retries support cron jobs (including malformed hand-edited exprs)", () => {
  assert.equal(retryPolicy({ retries: 3, schedule: cronSched("30 9 * * 1-5") }).retries, 3);
  withTz("UTC", () => {
    const stubBackend = {
      name: "launchd",
      status: () => ({ registered: true, loaded: true, fingerprint: "fp", paths: { nodePath: process.execPath, cliPath: new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname, cwd: "/tmp" } }),
    };
    const overdue = diagnoseJob({
      id: "cj",
      enabled: true,
      cwd: "/tmp",
      piPath: process.execPath,
      schedule: cronSched("0 9 * * 1-5"),
      registration: { backend: "launchd", fingerprint: "fp", registeredAt: "2026-11-26T08:00:00Z" },
      lastRun: null,
    }, { backend: stubBackend as any, now: new Date("2026-11-26T10:00:00Z"), running: false });
    assert.equal(overdue.status, "overdue");
    assert.ok(overdue.problems.some((p: { code: string; message: string }) => p.code === "overdue" && /2026-11-26T09:00:00\.000Z/.test(p.message)));

    // Malformed hand-edited expression must not trigger an uncalibrated "every 0s" overdue report.
    const corrupt = diagnoseJob({
      id: "bad",
      enabled: true,
      cwd: "/tmp",
      piPath: process.execPath,
      schedule: cronSched("not-valid"),
      registration: { backend: "launchd", fingerprint: "fp", registeredAt: "2026-11-26T08:00:00Z" },
      lastRun: null,
    }, { backend: stubBackend as any, now: new Date("2026-11-26T10:00:00Z"), running: false });
    assert.equal(corrupt.problems.some((p: { code: string }) => p.code === "overdue"), false);
  });
});

// ─── display + CLI + tick_create intake ──────────────────────────────────

test("formatSchedule renders cron expressions", () => {
  assert.equal(formatSchedule(cronSched("0 8-22 * * 1-5")), "cron 0 8-22 * * 1-5");
});

function seedStableCli(dir: string) {
  const cliPath = new URL("../extensions/tick/bin/pi-tick.mjs", import.meta.url).pathname;
  copyFileSync(cliPath, join(dir, "pi-tick.mjs"));
  chmodSync(join(dir, "pi-tick.mjs"), 0o755);
}

test("cmdAdd --kind cron --enabled (with --retries) and createTick (tick_create) schedule cron jobs", async () => {
  await withTempDir(async (dir) => {
    const plistDir = join(dir, "agents");
    const env = setupEnv({ dataDir: dir, plistDir });
    writeStub(env, "node", `echo fake`);
    writeStub(env, "pi", `echo fake-pi`);
    writeStub(env, "launchctl", `echo "launchctl $@" >> "$LOG"\nexit 0`, { log: "launchctl.log" });
    try {
      seedStableCli(dir);
      const sink = { write: () => true } as any;
      const code = await withEnv(env, () => cmdAdd([
        "cron-job", "--prompt", "do it", "--cwd", "/tmp",
        "--kind", "cron", "--cron", "0 8-22 * * 1-5", "--retries", "2", "--enabled",
      ], { stdout: sink, stderr: sink }));
      assert.equal(code, 0);
      const viaTool = await withEnv(env, () => createTick({
        jobId: "tool-cron",
        prompt: "from tool",
        cwd: "/tmp",
        scheduleKind: "cron",
        scheduleOpts: scheduleOptsFromScheduleValue("cron", { expr: "30 9 * * 1-5" }),
        enabled: false,
      }, { stdout: sink, stderr: sink }));
      assert.deepEqual(viaTool.schedule, { kind: "cron", value: { expr: "30 9 * * 1-5" } });

      const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
      const j = cat.jobs.find((x: { id: string }) => x.id === "cron-job");
      assert.equal(j.enabled, true);
      assert.equal(j.retries, 2);
      assert.deepEqual(j.schedule, { kind: "cron", value: { expr: "0 8-22 * * 1-5" } });
      const plist = readFileSync(join(plistDir, "dev.pi.tick.cron-job.plist"), "utf8");
      const scheduleBody = plist.split("<key>StartCalendarInterval</key>")[1];
      assert.equal([...scheduleBody.matchAll(/<dict>/g)].length, 75);
      // list shows the cron kind and expression.
      const out: string[] = [];
      const stdout = { write: (s: string) => { out.push(s); return true; } } as any;
      await withEnv(env, () => cmdList([], { stdout, stderr: sink }));
      assert.match(out.join(""), /cron-job\s+yes\s+\S+\s+cron\s+cron 0 8-22 \* \* 1-5/);
    } finally {
      teardownEnv(env);
    }
  });
});

test("cmdAdd: --cron alone implies --kind cron; mismatches and bad values fail cleanly", async () => {
  await withTempDir(async (dir) => {
    const env = setupEnv({ dataDir: dir, plistDir: join(dir, "agents") });
    const sink = { write: () => true } as any;
    try {
      seedStableCli(dir);
      await withEnv(env, async () => {
        // --cron without --kind creates a cron job (disabled).
        await cmdAdd(["implied", "--prompt", "p", "--cwd", "/tmp", "--cron", "30 9 * * 1-5"],
          { stdout: sink, stderr: sink });
        const cat = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
        assert.deepEqual(cat.jobs.find((x: { id: string }) => x.id === "implied").schedule,
          { kind: "cron", value: { expr: "30 9 * * 1-5" } });
        // --cron with a different kind is rejected.
        await assert.rejects(
          cmdAdd(["x1", "--prompt", "p", "--cwd", "/tmp", "--kind", "daily", "--time", "09:00", "--cron", "30 9 * * 1-5"]),
          /--cron requires --kind cron/,
        );
        // Mixing --cron with another schedule kind's value flag is rejected.
        await assert.rejects(
          cmdAdd(["x1b", "--prompt", "p", "--cwd", "/tmp", "--cron", "30 9 * * 1-5", "--time", "09:00"]),
          /--time cannot be combined with --kind cron/,
        );
        // Bare --cron is rejected.
        await assert.rejects(
          cmdAdd(["x2", "--prompt", "p", "--cwd", "/tmp", "--cron"]),
          /--cron requires a value/,
        );
        // --kind cron without --cron is rejected.
        await assert.rejects(
          cmdAdd(["x3", "--prompt", "p", "--cwd", "/tmp", "--kind", "cron"]),
          /--kind cron requires --cron/,
        );
        // Invalid expression stores nothing.
        await assert.rejects(
          cmdAdd(["x4", "--prompt", "p", "--cwd", "/tmp", "--cron", "0 0 31 2 *", "--enabled"]),
          /never fires/,
        );
        const after = JSON.parse(readFileSync(join(dir, "jobs.json"), "utf8"));
        assert.deepEqual(after.jobs.map((x: { id: string }) => x.id), ["implied"]);
        assert.ok(!existsSync(join(dir, "agents", "dev.pi.tick.x4.plist")));
      });
    } finally {
      teardownEnv(env);
    }
  });
});
