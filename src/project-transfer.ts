// ─── Project transfer: portable export/import of one project's history ───────
// The DevLog store is per-machine (~/.devlog/data) — git carries the code, but
// the project's log never leaves the computer it was written on. When
// development moves between machines (clone on laptop, push, pull on desktop)
// each machine grows a separate, partial history of the SAME project. This
// module makes the log itself portable: a single-JSON bundle (profile + tags +
// plans + events + worklog + monthly archive) downloadable from the dashboard,
// and a merge-import that folds a bundle from another machine into the local
// store.
//
// Merge rules (directive 2026-07-21):
// - Rows keep their original UUID `id` across export/import — importing the
//   same bundle twice skips existing rows instead of duplicating them.
// - `#N` numbers are PER-PROJECT (nextItemNum), so two machines that each
//   started counting independently collide. Imported numbered rows renumber
//   from the local high-water mark up; `relatedTo` follows through the same
//   map. A row already present keeps its local number AND still enters the
//   map, so a re-import remaps references identically every time.
// - The `#N` run that LEADS a closer's text (`-(done) #1 #2`, `-(bug fix) #1
//   cause`), a feature reference (`-(feature update) #1 new text`) and a
//   story's relatedNums travel through the same map (#1192/#1018). closed-items
//   reads those numbers from the content itself, so an un-remapped closer would
//   close an unrelated LOCAL item and leave the imported one open forever —
//   the live two-server experiment (T-158) showed exactly that. A number the
//   map cannot resolve is left as written: it names nothing in the bundle, and
//   inventing a local target would be worse than an honest dangling reference
//   (counted in summary.unresolvedRefs).
// - Profile: local wins; imported values only fill locally-empty fields.
// - Archive months merge file-by-file, id-deduped, rewritten sorted.
// - Machine-local state (injections log, descendants, rejections, migrations,
//   and inbox messages, whose other end is a project of THIS registry)
//   deliberately stays out of the bundle — it describes the machine, not the
//   project.

import { existsSync } from "node:fs";
import { safeProjectKey } from "./path-utils";
import { highestNum, normalizeTagContent } from "./data";
import { FEATURE_REF_TAGS } from "./features";
import { CLOSURE_TAGS, leadingNums } from "./open-items";
import { matchSteps } from "./plan-sync";
import { listArchiveMonths, mutateArchiveMonth, readArchiveMonth, readUndoneMonth } from "./event-archive";
import type {
  DevLogData, EventEntry, InjectionConfig, PlanEntry, ProjectProfile, PromptEntry,
  TagEntry, UndoneRecord, WorklogEntry,
} from "./types";

export const TRANSFER_KIND = "devlog-project-export";
export const TRANSFER_SCHEMA_VERSION = 1;

export interface TransferBundle {
  kind: typeof TRANSFER_KIND;
  schemaVersion: number;
  exportedAt: string;
  project: string;
  profile: ProjectProfile;
  injectionConfig?: Partial<InjectionConfig>;
  tags: TagEntry[];
  plans: PlanEntry[];
  events: EventEntry[];
  worklog: WorklogEntry[];
  /** The user's own words per capture batch (#1068) — narrative layer, part of
   *  the project's history. Optional: bundles written before it existed have
   *  none, and validateBundle does not require it. */
  prompts?: PromptEntry[];
  /** Monthly archive rows for this project, keyed by "YYYY-MM". */
  archive: { events: Record<string, EventEntry[]>; undone: Record<string, UndoneRecord[]> };
}

export interface ImportSummary {
  project: string;
  /** True when the project did not exist locally (registered as-is, numbers kept). */
  created: boolean;
  added: { tags: number; events: number; plans: number; planSteps: number; worklog: number; prompts: number };
  /** Rows skipped because they already exist locally (same id / same step text). */
  skipped: number;
  /** Numbered items whose `#N` shifted to clear the local sequence. */
  renumbered: number;
  /** `#N` references inside closer/feature-ref text that no imported or local
   *  row resolves — left verbatim, reported so the user can inspect them. */
  unresolvedRefs: number;
  /** New project only: the exporting machine's path, dropped because that
   *  folder does not exist on this machine (the profile's `path` is now ""). */
  pathDetached?: string;
  /** Filled by the route after the store merge (separate file-level pass). */
  archive?: { added: number; months: number; failed?: string[] };
}

