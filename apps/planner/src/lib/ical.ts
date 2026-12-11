import { addDays, isSameDay } from "date-fns";
import type { CalendarEvent, RecurrenceRule } from "./nostr";
import { toRRule, fromRRule } from "./nostr";
import { saveFile } from "./fileSave";
import {
  escapeIcal,
  foldLine,
  buildVEvent,
} from "@nostr-planner/ical-utils";

// ── Export ─────────────────────────────────────────────────────────────

export function exportToIcal(events: CalendarEvent[], calendarName = "Planner"): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    foldLine(`PRODID:-//Planner//EN`),
    foldLine(`X-WR-CALNAME:${escapeIcal(calendarName)}`),
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];

  for (const event of events) {
    // VEVENT assembly is shared with the daemon's CalDAV feed via ical-utils
    // so the two feeds can't drift. `end` is our inclusive last day; buildVEvent
    // emits the exclusive DTEND RFC 5545 requires. Local date accessors because
    // all-day events are stored at local midnight.
    lines.push(...buildVEvent({
      uid: event.dTag,
      dtstamp: new Date(event.createdAt * 1000),
      allDay: event.allDay,
      start: event.start,
      end: event.end,
      summary: event.title,
      description: event.content || undefined,
      location: event.location || undefined,
      url: event.link || undefined,
      categories: event.hashtags.length > 0 ? event.hashtags : undefined,
      rrule: event.recurrence ? toRRule(event.recurrence) : undefined,
      useLocalDates: true,
    }));
  }

  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

export async function downloadIcalFile(events: CalendarEvent[], filename = "nostr-planner.ics") {
  await saveFile(exportToIcal(events), filename, "text/calendar");
}

// ── Import (parse) ─────────────────────────────────────────────────────

export interface ParsedIcalEvent {
  title: string;
  description: string;
  location?: string;
  link?: string;
  start: Date;
  end?: Date;
  allDay: boolean;
  hashtags: string[];
  /** Recurrence rule parsed from an RRULE property, if present. The importer
   *  materializes individual instances from this. */
  recurrence?: RecurrenceRule;
  /** Stable iCalendar UID. Subscriptions use it to match an event across
   *  refreshes, so a moved event updates instead of duplicating. */
  uid?: string;
  /** Raw RRULE string, kept verbatim. `recurrence` only models the subset
   *  our own UI can emit (FREQ/COUNT/INTERVAL), which loses BYDAY and
   *  friends; windowed expansion needs the original rule. */
  rruleRaw?: string;
  /** Instances excluded by EXDATE (already converted to local Dates). */
  exdates?: Date[];
  /** RECURRENCE-ID target: this VEVENT overrides exactly one instance. */
  recurrenceId?: Date;
  /** STATUS property, uppercased ("CANCELLED", "CONFIRMED", "TENTATIVE"). */
  status?: string;
  /** True when STATUS:CANCELLED — the event (or one instance) was removed
   *  upstream and must not be rendered. */
  cancelled?: boolean;
}

/**
 * Convert wall-clock components in an IANA timezone to the corresponding UTC
 * instant. Uses the standard Intl offset-probe: format a UTC guess in the
 * target zone, measure how far the zone's wall clock is from UTC at that
 * instant, and correct. Returns null for an unknown timezone. (Off by an hour
 * only for the rare ambiguous/nonexistent local times exactly at a DST
 * transition — acceptable for import.)
 */
function zonedWallClockToUtc(
  y: number, mo: number, d: number, h: number, min: number, s: number, tz: string
): Date | null {
  try {
    const guess = Date.UTC(y, mo, d, h, min, s);
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const parts = dtf.formatToParts(new Date(guess));
    const get = (t: string) => parseInt(parts.find((p) => p.type === t)!.value, 10);
    const zoneView = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    const offset = zoneView - guess; // how far ahead of UTC the zone is
    return new Date(guess - offset);
  } catch {
    return null; // invalid TZID
  }
}

/** Extract a `TZID=...` parameter value from a property's params string. */
function extractTzid(params: string): string | null {
  const m = params.match(/TZID=([^;:]+)/i);
  return m ? m[1] : null;
}

