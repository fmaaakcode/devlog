// «قدرات المشروع» (feature inventory) — the client-language capability list.
//
// Work tags (built/refactor/…) record DELTAS in developer language; clients ask
// about STATE ("does the system support X?"). A `-(feature)` records one
// client-visible capability when it lands; the CURRENT list is derived here:
// every feature tag, minus those closed by `-(feature removed) #N`, with text
// overridden by the latest `-(feature update) #N <new text>`.
//
// Features ride the SAME per-project numbering as todos/bugs (assignNum) but are
// deliberately NOT part of the open-item machinery (CLOSER_FOR / open-items /
// release guard): a capability is a fact, not tracked debt — it never blocks a
// release and never triggers closure checks. Resolution is pure and derived on
// read; nothing beyond the tags themselves is stored.

import { clip } from "./clip";
import type { DevLogData } from "./types";
import { leadingNums } from "./data";
import { isRealVersion, parseVersion, parseVersionMarker, sameVersion } from "./release-html";

/** Closer verbs that reference a feature by `#N`. */
export const FEATURE_REF_TAGS = new Set(["feature update", "feature removed"]);

export interface FeatureItem {
  num?: number;
  /** Current text — the latest applied `feature update`, else the opener's. */
  text: string;
  /** ISO timestamp of the opening `-(feature)`. */
  addedAt: string;
  /** ISO timestamp of the last applied `-(feature update)`, when any. */
  updatedAt?: string;
  /** Version of the first release cut AFTER the feature landed — the release
   *  that shipped it. Absent = not released yet. */
  sinceVersion?: string;
  /** #1188: the tag's `[vX.Y.Z]` marker named a version NO recorded release
   *  carries. The marker is kept on the tag but attribution fell back to the
   *  timestamp rule — an unknown version must never mint a phantom release
   *  group in the inventory or the client report. */
  unknownVersion?: string;
}

