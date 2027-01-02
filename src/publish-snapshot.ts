// Snapshot publishing — the copy step between the private working tree and
// the public distribution repo, made a computed plan instead of a hand copy.
// The gap this closes was measured, not imagined: the public tree sat one
// release behind (v3.62.0 vs v3.63.0) with 5 files missing and 17 differing,
// and the only CI the project has runs on the public side — so a release
// whose snapshot was skipped was never checked by anything automatic.
//
// The plan is pure: given the source file list (everything git would ship:
// tracked + untracked-not-ignored, computed by the caller) and the target's
// current list, it says which files to copy (new or byte-different) and
// which to delete (present in the target, absent from the source). The
// script applies it and records `.devlog/publish.json` so doctor can raise
// SNAPSHOT_LAG the next time the two manifests disagree. It never commits or
// pushes — git stays with the release specialist.

import { compareSemver } from "./version-writer";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./data";
import { normalizePath } from "./path-utils";

export interface SnapshotPlan {
  copy: string[];
  delete: string[];
  same: number;
}

/** Paths never carried into the snapshot even when git would list them. An environment
 *  file holds secrets wherever it sits: `backend/.env` is as private as the root's. */
export const NEVER_SHIP: ReadonlyArray<RegExp> = [
  /^\.devlog(?:\/|$)/, /^\.devlog-data(?:-backups)?(?:\/|$)/, /(?:^|\/)\.env(?:[./]|$)/i, /^\.claude(?:\/|$)/,
];

export function shippable(rel: string): boolean {
  return !NEVER_SHIP.some(re => re.test(rel));
}

/** Byte-compare two files; a missing target counts as different. */
export function sameBytes(a: string, b: string): boolean {
  try {
    const x = readFileSync(a);
    const y = readFileSync(b);
    return x.length === y.length && x.equals(y);
  } catch { return false; }
}

export function planSnapshot(
  sourceRoot: string, sourceFiles: string[],
  targetRoot: string, targetFiles: string[],
  same: (a: string, b: string) => boolean = sameBytes,
): SnapshotPlan {
  const src = new Set(sourceFiles.filter(shippable));
  const dst = new Set(targetFiles.filter(shippable));
  const plan: SnapshotPlan = { copy: [], delete: [], same: 0 };
  for (const rel of [...src].sort()) {
    if (dst.has(rel) && same(join(sourceRoot, rel), join(targetRoot, rel))) plan.same++;
    else plan.copy.push(rel);
  }
  for (const rel of [...dst].sort()) if (!src.has(rel)) plan.delete.push(rel);
  return plan;
}

/** The `version` of a package.json, or null. */
export function manifestVersion(root: string): string | null {
  try {
    const v = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.version;
    return typeof v === "string" ? v : null;
  } catch { return null; }
}

export interface PublishRecord { target: string; at: string; version: string | null }

/** Doctor's view: is the recorded snapshot target behind this tree? */
export function snapshotLag(sourceRoot: string, record: PublishRecord | null): { source: string; target: string; targetDir: string } | null {
  if (!record?.target) return null;
  const source = manifestVersion(sourceRoot);
  const target = manifestVersion(record.target);
  // A mirror at a NEWER version is not behind: re-publishing would take it back.
  if (!source || !target || compareSemver(target, source) >= 0) return null;
  return { source, target, targetDir: record.target };
}

// ── Approved targets ─────────────────────────────────────────────────────────
// `.devlog/publish.json` lives in the repo, so a cloned project can ship one
// naming ANY checkout on the machine — and the daemon's post-release chain
// would mirror over it, deleting what that checkout has and the source lacks.
// The repo record therefore only says WHERE; whether DevLog may write there is
// decided by this per-machine list in the data dir. A manual run of the
// script is the approval; the daemon's own run (`--auto`) refuses a target
// that isn't on it, which surfaces as a failed post-release step.
const TARGETS_FILE = () => join(DATA_DIR, "publish-targets.json");

function readTargets(): Record<string, string> {
  try { return JSON.parse(readFileSync(TARGETS_FILE(), "utf8")) as Record<string, string>; } catch { return {}; }
}

export function isApprovedTarget(source: string, target: string): boolean {
  return readTargets()[normalizePath(source)] === normalizePath(target);
}

export function approveTarget(source: string, target: string): void {
  const all = readTargets();
  all[normalizePath(source)] = normalizePath(target);
  writeFileSync(TARGETS_FILE(), JSON.stringify(all, null, 2), "utf8");
}
