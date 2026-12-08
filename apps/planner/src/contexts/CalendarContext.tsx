/**
 * CalendarContext — central state manager for the planner application.
 *
 * Responsibilities:
 *  - Stores and exposes all calendar events (`CalendarEvent[]`) and calendar
 *    collections (`CalendarCollection[]`).
 *  - Manages shared-calendar AES-256-GCM keys (in-memory only, never persisted
 *    as plaintext) and their distribution via NIP-44 key envelopes (kind 30078).
 *  - Handles encryption and decryption of events: NIP-44 for personal calendars,
 *    AES-256-GCM for shared calendars.
 *  - Provides full CRUD for events and calendars: create, rename, recolor, delete,
 *    move, reorder, and toggle visibility.
 *  - Implements sharing workflows: create shared calendar, add/remove members,
 *    generate/accept invite links, key rotation on member removal, and
 *    conversion of private calendars to shared.
 *  - Performs incremental relay sync via `doRefresh`, with a two-pass decrypt
 *    strategy (calendars first for fast UI, then events in parallel batches).
 *  - One-time migration cleanup of legacy unencrypted events.
 *
 * @module CalendarContext
 */

import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { useNostr } from "./NostrContext";
import { useSettings } from "./SettingsContext";
import { useSharing } from "./SharingContext";
import { SimplePool } from "nostr-tools/pool";
import {
  KIND_DATE_EVENT,
  KIND_TIME_EVENT,
  KIND_CALENDAR,
  KIND_APP_DATA,
  generateDTag,
  buildDateEventTags,
  buildTimeEventTags,
  parseCalendarEvent,
  CALENDAR_COLORS,
  formatDateTag,
  type CalendarEvent,
  type CalendarCollection,
} from "../lib/nostr";
import {
  isNip44Available,
  isEncryptedEvent,
  isSharedEncryptedEvent,
  encryptEvent,
  encryptEventWithSharedKey,
  decryptEvent,
} from "../lib/crypto";
import {
  generateSharedKey,
  exportKeyToBase64,
  publishOwnKeyBackup,
  publishKeyEnvelope,
  publishMemberList,
  revokeKeyEnvelope,
  removeSharedCalOwner,
  loadSharedCalOwners,
} from "../lib/sharing";
import { queryEvents, type NostrEvent } from "../lib/relay";
import {
  filterCalendarAppData,
  buildDeletedCoords,
  decryptCalendarData,
} from "../lib/calendarSync";
import type { NostrSigner } from "../lib/signer";
import { logger } from "../lib/logger";
import { lsSet } from "../lib/storage";
import { cacheCalendarData, loadCachedCalendarData } from "../lib/eventCache";
import { withFieldStamps } from "../lib/merge";
import {
  loadSubscriptions,
  saveSubscription,
  removeSubscriptionRow,
  fetchIcs,
  buildSubscriptionEvents,
  subscriptionNameFromFeed,
  refreshMinsFromFeed,
  isFetchableUrl,
  redactUrl,
  DEFAULT_REFRESH_MINS,
  type CalendarSubscription,
} from "../lib/subscriptions";
import { useUndoRedo } from "../hooks/useUndoRedo";

const log = logger("calendar");

/** UI view mode. "upcoming" = chronological list of future events,
 *  "month" = the Google-Calendar-style grid (labeled "Calendar" in the UI).
 *  Week and day views were removed in v1.12 in favor of the day-detail modal
 *  for deep-dives and the upcoming view for chronological browsing. */
type ViewMode = "upcoming" | "month";

interface CalendarContextValue {
  /** All decrypted calendar events for the current user (personal + shared). */
  events: CalendarEvent[];
  /** Events filtered by which calendars are currently toggled active. */
  filteredEvents: CalendarEvent[];
  /** All calendar collections (personal + shared) the user can see. */
  calendars: CalendarCollection[];
  /** Set of calendar d-tags that are currently toggled visible in the UI. */
  activeCalendarIds: Set<string>;
  /** Alphabetically sorted list of all unique hashtags across events. */
  allTags: string[];
  /** Hashtags sorted by usage frequency (most-used first). */
  tagsByUsage: string[];
  /** Locations sorted by usage frequency, most-used first. Empty strings filtered out. */
  locationsByUsage: string[];
  /** Set of hashtags the user has toggled on. filteredEvents only includes
   *  events that carry AT LEAST ONE of these (OR logic). Empty set means
   *  no tag filter — show everything that matches the calendar filter. */
  activeTags: Set<string>;
  /** Replace the active tag set. Pass an empty Set to clear. */
  setActiveTags: (tags: Set<string>) => void;
  /** Toggle a single hashtag on or off in the active set. */
  toggleActiveTag: (tag: string) => void;
  /** Clear every active hashtag — show all events again. */
  clearActiveTags: () => void;
  /** True while events are being fetched and/or decrypted from relays. */
  eventsLoading: boolean;
  /** The date the calendar view is currently centered on. */
  currentDate: Date;
  /** Current calendar view mode: month, week, or day. */
  viewMode: ViewMode;
  /** Navigate the calendar view to a specific date. */
  setCurrentDate: (d: Date) => void;
  /** Switch between month / week / day view. */
  setViewMode: (m: ViewMode) => void;
  /** Toggle a calendar's visibility on/off by its d-tag. */
  toggleCalendar: (dTag: string) => void;
  /** Create a new personal (private) calendar. */
  createCalendar: (title: string, color?: string) => Promise<void>;
  /** Create a new shared calendar with AES-256-GCM encryption. */
  createSharedCalendar: (title: string, color?: string) => Promise<void>;
  /** Replace the event coordinate list on a calendar collection. */
  updateCalendarEvents: (calDTag: string, eventCoords: string[]) => Promise<void>;
  /** Return all events belonging to a recurring series, sorted by start date. */
  getSeriesEvents: (seriesId: string) => CalendarEvent[];
  /** Rename a calendar and re-publish to relays. */
  renameCalendar: (dTag: string, newTitle: string) => Promise<void>;
  /** Change a calendar's display color and re-publish to relays. */
  recolorCalendar: (dTag: string, newColor: string) => Promise<void>;
  /** Delete a calendar and publish a kind-5 deletion event. */
  deleteCalendar: (dTag: string) => Promise<void>;
  /** Reorder calendars in the sidebar (local-only, not persisted to relays). */
  reorderCalendars: (orderedDTags: string[]) => void;
  /** Trigger an incremental refresh from relays (debounced). */
  refreshEvents: () => Promise<void>;
  /** Reset the `since` cursor and do a full re-fetch from relays. */
  forceFullRefresh: () => Promise<void>;
  /** Delete an event optimistically and publish a kind-5 deletion. */
  deleteEvent: (event: CalendarEvent) => Promise<void>;
  /** Delete every event in the given series, optimistically + kind-5 deletions. */
  deleteSeries: (seriesId: string) => Promise<void>;
  /** Rename a hashtag everywhere it appears. Re-publishes each affected event. */
  renameTag: (oldTag: string, newTag: string) => Promise<void>;
  /** Remove a hashtag from every event that carries it. Re-publishes each. */
  deleteTag: (tag: string) => Promise<void>;
  /** Rename a location everywhere it appears. Case-insensitive match. */
  renameLocation: (oldLoc: string, newLoc: string) => Promise<void>;
  /** Clear the location field on every event that carries this value. */
  deleteLocation: (loc: string) => Promise<void>;
  /** Move an event to a new start time, preserving duration, and re-publish. */
  moveEvent: (event: CalendarEvent, newStart: Date) => Promise<void>;
  // ── Sharing (operations that need calendar UI state) ──
  /** Remove a member, revoke their key, rotate the AES key, and re-encrypt. */
  removeMember: (calDTag: string, memberPubkey: string) => Promise<void>;
  /** Convert an existing private calendar into a shared calendar. */
  convertToShared: (calDTag: string) => Promise<void>;
  /** Leave a shared calendar: key cleanup (SharingContext) + UI removal. */
  leaveSharedCalendarAndCleanup: (calDTag: string) => Promise<void>;
  /** Add an event to state immediately (before relay confirmation). */
  addEventOptimistic: (event: CalendarEvent) => void;
  /** Add several events at once (used by .ics import) and publish the ones
   *  that belong on a public/shared calendar. Private events stay local and
   *  are persisted by the Blossom snapshot like any other private event. */
  addEventsBulk: (events: CalendarEvent[]) => Promise<void>;
  /** Read-only external calendars the user subscribed to. */
  subscriptions: CalendarSubscription[];
  /** Subscribe to an ICS feed by URL. Fetches immediately so a bad/CORS-blocked
   *  URL fails at the moment the user adds it. */
  subscribeToCalendar: (url: string, name?: string) => Promise<void>;
  /** Stop following a feed and drop its cached events. */
  unsubscribeFromCalendar: (id: string) => Promise<void>;
  /** Show/hide a subscription's events without removing it. */
  toggleSubscription: (id: string) => Promise<void>;
  /** Re-fetch one subscription now. */
  refreshSubscription: (id: string) => Promise<void>;
  /** Re-fetch every enabled subscription whose poll interval has elapsed. */
  refreshDueSubscriptions: (force?: boolean) => Promise<void>;
  /** Tombstones for events deleted locally or on another device. Kept in
   *  state so they survive cross-device merges — without them, a delete
   *  can be silently resurrected when another device's snapshot still
   *  contains the event. Filtered from UI by default. */
  eventTombstones: CalendarEvent[];
  /** Replace in-memory calendar state wholesale. Called on snapshot restore.
   *  Tombstones in the input array are split off into eventTombstones. */
  applySnapshot: (events: CalendarEvent[], calendars: CalendarCollection[]) => void;
  /** sha256 of the Blossom snapshot this tab last loaded or saved. Consumed
   *  by useAutoBackup to detect concurrent writes from other devices. */
  lastRemoteSha: string | null;
  setLastRemoteSha: (sha: string | null) => void;
  /** True when the user has no calendars and needs to create their first one. */
  needsCalendarSetup: boolean;
  /** Create the user's first calendar during onboarding. */
  completeCalendarSetup: (name: string) => Promise<void>;
  /** Number of events that failed to decrypt in the last refresh. */
  decryptionErrors: number;
  /** Error message from the last failed relay sync, or null if healthy. */
  syncError: string | null;
  /** Number of undoable operations available (0 means Ctrl+Z is a no-op). */
  undoDepth: number;
  /** Number of redoable operations available. */
  redoDepth: number;
  /** Human-readable description of the action that would be undone next. */
  undoPreview: string | null;
  /** Human-readable description of the action that would be redone next. */
  redoPreview: string | null;
  /** Pop and replay the most recent undoable operation. */
  undo: () => Promise<void>;
  /** Pop and replay the most recent redoable operation. */
  redo: () => Promise<void>;
  /** Manually queue an undoable operation (for callers that own their own
   *  save paths, e.g. EventModal for event create/edit). */
  pushUndoEntry: (op: { description: string; undo: () => Promise<void>; redo: () => Promise<void> }) => void;
}

// UndoableOperation is now defined in useUndoRedo (see hooks/useUndoRedo.ts).
// Local pushUndo calls match the same shape; no re-import needed because
// usage is always inline {description, undo, redo} object literals.

const CalendarContext = createContext<CalendarContextValue | null>(null);

export function useCalendar() {
  const ctx = useContext(CalendarContext);
  if (!ctx)
    throw new Error("useCalendar must be used within CalendarProvider");
  return ctx;
}

// ── Helper: sign+publish with optional encryption ──────────────────────

