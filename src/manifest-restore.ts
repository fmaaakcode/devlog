// Undoing a release's version bump, file by file. A release writes several
// manifests that need not have agreed beforehand (package.json 1.0.0 beside
// plugin.json 0.6.0) and may skip one. Restoring them all to ONE remembered
// version changed files the release never wrote and invented versions for the
// rest, so the release now records what each file held, and a file is put back
// only while it still holds what the release wrote.

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicWriteText } from "./atomic-write";
import { findBlockVersion, jsonVersion, syncCargoLockContent } from "./version-writer";
import { decodeRc, encodeRc, depsVersion, restoreRcText } from "./version-writer-cpp";
import type { BumpRecord } from "./types";

// Records travel in the store and in imported bundles, so they are checked, not
// trusted: only the manifests a release can write (version-writer.ts), at their
// exact place in the project, and only version-shaped text goes into them.
const MANIFEST_RE = /^(?:package\.json|composer\.json|dependencies\.json|Cargo\.toml|Cargo\.lock|pyproject\.toml|\.(?:claude|codex)-plugin\/plugin\.json|[^\\/:]+\.rc)$/i;
export const VERSION_TEXT_RE = /^v?\d[0-9A-Za-z.+-]*$/;
const isOurs = (r: BumpRecord): boolean =>
  typeof r?.file === "string" && MANIFEST_RE.test(r.file)
  && [r.from, r.to, ...Object.values(r.parts ?? {})].every(v => typeof v === "string" && VERSION_TEXT_RE.test(v));

/** `raw` with this record undone, or null when the file moved on since. */
function undoText(kind: string, raw: string, r: BumpRecord): string | null {
  if (kind === "Cargo.lock") {
    let out = raw;
    for (const [crate, from] of Object.entries(r.parts ?? {})) out = syncCargoLockContent(out, crate, from, r.to)?.content ?? out;
    return out === raw ? null : out;
  }
  if (kind.endsWith(".toml")) {
    let out = raw;
    for (const [section, from] of Object.entries(r.parts ?? {})) {
      const b = findBlockVersion(out, section);
      if (b?.from === r.to) out = `${out.slice(0, b.start)}${b.prefix}${from}${b.suffix}${out.slice(b.start + b.len)}`;
    }
    return out === raw ? null : out;
  }
  const v = kind === "dependencies.json" ? depsVersion(raw) : jsonVersion(raw);
  return v?.from === r.to ? `${raw.slice(0, v.start)}${r.from}${raw.slice(v.start + v.from.length)}` : null;
}

export interface RestoreResult {
  restored: string[];
  /** The same files by name, with the version each went back to. */
  versions: Array<{ file: string; to: string }>;
  /** Moved on since the release: not ours to touch. */
  kept: string[];
  /** Should have been put back and could not be: gone, locked, unreadable. */
  failed: Array<{ file: string; missing: boolean; error: string }>;
}

/** Best-effort per file: one unreadable manifest never stops the others. */
export async function restoreRecorded(projectPath: string, records: BumpRecord[]): Promise<RestoreResult> {
  const restored: string[] = [], kept: string[] = [], versions: RestoreResult["versions"] = [], failed: RestoreResult["failed"] = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!isOurs(r)) { kept.push(String(r?.file)); continue; }
    const file = join(projectPath, r.file);
    try {
      let next: string | Uint8Array | null;
      if (/\.rc$/i.test(r.file)) {
        const { text, enc } = decodeRc(await readFile(file));
        const out = restoreRcText(text, r);
        next = out === null ? null : encodeRc(out, enc);
      } else next = undoText(basename(r.file), await readFile(file, "utf8"), r);
      if (next === null) { kept.push(file); continue; }
      await atomicWriteText(file, next);
      restored.push(file);
      versions.push({ file: r.file, to: r.from });
    } catch (e) {
      console.error("[rollback] manifest restore:", (e as Error)?.message);
      failed.push({ file: r.file, missing: (e as { code?: string })?.code === "ENOENT", error: (e as Error)?.message || String(e) });
    }
  }
  return { restored, versions, kept, failed };
}
