/**
 * RRULE expansion for calendar subscriptions.
 *
 * The app's own events store recurrence as a small `RecurrenceRule`
 * (FREQ/COUNT/INTERVAL) and materialize instances when they are created. A
 * *subscribed* calendar is different: it must never be materialized forever,
 * because the feed keeps moving and infinite rules (`FREQ=DAILY` with no
 * COUNT) would either explode or silently stop. So subscriptions keep the raw
 * RRULE and expand it over a rolling window on every refresh.
 *
 * This module implements the RRULE subset that real-world ICS feeds actually
 * use — FREQ, INTERVAL, COUNT, UNTIL, BYDAY (plain and ordinal), BYMONTHDAY,
 * BYMONTH — plus EXDATE exclusion. Unsupported parts (BYSETPOS, BYWEEKNO,
 * BYYEARDAY) are ignored rather than treated as errors, which degrades to the
 * plain frequency cadence instead of dropping the event.
 *
 * @module recurrence
 */

import {
  addDays,
  addMonths,
  addWeeks,
  addYears,
  differenceInCalendarDays,
  differenceInMonths,
  differenceInYears,
} from "date-fns";

type Freq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

const FREQS: Record<string, Freq> = {
  DAILY: "DAILY",
  WEEKLY: "WEEKLY",
  MONTHLY: "MONTHLY",
  YEARLY: "YEARLY",
};

const WEEKDAYS: Record<string, number> = {
  SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6,
};

/** A BYDAY entry: weekday (0=Sunday) with an optional ordinal (−1 = last). */
export interface ByDayEntry {
  weekday: number;
  ordinal?: number;
}

/** Parsed RRULE. Everything not parsed is simply absent. */
export interface Rrule {
  freq: Freq;
  interval: number;
  count?: number;
  /** Inclusive UNTIL boundary in unix seconds. */
  until?: number;
  byDay?: ByDayEntry[];
  byMonthDay?: number[];
  byMonth?: number[];
}

/** One concrete instance of a (possibly recurring) event. */
export interface Occurrence {
  start: Date;
  end?: Date;
}

/** Max instances emitted per event per expansion — a safety valve against
 *  pathological rules. 750 covers ~2 years of a daily series. */
const DEFAULT_CAP = 750;

/** Guard against rules whose next instance never advances (e.g. MONTHLY on
 *  the 31st when every remaining month is short). */
const MAX_PERIODS = 5_000;

/** Parse a `YYYYMMDD` or `YYYYMMDDTHHMMSSZ` UNTIL value into unix seconds. */
function parseUntil(raw: string): number | null {
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/);
  if (!m) return null;
  const [, y, mo, d, h = "23", mi = "59", s = "59"] = m;
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  return Number.isFinite(utc) ? Math.floor(utc / 1000) : null;
}

/** Parse an RRULE property value. Returns null when FREQ is missing/unknown. */
export function parseRrule(raw: string): Rrule | null {
  const parts: Record<string, string> = {};
  for (const chunk of raw.split(";")) {
    const eq = chunk.indexOf("=");
    if (eq === -1) continue;
    parts[chunk.slice(0, eq).trim().toUpperCase()] = chunk.slice(eq + 1).trim();
  }

  const freq = parts.FREQ ? FREQS[parts.FREQ.toUpperCase()] : undefined;
  if (!freq) return null;

  const intervalRaw = parseInt(parts.INTERVAL ?? "1", 10);
  const interval = Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : 1;

  const rule: Rrule = { freq, interval };

  if (parts.COUNT) {
    const n = parseInt(parts.COUNT, 10);
    if (Number.isFinite(n) && n > 0) rule.count = n;
  }
  if (parts.UNTIL) {
    const until = parseUntil(parts.UNTIL);
    if (until !== null) rule.until = until;
  }
  if (parts.BYDAY) {
    const entries: ByDayEntry[] = [];
    for (const token of parts.BYDAY.split(",")) {
      const m = token.trim().toUpperCase().match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/);
      if (!m) continue;
      const weekday = WEEKDAYS[m[2]];
      const ordinal = m[1] ? parseInt(m[1], 10) : undefined;
      entries.push(ordinal === undefined ? { weekday } : { weekday, ordinal });
    }
    if (entries.length > 0) rule.byDay = entries;
  }
  if (parts.BYMONTHDAY) {
    const days = parts.BYMONTHDAY.split(",")
      .map((d) => parseInt(d, 10))
      .filter((d) => Number.isFinite(d) && d !== 0 && Math.abs(d) <= 31);
    if (days.length > 0) rule.byMonthDay = days;
  }
  if (parts.BYMONTH) {
    const months = parts.BYMONTH.split(",")
      .map((m) => parseInt(m, 10))
      .filter((m) => Number.isFinite(m) && m >= 1 && m <= 12);
    if (months.length > 0) rule.byMonth = months;
  }

  return rule;
}

