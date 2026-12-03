// test/schedule.test.ts — Schedule construction, validation, normalization, and next-fire math tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlags } from "../extensions/tick/bin/argv.mjs";
import {
  validateKind,
  validateTime,
  validateDays,
  validateInterval,
  buildSchedule,
  resolveScheduleFields,
  nextFireAt,
  validateOnceAt,
  WEEKDAY_TO_INT,
} from "../extensions/tick/bin/schedule.mjs";

test("validateTime accepts HH:MM and rejects bad values", () => {
  validateTime("00:00");
  validateTime("23:59");
  assert.throws(() => validateTime("24:00"), /HH:MM/);
  assert.throws(() => validateTime("9:00"), /HH:MM/);
  assert.throws(() => validateTime("9:00am"), /HH:MM/);
});

test("validateKind accepts valid kinds and rejects invalid kind", () => {
  validateKind("interval");
  validateKind("daily");
  validateKind("weekly");
  validateKind("once");
  assert.throws(() => validateKind("monthly"), /invalid --kind/);
});

test("validateDays accepts valid day names and rejects invalid days", () => {
  validateDays(["monday", "tue", "FRIDAY"]);
  assert.throws(() => validateDays([]), /non-empty/);
  assert.throws(() => validateDays(["fooday"]), /invalid --day/);
});

test("validateInterval rejects exponent, hex, padded and oversized values (#91)", () => {
  for (const bad of ["1e20", "0x5", " 5 ", "5.0", "-1"]) {
    assert.throws(() => validateInterval(bad as any, 0), /--minutes must be a non-negative integer/, bad);
    assert.throws(() => validateInterval(0, bad as any), /--seconds must be a non-negative integer/, bad);
  }
  assert.throws(() => validateInterval(1, 0, "1e3" as any, 0), /--offset-minutes/);
  assert.throws(() => validateInterval(40000000, 0), /interval too long/);
  assert.throws(() => validateInterval(0, 2147483648), /interval too long/);
  assert.equal(validateInterval("5" as any, "30" as any).minutes, 5);
  assert.equal(validateInterval(0, 2147483647).seconds, 2147483647);
});

test("validateInterval enforces minimum 5 seconds", () => {
  assert.throws(() => validateInterval(0, 0), /requires/);
  assert.throws(() => validateInterval(0, 4), /too short/);
  const v = validateInterval(0, 5);
  assert.deepEqual(v, { minutes: 0, seconds: 5, offset: { minutes: 0, seconds: 0 } });
  const v2 = validateInterval(10, 30);
  assert.deepEqual(v2, { minutes: 10, seconds: 30, offset: { minutes: 0, seconds: 0 } });
});

test("validateInterval accepts offset fields and returns them on the value", () => {
  const v = validateInterval(30, 0, 15, 0);
  assert.deepEqual(v, { minutes: 30, seconds: 0, offset: { minutes: 15, seconds: 0 } });
  const v0 = validateInterval(2, 0, 0, 0);
  assert.deepEqual(v0, { minutes: 2, seconds: 0, offset: { minutes: 0, seconds: 0 } });
  // Bare flag (parseFlags returns `true`) is rejected with a clear message.
  assert.throws(() => validateInterval(2, 0, true as any, 0), /--offset-minutes requires a value/);
  assert.throws(() => validateInterval(2, 0, 0, true as any), /--offset-seconds requires a value/);
});

test("validateInterval rejects negative or non-integer offset", () => {
  assert.throws(() => validateInterval(2, 0, -1, 0), /--offset-minutes/);
  assert.throws(() => validateInterval(2, 0, 0, -1), /--offset-seconds/);
  assert.throws(() => validateInterval(2, 0, 1.5, 0), /--offset-minutes/);
  assert.throws(() => validateInterval(2, 0, 0, 1.5), /--offset-seconds/);
});

test("validateOnceAt accepts future minute timestamps and rejects invalid forms", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  assert.equal(validateOnceAt("2026-01-01T00:05:00Z", { now }), "2026-01-01T00:05:00.000Z");
  assert.throws(() => validateOnceAt("2026-01-01T00:00:30Z", { now }), /minute precision/);
  assert.throws(() => validateOnceAt("2026-01-01T00:00:00.123Z", { now }), /minute precision/);
  // The stored (normalized) form must re-validate, since `enable` re-checks it.
  const stored = validateOnceAt("2026-01-01T00:05:00Z", { now });
  assert.equal(validateOnceAt(stored, { now }), stored);
  assert.throws(() => validateOnceAt("2026-01-01T00:00:00Z", { now }), /future/);
  assert.throws(() => validateOnceAt("2026-02-30T00:05:00Z", { now }), /valid ISO/);
  assert.throws(() => validateOnceAt("2026-01-01T00:05:00", { now }), /absolute ISO/);
});

