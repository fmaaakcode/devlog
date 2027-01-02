// The store: where DevLog's state lives on disk and how it is read and written.
// Everything else in the codebase gets its data through this module.
//
// The state is SPLIT across sibling files (tags.json, events.json, plans.json,
// projects.json, meta.json — the `F` map) rather than one data.json, because a
// single file meant every write rewrote the whole history. Saving is staged in
// WRITE_PHASES and each file is written atomically (temp + rename), so a crash
// mid-save can never leave a half-written store; DATA_DIR honors
// DEVLOG_DATA_DIR (and the test-isolation guard makes sure a test run can never
// point at the user's real data).
//
// Concurrency has exactly one rule: any handler that reads, mutates and writes
// back MUST go through withData(). It serializes the whole load → mutate → save
// cycle, and drops the shared cache if the mutation throws so a half-applied
// state can never be persisted later. Reading `data` directly and saving is the
// bug this module exists to prevent.
//
// Tag SEMANTICS (the closure vocabulary, the open-item resolvers, text
// normalization) live in ./open-items — pure rules with no I/O. They are
// re-exported below, so `from "./data"` keeps working for every existing
// caller.

import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { anyBackup, recordIncident, restoreMissing, restoreNewestBackup, sameShape } from "./store-incidents";
import type { DevLogData, InjectionConfig, TagEntry } from "./types";
import { normalizeSlashes, safeProjectKey, type ExistsProbe } from "./path-utils";
import { diskExists } from "./disk-probe";
import { atomicWriteText } from "./atomic-write";
import { withLockRetry } from "./fs-retry";
import { assertTestDataDirIsolated } from "./data-guard";
import { resolveDataDir } from "./hook-state-dir";
import { resolvePort } from "./port";
import { CLOSER_FOR, isStepClosed, NUMBERED_TAGS, openBugs, openSecurity, openTodos } from "./open-items";

// Tag semantics moved to ./open-items (file-size ratchet); re-exported so the
// ~40 existing `from "./data"` call sites stay valid.
export {
  normalizeTagContent, SECURITY_OPEN_TAGS, isReport, CLOSER_FOR, CLOSER_KINDS, OPENER_TO_CLOSER,
  NUMBERED_OPENABLE, NUMBERED_TAGS, CLOSURE_TAGS, leadingNums, closerNums, closerRefs, singleHashNum, closedNums,
  latestCloserTs, openTodos, openBugs, openSecurity, isStepClosed, openPlanSteps,
  openOutdatedLibs, inflightClosures,
} from "./open-items";
export type { OpenItemOpts, OpenPlanStep, OutdatedLib, InflightClosures } from "./open-items";

export const DEFAULT_INJECTION_CONFIG: InjectionConfig = {
  sessionStart: true,
  // Conditional injection: returns empty unless Claude closed something
  // since last inject (siblings reminder) OR user typed `?open`. Cheap by
  // default — see inject.ts buildContext for the gating.
  userPromptSubmit: true,
  // Position memory (#486): inject a file's tag history the first time a
  // session opens it. On by default — fires only when the file HAS a story,
  // at most once per file per session; opt out per project via the dashboard.
  preToolUseRead: true,
  outdatedLibs: true, // surface outdated libs at SessionStart; opt out per project
  describeNudge: true, // nudge for missing desc/about; survives sessionStart off
  toolchainNews: true, // a new Rust/Bun release, once per release per project
  upcomingItems: true, // show the «قادمة» awareness line in the open summaries
  mailAlert: "prompt", // waking a silent session spends quota: the user opts in
  mailAction: "ask", // the classic flow: Claude asks before checking and before doing
  mailActionAt: "",
  mailSend: "usual",
  claudeMd: false,
  contextMd: false,
  standardsEnforce: true, // standards enforcement ON by default; opt out per project
};

/**
 * Reduce a stored global injection config to the keys that actually DIFFER from
 * the code defaults (#810).
 *
 * The store used to hold the fully-merged blob — every key, whether or not the
 * user ever touched it. Because `getEffectiveConfig` layers DEFAULT < stored <
 * per-project, a key frozen in the store outranks the default forever: flipping
 * a default in code then reached nobody who already had a config on disk. That
 * is how `preToolUseRead` stayed off everywhere after its default became `true`.
 *
 * Persisting only the deltas restores the intended precedence: an untouched key
 * is ABSENT, so it follows the default and picks up future changes; a key the
 * user deliberately set still differs, so it survives and keeps winning. Unknown
 * keys (renamed or removed settings) are dropped rather than carried forever.
 *
 * Applied on both load and save, so the invariant holds no matter which write
 * path ran — and an existing full-blob store is normalized the first time it is
 * read, not only after the next dashboard toggle.
 */
