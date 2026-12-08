import { useRef, useState, useMemo } from "react";
import { useModalA11y } from "../hooks/useModalA11y";
import { X, Upload, AlertTriangle, Check, Merge, Replace, Shield, CalendarDays } from "lucide-react";
import { useNostr } from "../contexts/NostrContext";
import { useCalendar } from "../contexts/CalendarContext";
import {
  KIND_DATE_EVENT,
  KIND_TIME_EVENT,
  buildDateEventTags,
  buildTimeEventTags,
  generateDTag,
  type CalendarEvent,
  type RecurrenceRule,
} from "../lib/nostr";
import { expandInWindow } from "../lib/recurrence";
import { addDays, format } from "date-fns";
import type { ParsedIcalEvent } from "../lib/ical";

type ImportMode = "merge" | "replace";
type ImportPhase = "review" | "importing" | "done";

/** Occurrences are materialized over this window. Past year for history, two
 *  years ahead so recurring imports keep working without being re-run. */
const IMPORT_WINDOW_PAST_DAYS = 365;
const IMPORT_WINDOW_FUTURE_DAYS = 730;
/** Safety cap per event, matching the subscription expander. */
const MAX_INSTANCES_PER_EVENT = 750;

/** A parsed event plus its index in the original file, so a selection made in
 *  one mode survives switching to the other. */
interface IndexedEvent {
  evt: ParsedIcalEvent;
  index: number;
}

interface ImportReviewModalProps {
  parsed: ParsedIcalEvent[];
  fileName: string;
  onClose: () => void;
  onBackup: () => void;
}

function matchesExisting(parsed: ParsedIcalEvent, existing: CalendarEvent): boolean {
  if (parsed.title.toLowerCase() !== existing.title.toLowerCase()) return false;
  // Same day for all-day, or within 60s for timed events
  if (parsed.allDay && existing.allDay) {
    return format(parsed.start, "yyyy-MM-dd") === format(existing.start, "yyyy-MM-dd");
  }
  if (!parsed.allDay && !existing.allDay) {
    return Math.abs(parsed.start.getTime() - existing.start.getTime()) < 60_000;
  }
  return false;
}

