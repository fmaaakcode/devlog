// Keeping the hot event log bounded without losing history. Events are the
// highest-volume thing DevLog stores (one per tool call), so the in-memory /
// on-disk hot store is capped — but a cap that silently drops work would defeat
// the whole point of a dev log. So eviction here always means "move to the
// monthly archive" (event-archive.ts), never "delete".
//
// Two caps, deliberately ordered: the PER-PROJECT cap runs first so the project
// Claude is hammering right now can't evict a quiet project's whole history
// from a shared global ring; MAX_EVENTS_LOG is only a global memory safety net
// behind it.
//
// Age-based pruning is three-tiered — hot (0-7d) keeps full diffs, warm (7-30d)
// strips content down to path + line counts, cold (30d+) leaves the hot store
// entirely and is handed back to the caller to archive first. The one exception
// is the release window: events between a project's two most recent releases
// keep full content while they stay in that window, because the current release
// page renders its diffs from them.
//
// Pure functions over arrays (the caller owns loading/saving/archiving), which
// is what makes the cap arithmetic testable without a store.

import { lineDelta } from "./line-delta";
import { archiveEvents } from "./event-archive";
import { currentLang } from "./i18n";
import { pushRejection } from "./tags-service";
import type { DevLogData, EventEntry } from "./types";

const DAY = 24 * 60 * 60 * 1000;
const MAX_EVENTS_LOG = 10000;
// Per-project cap (applied first in pushEvent) is the real fairness limit;
// MAX_EVENTS_LOG is only a global memory safety net. Sized so the active project
// can't starve quiet ones: 200 × ~20 projects stays under the global cap.
const PER_PROJECT_MAX_EVENTS = 200;

// How far past the global cap the hot store may grow while eviction is
// deferred on archive failure. Past this, memory wins over completeness.
const EVICTION_DEBT_SLACK = 1000;

// Events dropped with no copy, per project, until reportLostEvents tells the user.
const lost = new Map<string, number>();

/** Put unreported losses in the next session's context. Runs with the retention
 *  pass: pushEvent's own save covers events only. */
export function reportLostEvents(data: DevLogData): void {
  for (const [project, n] of lost) pushRejection(data, project, "events-lost", currentLang() === "ar"
    ? `تعذّرت كتابة الأرشيف، فحُذف ${n} من أحداث هذا المشروع القديمة بلا نسخة لحماية الذاكرة. تحقّق من مساحة القرص وصلاحيات مجلد archive في بيانات DevLog.`
    : `The archive could not be written, so ${n} old event(s) of this project were dropped with no copy to protect memory. Check the disk space and the permissions of DevLog's archive folder.`);
  lost.clear();
}

/** Append an event to the hot store, honoring the per-project cap first and the
 *  global MAX_EVENTS_LOG safety net second. Lived in server.ts until the
 *  file-size ratchet; it belongs with the caps and capEventsPerProject anyway.
 *
 *  Eviction is archival, not deletion (cold archive — the 2026-07-06 changelog
 *  wipe), and since audit 2026-08-13 (هـ‑3) the archive is AWAITED with
 *  eviction deferred a cycle on failure — the same contract runRetention
 *  already honored, where the old fire-and-forget lost the batch silently.
 *  Deferral means the caps are soft under archive failure: everything stays in
 *  the hot store and the NEXT push recomputes the same eviction and retries the
 *  archive. Only past MAX_EVENTS_LOG + EVICTION_DEBT_SLACK does memory win and
 *  the batch evict unarchived — loudly. */
