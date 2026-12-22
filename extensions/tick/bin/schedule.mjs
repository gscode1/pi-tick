// schedule.mjs — Schedule construction, validation, normalization, and next-fire math.

import { fail } from "./errors.mjs";
import { getMinIntervalSeconds, activeBackend } from "./backend-info.mjs";
import { parseCronExpr, nextCronFire, prevCronFire } from "./cron-expr.mjs";

export const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAY_SHORT = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export const WEEKDAY_TO_INT = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

export const KIND_INTERVAL = "interval";
export const KIND_DAILY = "daily";
export const KIND_WEEKLY = "weekly";
export const KIND_ONCE = "once";
export const KIND_CRON = "cron";
export const VALID_KINDS = [KIND_INTERVAL, KIND_DAILY, KIND_WEEKLY, KIND_ONCE, KIND_CRON];

// One-shot timestamps intentionally use minute precision. Both supported
// backends render calendar fields and cannot provide portable sub-minute
// scheduling semantics.
export const ONCE_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/;

export function validateOnceAt(at, { now = new Date() } = {}) {
  const match = typeof at === "string" && at.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):00(?:\.000)?(Z|([+-])(\d{2}):(\d{2}))$/);
  if (!match) {
    fail(`invalid --at '${String(at)}': must be an absolute ISO-8601 timestamp with minute precision (seconds must be 00)`, 2);
  }
  const [, ys, mos, ds, hs, mis, zone, sign, ohs, oms] = match;
  const year = Number(ys);
  const month = Number(mos);
  const day = Number(ds);
  const hour = Number(hs);
  const minute = Number(mis);
  const offsetMinutes = zone === "Z" ? 0 : Number(ohs) * 60 + Number(oms);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()
      || hour > 23 || minute > 59 || (zone !== "Z" && (Number(ohs) > 23 || Number(oms) > 59))) {
    fail(`invalid --at '${at}': must be a valid ISO-8601 timestamp`, 2);
  }
  const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute) - (sign === "-" ? -offsetMinutes : offsetMinutes) * 60_000);
  if (!Number.isFinite(parsed.getTime())) {
    fail(`invalid --at '${at}': must be a valid ISO-8601 timestamp`, 2);
  }
  if (parsed.getTime() <= now.getTime()) {
    fail(`invalid --at '${at}': timestamp must be in the future`, 2);
  }
  if (isRepeatedLocalTime(parsed)) {
    fail(`invalid --at '${at}': that local time happens twice (DST fall-back) and the scheduler would fire at the first occurrence; use the earlier instant`, 2);
  }
  return parsed.toISOString();
}

// True for the second occurrence of a repeated local hour. The backends match
// local Month/Day/Hour/Minute with no year or offset, so the first occurrence
// would fire an hour early and the runner would refuse it as "too early".
function isRepeatedLocalTime(d) {
  const key = (t) => new Date(t).toLocaleString("sv");
  for (let shift = 1800_000; shift <= 7200_000; shift += 1800_000) {
    if (key(d.getTime() - shift) === key(d)) return true;
  }
  return false;
}

export function validateKind(kind) {
  if (!VALID_KINDS.includes(kind)) {
    fail(`invalid --kind '${kind}': must be one of ${VALID_KINDS.join(", ")}`, 2);
  }
}

export function validateTime(time, flag = "--time") {
  if (typeof time !== "string" || !TIME_REGEX.test(time)) {
    fail(`invalid ${flag} '${time}': must match HH:MM in 24h format (${TIME_REGEX})`, 2);
  }
}

export function validateDays(days) {
  if (!Array.isArray(days) || days.length === 0) {
    fail(`--days must be a non-empty list (got '${String(days)}')`, 2);
  }
  for (const d of days) {
    const lower = String(d).toLowerCase();
    if (!Object.hasOwn(WEEKDAY_TO_INT, lower)) {
      fail(`invalid --day '${d}': must be one of ${WEEKDAYS.concat(WEEKDAY_SHORT).join(", ")}`, 2);
    }
  }
}

// launchd's StartInterval is an int32; a larger value renders an invalid plist.
const MAX_INTERVAL_SECONDS = 2147483647;

// Number() also accepts "1e20", "0x5" and " 5 "; only plain decimal digits are
// meant. `n` is the already-converted value.
function isPlainInteger(raw, n) {
  if (typeof raw === "string" && !/^\d+$/.test(raw)) return false;
  return Number.isSafeInteger(n) && n >= 0;
}