export function ImportReviewModal({ parsed, fileName, onClose, onBackup }: ImportReviewModalProps) {
  const { pubkey } = useNostr();
  const panelRef = useRef<HTMLDivElement>(null);
  useModalA11y(panelRef, onClose);
  const { events, deleteEvent, calendars, addEventsBulk } = useCalendar();

  const [mode, setMode] = useState<ImportMode>("merge");
  const [phase, setPhase] = useState<ImportPhase>("review");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ imported: number; instances: number; deleted: number } | null>(null);
  // Target calendar. Defaults to the first calendar; imports used to create
  // calendar-less orphans that per-calendar delete/export could never reach.
  const [targetCalendarId, setTargetCalendarId] = useState<string>(calendars[0]?.dTag ?? "");
  // Selection is keyed by the index into `parsed`, so ticks survive a
  // merge/replace toggle and duplicate detection doesn't reset them.
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(parsed.map((_, i) => i))
  );

  const analysis = useMemo(() => {
    const duplicates: IndexedEvent[] = [];
    const newEvents: IndexedEvent[] = [];

    parsed.forEach((p, index) => {
      const match = events.find((e) => matchesExisting(p, e));
      if (match) duplicates.push({ evt: p, index });
      else newEvents.push({ evt: p, index });
    });

    return { duplicates, newEvents };
  }, [parsed, events]);

  const visible: IndexedEvent[] = useMemo(() => {
    if (mode === "merge") return analysis.newEvents;
    return parsed.map((evt, index) => ({ evt, index }));
  }, [mode, analysis.newEvents, parsed]);

  const chosen = useMemo(
    () => visible.filter(({ index }) => selected.has(index)),
    [visible, selected]
  );

  const toggleSelected = (index: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const selectAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const { index } of visible) next.add(index);
      return next;
    });
  };

  const selectNone = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const { index } of visible) next.delete(index);
      return next;
    });
  };

  /** Expand one parsed event into concrete instances inside the import window. */
  const expandEvent = (evt: ParsedIcalEvent) => {
    // A one-off event is imported verbatim, whenever it falls — only recurring
    // series need a bounded window.
    if (!evt.rruleRaw) {
      return evt.start ? [{ start: evt.start, end: evt.end }] : [];
    }
    const now = new Date();
    // COUNT/UNTIL rules describe a finite series: materialize it from its
    // start. Unbounded rules get the rolling window so a "since 2009" feed
    // can't generate thousands of instances.
    const bounded = /(?:^|;)(?:COUNT|UNTIL)=/i.test(evt.rruleRaw);
    return expandInWindow(
      {
        start: evt.start,
        end: evt.end,
        allDay: evt.allDay,
        rruleRaw: evt.rruleRaw,
        exdates: evt.exdates,
      },
      bounded ? evt.start : addDays(now, -IMPORT_WINDOW_PAST_DAYS),
      addDays(now, IMPORT_WINDOW_FUTURE_DAYS),
      MAX_INSTANCES_PER_EVENT
    );
  };

  const handleImport = async () => {
    if (!pubkey) return;
    setPhase("importing");
    setError("");

    try {
      let deleted = 0;

      if (mode === "replace") {
        // Scope deletion to the target calendar so replacing an import can't
        // wipe calendars the user never touched. With no target calendar
        // (first-run, no calendars yet) every event is in scope, as before.
        const toDelete = targetCalendarId
          ? events.filter((e) => e.calendarRefs.includes(targetCalendarId))
          : events;
        setProgress(`Removing ${toDelete.length} existing event(s)...`);
        for (const evt of toDelete) {
          try {
            await deleteEvent(evt);
            deleted++;
          } catch {
            // continue
          }
        }
      }

      const calendarRefs = targetCalendarId ? [targetCalendarId] : [];
      const nowSec = Math.floor(Date.now() / 1000);
      const built: CalendarEvent[] = [];
      let instanceCount = 0;

      for (const { evt } of chosen) {
        setProgress(`Preparing ${evt.title}...`);
        const occurrences = expandEvent(evt);
        if (occurrences.length === 0) continue;

        // Recurring series keep a shared id so series edit/delete works, and
        // the rule lives on the first instance exactly like EventModal does.
        const seriesId = occurrences.length > 1 ? generateDTag() : undefined;

        const recurrence: RecurrenceRule | undefined = seriesId && evt.recurrence
          ? { ...evt.recurrence, count: occurrences.length }
          : undefined;

        for (let j = 0; j < occurrences.length; j++) {
          const occ = occurrences[j];
          const dTag = generateDTag();
          let kind: number;
          let tags: string[][];

          if (evt.allDay) {
            kind = KIND_DATE_EVENT;
            tags = buildDateEventTags({
              dTag,
              title: evt.title,
              startDate: format(occ.start, "yyyy-MM-dd"),
              endDate: occ.end ? format(occ.end, "yyyy-MM-dd") : undefined,
              location: evt.location,
              link: evt.link,
              hashtags: evt.hashtags.length > 0 ? evt.hashtags : undefined,
              calendarRefs: calendarRefs.length > 0 ? calendarRefs : undefined,
              seriesId,
            });
          } else {
            kind = KIND_TIME_EVENT;
            tags = buildTimeEventTags({
              dTag,
              title: evt.title,
              startUnix: Math.floor(occ.start.getTime() / 1000),
              endUnix: occ.end ? Math.floor(occ.end.getTime() / 1000) : undefined,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              location: evt.location,
              link: evt.link,
              hashtags: evt.hashtags.length > 0 ? evt.hashtags : undefined,
              calendarRefs: calendarRefs.length > 0 ? calendarRefs : undefined,
              seriesId,
            });
          }

          const content = seriesId && j === 0
            ? JSON.stringify({ description: evt.description || undefined, recurrence })
            : evt.description || "";

          built.push({
            id: dTag,
            pubkey,
            kind,
            dTag,
            title: evt.title,
            content,
            start: occ.start,
            end: occ.end,
            allDay: evt.allDay,
            location: evt.location,
            link: evt.link,
            hashtags: evt.hashtags,
            recurrence: seriesId && j === 0 ? recurrence : undefined,
            seriesId,
            calendarRefs,
            tags,
            createdAt: nowSec,
            updatedAt: Date.now(),
          });
          instanceCount++;
        }
      }

      setProgress(`Saving ${built.length} event(s)...`);
      // This is the fix for imports that "imported" but never appeared: state
      // is updated synchronously here, so the calendar renders immediately and
      // the Blossom autosave persists it. Nothing is published for a private
      // calendar — matching every other private write path in the app.
      await addEventsBulk(built);

      setResult({ imported: chosen.length, instances: instanceCount, deleted });
      setPhase("done");
    } catch (err) {
      setError(`Import failed: ${err}`);
      setPhase("review");
    }
  };

  const mergeNewCount = analysis.newEvents.length;
  const mergeDupCount = analysis.duplicates.length;
  const replaceDeleteCount = targetCalendarId
    ? events.filter((e) => e.calendarRefs.includes(targetCalendarId)).length
    : events.length;
  const allVisibleSelected = visible.length > 0 && visible.every(({ index }) => selected.has(index));

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Import review"
        className="bg-white rounded-2xl shadow-2xl max-w-lg w-full modal-panel flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-gray-200">
          <h2 className="text-lg font-semibold">Import Review</h2>
          <button
            onClick={onClose}
            disabled={phase === "importing"}
            className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto flex-1">
          {/* File info */}
          <div className="text-sm text-gray-600">
            <span className="font-medium text-gray-900">{fileName}</span>
            {" — "}
            {parsed.length} event{parsed.length !== 1 ? "s" : ""} found
            {events.length > 0 && (
              <span className="text-gray-400"> (you have {events.length} existing)</span>
            )}
          </div>

          {phase === "review" && (
            <>
              {/* Target calendar */}
              {calendars.length > 0 && (
                <div className="space-y-1.5">
                  <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-500 uppercase tracking-wider">
                    <CalendarDays className="w-3.5 h-3.5" />
                    Add to calendar
                  </label>
                  <select
                    value={targetCalendarId}
                    onChange={(e) => setTargetCalendarId(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-primary-500"
                  >
                    {calendars.map((cal) => (
                      <option key={cal.dTag} value={cal.dTag}>
                        {cal.title}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-gray-400">
                    Private calendars stay on this device's encrypted backup. Only
                    a calendar you have marked public (or shared) publishes to relays.
                  </p>
                </div>
              )}

              {/* Mode selector */}
              <div className="space-y-2">
                <button
                  onClick={() => setMode("merge")}
                  className={`w-full flex items-start gap-3 p-3 rounded-xl border-2 transition-colors text-left ${
                    mode === "merge"
                      ? "border-primary-500 bg-primary-50"
                      : "border-gray-200 hover:border-gray-300"
                  }`}
                >
                  <Merge className={`w-5 h-5 mt-0.5 flex-shrink-0 ${
                    mode === "merge" ? "text-primary-600" : "text-gray-400"
                  }`} />
                  <div>
                    <div className="font-medium text-sm">Merge with existing</div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      Add events, skip ones you already have. Nothing existing is touched.
                    </div>
                    {mode === "merge" && (
                      <div className="mt-2 text-xs space-y-0.5">
                        <div className="text-primary-700 font-medium">
                          {mergeNewCount} new event{mergeNewCount !== 1 ? "s" : ""} available
                        </div>
                        {mergeDupCount > 0 && (
                          <div className="text-amber-600">
                            {mergeDupCount} duplicate{mergeDupCount !== 1 ? "s" : ""} will be skipped
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </button>

                <button
                  onClick={() => setMode("replace")}
                  className={`w-full flex items-start gap-3 p-3 rounded-xl border-2 transition-colors text-left ${
                    mode === "replace"
                      ? "border-red-400 bg-red-50"
                      : "border-gray-200 hover:border-gray-300"
                  }`}
                >
                  <Replace className={`w-5 h-5 mt-0.5 flex-shrink-0 ${
                    mode === "replace" ? "text-red-600" : "text-gray-400"
                  }`} />
                  <div>
                    <div className="font-medium text-sm">Replace existing</div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      Delete current events{targetCalendarId ? " in this calendar" : ""}, then import the selection.
                    </div>
                    {mode === "replace" && replaceDeleteCount > 0 && (
                      <div className="mt-2 flex items-center gap-1.5 text-xs text-red-600 font-medium">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {replaceDeleteCount} existing event{replaceDeleteCount !== 1 ? "s" : ""} will be deleted
                      </div>
                    )}
                  </div>
                </button>
              </div>

              {/* Event selection */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
                    {mode === "merge" ? "Events to import" : "All events in file"}
                  </div>
                  {visible.length > 0 && (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-gray-400">
                        {chosen.length} of {visible.length} selected
                      </span>
                      <button
                        onClick={allVisibleSelected ? selectNone : selectAll}
                        className="text-primary-600 hover:text-primary-700 font-medium"
                      >
                        {allVisibleSelected ? "None" : "All"}
                      </button>
                    </div>
                  )}
                </div>
                <div className="border border-gray-200 rounded-lg divide-y divide-gray-100 max-h-56 overflow-y-auto">
                  {visible.length === 0 ? (
                    <div className="p-3 text-sm text-gray-400 text-center">
                      No new events to import — all are duplicates
                    </div>
                  ) : (
                    visible.map(({ evt, index }) => {
                      const checked = selected.has(index);
                      const recurring = Boolean(evt.rruleRaw);
                      return (
                        <label
                          key={index}
                          className="px-3 py-2 flex items-center gap-2 cursor-pointer hover:bg-gray-50"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSelected(index)}
                            className="w-4 h-4 rounded flex-shrink-0"
                          />
                          <div className="flex-1 min-w-0">
                            <div className={`text-sm truncate ${checked ? "text-gray-900" : "text-gray-400"}`}>
                              {evt.title}
                              {recurring && (
                                <span className="ml-1.5 text-[10px] text-gray-400">repeats</span>
                              )}
                            </div>
                            <div className="text-xs text-gray-500">
                              {evt.allDay
                                ? format(evt.start, "MMM d, yyyy")
                                : format(evt.start, "MMM d, yyyy h:mm a")}
                            </div>
                          </div>
                          {evt.location && (
                            <span className="text-xs text-gray-400 truncate max-w-[120px]">{evt.location}</span>
                          )}
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Duplicates list in merge mode */}
              {mode === "merge" && mergeDupCount > 0 && (
                <div>
                  <div className="text-xs font-semibold text-amber-600 uppercase tracking-wider mb-2">
                    Already in your calendar (will skip)
                  </div>
                  <div className="border border-amber-200 rounded-lg divide-y divide-amber-100 max-h-32 overflow-y-auto bg-amber-50/50">
                    {analysis.duplicates.map(({ evt, index }) => (
                      <div key={index} className="px-3 py-2 flex items-center gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="text-sm text-amber-800 truncate">{evt.title}</div>
                          <div className="text-xs text-amber-600">
                            {evt.allDay
                              ? format(evt.start, "MMM d, yyyy")
                              : format(evt.start, "MMM d, yyyy h:mm a")}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 p-3 bg-red-50 rounded-lg">
                  <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-red-800">{error}</span>
                </div>
              )}
            </>
          )}

          {phase === "importing" && (
            <div className="flex items-start gap-2 p-3 bg-primary-50 rounded-lg">
              <Upload className="w-4 h-4 text-primary-600 mt-0.5 flex-shrink-0 animate-pulse" />
              <span className="text-sm text-primary-800">{progress}</span>
            </div>
          )}

          {phase === "done" && result && (
            <div className="space-y-3">
              <div className="flex items-start gap-2 p-3 bg-emerald-50 border-2 border-emerald-300 rounded-lg">
                <Check className="w-5 h-5 text-emerald-600 mt-0.5 flex-shrink-0" />
                <div className="text-sm font-medium text-emerald-800">
                  Import complete.
                  {result.deleted > 0 && ` Removed ${result.deleted} old event${result.deleted !== 1 ? "s" : ""}.`}
                  {" "}Added {result.instances} event{result.instances !== 1 ? "s" : ""} to your calendar.
                  {result.instances !== result.imported && (
                    <span className="block text-xs font-normal text-emerald-700 mt-1">
                      {result.imported} file entr{result.imported !== 1 ? "ies" : "y"} expanded into{" "}
                      {result.instances} calendar events (recurring series are expanded for the
                      next two years).
                    </span>
                  )}
                </div>
              </div>

              <button
                onClick={onBackup}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary-600 text-white rounded-lg hover:bg-primary-700 transition-colors font-medium text-sm"
              >
                <Shield className="w-4 h-4" />
                Save Backup to Blossom
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-gray-100 flex gap-2">
          {phase === "review" && (
            <>
              <button
                onClick={onClose}
                className="flex-1 px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleImport}
                disabled={chosen.length === 0}
                className={`flex-1 px-4 py-2 text-sm font-medium text-white rounded-lg transition-colors disabled:opacity-50 ${
                  mode === "replace"
                    ? "bg-red-600 hover:bg-red-700"
                    : "bg-primary-600 hover:bg-primary-700"
                }`}
              >
                {mode === "replace"
                  ? `Replace with ${chosen.length}`
                  : `Import ${chosen.length} event${chosen.length !== 1 ? "s" : ""}`}
              </button>
            </>
          )}
          {phase === "importing" && (
            <div className="w-full text-center text-sm text-gray-400">Importing...</div>
          )}
          {phase === "done" && (
            <button
              onClick={onClose}
              className="w-full px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
            >
              Close
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
