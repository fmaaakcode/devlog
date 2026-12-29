// Release notes of a library, version by version — the reading half of
// `-(ask:upgrade)`. DevLog fetches and orders the text; it never judges it:
// what breaks or helps a project depends on that project's code, which only
// Claude reads.
//
// Public sources, in order: GitHub releases (the API, then each release's own
// page when the hourly quota is out — release-page.ts), then the CHANGELOG.md in
// the repository. Many libraries leave the release page as a pointer ("please refer
// to CHANGELOG.md" — Vue, Vite's older lines), so an entry that only points
// elsewhere is `thin` and the changelog is tried for it.
//
// The rule every function here serves: a version whose notes could not be read
// is SAID to be unread. "none" (looked, nothing there) and "unfetched" (could
// not look) are different answers, and neither may read as "nothing changed".

import type { VersionEntry } from "./registry";
import { githubRepoPath } from "./registry";
import { bareName, datesAgree, isInferred, plainTags, readReleasePages, specificTags } from "./release-page";

export type NoteSource = "release" | "changelog" | "none" | "unfetched";

export interface NoteEntry {
  version: string;
  date: string | null;
  body: string;
  url: string;
  source: NoteSource;
  /** The text only points somewhere else; `body` is kept so the link survives. */
  thin?: boolean;
  /** The body was longer than BODY_CAP and was cut. */
  cut?: boolean;
  /** `url` is this version's own page, not the repository's general list. */
  exact?: boolean;
  /** Found by a bare number in a shared repository: may be a sibling's notes. */
  inferred?: boolean;
  /** When this entry was read (ISO). */
  at: string;
}

export type HttpWhy = "offline" | "rate-limit" | "not-found" | "http";
/** `limit` = we stopped on purpose, to stay inside GitHub's hourly quota. */
export type ProblemWhy = HttpWhy | "limit";
export type HttpOut = { ok: true; text: string } | { ok: false; why: HttpWhy; retryAt?: string };
export type HttpGet = (url: string) => Promise<HttpOut>;

export const BODY_CAP = 256 * 1024;
const CHANGELOG_CAP = 4 * 1024 * 1024;
const PAGE_SIZE = 100;
/** Pages of releases read per library: GitHub allows ~60 anonymous calls an hour. */
const MAX_PAGES = 3;
/** Versions then read from their own pages: when pre-releases crowd the list
 *  (Next.js), or the hourly quota is out. */
const MAX_BY_PAGE = 40;
/** Per-branch changelogs followed from a "refer to CHANGELOG.md" link (Vite). */
const MAX_POINTERS = 3;
const UA = "devlog-version-check (https://github.com/fmaaakcode/devlog)";

/** A getter bound to one overall deadline: the hook waits on the whole answer,
 *  so the budget belongs to the ask, not to each request. One retry, and only
 *  for a failure that a retry can fix. */
export function makeHttpGet(budgetMs: number, fetchFn: typeof fetch = fetch): HttpGet {
  const end = Date.now() + budgetMs;
  return async url => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = end - Date.now();
      if (left <= 0) return { ok: false, why: "offline" };
      try {
        const r = await fetchFn(url, { signal: AbortSignal.timeout(Math.min(left, 8000)), headers: { "User-Agent": UA } });
        if (r.ok) return { ok: true, text: await r.text() };
        if (r.status === 404 || r.status === 410) return { ok: false, why: "not-found" };
        // GitHub answers an exhausted quota with 403 or 429; retrying only burns time.
        if (r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0")) {
          const reset = Number(r.headers.get("x-ratelimit-reset"));
          return { ok: false, why: "rate-limit", ...(reset > 0 ? { retryAt: new Date(reset * 1000).toISOString() } : {}) };
        }
        if (r.status < 500) return { ok: false, why: "http" };
      } catch { /* reset / timeout: one more try inside the same budget */ }
      if (attempt === 0) await new Promise(res => setTimeout(res, Math.min(300, Math.max(0, end - Date.now()))));
    }
    return { ok: false, why: "offline" };
  };
}

export interface RepoRef { repo: string; directory: string }

/** npm's `repository` field — object, URL, or `owner/repo` shorthand → GitHub
 *  repo + the package's folder inside it. null = not on GitHub. */
