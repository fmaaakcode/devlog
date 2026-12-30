// A corrupt store must never pass unnoticed — nor cost the user their history.
//
// data.ts quarantines an unparseable store (`<store>.json.corrupt-<stamp>`).
// Before this module it then booted that store EMPTY, said so only in
// server.log, and offered no way back: the user kept working on a blank log
// for days without knowing, and a hand copy of a `.bak` while the daemon ran
// was overwritten by the in-memory cache on its next save.
//
// Now: (1) restoreNewestBackup loads the newest `.bak` that parses and writes
// it back in place — a day-old history beats an empty one, and the corrupt
// original stays quarantined for manual recovery; (2) every quarantine is
// appended to `store-incidents.jsonl`, which SessionStart (every project) and
// doctor read, so Claude tells the user. An incident stays visible for
// INCIDENT_DAYS, or until the user deletes its `.corrupt-*` file (the ack).

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteText } from "./atomic-write";

export const INCIDENTS_FILE = "store-incidents.jsonl";
const INCIDENT_DAYS = 7;

export interface StoreIncident {
  /** Store file name, e.g. `tags.json`. */
  store: string;
  /** Where the corrupt original was moved (absolute); absent = the file was missing. */
  quarantinedTo?: string;
  /** The `.bak` file name loaded in its place; absent = none parsed → empty store. */
  restoredFrom?: string;
  at: string;
}

/** Does a parsed store have the container its fallback has (list / object)? Valid
 *  JSON of the wrong shape is as unusable as broken JSON. */
export function sameShape(value: unknown, fallback: unknown): boolean {
  return !!value && typeof value === "object" && Array.isArray(value) === Array.isArray(fallback);
}

/** Backup names of `base` in `dir`, newest first. The day comes from the name;
 *  within one day the file's own time decides, because a daily name carries no
 *  hour and sorted below every pre-import copy of that day, even an older one. */
function backupsOf(dir: string, base: string): string[] {
  const day = (f: string) => f.slice(base.length + 1, base.length + 11);
  const time = (f: string) => { try { return statSync(join(dir, f)).mtimeMs; } catch { return 0; } };
  return readdirSync(dir).filter(f => f.startsWith(`${base}.`) && f.endsWith(".bak"))
    .map(f => ({ f, day: day(f), ms: time(f) }))
    .sort((a, b) => b.day.localeCompare(a.day) || b.ms - a.ms || b.f.localeCompare(a.f))
    .map(x => x.f);
}

/** Is there a backup of any of these store files? */
export function anyBackup(paths: string[]): boolean {
  return paths.some(p => { try { return backupsOf(dirname(p), basename(p, ".json")).length > 0; } catch { return false; } });
}

/** Newest `<base>.*.bak` beside `path` with the shape of `fallback`, written back
 *  over `path`. A backup that holds rows wins over a newer empty one. null when
 *  none is usable — the caller falls back to the empty store. */
export async function restoreNewestBackup<T>(path: string, fallback: T): Promise<{ value: T; from: string } | null> {
  const base = basename(path).replace(/\.json$/, "");
  let baks: string[] = [];
  try {
    baks = backupsOf(dirname(path), base);
  } catch { return null; }
  let empty: { value: T; from: string; text: string } | null = null;
  for (const bak of baks) {
    try {
      const text = readFileSync(join(dirname(path), bak), "utf8");
      const value = JSON.parse(text) as T;
      if (!sameShape(value, fallback)) continue;
      if (!Object.keys(value as object).length) { empty ??= { value, from: bak, text }; continue; }
      await atomicWriteText(path, text);
      return { value, from: bak };
    } catch { /* this backup is unreadable or corrupt too — try the next older one */ }
  }
  if (!empty) return null;
  await atomicWriteText(path, empty.text);
  return { value: empty.value, from: empty.from };
}