/** Collect everything the store holds for one project into a portable bundle.
 *  Archive months are read through the same helpers the history views use, so
 *  gz/plain resolution and corrupt-line skipping behave identically. */
export async function buildExportBundle(data: DevLogData, name: string): Promise<TransferBundle | null> {
  const profile = data.projects[name];
  if (!profile) return null;
  const archive: TransferBundle["archive"] = { events: {}, undone: {} };
  for (const month of await listArchiveMonths("events")) {
    const rows = (await readArchiveMonth(month)).filter(e => e.project === name);
    if (rows.length) archive.events[month] = rows;
  }
  for (const month of await listArchiveMonths("undone")) {
    const rows = (await readUndoneMonth(month)).filter(r => r.project === name);
    if (rows.length) archive.undone[month] = rows;
  }
  return {
    kind: TRANSFER_KIND,
    schemaVersion: TRANSFER_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    project: name,
    profile,
    injectionConfig: data.projectInjectionConfigs[name],
    tags: data.tags.filter(t => t.project === name),
    plans: data.plans.filter(p => p.project === name),
    events: data.events.filter(e => e.project === name),
    worklog: data.worklog.filter(w => w.project === name),
    prompts: (data.prompts ?? []).filter(p => p.project === name),
    archive,
  };
}

/** Shape-check an uploaded bundle. Returns a human-readable rejection reason,
 *  or null when the bundle is importable. */
export function validateBundle(raw: unknown): string | null {
  const b = raw as Partial<TransferBundle> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) return "body is not a JSON object";
  if (b.kind !== TRANSFER_KIND) return `kind must be "${TRANSFER_KIND}"`;
  if (typeof b.schemaVersion !== "number" || b.schemaVersion < 1 || b.schemaVersion > TRANSFER_SCHEMA_VERSION)
    return `unsupported schemaVersion ${b.schemaVersion} (this server reads 1..${TRANSFER_SCHEMA_VERSION})`;
  if (typeof b.project !== "string" || !b.project.trim()) return "missing project name";
  // `__proto__` resolved data.projects[name] to Object.prototype and the merge
  // wrote the bundle's desc/about onto every object (path-utils.safeProjectKey).
  if (safeProjectKey(b.project) !== b.project) return `reserved project name "${b.project}"`;
  if (!b.profile || typeof b.profile !== "object") return "missing profile";
  for (const k of ["tags", "plans", "events", "worklog"] as const)
    if (!Array.isArray(b[k])) return `${k} must be an array`;
  return null;
}

// A bundle plan matches a local plan by id (same origin — an earlier import of
// the same machine's history), else by normalized title within the project —
// the same doc:plan re-emitted on two machines mints two ids for one plan.
// The caller checks whose plan it is: an id can also belong to another project.
function findLocalPlan(data: DevLogData, project: string, bp: PlanEntry): PlanEntry | undefined {
  return data.plans.find(p => p.id === bp.id)
    ?? data.plans.find(p => p.project === project && normalizeTagContent(p.title) === normalizeTagContent(bp.title));
}

/** Rewrite the leading `#N #M …` run of a closer/feature-ref text through the
 *  number map — the same run leadingNums() reads, so the renumbered text closes
 *  exactly what the original closed. Trailing prose (the cause) is untouched. */
