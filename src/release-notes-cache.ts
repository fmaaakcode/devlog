// On-disk store of release notes, shared by every project on this machine: the
// notes of hono 5.0.5 are the same text whoever asks. One file per library,
// `<cache>/releases/<eco>/<name>.json`.
//
// It sits BESIDE the data dir, not in it: everything here can be fetched again,
// so it may be deleted at any time and must not ride in backups of the log.

import { mkdir, readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWriteText } from "./atomic-write";
import type { VersionEntry } from "./registry";
import { fetchNotes, type HttpGet, type NoteEntry, type FetchNotesResult, type RepoRef } from "./release-notes";

const DAY = 86_400_000;
/** Authors still edit the notes of a young release (a late security notice). */
const YOUNG_DAYS = 30;
const RECHECK_MS = DAY;
export const CACHE_CAP_BYTES = 50 * 1024 * 1024;

/** `~/.devlog/data` → `~/.devlog/cache`; any other data dir keeps the cache
 *  inside itself, so an isolated run never writes next to its folder. */
export function resolveCacheDir(dataDir: string): string {
  const clean = dataDir.replace(/[\\/]+$/, "");
  return basename(clean) === "data" ? join(dirname(clean), "cache") : join(clean, "cache");
}

interface CacheFile { name: string; ref: RepoRef | null; versions: Record<string, NoteEntry> }

const fileFor = (root: string, eco: string, name: string): string =>
  join(root, "releases", eco.replace(/[^\w.-]/g, "_"), `${encodeURIComponent(name)}.json`);

export async function readNotesCache(root: string, eco: string, name: string): Promise<CacheFile | null> {
  try {
    const j = JSON.parse(await readFile(fileFor(root, eco, name), "utf8")) as CacheFile;
    return j && typeof j.versions === "object" && j.versions ? j : null;
  } catch { return null; }   // absent or damaged: both mean "fetch again"
}

/** Must this version be asked for again? Read text of a settled release is final. */
export function needsFetch(entry: NoteEntry | undefined, date: string | null, now: Date): boolean {
  if (!entry) return true;
  const age = now.getTime() - Date.parse(entry.at);
  if (!(age >= 0)) return true;
  const young = !date || now.getTime() - Date.parse(date) < YOUNG_DAYS * DAY;
  return (young || entry.source === "none" || !!entry.thin) && age >= RECHECK_MS;
}

export interface GatheredNotes {
  notes: NoteEntry[];
  ref: RepoRef | null;
  problems: FetchNotesResult["problems"];
  /** Versions served from an older read because the refresh failed. */
  stale: string[];
}

const inFlight = new Map<string, Promise<unknown>>();

/** Notes for `versions`, from the store where it is good enough and the network
 *  for the rest. A failed read is never stored: the next ask starts clean. */
export async function gatherNotes(
  root: string, eco: string, name: string, versions: VersionEntry[],
  resolveRef: () => Promise<RepoRef | null>, get: HttpGet, now: Date = new Date(),
  read: typeof fetchNotes = fetchNotes,
): Promise<GatheredNotes> {
  const key = `${root}|${eco}:${name}`;
  const run = (inFlight.get(key) ?? Promise.resolve()).catch(() => undefined).then(async (): Promise<GatheredNotes> => {
    const cached = await readNotesCache(root, eco, name);
    const have = cached?.versions ?? {};
    const need = versions.filter(v => needsFetch(have[v.version], v.date, now));
    let ref = cached?.ref ?? null;
    if (!need.length) {
      const fp = fileFor(root, eco, name);
      await utimes(fp, now, now).catch(() => undefined);   // recency drives pruning
      return { notes: versions.map(v => have[v.version]), ref, problems: [], stale: [] };
    }
    ref = (await resolveRef()) ?? ref;
    const got: FetchNotesResult = ref ? await read(name, ref, need, get, now) : { notes: new Map(), problems: [{ what: "repo", why: "not-found" }] };
    const stale: string[] = [];
    const fresh: Record<string, NoteEntry> = {};
    const notes = versions.map(v => {
      const n = got.notes.get(v.version);
      if (n && n.source !== "unfetched") { fresh[v.version] = n; return n; }
      const old = have[v.version];
      if (old) { if (needsFetch(old, v.date, now)) stale.push(v.version); return old; }
      return n ?? { version: v.version, date: v.date, body: "", url: "", source: "unfetched" as const, at: now.toISOString() };
    });
    if (Object.keys(fresh).length) {
      const fp = fileFor(root, eco, name);
      try {
        await mkdir(dirname(fp), { recursive: true });
        await atomicWriteText(fp, JSON.stringify({ name, ref, versions: { ...have, ...fresh } } satisfies CacheFile));
        await pruneNotesCache(root);
      } catch { /* an unwritable cache costs a refetch, never the answer */ }
    }
    return { notes, ref, problems: got.problems, stale };
  });
  inFlight.set(key, run);
  try { return await run; } finally { if (inFlight.get(key) === run) inFlight.delete(key); }
}

/** Over the cap, drop the libraries nobody asked about for longest. Touches only
 *  this store's own `.json` files. */
export async function pruneNotesCache(root: string, capBytes = CACHE_CAP_BYTES): Promise<string[]> {
  const base = join(root, "releases");
  const files: { fp: string; size: number; used: number }[] = [];
  for (const eco of await readdir(base).catch(() => [] as string[])) {
    for (const f of await readdir(join(base, eco)).catch(() => [] as string[])) {
      if (!f.endsWith(".json")) continue;
      const fp = join(base, eco, f);
      const s = await stat(fp).catch(() => null);
      if (s?.isFile()) files.push({ fp, size: s.size, used: s.mtimeMs });
    }
  }
  let total = files.reduce((n, f) => n + f.size, 0);
  const removed: string[] = [];
  if (total <= capBytes) return removed;
  for (const f of files.sort((a, b) => a.used - b.used)) {
    if (total <= capBytes * 0.8) break;
    try { await unlink(f.fp); total -= f.size; removed.push(f.fp); } catch { /* locked: the next write retries */ }
  }
  return removed;
}
