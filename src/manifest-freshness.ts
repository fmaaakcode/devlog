// WHICH files, WHERE, make a project's dependency snapshot stale (#861).
//
// The daemon had two independent ways to notice a dependency change — an
// fs.watch on the project root and a 5-minute mtime sweep — and BOTH read the
// same too-narrow definition: the six manifest names, in the project ROOT only.
// The scanner has never been that narrow (it reads nested layouts via
// NESTED_MANIFEST_DIRS and resolves exact versions out of lockfiles), so the
// detector was blind to changes the scanner would happily have picked up:
//
//   · a Tauri/monorepo layout — `src-tauri/Cargo.toml`, `backend/package.json` —
//     is never watched (fs.watch is non-recursive) and never stat'd, so its
//     snapshot stays stale with NO time bound. Not "refreshes in 5 minutes":
//     never, until something else triggers a rescan.
//   · a lockfile-only change (`cargo update`, `bun install` inside a semver
//     range) touches no manifest at all, so nothing fires — while the displayed
//     versions come FROM the lockfile.
//
// So the definition lives here, once, and both detectors read it. Keeping it
// beside NESTED_MANIFEST_DIRS' consumers is deliberate: when the scanner learns
// a new layout, this is the file that must learn it too.

import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { MANIFEST_FILES, nestedManifestDirs } from "./manifest-dirs";
import { isWorkflowFile, workflowDir } from "./ci-toolchain";
import { NUGET_LOCKFILE, NUGET_SHARED_FILES, findNugetFiles, isNugetManifest } from "./nuget-deps";

/** Declared dependencies — what the user edits (defined in manifest-dirs). */
export { MANIFEST_FILES };

/** Resolved dependencies — what the scanner actually reports versions from, and
 *  what a range-internal upgrade rewrites without touching any manifest. */
export const LOCKFILES = ["Cargo.lock", "package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "uv.lock", "go.sum", "composer.lock", NUGET_LOCKFILE];

/** Every filename whose change can move the snapshot. NuGet's shared files
 *  have fixed names; its project files (`*.csproj`) don't — see isFreshnessHit. */
export const FRESHNESS_FILES = [...MANIFEST_FILES, ...LOCKFILES, ...NUGET_SHARED_FILES];

/** The directories those files are looked for in: the project root plus the
 *  nested layouts the scanner reads. Existence is the caller's business — a
 *  watcher needs the ones that exist, a stat sweep can just miss. */
export function freshnessDirs(root: string): string[] {
  return [root, ...nestedManifestDirs(root)];
}

/** A .NET project file sits in a folder of any name and depth (src/Api/Api.csproj),
 *  so its folder is known only from what the last scan found (#1339). */
const isNugetPath = (path: string) => isNugetManifest(path.split("/").pop() || "");

/** The CI workflows feed the profile too (ciToolchain), under arbitrary file
 *  names — so their folder is watched as a whole: any .yml/.yaml in it counts. */
export const watchedDirs = (root: string, stamps: Record<string, number> = {}) =>
  [...new Set([...freshnessDirs(root), workflowDir(root), ...Object.keys(stamps).filter(isNugetPath).map(p => dirname(join(root, p)))])];

/** Does a change to `name` inside watched `dir` move the snapshot of `root`? */
export function isFreshnessHit(root: string, dir: string, name: string): boolean {
  return dir === workflowDir(root) ? isWorkflowFile(name) : FRESHNESS_FILES.includes(name) || isNugetManifest(name);
}

const listDirSafe = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

type StatMs = (path: string) => Promise<number | null>;
export const fileMtime: StatMs = async p => (await Bun.file(p).stat().catch(() => null))?.mtimeMs ?? null;

/** Every freshness-relevant file under `root` with its modification time, keyed by
 *  its path inside the project. `nuget`: the .NET files, found by walking the tree. */
export async function manifestStamps(root: string, statMs: StatMs = fileMtime, listDir: (dir: string) => string[] = listDirSafe, nuget: string[] = findNugetFiles(root)): Promise<Record<string, number>> {
  const wf = workflowDir(root);
  const paths = [...new Set([
    ...nuget,
    ...freshnessDirs(root).flatMap(dir => [...new Set([...FRESHNESS_FILES, ...listDir(dir).filter(isNugetManifest)])].map(f => join(dir, f))),
    ...listDir(wf).filter(isWorkflowFile).map(n => join(wf, n)),
  ])];
  const times = await Promise.all(paths.map(p => statMs(p)));
  return Object.fromEntries(paths.flatMap((p, i) => (times[i] === null ? [] : [[relative(root, p).replaceAll("\\", "/"), times[i] as number]])));
}

/** What moved since `stamps` were taken — by comparison, not by age: a deleted file
 *  has no time at all, and a restored one an old time, so "newer than the last
 *  scan" missed both. Null when nothing did, or when the project folder itself is
 *  out of reach (an unplugged drive deleted nothing). */
export async function changedStamp(root: string, stamps: Record<string, number>, statMs: StatMs = fileMtime): Promise<string | null> {
  if ((await statMs(root)) === null) return null;
  // The whole tree, for every project: a first .csproj in a deep folder makes a project
  // .NET, and only looking finds it (57 projects took 50 ms together, every 5 minutes).
  const now = await manifestStamps(root, statMs);
  return [...Object.keys(now), ...Object.keys(stamps)].find(k => now[k] !== stamps[k]) ?? null;
}

/**
 * The first freshness-relevant file modified after `sinceMs`, or null when the
 * snapshot is still current. Returns the PATH (not a boolean) so callers can
 * log what actually moved — "stale" with no culprit is unfalsifiable.
 *
 * `statMs` is injected: tests need a virtual filesystem, and an absent file
 * must read as "no signal" (null), never as "changed". `listDir` likewise —
 * it lists the workflows folder, whose file names are not known in advance.
 */
export async function firstChangedSince(
  root: string,
  sinceMs: number,
  statMs: (path: string) => Promise<number | null>,
  listDir: (dir: string) => string[] = listDirSafe,
): Promise<string | null> {
  if (!Number.isFinite(sinceMs)) return null;
  // Stats fan out WITHIN a directory (audit 2026-08-14 E6): one folder's ~16
  // candidate files stat concurrently instead of one-by-one, while directories
  // stay sequential to keep the early exit — a hit in the root (the common
  // case) skips the eight nested-layout folders entirely. The returned culprit
  // is still the first changed file in FRESHNESS_FILES order.
  for (const dir of freshnessDirs(root)) {
    const paths = FRESHNESS_FILES.map(f => join(dir, f));
    const mtimes = await Promise.all(paths.map(p => statMs(p)));
    for (let i = 0; i < paths.length; i++) {
      const m = mtimes[i];
      if (m !== null && m > sinceMs) return paths[i];
    }
  }
  // Last: the workflows. The folder's own mtime catches an added, deleted or
  // renamed workflow; each file's catches an edit in place.
  const wf = workflowDir(root);
  const wfPaths = [wf, ...listDir(wf).filter(isWorkflowFile).map(n => join(wf, n))];
  const wfTimes = await Promise.all(wfPaths.map(p => statMs(p)));
  for (let i = 0; i < wfPaths.length; i++) {
    const m = wfTimes[i];
    if (m !== null && m > sinceMs) return wfPaths[i];
  }
  return null;
}