function parseIcalDate(value: string, params: string): { date: Date; allDay: boolean } {
  const allDay = params.includes("VALUE=DATE") && !params.includes("VALUE=DATE-TIME");

  // Strip trailing Z for component parsing; we track whether it was present
  const isUtc = value.endsWith("Z");
  const clean = value.replace(/Z$/, "");

  if (allDay || clean.length === 8) {
    // YYYYMMDD — DATE type. Parse as local midnight to match how nostr.ts
    // stores all-day dates (new Date("YYYY-MM-DDT00:00:00")). All-day dates
    // represent calendar dates, not moments in time, so local time is correct.
    const y = parseInt(clean.slice(0, 4));
    const mo = parseInt(clean.slice(4, 6));
    const d = parseInt(clean.slice(6, 8));
    if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return { date: new Date(NaN), allDay: true };
    const date = new Date(y, mo - 1, d);
    // Reject impossible calendar dates (e.g. Feb 31 rolls over to Mar 3).
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
      return { date: new Date(NaN), allDay: true };
    }
    return { date, allDay: true };
  }

  // YYYYMMDDTHHmmss[Z]
  const y = parseInt(clean.slice(0, 4));
  const mo = parseInt(clean.slice(4, 6));
  const d = parseInt(clean.slice(6, 8));
  const h = parseInt(clean.slice(9, 11));
  const min = parseInt(clean.slice(11, 13));
  const s = parseInt(clean.slice(13, 15)) || 0;
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || min > 59 || s > 59) {
    return { date: new Date(NaN), allDay: false };
  }
  const m = mo - 1;
  // Reject impossible calendar dates before they silently roll over.
  const probe = new Date(y, m, d);
  if (probe.getFullYear() !== y || probe.getMonth() !== m || probe.getDate() !== d) {
    return { date: new Date(NaN), allDay: false };
  }

  if (isUtc) {
    return { date: new Date(Date.UTC(y, m, d, h, min, s)), allDay: false };
  }
  // Zoned time: convert the wall-clock from the declared TZID to a UTC instant
  // so e.g. an America/New_York event imports at the correct moment regardless
  // of the importer's own timezone.
  const tzid = extractTzid(params);
  if (tzid) {
    const zoned = zonedWallClockToUtc(y, m, d, h, min, s, tzid);
    if (zoned) return { date: zoned, allDay: false };
    // Unknown TZID — fall through to floating/local interpretation.
  }
  // Floating / local time — interpret in the importer's local timezone.
  return { date: new Date(y, m, d, h, min, s), allDay: false };
}

function unescapeIcal(text: string): string {
  return text
    .replace(/\\n/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

/** Parse a wall-clock like "4:30 pm" or "9 pm" into 24-hour h/m. */
function parseClock(text: string): { h: number; m: number } | null {
  const m = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap]m)$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const ap = m[3].toLowerCase();
  if (h < 1 || h > 12 || min > 59) return null;
  if (ap === "am" && h === 12) h = 0;
  if (ap === "pm" && h !== 12) h += 12;
  return { h, m: min };
}

const TIME_TOKEN = String.raw`\d{1,2}(?::\d{2})?\s*[ap]m`;

/** "4:30 pm–5:30 pm — Notes" → start, end, body. */
const TIME_RANGE_RE = new RegExp(
  String.raw`^\s*(${TIME_TOKEN})\s*[–—-]\s*(${TIME_TOKEN})\s*(?:[—–-]\s*|\r?\n|$)([\s\S]*)$`,
  "i"
);

/** "6:00 pm — Notes" / "6:00 pm" → start, body. The lookahead stops a range
 *  without a body separator from being read as a start time plus text. */
const TIME_SINGLE_RE = new RegExp(
  String.raw`^\s*(${TIME_TOKEN})\s*(?:[—–-]\s*|\r?\n|$)(?!${TIME_TOKEN})([\s\S]*)$`,
  "i"
);

/** Resolve a wall-clock on the event's calendar date. A calendar-level
 *  X-WR-TIMEZONE keeps promoted times correct for subscribers in other zones;
 *  without one, fall back to the importer's local zone. */
function promotedDate(
  base: Date,
  clock: { h: number; m: number },
  tzid: string | undefined,
  dayOffset: number
): Date {
  const y = base.getFullYear();
  const mo = base.getMonth();
  const d = base.getDate() + dayOffset;
  if (tzid) {
    const zoned = zonedWallClockToUtc(y, mo, d, clock.h, clock.m, 0, tzid);
    if (zoned) return zoned;
  }
  return new Date(y, mo, d, clock.h, clock.m, 0);
}

/**
 * Normalize descriptions that carry timing text, and promote all-day events
 * whose description starts with a real time.
 *
 * Many real-world exporters put the time in DESCRIPTION instead of
 * DTSTART/DTEND:
 *   - Outlook/Exchange: "When: Monday, June 1, 2026 9:00 AM-10:00 AM\n
 *     Where: Room 4\n\nNotes"
 *   - adpmo.com's old feed: "4:30 pm–5:30 pm — Notes" (or just "6:00 pm")
 *
 * The time/where preamble is stripped from the stored description; if the
 * event is a single-day all-day event with no structured time, the parsed
 * time promotes it to a timed event. Do not touch multi-day all-day events,
 * or descriptions where the "time" is just prose ("9:00 am is when...").
 */