test("buildSchedule for once normalizes the timestamp", () => {
  assert.deepEqual(buildSchedule("once", { at: "2099-01-01T01:05:00+01:00" }), {
    kind: "once",
    value: { at: "2099-01-01T00:05:00.000Z" },
  });
});

test("buildSchedule for daily returns { kind, value: { time } }", () => {
  assert.deepEqual(buildSchedule("daily", { time: "09:00" }), {
    kind: "daily",
    value: { time: "09:00" },
  });
});

test("buildSchedule for weekly normalizes days to lowercase", () => {
  const s = buildSchedule("weekly", { days: "MON,Wed", time: "17:00" });
  assert.equal(s.kind, "weekly");
  assert.deepEqual(s.value, { days: ["mon", "wed"], time: "17:00" });
});

test("buildSchedule for interval validates total ≥ 5s", () => {
  assert.throws(() => buildSchedule("interval", { minutes: 0, seconds: 4 }), /too short/);
  const s = buildSchedule("interval", { minutes: 1, seconds: 0 });
  assert.equal(s.kind, "interval");
  assert.deepEqual(s.value, { minutes: 1, seconds: 0, offset: { minutes: 0, seconds: 0 } });
});

test("buildSchedule interval passes offset through to validateInterval", () => {
  const s = buildSchedule("interval", {
    minutes: 30,
    seconds: 0,
    "offset-minutes": 15,
    "offset-seconds": 0,
  });
  assert.equal(s.kind, "interval");
  assert.deepEqual(s.value, { minutes: 30, seconds: 0, offset: { minutes: 15, seconds: 0 } });
});

test("buildSchedule rejects unknown kind", () => {
  assert.throws(() => buildSchedule("monthly", {}), /--kind/);
});

test("parseFlags: bare --offset-minutes yields boolean true and build rejects it", () => {
  const bare = parseFlags(["--offset-minutes"]);
  assert.equal(bare["offset-minutes"], true);
  const absent = parseFlags(["--minutes", "5"]);
  assert.equal(absent["offset-minutes"], undefined);
  assert.throws(
    () => buildSchedule("interval", { minutes: 5, seconds: 0, "offset-minutes": true }),
    /--offset-minutes requires a value/,
  );
  const sAbsent = buildSchedule("interval", { minutes: 5, seconds: 0 });
  assert.deepEqual(sAbsent.value.offset, { minutes: 0, seconds: 0 });
});

test("WEEKDAY_TO_INT matches Apple launchd.plist (Sunday=0..Saturday=6)", () => {
  assert.equal(WEEKDAY_TO_INT.sunday, 0);
  assert.equal(WEEKDAY_TO_INT.monday, 1);
  assert.equal(WEEKDAY_TO_INT.tuesday, 2);
  assert.equal(WEEKDAY_TO_INT.wednesday, 3);
  assert.equal(WEEKDAY_TO_INT.thursday, 4);
  assert.equal(WEEKDAY_TO_INT.friday, 5);
  assert.equal(WEEKDAY_TO_INT.saturday, 6);
});

test("resolveScheduleFields normalizes interval, daily, and weekly schedules", () => {
  const interval = resolveScheduleFields({
    kind: "interval",
    value: { minutes: 5, seconds: 30, offset: { minutes: 1, seconds: 15 } },
  });
  assert.deepEqual(interval, {
    kind: "interval",
    hour: null,
    minute: null,
    totalSeconds: 330,
    offsetSeconds: 75,
    weekdays: null,
  });

  // Old interval shape without offset key (pre-issue-23 catalog entries)
  const oldInterval = resolveScheduleFields({
    kind: "interval",
    value: { minutes: 5, seconds: 0 },
  });
  assert.deepEqual(oldInterval, {
    kind: "interval",
    hour: null,
    minute: null,
    totalSeconds: 300,
    offsetSeconds: 0,
    weekdays: null,
  });

  const daily = resolveScheduleFields({
    kind: "daily",
    value: { time: "14:30" },
  });
  assert.deepEqual(daily, {
    kind: "daily",
    hour: 14,
    minute: 30,
    totalSeconds: null,
    offsetSeconds: 0,
    weekdays: null,
  });

  const once = resolveScheduleFields({
    kind: "once",
    value: { at: "2026-07-22T15:30:00.000Z" },
  });
  const localOnce = new Date("2026-07-22T15:30:00.000Z");
  assert.deepEqual(once, {
    kind: "once",
    year: localOnce.getFullYear(),
    month: localOnce.getMonth() + 1,
    day: localOnce.getDate(),
    hour: localOnce.getHours(),
    minute: localOnce.getMinutes(),
    totalSeconds: null,
    offsetSeconds: 0,
    weekdays: null,
  });

  const weekly = resolveScheduleFields({
    kind: "weekly",
    value: { days: ["friday", "monday"], time: "08:15" },
  });
  assert.deepEqual(weekly, {
    kind: "weekly",
    hour: 8,
    minute: 15,
    totalSeconds: null,
    offsetSeconds: 0,
    weekdays: [1, 5],
  });
});

