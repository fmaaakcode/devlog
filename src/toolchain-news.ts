// "A new Rust is out": one line at session start, once per release per project,
// so nobody has to ask in every project. It carries no notes — it tells Claude to
// pull them with `-(ask:upgrade) rust`, and stops once that answer was served.
//
// The state is one small file beside the store, not a field of the project: a
// rescan rewrites profiles, and losing this file costs one repeated line.

import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteText } from "./atomic-write";
import { registryCheckDisabled } from "./check-flags";
import { DATA_DIR } from "./data";
import { isVersionBehind, versionHistory } from "./registry";
import { softFail } from "./soft-fail";
import { TOOLS, usesTool } from "./toolchain-notes";
import type { ProjectProfile } from "./types";

const FRESH_MS = 6 * 3_600_000;
/** A session never waits longer than this for the lookup; a late answer is kept
 *  for the next one. */
const WAIT_MS = 1500;

interface State {
  latest: Record<string, { version: string; date: string | null; at: string }>;
  reviewed: Record<string, Record<string, string>>;
}
const FILE = join(DATA_DIR, "toolchain-news.json");
let state: State | null = null;

function load(): State {
  if (state) return state;
  try {
    const j = JSON.parse(readFileSync(FILE, "utf8")) as Partial<State>;
    state = { latest: j.latest ?? {}, reviewed: j.reviewed ?? {} };
  } catch { state = { latest: {}, reviewed: {} }; }   // absent or damaged: start over
  return state;
}
async function save(): Promise<void> {
  try { await mkdir(DATA_DIR, { recursive: true }); await atomicWriteText(FILE, JSON.stringify(load())); }
  catch (e) { softFail("toolchain-news.save", e); }
}

export const reviewedVersion = (project: string, tool: string): string | undefined => load().reviewed[project]?.[tool];

export async function markReviewed(project: string, tool: string, version: string): Promise<void> {
  const s = load(), had = s.reviewed[project]?.[tool];
  if (had && !isVersionBehind(had, version)) return;
  s.reviewed[project] = { ...s.reviewed[project], [tool]: version };
  await save();
}

const running = new Map<string, Promise<void>>();

/** Learn the newest release of the languages this project uses. */
export async function refreshToolchainNews(profile: ProjectProfile | undefined, now = Date.now(), history = versionHistory): Promise<void> {
  if (!profile || registryCheckDisabled()) return;
  const due = Object.keys(TOOLS).filter(k => usesTool(profile, k) && !(now - Date.parse(load().latest[k]?.at ?? "") < FRESH_MS));
  if (!due.length) return;
  const all = Promise.all(due.map(k => {
    const p = running.get(k) ?? (async () => {
      const top = (await history(...TOOLS[k].history))[0];
      if (!top) return;
      load().latest[k] = { version: top.version, date: top.date, at: new Date(now).toISOString() };
      await save();
    })().catch(e => softFail("toolchain-news.refresh", e)).finally(() => running.delete(k));
    running.set(k, p);
    return p;
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise(r => { timer = setTimeout(r, WAIT_MS); })]);
  clearTimeout(timer);
}

/** The session-start line, or "" when every release was already gone through. */
export function toolchainNewsLine(project: string, profile: ProjectProfile, L: (en: string, ar: string) => string): string {
  const s = load();
  const due = Object.keys(TOOLS).filter(k => {
    const top = s.latest[k]?.version, seen = s.reviewed[project]?.[k];
    return top && usesTool(profile, k) && (!seen || isVersionBehind(seen, top));
  });
  if (!due.length) return "";
  const what = due.map(k => `${TOOLS[k].label} ${s.latest[k].version}${s.latest[k].date ? ` (${s.latest[k].date?.slice(0, 10)})` : ""}`).join(L(" and ", " و"));
  const cmd = due.map(k => `\`-(ask:upgrade) ${k}\``).join(L(" and ", " و"));
  return L(`🆕 ${what}: not yet compared with this project. Answer the user's request first, then end that reply with ${cmd} and sum up what matters here. Upgrade nothing.`,
    `🆕 ${what}: لم يُقارن بهذا المشروع بعد. أجب طلب المستخدم أولًا، ثم اختم ردك بـ${cmd} ولخّص ما يهم هنا. لا ترقِّ شيئًا.`);
}

export function _resetToolchainNews(): void { state = null; running.clear(); }
