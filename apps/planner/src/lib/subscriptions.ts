/**
 * Read-only external calendar subscriptions (ICS / iCal URLs).
 *
 * A subscription is not an import. The feed URL is stored, the body is
 * fetched on a schedule, and the recurring rules are expanded over a rolling
 * window every time — so new and future instances appear without the user
 * doing anything, and nothing is ever written to Nostr (the events belong to
 * someone else).
 *
 * The one platform wrinkle: most ICS hosts (Google, Apple, Outlook) send no
 * `Access-Control-Allow-Origin`, so a browser cannot fetch them. A proxy URL
 * may be configured; when direct fetch fails we retry through it.
 *
 * @module subscriptions
 */

import { addDays, startOfDay, endOfDay } from "date-fns";
import { KIND_DATE_EVENT, KIND_TIME_EVENT, type CalendarEvent } from "./nostr";
import { parseIcalFile, parseIcalCalendarName, type ParsedIcalEvent } from "./ical";
import { expandInWindow, sameInstance } from "./recurrence";
import { logger } from "./logger";

const log = logger("subscriptions");

/** How far back a subscription renders past instances. */
export const WINDOW_PAST_DAYS = 30;
/** How far ahead it renders future instances (over a year). */
export const WINDOW_FUTURE_DAYS = 400;
/** Default poll interval when the feed doesn't advertise one. */
export const DEFAULT_REFRESH_MINS = 30;
/** Hard cap on a downloaded feed body. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Network timeout for a feed fetch. */
const FETCH_TIMEOUT_MS = 20_000;

/**
 * A subscribed calendar. `raw` is the last successfully fetched body, kept so
 * the rolling window can be re-expanded while offline.
 */
export interface CalendarSubscription {
  /** Local random hex id. Also used as the pseudo calendar-ref namespace. */
  id: string;
  /** Feed URL. Treated as a secret (private ICS URLs are bearer tokens). */
  url: string;
  name: string;
  color: string;
  enabled: boolean;
  refreshMins: number;
  etag?: string;
  lastModified?: string;
  lastFetchedAt?: number;
  lastError?: string;
  eventCount?: number;
  raw?: string;
}

// ── URL helpers ────────────────────────────────────────────────────────

/** True for a URL safe to fetch: absolute http(s), no credentials. */
export function isFetchableUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Build the URL to actually request.
 *
 * A proxy setting containing `{url}` has the encoded feed URL substituted.
 * Otherwise the feed URL is appended as a `url` query parameter. With no
 * proxy the feed is fetched directly.
 */
export function resolveFetchUrl(feedUrl: string, proxy?: string): string {
  const trimmed = proxy?.trim();
  if (!trimmed) return feedUrl;
  if (trimmed.includes("{url}")) return trimmed.replace("{url}", encodeURIComponent(feedUrl));
  return `${trimmed}${trimmed.includes("?") ? "&" : "?"}url=${encodeURIComponent(feedUrl)}`;
}