export function injectionOverrides(cfg: Partial<InjectionConfig> | undefined): Partial<InjectionConfig> {
  const out: Partial<InjectionConfig> = {};
  for (const key of Object.keys(DEFAULT_INJECTION_CONFIG) as (keyof InjectionConfig)[]) {
    const v = cfg?.[key];
    if (v === undefined) continue;
    if (v !== DEFAULT_INJECTION_CONFIG[key]) Object.assign(out, { [key]: v });
  }
  return out;
}

// Base dir for data + static files. In a compiled single-file binary,
// import.meta.dir points into Bun's virtual fs ("$bunfs" / "~BUN"), which is
// read-only — so data must live next to the executable instead. In dev it is
// the repo root (parent of src/). DEVLOG_DATA_DIR always overrides.
const COMPILED = import.meta.dir.includes("$bunfs") || import.meta.dir.includes("~BUN");
const DIR = COMPILED ? dirname(process.execPath) : import.meta.dir.replace(/[\\/]src$/, "");
export const DATA_FILE = `${DIR}/data.json`;            // legacy (kept for migration)
// When DevLog runs as a Claude Code plugin, its code lives in the plugin cache,
// which Claude Code REPLACES wholesale on every `/plugin update` — writing data
// under DIR there would wipe the user's entire history on the first update. The
// hook that spawns the server (ensure-server.sh, invoked as a plugin hook) has
// CLAUDE_PLUGIN_ROOT in its env, which the detached server inherits, so we use it
// to detect plugin mode and store data in a stable per-user dir that survives
// updates. DEVLOG_DATA_DIR always overrides; a manual `bun start` from the repo
// (no CLAUDE_PLUGIN_ROOT) keeps the in-repo .devlog-data as before.
export const PLUGIN_MODE = !!process.env.CLAUDE_PLUGIN_ROOT;
// The rule itself lives in hook-state-dir.ts, shared with the Stop hook (#1040)
// so hook state and store data resolve to the same place on every machine.
export const DATA_DIR = resolveDataDir(process.env, DIR, homedir());
// Refuse a non-temporary DATA_DIR under bun test (#736) — see data-guard.ts.
assertTestDataDirIsolated(process.env.NODE_ENV, DATA_DIR, tmpdir());

const F = {
  projects: `${DATA_DIR}/projects.json`,
  tags:     `${DATA_DIR}/tags.json`,
  events:   `${DATA_DIR}/events.json`,
  plans:    `${DATA_DIR}/plans.json`,
  meta:     `${DATA_DIR}/meta.json`,
} as const;
export type StoreKey = keyof typeof F;
const STORE_KEYS: ReadonlyArray<StoreKey> = ["projects", "tags", "events", "plans", "meta"];

// Per-store content version: bumped every time a store's bytes actually change
// on disk (a write whose hash differs from the last one) and every time the
// cache is (re)loaded from disk. Derived from the hash guard that already runs,
// so it is exact without any mutation-site discipline — a caller that wants to
// memoize something over a store (the recall index over `tags`) keys on it and
// never sees a stale view. Monotonic within the process; meaningless across.
const storeVersions: Record<StoreKey, number> = { projects: 0, tags: 0, events: 0, plans: 0, meta: 0 };
export function storeVersion(k: StoreKey): number { return storeVersions[k]; }
export { resolvePort };
export const PORT = resolvePort(process.env.DEVLOG_PORT);

let cache: DevLogData | null = null;

/**
 * Drop the in-memory store cache so the next reader reloads from disk. For the
 * top-level uncaughtException/unhandledRejection handlers: an error that never
 * passed through withData's catch leaves the shared object half-mutated, and
 * the next successful save would persist that state with no trace.
 */
export function dropCache(): void {
  cache = null;
}
let loadPromise: Promise<DevLogData> | null = null;