function applyDescriptionTime(evt: ParsedIcalEvent, calTzid?: string): ParsedIcalEvent {
  let description = evt.description;
  let location = evt.location;
  let start = evt.start;
  let end = evt.end;
  let allDay = evt.allDay;

  // 1. Outlook/Exchange preamble.
  let whenTimes: { start: { h: number; m: number }; end?: { h: number; m: number } } | null = null;
  const when = description.match(/^\s*When:\s*([^\n]*)(?:\r?\n|$)/i);
  if (when) {
    const times = when[1].match(
      new RegExp(String.raw`(${TIME_TOKEN})(?:\s*[–—-]\s*(${TIME_TOKEN}))?`, "i")
    );
    const startClock = times ? parseClock(times[1]) : null;
    if (times && startClock) {
      whenTimes = {
        start: startClock,
        end: times[2] ? parseClock(times[2]) ?? undefined : undefined,
      };
      description = description.slice(when[0].length);
      const where = description.match(/^\s*Where:\s*([^\n]*)(?:\r?\n|$)/i);
      if (where) {
        if (!location) location = where[1].trim();
        description = description.slice(where[0].length);
      }
      description = description.replace(/^(?:\r?\n)+/, "");
    }
  }

  const singleDay = !evt.end || isSameDay(evt.start, evt.end);

  // 2. A bare time at the front of the description.
  if (allDay && singleDay) {
    const range = description.match(TIME_RANGE_RE);
    const single = range ? null : description.match(TIME_SINGLE_RE);
    const match = range ?? single;
    if (match) {
      const startClock = parseClock(match[1]);
      const endClock = range && match[2] ? parseClock(match[2]) : null;
      if (startClock) {
        start = promotedDate(evt.start, startClock, calTzid, 0);
        end = endClock ? promotedDate(evt.start, endClock, calTzid, 0) : undefined;
        if (end && end.getTime() <= start.getTime()) {
          end = promotedDate(evt.start, endClock!, calTzid, 1);
        }
        allDay = false;
        description = ((range ? match[3] : match[2]) ?? "").trim();
      }
    }
  }

  // 3. The Outlook When: line supplied the only structured time.
  if (allDay && singleDay && whenTimes) {
    start = promotedDate(evt.start, whenTimes.start, calTzid, 0);
    end = whenTimes.end ? promotedDate(evt.start, whenTimes.end, calTzid, 0) : undefined;
    if (end && end.getTime() <= start.getTime() && whenTimes.end) {
      end = promotedDate(evt.start, whenTimes.end, calTzid, 1);
    }
    allDay = false;
  }

  return { ...evt, description, location, start, end, allDay };
}