export async function pushEvent(
  events: EventEntry[], entry: EventEntry,
  archive: (evicted: EventEntry[]) => Promise<boolean> = archiveEvents,
): Promise<void> {
  events.push(entry);
  // Per-project cap FIRST so a busy project (the one Claude is working in) can't
  // evict a quiet project's history from a shared global ring (#236).
  const afterProject = capEventsPerProject(events, PER_PROJECT_MAX_EVENTS);
  const evicted: EventEntry[] = [];
  if (afterProject.length !== events.length) {
    const kept = new Set(afterProject);
    for (const e of events) if (!kept.has(e)) evicted.push(e);
  }
  // Global memory safety net across many projects.
  let final = afterProject;
  if (final.length > MAX_EVENTS_LOG) {
    // Loop, not push(...spread): the overflow after a huge import can be tens
    // of thousands of rows, and spreading them as call arguments overflows the
    // stack (audit 2026-08-14 E4).
    for (const e of final.slice(0, final.length - MAX_EVENTS_LOG)) evicted.push(e);
    final = final.slice(final.length - MAX_EVENTS_LOG);
  }
  if (!evicted.length) return;
  // A warm row was archived in full when it was stripped; again would add an empty twin.
  const toArchive = evicted.filter(e => !e.archived);
  const archived = !toArchive.length || await archive(toArchive);
  if (!archived && events.length <= MAX_EVENTS_LOG + EVICTION_DEBT_SLACK) return; // defer a cycle
  if (!archived) {
    console.error(`[retention] archive still failing at ${events.length} hot events (cap ${MAX_EVENTS_LOG} + slack ${EVICTION_DEBT_SLACK}) — evicting ${toArchive.length} event(s) UNARCHIVED to protect memory`);
    for (const e of toArchive) lost.set(e.project, (lost.get(e.project) ?? 0) + 1);
  }
  // Mutate in place to preserve the caller's array reference — without
  // spreading `final` (up to MAX_EVENTS_LOG rows) as splice arguments (E4).
  events.length = 0;
  for (const e of final) events.push(e);
}
/** Stripped row → the full row it was made from. Matching them by id put one
 *  project's row in place of another's when two rows shared an id. */
const fullRow = new WeakMap<EventEntry, EventEntry>();
const HOT_DAYS = 7;
const WARM_DAYS = 30;

/**
 * Prune events:
 * - Hot (0-7 days): keep full old_string/new_string/content
 * - Warm (7-30 days): strip content, keep file_path + lines_added/lines_removed
 * - Cold (30+ days): delete entirely
 *
 * Protected: events that fall between the project's two most recent releases
 * keep full content while they remain that window — they back the current
 * release page's diffs. Older inter-release events cold-prune on the normal
 * 30-day schedule, so the log can't grow without bound.
 *
 * Returns counts plus `removedEvents` — the cold-deleted rows themselves, so
 * the caller can archive them before the store persists the deletion (cold
 * archive: pruning archives, never deletes) — and `warmedEvents`, the FULL
 * rows (diff intact) that were stripped this pass, so the caller can archive
 * the content before the strip persists. Warm stripping used to be the one
 * lossy step by policy: after a week only "which file, how many lines"
 * survived, and "what was the previous fix, exactly?" had no answer. The hot
 * store stays as lean as before; the archive now holds what it dropped.
 * A stripped row the caller archived is marked `archived` so the cold pass
 * skips re-archiving the content-less copy (the caller filters on it).
 */
export function pruneEvents(data: DevLogData): { warmed: number; removed: number; protected: number; removedEvents: EventEntry[]; warmedEvents: EventEntry[] } {
  const now = Date.now();
  const hotCutoff = now - HOT_DAYS * DAY;
  const warmCutoff = now - WARM_DAYS * DAY;

  // Build per-project release windows: events between prev-release and latest-release are protected.
  const protectedWindows = computeProtectedWindows(data);

  let warmed = 0;
  let protectedCount = 0;
  const kept: EventEntry[] = [];
  const removedEvents: EventEntry[] = [];
  const warmedEvents: EventEntry[] = [];

  for (const e of data.events || []) {
    const ts = +new Date(e.timestamp) || 0;
    const isChange = e.type === "change" || e.type === "create";

    // Non-change events (commands, sessions, tasks, agents): no content to prune,
    // age out at warm cutoff to keep timeline lean.
    if (!isChange) {
      if (ts < warmCutoff) { removedEvents.push(e); continue; }
      kept.push(e);
      continue;
    }

    // Protected: in a release window → keep full
    if (isInProtectedWindow(e, protectedWindows)) {
      protectedCount++;
      kept.push(e);
      continue;
    }

    // Cold: leaves the hot store (caller archives)
    if (ts < warmCutoff) { removedEvents.push(e); continue; }

    // Warm: strip content, keep counts
    if (ts < hotCutoff && e.retention !== "warm") {
      const delta = lineDelta(e);
      const next: EventEntry = {
        ...e,
        lines_added: delta.added,
        lines_removed: delta.removed,
        retention: "warm",
      };
      delete next.old_string;
      delete next.new_string;
      delete next.content;
      fullRow.set(next, e);
      kept.push(next);
      warmedEvents.push(e);
      warmed++;
      continue;
    }

    // Hot: untouched
    if (!e.retention) e.retention = "hot";
    kept.push(e);
  }

  data.events = kept;
  return { warmed, removed: removedEvents.length, protected: protectedCount, removedEvents, warmedEvents };
}