async function readJsonOr<T>(path: string, fallback: T): Promise<T> {
  const f = Bun.file(path);
  if (!(await f.exists())) {
    const restored = await restoreMissing(path, fallback);
    if (restored !== null) return restored;
    if (!(await Bun.file(path).exists())) return fallback;   // else it came back while we looked
  }
  // Read and parse SEPARATELY: only a parse failure means corruption. Lumping
  // them (the old `f.json()` catch) meant a transient Windows read error —
  // AV/backup briefly holding the file (EBUSY/EACCES) — took the quarantine
  // path too: a healthy store renamed away and the server booting an empty
  // registry that the next save persists (R3 review). Reads get a short retry
  // for exactly those locks, then PROPAGATE — a loud failed boot with the
  // store intact beats a quiet boot with the store gone.
  let text: string;
  for (let attempt = 1; ; attempt++) {
    try { text = await f.text(); break; }
    catch (e) {
      if (attempt >= 3) {
        console.error(`[store] ${path} unreadable after ${attempt} attempts (${(e as Error)?.message}) — NOT quarantining; failing this load so the on-disk store stays authoritative.`);
        throw e;
      }
      await Bun.sleep(150 * attempt);
    }
  }
  try {
    const value = JSON.parse(text) as T;
    if (!sameShape(value, fallback)) throw new Error("valid JSON, but not this store's shape");
    return value;
  } catch (e) {
    // A PRESENT-but-unparseable store is not a soft failure: silently returning
    // the fallback meant the next save rewrote the file and buried the history
    // for good (#432). Quarantine the corrupt original under a dated name — the
    // next save then writes a fresh file while the evidence stays on disk for
    // manual recovery (`.corrupt-*` never matches the `.bak` pruning) — and say
    // so loudly; this is the one read failure that must never pass unnoticed.
    const at = new Date().toISOString();
    const dest = `${path}.corrupt-${at.replace(/[:.]/g, "-")}`;
    // Another program holding the file blocks the move. Booting empty then let
    // the next save replace the only original: fail this load, as for a file
    // that cannot be read, and the next call tries again.
    try { await withLockRetry(() => rename(path, dest)); }
    catch (err) {
      console.error(`[store] ${path} is corrupt and could not be moved aside (${(err as Error)?.message}) — failing this load so the original stays in place.`);
      throw err;
    }
    // Restore the newest backup that parses instead of booting empty
    // (src/store-incidents.ts). Either way the incident is recorded so
    // SessionStart and doctor tell the user.
    const restored = await restoreNewestBackup<T>(path, fallback);
    recordIncident(dirname(path), { store: basename(path), quarantinedTo: dest, ...(restored ? { restoredFrom: restored.from } : {}), at });
    console.error(`[store] ${path} is corrupt (${(e as Error)?.message}) — quarantined to ${dest}; ${restored ? `restored from ${restored.from}` : "no backup parsed — continuing with an empty store"}.`);
    return restored ? restored.value : fallback;
  }
}