// Validate an interval schedule. Accepts an optional phase offset
// (offsetMinutes, offsetSeconds) that staggers the first fire by N
// minutes/seconds; cadence is unchanged. The offset is always returned
// on the value object so read sites can assume a uniform shape and old
// catalog entries (no offset key) are read defensively via `??`.
export function validateInterval(minutes, seconds, offsetMinutes, offsetSeconds) {
  if ((minutes == null || minutes === 0) && (seconds == null || seconds === 0)) {
    fail(`--kind interval requires --minutes and/or --seconds with at least one > 0`, 2);
  }
  const m = minutes == null ? 0 : Number(minutes);
  const s = seconds == null ? 0 : Number(seconds);
  if (!isPlainInteger(minutes, m)) {
    fail(`--minutes must be a non-negative integer (got '${String(minutes)}')`, 2);
  }
  if (!isPlainInteger(seconds, s)) {
    fail(`--seconds must be a non-negative integer (got '${String(seconds)}')`, 2);
  }
  const total = m * 60 + s;
  if (total > MAX_INTERVAL_SECONDS) {
    fail(`interval too long: ${total}s; maximum is ${MAX_INTERVAL_SECONDS}s`, 2);
  }
  const minSeconds = getMinIntervalSeconds();
  if (total < minSeconds) {
    const note = minSeconds >= 60
      ? ` (the ${activeBackend().name} backend cannot express sub-minute intervals)`
      : "";
    fail(`interval too short: ${total}s; minimum is ${minSeconds}s${note}`, 2);
  }
  if (offsetMinutes === true) fail(`--offset-minutes requires a value`, 2);
  if (offsetSeconds === true) fail(`--offset-seconds requires a value`, 2);
  const om = offsetMinutes == null ? 0 : Number(offsetMinutes);
  const os = offsetSeconds == null ? 0 : Number(offsetSeconds);
  if (!isPlainInteger(offsetMinutes, om)) {
    fail(`--offset-minutes must be a non-negative integer (got '${String(offsetMinutes)}')`, 2);
  }
  if (!isPlainInteger(offsetSeconds, os)) {
    fail(`--offset-seconds must be a non-negative integer (got '${String(offsetSeconds)}')`, 2);
  }
  const value = { minutes: m, seconds: s, offset: { minutes: om, seconds: os } };
  // Reject schedules the active backend cannot render now (add time), not at
  // enable time, with the backend's own message.
  const problem = activeBackend().scheduleError?.({ kind: KIND_INTERVAL, value });
  if (problem) fail(problem, 2);
  return value;
}

// ─── Calendar form of an interval schedule ───────────────────────────────
// Neither launchd (StartInterval has no phase) nor cron (fields restart each
// hour/day) can express an arbitrary "every N minutes starting at offset X".
// Both can express it when the cadence tiles the wall clock evenly:
//   - N minutes with 60 % N === 0   -> a minute list, every hour
//   - N a whole number of hours H with 24 % H === 0 -> an hour list at one minute
// The offset (whole minutes, < the interval) picks the phase. This single
// helper is the shared definition used by both backends and by next-fire.
export const CALENDAR_INTERVAL_HINT =
  "supported with an offset: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20 or 30 minutes, or 1, 2, 3, 4, 6, 8, 12 or 24 hours";

// Returns { minutes: number[], hours: number[] | null } (hours null = every
// hour) or { error } when the interval/offset has no calendar form.
export function intervalCalendarForm(totalSeconds, offsetSeconds = 0) {
  if (!Number.isInteger(totalSeconds) || totalSeconds <= 0 || totalSeconds % 60 !== 0) {
    return { error: `interval ${totalSeconds}s is not a whole number of minutes` };
  }
  if (!Number.isInteger(offsetSeconds) || offsetSeconds < 0 || offsetSeconds % 60 !== 0) {
    return { error: `offset ${offsetSeconds}s is not a whole number of minutes` };
  }
  const M = totalSeconds / 60;
  const off = offsetSeconds / 60;
  if (off >= M) {
    return { error: `offset ${off}m must be smaller than the interval (${M}m)` };
  }
  if (60 % M === 0) {
    const minutes = [];
    for (let m = off % M; m < 60; m += M) minutes.push(m);
    return { minutes, hours: null };
  }
  if (M % 60 === 0 && 24 % (M / 60) === 0) {
    const H = M / 60;
    const hours = [];
    for (let h = Math.floor(off / 60); h < 24; h += H) hours.push(h);
    return { minutes: [off % 60], hours };
  }
  return { error: `interval ${M}m has no calendar form (${CALENDAR_INTERVAL_HINT})` };
}

function nextCalendarFormAt(now, form) {
  // Floor in UTC: setSeconds on a repeated local time snaps to the first occurrence.
  let ms = Math.floor(now.getTime() / 60_000) * 60_000 + 60_000;
  // Walk real minutes forward in UTC ms (setMinutes re-resolves the repeated
  // DST hour to its first occurrence); a day's worth always contains a match.
  // Local wall-clock fields are read per instant, like the backends do.
  for (let i = 0; i < 24 * 60 + 61; i++) {
    const c = new Date(ms);
    if (form.minutes.includes(c.getMinutes()) && (form.hours === null || form.hours.includes(c.getHours()))) {
      return c.toISOString();
    }
    ms += 60_000;
  }
  return null;
}