export function parseIcalFile(icalText: string): ParsedIcalEvent[] {
  const events: ParsedIcalEvent[] = [];
  // Unfold continuation lines (lines starting with space or tab per RFC 5545 §3.1)
  const unfolded = icalText.replace(/\r?\n[ \t]/g, "");
  const calTzid = unfolded.match(/^X-WR-TIMEZONE:(.+)$/im)?.[1]?.trim().replace(/^"|"$/g, "");
  const lines = unfolded.split(/\r?\n/);

  let inEvent = false;
  let current: Partial<ParsedIcalEvent> = {};
  /** DURATION property for the current VEVENT (ms), applied at END:VEVENT
   *  when no DTEND was supplied. Some feeds (and many generated .ics files)
   *  emit DURATION instead of DTEND. */
  let currentDurationMs: number | null = null;

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      current = { hashtags: [] };
      currentDurationMs = null;
      continue;
    }

    if (line === "END:VEVENT") {
      inEvent = false;
      // A Date(NaN) is still truthy — require a *valid* start so events with
      // an impossible/malformed DTSTART are dropped rather than emitted with
      // an invalid date.
      if (current.title && current.start && !isNaN(current.start.getTime())) {
        // Drop a non-sensical end that landed before the start (can happen
        // after the all-day exclusive→inclusive −1 conversion on a degenerate
        // single-day DTEND), so downstream span math stays well-formed.
        let end = current.end;
        if (!end && currentDurationMs !== null) {
          // DURATION is an exact length. For all-day events our internal
          // `end` is the inclusive last day, so a P1D duration ends the same
          // day; subtract 1ms then floor by whole days.
          end = current.allDay
            ? addDays(current.start, Math.max(0, Math.round(currentDurationMs / 86_400_000) - 1))
            : new Date(current.start.getTime() + currentDurationMs);
        }
        if (end && end.getTime() < current.start.getTime()) end = undefined;
        const evt: ParsedIcalEvent = {
          title: current.title,
          description: current.description || "",
          location: current.location,
          link: current.link,
          start: current.start,
          end,
          allDay: current.allDay ?? false,
          hashtags: current.hashtags || [],
          recurrence: current.recurrence,
          uid: current.uid,
          rruleRaw: current.rruleRaw,
          exdates: current.exdates,
          recurrenceId: current.recurrenceId,
          status: current.status,
          cancelled: current.cancelled ?? current.status === "CANCELLED",
        };
        events.push(applyDescriptionTime(evt, calTzid));
      }
      continue;
    }

    if (!inEvent) continue;

    // Split property;params:value
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;

    const propPart = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const semiIdx = propPart.indexOf(";");
    const prop = semiIdx === -1 ? propPart : propPart.slice(0, semiIdx);
    const params = semiIdx === -1 ? "" : propPart.slice(semiIdx);

    switch (prop) {
      case "SUMMARY":
        current.title = unescapeIcal(value);
        break;
      case "DESCRIPTION":
        current.description = unescapeIcal(value);
        break;
      case "LOCATION":
        current.location = unescapeIcal(value);
        break;
      case "URL":
        // Only allow http(s) URLs to prevent javascript: injection
        if (/^https?:\/\//i.test(value)) {
          current.link = value;
        }
        break;
      case "DTSTART": {
        const parsed = parseIcalDate(value, params);
        current.start = parsed.date;
        current.allDay = parsed.allDay;
        break;
      }
      case "DTEND": {
        const parsed = parseIcalDate(value, params);
        // RFC 5545 DATE DTEND is exclusive; convert to our inclusive internal
        // end by subtracting a day. Timed (DATE-TIME) ends are instants and
        // need no adjustment.
        if (parsed.allDay && !isNaN(parsed.date.getTime())) {
          current.end = addDays(parsed.date, -1);
        } else {
          current.end = parsed.date;
        }
        break;
      }
      case "RRULE": {
        // Preserve recurrence so export→import round-trips (and external
        // recurring events) don't silently collapse to a single occurrence.
        const rule = fromRRule(value);
        if (rule) current.recurrence = rule;
        // Keep the raw rule too: windowed expansion (subscriptions) needs
        // BYDAY/BYMONTHDAY, which `fromRRule` intentionally discards.
        current.rruleRaw = value.trim();
        break;
      }
      case "UID":
        current.uid = value.trim();
        break;
      case "STATUS":
        current.status = value.trim().toUpperCase();
        break;
      case "RECURRENCE-ID": {
        const parsed = parseIcalDate(value, params);
        if (!isNaN(parsed.date.getTime())) current.recurrenceId = parsed.date;
        break;
      }
      case "EXDATE": {
        // Comma-separated list sharing the property's params, e.g.
        // EXDATE;TZID=Europe/London:20260101T090000,20260108T090000
        const dates = value
          .split(",")
          .map((v) => parseIcalDate(v.trim(), params).date)
          .filter((d) => !isNaN(d.getTime()));
        if (dates.length > 0) current.exdates = [...(current.exdates ?? []), ...dates];
        break;
      }
      case "DURATION":
        currentDurationMs = parseIcalDuration(value);
        break;
      case "CATEGORIES":
        current.hashtags = value.split(",").map((c) => unescapeIcal(c.trim()));
        break;
    }
  }

  return events;
}

/**
 * Parse an RFC 5545 DURATION value (`P1D`, `PT1H30M`, `P2W`, `P1DT12H`) into
 * milliseconds. Returns null for anything unparseable so a malformed value
 * can't silently produce a bogus end date.
 */
function parseIcalDuration(value: string): number | null {
  const m = value.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return null;
  const [, sign, w, d, h, min, s] = m;
  if (!w && !d && !h && !min && !s) return null;
  const ms =
    (parseInt(w || "0") * 7) * 86_400_000 +
    parseInt(d || "0") * 86_400_000 +
    parseInt(h || "0") * 3_600_000 +
    parseInt(min || "0") * 60_000 +
    parseInt(s || "0") * 1_000;
  return sign === "-" ? -ms : ms;
}

/**
 * Read the calendar's display name from `X-WR-CALNAME`.
 *
 * Used when subscribing to a feed so the sidebar can name it without the user
 * typing anything. Returns null when the property is absent.
 */
export function parseIcalCalendarName(icalText: string): string | null {
  const unfolded = icalText.replace(/\r?\n[ \t]/g, "");
  const m = unfolded.match(/^X-WR-CALNAME(?:;[^:]*)?:(.+)$/im);
  if (!m) return null;
  const name = unescapeIcal(m[1].trim());
  return name.length > 0 ? name.slice(0, 120) : null;
}
