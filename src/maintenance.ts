// ─── Project maintenance: orphans, tombstones, purge, protocol compliance ────
// Extracted from data.ts (file-size budget). One definition each for logic that
// /api/projects-summary (which COUNTS) and the orphan-projects / cleanup /
// delete routes (which EXECUTE) both need — so the sidebar's sweep-button
// counts can never disagree with what the sweep deletes (#408). Pure functions
// over DevLogData + a disk existence check; no store I/O lives here.

import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { diskExists } from "./disk-probe";
import { sweepOrphanTmp } from "./atomic-write";
import type { ExistsProbe } from "./path-utils";
import type { DevLogData, ProjectProfile } from "./types";
import { isCodeWrite } from "./standards";
import { isTrackingFile } from "./tracking-files";

/** ONE definition of "this session wrote something worth a tag" (#1208), shared
 *  by the two passive sidebar counters below and identical to the in-session
 *  untagged guard's trigger (hook-guards.ts → untagged-guard.ts): a CODE file
 *  (isCodeWrite) or a manual TRACKING file (isTrackingFile, #676). Before this
 *  the counters took ANY change/create event — a README-only session showed up
 *  as «بلا تاقات» in the sidebar while the guard, rightly, stayed silent. */
function isSubstantiveWrite(e: { type?: string; file_path?: string }): boolean {
  if (e.type !== "change" && e.type !== "create") return false;
  const f = e.file_path || "";
  return !!f && (isCodeWrite(f) || isTrackingFile(f));
}

/** Coerce a store timestamp to epoch ms. Live data uses ISO strings; imported /
 *  seeded data may carry epoch numbers — both must sort/compare identically. */
export function tsToMs(v: unknown): number {
  return typeof v === "number" ? v : Date.parse(String(v)) || 0;
}

/** Store names (tags/events/plans/worklog/prompts — the project-keyed history
 *  arrays purgeProjectData sweeps, so report and purge can't disagree) with NO
 *  registry entry — leftovers of deleted projects + historical naming bugs
 *  ("D:helper", "v1.3.0", "unknown") — each with a per-store count.
 *  projects-summary needs `.size`; orphan-projects lists them. Descendants are
 *  not counted: they are live process rows, not history (#1068). */
export type OrphanCount = { tags: number; events: number; plans: number; worklog: number; prompts: number };
export function orphanCounts(data: DevLogData): Map<string, OrphanCount> {
  const registered = new Set(Object.keys(data.projects));
  // Plausibility gate (#716 pattern): an EMPTY registry beside non-empty stores
  // is a wounded registry (projects.json quarantined at load, or stores restored
  // before it), not a world where every project was deleted. Judging that state
  // would report every live project as an orphan and offer a full-store sweep.
  if (registered.size === 0 && (data.tags.length || data.events.length || data.plans.length || data.worklog.length || data.prompts?.length)) {
    return new Map();
  }
  const counts = new Map<string, OrphanCount>();
  const bump = (name: string, k: keyof OrphanCount) => {
    if (!name || registered.has(name)) return;
    let c = counts.get(name);
    if (!c) { c = { tags: 0, events: 0, plans: 0, worklog: 0, prompts: 0 }; counts.set(name, c); }
    c[k]++;
  };
  for (const t of data.tags) bump(t.project, "tags");
  for (const e of data.events) bump(e.project, "events");
  for (const p of data.plans) bump(p.project, "plans");
  for (const w of data.worklog) bump(w.project, "worklog");
  for (const p of data.prompts ?? []) bump(p.project, "prompts");
  return counts;
}

/** Sessions that WROTE files but emitted no tags — the blind spot in the
 *  "automatic tracking" promise (#434): enforcement covers bad closures and
 *  releases, but a session that ignores the protocol entirely left no trace.
 *  Passive observability ONLY (user directive 2026-06-24: no Stop-time nagging):
 *  this feeds a sidebar counter, never a block. Sessions quieter than `quietMs`
 *  only, so a session still mid-work isn't flagged before its Stop hook had a
 *  chance to store tags. Event retention (~30d) bounds the window naturally. */
/** Tags that RECORD work — the evidence a session described what it wrote. */
const RECORD_TAGS = new Set(["built", "refactor", "update", "bug fix", "security fix", "feature", "done"]);

/** «موسومة جزئيًا» (#558): sessions that wrote SUBSTANTIAL code (minFiles+
 *  distinct files) and did emit tags — so the ghost counter never sees them —
 *  yet recorded ZERO work tags (notes/desc only): the granularity blind spot.
 *  Deliberately conservative (records === 0, not "few"): one -(built) covering
 *  ten files is a legitimate cohesive feature, not under-tagging. Same contract
 *  as untaggedSessionCounts: passive sidebar counter only, quiet sessions only,
 *  window bounded by event retention. */