// Validate a 5-field cron expression (see cron-expr.mjs for the grammar).
// Returns the whitespace-normalized expression. Rejects expressions that
// can never fire (e.g. Feb 31) and — like validateInterval — schedules the
// active backend cannot render, at add time rather than enable time.
export function validateCron(expr) {
  if (expr === true) fail(`--cron requires a value`, 2);
  if (expr == null) fail(`--kind cron requires --cron "<minute hour day-of-month month day-of-week>"`, 2);
  const parsed = parseCronExpr(expr);
  if (nextCronFire(parsed, new Date()) === null) {
    fail(`invalid cron expression '${parsed.expr}': it never fires (no matching date within 40 years)`, 2);
  }
  const problem = activeBackend().scheduleError?.({ kind: KIND_CRON, value: { expr: parsed.expr } });
  if (problem) fail(problem, 2);
  return parsed.expr;
}

export function buildSchedule(kind, opts) {
  validateKind(kind);
  if (kind === KIND_INTERVAL) {
    return {
      kind,
      value: validateInterval(
        opts.minutes,
        opts.seconds,
        opts["offset-minutes"],
        opts["offset-seconds"],
      ),
    };
  }
  if (kind === KIND_DAILY) {
    validateTime(opts.time);
    return { kind, value: { time: opts.time } };
  }
  if (kind === KIND_WEEKLY) {
    const days = String(opts.days ?? "")
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    validateDays(days);
    validateTime(opts.time);
    return { kind, value: { days, time: opts.time } };
  }
  if (kind === KIND_ONCE) {
    return { kind, value: { at: validateOnceAt(opts.at) } };
  }
  if (kind === KIND_CRON) {
    return { kind, value: { expr: validateCron(opts.cron) } };
  }
  fail(`unreachable: kind '${kind}'`, 2);
}

// Normalize a job's `schedule` into the fields both backend adapters render
// from, so the interval/daily/weekly branching and the defensive
// `offset ?? {minutes:0,seconds:0}` read (pre-issue-23 catalog entries have
// no `offset` key) happen in exactly one place instead of twice. Each
// adapter still owns its own output format (plist XML vs. crontab syntax)
// and its own validation contract — this only shares the interpretation.
export function resolveScheduleFields(schedule) {
  const s = schedule;
  if (s.kind === KIND_INTERVAL) {
    const totalSeconds = s.value.minutes * 60 + s.value.seconds;
    const off = s.value.offset ?? { minutes: 0, seconds: 0 };
    const offsetSeconds = off.minutes * 60 + off.seconds;
    return { kind: s.kind, hour: null, minute: null, totalSeconds, offsetSeconds, weekdays: null };
  }
  if (s.kind === KIND_DAILY) {
    const [hour, minute] = String(s.value.time).split(":").map(Number);
    return { kind: s.kind, hour, minute, totalSeconds: null, offsetSeconds: 0, weekdays: null };
  }
  if (s.kind === KIND_WEEKLY) {
    const [hour, minute] = String(s.value.time).split(":").map(Number);
    const weekdays = s.value.days.map((d) => WEEKDAY_TO_INT[d]).sort((a, b) => a - b);
    return { kind: s.kind, hour, minute, totalSeconds: null, offsetSeconds: 0, weekdays };
  }
  if (s.kind === KIND_ONCE) {
    const at = new Date(s.value.at);
    return {
      kind: s.kind,
      year: at.getFullYear(),
      month: at.getMonth() + 1,
      day: at.getDate(),
      hour: at.getHours(),
      minute: at.getMinutes(),
      totalSeconds: null,
      offsetSeconds: 0,
      weekdays: null,
    };
  }
  return { kind: s.kind, hour: null, minute: null, totalSeconds: null, offsetSeconds: 0, weekdays: null };
}

function nextDailyAt(now, hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= now.getTime()) {
    // Move the day first, then set the time: a DST gap on `now`'s day must not
    // leak its shifted hour onto other days.
    next.setTime(now.getTime());
    next.setDate(next.getDate() + 1);
    next.setHours(h, m, 0, 0);
  }
  return next.toISOString();
}

function nextWeeklyAt(now, days, hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const nowDow = now.getDay();
  let best = null;
  for (const d of days) {
    const target = WEEKDAY_TO_INT[d];
    let diff = (target - nowDow + 7) % 7;
    const cand = new Date(now);
    cand.setDate(cand.getDate() + diff);
    cand.setHours(h, m, 0, 0);
    if (cand.getTime() <= now.getTime()) {
      cand.setDate(cand.getDate() + 7);
      cand.setHours(h, m, 0, 0);
    }
    if (best === null || cand.getTime() < best.getTime()) best = cand;
  }
  return best ? best.toISOString() : "--";
}

