import { describe, it, expect } from "vitest";
import {
  buildSubscriptionEvents,
  resolveFetchUrl,
  redactUrl,
  isFetchableUrl,
  subscriptionNameFromFeed,
  refreshMinsFromFeed,
  type CalendarSubscription,
} from "./subscriptions";

function sub(over: Partial<CalendarSubscription> = {}): CalendarSubscription {
  return {
    id: "abc123",
    url: "https://example.com/cal.ics",
    name: "Example",
    color: "#4c6ef5",
    enabled: true,
    refreshMins: 30,
    lastFetchedAt: Date.UTC(2026, 0, 1),
    ...over,
  };
}

function feed(vevents: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "X-WR-CALNAME:Feed name",
    ...vevents,
    "END:VCALENDAR",
  ].join("\r\n");
}

describe("URL helpers", () => {
  it("accepts only absolute http(s) URLs without credentials", () => {
    expect(isFetchableUrl("https://example.com/a.ics")).toBe(true);
    expect(isFetchableUrl("http://example.com/a.ics")).toBe(true);
    expect(isFetchableUrl("ftp://example.com/a.ics")).toBe(false);
    expect(isFetchableUrl("https://user:pw@example.com/a.ics")).toBe(false);
    expect(isFetchableUrl("not a url")).toBe(false);
  });

  it("substitutes {url} or appends a url parameter for a proxy", () => {
    const feedUrl = "https://example.com/a.ics?token=secret";
    expect(resolveFetchUrl(feedUrl)).toBe(feedUrl);
    expect(resolveFetchUrl(feedUrl, "https://p.example/ics?url={url}")).toBe(
      `https://p.example/ics?url=${encodeURIComponent(feedUrl)}`
    );
    expect(resolveFetchUrl(feedUrl, "https://p.example/ics")).toBe(
      `https://p.example/ics?url=${encodeURIComponent(feedUrl)}`
    );
  });

  it("redacts query strings so tokens never reach logs", () => {
    expect(redactUrl("https://example.com/a.ics?token=secret")).toBe("https://example.com/a.ics");
  });

  it("reads the display name and poll interval from the feed", () => {
    expect(subscriptionNameFromFeed("https://example.com/a.ics", feed([]))).toBe("Feed name");
    expect(subscriptionNameFromFeed("https://example.com/a.ics", "BEGIN:VCALENDAR")).toBe(
      "example.com"
    );
    expect(refreshMinsFromFeed(feed(["REFRESH-INTERVAL;VALUE=DURATION:PT2H"]))).toBe(120);
    expect(refreshMinsFromFeed(feed(["X-PUBLISHED-TTL:PT5M"]))).toBe(15); // clamped
    expect(refreshMinsFromFeed(feed([]))).toBe(30);
  });
});

describe("buildSubscriptionEvents", () => {
  const now = new Date(2026, 5, 15);

  it("expands a recurring feed into read-only events", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:weekly@example.com",
        "DTSTART;VALUE=DATE:20260601",
        "DTEND;VALUE=DATE:20260602",
        "RRULE:FREQ=WEEKLY;COUNT=4",
        "SUMMARY:Weekly sync",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    const events = buildSubscriptionEvents(sub(), text, now);
    expect(events).toHaveLength(4);
    expect(events.every((e) => e.readOnly)).toBe(true);
    expect(events.every((e) => e.sourceId === "abc123")).toBe(true);
    expect(events.every((e) => e.sourceName === "Example")).toBe(true);
    expect(events.map((e) => e.start.getDate())).toEqual([1, 8, 15, 22]);
  });

  it("gives instances stable ids across refreshes", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:stable@example.com",
        "DTSTART;VALUE=DATE:20260601",
        "RRULE:FREQ=DAILY;COUNT=2",
        "SUMMARY:Stable",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    const a = buildSubscriptionEvents(sub(), text, now).map((e) => e.dTag);
    const b = buildSubscriptionEvents(sub({ lastFetchedAt: Date.now() }), text, now).map(
      (e) => e.dTag
    );
    expect(a).toEqual(b);
  });

  it("drops EXDATE instances", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:ex@example.com",
        "DTSTART;VALUE=DATE:20260601",
        "RRULE:FREQ=DAILY;COUNT=4",
        "EXDATE;VALUE=DATE:20260602",
        "SUMMARY:Except one",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    const events = buildSubscriptionEvents(sub(), text, now);
    expect(events.map((e) => e.start.getDate())).toEqual([1, 3, 4]);
  });

  it("skips cancelled events", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:gone@example.com",
        "DTSTART;VALUE=DATE:20260610",
        "STATUS:CANCELLED",
        "SUMMARY:Gone",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    expect(buildSubscriptionEvents(sub(), text, now)).toHaveLength(0);
  });

  it("applies RECURRENCE-ID overrides instead of the master instance", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:override@example.com",
        "DTSTART;VALUE=DATE:20260601",
        "RRULE:FREQ=DAILY;COUNT=3",
        "SUMMARY:Master",
        "END:VEVENT",
      ].join("\r\n"),
      [
        "BEGIN:VEVENT",
        "UID:override@example.com",
        "RECURRENCE-ID;VALUE=DATE:20260602",
        "DTSTART;VALUE=DATE:20260609",
        "SUMMARY:Moved",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    const events = buildSubscriptionEvents(sub(), text, now);
    // Jun 1 and Jun 3 from the series, plus the moved override on Jun 9.
    expect(events.map((e) => `${e.start.getDate()}:${e.title}`)).toEqual([
      "1:Master",
      "3:Master",
      "9:Moved",
    ]);
  });

  it("only renders inside the rolling window", () => {
    const text = feed([
      [
        "BEGIN:VEVENT",
        "UID:far@example.com",
        "DTSTART;VALUE=DATE:20300101",
        "SUMMARY:Far future",
        "END:VEVENT",
      ].join("\r\n"),
      [
        "BEGIN:VEVENT",
        "UID:old@example.com",
        "DTSTART;VALUE=DATE:20190101",
        "SUMMARY:Ancient",
        "END:VEVENT",
      ].join("\r\n"),
    ]);
    expect(buildSubscriptionEvents(sub(), text, now)).toHaveLength(0);
  });
});