export function remapLeadingNums(content: string, numMap: Map<number, number>): { content: string; unresolved: number } {
  const m = (content || "").match(/^(?:\s*#\d+)+/);
  if (!m) return { content, unresolved: 0 };
  let unresolved = 0;
  const head = m[0].replace(/#(\d+)/g, (whole, d: string) => {
    const mapped = numMap.get(parseInt(d, 10));
    if (mapped == null) { unresolved++; return whole; }
    return `#${mapped}`;
  });
  return { content: head + content.slice(m[0].length), unresolved };
}

/** Fold a bundle into the store. Pure mutation on `data` — no file I/O — so the
 *  merge semantics are unit-testable; call under withData(). Archive months are
 *  a separate pass (mergeArchiveBundle) because they live outside the store. */
export function applyImportBundle(data: DevLogData, bundle: TransferBundle): ImportSummary {
  const name = bundle.project;
  const existing = data.projects[name];
  const created = !existing;
  const summary: ImportSummary = {
    project: name, created,
    added: { tags: 0, events: 0, plans: 0, planSteps: 0, worklog: 0, prompts: 0 },
    skipped: 0, renumbered: 0, unresolvedRefs: 0,
  };

  const localTagById = new Map<string, TagEntry>();
  for (const t of data.tags) localTagById.set(t.id, t);

  // Local #N high-water mark: the persisted counter OR the highest number any
  // row actually carries — whichever is ahead (same defense assignNum uses).
  let next = 1;
  if (existing) {
    next = Math.max(existing.nextItemNum || 1, highestNum(data, name) + 1);
  }

  // Pass 1 — number map over ALL imported numbered items (tags + plan steps
  // share one per-project sequence). Already-present rows map to their LOCAL
  // number; the rest renumber from the high-water mark up, sorted by original
  // number so relative order survives. A brand-new project keeps its numbers
  // verbatim — there is nothing local to collide with.
  const numMap = new Map<number, number>();
  if (!created) {
    const pending: number[] = [];
    for (const t of bundle.tags) {
      if (t.num == null) continue;
      const local = localTagById.get(t.id);
      if (local?.num != null) numMap.set(t.num, local.num);
      else pending.push(t.num);
    }
    for (const bp of bundle.plans) {
      const localPlan = findLocalPlan(data, name, bp);
      if (localPlan && localPlan.project !== name) continue;   // skipped below, like its tags
      const pairs = matchSteps(localPlan?.steps ?? [], bp.steps, normalizeTagContent);
      for (const s of bp.steps) {
        if (s.num == null) continue;
        const ls = pairs.get(s);
        if (ls?.num != null) numMap.set(s.num, ls.num);
        else pending.push(s.num);
      }
    }
    for (const n of [...new Set(pending)].sort((a, b) => a - b)) {
      if (numMap.has(n)) continue;
      numMap.set(n, next++);
      summary.renumbered++;
    }
  }

  // Tags. relatedTo remaps through the same table; a reference the map cannot
  // resolve is dropped — a dangling pointer at some unrelated local item is
  // worse than no pointer (relatedTo is advisory recurrence data).
  for (const t of bundle.tags) {
    if (localTagById.has(t.id)) { summary.skipped++; continue; }
    const row: TagEntry = { ...t, project: name };
    delete row.bumped;   // describes files on the other machine; prevVersion still guides an undo
    if (!created) {
      if (row.num != null) row.num = numMap.get(row.num) ?? row.num;
      if (row.relatedTo != null) {
        const m = numMap.get(row.relatedTo);
        if (m != null) row.relatedTo = m; else delete row.relatedTo;
      }
      // Closers and feature references carry their target in the TEXT.
      if (CLOSURE_TAGS.has(row.tag) || FEATURE_REF_TAGS.has(row.tag)) {
        const r = remapLeadingNums(row.content, numMap);
        row.content = r.content;
        summary.unresolvedRefs += r.unresolved;
        // A number the bundle cannot explain is some OTHER item here: the closer
        // keeps its words as evidence and closes only what was resolved.
        const refs = row.closes ?? (r.unresolved && CLOSURE_TAGS.has(row.tag) ? leadingNums(t.content) : undefined);
        if (refs) row.closes = refs.map(n => numMap.get(n)).filter((n): n is number => n != null);
        if (t.closes && row.closes) summary.unresolvedRefs += t.closes.length - row.closes.length;
      }
      if (row.relatedNums) {
        const mapped = row.relatedNums.map(n => numMap.get(n)).filter((n): n is number => n != null);
        if (mapped.length) row.relatedNums = mapped; else delete row.relatedNums;
      }
    }
    data.tags.push(row);
    localTagById.set(row.id, row);
    summary.added.tags++;
  }

  // Plans: unmatched plans import whole; a matched plan merges step-by-step —
  // steps paired one to one (matchSteps, so twins stay apart) keep the LOCAL
  // completion state, new steps append with remapped numbers.
  for (const bp of bundle.plans) {
    const localPlan = findLocalPlan(data, name, bp);
    // Already recorded under another project (renamed here, say): not this
    // import's to change. Same verdict as a tag whose id is already present.
    if (localPlan && localPlan.project !== name) { summary.skipped++; continue; }
    if (!localPlan) {
      const steps = bp.steps.map(s => ({
        ...s,
        num: !created && s.num != null ? (numMap.get(s.num) ?? s.num) : s.num,
      }));
      data.plans.push({ ...bp, project: name, steps });
      summary.added.plans++;
      continue;
    }
    const pairs = matchSteps(localPlan.steps, bp.steps, normalizeTagContent);
    for (const s of bp.steps) {
      if (pairs.has(s)) { summary.skipped++; continue; }
      localPlan.steps.push({ ...s, num: s.num != null ? (numMap.get(s.num) ?? s.num) : undefined });
      summary.added.planSteps++;
    }
    if ((bp.updatedAt || "") > (localPlan.updatedAt || "")) localPlan.updatedAt = bp.updatedAt;
  }

  // Events + worklog: plain id-dedup append.
  const eventIds = new Set(data.events.map(e => e.id));
  for (const ev of bundle.events) {
    if (eventIds.has(ev.id)) { summary.skipped++; continue; }
    eventIds.add(ev.id);
    data.events.push({ ...ev, project: name });
    summary.added.events++;
  }
  const worklogIds = new Set(data.worklog.map(w => w.id));
  for (const w of bundle.worklog) {
    if (worklogIds.has(w.id)) { summary.skipped++; continue; }
    worklogIds.add(w.id);
    data.worklog.push({ ...w, project: name });
    summary.added.worklog++;
  }
  // Prompts (#1068): same id-dedup append; absent in pre-prompts bundles.
  if (Array.isArray(bundle.prompts) && bundle.prompts.length) {
    data.prompts ??= [];
    const promptIds = new Set(data.prompts.map(p => p.id));
    for (const p of bundle.prompts) {
      if (!p || typeof p !== "object" || typeof p.id !== "string" || promptIds.has(p.id)) { summary.skipped++; continue; }
      promptIds.add(p.id);
      data.prompts.push({ ...p, project: name });
      summary.added.prompts++;
    }
  }

  // Profile.
  if (created) {
    const profile: ProjectProfile = { ...bundle.profile, name };
    // The exporting machine's disconnection marker describes ITS disk, not
    // this one — cleanupMissingProjects re-derives it locally if warranted.
    delete profile.disconnectedSince;
    // Its `path` describes the other machine's disk too (#1059). Kept verbatim
    // it is a lie every path-reader believes: export-all conjured `D:\work\api\
    // .devlog\` on a machine that never had the folder. A path that does not
    // exist here is detached (empty) — the first hook from the real local clone
    // re-links it through the git-remote relocation rule in scanner.ts, and an
    // empty path is never tombstoned (cleanupMissingProjects skips it).
    if (profile.path && !existsSync(profile.path)) {
      profile.path = "";
      summary.pathDetached = bundle.profile.path;
    }
    let hw = profile.nextItemNum || 1;
    for (const t of bundle.tags) if (t.num && t.num >= hw) hw = t.num + 1;
    for (const p of bundle.plans) for (const s of p.steps) if (s.num && s.num >= hw) hw = s.num + 1;
    profile.nextItemNum = hw;
    data.projects[name] = profile;
  } else {
    for (const k of ["description", "about", "gitRemote", "gitRepoSlug"] as const) {
      if (!existing[k] && bundle.profile[k]) existing[k] = bundle.profile[k];
    }
    existing.nextItemNum = Math.max(existing.nextItemNum || 1, next);
  }
  if (bundle.injectionConfig && !data.projectInjectionConfigs[name]) {
    data.projectInjectionConfigs[name] = bundle.injectionConfig;
  }

  // Restore the order natural ingestion would have produced: imported historic
  // rows appended at the tail would leave consumers that read "latest by
  // position" seeing years-old rows as newest. Stable sort by ISO timestamp.
  if (summary.added.tags) data.tags.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
  if (summary.added.events) data.events.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
  if (summary.added.worklog) data.worklog.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));

  return summary;
}