export function partiallyTaggedCounts(data: DevLogData, quietMs = 30 * 60 * 1000, minFiles = 3): Map<string, number> {
  const tagged = new Set<string>();
  const recorded = new Set<string>();
  for (const t of data.tags) {
    if (!t.session_id) continue;
    tagged.add(t.session_id);
    if (RECORD_TAGS.has(t.tag)) recorded.add(t.session_id);
  }
  const bySession = new Map<string, { project: string; files: Set<string>; lastMs: number }>();
  for (const e of data.events) {
    if (!e.session_id) continue;
    let s = bySession.get(e.session_id);
    if (!s) { s = { project: e.project, files: new Set(), lastMs: 0 }; bySession.set(e.session_id, s); }
    const ms = tsToMs(e.timestamp);
    if (ms > s.lastMs) { s.lastMs = ms; s.project = e.project; }
    if (e.file_path && isSubstantiveWrite(e)) s.files.add(e.file_path);
  }
  const cutoff = Date.now() - quietMs;
  const counts = new Map<string, number>();
  for (const [sid, s] of bySession) {
    if (s.files.size < minFiles || s.lastMs > cutoff) continue;
    if (!tagged.has(sid) || recorded.has(sid)) continue;   // untagged → the ghost counter's case
    counts.set(s.project, (counts.get(s.project) || 0) + 1);
  }
  return counts;
}

export function untaggedSessionCounts(data: DevLogData, quietMs = 30 * 60 * 1000): Map<string, number> {
  const tagged = new Set<string>();
  for (const t of data.tags) if (t.session_id) tagged.add(t.session_id);
  const bySession = new Map<string, { project: string; wrote: boolean; lastMs: number }>();
  for (const e of data.events) {
    if (!e.session_id) continue;
    let s = bySession.get(e.session_id);
    if (!s) { s = { project: e.project, wrote: false, lastMs: 0 }; bySession.set(e.session_id, s); }
    const ms = tsToMs(e.timestamp);
    if (ms > s.lastMs) { s.lastMs = ms; s.project = e.project; }
    if (isSubstantiveWrite(e)) s.wrote = true;
  }
  const cutoff = Date.now() - quietMs;
  const counts = new Map<string, number>();
  for (const [sid, s] of bySession) {
    if (!s.wrote || tagged.has(sid) || s.lastMs > cutoff) continue;
    counts.set(s.project, (counts.get(s.project) || 0) + 1);
  }
  return counts;
}

/**
 * Delete migration/drop backup files (`*.bak`, `*.bak-…`, `*.<stamp>.bak`) in the
 * data dir that are older than `maxAgeDays` (#devops footnote). These pile up
 * from past migrations with no retention; a 30-day window mirrors the tombstone
 * policy in cleanupMissingProjects. Returns how many were removed. Best-effort —
 * never throws (a backup that can't be read is simply skipped).
 * (Moved here from data.ts for the file-size budget.)
 */
export async function cleanupOldBackups(dataDir: string, maxAgeDays = 30): Promise<number> {
  let entries: string[];
  try { entries = await readdir(dataDir); } catch { return 0; }
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const f of entries) {
    if (!/\.bak(?:$|-)/.test(f)) continue;   // report.bakery.txt is nobody's backup
    const fp = join(dataDir, f);
    try {
      if ((await stat(fp)).mtimeMs < cutoff) { await unlink(fp); removed++; }
    } catch { /* unreadable / already gone — skip */ }
  }
  return removed;
}

/**
 * Remove crash-orphaned temp siblings (`*.tmp.<pid>.<ms>`, `*.<pid>.<ms>.tmp`)
 * in the data dir (F-4.94 / T-12). The atomic writer unlinks its sibling on a
 * failed write or rename; only a hard crash between the two can strand one, and
 * nothing swept those — cleanupOldBackups matches `.bak` only. An hour is the
 * age floor: a live write holds its sibling for milliseconds. Returns the names
 * removed. Best-effort, never throws.
 */
export function cleanupOrphanTmp(dataDir: string, maxAgeMs?: number): Promise<string[]> {
  return sweepOrphanTmp(dataDir, maxAgeMs);
}

/**
 * Safety copies of the irreplaceable stores — ONE routine for both callers
 * (#759: this and project-transfer.ts each exported a `backupStores` with
 * different semantics, and importing the wrong one produced no compile error).
 * - Daily (no label): projects.json (the registry — the 2026-07-04 clobber
 *   incident proved recovery needs a disk crawl), tags/plans (they ARE the
 *   history, #432), meta (migration flags, worklog, rejections, per-project
 *   opt-outs). events.json is the deliberate exclusion — high-churn and
 *   retention-pruned, a daily copy would be large and mostly stale. One dated
 *   copy per file per day; best-effort per file, never throws.
 * - Labeled (pre-clear / pre-import): ALL five stores including events — a
 *   destructive mutation follows immediately, so the copy must be complete and
 *   a write failure PROPAGATES so the caller aborts instead of wiping unbacked.
 * `.bak` suffix either way, so cleanupOldBackups' 30-day pruning applies.
 * Returns the store names copied.
 */
