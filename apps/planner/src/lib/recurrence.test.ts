import { describe, it, expect } from "vitest";
import { expandInWindow, parseRrule, sameInstance } from "./recurrence";

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

describe("parseRrule", () => {
  it("parses freq, interval, count and until", () => {
    expect(parseRrule("FREQ=DAILY;INTERVAL=3;COUNT=5")).toMatchObject({
      freq: "DAILY",
      interval: 3,
      count: 5,
    });
    expect(parseRrule("FREQ=WEEKLY;UNTIL=20260101T000000Z")?.until).toBe(
      Math.floor(Date.UTC(2026, 0, 1, 0, 0, 0) / 1000)
    );
  });

  it("parses BYDAY with and without ordinals", () => {
    const rule = parseRrule("FREQ=WEEKLY;BYDAY=MO,WE,-1FR");
    expect(rule?.byDay).toEqual([
      { weekday: 1 },
      { weekday: 3 },
      { weekday: 5, ordinal: -1 },
    ]);
  });

  it("returns null without a usable FREQ", () => {
    expect(parseRrule("COUNT=3")).toBeNull();
    expect(parseRrule("FREQ=SOMETIMES")).toBeNull();
  });
});

describe("expandInWindow", () => {
  it("yields a single instance when there is no rule", () => {
    const out = expandInWindow(
      { start: at(2026, 3, 5, 9), end: at(2026, 3, 5, 10), allDay: false },
      at(2026, 3, 1),
      at(2026, 3, 31)
    );
    expect(out).toHaveLength(1);
    expect(out[0].start).toEqual(at(2026, 3, 5, 9));
    expect(out[0].end).toEqual(at(2026, 3, 5, 10));
  });

  it("excludes an instance that ended before the window opens", () => {
    const out = expandInWindow(
      { start: at(2026, 1, 1, 9), end: at(2026, 1, 1, 10), allDay: false },
      at(2026, 3, 1),
      at(2026, 3, 31)
    );
    expect(out).toHaveLength(0);
  });

  it("expands an unbounded daily rule across the window (not just 52 days)", () => {
    const out = expandInWindow(
      { start: at(2026, 1, 1), allDay: true, rruleRaw: "FREQ=DAILY" },
      at(2026, 3, 1),
      at(2026, 3, 31)
    );
    expect(out).toHaveLength(31);
    expect(out[0].start).toEqual(at(2026, 3, 1));
    expect(out[30].start).toEqual(at(2026, 3, 31));
  });

  it("fast-forwards a rule that started years before the window", () => {
    const out = expandInWindow(
      { start: at(2009, 1, 1), allDay: true, rruleRaw: "FREQ=DAILY" },
      at(2026, 3, 1),
      at(2026, 3, 3)
    );
    expect(out.map((o) => o.start)).toEqual([at(2026, 3, 1), at(2026, 3, 2), at(2026, 3, 3)]);
  });

  it("honours COUNT from the start of the series", () => {
    const out = expandInWindow(
      { start: at(2026, 1, 1), allDay: true, rruleRaw: "FREQ=DAILY;COUNT=3" },
      at(2026, 1, 1),
      at(2026, 1, 31)
    );
    expect(out.map((o) => o.start)).toEqual([at(2026, 1, 1), at(2026, 1, 2), at(2026, 1, 3)]);
  });

  it("honours UNTIL", () => {
    const out = expandInWindow(
      {
        start: at(2026, 1, 1),
        allDay: true,
        rruleRaw: "FREQ=DAILY;UNTIL=20260103T235959Z",
      },
      at(2026, 1, 1),
      at(2026, 1, 31)
    );
    expect(out.map((o) => o.start)).toEqual([at(2026, 1, 1), at(2026, 1, 2), at(2026, 1, 3)]);
  });

  it("expands WEEKLY with BYDAY", () => {
    // 2026-01-05 is a Monday.
    const out = expandInWindow(
      { start: at(2026, 1, 5), allDay: true, rruleRaw: "FREQ=WEEKLY;BYDAY=MO,WE" },
      at(2026, 1, 1),
      at(2026, 1, 31)
    );
    expect(out.map((o) => o.start.getDate())).toEqual([5, 7, 12, 14, 19, 21, 26, 28]);
  });

  it("expands MONTHLY with an ordinal BYDAY", () => {
    // 2026-01-13 is the second Tuesday of January 2026.
    const out = expandInWindow(
      { start: at(2026, 1, 13), allDay: true, rruleRaw: "FREQ=MONTHLY;BYDAY=2TU" },
      at(2026, 1, 1),
      at(2026, 3, 31)
    );
    expect(out.map((o) => `${o.start.getMonth() + 1}-${o.start.getDate()}`)).toEqual([
      "1-13",
      "2-10",
      "3-10",
    ]);
  });

  it("drops EXDATE instances", () => {
    const out = expandInWindow(
      {
        start: at(2026, 1, 1),
        allDay: true,
        rruleRaw: "FREQ=DAILY",
        exdates: [at(2026, 1, 3)],
      },
      at(2026, 1, 1),
      at(2026, 1, 5)
    );
    expect(out.map((o) => o.start.getDate())).toEqual([1, 2, 4, 5]);
  });

  it("keeps the all-day inclusive end span", () => {
    const out = expandInWindow(
      {
        start: at(2026, 1, 1),
        end: at(2026, 1, 3),
        allDay: true,
        rruleRaw: "FREQ=WEEKLY;COUNT=2",
      },
      at(2026, 1, 1),
      at(2026, 1, 31)
    );
    expect(out).toHaveLength(2);
    expect(out[1].start).toEqual(at(2026, 1, 8));
    expect(out[1].end).toEqual(at(2026, 1, 10));
  });
});

describe("sameInstance", () => {
  it("matches by calendar day for all-day events", () => {
    expect(sameInstance(at(2026, 1, 5), at(2026, 1, 5, 23), true)).toBe(true);
    expect(sameInstance(at(2026, 1, 5), at(2026, 1, 6), true)).toBe(false);
  });

  it("matches by exact instant for timed events", () => {
    expect(sameInstance(at(2026, 1, 5, 9), at(2026, 1, 5, 9), false)).toBe(true);
    expect(sameInstance(at(2026, 1, 5, 9), at(2026, 1, 5, 10), false)).toBe(false);
  });
});