async function readFromDisk(): Promise<DevLogData> {
  // Split layout wins when ANY of its five stores exists — not projects.json
  // alone (#761): a missing projects.json with intact tags/events fell through
  // to legacy/empty, and the first save overwrote the survivors with [].
  // All five gone with their backups still there is the same loss, not a first boot.
  const stores = Object.values(F);
  if (stores.some(p => existsSync(p)) || (!existsSync(DATA_FILE) && anyBackup(stores))) {
    if (!existsSync(F.projects)) console.error("[store] projects.json missing while sibling split stores exist — restoring its newest backup; without one the registry starts empty and projects re-register on their next hook event.");
    const projects = await readJsonOr<DevLogData["projects"]>(F.projects, {});
    const tags = await readJsonOr<DevLogData["tags"]>(F.tags, []);
    const events = await readJsonOr<DevLogData["events"]>(F.events, []);
    const plans = await readJsonOr<DevLogData["plans"]>(F.plans, []);
    const meta = await readJsonOr<Partial<DevLogData>>(F.meta, {});
    return {
      projects,
      tags,
      events,
      plans,
      worklog: meta.worklog || [],
      prompts: meta.prompts || [],
      injections: meta.injections || [],
      injectionConfig: injectionOverrides(meta.injectionConfig),
      projectInjectionConfigs: meta.projectInjectionConfigs || {},
      descendants: meta.descendants || [],
      rejections: meta.rejections || [],
      migrations: meta.migrations || {},
      processedBatches: meta.processedBatches || [],
      messages: meta.messages || [],
      orders: meta.orders || [],
    };
  }
  // Legacy fallback + migration. Same armored read as the split stores: a
  // corrupt data.json quarantines (with retry on transient locks) instead of
  // throwing the whole boot — the split path already got this care, the
  // migration path never did.
  const legacy = Bun.file(DATA_FILE);
  if (await legacy.exists()) {
    const raw = await readJsonOr<Partial<DevLogData> & { changes?: DevLogData["events"] }>(DATA_FILE, {});
    const data: DevLogData = {
      projects: raw.projects || {},
      events: raw.events || raw.changes || [],
      tags: raw.tags || [],
      plans: raw.plans || [],
      worklog: raw.worklog || [],
      prompts: raw.prompts || [],
      injections: raw.injections || [],
      injectionConfig: injectionOverrides(raw.injectionConfig),
      projectInjectionConfigs: raw.projectInjectionConfigs || {},
      descendants: raw.descendants || [],
      rejections: raw.rejections || [],
      migrations: raw.migrations || {},
      processedBatches: raw.processedBatches || [],
      messages: raw.messages || [],
      orders: raw.orders || [],
    };
    await migrateToSplit(data);
    return data;
  }
  return emptyData();
}

/** A store with nothing in it — first boot and «clear all» (#1060 class). Required:
 *  a new field in DevLogData fails the build here instead of surviving a wipe. */
export function emptyData(): Required<DevLogData> {
  return {
    projects: {}, events: [], tags: [], plans: [], worklog: [], prompts: [],
    injections: [], injectionConfig: {}, projectInjectionConfigs: {},
    descendants: [], rejections: [], migrations: {}, processedBatches: [],
    messages: [], orders: [],
  };
}

async function migrateToSplit(data: DevLogData) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeAllSplit(data);
  // Keep data.json as backup so we never lose original; suffix with timestamp.
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await rename(DATA_FILE, `${DATA_FILE}.${stamp}.bak`);
    console.log(`[migrate] split layout written; legacy data.json moved to data.json.${stamp}.bak`);
  } catch (e) {
    console.error("[migrate] backup rename failed:", (e as Error)?.message);
  }
}

// Write to a sibling .tmp file then atomically rename over the target — the
// shared writer in atomic-write.ts (temp + fsync + rename, sibling unlinked on
// failure; see its header). ~1-5ms per store write; the lastWritten hash-skip
// keeps the hook path well under 10ms.
const atomicWrite = atomicWriteText;

// Hash of the last body written to each section file, so an append that only
// touches `events` doesn't rewrite the (much larger) `tags`+`events`+rest blob
// every time — write amplification was ~5MB per single-event hook (R4 devops F2).
const lastWritten = new Map<string, string>();

// #596: no transaction spans the five split stores, so ORDER is the consistency
// bound — row streams (tags/events/plans) land before the files that count or
// summarize them (projects' nextItemNum, meta's flags/batch fingerprints). A
// mid-group death then only leaves counters BEHIND rows, the direction assignNum
// and the idempotent migrations already self-heal; the reverse tear is not.
export const WRITE_PHASES: ReadonlyArray<ReadonlyArray<keyof typeof F>> =
  [["tags", "events", "plans"], ["projects", "meta"]];

// Compact (no `null, 2`): these are machine-read data files, not human-edited;
// pretty-printing inflated every write ~30-40% for no benefit (R4 devops F2).
function serializeStore(data: DevLogData, k: StoreKey): string {
  switch (k) {
    case "projects": return JSON.stringify(data.projects);
    case "tags":     return JSON.stringify(data.tags);
    case "events":   return JSON.stringify(data.events);
    case "plans":    return JSON.stringify(data.plans);
    case "meta":     return JSON.stringify({
      worklog: data.worklog,
      prompts: data.prompts || [],
      injections: data.injections,
      injectionConfig: injectionOverrides(data.injectionConfig),
      projectInjectionConfigs: data.projectInjectionConfigs,
      descendants: data.descendants,
      rejections: data.rejections || [], // was dropped on every write → lost on reload (#32)
      migrations: data.migrations || {},
      processedBatches: data.processedBatches || [],
      messages: data.messages || [],
      orders: data.orders || [],
    });
  }
}