test("nextFireAt computes expected timestamps for all kinds including old interval shapes", () => {
  const now = new Date("2026-07-22T10:00:00.000Z");

  // Interval
  const nextInterval = nextFireAt({ kind: "interval", value: { minutes: 10, seconds: 0 } }, now);
  assert.equal(nextInterval, "2026-07-22T10:10:00.000Z");

  // Old interval shape without offset key
  const nextOldInterval = nextFireAt({ kind: "interval", value: { minutes: 5, seconds: 0 } }, now);
  assert.equal(nextOldInterval, "2026-07-22T10:05:00.000Z");

  // Daily (later today)
  const nextDailyLater = nextFireAt({ kind: "daily", value: { time: "15:00" } }, now);
  const dDaily = new Date(nextDailyLater);
  assert.equal(dDaily.getHours(), 15);
  assert.equal(dDaily.getMinutes(), 0);

  const nextOnce = nextFireAt({ kind: "once", value: { at: "2026-07-23T15:30:00.000Z" } }, now);
  assert.equal(nextOnce, "2026-07-23T15:30:00.000Z");

  // Weekly
  const nextWeekly = nextFireAt({ kind: "weekly", value: { days: ["wednesday"], time: "12:00" } }, now);
  const dWeekly = new Date(nextWeekly);
  assert.equal(dWeekly.getHours(), 12);
  assert.equal(dWeekly.getMinutes(), 0);
});

// ─── DST gap / prototype-key regressions ─────────────────────────────────
function withTzSync<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
}

test("nextFireAt daily 02:30 across a spring-forward gap does not leak 03:30 to later days", async () => {
  const { previousFireAt } = await import("../extensions/tick/bin/schedule.mjs");
  withTzSync("America/New_York", () => {
    const daily = { kind: "daily", value: { time: "02:30" } };
    // 2026-03-08 04:22 EDT; 02:30 does not exist today, so next is 03-09 02:30 EDT = 06:30Z.
    assert.equal(nextFireAt(daily, new Date("2026-03-08T08:22:00Z")), "2026-03-09T06:30:00.000Z");
    // 2026-03-08 03:10 EDT; previous real 02:30 is 03-07 02:30 EST = 07:30Z.
    assert.equal(previousFireAt(daily, new Date("2026-03-08T07:10:00Z")).at, "2026-03-07T07:30:00.000Z");
    const weekly = { kind: "weekly", value: { days: ["monday"], time: "02:30" } };
    assert.equal(nextFireAt(weekly, new Date("2026-03-08T08:22:00Z")), "2026-03-09T06:30:00.000Z");
  });
});

test("calendar-form next/previous fire step through the repeated DST hour", async () => {
  const { previousFireAt } = await import("../extensions/tick/bin/schedule.mjs");
  withTzSync("America/New_York", () => {
    const hourly = { kind: "interval", value: { minutes: 60, seconds: 0, offset: { minutes: 30, seconds: 0 } } };
    // 01:40 EDT on 2026-11-01 (05:40Z): next :30 is the second 01:30, in EST (06:30Z), not a past instant.
    assert.equal(nextFireAt(hourly, new Date("2026-11-01T05:40:00Z")), "2026-11-01T06:30:00.000Z");
    // 01:40 EST (06:40Z): previous :30 is 01:30 EST (06:30Z), not an hour earlier.
    assert.equal(previousFireAt(hourly, new Date("2026-11-01T06:40:00Z")).at, "2026-11-01T06:30:00.000Z");
  });
});

test("validateOnceAt rejects the second occurrence of a repeated DST hour only", () => {
  withTzSync("America/New_York", () => {
    const now = new Date("2026-10-01T00:00:00Z");
    // 01:30 EDT (first) is fine; 01:30 EST (second) would be matched an hour early.
    assert.equal(validateOnceAt("2026-11-01T05:30:00Z", { now }), "2026-11-01T05:30:00.000Z");
    assert.throws(() => validateOnceAt("2026-11-01T06:30:00Z", { now }), /happens twice/);
    assert.equal(validateOnceAt("2026-11-01T07:30:00Z", { now }), "2026-11-01T07:30:00.000Z");
  });
});

test("validateDays rejects prototype keys", () => {
  assert.throws(() => validateDays(["constructor"]), /invalid --day/);
  assert.throws(() => validateDays(["__proto__"]), /invalid --day/);
});
