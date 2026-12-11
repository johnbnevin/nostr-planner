import { describe, it, expect } from "vitest";
import { exportToIcal, parseIcalFile, parseIcalCalendarName } from "./ical";
import type { CalendarEvent } from "./nostr";

function baseEvent(over: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: "id",
    pubkey: "pk",
    kind: 31922,
    dTag: "d1",
    title: "Trip",
    content: "",
    start: new Date(2026, 5, 1),
    end: undefined,
    allDay: true,
    hashtags: [],
    calendarRefs: [],
    tags: [],
    createdAt: 1700000000,
    ...over,
  };
}

// ── All-day DTEND exclusivity round-trip ──────────────────────────────

describe("all-day DTEND exclusivity", () => {
  it("exports inclusive end as exclusive (+1 day) DTEND", () => {
    // Mon Jun 1 → Wed Jun 3 inclusive (3-day trip).
    const ics = exportToIcal([baseEvent({ start: new Date(2026, 5, 1), end: new Date(2026, 5, 3) })]);
    expect(ics).toContain("DTSTART;VALUE=DATE:20260601");
    // Exclusive DTEND = day after the last covered day = Jun 4.
    expect(ics).toContain("DTEND;VALUE=DATE:20260604");
  });

  it("round-trips a multi-day all-day event back to the same inclusive span", () => {
    const ics = exportToIcal([baseEvent({ start: new Date(2026, 5, 1), end: new Date(2026, 5, 3) })]);
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(true);
    expect(parsed.start.getFullYear()).toBe(2026);
    expect(parsed.start.getMonth()).toBe(5);
    expect(parsed.start.getDate()).toBe(1);
    // Inclusive end restored to Jun 3 (not Jun 4).
    expect(parsed.end?.getDate()).toBe(3);
  });

  it("treats a single-day exclusive DTEND as no multi-day end", () => {
    // External single-day all-day event: DTSTART Jun 1, DTEND Jun 2 (exclusive).
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:x@y",
      "DTSTART;VALUE=DATE:20260601",
      "DTEND;VALUE=DATE:20260602",
      "SUMMARY:One day",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    // −1 day → Jun 1 == start; not a multi-day span.
    expect(parsed.end?.getDate()).toBe(1);
  });
});

// ── TZID import ───────────────────────────────────────────────────────

describe("TZID import", () => {
  it("converts a zoned wall-clock to the correct UTC instant", () => {
    // 2026-06-01 09:00 America/New_York is EDT (UTC-4) → 13:00 UTC.
    const ics = [
      "BEGIN:VEVENT",
      "UID:tz@y",
      "DTSTART;TZID=America/New_York:20260601T090000",
      "SUMMARY:Zoned",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(false);
    expect(parsed.start.toISOString()).toBe("2026-06-01T13:00:00.000Z");
  });

  it("parses a UTC (Z) datetime unchanged", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:z@y",
      "DTSTART:20260601T090000Z",
      "SUMMARY:Utc",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.start.toISOString()).toBe("2026-06-01T09:00:00.000Z");
  });
});

// ── Impossible dates ──────────────────────────────────────────────────

describe("impossible date rejection", () => {
  it("drops an event with an impossible DTSTART (Feb 31)", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:bad@y",
      "DTSTART;VALUE=DATE:20260231",
      "SUMMARY:Impossible",
      "END:VEVENT",
    ].join("\r\n");
    // Invalid start → NaN date → event has no usable start → not emitted.
    const parsed = parseIcalFile(ics);
    expect(parsed.length).toBe(0);
  });
});

// ── RRULE import ──────────────────────────────────────────────────────

describe("RRULE import", () => {
  it("parses a recurrence rule from RRULE", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:r@y",
      "DTSTART;VALUE=DATE:20260601",
      "RRULE:FREQ=WEEKLY;COUNT=4",
      "SUMMARY:Weekly",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.recurrence).toEqual({ freq: "weekly", count: 4 });
  });
});

// ── Subscription-oriented properties ──────────────────────────────────