const DAILY_STORES = ["projects", "tags", "plans", "meta"] as const;
const ALL_STORES = ["projects", "tags", "events", "plans", "meta"] as const;
export async function backupStores(dataDir: string, label?: string): Promise<string[]> {
  const stamp = label
    ? `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}`
    : new Date().toISOString().slice(0, 10);
  const written: string[] = [];
  for (const name of label ? ALL_STORES : DAILY_STORES) {
    const src = Bun.file(`${dataDir}/${name}.json`);
    if (!(await src.exists())) continue;
    const dest = `${dataDir}/${name}.${stamp}.bak`;
    // One copy per day is the point of the date stamp; the labeled stamp is
    // unique per call, so the skip never applies there.
    if (!label && (await Bun.file(dest).exists())) continue;
    // Daily: an EMPTY store has no history to protect, and copying it takes the
    // day's slot — found by store-quarantine-e2e (wave 9): the quarantine of a
    // corrupt tags.json leaves a fresh `[]`, the boot backup copied that, and the
    // real rows saved minutes later got no daily copy until the next day. Leave
    // the slot for the first non-empty state of the day. Labeled copies still
    // record everything — a pre-destructive snapshot must be complete.
    if (!label && /^\s*(\[\s*\]|\{\s*\})\s*$/.test(await src.text())) continue;
    try {
      await Bun.write(dest, src);
      written.push(name);
    } catch (e) {
      if (label) throw e;   // pre-destructive copy must be complete
      /* daily: unwritable data dir — still valid for this run */
    }
  }
  return written;
}

export const TOMBSTONE_MS = 30 * 24 * 3600 * 1000;

/** A registered project is a "tombstone" when its folder has been gone longer than
 *  `maxAgeMs` (the disconnectedSince marker) AND is STILL missing on disk right now
 *  (a marker can go stale if the drive came back). Shared by the projects-summary
 *  counter and the cleanup-tombstones sweep so they can't disagree.
 *  The probe is diskExists, not existsSync (#1067): only ENOENT means gone. A
 *  permission denial, a busy handle or a locked drive reads as PRESENT, because
 *  the verdict here ends in a full purge of the project's history — an fs
 *  hiccup must never qualify a live project for deletion. Injectable for tests. */
export function isTombstone(project: ProjectProfile, maxAgeMs = TOMBSTONE_MS, exists: ExistsProbe = diskExists): boolean {
  if (!project.disconnectedSince) return false;
  // An unreadable date gives NaN, which must not pass for "long enough ago".
  if (!(Date.now() - Date.parse(project.disconnectedSince) > maxAgeMs)) return false;
  return !!project.path && !exists(project.path);
}

/** Purge every store row whose project is in `gone`: the bulk history arrays
 *  (tags/plans/events/worklog/prompts) plus the per-project remnants that
 *  survived earlier sweeps — injections, rejections, descendants (#1068/#1195:
 *  prompts are the user's own words and descendants the session's child
 *  processes; both carry `project` and both outlived the project until now),
 *  and the meta.json injection-config key. Delete / cleanup-orphans /
 *  cleanup-tombstones all route here so none can forget a store (#408). On-disk
 *  archive months are a separate async pass (purgeProjectArchive in
 *  event-archive.ts) — every caller of this function must call that one too.
 *  Returns the number of rows removed. */
export function purgeProjectData(data: DevLogData, gone: Set<string>): number {
  if (!gone.size) return 0;
  const count = (d: DevLogData) =>
    d.tags.length + d.plans.length + d.events.length + d.worklog.length +
    d.injections.length + (d.rejections?.length ?? 0) + (d.prompts?.length ?? 0) +
    (d.descendants?.length ?? 0) + (d.messages?.length ?? 0) + (d.orders?.length ?? 0);
  const before = count(data);
  data.tags = data.tags.filter(t => !gone.has(t.project));
  data.plans = data.plans.filter(p => !gone.has(p.project));
  data.events = data.events.filter(e => !gone.has(e.project));
  data.worklog = data.worklog.filter(w => !gone.has(w.project));
  data.injections = data.injections.filter(i => !gone.has(i.project));
  if (data.rejections) data.rejections = data.rejections.filter(r => !gone.has(r.project));
  if (data.prompts) data.prompts = data.prompts.filter(p => !gone.has(p.project));
  if (data.descendants) data.descendants = data.descendants.filter(d => !gone.has(d.project));
  // Messages TO a purged project go with it; those it SENT belong to their receivers.
  if (data.messages?.length || data.orders?.length) {
    const living = new Set(Object.entries(data.projects).filter(([n]) => !gone.has(n)).map(([, p]) => p.id));
    data.messages = (data.messages || []).filter(m => living.has(m.to.id));
    data.orders = (data.orders || []).filter(o => living.has(o.owner));
  }
  let removed = before - count(data);
  for (const name of gone) {
    if (data.projectInjectionConfigs[name]) {
      delete data.projectInjectionConfigs[name];
      removed++;
    }
  }
  return removed;
}