// Under `bun test` every narrowed save is AUDITED: the stores the caller left
// out are serialized anyway and compared with the last write, and a drift
// throws — so a `touches` declaration that lies fails the suite loudly instead
// of losing a row silently in production. Costs the full stringify, which is
// exactly what production skips; tests pay it, users don't.
const AUDIT_TOUCHES = process.env.NODE_ENV === "test" || process.env.DEVLOG_AUDIT_TOUCHES === "1";

async function writeAllSplit(data: DevLogData, touches: ReadonlySet<StoreKey> | null = null) {
  await mkdir(DATA_DIR, { recursive: true });
  for (const phase of WRITE_PHASES) {
    // Settled, not all: the lock is released once this returns, and a store still
    // being written after a sibling failed would land over the next save.
    const done = await Promise.allSettled(phase.map(async (k) => {
      const p = F[k];
      if (touches && !touches.has(k)) {
        // The caller declared it did not change this store: the whole
        // serialize → hash → compare cost is skipped. On the hook hot path
        // (one event per tool call) that is the 8MB tags stringify, ~85% of
        // all saves, thrown away every time before this narrowing existed.
        if (!AUDIT_TOUCHES) return;
        const prev = lastWritten.get(p);
        if (prev !== undefined && prev !== String(Bun.hash(serializeStore(data, k)))) {
          throw new Error(`[store] undeclared write: '${k}' changed in a withData() whose touches were [${[...touches].join(", ")}] — add it to the declaration`);
        }
        return;
      }
      const body = serializeStore(data, k);
      const h = String(Bun.hash(body));
      // Skip the I/O only when this section is byte-identical to our last write
      // AND the file is actually on disk (guards against external deletion / a
      // test that wiped DATA_DIR but kept this in-process cache).
      if (lastWritten.get(p) === h && existsSync(p)) return;
      await atomicWrite(p, body);
      if (lastWritten.get(p) !== h) storeVersions[k]++;
      lastWritten.set(p, h);
    }));
    const failed = done.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}

export async function loadData(): Promise<DevLogData> {
  if (cache) return cache;
  if (!loadPromise) {
    loadPromise = readFromDisk().then(
      d => {
        cache = d; loadPromise = null;
        // The files may have been replaced by hand since our last write: a
        // remembered hash would skip the save that should reach them.
        lastWritten.clear();
        // A fresh object from disk: whatever anyone memoized over the previous
        // cache is stale by definition, even if the bytes happen to match.
        for (const k of STORE_KEYS) storeVersions[k]++;
        return d;
      },
      // readJsonOr now propagates unreadable-file errors (transient locks)
      // instead of quarantining. Clear the in-flight slot so the NEXT call
      // retries from disk — caching the rejection would wedge every future
      // loadData behind one transient failure.
      err => { loadPromise = null; throw err; },
    );
  }
  return loadPromise;
}

let lastCleanup = 0;
const CLEANUP_INTERVAL = 3600000; // 1 hour

// Backup housekeeping (cleanupOldBackups / backupStores) moved to
// ./maintenance.ts with the upcoming feature — file-size budget.

export async function cleanupMissingProjects(data: DevLogData, exists: ExistsProbe = diskExists): Promise<boolean> {
  if (Date.now() - lastCleanup < CLEANUP_INTERVAL) return false;
  lastCleanup = Date.now();
  // P1.1: never auto-delete. A missing path may be a temporarily disconnected
  // external drive, WSL mount, or network share — silent deletion of all tags
  // + plans is unrecoverable. Mark instead; a manual cleanup endpoint can
  // delete tombstones older than e.g. 30 days when the user opts in.
  // The marker is the first step of that 30-day fuse, so it uses diskExists
  // (#1067): only ENOENT is "missing". existsSync read a permission denial or a
  // busy handle as gone, and a live project on a locked drive walked the whole
  // fuse to a purge.
  let changed = false;
  for (const [_name, project] of Object.entries(data.projects)) {
    if (!project.path) continue;
    const present = exists(project.path);
    if (!present && !Number.isFinite(Date.parse(project.disconnectedSince ?? ""))) {   // absent or unreadable
      project.disconnectedSince = new Date().toISOString();
      changed = true;
    } else if (present && project.disconnectedSince) {
      delete project.disconnectedSince;
      changed = true;
    }
  }
  if (changed) await saveData(data);
  return changed;
}

// Maintenance verdicts (orphans / tombstones / purge / untagged sessions) live
// in ./maintenance — extracted for the file-size budget; pure functions only.

// Write lock to prevent concurrent writes corrupting data.json
let writing = false;
let pendingWrite: DevLogData | null = null;
// Touches of the coalesced pending write: the UNION of every declaration that
// folded into it, and `null` (= every store) as soon as one of them was
// undeclared — a narrowed save must never shadow a wider one it absorbed.
let pendingTouches: Set<StoreKey> | null = null;
let pendingTouchesKnown = false;

// NOT exported (audit 2026-08-13, هـ‑2): when a write is in flight this
// coalesces into pendingWrite and returns BEFORE anything hits the disk — an
// awaiting caller that then reads the file sees old bytes. Every caller must go
// through withData, whose FIFO lock is what actually upholds the
// "awaited means persisted" contract; exporting this left the trap open to the
// first new caller.
async function saveData(data: DevLogData, touches: ReadonlySet<StoreKey> | null = null) {
  cache = data;
  if (writing) {
    if (!pendingWrite || !pendingTouchesKnown) { pendingTouches = touches ? new Set(touches) : null; pendingTouchesKnown = true; }
    else if (pendingTouches && touches) for (const k of touches) pendingTouches.add(k);
    else pendingTouches = null;
    pendingWrite = data;
    return;
  }
  writing = true;
  try {
    await writeAllSplit(data, touches);
  } finally {
    writing = false;
    if (pendingWrite) {
      const next = pendingWrite;
      const nextTouches = pendingTouches;
      pendingWrite = null;
      pendingTouches = null;
      pendingTouchesKnown = false;
      await saveData(next, nextTouches);
    }
  }
}

/** Options for withData. `touches` narrows the save to the stores the mutator
 *  changed; every store it leaves out is neither serialized nor hashed. Omit
 *  it (the default) when in doubt — that is today's behavior, every store
 *  checked. Declarations are audited under `bun test` (see writeAllSplit). */
export interface WithDataOpts { touches?: ReadonlyArray<StoreKey> }

/**
 * Serialize a load → mutate → save cycle. Use this for any handler that
 * reads `data`, mutates it, and writes back — without it, two concurrent
 * handlers can read the same snapshot, both push, and produce duplicates
 * (typical race in dedup logic). Returns whatever the inner function returns.
 *
 * The lock is process-wide and FIFO; throughput is bounded by serialized
 * writes, which is acceptable for a single-user localhost server.
 */
let mutationLock: Promise<unknown> = Promise.resolve();

export async function withData<T>(fn: (data: DevLogData) => Promise<T> | T, opts: WithDataOpts = {}): Promise<T> {
  const prev = mutationLock;
  let release: () => void = () => { /* replaced with the real resolver on the next line */ };
  mutationLock = new Promise<void>(r => { release = r; });
  const touches = opts.touches ? new Set<StoreKey>(opts.touches) : null;
  try {
    await prev.catch(() => { /* wait for previous holder; its error is not ours */ });
    const data = await loadData();
    try {
      const result = await fn(data);
      await saveData(data, touches);
      return result;
    } catch (err) {
      // #449: fn mutates the SHARED cache object in place. If it throws after
      // a partial mutation, nothing is saved (good) — but the cache would keep
      // the half-applied state, and the next successful save would persist it
      // to disk with no trace. Drop the cache so the next reader reloads the
      // last consistent state from disk. Cheaper than structuredClone-ing the
      // whole store on every mutation just to guard the rare failure path.
      cache = null;
      throw err;
    }
  } finally {
    release();
  }
}

const BAD_TOKENS = new Set(["undefined", "null", "unknown", "system", "bundled", ""]);
// Match `name@version — message`. Version may contain hyphens (e.g.
// `vendored-unknown`) so the version-stop class only excludes whitespace
// and the em-dash separator, NOT the hyphen. The name may START with `@`
// (npm scope: `@types/node@18.0.0 — …`, #1016) — without the optional `@`
// the split landed on the scope's own `@`, the name came out "" (a BAD_TOKEN)
// and every scoped package read as malformed.
const MALFORMED_PARSE_RE = /^(@?[^@\s]*)@([^\s—]*?)\s*[—-]\s/;

export function isMalformedPkgDescriptor(content: string): boolean {
  const m = content.match(MALFORMED_PARSE_RE);
  if (!m) {
    // Fallback shape: `<word> <dash> <word>` with both sides being a bad token
    // (catches `undefined  — undefined` style without `@`).
    const m2 = content.trim().match(/^(\S+)\s*[—-]+\s*(\S+)/);
    if (!m2) return false;
    return BAD_TOKENS.has(m2[1].toLowerCase()) && BAD_TOKENS.has(m2[2].toLowerCase());
  }
  const name = m[1].toLowerCase();
  const version = m[2].toLowerCase();
  if (BAD_TOKENS.has(name) || BAD_TOKENS.has(version)) return true;
  if (version.startsWith("vendored-") || name.startsWith("vendored-")) return true;
  return false;
}

// Shared engine of the two one-time cleanups below: splice out every tag of
// one kind whose content is a malformed package descriptor, gated on v1/v2
// migration flags (both flags are stamped so a store that never ran v1 skips
// straight past it). Splicing rather than emitting a fix tag keeps the record
// clean: these were scanner artifacts, and a phantom incident shouldn't appear
// in release notes as "vulnerability resolved". Idempotent; returns the number
// of tags removed.
/** Archive hook for the cleanups: receives the rows about to be removed, returns
 *  false to REFUSE the removal (nothing is spliced, the migration is not
 *  stamped, the next boot retries). server.ts passes the `undone` archive
 *  stream; tests pass a stub. Injected rather than imported because
 *  event-archive imports DATA_DIR from this module. */
export type CleanupArchiver = (rows: TagEntry[]) => Promise<boolean>;

async function cleanupMalformedTags(data: DevLogData, tag: string, v1Key: string, v2Key: string, archive: CleanupArchiver): Promise<number> {
  if (!data.migrations) data.migrations = {};
  if (data.migrations[v2Key]) return 0;
  const doomed = data.tags.filter(t => t.tag === tag && isMalformedPkgDescriptor(t.content));
  // Archive BEFORE the splice (#1016). These rows are machine-derived, but the
  // classifier has been wrong before (every scoped npm package read as
  // malformed until the `@?` fix above) and the ONLY thing standing between a
  // mis-classification and 17 deleted security tags was two flags in the same
  // meta.json whose loss re-arms this cleanup. Recoverable via GET /api/undone.
  if (doomed.length && !(await archive(doomed))) {
    console.error(`[migrate] ${v2Key}: archive refused — ${doomed.length} tag(s) kept, migration not stamped`);
    return 0;
  }
  // By row, not by id: a healthy row sharing the id was never archived.
  const gone = new Set(doomed);
  data.tags = data.tags.filter(t => !gone.has(t));
  data.migrations[v1Key] = true;
  data.migrations[v2Key] = true;
  return doomed.length;
}

/**
 * One-time cleanup: delete malformed `security` tags created by older
 * Vuln API versions (pre-v0.5.1-beta) that returned bogus results for
 * unscannable inputs (vendored / undefined / null / unknown packages).
 *
 * Strict pattern: name AND/OR version is one of `undefined`, `null`,
 * `unknown`, `system`, `bundled`, or starts with `vendored-`. Only `tag`
 * === "security" is touched (not `security:own` / `security:dep` — those
 * are user-authored and more sensitive).
 *
 * v2 re-runs to catch a second source of the same content shape: a runtime
 * check that hit a 4xx response and produced `undefined  — undefined`. The
 * root cause is fixed at the call site, so this is purely retrospective.
 */
export function cleanupMalformedSecurityTags(data: DevLogData, archive: CleanupArchiver): Promise<number> {
  return cleanupMalformedTags(data, "security", "cleanup_malformed_security_v1", "cleanup_malformed_security_v2", archive);
}

/**
 * One-time cleanup: delete malformed `outdated` tags created when older
 * Vuln API versions cross-matched a vendored/undefined package against an
 * unrelated registry entry and reported a bogus latest version (e.g.
 * `rnnoise@vendored-unknown — احدث: 0.1.8`). Same shape detection as the
 * security cleanup.
 *
 * v2 re-runs because the regex was fixed to keep hyphens inside the version
 * capture (so `vendored-unknown` isn't truncated to `vendored` and skipped).
 */
export function cleanupMalformedOutdatedTags(data: DevLogData, archive: CleanupArchiver): Promise<number> {
  return cleanupMalformedTags(data, "outdated", "cleanup_malformed_outdated_v1", "cleanup_malformed_outdated_v2", archive);
}

/**
 * Backfill `num` on tags + plan steps for items that pre-date the numbering
 * feature. Idempotent: skips items already numbered. Touches `nextItemNum`
 * on each project profile so future allocations continue cleanly.
 *
 * Returns true if anything changed (caller may want to persist).
 */
/** The highest `#N` anything in the project carries: tags, plan steps, waiting
 *  inbox messages, standing orders. 0 = none. */
export function highestNum(data: DevLogData, project: string): number {
  const id = data.projects[project]?.id;
  let max = 0;
  const see = (n: number | undefined) => { if (typeof n === "number" && n > max) max = n; };
  for (const t of data.tags) if (t.project === project) see(t.num);
  for (const p of data.plans) if (p.project === project) for (const s of p.steps) see(s.num);
  if (id) {
    for (const m of data.messages || []) if (m.to.id === id) see(m.num);
    for (const o of data.orders || []) if (o.owner === id) see(o.num);
  }
  return max;
}

export function backfillNums(data: DevLogData): boolean {
  let changed = false;
  for (const [name, profile] of Object.entries(data.projects)) {
    // The counter can be BEHIND the rows (a restored projects.json), never trusted alone.
    let next = Math.max(profile.nextItemNum ?? 0, highestNum(data, name) + 1);
    // Number any open openable tags that lack a num. "Open" is the app's own verdict:
    // a report that came back after its fix has a closer with its text and is open.
    const tags = data.tags.filter(t => t.project === name);
    const open = tags.some(t => typeof t.num !== "number" && NUMBERED_TAGS.has(t.tag))
      ? new Set([...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)].map(t => t.id)) : new Set<string>();
    for (const t of tags) {
      if (typeof t.num === "number" || !NUMBERED_TAGS.has(t.tag)) continue;
      if (CLOSER_FOR[t.tag] && !open.has(t.id)) continue;   // closed; a feature has no closer and is always numbered
      t.num = next++;
      changed = true;
    }
    // Number plan steps that lack a num (only open ones — closed steps don't
    // need a number because nobody will close them again)
    for (const p of data.plans) {
      if (p.project !== name) continue;
      for (const s of p.steps) {
        if (typeof s.num === "number") continue;
        if (isStepClosed(s)) continue;
        s.num = next++;
        changed = true;
      }
    }
    if (profile.nextItemNum !== next) {
      profile.nextItemNum = next;
      changed = true;
    }
  }
  return changed;
}