export function parseRepository(raw: unknown): RepoRef | null {
  const o = raw && typeof raw === "object" ? raw as { url?: unknown; directory?: unknown } : null;
  const url = typeof raw === "string" ? raw : typeof o?.url === "string" ? o.url : "";
  const m = url.match(/^(?:github:)?([\w.-]+\/[\w.-]+?)(?:\.git)?$/)
    || url.match(/(?:^|[/@.])github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$/);
  if (!m || !githubRepoPath(m[1])) return null;
  const dir = typeof o?.directory === "string" ? o.directory.replace(/^(?:\.?\/)+|\/+$/g, "") : "";
  const safe = /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(dir) && !dir.split("/").includes("..");
  return { repo: m[1], directory: safe ? dir : "" };
}

export interface RawRelease { tag_name?: string; body?: string | null; html_url?: string; published_at?: string | null; draft?: boolean }

/** version → its release, for the versions asked about. In a monorepo whose
 *  tags name this package, a bare `v8.2.7` belongs to a DIFFERENT package
 *  (vite's, when asked about plugin-legacy) and must not be borrowed; nor is a
 *  release written before the version existed. */
export function matchReleases(name: string, directory: string, versions: (string | VersionEntry)[], releases: RawRelease[]): Map<string, RawRelease> {
  const byTag = new Map<string, RawRelease>();
  for (const r of releases) if (r?.tag_name && !r.draft && !byTag.has(r.tag_name)) byTag.set(r.tag_name, r);
  const b = bareName(name);
  const own = [name, b].map(n => new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:@|-v?|/v?)\\d`));
  const named = !!directory && [...byTag.keys()].some(t => own.some(re => re.test(t)));
  const out = new Map<string, RawRelease>();
  for (const entry of versions) {
    const { version: v, date } = typeof entry === "string" ? { version: entry, date: null } : entry;
    const tag = [...specificTags(name, v), ...(named ? [] : plainTags(v))].find(t => byTag.has(t) && datesAgree(date, byTag.get(t)?.published_at));
    if (tag) out.set(v, byTag.get(tag) as RawRelease);
  }
  return out;
}

/** Only a pointer to somewhere else: a link, little prose, no list of changes. */
export function isThin(body: string): boolean {
  const text = body.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!text) return true;
  if (/^\s*(?:[-*+]|\d+\.)\s+\S/m.test(text) || !/https?:\/\//.test(text)) return false;
  const prose = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "").trim();
  return prose.length < 120 || (prose.length < 400 && /\b(?:refer to|see|read|check)\b/i.test(prose));
}

const headingVersion = (line: string): { level: number; version: string; pkg?: string } | null => {
  const h = line.match(/^(#{1,3})\s+(.+)$/);
  if (!h) return null;
  const text = h[2].replace(/<[^>]*>/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[[\]*`]/g, "").trim();
  const v = text.match(/^(?:(?:version|release)\s+|(@?[\w./-]+)@)?v?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)(?=$|[\s:,(+])/i);
  return v ? { level: h[1].length, version: /^\d+\.\d+$/.test(v[2]) ? `${v[2]}.0` : v[2], ...(v[1] ? { pkg: v[1] } : {}) } : null;
};

/** CHANGELOG.md → version → its section. Version headings sit at level 1–2 in
 *  the common formats; level 3 counts only when the file has none above it, so
 *  a "### 5.0 migration" inside a section does not split it. A file shared by
 *  several packages names them in its headings: only `name`'s sections count. */