/** Strip the leading `#N` reference (+ separators) off an update/removed body. */
export function stripFeatureRef(content: string): string {
  return (content || "").replace(/^(?:\s*#\d+)+[\s,،:—–-]*/, "").trim();
}

/** The single `#N` a feature update/removed targets, or null. */
export function featureRefNum(content: string): number | null {
  const nums = leadingNums(content);
  return nums.length === 1 ? nums[0] : null;
}

/**
 * The project's CURRENT capabilities, chronological (oldest first). Pure —
 * derived from the tag log on every read, so undo/edit of any tag is
 * reflected immediately.
 */
export function featureList(data: DevLogData, project: string): FeatureItem[] {
  const tags = data.tags.filter(t => t.project === project);

  // Releases (real versions only), ascending — to attribute each feature to
  // the first release cut after it landed.
  const releases = tags
    .filter(t => t.tag === "release" && isRealVersion(t.content))
    .map(t => ({ ms: +new Date(t.timestamp), version: parseVersion(t.content).version }))
    .sort((a, b) => a.ms - b.ms);
  // `>=`, not `>`: a feature stored in the SAME batch as its release (the
  // feature-nudge continuation) can share the release's millisecond — it still
  // shipped in that release, not the next one.
  const shippedIn = (ms: number): string | undefined =>
    releases.find(r => r.ms >= ms)?.version;

  const removed = new Set<number>();
  for (const t of tags) {
    if (t.tag !== "feature removed") continue;
    for (const n of leadingNums(t.content)) removed.add(n);
  }

  // Latest update per feature number (tags are appended in order; a later
  // update overwrites an earlier one).
  const updates = new Map<number, { text: string; at: string }>();
  for (const t of tags) {
    if (t.tag !== "feature update") continue;
    const num = featureRefNum(t.content);
    const text = stripFeatureRef(t.content);
    if (num === null || !text) continue;
    updates.set(num, { text, at: t.timestamp });
  }

  const out: FeatureItem[] = [];
  for (const t of tags) {
    if (t.tag !== "feature") continue;
    if (typeof t.num === "number" && removed.has(t.num)) continue;
    const upd = typeof t.num === "number" ? updates.get(t.num) : undefined;
    // Explicit [vX.Y.Z] marker (the backfill path) overrides the timestamp
    // attribution: the capability shipped in that PAST release, resolved to the
    // recorded release's spelling. A marker naming NO recorded release (#1188)
    // used to be kept as written — minting a version that never existed as a
    // group in every inventory surface; now it degrades to the timestamp rule
    // and is flagged, and the entry hint (diagnoseFeatureMarker) says so.
    const mk = parseVersionMarker(t.content);
    const pinned = mk ? releases.find(r => sameVersion(r.version, mk.version))?.version : undefined;
    const since = pinned ?? shippedIn(+new Date(t.timestamp));
    out.push({
      ...(typeof t.num === "number" ? { num: t.num } : {}),
      text: upd?.text ?? (mk ? mk.text : t.content),
      addedAt: t.timestamp,
      ...(upd ? { updatedAt: upd.at } : {}),
      ...(since ? { sinceVersion: since } : {}),
      ...(mk && !pinned ? { unknownVersion: mk.version } : {}),
    });
  }
  return out;
}

/**
 * Work vs. declared capabilities since the last release — feeds the soft
 * release nudge: `built > 0 && features === 0` suggests the response is about
 * to ship client-visible work without declaring any capability. Counts
 * `built`/`update` as work evidence (the same kinds the bump auto-detector
 * treats as feature-level).
 */
export function featuresSinceLastRelease(data: DevLogData, project: string): { built: number; features: number } {
  let lastReleaseMs = 0;
  for (const t of data.tags) {
    if (t.project !== project || t.tag !== "release") continue;
    const ms = +new Date(t.timestamp);
    if (ms > lastReleaseMs) lastReleaseMs = ms;
  }
  let built = 0;
  let features = 0;
  for (const t of data.tags) {
    if (t.project !== project) continue;
    if (lastReleaseMs && +new Date(t.timestamp) <= lastReleaseMs) continue;
    if (t.tag === "built" || t.tag === "update") built++;
    // A [vX.Y.Z]-marked feature is a backfill of a PAST release — it says
    // nothing about the upcoming one, so it must not satisfy the nudge.
    else if (t.tag === "feature" && !parseVersionMarker(t.content)) features++;
  }
  return { built, features };
}

// ── Backfill corpus (`-(ask:backfill)`) ─────────────────────────────────────
// The inventory only fills FORWARD (the release nudge asks for one capability
// per release); projects with a pre-feature-era history never catch up. This
// serves the raw material — every release no capability is attributed to, with
// its summary and the built/update texts of its range — so Claude can PROPOSE
// `-(feature) [vX.Y.Z] …` declarations for user approval. Deriving the client
// language is Claude's work, never the server's (same split as retro).

/** Material lines per release / max line length — corpus stays in-context small. */
const MATERIAL_CAP = 6;
const MATERIAL_LINE_CAP = 160;

export interface BackfillRelease {
  version: string;
  date: string;
  summary: string;
  /** built/update texts of the release's range (capped, longest lines truncated). */
  material: string[];
  /** How many material lines were dropped by the cap. */
  materialMore: number;
}

/**
 * Releases not covered by any declared capability, oldest first. Coverage
 * counts features retired AFTER their release shipped — a capability that
 * genuinely shipped and was removed later still covered it; proposing it again
 * would resurrect a dead capability. A feature removed BEFORE its attributing
 * release was cut is different (#617): featureList had already dropped it at
 * cut time, so that release shipped with NO such capability line — counting it
 * as coverage hid the release from the backfill list forever.
 */
export function backfillCorpus(data: DevLogData, project: string): {
  totalReleases: number;
  uncovered: BackfillRelease[];
} {
  const tags = data.tags.filter(t => t.project === project);
  const releases = tags
    .filter(t => t.tag === "release" && isRealVersion(t.content))
    .map(t => ({ ms: +new Date(t.timestamp), ...parseVersion(t.content) }))
    .sort((a, b) => a.ms - b.ms);

  // First removal moment per feature number — only the time-attribution path
  // consults it. Marker ([vX.Y.Z]) declarations keep covering even when removed:
  // the backfill line documented a PAST ship, and re-proposing it would
  // resurrect a dead capability (the original rationale above).
  const removedAt = new Map<number, number>();
  for (const t of tags) {
    if (t.tag !== "feature removed") continue;
    const ms = +new Date(t.timestamp);
    for (const n of leadingNums(t.content)) {
      const cur = removedAt.get(n);
      if (cur === undefined || ms < cur) removedAt.set(n, ms);
    }
  }

  const covered = new Set<string>();
  for (const t of tags) {
    if (t.tag !== "feature") continue;
    const mk = parseVersionMarker(t.content);
    // A marker naming no recorded release falls back to the time, as in featureList.
    const pinned = mk && releases.find(r => sameVersion(r.version, mk.version));
    if (pinned) { covered.add(pinned.version.replace(/^v/i, "")); continue; }
    const rel = releases.find(r => r.ms >= +new Date(t.timestamp));
    if (!rel) continue;
    const rm = typeof t.num === "number" ? removedAt.get(t.num) : undefined;
    if (rm !== undefined && rm <= rel.ms) continue;   // removed before the cut — never shipped (#617)
    covered.add(rel.version.replace(/^v/i, ""));
  }

  const uncovered: BackfillRelease[] = [];
  let prevMs = 0;
  for (const r of releases) {
    if (!covered.has(r.version.replace(/^v/i, ""))) {
      const lines = tags
        .filter(t => (t.tag === "built" || t.tag === "update") &&
          +new Date(t.timestamp) > prevMs && +new Date(t.timestamp) <= r.ms)
        .map(t => (t.content.length > MATERIAL_LINE_CAP ? `${clip(t.content, MATERIAL_LINE_CAP)}…` : t.content));
      uncovered.push({
        version: r.version,
        date: new Date(r.ms).toISOString(),
        summary: r.summary,
        material: lines.slice(0, MATERIAL_CAP),
        materialMore: Math.max(0, lines.length - MATERIAL_CAP),
      });
    }
    prevMs = r.ms;
  }
  return { totalReleases: releases.length, uncovered };
}

export interface FeatureRefProblem {
  kind: "no-ref" | "no-text" | "no-match" | "already-removed" | "unknown-version";
  tag: string;
  num?: number;
  /** `unknown-version` only: the `[vX.Y.Z]` marker text that matched no release. */
  version?: string;
}

/**
 * #1188: a `-(feature) [vX.Y.Z] …` whose marker names a version no recorded
 * release carries. Advisory, not a rejection — the tag IS stored (attributed by
 * its date, see featureList) — but silently accepting it left a typo'd backfill
 * looking like a shipped release with no hint at entry. Returns null for a
 * marker-less feature or a marker that resolves.
 */
export function diagnoseFeatureMarker(
  tag: string, content: string, data: DevLogData, project: string,
): FeatureRefProblem | null {
  if (tag !== "feature") return null;
  const mk = parseVersionMarker(content);
  if (!mk) return null;
  const known = data.tags.some(t =>
    t.project === project && t.tag === "release" && isRealVersion(t.content)
    && sameVersion(parseVersion(t.content).version, mk.version));
  return known ? null : { kind: "unknown-version", tag, version: mk.version };
}

/**
 * Validate a `-(feature update)` / `-(feature removed)` reference BEFORE it is
 * stored, so a junk `#N` never silently no-ops (mirrors diagnoseClosureMismatch
 * for work closures). Returns null when the reference is sound.
 */
export function diagnoseFeatureRef(
  tag: string, content: string, data: DevLogData, project: string,
): FeatureRefProblem | null {
  if (!FEATURE_REF_TAGS.has(tag)) return null;
  const num = featureRefNum(content);
  if (num === null) return { kind: "no-ref", tag };
  if (tag === "feature update" && !stripFeatureRef(content)) return { kind: "no-text", tag, num };
  const opener = data.tags.find(t =>
    t.project === project && t.tag === "feature" && typeof t.num === "number" && t.num === num);
  if (!opener) return { kind: "no-match", tag, num };
  const isRemoved = data.tags.some(t =>
    t.project === project && t.tag === "feature removed" && leadingNums(t.content).includes(num));
  if (isRemoved) return { kind: "already-removed", tag, num };
  return null;
}