/** Merge the bundle's archive months into the local archive files. Id-deduped
 *  per month, rewritten sorted; months keep their original names so history
 *  stays where a reader expects it. Renumbering does NOT reach into archived
 *  undone entries — they are frozen evidence, restored manually if ever.
 *  Months that could not be merged are named in `failed`. Run it BEFORE
 *  applyImportBundle: a row marked `archived` leaves the live log later without
 *  being archived again, so the mark comes off when its full copy did not land. */
export async function mergeArchiveBundle(
  archive: TransferBundle["archive"] | undefined,
  project: string,
  liveEvents: EventEntry[] = [],
): Promise<{ added: number; months: number; failed?: string[] }> {
  const out: { added: number; months: number; failed?: string[] } = { added: 0, months: 0 };
  const fail = (name: string) => { out.failed = [...(out.failed ?? []), name]; };
  if (!archive) return out;
  // Each month merges inside ONE write-chain link (mutateArchiveMonth, #747):
  // dedup against a snapshot read OUTSIDE the chain raced concurrent eviction
  // appends, which the rewrite then clobbered.
  for (const [month, rows] of Object.entries(archive.events || {})) {
    if (!Array.isArray(rows)) continue;
    let freshCount = 0;
    const r = await mutateArchiveMonth<EventEntry>("events", month, local => {
      const seen = new Set(local.map(e => e.id));
      const fresh = rows.filter(e => e && typeof e === "object" && e.id && e.project === project && !seen.has(e.id) && seen.add(e.id));
      if (!fresh.length) return null;
      freshCount = fresh.length;
      return [...local, ...fresh].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
    });
    if (!r) {
      fail(`events-${month}`);
      const lost = new Set(rows.map(e => e?.id));
      for (const e of liveEvents) if (e?.archived && lost.has(e.id)) delete e.archived;
    }
    if (r && freshCount) { out.added += freshCount; out.months++; }
  }
  const undoneKey = (r: UndoneRecord) => {
    // Plan steps have no id: the project, plan and number tell twins apart.
    const entry = r.entry as { id?: string; text?: string; num?: number };
    return JSON.stringify([r.undoneAt, r.project, entry.id ?? "", r.planTitle ?? "", entry.num ?? "", entry.text ?? ""]);
  };
  for (const [month, rows] of Object.entries(archive.undone || {})) {
    if (!Array.isArray(rows)) continue;
    let freshCount = 0;
    const r = await mutateArchiveMonth<UndoneRecord>("undone", month, local => {
      const seen = new Set(local.map(undoneKey));
      const fresh = rows.filter(x => x && typeof x === "object" && x.undoneAt && x.entry && x.project === project && !seen.has(undoneKey(x)) && seen.add(undoneKey(x)));
      if (!fresh.length) return null;
      freshCount = fresh.length;
      return [...local, ...fresh].sort((a, b) => (a.undoneAt || "").localeCompare(b.undoneAt || ""));
    });
    if (!r) fail(`undone-${month}`);
    if (r && freshCount) { out.added += freshCount; out.months++; }
  }
  return out;
}
