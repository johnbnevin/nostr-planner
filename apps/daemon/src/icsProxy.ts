/**
 * CORS proxy for external iCalendar subscriptions.
 *
 * Browsers cannot fetch most calendar feeds directly: Google, Apple and
 * Outlook serve `.ics` with no `Access-Control-Allow-Origin`. The planner's
 * web/PWA build therefore routes subscription fetches through this endpoint
 * (`GET /ics?url=…`) when the user has configured it.
 *
 * Security posture — this is an open-by-design fetcher, so it is constrained
 * rather than trusted:
 *   - http/https only, no credentials in the URL
 *   - hostname resolved first and rejected if it lands on a private, loopback,
 *     link-local or otherwise non-public address (basic SSRF defence)
 *   - redirects followed manually (max 3), each hop re-validated
 *   - 5 MB response cap, 20 s timeout, `text/calendar`-ish content expected
 *   - per-IP rate limit
 *   - no cookies, no credentials, no request headers forwarded
 *
 * @module icsProxy
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;

// ── Per-IP rate limiting ───────────────────────────────────────────────
// 30 fetches per 5 minutes per IP is generous for a human adding/refreshing a
// handful of feeds, and useless for using the daemon as a proxy farm.
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX = 30;
const rateMap = new Map<string, { count: number; resetAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateMap) {
    if (now > entry.resetAt) rateMap.delete(ip);
  }
}, 60_000).unref?.();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateMap.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count++;
  return entry.count > RATE_MAX;
}

// ── Address validation ─────────────────────────────────────────────────

/** True for addresses that must never be fetched (RFC 1918, loopback, CGNAT,
 *  link-local, multicast, documentation and IPv6 equivalents). */
function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  // IPv6
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fe80")) return true; // link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
  return false;
}

async function assertPublicHost(hostname: string): Promise<void> {
  if (!hostname) throw new Error("Missing host");
  // A literal IP needs no DNS round-trip.
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new Error("Refusing to fetch a private address");
    return;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error("Refusing to fetch a local address");
  }
  const records = await lookup(hostname, { all: true });
  if (records.length === 0) throw new Error("Host did not resolve");
  for (const record of records) {
    if (isPrivateAddress(record.address)) {
      throw new Error("Refusing to fetch a host that resolves to a private address");
    }
  }
}

function validateUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Only http(s) URLs are supported");
  }
  if (url.username || url.password) throw new Error("URL must not contain credentials");
  return url;
}

// ── Fetching ───────────────────────────────────────────────────────────

interface FetchedFeed {
  status: number;
  body: string;
  etag?: string;
  lastModified?: string;
}

async function fetchFeed(
  start: URL,
  conditional: { etag?: string; lastModified?: string }
): Promise<FetchedFeed> {
  let url = start;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url.hostname);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      const headers: Record<string, string> = {
        Accept: "text/calendar, text/plain;q=0.9, */*;q=0.1",
        "User-Agent": "nostr-planner-subscriptions/1.0",
      };
      if (conditional.etag) headers["If-None-Match"] = conditional.etag;
      if (conditional.lastModified) headers["If-Modified-Since"] = conditional.lastModified;

      res = await fetch(url, {
        method: "GET",
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    // Follow redirects manually so each hop is re-validated.
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error("Redirect without a Location header");
      url = validateUrl(new URL(location, url).toString());
      continue;
    }

    if (res.status === 304) return { status: 304, body: "" };
    if (!res.ok) throw new Error(`Feed returned HTTP ${res.status}`);

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_BYTES) throw new Error("Feed is larger than 5 MB");

    const body = await res.text();
    if (body.length > MAX_BYTES) throw new Error("Feed is larger than 5 MB");
    if (!/BEGIN:VCALENDAR/i.test(body)) throw new Error("Response is not an iCalendar feed");

    return {
      status: res.status,
      body,
      etag: res.headers.get("etag") ?? undefined,
      lastModified: res.headers.get("last-modified") ?? undefined,
    };
  }

  throw new Error("Too many redirects");
}

// ── Request handler ────────────────────────────────────────────────────

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "If-None-Match, If-Modified-Since, Accept",
    "Access-Control-Expose-Headers": "ETag, Last-Modified",
    "Access-Control-Max-Age": "86400",
  };
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const parts = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return req.socket.remoteAddress || "unknown";
}

/**
 * Handle `GET|OPTIONS /ics?url=…`. Returns false when the path isn't ours so
 * the caller can fall through to its other routes.
 */
export async function handleIcsProxy(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { trustProxy: boolean }
): Promise<boolean> {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname !== "/ics" && url.pathname !== "/ics/") return false;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return true;
  }
  if (req.method !== "GET") {
    res.writeHead(405, { ...corsHeaders(), "Content-Type": "text/plain" });
    res.end("Method not allowed");
    return true;
  }

  const ip = clientIp(req, opts.trustProxy);
  if (rateLimited(ip)) {
    res.writeHead(429, { ...corsHeaders(), "Content-Type": "text/plain", "Retry-After": "300" });
    res.end("Too many requests. Try again in a few minutes.");
    return true;
  }

  const target = url.searchParams.get("url");
  if (!target) {
    res.writeHead(400, { ...corsHeaders(), "Content-Type": "text/plain" });
    res.end("Missing ?url= parameter");
    return true;
  }

  try {
    const feedUrl = validateUrl(target);
    const result = await fetchFeed(feedUrl, {
      etag: req.headers["if-none-match"] as string | undefined,
      lastModified: req.headers["if-modified-since"] as string | undefined,
    });

    if (result.status === 304) {
      res.writeHead(304, corsHeaders());
      res.end();
      return true;
    }

    const headers: Record<string, string> = {
      ...corsHeaders(),
      "Content-Type": "text/calendar; charset=utf-8",
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    };
    if (result.etag) headers["ETag"] = result.etag;
    if (result.lastModified) headers["Last-Modified"] = result.lastModified;

    res.writeHead(200, headers);
    res.end(result.body);
  } catch (err) {
    console.warn("[ics-proxy] fetch failed:", err instanceof Error ? err.message : err);
    res.writeHead(502, { ...corsHeaders(), "Content-Type": "text/plain" });
    res.end(`Could not fetch that calendar: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  return true;
}