/** Apply DTSTART's wall-clock time-of-day to a candidate calendar day. */
function withTimeOfDay(day: Date, timeSource: Date): Date {
  return new Date(
    day.getFullYear(), day.getMonth(), day.getDate(),
    timeSource.getHours(), timeSource.getMinutes(), timeSource.getSeconds(),
    timeSource.getMilliseconds()
  );
}

/** The `ordinal`-th `weekday` of a month, or null when it doesn't exist. */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, ordinal: number): Date | null {
  if (ordinal > 0) {
    const first = new Date(year, month, 1);
    const offset = (weekday - first.getDay() + 7) % 7;
    const day = 1 + offset + (ordinal - 1) * 7;
    const candidate = new Date(year, month, day);
    return candidate.getMonth() === month ? candidate : null;
  }
  const last = new Date(year, month + 1, 0);
  const offset = (last.getDay() - weekday + 7) % 7;
  const day = last.getDate() - offset + (ordinal + 1) * 7;
  const candidate = new Date(year, month, day);
  return candidate.getMonth() === month ? candidate : null;
}

/** Monday-based start of the week containing `d` (RFC 5545 default WKST=MO). */
function startOfWeekMonday(d: Date): Date {
  const offset = (d.getDay() + 6) % 7; // Mon=0 … Sun=6
  return addDays(d, -offset);
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export interface ExpandInput {
  start: Date;
  /** Inclusive last day for all-day events, exact instant for timed events. */
  end?: Date;
  allDay: boolean;
  /** Raw RRULE (no "RRULE:" prefix). Absent means a single instance. */
  rruleRaw?: string;
  /** Instances to exclude (EXDATE). */
  exdates?: Date[];
}

/**
 * Expand an event into the occurrences that overlap `[from, to]`.
 *
 * Handles both all-day (inclusive-end, calendar-date) and timed (exact
 * instant) events. Occurrences are returned in chronological order without
 * duplicates, capped at `cap`.
 */
export function expandInWindow(
  input: ExpandInput,
  from: Date,
  to: Date,
  cap: number = DEFAULT_CAP
): Occurrence[] {
  const { start, end, allDay } = input;
  if (isNaN(start.getTime())) return [];

  // Duration representation differs by event type: timed events keep an exact
  // millisecond span, all-day events keep a number of whole days (so DST
  // doesn't stretch a 3-day event into 2.96 days).
  const timedDurationMs = end && !allDay ? end.getTime() - start.getTime() : null;
  const allDaySpan = end && allDay ? Math.max(0, differenceInCalendarDays(end, start)) : 0;

  const makeEnd = (occurrenceStart: Date): Date | undefined => {
    if (!end) return undefined;
    return allDay
      ? addDays(occurrenceStart, allDaySpan)
      : new Date(occurrenceStart.getTime() + (timedDurationMs ?? 0));
  };

  // EXDATE comparison: calendar-day for all-day events, exact instant for
  // timed ones. Google exports EXDATE with the same TZID as DTSTART, so the
  // parsed instants line up.
  const excluded = new Set(
    (input.exdates ?? []).filter((d) => !isNaN(d.getTime())).map((d) => (allDay ? dayKey(d) : String(d.getTime())))
  );

  const out: Occurrence[] = [];
  const seen = new Set<string>();

  const emit = (occurrenceStart: Date): void => {
    if (out.length >= cap) return;
    const occurrenceEnd = makeEnd(occurrenceStart);
    // Overlap test: the instance must not end before the window opens and
    // must not start after it closes.
    if ((occurrenceEnd ?? occurrenceStart).getTime() < from.getTime()) return;
    if (occurrenceStart.getTime() > to.getTime()) return;

    const key = allDay ? dayKey(occurrenceStart) : String(occurrenceStart.getTime());
    if (excluded.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push({ start: occurrenceStart, end: occurrenceEnd });
  };

  const rule = input.rruleRaw ? parseRrule(input.rruleRaw) : null;
  if (!rule) {
    emit(start);
    return out;
  }

  const untilMs = rule.until !== undefined ? rule.until * 1000 : null;
  // Count is a property of the *series*, not the window: instances before the
  // window still consume the budget.
  let generated = 0;
  const budget = rule.count ?? Number.POSITIVE_INFINITY;
  const byDay = rule.byDay;

  // Fast-forward unbounded series to the window. A feed whose DTSTART is years
  // in the past (common for "holidays since 2009" style feeds) would otherwise
  // spend every period walking history and never reach today. COUNT-bounded
  // series are short enough to walk from DTSTART, which keeps the budget exact.
  let startPeriod = 0;
  if (rule.count === undefined && from.getTime() > start.getTime()) {
    const periodsIn =
      rule.freq === "DAILY"
        ? differenceInCalendarDays(from, start)
        : rule.freq === "WEEKLY"
          ? Math.floor(differenceInCalendarDays(from, start) / 7)
          : rule.freq === "MONTHLY"
            ? differenceInMonths(from, start)
            : differenceInYears(from, start);
    startPeriod = Math.max(0, Math.floor(periodsIn / rule.interval) - 1);
  }

  for (let i = 0; i < MAX_PERIODS; i++) {
    const period = startPeriod + i;
    if (generated >= budget) break;
    if (out.length >= cap && period > startPeriod) break;

    // Candidate start dates contributed by this period, ascending.
    let candidates: Date[] = [];

    if (rule.freq === "DAILY") {
      const day = addDays(start, period * rule.interval);
      if (!byDay || byDay.some((b) => b.weekday === day.getDay())) {
        candidates = [day];
      } else {
        candidates = [];
      }
      // A DAILY rule always advances, but an unmatchable BYDAY filter would
      // spin forever — bail out once the period is past the window.
      if (day.getTime() > to.getTime() && (untilMs === null || day.getTime() > untilMs)) break;
    } else if (rule.freq === "WEEKLY") {
      const weekStart = addDays(startOfWeekMonday(start), period * rule.interval * 7);
      if (byDay && byDay.length > 0) {
        const weekdays = byDay.map((b) => b.weekday).sort((a, b) => a - b);
        candidates = weekdays.map((wd) => {
          const offset = (wd + 6) % 7; // Mon=0 … Sun=6
          return withTimeOfDay(addDays(weekStart, offset), start);
        });
      } else {
        candidates = [addWeeks(start, period * rule.interval)];
      }
      if (weekStart.getTime() > to.getTime() && (untilMs === null || weekStart.getTime() > untilMs)) break;
    } else if (rule.freq === "MONTHLY") {
      const anchor = addMonths(start, period * rule.interval);
      const year = anchor.getFullYear();
      const month = anchor.getMonth();
      if (rule.byMonthDay && rule.byMonthDay.length > 0) {
        candidates = rule.byMonthDay
          .map((dom) => {
            const day = dom > 0 ? dom : new Date(year, month + 1, 0).getDate() + dom + 1;
            const d = new Date(year, month, day);
            return d.getMonth() === month ? withTimeOfDay(d, start) : null;
          })
          .filter((d): d is Date => d !== null);
      } else if (byDay && byDay.length > 0) {
        candidates = byDay
          .map((b) => nthWeekdayOfMonth(year, month, b.weekday, b.ordinal ?? 1))
          .filter((d): d is Date => d !== null)
          .map((d) => withTimeOfDay(d, start));
      } else {
        // Same day-of-month; skip months that are too short (RFC 5545 §3.8.5.3).
        const d = new Date(year, month, start.getDate());
        candidates = d.getMonth() === month ? [withTimeOfDay(d, start)] : [];
      }
      if (anchor.getTime() > to.getTime() && (untilMs === null || anchor.getTime() > untilMs)) break;
    } else {
      const anchor = addYears(start, period * rule.interval);
      const year = anchor.getFullYear();
      // BYMONTH without BYDAY/BYMONTHDAY means the same day-of-month in each
      // listed month of the year.
      const months = rule.byMonth && rule.byMonth.length > 0 ? rule.byMonth : [start.getMonth() + 1];
      candidates = months
        .map((month1) => {
          const d = new Date(year, month1 - 1, start.getDate());
          // Skip months that don't contain the day (Feb 30 and friends).
          return d.getMonth() === month1 - 1 ? withTimeOfDay(d, start) : null;
        })
        .filter((d): d is Date => d !== null);
      if (anchor.getTime() > to.getTime() && (untilMs === null || anchor.getTime() > untilMs)) break;
    }

    let pastWindow = false;
    for (const candidate of candidates.sort((a, b) => a.getTime() - b.getTime())) {
      // Instances before DTSTART are never valid.
      if (candidate.getTime() < start.getTime()) continue;
      if (untilMs !== null && candidate.getTime() > untilMs) continue;
      if (generated >= budget) break;
      generated++;
      if (candidate.getTime() > to.getTime()) {
        pastWindow = true;
        break;
      }
      emit(candidate);
    }
    // Stop once a whole period sits beyond the window (and, if UNTIL is set,
    // beyond the boundary too).
    if (pastWindow) break;
  }

  out.sort((a, b) => a.start.getTime() - b.start.getTime());
  return out.slice(0, cap);
}

/**
 * True when `a` and `b` refer to the same instance — used to match a
 * RECURRENCE-ID override against the master occurrence it replaces.
 */
export function sameInstance(a: Date, b: Date, allDay: boolean): boolean {
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return false;
  return allDay ? dayKey(a) === dayKey(b) : a.getTime() === b.getTime();
}
