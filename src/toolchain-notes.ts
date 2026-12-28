// `-(ask:upgrade) rust` / `bun`: the release notes of the LANGUAGE a project is
// built with, not of a library in it. Same promise as upgrade-notes.ts: DevLog
// collects every release in between, Claude compares them with the code, the user
// decides. What differs is the starting point.
//
// A library has one installed version. A language has several: the minimum the
// project declares (`rust-version`, `engines.bun`), the one on this machine, the
// one CI pins. The DECLARED one is the baseline — code that must build on 1.95
// cannot use what came later, so everything after it is new to this project even
// when the machine is already on the newest. Undeclared → the machine's. Nothing
// newer than the baseline → the newest line is still shown: "you are up to date"
// is no answer to "what is in it?".

import { homedir } from "node:os";
import { ageDays, maturedVersion, RULE_MIN_AGE_DAYS } from "./dep-check";
import { isVersionBehind, versionHistory, type VersionEntry } from "./registry";
import { BODY_CAP, fetchNotes, makeHttpGet, noteFlags, type FetchNotesResult, type HttpGet, type NoteEntry, type RepoRef } from "./release-notes";
import { gatherNotes, readNotesCache } from "./release-notes-cache";
import type { ProjectProfile } from "./types";
import { INLINE_CAP, renderNotes, writeDoc, type UpgradeAnswer, type UpgradeVersion } from "./upgrade-notes";

const NET_BUDGET_MS = 16_000;
const LONG_DOC = 60_000;
/** Newest releases read in one ask; older ones are named as left out. */
const MAX_RELEASES = 20;

interface Tool {
  label: string;
  /** Its name in ProjectProfile.runtime / ciToolchain. */
  runtime: string;
  history: [eco: string, name: string];
  ref: RepoRef;
  read?: (versions: VersionEntry[], get: HttpGet, now: Date) => Promise<FetchNotesResult>;
}

export const TOOLS: Record<string, Tool> = {
  rust: { label: "Rust", runtime: "rustc", history: ["rust-toolchain", "rustc"], ref: { repo: "rust-lang/rust", directory: "" } },
  bun: { label: "Bun", runtime: "Bun", history: ["npm", "bun"], ref: { repo: "oven-sh/bun", directory: "" }, read: readBunBlog },
};

/** Languages and runtimes we recognise but do not read: named as what they are,
 *  so nobody is told to install `node` as a library. */
const OTHERS: Record<string, { label: string; url: string }> = {
  node: { label: "Node.js", url: "https://nodejs.org/en/blog/release" },
  go: { label: "Go", url: "https://go.dev/doc/devel/release" },
  python: { label: "Python", url: "https://docs.python.org/3/whatsnew/" },
  php: { label: "PHP", url: "https://www.php.net/releases/" },
  deno: { label: "Deno", url: "https://github.com/denoland/deno/releases" },
};
const ALIAS: Record<string, string> = { rustc: "rust", "rust-lang": "rust", nodejs: "node", "node.js": "node", golang: "go" };

/** The language an ask names, or null when it is an ordinary library name. */
export function toolchainName(raw: string): string | null {
  const n = raw.toLowerCase(), key = ALIAS[n] ?? n;
  return Object.hasOwn(TOOLS, key) || Object.hasOwn(OTHERS, key) ? key : null;
}

export function toolchainLabel(raw: string): string | null {
  const key = toolchainName(raw);
  return key ? (TOOLS[key] ?? OTHERS[key]).label : null;
}

type Profile = Pick<ProjectProfile, "language" | "runtime" | "ciToolchain">;

export function usesTool(p: Profile | undefined, key: string): boolean {
  const t = TOOLS[key];
  if (!p || !t) return false;
  if (p.runtime?.name === t.runtime || p.ciToolchain?.some(c => c.tool === t.runtime)) {
    // The scanner says "Bun" for any TypeScript project that names no runtime.
    return key !== "bun" || !!p.runtime?.version || !!p.ciToolchain?.some(c => c.tool === "Bun");
  }
  return key === "rust" && p.language === "Rust";
}

/** This machine's compiler. Asked outside the project folder on purpose: inside
 *  one that pins a missing toolchain, rustup would start downloading it. The home
 *  folder, not the shared temp one: rustup obeys a toolchain file it finds there
 *  or above, and anybody can write to /tmp. */