describe("subscription properties", () => {
  it("keeps the raw RRULE alongside the parsed rule", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:wd@y",
      "DTSTART;VALUE=DATE:20260105",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE",
      "SUMMARY:Weekdays",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.uid).toBe("wd@y");
    expect(parsed.rruleRaw).toBe("FREQ=WEEKLY;BYDAY=MO,WE");
  });

  it("parses EXDATE lists", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:ex@y",
      "DTSTART;VALUE=DATE:20260101",
      "RRULE:FREQ=DAILY;COUNT=4",
      "EXDATE;VALUE=DATE:20260102,20260103",
      "SUMMARY:Excluded",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.exdates?.map((d) => d.getDate())).toEqual([2, 3]);
  });

  it("marks STATUS:CANCELLED events", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:c@y",
      "DTSTART;VALUE=DATE:20260101",
      "STATUS:CANCELLED",
      "SUMMARY:Cancelled",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.cancelled).toBe(true);
    expect(parsed.status).toBe("CANCELLED");
  });

  it("parses RECURRENCE-ID overrides", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:ov@y",
      "RECURRENCE-ID;VALUE=DATE:20260108",
      "DTSTART;VALUE=DATE:20260109",
      "SUMMARY:Moved instance",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.recurrenceId?.getDate()).toBe(8);
    expect(parsed.start.getDate()).toBe(9);
  });

  it("derives the end from DURATION when DTEND is absent", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:dur@y",
      "DTSTART:20260601T090000Z",
      "DURATION:PT90M",
      "SUMMARY:Duration",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.end?.toISOString()).toBe("2026-06-01T10:30:00.000Z");
  });

  it("reads X-WR-CALNAME from the feed", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "X-WR-CALNAME:US Holidays",
      "BEGIN:VEVENT",
      "UID:n@y",
      "DTSTART;VALUE=DATE:20260101",
      "SUMMARY:New Year",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    expect(parseIcalCalendarName(ics)).toBe("US Holidays");
  });
});

// ── Time hidden in DESCRIPTION ────────────────────────────────────────

describe("time-in-description normalization", () => {
  it("promotes an all-day event with a time range in DESCRIPTION", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t1@y",
      "DTSTART;VALUE=DATE:20260601",
      "SUMMARY:Meeting",
      "DESCRIPTION:4:30 pm–5:30 pm — Notes",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(false);
    expect(parsed.start.getHours()).toBe(16);
    expect(parsed.start.getMinutes()).toBe(30);
    expect(parsed.end?.getHours()).toBe(17);
    expect(parsed.description).toBe("Notes");
  });

  it("promotes a single start time and clears the description", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t2@y",
      "DTSTART;VALUE=DATE:20260101",
      "SUMMARY:Point",
      "DESCRIPTION:6:00 pm",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(false);
    expect(parsed.start.getHours()).toBe(18);
    expect(parsed.end).toBeUndefined();
    expect(parsed.description).toBe("");
  });

  it("strips an Outlook When/Where preamble and promotes the time", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t3@y",
      "DTSTART;VALUE=DATE:20260601",
      "SUMMARY:Outlook",
      "DESCRIPTION:When: Monday\\, June 1\\, 2026 9:00 AM-10:00 AM\\nWhere: Room 4\\n\\nNotes",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(false);
    expect(parsed.start.getHours()).toBe(9);
    expect(parsed.end?.getHours()).toBe(10);
    expect(parsed.location).toBe("Room 4");
    expect(parsed.description).toBe("Notes");
  });

  it("strips the preamble from an already-timed event without changing its times", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t4@y",
      "DTSTART:20260601T090000Z",
      "DTEND:20260601T100000Z",
      "SUMMARY:Timed",
      "DESCRIPTION:When: Monday\\, June 1\\, 2026 9:00 AM-10:00 AM\\n\\nNotes",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(false);
    expect(parsed.start.toISOString()).toBe("2026-06-01T09:00:00.000Z");
    expect(parsed.description).toBe("Notes");
  });

  it("does not treat prose beginning with a time as a time", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t5@y",
      "DTSTART;VALUE=DATE:20260101",
      "SUMMARY:Prose",
      "DESCRIPTION:9:00 am is when we usually start",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(true);
    expect(parsed.description).toBe("9:00 am is when we usually start");
  });

  it("uses X-WR-TIMEZONE to keep promoted times correct across zones", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "X-WR-TIMEZONE:America/New_York",
      "BEGIN:VEVENT",
      "UID:t6@y",
      "DTSTART;VALUE=DATE:20260601",
      "SUMMARY:Zoned",
      "DESCRIPTION:9:00 am–10:00 am",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.start.toISOString()).toBe("2026-06-01T13:00:00.000Z");
    expect(parsed.end?.toISOString()).toBe("2026-06-01T14:00:00.000Z");
  });

  it("leaves multi-day all-day events alone", () => {
    const ics = [
      "BEGIN:VEVENT",
      "UID:t7@y",
      "DTSTART;VALUE=DATE:20260601",
      "DTEND;VALUE=DATE:20260603",
      "SUMMARY:Multi",
      "DESCRIPTION:9:00 am–10:00 am — Notes",
      "END:VEVENT",
    ].join("\r\n");
    const [parsed] = parseIcalFile(ics);
    expect(parsed.allDay).toBe(true);
    expect(parsed.description).toBe("9:00 am–10:00 am — Notes");
  });
});