/**
 * Sign and publish a Nostr event with an encryption decision tree:
 *
 * 1. If `sharedKey` + `sharedCalDTag` are provided, encrypt the event payload
 *    with AES-256-GCM (symmetric shared calendar encryption). The original
 *    kind is stored inside the ciphertext, and the published kind becomes
 *    KIND_APP_DATA (30078) with a `shared-cal` tag for routing.
 *
 * 2. Else if `encrypt` is true and a NIP-44-capable `signer` is available,
 *    encrypt the payload with NIP-44 (asymmetric, user-to-self). The original
 *    kind is likewise wrapped inside KIND_APP_DATA.
 *
 * 3. Otherwise, publish as plaintext with the original kind. This path is only
 *    taken for explicitly public calendars.
 *
 * After encryption (or not), the event is signed via the signer and published
 * to the user's relay set.
 */
type SignedNostrEvent = {
  id: string; pubkey: string; created_at: number; kind: number;
  tags: string[][]; content: string; sig: string;
};
type SignEventFn = (e: { kind: number; created_at: number; tags: string[][]; content: string }) => Promise<SignedNostrEvent>;
type PublishEventFn = (e: SignedNostrEvent) => Promise<void>;

/** Encrypt and sign an event, returning the signed event without publishing it.
 *  Used by bulk re-encryption flows so signing is sequential (preserving NIP-07
 *  UX) but publishing can be batched in parallel afterward. */
async function prepareSignedEvent(
  pubkey: string,
  kind: number,
  tags: string[][],
  content: string,
  encrypt: boolean,
  signEvent: SignEventFn,
  signer: NostrSigner | null,
  sharedKey?: CryptoKey,
  sharedCalDTag?: string
): Promise<SignedNostrEvent> {
  const dTag = tags.find((t) => t[0] === "d")?.[1] || generateDTag();
  let finalTags = tags;
  let finalContent = content;
  let finalKind = kind;

  if (sharedKey && sharedCalDTag) {
    const encrypted = await encryptEventWithSharedKey(sharedKey, sharedCalDTag, kind, dTag, tags, content);
    finalTags = encrypted.tags;
    finalContent = encrypted.content;
    finalKind = encrypted.kind;
  } else if (encrypt && signer) {
    const encrypted = await encryptEvent(pubkey, kind, dTag, tags, content, signer);
    finalTags = encrypted.tags;
    finalContent = encrypted.content;
    finalKind = encrypted.kind;
  }

  return signEvent({
    kind: finalKind,
    created_at: Math.floor(Date.now() / 1000),
    tags: finalTags,
    content: finalContent,
  });
}

async function signAndPublish(
  pubkey: string,
  kind: number,
  tags: string[][],
  content: string,
  encrypt: boolean,
  signEvent: SignEventFn,
  publishEvent: PublishEventFn,
  signer: NostrSigner | null,
  sharedKey?: CryptoKey,
  sharedCalDTag?: string
) {
  // Private-personal (encrypted, not part of a shared calendar) data
  // never hits the relays. It lives in the Blossom snapshot only;
  // cross-device sync is handled by watchPointer. Skip the whole
  // sign-and-publish hop — saves the signer round-trip too.
  if (encrypt && !sharedKey) return;
  const signed = await prepareSignedEvent(pubkey, kind, tags, content, encrypt, signEvent, signer, sharedKey, sharedCalDTag);
  await publishEvent(signed);
}

/** Build the full NIP-52 tag array from a CalendarEvent (shared by move, convert, re-encrypt). */
function buildEventTags(e: CalendarEvent): string[][] {
  if (e.allDay) {
    return buildDateEventTags({
      dTag: e.dTag, title: e.title,
      startDate: formatDateTag(e.start),
      endDate: e.end ? formatDateTag(e.end) : undefined,
      location: e.location, link: e.link,
      hashtags: e.hashtags.length > 0 ? e.hashtags : undefined,
      calendarRefs: e.calendarRefs.length > 0 ? e.calendarRefs : undefined,
      seriesId: e.seriesId, notify: e.notify,
      recurrence: e.recurrence,
    });
  }
  return buildTimeEventTags({
    dTag: e.dTag, title: e.title,
    startUnix: Math.floor(e.start.getTime() / 1000),
    endUnix: e.end ? Math.floor(e.end.getTime() / 1000) : undefined,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    location: e.location, link: e.link,
    hashtags: e.hashtags.length > 0 ? e.hashtags : undefined,
    calendarRefs: e.calendarRefs.length > 0 ? e.calendarRefs : undefined,
    seriesId: e.seriesId, notify: e.notify,
    recurrence: e.recurrence,
  });
}

// ── Provider ──────────────────────────────────────────────────────────