/**
 * Allocate the next monotonic item number for a project. Used to tag open
 * items (todo / bug found / security / plan step) so Claude can close them
 * by `#N` instead of verbatim text. Numbers are never reused — closed items
 * keep their number for history.
 *
 * Self-heals if `nextItemNum` is missing or behind: scans existing nums on
 * tags + plan steps for this project and starts above the max.
 */
export function assignNum(data: DevLogData, project: string): number {
  const profile = data.projects[project];
  // Throw, never a plausible-looking number: every silent `return 1` hands two
  // items the same #N, and closure matches by number alone — one -(done) #1
  // would close both. All callers guard on data.projects[project] first.
  if (!profile) throw new Error(`assignNum: unknown project "${project}"`);

  // The persisted counter is untrustworthy on its own: applyPreservedScan used
  // to drop it, and restoring projects.json from a .bak rewinds it while
  // tags.json keeps the higher numbers — the counter and the numbered items
  // live in two files with no consistency boundary. Always take the max of the
  // persisted counter and the live high-water mark, so a behind counter can
  // never hand out a number an open item already carries (closure matches by
  // number alone — one -(done) #N would silently close both).
  const next = Math.max(profile.nextItemNum ?? 0, highestNum(data, project) + 1);
  profile.nextItemNum = next + 1;
  return next;
}

export function projectName(cwd: string): string {
  return safeProjectKey(normalizeSlashes(cwd).split("/").filter(Boolean).pop() || "unknown");
}