/** A store file that is GONE while its backups are still there was lost, not new:
 *  the daily copy is only made of a store with rows, and «clear all» writes empty
 *  files rather than deleting them. Booting empty buried the history without a
 *  word (#1514). null = nothing to restore (a first boot, or no usable backup). */
export async function restoreMissing<T>(path: string, fallback: T): Promise<T | null> {
  if (!anyBackup([path])) return null;
  // Another process may be mid-rename over it: a store that comes back is no loss.
  for (let i = 0; i < 4; i++) { await Bun.sleep(150); if (existsSync(path)) return null; }
  const restored = await restoreNewestBackup(path, fallback);
  const rows = restored ? Object.keys(restored.value as object).length : 0;
  if (restored && !rows) return restored.value;
  recordIncident(dirname(path), { store: basename(path), ...(restored ? { restoredFrom: restored.from } : {}), at: new Date().toISOString() });
  console.error(`[store] ${path} is missing — ${restored ? `restored from ${restored.from}` : "no backup parsed; continuing with an empty store"}.`);
  return restored ? restored.value : null;
}

export function recordIncident(dataDir: string, incident: StoreIncident): void {
  try { appendFileSync(join(dataDir, INCIDENTS_FILE), `${JSON.stringify(incident)}\n`); }
  catch { /* the log line in data.ts still carries it */ }
}

/** Unacknowledged incidents: recent, and their quarantined file (if any) still on disk. */
export function openIncidents(dataDir: string, now = Date.now()): StoreIncident[] {
  let text = "";
  try { text = readFileSync(join(dataDir, INCIDENTS_FILE), "utf8"); } catch { return []; }
  const out: StoreIncident[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const i = JSON.parse(line) as StoreIncident;
      // A line without a readable date or store name cannot be shown, and one
      // such line used to fail every project's session start.
      if (typeof i.store !== "string" || typeof i.at !== "string") continue;
      if (!(now - Date.parse(i.at) <= INCIDENT_DAYS * 86_400_000)) continue;
      if (i.quarantinedTo && !existsSync(i.quarantinedTo)) continue;
      out.push(i);
    } catch { /* torn line */ }
  }
  return out;
}

type Lang = (en: string, ar: string) => string;

/** One line per incident, for the SessionStart context and doctor. */
export function incidentLine(i: StoreIncident, L: Lang): string {
  const day = i.at.slice(0, 16).replace("T", " ");
  if (!i.quarantinedTo) {
    return i.restoredFrom
      ? L(`${i.store} was missing (${day}) — restored from backup ${i.restoredFrom}; anything recorded after that backup is missing.`,
          `${i.store} كان مفقودًا (${day}) — استُرجع من النسخة الاحتياطية ${i.restoredFrom}؛ ما سُجّل بعدها مفقود.`)
      : L(`${i.store} was missing (${day}) and NO backup could be read — that store restarted EMPTY.`,
          `${i.store} كان مفقودًا (${day}) ولا نسخة احتياطية سليمة — بدأ هذا المخزن فارغًا.`);
  }
  return i.restoredFrom
    ? L(`${i.store} was corrupt (${day}) — restored from backup ${i.restoredFrom}; anything recorded after that backup is missing. Corrupt original kept at ${i.quarantinedTo} (delete it once checked).`,
        `${i.store} كان تالفًا (${day}) — استُرجع من النسخة الاحتياطية ${i.restoredFrom}؛ ما سُجّل بعدها مفقود. الأصل التالف محفوظ في ${i.quarantinedTo} (احذفه بعد التحقق).`)
    : L(`${i.store} was corrupt (${day}) and NO backup could be read — that store restarted EMPTY. Corrupt original kept at ${i.quarantinedTo} for manual recovery.`,
        `${i.store} كان تالفًا (${day}) ولا نسخة احتياطية سليمة — بدأ هذا المخزن فارغًا. الأصل التالف محفوظ في ${i.quarantinedTo} للاسترجاع اليدوي.`);
}