export function parseChangelog(md: string, name = ""): Map<string, string> {
  const lines = md.split(/\r?\n/);
  const heads: { at: number; level: number; version: string; pkg?: string }[] = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(?:```|~~~)/.test(l)) { fence = !fence; return; }
    const h = fence ? null : headingVersion(l);
    if (h) heads.push({ at: i, ...h });
  });
  const top = heads.filter(h => h.level <= 2);
  const use = top.length ? top : heads;
  const out = new Map<string, string>();
  use.forEach((h, i) => {
    const body = lines.slice(h.at + 1, use[i + 1]?.at ?? lines.length).join("\n").trim();
    if (h.pkg && name && h.pkg !== name && h.pkg !== bareName(name)) return;
    if (body && !out.has(h.version)) out.set(h.version, body);
  });
  return out;
}

export interface FetchNotesResult {
  notes: Map<string, NoteEntry>;
  problems: { what: "repo" | "releases" | "changelog"; why: ProblemWhy; retryAt?: string }[];
}

const cap = (body: string): { body: string; cut?: true } =>
  body.length > BODY_CAP ? { body: body.slice(0, BODY_CAP), cut: true } : { body };

/** Read the notes of `versions` (any order) from the network. Every asked
 *  version comes back, as `none`/`unfetched` when there is no text for it. */
export async function fetchNotes(
  name: string, ref: RepoRef, versions: VersionEntry[], get: HttpGet, now: Date = new Date(),
): Promise<FetchNotesResult> {
  const at = now.toISOString();
  const problems: FetchNotesResult["problems"] = [];
  const oldest = versions.map(v => v.date || "").filter(Boolean).sort()[0] || "";
  const web = `https://github.com/${ref.repo}`;

  const releases: RawRelease[] = [];
  let matched = new Map<string, RawRelease>();
  let sawAll = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await get(`https://api.github.com/repos/${githubRepoPath(ref.repo)}/releases?per_page=${PAGE_SIZE}&page=${page}`);
    let list: unknown = null;
    if (r.ok) try { list = JSON.parse(r.text); } catch { /* not JSON: reported as an http problem below */ }
    if (!r.ok && r.why === "not-found") { sawAll = true; break; }
    if (!Array.isArray(list)) {
      problems.push(r.ok ? { what: "releases", why: "http" } : { what: "releases", why: r.why, ...(r.retryAt ? { retryAt: r.retryAt } : {}) });
      break;
    }
    releases.push(...list as RawRelease[]);
    matched = matchReleases(name, ref.directory, versions, releases);
    const last = (list[list.length - 1] as RawRelease | undefined)?.published_at || "";
    // A maintained old line can publish out of order, so "older than the oldest
    // wanted" is judged on the page's last entry, not on the first older one.
    if (matched.size === versions.length || list.length < PAGE_SIZE || (oldest && last && last < oldest)) { sawAll = true; break; }
  }

  const notes = new Map<string, NoteEntry>();
  const add = (v: VersionEntry, text: string, tag: string, url: string): void => {
    notes.set(v.version, { version: v.version, date: v.date, ...cap(text), url, source: "release", ...(url !== `${web}/releases` ? { exact: true } : {}),
      ...(isInferred(name, ref, tag) ? { inferred: true } : {}), ...(isThin(text) ? { thin: true } : {}), at });
  };
  /** Pages that exist but gave no text: at least their link is exact. */
  const links = new Map<string, { url: string; inferred?: true }>();
  for (const v of versions) {
    const rel = matched.get(v.version);
    if (!rel) continue;
    const body = (rel.body || "").trim();
    if (body) add(v, body, rel.tag_name || "", rel.html_url || `${web}/releases`);
    else if (rel.html_url) links.set(v.version, { url: rel.html_url });
  }

  // The list did not cover everything: read the versions' own pages, which the
  // hourly quota does not count. Not when the line itself is down.
  if (!sawAll && !problems.some(p => p.why === "offline")) {
    const missing = versions.filter(v => !matched.has(v.version));
    const ask = missing.slice(0, MAX_BY_PAGE);
    const { pages, failed } = await readReleasePages(name, ref, ask, get);
    for (const v of ask) {
      const p = pages.get(v.version);
      if (p?.body) add(v, p.body, p.tag, p.url);
      else if (p) links.set(v.version, { url: p.url, ...(isInferred(name, ref, p.tag) ? { inferred: true } : {}) });
    }
    if (missing.every(v => notes.has(v.version))) { problems.length = 0; sawAll = true; }
    else if (failed) { if (!problems.length) problems.push({ what: "releases", why: failed.why, ...(failed.retryAt ? { retryAt: failed.retryAt } : {}) }); }
    // A guessed address answering 404 is no proof that nothing was published,
    // so what is still missing stays "unfetched".
    else if (!problems.length) problems.push({ what: "releases", why: "limit" });
  }

  // The changelog fills what the release page left out or only pointed at.
  const lacking = versions.filter(v => !notes.has(v.version) || notes.get(v.version)?.thin);
  let changelogRead = true;
  const tried = new Set<string>();
  if (lacking.length) {
    // crates.io does not say where in the repository a crate lives, so the usual
    // two folders are tried: first when the repository has another name.
    const shared = isInferred(name, ref, "0");
    const guess = !ref.directory && !name.startsWith("@") ? [`${name}/CHANGELOG.md`, `crates/${name}/CHANGELOG.md`] : [];
    const paths = [...new Set([ref.directory ? `${ref.directory}/CHANGELOG.md` : "", ...(shared ? [...guess, "CHANGELOG.md"] : ["CHANGELOG.md", ...guess])].filter(Boolean))];
    for (const p of paths) {
      const r = await get(`https://raw.githubusercontent.com/${githubRepoPath(ref.repo)}/HEAD/${p.split("/").map(encodeURIComponent).join("/")}`);
      if (!r.ok) {
        if (r.why !== "not-found") { changelogRead = false; problems.push({ what: "changelog", why: r.why }); }
        continue;
      }
      // A root changelog in a monorepo is often another package's: accept it
      // only for a package that lives at the root or has no file of its own.
      const sections = parseChangelog(r.text.slice(0, CHANGELOG_CAP), name);
      let hit = false;
      for (const v of lacking) {
        const body = sections.get(v.version);
        if (!body || isThin(body)) continue;
        hit = true;
        notes.set(v.version, { version: v.version, date: v.date, ...cap(body), url: `${web}/blob/HEAD/${p}`, source: "changelog", ...(shared && p === "CHANGELOG.md" ? { inferred: true } : {}), at });
      }
      if (hit) break;
    }
  }

  // Still only a pointer: follow it, when it names a changelog in this same
  // repository (an older line keeps its own on its release tag).
  const pointer = new RegExp(`https://github\\.com/${ref.repo.replace(/[.]/g, "\\.")}/blob/([\\w@./%-]+?CHANGELOG\\.md)`, "i");
  for (let i = 0; i < MAX_POINTERS; i++) {
    const n = versions.map(v => notes.get(v.version)).find(e => e?.thin && pointer.test(e.body) && !tried.has(pointer.exec(e.body)?.[1] || ""));
    const path = n && pointer.exec(n.body)?.[1];
    if (!path || path.split("/").includes("..")) break;
    tried.add(path);
    const r = await get(`https://raw.githubusercontent.com/${githubRepoPath(ref.repo)}/${path}`);
    if (!r.ok) { problems.push({ what: "changelog", why: r.why }); continue; }
    const sections = parseChangelog(r.text.slice(0, CHANGELOG_CAP), name);
    for (const v of versions) {
      const body = sections.get(v.version);
      if (body && notes.get(v.version)?.thin && !isThin(body)) notes.set(v.version, { version: v.version, date: v.date, ...cap(body), url: `${web}/blob/${path}`, source: "changelog", at });
    }
  }

  for (const v of versions) {
    if (notes.has(v.version)) continue;
    notes.set(v.version, { version: v.version, date: v.date, body: "", url: `${web}/releases`, ...(links.has(v.version) ? { ...links.get(v.version), exact: true } : {}), source: sawAll && changelogRead ? "none" : "unfetched", at });
  }
  // A source that failed is worth a word only when it left something unread.
  const complete = [...notes.values()].every(n => n.source !== "unfetched" && !n.thin);
  return { notes, problems: complete ? [] : problems };
}

export interface NoteFlags { security: boolean; breaking: boolean }

/** Words worth pointing at in the index. A hint for the reader, never a verdict:
 *  many libraries break things without saying "breaking". */
export function noteFlags(body: string): NoteFlags {
  const t = body.replace(/\b(?:no|without(?: any)?|zero)\s+(?:known\s+)?breaking[ -]changes?/gi, "");
  return {
    security: /\bGHSA-[\w-]{4,}|\bCVE-\d{4}-\d+|\bsecurity (?:fix|issue|advisor|patch|release|vulnerab)|\bvulnerabilit/i.test(t),
    breaking: /\bbreaking[ -]changes?\b|\bBREAKING\b|^#+\s*(?:major changes|compatibility notes)\b|\bmigration guide\b|^\s*[-*]\s*(?:\*\*)?\w+(?:\([^)]*\))?!:/im.test(t),
  };
}