/** Strip query strings and credentials before logging or showing a URL. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

// ── Fetching ───────────────────────────────────────────────────────────

export interface FetchIcsResult {
  notModified: boolean;
  text?: string;
  etag?: string;
  lastModified?: string;
}

async function fetchOnce(
  target: string,
  opts: { etag?: string; lastModified?: string; conditional: boolean }
): Promise<FetchIcsResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Accept: "text/calendar, text/plain;q=0.9, */*;q=0.1" };
    // Conditional headers are not CORS-safelisted, so they'd force a preflight
    // that most ICS hosts don't answer. Only send them through a proxy.
    if (opts.conditional) {
      if (opts.etag) headers["If-None-Match"] = opts.etag;
      if (opts.lastModified) headers["If-Modified-Since"] = opts.lastModified;
    }
    const res = await fetch(target, {
      method: "GET",
      headers,
      // Always revalidate direct requests: these URLs are hit rarely and a
      // stale cached body would hide new events.
      cache: opts.conditional ? "default" : "no-store",
      credentials: "omit",
      redirect: "follow",
      signal: controller.signal,
    });

    if (res.status === 304) return { notModified: true };
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) throw new Error("Feed is larger than 5 MB");
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("Response is not an iCalendar feed");

    return {
      notModified: false,
      text,
      etag: res.headers.get("etag") ?? undefined,
      lastModified: res.headers.get("last-modified") ?? undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a feed, falling back to the configured proxy when a direct request
 * fails (in a browser that is almost always CORS).
 *
 * @throws Error with a user-facing message when both paths fail.
 */
export async function fetchIcs(opts: {
  url: string;
  proxy?: string;
  etag?: string;
  lastModified?: string;
}): Promise<FetchIcsResult> {
  if (!isFetchableUrl(opts.url)) throw new Error("That doesn't look like an http(s) calendar URL");

  const directUrl = resolveFetchUrl(opts.url);
  let directError: unknown = null;
  try {
    return await fetchOnce(directUrl, {
      etag: opts.etag,
      lastModified: opts.lastModified,
      conditional: false,
    });
  } catch (err) {
    directError = err;
    log.debug("direct feed fetch failed:", err instanceof Error ? err.message : err);
  }

  const proxy = opts.proxy?.trim();
  if (proxy) {
    const proxied = resolveFetchUrl(opts.url, proxy);
    try {
      return await fetchOnce(proxied, {
        etag: opts.etag,
        lastModified: opts.lastModified,
        conditional: true,
      });
    } catch (err) {
      log.warn("proxied feed fetch failed:", err instanceof Error ? err.message : err);
      throw new Error(
        `Could not fetch this calendar (${err instanceof Error ? err.message : String(err)}).`
      );
    }
  }

  const detail = directError instanceof Error ? ` (${directError.message})` : "";
  throw new Error(
    `Could not fetch this calendar${detail}. Browser security (CORS) blocks most calendar ` +
      `feeds — set a subscription proxy in Settings, or use the desktop app.`
  );
}

// ── Parsing / expansion ────────────────────────────────────────────────

/** Stable short hash for feeds whose events lack a UID. */
function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function eventKey(evt: ParsedIcalEvent): string {
  return evt.uid?.trim() || `${evt.title.toLowerCase()}|${evt.start.toISOString()}|${fnv1a(evt.title)}`;
}

function toCalendarEvent(
  sub: CalendarSubscription,
  evt: ParsedIcalEvent,
  start: Date,
  end: Date | undefined
): CalendarEvent {
  const key = eventKey(evt);
  const dTag = `ics-${sub.id}-${key}-${start.getTime()}`;
  return {
    id: dTag,
    pubkey: "",
    kind: evt.allDay ? KIND_DATE_EVENT : KIND_TIME_EVENT,
    dTag,
    title: evt.title,
    content: evt.description,
    start,
    end,
    allDay: evt.allDay,
    location: evt.location,
    link: evt.link,
    hashtags: evt.hashtags,
    calendarRefs: [],
    tags: [],
    createdAt: Math.floor((sub.lastFetchedAt ?? Date.now()) / 1000),
    sourceId: sub.id,
    sourceName: sub.name,
    sourceColor: sub.color,
    readOnly: true,
  };
}

/** Max VEVENTs processed from one feed. Real calendars are far smaller; this
 *  is a guard against a pathological feed turning one refresh into a stall. */
const MAX_FEED_EVENTS = 2_000;

/**
 * Turn a fetched feed body into read-only calendar events for the rolling
 * window around `now`.
 *
 * RECURRENCE-ID overrides replace the master instance at the same start;
 * EXDATEs are dropped during expansion; STATUS:CANCELLED removes the event
 * (or the single overridden instance).
 */
export function buildSubscriptionEvents(
  sub: CalendarSubscription,
  text: string,
  now: Date = new Date()
): CalendarEvent[] {
  const parsed = parseIcalFile(text).slice(0, MAX_FEED_EVENTS);
  const from = startOfDay(addDays(now, -WINDOW_PAST_DAYS));
  const to = endOfDay(addDays(now, WINDOW_FUTURE_DAYS));

  const masters = parsed.filter((e) => !e.recurrenceId);
  const overrides = parsed.filter((e) => e.recurrenceId);

  // UID → replaced instance starts, so expansion can skip them.
  const replaced = new Map<string, Date[]>();
  for (const ov of overrides) {
    if (!ov.uid || !ov.recurrenceId) continue;
    const list = replaced.get(ov.uid) ?? [];
    list.push(ov.recurrenceId);
    replaced.set(ov.uid, list);
  }

  const out = new Map<string, CalendarEvent>();

  for (const master of masters) {
    if (master.cancelled) continue;
    const occurrences = expandInWindow(
      {
        start: master.start,
        end: master.end,
        allDay: master.allDay,
        rruleRaw: master.rruleRaw,
        exdates: master.exdates,
      },
      from,
      to
    );
    const skip = master.uid ? replaced.get(master.uid) ?? [] : [];
    for (const occ of occurrences) {
      if (skip.some((d) => sameInstance(d, occ.start, master.allDay))) continue;
      const evt = toCalendarEvent(sub, master, occ.start, occ.end);
      out.set(evt.dTag, evt);
    }
  }

  // Standalone instances that override a master (moved/renamed occurrence).
  for (const ov of overrides) {
    if (ov.cancelled) continue;
    if (ov.start.getTime() < from.getTime() || ov.start.getTime() > to.getTime()) continue;
    const evt = toCalendarEvent(sub, ov, ov.start, ov.end);
    out.set(evt.dTag, evt);
  }

  const events = [...out.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
  log.debug(`expanded ${events.length} instances for ${redactUrl(sub.url)}`);
  return events;
}

/** Best display name for a feed: X-WR-CALNAME, else the URL's hostname. */
export function subscriptionNameFromFeed(url: string, text: string): string {
  const fromFeed = parseIcalCalendarName(text);
  if (fromFeed) return fromFeed;
  try {
    return new URL(url).hostname;
  } catch {
    return "Subscribed calendar";
  }
}

/** Suggested poll interval from X-PUBLISHED-TTL / REFRESH-INTERVAL, clamped
 *  to something sane (15 min … 1 day). */
export function refreshMinsFromFeed(text: string): number {
  const m = text.match(/^(?:X-PUBLISHED-TTL|REFRESH-INTERVAL)(?:;[^:]*)?:PT?(\d+)([HDM])/im);
  if (!m) return DEFAULT_REFRESH_MINS;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REFRESH_MINS;
  const mins = m[2].toUpperCase() === "H" ? n * 60 : m[2].toUpperCase() === "D" ? n * 1440 : n;
  return Math.min(1440, Math.max(15, mins));
}

// ── Persistence (IndexedDB, per pubkey) ────────────────────────────────

const DB_NAME = "nostr-planner-subscriptions";
const DB_VERSION = 1;
const STORE = "subscriptions";

interface StoredRow extends CalendarSubscription {
  key: string;
  pubkey: string;
}

let cachedDb: IDBDatabase | null = null;

function openDb(): Promise<IDBDatabase> {
  if (cachedDb) {
    try {
      cachedDb.transaction(STORE, "readonly");
      return Promise.resolve(cachedDb);
    } catch {
      cachedDb = null;
    }
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      cachedDb = req.result;
      cachedDb.onclose = () => { cachedDb = null; };
      resolve(cachedDb);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Load every subscription for a pubkey, newest error state included. */
export async function loadSubscriptions(pubkey: string): Promise<CalendarSubscription[]> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const rows = await new Promise<StoredRow[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as StoredRow[]);
      req.onerror = () => reject(req.error);
    });
    return rows
      .filter((r) => r.pubkey === pubkey)
      .map(({ key: _key, pubkey: _pubkey, ...sub }) => sub);
  } catch (err) {
    log.warn("subscription load failed:", err);
    return [];
  }
}

/** Insert or replace one subscription. */
export async function saveSubscription(pubkey: string, sub: CalendarSubscription): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const row: StoredRow = { ...sub, key: `${pubkey}:${sub.id}`, pubkey };
    tx.objectStore(STORE).put(row);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    log.warn("subscription save failed:", err);
  }
}

/** Remove one subscription and its cached feed body. */
export async function removeSubscriptionRow(pubkey: string, id: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(`${pubkey}:${id}`);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    log.warn("subscription delete failed:", err);
  }
}

/** Drop all subscriptions for a pubkey (used on logout). */
export async function clearSubscriptions(pubkey: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const rows = await new Promise<StoredRow[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as StoredRow[]);
      req.onerror = () => reject(req.error);
    });
    for (const row of rows) {
      if (row.pubkey === pubkey) store.delete(row.key);
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best-effort
  }
}
