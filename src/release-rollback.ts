/**
 * Real release rollback (#234). Undoing a `-(release)` used to only splice the
 * tag out of data.tags — the on-disk side effects (bumped manifest, vX.Y.Z.html
 * page, releases index, changelog) all survived, leaving the project in a half-
 * released state. This reverses every effect: restore the previous version,
 * delete the release page, rebuild the index (now excluding the release), and
 * drop a changelog line recording the rollback.
 */
import { appendFile, unlink } from "node:fs/promises";
import { currentLang } from "./i18n";
import { join } from "node:path";
import type { DevLogData, TagEntry } from "./types";
import { parseVersion, safeVerSlug, releasesDirFor, writeReleaseIndex } from "./release-html";
import { restoreManifestVersion } from "./version-writer";
import { restoreRecorded, VERSION_TEXT_RE, type RestoreResult } from "./manifest-restore";
import { rollbackText, type RollbackFiles } from "./rollback-text";

export interface RollbackResult {
  version: string;
  restoredTo: string | null;
  htmlDeleted: boolean;
  manifestsRestored: string[];
  /** Written by this release but changed since (a newer release, a manual edit),
   *  so left exactly as they are. */
  manifestsKept: string[];
  /** Could not be put back: the file is gone, locked or unreadable. */
  manifestsFailed: RestoreResult["failed"];
  versions: RestoreResult["versions"];
  /** The release did write a version, but every file changed since. */
  leftAsIs: boolean;
  indexRebuilt: boolean;
}

async function appendRollbackLine(projectPath: string, version: string, files: RollbackFiles): Promise<void> {
  const file = join(projectPath, ".devlog", "DEVLOG_CHANGELOG.md");
  const f = Bun.file(file);
  if (!(await f.exists())) return; // no changelog yet → nothing to annotate
  const time = new Date().toISOString().split("T")[1]?.slice(0, 5) || "00:00";
  // Follows DEVLOG_LANG like every other changelog line (F-6.21 — the rollback
  // line was the one Arabic-only writer left after #906).
  const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);
  const to = rollbackText(files, L);
  // Shaped like appendChangelog's dedup pattern so it's never duplicated.
  const line = L(`\n- ⏪ **rollback** of release ${version} — ${to} (${time})\n`,
    `\n- ⏪ **rollback** تراجُع عن الإصدار ${version} — ${to} (${time})\n`);
  await appendFile(file, line, "utf-8");
}

/**
 * Reverse the on-disk effects of a release whose tag was JUST removed from
 * data.tags. `data.tags` MUST already exclude the rolled-back release so the
 * index regenerates correctly. Returns null when the tag had no parseable
 * version. File ops are best-effort (logged, never throw) so an undo never 500s.
 */
export async function rollbackRelease(releaseTag: TagEntry, data: DevLogData, project: string): Promise<RollbackResult | null> {
  const { version } = parseVersion(releaseTag.content);
  if (!version) return null;
  const projectPath = data.projects[project]?.path;

  // Version to restore = what the manifests ACTUALLY held before this release
  // bumped them (`prevVersion`, stamped by applyRelease only when a write
  // happened). Nothing else is trustworthy (#1125): the previous release TAG
  // used to win, so (a) undoing a release the writer had REFUSED (a downgrade
  // that never touched the file) rewrote a 3.0.0 manifest down to the earlier
  // tag's 2.4.0, and (b) a manual bump between two releases was undone to the
  // older tag instead of the version the release really replaced. No
  // prevVersion ⇒ this release bumped nothing ⇒ the manifests are not ours to
  // touch.
  // Each file goes back to ITS OWN previous version, and only while it still
  // holds what this release wrote: undoing an older release used to pull the
  // manifests back from under the newer one.
  let restoredTo: string | null = null;
  let leftAsIs = false;
  let manifestsKept: string[] = [];
  let manifestsFailed: RestoreResult["failed"] = [];
  let versions: RestoreResult["versions"] = [];
  let manifestsRestored: string[] = [];
  let htmlDeleted = false;
  let indexRebuilt = false;

  if (projectPath) {
    if (releaseTag.bumped) {
      ({ restored: manifestsRestored, kept: manifestsKept, failed: manifestsFailed, versions } = await restoreRecorded(projectPath, releaseTag.bumped));
    } else if (releaseTag.prevVersion && VERSION_TEXT_RE.test(releaseTag.prevVersion)) {
      try {
        // Manifest version fields have no leading "v"; strip it before writing.
        const bare = (v: string) => v.replace(/^v/i, "");
        const ups = await restoreManifestVersion(projectPath, bare(releaseTag.prevVersion), bare(version));
        manifestsRestored = ups.map(u => u.file);
      } catch (e) { console.error("[rollback] manifest restore:", (e as Error)?.message); }
    }
    // The version a file really went back to: the first file of the release may be the one
    // that stayed.
    if (manifestsRestored.length) restoredTo = versions[0]?.to ?? releaseTag.prevVersion ?? null;
    leftAsIs = !restoredTo && !!releaseTag.prevVersion && (!manifestsFailed.length || manifestsKept.length > 0);
    try {
      await unlink(join(releasesDirFor(projectPath), `${safeVerSlug(version)}.html`));
      htmlDeleted = true;
    } catch { /* page may not exist (e.g. html write had failed) */ }
    // The machine-readable twin must go with the page: writeReleaseHtml adopts
    // a same-slug json's baked diff/upcoming on regeneration, so a leftover
    // twin would contaminate a FUTURE release that reuses this version number.
    try {
      await unlink(join(releasesDirFor(projectPath), `${safeVerSlug(version)}.json`));
    } catch { /* twin may not exist */ }
    try {
      await writeReleaseIndex(data, project);
      indexRebuilt = true;
    } catch (e) { console.error("[rollback] index rebuild:", (e as Error)?.message); }
    try {
      await appendRollbackLine(projectPath, version, { restoredTo, manifestsRestored, versions, manifestsKept, manifestsFailed, leftAsIs });
    } catch (e) { console.error("[rollback] changelog line:", (e as Error)?.message); }
  }

  return { version, restoredTo, htmlDeleted, manifestsRestored, versions, manifestsKept, manifestsFailed, leftAsIs, indexRebuilt };
}
