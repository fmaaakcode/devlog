// A release read from its public github.com page. The API answers ~60 anonymous
// requests an hour; the page a person opens is outside that quota (measured
// 2026-12-24: read with the quota at 0). It also proves an exact link: a tag
// that does not exist is a 404.
//
// The tag has to be guessed from the version, and a guess can open a page that
// belongs to ANOTHER library: microsoft/windows-rs has a `0.62.0` that is not
// the crate windows 0.62.0. Two guards: the name-carrying tag is tried first,
// and a page dated before the version was published is refused.

import type { VersionEntry } from "./registry";
import { githubRepoPath } from "./registry";
import type { HttpGet, HttpOut, RepoRef } from "./release-notes";

/** A release can be written long after the publish, never well before it. */
const EARLY_MS = 2 * 86_400_000;
const PARALLEL = 6;
/** Addresses of one version tried together. */
const GROUP = 4;
/** Newest versions tried before concluding this repository has no such pages. */
const PROBES = 3;

export const bareName = (name: string): string => name.replace(/^@[^/]+\//, "");

/** Tags naming THIS package, for repositories that release several. */
export function specificTags(name: string, v: string): string[] {
  return [...new Set([name, bareName(name)])].flatMap(n => [`${n}@${v}`, `${n}-v${v}`, `${n}-${v}`, `${n}@v${v}`, `${n}/v${v}`, `${n}/${v}`]);
}
export const plainTags = (v: string): string[] => [`v${v}`, v, `v/${v}`, `release-${v}`, `release-v${v}`];

/** Can a release of `tagDate` be the notes of a version published at `published`? */
export function datesAgree(published: string | null | undefined, tagDate: string | null | undefined): boolean {
  const p = Date.parse(published || ""), t = Date.parse(tagDate || "");
  return !(p && t) || t >= p - EARLY_MS;
}

/** The tag is a bare number in a repository named after something else, so
 *  it may be a sibling's release: Claude is told to check the page's content. */
export function isInferred(name: string, ref: RepoRef, tag: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/[._-]?(?:js|rs)$/, "").replace(/[._-]/g, "");
  return /^(?:v|release-v?)?\/?\d/.test(tag) && !ref.repo.split("/").some(part => norm(part) === norm(bareName(name)));
}

const ENT: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", amp: "&" };
const decode = (s: string): string => s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, d, x, n) => {
  const code = d ? Number(d) : x ? Number.parseInt(x, 16) : 0;
  if (code) return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  return ENT[String(n).toLowerCase()] ?? all;
});
const strip = (s: string): string => s.replace(/<[^>]*>/g, "");

/** GitHub's rendered release text back to light markdown. */
export function htmlToText(html: string): string {
  const code: string[] = [];
  return decode(html
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => `\n\u0000${code.push(strip(c).replace(/\n+$/, "")) - 1}\u0000\n`)
    .replace(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
      const t = strip(inner).trim();
      // Mentions, #123 and commit hashes carry nothing in their address.
      return !/^https?:/.test(href) || /^(?:@[\w-]+|#\d+|[\da-f]{7,40})$/.test(t) ? t : !t || t === href ? href : `[${t}](${href})`;
    })
    .replace(/<\/?code\b[^>]*>/gi, "`")
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n${"#".repeat(Number(n))} `)
    .replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>)?/gi, "\n- ")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<br\b[^>]*>|<\/(?:p|h[1-6]|ul|ol|div|tr|blockquote)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks a lifted code block
    .replace(/\u0000(\d+)\u0000/g, (_, i) => `\`\`\`\n${code[Number(i)] ?? ""}\n\`\`\``))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface ReleasePage { date: string | null; body: string }

/** The release's own date and text. An empty body = the page exists but holds
 *  no text we can see (a bare tag, or GitHub changed its markup). */
export function parseReleasePage(html: string): ReleasePage {
  const date = html.match(/<relative-time\b[^>]*\bdatetime="([^"]+)"/)?.[1] ?? null;
  const at = html.indexOf('data-test-selector="body-content"');
  const start = at < 0 ? -1 : html.indexOf(">", at) + 1;
  if (start <= 0) return { date, body: "" };
  const re = /<(\/?)div\b/gi;
  re.lastIndex = start;
  let end = html.length;
  for (let depth = 1, m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (!depth) { end = m.index; break; }
  }
  return { date, body: htmlToText(html.slice(start, end)) };
}

export interface FoundPage extends ReleasePage { tag: string; url: string }

/** version → its page. Stops at the first refusal by the site; `failed` says why. */
export async function readReleasePages(
  name: string, ref: RepoRef, versions: VersionEntry[], get: HttpGet,
): Promise<{ pages: Map<string, FoundPage>; failed: Extract<HttpOut, { ok: false }> | null }> {
  const pages = new Map<string, FoundPage>();
  let failed: Extract<HttpOut, { ok: false }> | null = null;
  // The tag's shape, learned from the first page found and tried first after it.
  let shape: { of: (v: string) => string; specific: boolean } | null = null;

  const read = async (v: VersionEntry): Promise<void> => {
    const known = shape;
    const own = specificTags(name, v.version);
    // A repository that names this library in its tags: a bare number there is
    // another library's.
    const all = known?.specific ? own : ref.directory || bareName(name) !== ref.repo.split("/")[1] ? [...own, ...plainTags(v.version)] : [...plainTags(v.version), ...own];
    const tags = [...new Set([...(known ? [known.of(v.version)] : []), ...all])];
    // The learned shape alone, then small groups: most guesses are 404s, and one
    // by one they ate the whole time budget (microsoft/windows-rs, 13s).
    for (let at = 0, size = known ? 1 : GROUP; at < tags.length; at += size, size = GROUP) {
      if (failed) return;
      const group = await Promise.all(tags.slice(at, at + size).map(async tag => {
        const url = `https://github.com/${githubRepoPath(ref.repo)}/releases/tag/${encodeURIComponent(tag)}`;
        return { tag, url, r: await get(url) };
      }));
      for (const { tag, url, r } of group) {
        if (!r.ok) { if (r.why === "not-found") continue; failed = r; return; }
        const page = parseReleasePage(r.text);
        if (!datesAgree(v.date, page.date)) continue;
        pages.set(v.version, { ...page, tag, url });
        shape ??= { of: x => tag.replace(v.version, () => x), specific: own.includes(tag) };
        return;
      }
    }
  };

  let i = 0;
  while (i < versions.length && i < PROBES && !shape && !failed) await read(versions[i++]);
  if (!shape) return { pages, failed };
  const rest = versions.slice(i);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let v = rest.shift(); v && !failed; v = rest.shift()) await read(v);
  }));
  return { pages, failed };
}