// Dispatch next-fire ISO timestamp calculation based on schedule kind.
export function nextFireAt(schedule, now = new Date()) {
  const s = schedule;
  if (s.kind === KIND_INTERVAL) {
    const total = s.value.minutes * 60 + s.value.seconds;
    const off = s.value.offset ?? { minutes: 0, seconds: 0 };
    const offSeconds = off.minutes * 60 + off.seconds;
    // Calendar-form jobs fire at fixed wall-clock times: always with an offset
    // (launchd renders StartCalendarInterval), and also without one on cron
    // (`*/N`, `0 */H`). Compute the true next match.
    if (offSeconds > 0 || activeBackend().name === "cron") {
      const form = intervalCalendarForm(total, offSeconds);
      if (!form.error) {
        const at = nextCalendarFormAt(now, form);
        if (at) return at;
      }
    }
    // Plain StartInterval (launchd, no offset): launchd counts from load/last
    // run, so now + interval is only an approximation.
    const next = new Date(now.getTime() + total * 1000);
    return next.toISOString();
  }
  if (s.kind === KIND_DAILY) {
    return nextDailyAt(now, s.value.time);
  }
  if (s.kind === KIND_WEEKLY) {
    return nextWeeklyAt(now, s.value.days, s.value.time);
  }
  if (s.kind === KIND_ONCE) {
    return new Date(s.value.at).toISOString();
  }
  if (s.kind === KIND_CRON) {
    try {
      const at = nextCronFire(parseCronExpr(s.value.expr), now);
      return at ? at.toISOString() : "--";
    } catch { return "--"; }
  }
  return "--";
}

// ─── Previous expected fire (used by `pi-tick doctor`) ───────────────────
function prevCalendarFormAt(now, form) {
  let ms = Math.floor(now.getTime() / 60_000) * 60_000;
  for (let i = 0; i < 24 * 60 + 61; i++) {
    const c = new Date(ms);
    if (form.minutes.includes(c.getMinutes()) && (form.hours === null || form.hours.includes(c.getHours()))) {
      return c.toISOString();
    }
    ms -= 60_000;
  }
  return null;
}

function prevDailyAt(now, hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const prev = new Date(now);
  prev.setHours(h, m, 0, 0);
  if (prev.getTime() > now.getTime()) {
    prev.setTime(now.getTime());
    prev.setDate(prev.getDate() - 1);
    prev.setHours(h, m, 0, 0);
  }
  return prev.toISOString();
}

function prevWeeklyAt(now, days, hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  let best = null;
  for (const d of days) {
    const target = WEEKDAY_TO_INT[d];
    const cand = new Date(now);
    cand.setDate(cand.getDate() - ((now.getDay() - target + 7) % 7));
    cand.setHours(h, m, 0, 0);
    if (cand.getTime() > now.getTime()) {
      cand.setDate(cand.getDate() - 7);
      cand.setHours(h, m, 0, 0);
    }
    if (best === null || cand.getTime() > best.getTime()) best = cand;
  }
  return best ? best.toISOString() : null;
}

// The most recent time at or before `now` the scheduler should have fired
// this schedule, as { at: ISO | null, calibrated: boolean }. A plain launchd
// StartInterval (no offset) counts from load / last run, so it has no fixed
// phase: `at` is null and `calibrated` false — callers fall back to "last
// run older than ~2 intervals". `at` is null for a one-shot still in the
// future.
export function previousFireAt(schedule, now = new Date()) {
  const s = schedule;
  if (s.kind === KIND_INTERVAL) {
    const total = s.value.minutes * 60 + s.value.seconds;
    const off = s.value.offset ?? { minutes: 0, seconds: 0 };
    const offSeconds = off.minutes * 60 + off.seconds;
    if (offSeconds > 0 || activeBackend().name === "cron") {
      const form = intervalCalendarForm(total, offSeconds);
      if (!form.error) return { at: prevCalendarFormAt(now, form), calibrated: true };
    }
    return { at: null, calibrated: false };
  }
  if (s.kind === KIND_DAILY) return { at: prevDailyAt(now, s.value.time), calibrated: true };
  if (s.kind === KIND_WEEKLY) return { at: prevWeeklyAt(now, s.value.days, s.value.time), calibrated: true };
  if (s.kind === KIND_ONCE) {
    const at = new Date(s.value.at);
    return { at: at.getTime() <= now.getTime() ? at.toISOString() : null, calibrated: true };
  }
  if (s.kind === KIND_CRON) {
    try {
      const at = prevCronFire(parseCronExpr(s.value.expr), now);
      return { at: at ? at.toISOString() : null, calibrated: true };
    } catch { return { at: null, calibrated: true }; }
  }
  return { at: null, calibrated: false };
}