export async function machineVersion(key: string): Promise<string> {
  if (key === "bun") return Bun.version;
  try {
    const p = Bun.spawn(["rustc", "--version"], { cwd: homedir(), stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const timer = setTimeout(() => p.kill(), 4000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    return out.match(/^rustc (\d+\.\d+\.\d+)/)?.[1] ?? "";
  } catch { return ""; }   // not installed here
}

/** Bun's GitHub releases hold install commands and a list of contributors; what
 *  changed is on its blog, which serves plain markdown. */
async function readBunBlog(versions: VersionEntry[], get: HttpGet, now: Date): Promise<FetchNotesResult> {
  const problems: FetchNotesResult["problems"] = [];
  const read = async (v: VersionEntry): Promise<NoteEntry> => {
    const slugs = [v.version, ...(v.version.endsWith(".0") ? [v.version.slice(0, -2)] : [])];
    const base = { version: v.version, date: v.date, at: now.toISOString() };
    for (const s of slugs) {
      const url = `https://bun.com/blog/bun-v${s}`;
      const r = await get(`${url}.md`);
      if (r.ok && !/^\s*<(?:!doctype|html)/i.test(r.text)) {
        const body = r.text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
        if (body) return { ...base, body: body.slice(0, BODY_CAP), ...(body.length > BODY_CAP ? { cut: true } : {}), url, source: "release", exact: true };
      } else if (!r.ok && r.why !== "not-found") {
        if (!problems.length) problems.push({ what: "releases", why: r.why });
        return { ...base, body: "", url, source: "unfetched", exact: true };
      }
    }
    return { ...base, body: "", url: `https://github.com/oven-sh/bun/releases/tag/bun-v${v.version}`, source: "none", exact: true };
  };
  const notes = new Map<string, NoteEntry>();
  for (let i = 0; i < versions.length; i += 6) {
    for (const n of await Promise.all(versions.slice(i, i + 6).map(read))) notes.set(n.version, n);
  }
  return { notes, problems };
}

/** Drop link addresses and anchors: Rust's notes are half URLs, and the reader
 *  needs the names. The release's own address stays above its text. */
export function compactNotes(body: string): string {
  return body.split(/(```[\s\S]*?```)/).map((part, i) => i % 2 ? part : part
    .replace(/<a (?:id|name)="[^"]*"><\/a>[ \t]*\r?\n?/g, "")
    .replace(/!\[[^\]]*\]\([^)\s]*\)/g, "")
    .replace(/\[((?:[^[\]]|\[[^\]]*\])+)\]\((?:https?:|[#/.])(?:[^()\s]|\([^()]*\))*\)/g, "$1"))
    .join("").replace(/\n{3,}/g, "\n\n").trim();
}

export interface ToolchainAnswer extends Omit<UpgradeAnswer, "verdict"> {
  kind: "toolchain";
  verdict: UpgradeAnswer["verdict"] | "toolchain-unsupported" | "toolchain-not-used";
  label: string;
  /** Where to read the notes of a language we do not cover. */
  url?: string;
  declared?: string; machine?: string; ci?: string[];
  /** Nothing is newer than the baseline: these are the notes of the current line. */
  review?: boolean;
  /** Newest release an earlier session here received, when this answer goes past
   *  it. Not set otherwise: "nothing new" made Claude refuse a direct question. */
  reviewed?: string;
  /** Releases older than this one, but after the baseline, were left out. */
  oldestRead?: string;
  /** Too long to read whole (Bun 1.5: 160k characters): go by its headings. */
  long?: boolean;
}

export interface ToolchainInput { projectPath: string; profile?: Profile; name: string; target?: string; cacheRoot: string; reviewed?: string }
export interface ToolchainDeps {
  history: (eco: string, name: string) => Promise<VersionEntry[]>;
  get: HttpGet; machine: (key: string) => Promise<string>; now: Date; registryDisabled: boolean;
}

const exact = (v: string | undefined): string => v?.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? "";
const line = (v: string): string => v.split(".").slice(0, 2).join(".");

export async function prepareToolchain(input: ToolchainInput, deps: Partial<ToolchainDeps> = {}): Promise<ToolchainAnswer> {
  const { name, target, profile } = input;
  const now = deps.now ?? new Date();
  const tool = TOOLS[name];
  if (!tool) return { kind: "toolchain", eco: "toolchain", name, label: OTHERS[name].label, url: OTHERS[name].url, verdict: "toolchain-unsupported" };
  const base: ToolchainAnswer = { kind: "toolchain", eco: "toolchain", name, label: tool.label, verdict: "toolchain-not-used" };
  if (!usesTool(profile, name)) return base;

  const declared = profile?.runtime?.name === tool.runtime ? exact(profile.runtime.version) : "";
  const machine = await (deps.machine ?? machineVersion)(name);
  const ci = [...new Set((profile?.ciToolchain ?? []).filter(c => c.tool === tool.runtime).map(c => c.version))];
  const from = declared || machine;
  Object.assign(base, {
    ...(from ? { installed: from } : {}), ...(declared ? { declared } : {}), ...(machine ? { machine } : {}),
    ...(ci.length ? { ci } : {}),   });
  if (deps.registryDisabled) return { ...base, verdict: "registry-disabled" };

  let hist = await (deps.history ?? versionHistory)(...tool.history);
  if (!hist.length) {
    const c = await readNotesCache(input.cacheRoot, "toolchain", name);
    hist = Object.values(c?.versions ?? {}).map(n => ({ version: n.version, date: n.date }))
      .sort((a, b) => (isVersionBehind(a.version, b.version) ? 1 : -1));
    if (!hist.length) return { ...base, verdict: "not-found" };
    base.offline = true;
  }
  const latest = hist[0];
  base.latest = latest.version;
  base.latestAgeDays = ageDays(latest.date, now);
  if (target && !hist.some(h => h.version === target)) return { ...base, target, verdict: "bad-target" };
  const to = target ?? latest.version;

  let range = from ? hist.filter(h => isVersionBehind(from, h.version) && !isVersionBehind(to, h.version)) : [];
  if (!range.length) {
    base.review = true;
    range = hist.filter(h => line(h.version) === line(to) && !isVersionBehind(to, h.version));
  } else {
    const kept = range.slice(0, MAX_RELEASES);
    // The history itself may start after the baseline: that is a gap too.
    const oldest = hist[hist.length - 1].version;
    if (kept.length < range.length || (kept.length === hist.length && line(oldest) !== line(from))) base.oldestRead = kept[kept.length - 1].version;
    range = kept;
  }

  if (input.reviewed && isVersionBehind(input.reviewed, to)) base.reviewed = input.reviewed;
  const get = deps.get ?? makeHttpGet(NET_BUDGET_MS);
  const read = tool.read;
  const got = await gatherNotes(input.cacheRoot, "toolchain", name, range, async () => tool.ref, get, now,
    read ? (_n, _r, versions, g, at) => read(versions, g, at ?? now) : fetchNotes);

  const doc = renderNotes(tool.label, from || "?", to, got.notes.map(n => ({ ...n, body: compactNotes(n.body) })));
  let file: string | undefined;
  if (doc.text.length > INLINE_CAP) file = await writeDoc(input.projectPath, name, doc.text).catch(() => undefined);
  const versions = got.notes.map((n): UpgradeVersion => ({
    version: n.version, date: n.date, ageDays: ageDays(n.date, now), source: n.source, url: n.url,
    ...(n.thin ? { thin: true } : {}), ...(n.cut ? { cut: true } : {}), ...(n.exact ? { exact: true } : {}),
    ...noteFlags(n.body), jump: false, ...(file ? { lines: doc.ranges.get(n.version) } : {}),
  }));
  const suggest = maturedVersion(hist, now)?.version;
  const wait = base.latestAgeDays == null ? 0 : RULE_MIN_AGE_DAYS - base.latestAgeDays;
  return {
    ...base, verdict: "ok", target: to, versions, repo: `https://github.com/${tool.ref.repo}`,
    ...(suggest ? { suggest } : {}), ...(wait > 0 ? { latestWait: wait } : {}),
    ...(got.problems.length ? { problems: got.problems } : {}), ...(got.stale.length ? { stale: got.stale } : {}),
    ...(file ? { file, ...(doc.text.length > LONG_DOC ? { long: true } : {}) } : { text: doc.text }),
  };
}

/** Did this answer really put the newest release in front of Claude? */
export const coversLatest = (a: ToolchainAnswer): boolean =>
  a.verdict === "ok" && !a.offline && a.target === a.latest && a.versions?.find(v => v.version === a.latest)?.source === "release";