export function CalendarProvider({ children }: { children: ReactNode }) {
  const { pubkey, relays, signEvent, publishEvent, signer } = useNostr();
  const { shouldEncrypt, canPublish, primaryRelay, publicCalendars, icsProxy } = useSettings();
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [eventTombstones, setEventTombstones] = useState<CalendarEvent[]>([]);
  const [calendars, setCalendars] = useState<CalendarCollection[]>([]);
  const [subscriptions, setSubscriptions] = useState<CalendarSubscription[]>([]);
  const [subscribedEvents, setSubscribedEvents] = useState<CalendarEvent[]>([]);
  const [activeCalendarIds, setActiveCalendarIds] = useState<Set<string>>(
    new Set()
  );
  const [eventsLoading, setEventsLoading] = useState(true);
  const [lastRemoteSha, setLastRemoteSha] = useState<string | null>(null);
  const [deletedDTags, setDeletedDTags] = useState<Set<string>>(new Set());
  const [currentDate, setCurrentDate] = useState(new Date());
  const [viewMode, setViewMode] = useState<ViewMode>("upcoming");
  const [needsCalendarSetup, setNeedsCalendarSetup] = useState(false);
  const [decryptionErrors, setDecryptionErrors] = useState(0);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [activeTags, setActiveTagsState] = useState<Set<string>>(new Set());
  const setActiveTags = useCallback((tags: Set<string>) => {
    setActiveTagsState(new Set(tags));
  }, []);
  const toggleActiveTag = useCallback((tag: string) => {
    setActiveTagsState((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  }, []);
  const clearActiveTags = useCallback(() => {
    setActiveTagsState(new Set());
  }, []);
  // Undo/redo — extracted to apps/planner/src/hooks/useUndoRedo for
  // testability. Behavior is identical: 20-entry cap, replay re-entry
  // guard, synchronous ref mirror. See the hook for full notes.
  const {
    pushUndo,
    undo,
    redo,
    clear: clearUndoStacks,
    undoDepth,
    redoDepth,
    undoPreview,
    redoPreview,
  } = useUndoRedo();

  // ── Sharing state (from SharingContext) ──────────────────────────
  const {
    sharedKeys,
    calendarMembers,
    setSharedKeys,
    setCalendarMembers,
    sharedKeysRef,
    keyRotatingRef,
    loadSharedKeysFromNostr,
    getSharedKeyForCalendars,
    leaveSharedCalendar,
  } = useSharing();

  // Track last fetch time for incremental sync
  const lastFetchRef = useRef<number>(0);
  const eventsRef = useRef<CalendarEvent[]>([]);
  const calendarsRef = useRef<CalendarCollection[]>([]);
  const deletedDTagsRef = useRef<Set<string>>(new Set());
  /** Guard so detached async work (e.g. migration cleanup) stops if the provider unmounts. */
  const mountedRef = useRef(true);
  // Debounce rapid refresh calls
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  /** Guard against concurrent doRefresh calls (e.g. effect + manual trigger). */
  const refreshingRef = useRef(false);
  /** Stable ref to the latest doRefresh so the login effect always calls the
   *  current version without needing doRefresh in its dependency array. */
  const doRefreshRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const allTags = useMemo(() => {
    const tagSet = new Set<string>();
    for (const e of events) {
      for (const t of e.hashtags) tagSet.add(t);
    }
    return [...tagSet].sort();
  }, [events]);

  const tagsByUsage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of events) {
      for (const t of e.hashtags) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([tag]) => tag);
  }, [events]);

  // Event locations behave like a free-text field but users often repeat the
  // same venues ("Office", "Home gym", a full street address). Tallying
  // usage turns that repetition into a quick-pick list in the event form.
  // Case-insensitive dedup: the key is lowercased, but we keep the first
  // original spelling we saw so "Home" doesn't lowercase to "home" on screen.
  const locationsByUsage = useMemo(() => {
    const counts = new Map<string, { display: string; count: number }>();
    for (const e of events) {
      const loc = e.location?.trim();
      if (!loc) continue;
      const key = loc.toLowerCase();
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { display: loc, count: 1 });
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count)
      .map((entry) => entry.display);
  }, [events]);

  // Clear mountedRef on unmount so detached async work (migration cleanup) bails out.
  useEffect(() => () => { mountedRef.current = false; }, []);

  // Keep stable refs in sync with state so doRefresh can read latest values
  // without closing over the state (which would add them to its dep array).
  useEffect(() => { eventsRef.current = events; }, [events]);
  useEffect(() => { calendarsRef.current = calendars; }, [calendars]);
  useEffect(() => { deletedDTagsRef.current = deletedDTags; }, [deletedDTags]);

  // ── Durable local persistence (data-loss safety net) ─────────────────
  // Mirror events + calendars to IndexedDB a beat after any change, WITHOUT
  // waiting on a relay refresh (which only caches on a successful sync) or the
  // 10 s Blossom autosave (whose pagehide flush can't finish an async upload).
  // This is what makes an edit made moments before the app is closed survive a
  // reload: on next login the restore MERGES this cache with the Blossom
  // snapshot (see CalendarApp), so nothing made "right before leaving" is lost.
  const cacheWriteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!pubkey || eventsLoading) return;
    // Never overwrite a good cache with an empty set during the brief
    // empty-state window right after login and before restore populates.
    if (events.length === 0 && calendars.length === 0) return;
    if (cacheWriteTimer.current) clearTimeout(cacheWriteTimer.current);
    const pk = pubkey;
    cacheWriteTimer.current = setTimeout(() => {
      void cacheCalendarData(pk, eventsRef.current, calendarsRef.current);
    }, 1500);
    return () => { if (cacheWriteTimer.current) clearTimeout(cacheWriteTimer.current); };
  }, [events, calendars, pubkey, eventsLoading]);

  // Best-effort immediate flush when the tab is hidden or torn down, so a
  // change made in the last second before closing still reaches IndexedDB
  // (a local write is far likelier to land during pagehide than a network
  // upload). Complements the debounced write above.
  useEffect(() => {
    if (!pubkey) return;
    const pk = pubkey;
    const flush = () => {
      if (eventsRef.current.length === 0 && calendarsRef.current.length === 0) return;
      void cacheCalendarData(pk, eventsRef.current, calendarsRef.current);
    };
    const onHide = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [pubkey]);

  // ── One-time recovery + cleanup: malformed .ics imports ──────────────
  //
  // Builds before this one published imports as plaintext NIP-52 kinds
  // (31922/31923) whose content was really NIP-44 ciphertext and whose only
  // tags were `d` + `encrypted=nip44`. The app could never read them back
  // (private data is normally Blossom-only), so users lost imported events.
  //
  // The ciphertext is still decryptable by its owner, so this pass *recovers*
  // each event into local state first, then publishes kind-5 deletions for the
  // malformed relay copies. Runs once per pubkey; skipped entirely when NIP-44
  // isn't available so we never delete data we can't rescue.
  useEffect(() => {
    if (!pubkey || !signer || !isNip44Available(signer)) return;
    const key = `planner-recovered-malformed-imports-${pubkey}`;
    try {
      if (localStorage.getItem(key)) return;
    } catch { /* private mode — attempt the cleanup anyway */ }
    let cancelled = false;
    (async () => {
      try {
        const raw = await queryEvents(relays, {
          kinds: [KIND_DATE_EVENT, KIND_TIME_EVENT],
          authors: [pubkey],
          limit: 1000,
        });
        const junk = raw.filter((e) => e.pubkey === pubkey && isEncryptedEvent(e.tags));
        if (junk.length === 0) {
          lsSet(key, "1");
          return;
        }

        // 1. Recover: decrypt each malformed event back into a real one.
        const recovered: CalendarEvent[] = [];
        for (const e of junk) {
          if (cancelled) return;
          const dTag = e.tags.find((t) => t[0] === "d")?.[1];
          if (!dTag) continue;
          try {
            const decrypted = await decryptEvent(pubkey, e.content, e.kind, dTag, signer);
            const parsed = parseCalendarEvent({
              ...e,
              kind: decrypted.kind,
              tags: decrypted.tags,
              content: decrypted.content,
            });
            if (!parsed) continue;
            // Don't resurrect a duplicate the user already re-imported.
            const alreadyHave = eventsRef.current.some(
              (existing) =>
                existing.title.toLowerCase() === parsed.title.toLowerCase() &&
                existing.start.getTime() === parsed.start.getTime()
            );
            if (!alreadyHave) recovered.push(parsed);
          } catch (err) {
            log.warn("malformed-import recovery: could not decrypt", dTag, err);
          }
        }
        if (cancelled) return;
        if (recovered.length > 0) {
          // Private by construction (no calendar refs) → local state + Blossom.
          await addEventsBulk(recovered);
          // Also seed the offline cache: if the Blossom snapshot restore lands
          // after this pass it merges cache + remote, and without this write the
          // recovered events would be dropped by the replace.
          void cacheCalendarData(
            pubkey,
            [...eventsRef.current, ...recovered],
            calendarsRef.current
          );
          log.info("recovered", recovered.length, "previously unreadable imported events");
        }

        // 2. Clean up the malformed relay copies.
        let published = 0;
        for (const e of junk) {
          if (cancelled) return;
          const dTag = e.tags.find((t) => t[0] === "d")?.[1];
          if (!dTag) continue;
          try {
            const del = await signEvent({
              kind: 5,
              created_at: Math.floor(Date.now() / 1000),
              tags: [["a", `${e.kind}:${pubkey}:${dTag}`], ["reason", "malformed-import"]],
              content: "cleanup: malformed encrypted calendar event",
            });
            await publishEvent(del);
            published++;
          } catch (err) {
            log.warn("malformed-import cleanup: could not delete", dTag, err);
          }
        }
        // Only mark done when every deletion went out; otherwise retry next login.
        if (!cancelled && published === junk.length) {
          lsSet(key, "1");
          if (published > 0) log.info("purged", published, "malformed imported events from relays");
        }
      } catch (err) {
        log.debug("malformed-import cleanup query failed:", err);
      }
    })();
    return () => { cancelled = true; };
    // addEventsBulk is stable enough for a one-shot pass; including it would
    // re-run the pass whenever the callback identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pubkey, relays, signer, signEvent, publishEvent]);

  // Re-load deletedDTags from localStorage whenever the logged-in user changes.
  // The useState initialiser only runs once on mount; without this effect, if
  // user A logs out and user B logs in within the same session, user A's
  // deletion set would shadow user B's events.
  useEffect(() => {
    if (!pubkey) {
      setDeletedDTags(new Set());
      return;
    }
    try {
      // Use sessionStorage for ephemeral deletion cache (kind 5 events on relays
      // are the canonical source; this is just a client-side hint). Falls back to
      // localStorage for migration from older versions.
      const raw = sessionStorage.getItem(`nostr-planner-deleted-${pubkey}`)
        || localStorage.getItem(`nostr-planner-deleted-${pubkey}`);
      setDeletedDTags(raw ? new Set(JSON.parse(raw)) : new Set());
    } catch {
      setDeletedDTags(new Set());
    }
  }, [pubkey]);

  const defaultCalendarId = calendars.length > 0 ? calendars[0].dTag : null;

  // ── External calendar subscriptions (read-only, never published) ──────
  //
  // Subscribed feeds are expanded into read-only CalendarEvents over a rolling
  // window. They are deliberately kept OUT of `events`: they must not enter the
  // Blossom snapshot, must not be published, and must not be editable. They are
  // appended to `filteredEvents` at render time instead.

  /** Mirror of `subscriptions` readable from async callbacks. */
  const subscriptionsRef = useRef<CalendarSubscription[]>([]);
  /** Ids with a fetch in flight, so a timer tick can't double-fetch a feed. */
  const refreshInFlightRef = useRef<Set<string>>(new Set());

  /** Re-expand every stored feed body into instances (works offline). */
  const reexpandSubscriptions = useCallback((subs: CalendarSubscription[]): CalendarEvent[] => {
    const out: CalendarEvent[] = [];
    for (const sub of subs) {
      if (!sub.raw) continue;
      try {
        out.push(...buildSubscriptionEvents(sub, sub.raw));
      } catch (err) {
        log.warn("subscription expansion failed for", redactUrl(sub.url), err);
      }
    }
    return out;
  }, []);

  /** Replace the subscription list + rebuild their events in one pass. */
  const applySubscriptions = useCallback((next: CalendarSubscription[]) => {
    subscriptionsRef.current = next;
    setSubscriptions(next);
    setSubscribedEvents(reexpandSubscriptions(next));
  }, [reexpandSubscriptions]);

  /** Fetch one feed, persist the outcome (including errors), return the row. */
  const refreshOneSubscription = useCallback(async (
    sub: CalendarSubscription
  ): Promise<CalendarSubscription> => {
    if (refreshInFlightRef.current.has(sub.id)) return sub;
    refreshInFlightRef.current.add(sub.id);
    const now = Date.now();
    try {
      const res = await fetchIcs({
        url: sub.url,
        proxy: icsProxy,
        etag: sub.etag,
        lastModified: sub.lastModified,
      });
      if (res.notModified && sub.raw) {
        const unchanged: CalendarSubscription = {
          ...sub,
          lastFetchedAt: now,
          lastError: undefined,
          etag: res.etag ?? sub.etag,
          lastModified: res.lastModified ?? sub.lastModified,
        };
        if (pubkey) await saveSubscription(pubkey, unchanged);
        return unchanged;
      }
      if (!res.text) throw new Error("The feed returned no data");
      const updated: CalendarSubscription = {
        ...sub,
        raw: res.text,
        etag: res.etag,
        lastModified: res.lastModified,
        lastFetchedAt: now,
        lastError: undefined,
        refreshMins: refreshMinsFromFeed(res.text),
      };
      updated.eventCount = buildSubscriptionEvents(updated, res.text).length;
      if (pubkey) await saveSubscription(pubkey, updated);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("subscription refresh failed:", redactUrl(sub.url), message);
      const failed: CalendarSubscription = { ...sub, lastError: message, lastFetchedAt: now };
      if (pubkey) await saveSubscription(pubkey, failed);
      return failed;
    } finally {
      refreshInFlightRef.current.delete(sub.id);
    }
  }, [icsProxy, pubkey]);

  const refreshSubscription = useCallback(async (id: string) => {
    const sub = subscriptionsRef.current.find((s) => s.id === id);
    if (!sub) return;
    const updated = await refreshOneSubscription(sub);
    applySubscriptions(subscriptionsRef.current.map((s) => (s.id === id ? updated : s)));
    if (updated.lastError) throw new Error(updated.lastError);
  }, [applySubscriptions, refreshOneSubscription]);

  const refreshDueSubscriptions = useCallback(async (force = false) => {
    const now = Date.now();
    const due = subscriptionsRef.current.filter((s) => {
      if (!s.enabled) return false;
      if (force) return true;
      if (!s.lastFetchedAt) return true;
      return now - s.lastFetchedAt >= (s.refreshMins || DEFAULT_REFRESH_MINS) * 60_000;
    });
    for (const sub of due) {
      const updated = await refreshOneSubscription(sub);
      applySubscriptions(
        subscriptionsRef.current.map((s) => (s.id === updated.id ? updated : s))
      );
    }
  }, [applySubscriptions, refreshOneSubscription]);

  const subscribeToCalendar = useCallback(async (url: string, name?: string) => {
    const trimmed = url.trim();
    if (!isFetchableUrl(trimmed)) throw new Error("Enter an http(s) calendar URL");
    if (subscriptionsRef.current.some((s) => s.url === trimmed)) {
      throw new Error("You're already subscribed to that calendar");
    }
    // Fetch before persisting: a CORS-blocked or invalid URL should fail at
    // the moment the user adds it, not silently appear and never update.
    const res = await fetchIcs({ url: trimmed, proxy: icsProxy });
    if (!res.text) throw new Error("The feed returned no data");

    const id = generateDTag().slice(0, 16);
    const sub: CalendarSubscription = {
      id,
      url: trimmed,
      name: name?.trim() || subscriptionNameFromFeed(trimmed, res.text),
      color: CALENDAR_COLORS[subscriptionsRef.current.length % CALENDAR_COLORS.length],
      enabled: true,
      refreshMins: refreshMinsFromFeed(res.text),
      etag: res.etag,
      lastModified: res.lastModified,
      lastFetchedAt: Date.now(),
      raw: res.text,
    };
    sub.eventCount = buildSubscriptionEvents(sub, res.text).length;
    if (pubkey) await saveSubscription(pubkey, sub);
    applySubscriptions([...subscriptionsRef.current, sub]);
  }, [applySubscriptions, icsProxy, pubkey]);

  const unsubscribeFromCalendar = useCallback(async (id: string) => {
    if (pubkey) await removeSubscriptionRow(pubkey, id);
    applySubscriptions(subscriptionsRef.current.filter((s) => s.id !== id));
  }, [applySubscriptions, pubkey]);

  const toggleSubscription = useCallback(async (id: string) => {
    const sub = subscriptionsRef.current.find((s) => s.id === id);
    if (!sub) return;
    const updated = { ...sub, enabled: !sub.enabled };
    if (pubkey) await saveSubscription(pubkey, updated);
    applySubscriptions(subscriptionsRef.current.map((s) => (s.id === id ? updated : s)));
  }, [applySubscriptions, pubkey]);

  // Load subscriptions on login, re-expand offline, then refresh anything due.
  useEffect(() => {
    if (!pubkey) {
      subscriptionsRef.current = [];
      setSubscriptions([]);
      setSubscribedEvents([]);
      return;
    }
    let cancelled = false;
    void loadSubscriptions(pubkey).then((subs) => {
      if (cancelled) return;
      applySubscriptions(subs);
      void refreshDueSubscriptions();
    });
    return () => { cancelled = true; };
  }, [pubkey, applySubscriptions, refreshDueSubscriptions]);

  // Poll loop: a cheap 5-minute tick that only fetches feeds whose own refresh
  // interval has elapsed. Also catches up on focus/visibility after sleep.
  useEffect(() => {
    if (!pubkey) return;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      void refreshDueSubscriptions();
    };
    const interval = setInterval(tick, 5 * 60_000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, [pubkey, refreshDueSubscriptions]);

  /** Subscription events whose calendar is currently enabled. */
  const visibleSubscribedEvents = useMemo(() => {
    if (subscribedEvents.length === 0) return [];
    const enabled = new Set(subscriptions.filter((s) => s.enabled).map((s) => s.id));
    if (enabled.size === 0) return [];
    return subscribedEvents.filter((e) => e.sourceId && enabled.has(e.sourceId));
  }, [subscribedEvents, subscriptions]);

  const filteredEvents = useMemo(() => {
    const calendarFiltered = calendars.length === 0
      ? events
      : events.filter((e) => {
          if (e.calendarRefs.length === 0) {
            return defaultCalendarId
              ? activeCalendarIds.has(defaultCalendarId)
              : true;
          }
          return e.calendarRefs.some((ref) => activeCalendarIds.has(ref));
        });
    // Subscription events are appended after the calendar filter: they belong
    // to a feed, not to a calendar collection, so `activeCalendarIds` must not
    // hide them. Their own enabled flag is handled above.
    const combined = visibleSubscribedEvents.length > 0
      ? [...calendarFiltered, ...visibleSubscribedEvents]
      : calendarFiltered;
    if (activeTags.size === 0) return combined;
    // OR logic: an event matches if it carries at least one of the active
    // tags. Users typically want "show me work OR personal" rather than
    // "events tagged BOTH work AND personal", which is rarely useful.
    return combined.filter((e) =>
      e.hashtags.some((t) => activeTags.has(t))
    );
  }, [events, calendars, activeCalendarIds, defaultCalendarId, activeTags, visibleSubscribedEvents]);

  // ── Refresh ────────────────────────────────────────────────────────

  const doRefresh = useCallback(async () => {
    if (!pubkey) return;
    // Skip refresh while a key-rotation is in progress: events are being
    // re-encrypted with the new key and publishing to relays. A refresh now
    // would attempt to decrypt with the new in-memory key against old ciphertext
    // still on the relay, causing spurious decryption errors.
    if (keyRotatingRef.current) {
      log.debug("skipping refresh — key rotation in progress");
      return;
    }
    // Prevent concurrent refresh calls (e.g. useEffect + manual trigger racing)
    if (refreshingRef.current) {
      log.debug("skipping refresh — already in progress");
      return;
    }
    refreshingRef.current = true;
    const isFirstLoad = lastFetchRef.current === 0 && calendarsRef.current.length === 0;
    setEventsLoading(true);
    setSyncError(null);
    log.time("refresh");

    try {
      // ── Phase 1: Load shared keys ──────────────────────────────────
      // Fetch/refresh AES-256-GCM shared calendar keys from Nostr
      // (own key backups, member lists, and incoming invitations).
      // Must complete before decryption so all keys are available.
      // Returns the freshly loaded keys directly so the decryption passes
      // below always use the latest keys, not a potentially stale state snapshot.
      const freshKeys = await loadSharedKeysFromNostr();
      log.debug("shared keys loaded");

      // Read current sharedCalOwners from localStorage (may have been updated above)
      const currentOwners = loadSharedCalOwners(pubkey);
      const foreignOwners = [...new Set(currentOwners.values())].filter(
        (o) => o !== pubkey
      );

      const sinceFilter = lastFetchRef.current > 0
        ? { since: lastFetchRef.current - 60 }
        : {};

      // ── Phase 2: Parallel relay queries ─────────────────────────────
      // Three queries run concurrently:
      //   a) Plaintext NIP-52 calendar kinds (31922, 31923, 31924)
      //   b) Kind 30078 app-data (contains NIP-44 or AES-GCM encrypted events)
      //   c) Kind 5 deletion events
      // All queries are scoped to the user + any shared-calendar foreign owners.
      //
      // Skip the whole block when the user has zero public calendars AND
      // zero shared calendars. Private-personal data has lived exclusively
      // in the Blossom snapshot since v1.16.4b, so the relay has nothing
      // we need (the kind-30078 query in particular pulls 100s of events
      // from every other app that ever wrote app-data for this pubkey —
      // wasteful, noisy, and we throw it all away client-side). Callers
      // still get well-formed empty arrays so the downstream
      // merge/decrypt pipeline runs and clears the loading state.
      const authorList = [pubkey, ...foreignOwners];
      const hasRelayBackedCalendars = publicCalendars.size > 0 || freshKeys.size > 0;
      const [rawCalendarEvents, rawAppData, rawDeletions]: [NostrEvent[], NostrEvent[], NostrEvent[]] =
        hasRelayBackedCalendars
          ? await Promise.all([
              queryEvents(relays, {
                kinds: [KIND_DATE_EVENT, KIND_TIME_EVENT, KIND_CALENDAR],
                authors: authorList,
                ...sinceFilter,
              }),
              queryEvents(relays, {
                kinds: [KIND_APP_DATA],
                authors: authorList,
                ...sinceFilter,
              }),
              queryEvents(relays, {
                kinds: [5],
                authors: authorList,
                ...sinceFilter,
              }),
            ])
          : [[], [], []];

      if (!hasRelayBackedCalendars) {
        log.info("doRefresh: no public or shared calendars — skipping relay event queries (Blossom snapshot is authoritative)");
      } else {
        log.debug("relay query complete:", rawCalendarEvents.length, "plaintext,", rawAppData.length, "app-data,", rawDeletions.length, "deletions");
      }

      // ── Phase 3: Filter non-calendar app-data ─────────────────────
      const rawEvents = [
        ...rawCalendarEvents,
        ...filterCalendarAppData(rawAppData),
      ];

      log.debug("after filtering:", rawEvents.length, "candidate events");
      lastFetchRef.current = Math.floor(Date.now() / 1000);

      // ── Phase 4: Remove deleted events ────────────────────────────
      const deletedCoords = buildDeletedCoords(rawDeletions, deletedDTagsRef.current);

      // ── Phase 5+6: Two-pass decrypt (calendars first, then events) ──
      // Treat as incremental whenever we have any in-memory state (e.g.
      // from IndexedDB or the Blossom materialized snapshot) so the relay
      // refresh MERGES onto that state rather than wiping it. Private
      // calendar events are Blossom-authoritative and never appear in
      // `rawEvents` — without the merge, every refresh would nuke them.
      const hasPriorState = eventsRef.current.length > 0 || calendarsRef.current.length > 0;
      const decryptResult = await decryptCalendarData({
        rawEvents,
        deletedCoords,
        pubkey,
        signer,
        sharedKeys: freshKeys,
        existingEvents: eventsRef.current,
        existingCalendars: calendarsRef.current,
        isIncremental: !!sinceFilter.since || hasPriorState,
      });

      if (decryptResult.calendars.length > 0) {
        setCalendars(decryptResult.calendars);
        setActiveCalendarIds(new Set(decryptResult.calendars.map((c) => c.dTag)));
      } else if (isFirstLoad && decryptResult.decryptErrors === 0) {
        // Only prompt for calendar setup if we truly found zero calendars AND
        // decryption didn't fail. If decrypt errors > 0, encrypted calendars
        // may exist but we couldn't read them (e.g. remote signer timeout).
        setNeedsCalendarSetup(true);
      }
      // Only surface the "failed to decrypt" banner when NO event decrypted.
      // A working signer that can decrypt some events but hits one permanently
      // corrupt event (seen on nos2x for specific NIP-44 payloads that Amber
      // handles fine) would otherwise trip the banner forever.
      setDecryptionErrors(
        decryptResult.decryptSuccesses > 0 ? 0 : decryptResult.decryptErrors,
      );
      setEvents(decryptResult.events);

      // Persist to IndexedDB for offline access on next load
      void cacheCalendarData(pubkey, decryptResult.events, decryptResult.calendars.length > 0 ? decryptResult.calendars : calendarsRef.current);

      // ── Phase 7: Migration cleanup ────────────────────────────────
      // One-time migration: delete old unencrypted events from relays (fire-and-forget).
      // Publishes kind-5 deletions for any plaintext NIP-52 events that now
      // exist in encrypted form, preventing schedule leaks on public relays.
      // localStorage is only marked done AFTER the loop completes so that
      // an interrupted cleanup (tab close, network failure) will be retried.
      // Only run on a FULL refresh (no `since` filter). On an incremental
      // refresh `rawEvents` is just the recent window, so `hasEncryptedVersion`
      // would be computed against partial data and could delete a plaintext
      // event whose encrypted twin simply wasn't in this window — a real
      // schedule-leak/data-loss risk given the one-shot localStorage flag.
      const cleanupKey = `planner-cleaned-unencrypted-${pubkey}`;
      if (!sinceFilter.since && !localStorage.getItem(cleanupKey)) {
        const staleEvents = rawEvents.filter((e) => {
          if (e.pubkey !== pubkey) return false;
          if (isEncryptedEvent(e.tags) || isSharedEncryptedEvent(e.tags)) return false;
          return e.kind === KIND_DATE_EVENT || e.kind === KIND_TIME_EVENT || e.kind === KIND_CALENDAR;
        });
        (async () => {
          // Filter to events that need deletion
          const toDelete = staleEvents.filter((e) => {
            const eTag = e.tags.find((t) => t[0] === "d")?.[1];
            if (!eTag) return false;
            if (e.kind === KIND_CALENDAR && decryptResult.calendars.some((c) => c.dTag === eTag)) return false;
            if (e.kind !== KIND_CALENDAR) {
              const hasEncryptedVersion = decryptResult.events.some((de) => de.dTag === eTag);
              if (!hasEncryptedVersion) return false;
            }
            return true;
          });

          // Sign sequentially (NIP-07 needs one popup at a time), then publish in batches
          const signed: SignedNostrEvent[] = [];
          for (const e of toDelete) {
            if (!mountedRef.current) return;
            const eTag = e.tags.find((t) => t[0] === "d")![1];
            try {
              signed.push(await signEvent({
                kind: 5,
                created_at: Math.floor(Date.now() / 1000),
                tags: [["a", `${e.kind}:${pubkey}:${eTag}`]],
                content: "cleanup: remove old unencrypted event",
              }));
            } catch (err) {
              log.warn("migration cleanup: failed to sign deletion for", eTag, err);
            }
          }
          if (!mountedRef.current) return;

          // Publish in parallel batches of 10
          let cleaned = 0;
          const BATCH = 10;
          for (let i = 0; i < signed.length; i += BATCH) {
            if (!mountedRef.current) return;
            const batch = signed.slice(i, i + BATCH);
            const results = await Promise.allSettled(batch.map((s) => publishEvent(s)));
            cleaned += results.filter((r) => r.status === "fulfilled").length;
          }

          if (!mountedRef.current) return;
          // Only mark the migration done when every intended deletion actually
          // published (or there was nothing to delete). A partial failure
          // leaves the flag unset so the next full refresh retries, rather than
          // permanently leaving plaintext events leaking on public relays.
          const allDeleted = signed.length === toDelete.length && cleaned === signed.length;
          if (allDeleted) {
            lsSet(cleanupKey, "1");
            if (cleaned > 0) log.debug("migration cleanup: deleted", cleaned, "stale plaintext events");
          } else {
            log.warn(`migration cleanup incomplete (${cleaned}/${toDelete.length}) — will retry on next full refresh`);
          }
        })();
      }
      log.timeEnd("refresh");
    } catch (err) {
      log.error("refresh failed", err);
      setSyncError(`Relay sync failed: ${err instanceof Error ? err.message : String(err)}`);
      log.timeEnd("refresh");
    } finally {
      // Always clear the spinner, on every exit path. Doing it here (rather
      // than at the end of the try) guarantees a throw between setEventsLoading(true)
      // and the success path can't leave the UI stuck loading forever.
      setEventsLoading(false);
      refreshingRef.current = false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refs/setters from useSharing are stable
  }, [pubkey, relays, signer, signEvent, publishEvent, loadSharedKeysFromNostr]);

  // Keep the ref in sync so the login effect always calls the latest doRefresh
  useEffect(() => { doRefreshRef.current = doRefresh; }, [doRefresh]);

  // All callers coalesced into the current debounce window. When the window
  // fires we run ONE refresh and settle every waiter with its real outcome —
  // so a superseded caller that awaited refreshEvents() reflects the actual
  // refresh result instead of a misleading immediate "success".
  const pendingWaitersRef = useRef<Array<{ resolve: () => void; reject: (e: unknown) => void }>>([]);

  const refreshEvents = useCallback(async () => {
    return new Promise<void>((resolve, reject) => {
      pendingWaitersRef.current.push({ resolve, reject });
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(async () => {
        refreshTimerRef.current = null;
        const waiters = pendingWaitersRef.current;
        pendingWaitersRef.current = [];
        try {
          if (refreshPromiseRef.current) {
            await refreshPromiseRef.current;
          } else {
            const p = doRefresh();
            refreshPromiseRef.current = p;
            try { await p; } finally { refreshPromiseRef.current = null; }
          }
          for (const w of waiters) w.resolve();
        } catch (err) {
          for (const w of waiters) w.reject(err);
        }
      }, 500);
    });
  }, [doRefresh]);

  // ── Delete event ───────────────────────────────────────────────────

  const MAX_DELETED_TAGS = 5000;

  const persistDeletion = useCallback(
    (dTag: string) => {
      setDeletedDTags((prev) => {
        const next = new Set(prev);
        next.add(dTag);
        // Cap the set to prevent unbounded sessionStorage growth
        if (next.size > MAX_DELETED_TAGS) {
          const arr = [...next];
          const trimmed = arr.slice(arr.length - MAX_DELETED_TAGS);
          const capped = new Set(trimmed);
          if (pubkey) {
            try { sessionStorage.setItem(`nostr-planner-deleted-${pubkey}`, JSON.stringify([...capped])); } catch {}
          }
          return capped;
        }
        if (pubkey) {
          try { sessionStorage.setItem(`nostr-planner-deleted-${pubkey}`, JSON.stringify([...next])); } catch {}
        }
        return next;
      });
    },
    [pubkey]
  );

  // Restore a deleted event: removes it from the session-deletion set,
  // re-adds to in-memory state, and re-publishes for non-private events.
  // Undo works best for private calendars (Blossom-only) — for relay-backed
  // events a kind-5 was already broadcast, and some relays honor it permanently.
  const restoreEvent = useCallback(
    async (event: CalendarEvent) => {
      // Remove from deletion set
      setDeletedDTags((prev) => {
        const next = new Set(prev);
        next.delete(event.dTag);
        if (pubkey) {
          try { sessionStorage.setItem(`nostr-planner-deleted-${pubkey}`, JSON.stringify([...next])); } catch { /* ignore */ }
        }
        return next;
      });
      // Re-add to in-memory events
      setEvents((prev) => {
        const key = `${event.kind}:${event.pubkey}:${event.dTag}`;
        const filtered = prev.filter((e) => `${e.kind}:${e.pubkey}:${e.dTag}` !== key);
        return [...filtered, event];
      });
      // Re-publish for non-private
      const sharedKey = getSharedKeyForCalendars(event.calendarRefs);
      const isPrivate = !sharedKey && shouldEncrypt(event.calendarRefs);
      if (isPrivate) return;
      const tags = buildEventTags(event);
      await signAndPublish(
        pubkey!, event.kind, tags, event.content, false,
        signEvent, publishEvent, signer, sharedKey?.key, sharedKey?.calDTag
      );
    },
    [pubkey, signEvent, publishEvent, shouldEncrypt, getSharedKeyForCalendars, signer]
  );

  // Core deletion logic used by both the initial deleteEvent call and redo.
  // Does NOT push to the undo stack itself — callers manage that.
  const deleteEventInternal = useCallback(
    async (event: CalendarEvent) => {
      persistDeletion(event.dTag);
      setEvents((prev) => prev.filter((e) => e.dTag !== event.dTag));
      // Record a tombstone so cross-device merges respect the deletion.
      // Without this, if another device still has this event in its last
      // published snapshot, the next merge will resurrect it.
      const tombstone: CalendarEvent = { ...event, deleted: true, updatedAt: Date.now() };
      setEventTombstones((prev) => [
        ...prev.filter((t) => t.dTag !== event.dTag),
        tombstone,
      ]);
      const sharedKey = getSharedKeyForCalendars(event.calendarRefs);
      const isPrivate = !sharedKey && shouldEncrypt(event.calendarRefs);
      if (isPrivate) return;
      const publishedKind = sharedKey ? KIND_APP_DATA : event.kind;
      const tags: string[][] = [
        ["a", `${publishedKind}:${event.pubkey}:${event.dTag}`],
        ["reason", "user-deleted"],
      ];
      if (publishedKind !== event.kind) {
        tags.push(["a", `${event.kind}:${event.pubkey}:${event.dTag}`]);
      }
      const signed = await signEvent({
        kind: 5,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: "deleted",
      });
      await publishEvent(signed);
    },
    [signEvent, publishEvent, persistDeletion, shouldEncrypt, getSharedKeyForCalendars]
  );

  const deleteEvent = useCallback(
    async (event: CalendarEvent) => {
      const snapshot = { ...event };
      await deleteEventInternal(event);
      pushUndo({
        description: `Delete "${event.title}"`,
        undo: () => restoreEvent(snapshot),
        redo: () => deleteEventInternal(snapshot),
      });
    },
    [deleteEventInternal, restoreEvent, pushUndo]
  );

  // ── Delete entire series ───────────────────────────────────────────

  const deleteSeries = useCallback(
    async (seriesId: string) => {
      // Snapshot siblings before we mutate state — getSeriesEvents reads from
      // the current events closure, which is about to change.
      const siblings = eventsRef.current
        .filter((e) => e.seriesId === seriesId)
        .sort((a, b) => a.start.getTime() - b.start.getTime());
      if (siblings.length === 0) return;
      const snapshot = siblings.map((s) => ({ ...s }));
      const firstTitle = siblings[0].title;

      // 1. Optimistic UI: drop them all at once.
      for (const sib of siblings) persistDeletion(sib.dTag);
      const siblingTagSet = new Set(siblings.map((s) => s.dTag));
      setEvents((prev) => prev.filter((e) => !siblingTagSet.has(e.dTag)));
      // Tombstone each sibling so the deletion survives cross-device merges.
      const now = Date.now();
      const newTombstones: CalendarEvent[] = siblings.map((s) => ({
        ...s, deleted: true, updatedAt: now,
      }));
      setEventTombstones((prev) => [
        ...prev.filter((t) => !siblingTagSet.has(t.dTag)),
        ...newTombstones,
      ]);

      // 2. Relay-visible deletions. Private events (Blossom-only) don't need
      //    a kind-5; auto-backup picks up the new state on its debounce.
      const toPublish: SignedNostrEvent[] = [];
      for (const sib of siblings) {
        const sharedKey = getSharedKeyForCalendars(sib.calendarRefs);
        const isPrivate = !sharedKey && shouldEncrypt(sib.calendarRefs);
        if (isPrivate) continue;
        const publishedKind = sharedKey ? KIND_APP_DATA : sib.kind;
        const tags: string[][] = [
          ["a", `${publishedKind}:${sib.pubkey}:${sib.dTag}`],
          ["reason", "series-deleted"],
        ];
        if (publishedKind !== sib.kind) {
          tags.push(["a", `${sib.kind}:${sib.pubkey}:${sib.dTag}`]);
        }
        try {
          toPublish.push(await signEvent({
            kind: 5,
            created_at: Math.floor(Date.now() / 1000),
            tags,
            content: "series deleted",
          }));
        } catch (err) {
          log.warn("deleteSeries: sign failed for", sib.dTag, err);
        }
      }
      // Publish in parallel batches; the order of deletions doesn't matter.
      const BATCH = 10;
      for (let i = 0; i < toPublish.length; i += BATCH) {
        const batch = toPublish.slice(i, i + BATCH);
        await Promise.allSettled(batch.map((s) => publishEvent(s)));
      }

      pushUndo({
        description: `Delete series "${firstTitle}" (${snapshot.length})`,
        undo: async () => {
          for (const s of snapshot) await restoreEvent(s);
        },
        redo: async () => {
          for (const s of snapshot) await deleteEventInternal(s);
        },
      });
    },
    [signEvent, publishEvent, persistDeletion, shouldEncrypt, getSharedKeyForCalendars, restoreEvent, pushUndo, deleteEventInternal]
  );

  // ── Bulk event updates (shared by tag/location mutations) ─────────

  /** Apply a list of {original → updated} event pairs. Updates in-memory
   *  state for every pair, and re-publishes non-private events so relays +
   *  other devices pick up the change. Private events rely on the next
   *  auto-backup snapshot to propagate. Symmetric: call with swapped
   *  from/to pairs to undo. */
  const applyEventUpdates = useCallback(
    async (updates: CalendarEvent[]) => {
      if (!pubkey || updates.length === 0) return;
      const byDTag = new Map(updates.map((u) => [u.dTag, u]));
      setEvents((prev) =>
        prev.map((e) => {
          const u = byDTag.get(e.dTag);
          return u ? { ...u } : e;
        })
      );

      const toSign = updates.filter((e) => {
        const sharedKey = getSharedKeyForCalendars(e.calendarRefs);
        const isPrivate = !sharedKey && shouldEncrypt(e.calendarRefs);
        return !isPrivate;
      });
      const signed: SignedNostrEvent[] = [];
      for (const e of toSign) {
        try {
          const sharedKeyInfo = getSharedKeyForCalendars(e.calendarRefs);
          const tags = buildEventTags(e);
          signed.push(await prepareSignedEvent(
            pubkey, e.kind, tags, e.content, false,
            signEvent, signer, sharedKeyInfo?.key, sharedKeyInfo?.calDTag
          ));
        } catch (err) {
          log.warn("event update: sign failed for", e.dTag, err);
        }
      }
      const BATCH = 10;
      for (let i = 0; i < signed.length; i += BATCH) {
        const batch = signed.slice(i, i + BATCH);
        await Promise.allSettled(batch.map((s) => publishEvent(s)));
      }
    },
    [pubkey, signEvent, publishEvent, signer, shouldEncrypt, getSharedKeyForCalendars]
  );

  // ── Global hashtag operations ─────────────────────────────────────

  /** Snapshot affected events + apply a transform + push an undo entry.
   *  The undo restores each affected event to its original hashtags list;
   *  redo re-applies the transform via stored `updated` copies. */
  const applyTagMutation = useCallback(
    async (tag: string, transform: (hashtags: string[]) => string[], description: string) => {
      if (!pubkey) return;
      const affected = eventsRef.current.filter((e) => e.hashtags.includes(tag));
      if (affected.length === 0) return;

      const originals = affected.map((e) => ({ ...e }));
      const updated = affected.map((e) =>
        withFieldStamps(e, ["hashtags"], {
          hashtags: transform(e.hashtags).filter((t, i, arr) => !!t && arr.indexOf(t) === i),
        })
      );
      await applyEventUpdates(updated);
      pushUndo({
        description,
        undo: () => applyEventUpdates(originals),
        redo: () => applyEventUpdates(updated),
      });
    },
    [pubkey, applyEventUpdates, pushUndo]
  );

  const renameTag = useCallback(
    async (oldTag: string, newTag: string) => {
      const cleaned = newTag.trim().toLowerCase().replace(/^#/, "");
      if (!cleaned || cleaned === oldTag) return;
      await applyTagMutation(
        oldTag,
        (hashtags) => hashtags.map((t) => (t === oldTag ? cleaned : t)),
        `Rename #${oldTag} → #${cleaned}`
      );
    },
    [applyTagMutation]
  );

  const deleteTag = useCallback(
    async (tag: string) => {
      await applyTagMutation(
        tag,
        (hashtags) => hashtags.filter((t) => t !== tag),
        `Delete #${tag}`
      );
      // If the deleted tag was part of the active filter, drop it so the
      // filter doesn't silently hide every event.
      setActiveTagsState((prev) => {
        if (!prev.has(tag)) return prev;
        const next = new Set(prev);
        next.delete(tag);
        return next;
      });
    },
    [applyTagMutation]
  );

  /** Same pattern as tag mutation but for the single-value location field. */
  const applyLocationMutation = useCallback(
    async (loc: string, transform: (current: string) => string, description: string) => {
      if (!pubkey) return;
      const target = loc.trim().toLowerCase();
      const affected = eventsRef.current.filter(
        (e) => (e.location || "").trim().toLowerCase() === target
      );
      if (affected.length === 0) return;

      const originals = affected.map((e) => ({ ...e }));
      const updated = affected.map((e) => {
        const next = transform(e.location || "").trim();
        return withFieldStamps(e, ["location"], { location: next || undefined });
      });
      await applyEventUpdates(updated);
      pushUndo({
        description,
        undo: () => applyEventUpdates(originals),
        redo: () => applyEventUpdates(updated),
      });
    },
    [pubkey, applyEventUpdates, pushUndo]
  );

  const renameLocation = useCallback(
    async (oldLoc: string, newLoc: string) => {
      const cleaned = newLoc.trim();
      if (!cleaned || cleaned.toLowerCase() === oldLoc.trim().toLowerCase()) return;
      await applyLocationMutation(
        oldLoc,
        () => cleaned,
        `Rename location "${oldLoc}" → "${cleaned}"`
      );
    },
    [applyLocationMutation]
  );

  const deleteLocation = useCallback(
    async (loc: string) => {
      await applyLocationMutation(loc, () => "", `Clear location "${loc}"`);
    },
    [applyLocationMutation]
  );

  // ── Move event ─────────────────────────────────────────────────────

  const moveEventInternal = useCallback(
    async (event: CalendarEvent, newStart: Date) => {
      const duration = event.end
        ? event.end.getTime() - event.start.getTime()
        : 0;
      const newEnd = duration ? new Date(newStart.getTime() + duration) : undefined;

      setEvents((prev) =>
        prev.map((e) =>
          e.dTag === event.dTag
            ? withFieldStamps(e, newEnd ? ["start", "end"] : ["start"], { start: newStart, end: newEnd })
            : e
        )
      );

      const sharedKeyInfo = getSharedKeyForCalendars(event.calendarRefs);
      const isPrivate = !sharedKeyInfo && shouldEncrypt(event.calendarRefs);
      if (isPrivate) return;

      const content = event.content;
      const movedEvent = withFieldStamps(event, newEnd ? ["start", "end"] : ["start"], { start: newStart, end: newEnd });
      const tags = buildEventTags(movedEvent);

      await signAndPublish(
        pubkey!,
        event.kind,
        tags,
        content,
        false,
        signEvent,
        publishEvent,
        signer,
        sharedKeyInfo?.key,
        sharedKeyInfo?.calDTag
      );
    },
    [pubkey, signEvent, publishEvent, shouldEncrypt, getSharedKeyForCalendars, signer]
  );

  const moveEvent = useCallback(
    async (event: CalendarEvent, newStart: Date) => {
      // Subscription events are derived from an external feed; moving one
      // locally would just be undone by the next refresh.
      if (event.readOnly) return;
      const prevStart = event.start;
      await moveEventInternal(event, newStart);
      pushUndo({
        description: `Move "${event.title}"`,
        undo: async () => {
          const current = eventsRef.current.find((e) => e.dTag === event.dTag);
          if (!current) return;
          await moveEventInternal(current, prevStart);
        },
        redo: async () => {
          const current = eventsRef.current.find((e) => e.dTag === event.dTag);
          if (!current) return;
          await moveEventInternal(current, newStart);
        },
      });
    },
    [moveEventInternal, pushUndo]
  );

  // ── Series events ──────────────────────────────────────────────────

  const getSeriesEvents = useCallback(
    (seriesId: string) => {
      return events
        .filter((e) => e.seriesId === seriesId)
        .sort((a, b) => a.start.getTime() - b.start.getTime());
    },
    [events]
  );

  const addEventOptimistic = useCallback((ev: CalendarEvent) => {
    setEvents((prev) => {
      const key = `${ev.kind}:${ev.pubkey}:${ev.dTag}`;
      const filtered = prev.filter((e) => `${e.kind}:${e.pubkey}:${e.dTag}` !== key);
      return [...filtered, ev];
    });
  }, []);

  /**
   * Add a batch of events (used by .ics import).
   *
   * State is updated first and unconditionally: the calendar must show the
   * events immediately, and private events are made durable by the Blossom
   * autosave that watches `events` — not by a relay round-trip. Only events
   * assigned to a public (plaintext NIP-52) or shared (AES-GCM) calendar are
   * published; private events never touch a relay, matching every other write
   * path in the app.
   */
  const addEventsBulk = useCallback(async (incoming: CalendarEvent[]) => {
    if (incoming.length === 0) return;
    setEvents((prev) => {
      const byKey = new Map(prev.map((e) => [`${e.kind}:${e.pubkey}:${e.dTag}`, e]));
      for (const ev of incoming) byKey.set(`${ev.kind}:${ev.pubkey}:${ev.dTag}`, ev);
      return [...byKey.values()];
    });

    for (const ev of incoming) {
      const sharedKey = getSharedKeyForCalendars(ev.calendarRefs);
      const isPrivate = !sharedKey && shouldEncrypt(ev.calendarRefs);
      if (isPrivate) continue;
      if (!pubkey) continue;
      await signAndPublish(
        pubkey,
        ev.kind,
        buildEventTags(ev),
        ev.content,
        !sharedKey,
        signEvent,
        publishEvent,
        signer,
        sharedKey?.key,
        sharedKey?.calDTag
      );
    }
  }, [pubkey, shouldEncrypt, getSharedKeyForCalendars, signEvent, publishEvent, signer]);

  const applySnapshot = useCallback((evs: CalendarEvent[], cals: CalendarCollection[]) => {
    // Split tombstones out of the live events list. Tombstones originate
    // either from local deletes (recorded by deleteEventInternal) or from
    // remote snapshots that include another device's deletions. Keeping
    // them in a separate array lets the UI render only live events while
    // the merge sees the full picture on the next save.
    const now = Date.now();
    const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    const live: CalendarEvent[] = [];
    const tombs: CalendarEvent[] = [];
    const tombDTags = new Set<string>();
    for (const e of evs) {
      if (e.deleted) {
        if (now - (e.updatedAt ?? 0) < TOMBSTONE_TTL_MS) {
          tombs.push(e);
          tombDTags.add(e.dTag);
        }
      } else {
        live.push(e);
      }
    }
    setEvents(live);
    setEventTombstones(tombs);
    // Mirror remote tombstones into deletedDTags so a subsequent relay
    // refresh doesn't pull the deleted event back in. Persist to
    // sessionStorage too (like persistDeletion) — otherwise a page reload in
    // the same session loses these and a relay refresh could resurrect the
    // remotely-deleted event.
    if (tombDTags.size > 0) {
      setDeletedDTags((prev) => {
        const next = new Set(prev);
        for (const d of tombDTags) next.add(d);
        if (pubkey) {
          try { sessionStorage.setItem(`nostr-planner-deleted-${pubkey}`, JSON.stringify([...next])); } catch { /* ignore */ }
        }
        return next;
      });
    }
    setCalendars(cals);
    setActiveCalendarIds(new Set(cals.map((c) => c.dTag)));
    setEventsLoading(false);
  }, [pubkey]);

  // ── Calendar toggle ────────────────────────────────────────────────

  const toggleCalendar = useCallback((dTag: string) => {
    setActiveCalendarIds((prev) => {
      const next = new Set(prev);
      if (next.has(dTag)) next.delete(dTag);
      else next.add(dTag);
      return next;
    });
  }, []);

  // ── Create calendar (personal, private) ───────────────────────────

  const createCalendar = useCallback(
    async (title: string, color?: string) => {
      if (!canPublish()) throw new Error("Publishing not available");

      const dTag = generateDTag();
      const calColor = color || CALENDAR_COLORS[calendars.length % CALENDAR_COLORS.length];

      setCalendars((prev) => [...prev, { dTag, title, eventRefs: [], color: calColor }]);
      setActiveCalendarIds((prev) => new Set([...prev, dTag]));

      const tags = [["d", dTag], ["title", title], ["color", calColor]];
      await signAndPublish(
        pubkey!,
        KIND_CALENDAR,
        tags,
        "",
        shouldEncrypt([]),
        signEvent,
        publishEvent,
        signer
      );
    },
    [pubkey, signEvent, publishEvent, calendars.length, shouldEncrypt, canPublish, signer]
  );

  // ── Complete first-login calendar setup ─────────────────────────────

  const completeCalendarSetup = useCallback(
    async (name: string) => {
      if (!canPublish()) throw new Error("Publishing not available");

      const dTag = generateDTag();
      const color = CALENDAR_COLORS[0];
      const title = name.trim() || "My Calendar";

      setCalendars([{ dTag, title, eventRefs: [], color }]);
      setActiveCalendarIds(new Set([dTag]));
      setNeedsCalendarSetup(false);

      const tags = [["d", dTag], ["title", title], ["color", color]];
      const nip44Ok = isNip44Available(signer);
      try {
        await signAndPublish(pubkey!, KIND_CALENDAR, tags, "", nip44Ok, signEvent, publishEvent, signer);
      } catch (err) {
        log.warn("setup calendar publish failed", err);
      }
    },
    [pubkey, signEvent, publishEvent, canPublish, signer]
  );

  // ── Create shared calendar ─────────────────────────────────────────

  const createSharedCalendar = useCallback(
    async (title: string, color?: string) => {
      if (!canPublish()) throw new Error("Publishing not available");
      if (!isNip44Available(signer)) throw new Error("NIP-44 required for shared calendars");

      const dTag = generateDTag();
      const calColor = color || CALENDAR_COLORS[calendars.length % CALENDAR_COLORS.length];

      // Generate AES-256-GCM key for this calendar
      const sharedKey = await generateSharedKey();
      const keyBase64 = await exportKeyToBase64(sharedKey);

      // Store key in memory + optimistic UI update.
      setSharedKeys((prev) => new Map(prev).set(dTag, sharedKey));
      setCalendars((prev) => [...prev, { dTag, title, eventRefs: [], color: calColor }]);
      setActiveCalendarIds((prev) => new Set([...prev, dTag]));

      try {
        // Publish own key backup (NIP-44 to self)
        await publishOwnKeyBackup({
          ownerPubkey: pubkey!,
          calDTag: dTag,
          keyBase64,
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });

        // Publish the calendar collection event (AES-GCM encrypted)
        const tags = [["d", dTag], ["title", title], ["color", calColor]];
        await signAndPublish(
          pubkey!,
          KIND_CALENDAR,
          tags,
          "",
          false, // don't NIP-44 encrypt — we use AES-GCM via sharedKey below
          signEvent,
          publishEvent,
          signer,
          sharedKey,
          dTag
        );

        // Initialize empty member list
        await publishMemberList({
          ownerPubkey: pubkey!,
          calDTag: dTag,
          members: [],
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });
      } catch (err) {
        // Roll back the optimistic key + calendar so a half-created shared
        // calendar (key in memory but no member list / collection on relays)
        // doesn't linger and confuse subsequent member operations.
        setSharedKeys((prev) => { const next = new Map(prev); next.delete(dTag); return next; });
        setCalendars((prev) => prev.filter((c) => c.dTag !== dTag));
        setActiveCalendarIds((prev) => { const next = new Set(prev); next.delete(dTag); return next; });
        throw err;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setSharedKeys is a stable setter from useSharing
    [pubkey, signEvent, publishEvent, calendars.length, canPublish, signer]
  );

  // ── Convert existing private calendar to shared ──────────────────

  const convertToShared = useCallback(
    async (calDTag: string) => {
      if (!pubkey) throw new Error("Not logged in");
      if (!canPublish()) throw new Error("Publishing not available");
      if (!isNip44Available(signer)) throw new Error("NIP-44 required for shared calendars");
      if (sharedKeysRef.current.has(calDTag)) throw new Error("Calendar is already shared");

      const cal = calendarsRef.current.find((c) => c.dTag === calDTag);
      if (!cal) throw new Error("Calendar not found");

      // 1. Generate AES-256-GCM key
      const sharedKey = await generateSharedKey();
      const keyBase64 = await exportKeyToBase64(sharedKey);

      // 2. Store key in memory (optimistic).
      setSharedKeys((prev) => new Map(prev).set(calDTag, sharedKey));

      try {
        // 3. Publish own key backup (NIP-44 to self)
        await publishOwnKeyBackup({
          ownerPubkey: pubkey,
          calDTag,
          keyBase64,
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });

        // 4. Re-encrypt the calendar collection with the shared key
        const calTags: string[][] = [["d", calDTag], ["title", cal.title]];
        if (cal.color) calTags.push(["color", cal.color]);
        for (const ref of cal.eventRefs) calTags.push(["a", ref]);
        await signAndPublish(
          pubkey, KIND_CALENDAR, calTags, "",
          false, signEvent, publishEvent,
          signer, sharedKey, calDTag
        );

        // 5. Re-encrypt all events on this calendar with the shared key.
        // Sign sequentially (NIP-07 requires one popup at a time), then
        // publish all in parallel and throw if any fail.
        const calEvents = eventsRef.current.filter((e) => e.calendarRefs.includes(calDTag));
        const signedCalEvents: SignedNostrEvent[] = [];
        for (const e of calEvents) {
          const tags = buildEventTags(e);
          signedCalEvents.push(await prepareSignedEvent(pubkey, e.kind, tags, e.content, false, signEvent, signer, sharedKey, calDTag));
        }
        const publishResults = await Promise.allSettled(signedCalEvents.map(s => publishEvent(s)));
        const publishFailed = publishResults.filter(r => r.status === "rejected").length;
        if (publishFailed > 0) throw new Error(`Failed to publish ${publishFailed}/${signedCalEvents.length} events. Please try again.`);

        // 6. Initialize empty member list
        await publishMemberList({
          ownerPubkey: pubkey,
          calDTag,
          members: [],
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });
      } catch (err) {
        // Roll back the in-memory key so a failed conversion doesn't leave the
        // calendar in a half-shared state (key present but no member list /
        // partially re-encrypted on relays). The user can retry from clean.
        setSharedKeys((prev) => { const next = new Map(prev); next.delete(calDTag); return next; });
        throw err;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setSharedKeys/sharedKeysRef are stable from useSharing
    [pubkey, signEvent, publishEvent, canPublish, signer]
  );

  // ── Remove member from shared calendar ────────────────────────────

  const removeMember = useCallback(
    async (calDTag: string, memberPubkey: string) => {
      const oldKey = sharedKeysRef.current.get(calDTag);
      if (!oldKey) throw new Error("No shared key for this calendar");
      if (!pubkey) throw new Error("Not logged in");

      // 1. Revoke the member's key envelope
      await revokeKeyEnvelope({
        ownerPubkey: pubkey,
        calDTag,
        memberPubkey,
        signEvent,
        publishEvent,
      });

      // 2–5. Rotate the AES key and re-encrypt everything.
      // Block doRefresh for the duration so it can't attempt to decrypt old
      // ciphertext with the new in-memory key before relay updates propagate.
      keyRotatingRef.current = true;
      try {
        const newKey = await generateSharedKey();
        const newKeyBase64 = await exportKeyToBase64(newKey);

        // 3. Update own key backup with new key. This is authoritative on
        // reload — loadSharedKeysFromNostr imports the owner's backup, so even
        // if the session ends mid-rotation the next login picks up the new key.
        await publishOwnKeyBackup({
          ownerPubkey: pubkey,
          calDTag,
          keyBase64: newKeyBase64,
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });

        const currentMembers = (calendarMembers.get(calDTag) || []).filter(
          (m) => m !== memberPubkey
        );

        // 4. Re-encrypt ALL events + the collection with the new key and
        // publish them FIRST, before touching in-memory state or distributing
        // envelopes. Sign sequentially (NIP-07 UX), publish in parallel, and
        // bail if any fail — so we never advance the in-memory key past a
        // half-written relay state.
        const calEvents = eventsRef.current.filter((e) => e.calendarRefs.includes(calDTag));
        const signedReEncrypted: SignedNostrEvent[] = [];
        for (const e of calEvents) {
          const tags = buildEventTags(e);
          signedReEncrypted.push(await prepareSignedEvent(pubkey, e.kind, tags, e.content, false, signEvent, signer, newKey, calDTag));
        }
        const cal = calendarsRef.current.find((c) => c.dTag === calDTag);
        if (cal) {
          const calTags: string[][] = [["d", calDTag], ["title", cal.title]];
          if (cal.color) calTags.push(["color", cal.color]);
          signedReEncrypted.push(await prepareSignedEvent(pubkey, KIND_CALENDAR, calTags, "", false, signEvent, signer, newKey, calDTag));
        }
        const publishResults = await Promise.allSettled(signedReEncrypted.map(s => publishEvent(s)));
        const publishFailed = publishResults.filter(r => r.status === "rejected").length;
        if (publishFailed > 0) throw new Error(`Failed to publish ${publishFailed}/${signedReEncrypted.length} re-encrypted events. Please try again.`);

        // 5. Relays now hold new-key ciphertext — promote the new key in memory
        // so it matches. Set the ref directly too so doRefresh (once unblocked)
        // reads it without waiting for the SharingContext sync effect.
        setSharedKeys((prev) => {
          const next = new Map(prev).set(calDTag, newKey);
          sharedKeysRef.current = next;
          return next;
        });

        // 6. Distribute the new key to remaining members.
        for (const m of currentMembers) {
          await publishKeyEnvelope({
            calDTag,
            memberPubkey: m,
            keyBase64: newKeyBase64,
            nip44: signer!.nip44,
            signEvent,
            publishEvent,
          });
        }

        // 7. Publish the updated member list, THEN reflect it in state — so a
        // mid-flight failure can't leave the UI showing a member as removed
        // while the relay (and key access) still includes them.
        await publishMemberList({
          ownerPubkey: pubkey,
          calDTag,
          members: currentMembers,
          nip44: signer!.nip44,
          signEvent,
          publishEvent,
        });
        setCalendarMembers((prev) => new Map(prev).set(calDTag, currentMembers));
      } finally {
        // Always unblock doRefresh, even if an error occurred
        keyRotatingRef.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs/setters from useSharing are stable
    [pubkey, signEvent, publishEvent, signer, calendarMembers]
  );

  // ── Update calendar events ─────────────────────────────────────────

  const updateCalendarEvents = useCallback(
    async (calDTag: string, eventCoords: string[]) => {
      const cal = calendars.find((c) => c.dTag === calDTag);
      if (!cal) return;

      const tags: string[][] = [["d", calDTag], ["title", cal.title]];
      if (cal.color) tags.push(["color", cal.color]);
      for (const coord of eventCoords) tags.push(["a", coord]);

      const sharedKey = sharedKeys.get(calDTag);
      await signAndPublish(
        pubkey!,
        KIND_CALENDAR,
        tags,
        "",
        !sharedKey && shouldEncrypt([calDTag]),
        signEvent,
        publishEvent,
        signer,
        sharedKey,
        sharedKey ? calDTag : undefined
      );

      setCalendars((prev) =>
        prev.map((c) => (c.dTag === calDTag ? { ...c, eventRefs: eventCoords } : c))
      );
    },
    [pubkey, signEvent, publishEvent, calendars, shouldEncrypt, sharedKeys, signer]
  );

  // ── Rename calendar ────────────────────────────────────────────────

  // Core "publish a calendar collection" used by rename/recolor/etc. Captures
  // the boilerplate of building tags + choosing the right encryption path so
  // undo/redo can invoke it with swapped title/color. Does NOT update
  // `calendars` state (callers do that so undo can snapshot prior state).
  const publishCalendarCollection = useCallback(
    async (cal: CalendarCollection) => {
      if (!pubkey) return;
      const tags: string[][] = [["d", cal.dTag], ["title", cal.title]];
      if (cal.color) tags.push(["color", cal.color]);
      for (const ref of cal.eventRefs) tags.push(["a", ref]);
      const sharedKey = sharedKeys.get(cal.dTag);
      await signAndPublish(
        pubkey,
        KIND_CALENDAR,
        tags,
        "",
        !sharedKey && shouldEncrypt([cal.dTag]),
        signEvent,
        publishEvent,
        signer,
        sharedKey,
        sharedKey ? cal.dTag : undefined
      );
    },
    [pubkey, signEvent, publishEvent, shouldEncrypt, sharedKeys, signer]
  );

  const renameCalendar = useCallback(
    async (dTag: string, newTitle: string) => {
      const cal = calendarsRef.current.find((c) => c.dTag === dTag);
      if (!cal || cal.title === newTitle) return;
      const priorTitle = cal.title;
      const updated = withFieldStamps(cal, ["title"], { title: newTitle });
      setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? updated : c)));
      await publishCalendarCollection(updated);
      pushUndo({
        description: `Rename calendar "${priorTitle}" → "${newTitle}"`,
        undo: async () => {
          const reverted = withFieldStamps(updated, ["title"], { title: priorTitle });
          setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? reverted : c)));
          await publishCalendarCollection(reverted);
        },
        redo: async () => {
          const replay = withFieldStamps(updated, ["title"], { title: newTitle });
          setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? replay : c)));
          await publishCalendarCollection(replay);
        },
      });
    },
    [publishCalendarCollection, pushUndo]
  );

  // ── Recolor calendar ───────────────────────────────────────────────

  const recolorCalendar = useCallback(
    async (dTag: string, newColor: string) => {
      const cal = calendarsRef.current.find((c) => c.dTag === dTag);
      if (!cal || cal.color === newColor) return;
      const priorColor = cal.color;
      const updated = withFieldStamps(cal, ["color"], { color: newColor });
      setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? updated : c)));
      await publishCalendarCollection(updated);
      pushUndo({
        description: `Recolor "${cal.title}"`,
        undo: async () => {
          const reverted = withFieldStamps(updated, ["color"], { color: priorColor });
          setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? reverted : c)));
          await publishCalendarCollection(reverted);
        },
        redo: async () => {
          const replay = withFieldStamps(updated, ["color"], { color: newColor });
          setCalendars((prev) => prev.map((c) => (c.dTag === dTag ? replay : c)));
          await publishCalendarCollection(replay);
        },
      });
    },
    [publishCalendarCollection, pushUndo]
  );

  // ── Delete calendar ────────────────────────────────────────────────

  const deleteCalendarInternal = useCallback(
    async (dTag: string) => {
      persistDeletion(dTag);
      setCalendars((prev) => prev.filter((c) => c.dTag !== dTag));
      setActiveCalendarIds((prev) => {
        const next = new Set(prev);
        next.delete(dTag);
        return next;
      });

      // Also clean up sharing state if this was a shared calendar
      if (sharedKeys.has(dTag)) {
        setSharedKeys((prev) => {
          const next = new Map(prev);
          next.delete(dTag);
          return next;
        });
        if (pubkey) removeSharedCalOwner(pubkey, dTag);
      }

      if (!pubkey) return;
      const isEncrypted = shouldEncrypt([dTag]) || sharedKeys.has(dTag);
      const isShared = sharedKeys.has(dTag);
      // Private-personal calendars are Blossom-only; the kind-5 relay
      // tombstone is unnecessary — the deleted=true field in the next
      // snapshot carries the intent across devices. Skip the publish.
      if (isEncrypted && !isShared) return;
      const publishedKind = isEncrypted ? KIND_APP_DATA : KIND_CALENDAR;
      const tags: string[][] = [["a", `${publishedKind}:${pubkey}:${dTag}`]];
      if (publishedKind !== KIND_CALENDAR) {
        tags.push(["a", `${KIND_CALENDAR}:${pubkey}:${dTag}`]);
      }
      const signed = await signEvent({
        kind: 5,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: "deleted",
      });
      await publishEvent(signed);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setSharedKeys is stable
    [pubkey, signEvent, publishEvent, persistDeletion, sharedKeys, shouldEncrypt]
  );

  const deleteCalendar = useCallback(
    async (dTag: string) => {
      const snapshot = calendarsRef.current.find((c) => c.dTag === dTag);
      const wasActive = activeCalendarIds.has(dTag);
      const wasShared = sharedKeys.has(dTag);
      await deleteCalendarInternal(dTag);
      // Shared calendars pull key material + member lists into the mix —
      // too tricky to reliably undo. Regular calendars are straightforward.
      if (!snapshot || wasShared) return;
      pushUndo({
        description: `Delete calendar "${snapshot.title}"`,
        undo: async () => {
          // Remove from deletion set + re-add to in-memory state, then
          // re-publish so other devices see the restored collection.
          setDeletedDTags((prev) => {
            const next = new Set(prev);
            next.delete(dTag);
            if (pubkey) {
              try { sessionStorage.setItem(`nostr-planner-deleted-${pubkey}`, JSON.stringify([...next])); } catch { /* ignore */ }
            }
            return next;
          });
          setCalendars((prev) => {
            if (prev.some((c) => c.dTag === dTag)) return prev;
            return [...prev, snapshot];
          });
          if (wasActive) {
            setActiveCalendarIds((prev) => new Set([...prev, dTag]));
          }
          await publishCalendarCollection(snapshot);
        },
        redo: () => deleteCalendarInternal(dTag),
      });
    },
    [deleteCalendarInternal, activeCalendarIds, sharedKeys, pubkey, pushUndo, publishCalendarCollection]
  );

  // ── Leave shared calendar (wraps SharingContext + UI cleanup) ───────

  const leaveSharedCalendarAndCleanup = useCallback(
    async (calDTag: string) => {
      // Key cleanup + Nostr deletion handled by SharingContext
      await leaveSharedCalendar(calDTag);

      // UI cleanup: remove calendar from list and active set
      setCalendars((prev) => prev.filter((c) => c.dTag !== calDTag));
      setActiveCalendarIds((prev) => {
        const next = new Set(prev);
        next.delete(calDTag);
        return next;
      });
    },
    [leaveSharedCalendar]
  );

  const reorderCalendars = useCallback((orderedDTags: string[]) => {
    setCalendars((prev) => {
      const byDTag = new Map(prev.map((c) => [c.dTag, c]));
      const reordered: CalendarCollection[] = [];
      for (const dTag of orderedDTags) {
        const cal = byDTag.get(dTag);
        if (cal) reordered.push(cal);
      }
      const orderedSet = new Set(orderedDTags);
      for (const cal of prev) {
        if (!orderedSet.has(cal.dTag)) reordered.push(cal);
      }
      return reordered;
    });
  }, []);

  const forceFullRefresh = useCallback(async () => {
    lastFetchRef.current = 0;
    await doRefresh();
  }, [doRefresh]);

  // undo/redo callbacks come from the hook. Identity-change cleanup
  // calls clearUndoStacks() so operations from the previous user aren't
  // replayable under a new login.
  useEffect(() => {
    if (!pubkey) clearUndoStacks();
  }, [pubkey, clearUndoStacks]);

  // On login, reset the relay refresh cursor. CalendarApp drives the
  // actual Blossom snapshot restore so it can apply state to every context
  // (calendar + tasks + settings) in one pass.
  useEffect(() => {
    if (!pubkey) return;
    lastFetchRef.current = 0;
    const pk = pubkey; // capture for async closure

    // Pre-populate from IndexedDB cache so the calendar is visible immediately
    // on slow/mobile connections while the relay + Blossom fetches are in flight.
    // Only applies if we have no events yet (Blossom restore may have already run).
    void loadCachedCalendarData(pk).then((cached) => {
      if (!cached || cached.events.length === 0) return;
      if (eventsRef.current.length > 0) return; // already have data
      log.debug("pre-populating from IndexedDB cache:", cached.events.length, "events");
      setEvents(cached.events);
      if (cached.calendars.length > 0) {
        setCalendars(cached.calendars);
        setActiveCalendarIds(new Set(cached.calendars.map((c) => c.dTag)));
      }
    }).catch(() => {});

    // During a read-only restore window (pubkey known but the signer isn't live
    // yet — a bunker reconnect in flight) do NOT run the relay refresh. With no
    // signer it can't decrypt private/shared data, and a first-load pass racing
    // the cache pre-populate above could overwrite the richer cached set with a
    // public-only subset (and rewrite the IndexedDB cache smaller). We just show
    // the cache and wait. This effect re-runs the instant the signer arrives
    // (it's in the dep list), running the full decrypt/merge pipeline then —
    // Blossom stays the source of truth for private events throughout, so
    // nothing is lost; the local cache simply isn't touched until we can read.
    if (!signer) {
      log.debug("restore window — showing cache, deferring relay refresh until signer is live");
      return;
    }

    // Safety net: clear the loading indicator after 60s even if relay sync
    // hasn't finished. Prevents "Loading events…" from staying forever when
    // relays are slow or unreachable. Longer timeout because NIP-46 remote
    // signers need RPC calls for each NIP-44 decrypt operation.
    const safetyTimer = setTimeout(() => {
      setEventsLoading((prev) => {
        if (prev) log.warn("clearing eventsLoading after safety timeout");
        return false;
      });
    }, 60_000);

    doRefreshRef.current().finally(() => clearTimeout(safetyTimer));
  }, [pubkey, signer]);

  // Live subscription to calendar event kinds so shared + public calendar
  // edits from another device appear within seconds instead of waiting for
  // the next manual refresh. Private events propagate via the Blossom
  // blob (watchPointer) so this doesn't help them — but the autosave
  // debounce already covers that case.
  //
  // When a matching event arrives, we kick refreshEvents() which runs the
  // full incremental decrypt pipeline and merges into state. refreshEvents
  // is already debounced 500 ms so bursts coalesce. We also restart the
  // subscription on focus/visibility to survive backgrounded-tab socket
  // drops — same pattern as watchPointer.
  useEffect(() => {
    if (!pubkey) return;
    const authorList = [pubkey, ...loadSharedCalOwners(pubkey).values()];
    const distinctAuthors = [...new Set(authorList)];
    // Live subscription only to the user's chosen primary relay —
    // redundancy relays must never be on the hot path; they receive
    // background copies via idle-time publishes in relay.ts. Effect
    // re-runs when primaryRelay changes so the subscription is torn down
    // and reopened against the new primary.
    const urls = [primaryRelay];

    let pool: SimplePool | null = null;
    let sub: { close: () => void } | null = null;
    let closed = false;
    let reopenTimer: ReturnType<typeof setTimeout> | null = null;

    const open = () => {
      if (closed) return;
      // Establish the new pool/sub FIRST, then close the old refs. Capturing
      // them locally means a throwing close() can't strand the old sockets
      // (the new refs are already assigned; the locals are GC'd). Without this,
      // a thrown close() left the previous pool referenced by nothing yet
      // never closed — a slow socket leak over a long-lived session.
      const oldSub = sub;
      const oldPool = pool;
      pool = new SimplePool();
      sub = pool.subscribe(
        urls,
        {
          kinds: [KIND_DATE_EVENT, KIND_TIME_EVENT, KIND_CALENDAR, KIND_APP_DATA],
          authors: distinctAuthors,
          since: Math.floor(Date.now() / 1000) - 60,
        },
        {
          onevent: () => {
            if (closed) return;
            // refreshEvents is debounced; rapid bursts collapse into one
            // decrypt + merge pass.
            void refreshEvents().catch(() => {});
          },
        }
      );
      try { oldSub?.close(); oldPool?.close(urls); } catch { /* ignore */ }
      log.debug("live event subscription opened,", distinctAuthors.length, "authors");
    };

    // Debounce reopen on focus/visibility: mobile PWAs fire focus + visible in
    // quick succession (and repeatedly during alt-tabbing), which would
    // otherwise tear down and rebuild the socket on every flicker.
    const scheduleOpen = () => {
      if (closed) return;
      if (reopenTimer) clearTimeout(reopenTimer);
      reopenTimer = setTimeout(() => { reopenTimer = null; open(); }, 1000);
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") scheduleOpen();
    };

    open();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      closed = true;
      if (reopenTimer) clearTimeout(reopenTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      try { sub?.close(); pool?.close(urls); } catch { /* ignore */ }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshEvents captured intentionally via latest closure at effect re-run
  }, [pubkey, primaryRelay]);

  const contextValue = useMemo(() => ({
    events,
    filteredEvents,
    calendars,
    activeCalendarIds,
    allTags,
    tagsByUsage,
    locationsByUsage,
    activeTags,
    setActiveTags,
    toggleActiveTag,
    clearActiveTags,
    eventsLoading,
    currentDate,
    viewMode,
    setCurrentDate,
    setViewMode,
    toggleCalendar,
    createCalendar,
    createSharedCalendar,
    updateCalendarEvents,
    getSeriesEvents,
    renameCalendar,
    recolorCalendar,
    deleteCalendar,
    reorderCalendars,
    refreshEvents,
    forceFullRefresh,
    deleteEvent,
    deleteSeries,
    renameTag,
    deleteTag,
    renameLocation,
    deleteLocation,
    moveEvent,
    removeMember,
    convertToShared,
    leaveSharedCalendarAndCleanup,
    addEventOptimistic,
    addEventsBulk,
    subscriptions,
    subscribeToCalendar,
    unsubscribeFromCalendar,
    toggleSubscription,
    refreshSubscription,
    refreshDueSubscriptions,
    eventTombstones,
    applySnapshot,
    lastRemoteSha,
    setLastRemoteSha,
    needsCalendarSetup,
    completeCalendarSetup,
    decryptionErrors,
    syncError,
    undoDepth,
    redoDepth,
    undoPreview,
    redoPreview,
    undo,
    redo,
    pushUndoEntry: pushUndo,
  }), [events, filteredEvents, calendars, activeCalendarIds, allTags, tagsByUsage, locationsByUsage, activeTags, setActiveTags, toggleActiveTag, clearActiveTags, eventsLoading, currentDate, viewMode, toggleCalendar, createCalendar, createSharedCalendar, updateCalendarEvents, getSeriesEvents, renameCalendar, recolorCalendar, deleteCalendar, reorderCalendars, refreshEvents, forceFullRefresh, deleteEvent, deleteSeries, renameTag, deleteTag, renameLocation, deleteLocation, moveEvent, removeMember, convertToShared, leaveSharedCalendarAndCleanup, addEventOptimistic, addEventsBulk, subscriptions, subscribeToCalendar, unsubscribeFromCalendar, toggleSubscription, refreshSubscription, refreshDueSubscriptions, eventTombstones, applySnapshot, lastRemoteSha, needsCalendarSetup, completeCalendarSetup, decryptionErrors, syncError, undoDepth, redoDepth, undoPreview, redoPreview, undo, redo, pushUndo]);

  return (
    <CalendarContext.Provider
      value={contextValue}
    >
      {children}
    </CalendarContext.Provider>
  );
}