/**
 * The rows a prune pass must archive before its result may persist: every
 * cold row that was not already archived in full at warm time, plus the full
 * copies of the rows stripped this pass.
 */
export function rowsToArchive(res: { removedEvents: EventEntry[]; warmedEvents: EventEntry[] }): EventEntry[] {
  return res.removedEvents.filter(e => !e.archived).concat(res.warmedEvents);
}

/**
 * Undo a prune pass whose archive write failed: cold rows go back in front
 * (their original relative order), stripped rows are swapped back for their
 * full copies. The next cycle ages them past the cutoffs again and retries.
 */
export function restorePrune(data: DevLogData, res: { removedEvents: EventEntry[]; warmedEvents: EventEntry[] }): void {
  if (res.warmedEvents.length) {
    const pass = new Set(res.warmedEvents);
    data.events = data.events.map(e => { const full = fullRow.get(e); return full && pass.has(full) ? full : e; });
  }
  // concat, NOT unshift(...spread): spreading tens of thousands of rows as
  // call arguments overflows the stack (audit 2026-08-14 E4).
  if (res.removedEvents.length) data.events = res.removedEvents.concat(data.events);
}

/** After a successful archive: stamp the stripped copies so the cold pass
 *  does not archive them a second time. */
export function markWarmArchived(data: DevLogData, warmedEvents: EventEntry[]): void {
  if (!warmedEvents.length) return;
  const pass = new Set(warmedEvents);
  for (const e of data.events) { const full = fullRow.get(e); if (full && pass.has(full)) e.archived = true; }
}

/**
 * Cap the live event log PER PROJECT: keep at most `perProjectMax` of each
 * project's most-recent events while preserving global chronological order.
 *
 * The hot-path log was a single global FIFO ring (MAX_EVENTS_LOG) shared across
 * every project, so the project Claude is actively working in floods the buffer
 * and evicts quiet projects' history entirely — their dashboard event card
 * flickered then went empty. Per-project capping bounds memory the same way
 * while keeping every project's recent tail intact.
 *
 * Pure: returns a new array, mutates nothing.
 */
export function capEventsPerProject(events: EventEntry[], perProjectMax: number): EventEntry[] {
  if (perProjectMax <= 0) return events.slice();
  const counts = new Map<string, number>();
  const keepReversed: EventEntry[] = [];
  // Walk newest→oldest so the events we drop are each project's OLDEST.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const seen = counts.get(e.project) ?? 0;
    if (seen >= perProjectMax) continue;
    counts.set(e.project, seen + 1);
    keepReversed.push(e);
  }
  return keepReversed.reverse();
}

interface ReleaseWindow { start: number; end: number; }

function computeProtectedWindows(data: DevLogData): Map<string, ReleaseWindow[]> {
  const byProject = new Map<string, number[]>();
  for (const t of data.tags || []) {
    if (t.tag !== "release") continue;
    if (!/^v?\d/.test(t.content)) continue;
    const ts = +new Date(t.timestamp) || 0;
    if (!ts) continue;
    let arr = byProject.get(t.project);
    if (!arr) { arr = []; byProject.set(t.project, arr); }
    arr.push(ts);
  }
  const windows = new Map<string, ReleaseWindow[]>();
  for (const [project, releases] of byProject) {
    // Protect ONLY the window between the two most recent releases — the diff
    // range behind the current release page. Earlier history ages out per the
    // normal policy. The old version started the first window at epoch 0, so the
    // union spanned [0, latest] and every event before the newest release stayed
    // protected forever, growing the log without bound. A single release defines
    // no "between two" window, so nothing is protected until the second ships.
    if (releases.length < 2) continue;
    releases.sort((a, b) => a - b);
    const latest = releases[releases.length - 1];
    const prev = releases[releases.length - 2];
    windows.set(project, [{ start: prev, end: latest }]);
  }
  return windows;
}

function isInProtectedWindow(e: EventEntry, windows: Map<string, ReleaseWindow[]>): boolean {
  const ranges = windows.get(e.project);
  if (!ranges) return false;
  const ts = +new Date(e.timestamp) || 0;
  for (const r of ranges) {
    if (ts > r.start && ts <= r.end) return true;
  }
  return false;
}

