// Native latest-version lookup against official package registries. Replaces the
// external API for "is this dependency outdated?" — each query hits the same
// public endpoint the package manager itself uses, with no API key and no
// private server, so version checking works fully offline of any DevLog backend.

import { TtlMap } from "./ttl-cache";
import { registryCheckDisabled } from "./check-flags";

export interface VersionInfo {
  version: string | null;
  date: string | null; // ISO publish date of `version`, when the registry exposes it
  // Official package one-liner, when the SAME response carries one (npm
  // `description`, crates `crate.description`, pypi `info.summary`) — a free
  // extra read of an already-fetched payload, feeding the deps explainer (#663).
  description?: string | null;
}

// TtlMap (not a plain Map) for all three caches in this file: entries expire
// AND get deleted, so packages that leave every manifest stop occupying memory
// on a long-lived daemon (audit 2026-08-14 E2).
const CACHE = new TtlMap<{ version: string | null; date: string | null; description?: string | null }>();
const TTL_MS = 6 * 60 * 60 * 1000; // 6h — registries change slowly; avoid hammering
// Negative results (version===null: transient failure or 404) get a much shorter
// TTL so a momentary ECONNRESET doesn't freeze a package as "unknown" for 6h —
// the next sweep re-queries and recovers (R4 code-quality F1).
const NEG_TTL_MS = 60 * 1000; // 60s

// crates.io rejects requests without a descriptive User-Agent; the others accept
// it fine, so we send one everywhere.
const UA = "devlog-version-check (https://github.com/fmaaakcode/devlog)";

// One transient failure must not mark a package "up-to-date". crates.io in
// particular resets connections (ECONNRESET) under concurrent load, and a
// swallowed error used to store latestVersion="" → isLatest=true → the lib
// silently vanished from the outdated card. So we retry on network errors and
// retryable HTTP (429/5xx); a real 404 ("package not found") returns null
// immediately without burning retries.
// ── Raw registry response shapes ─────────────────────────────────────────────
// Every field is optional/loose: these are external payloads accessed defensively
// (optional chaining + Array.isArray guards at every use). Typing them replaces a
// blanket `any` with a checked contract at the network boundary, without pretending
// the remote data is trustworthy.
interface NpmResponse { "dist-tags"?: { latest?: string }; time?: Record<string, string>; description?: string; versions?: Record<string, { deprecated?: string }>; }
interface CratesVersion { num?: string; created_at?: string | null; yanked?: boolean; }
interface CratesResponse { crate?: { max_stable_version?: string; newest_version?: string; description?: string }; versions?: CratesVersion[]; }
interface PypiFile { upload_time_iso_8601?: string; upload_time?: string; yanked?: boolean; }
interface PypiResponse { info?: { version?: string; summary?: string }; releases?: Record<string, PypiFile[]>; }
interface GoProxyLatest { Version?: string; Time?: string | null; }
interface PackagistVersion { version?: string; time?: string | null; }
interface PackagistResponse { packages?: Record<string, PackagistVersion[]>; }
interface VcpkgManifest { version?: string | number; "version-semver"?: string; "version-string"?: string; "version-date"?: string; }
interface GithubRelease { tag_name?: string; published_at?: string | null; draft?: boolean; prerelease?: boolean; }

// `owner/repo` → URL path, or null for anything else. Each segment is checked
// (a `..` segment would walk the API path) and encoded (R4 sec L1).
export function githubRepoPath(name: string): string | null {
  const parts = name.split("/");
  if (parts.length !== 2 || parts.some(p => !/^[\w.-]+$/.test(p) || /^\.+$/.test(p))) return null;
  return parts.map(encodeURIComponent).join("/");
}

// Release tags carry a prefix as often as not ("v1.2.3", "release-1.2.3",
// "zlib-1.3.1"): the version is the trailing dotted number. A tag with no
// such tail (a date, a codename) is not a version we can compare.
export function githubTagVersion(tag: string): string | null {
  const m = String(tag).match(/(?:^|[^\d.])(\d+\.\d+(?:\.\d+)*)$/);
  return m ? m[1] : null;
}
interface NugetCatalogEntry { version?: string; published?: string | null; listed?: boolean; description?: string; deprecation?: unknown; }
interface NugetPage { "@id"?: string; items?: { catalogEntry?: NugetCatalogEntry }[]; }
interface NugetIndex { items?: NugetPage[]; }

// NuGet registration (api.nuget.org, the endpoint `dotnet restore` reads):
// the index lists PAGES oldest → newest, each inlined only for small packages —
// a big one (Serilog: 10 pages) hands just each page's URL. The newest page can
// hold nothing but previews (serilog's ends in `4.4.1-dev-…`), so the walk goes
// newest-first; `stopAtStable` ends it at the first page holding a stable
// release (latest lookup), otherwise it reads up to `maxPages` (history).
// Unlisted versions (`listed:false`) are hidden from restore → skipped.
// semver2 variant so SemVer 2.0 versions are seen; Bun's fetch un-gzips it.
const NUGET_REG = "https://api.nuget.org/v3/registration5-gz-semver2";
// NuGet versions may carry a 4th part (System.Data.SQLite 1.0.118.0).
const NUGET_STABLE_RE = /^\d+\.\d+(?:\.\d+){0,2}$/;
async function nugetEntries(name: string, maxPages: number, stopAtStable: boolean): Promise<NugetCatalogEntry[]> {
  const idx = await fetchJson<NugetIndex>(`${NUGET_REG}/${encodeURIComponent(name.toLowerCase())}/index.json`);
  const pages = Array.isArray(idx?.items) ? idx.items : [];
  const out: NugetCatalogEntry[] = [];
  for (let i = pages.length - 1, read = 0; i >= 0 && read < maxPages; i--, read++) {
    const page = pages[i];
    const items = Array.isArray(page?.items) ? page.items
      : page?.["@id"]?.startsWith(`${NUGET_REG}/`) ? (await fetchJson<NugetPage>(page["@id"]))?.items : null;   // follow only the registry's own URLs
    if (!Array.isArray(items)) break;   // a page that failed to load: stop, never skip over a gap
    for (const it of items) {
      const e = it?.catalogEntry;
      if (e?.version && e.listed !== false) out.push(e);
    }
    if (stopAtStable && out.some(e => NUGET_STABLE_RE.test(String(e.version)))) break;
  }
  return out;
}
const nugetStable = (entries: NugetCatalogEntry[]): VersionEntry[] => sortVersionsDesc(entries
  .filter(e => NUGET_STABLE_RE.test(String(e.version)))
  .map(e => ({ version: String(e.version), date: e.published ?? null, ...(e.deprecation ? { deprecated: true } : {}) })));

interface GoDlRelease { stable?: boolean; version?: string; }
interface NodeDistEntry { version?: string; }

// Normalize an external description at the network boundary: first line only,
// trimmed, capped — a registry payload is untrusted and a multi-KB readme
// pasted into `description` must not ride into the store.
function pkgDescription(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const line = raw.split("\n")[0].trim().slice(0, 300);
  return line || null;
}

async function fetchJson<T = unknown>(url: string): Promise<T | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": UA, Accept: "application/json" },
      });
      if (r.status === 404) return null;            // genuinely absent — don't retry
      if (!r.ok) { if (attempt < 2) { await sleep(retryDelayMs(r, attempt)); continue; } return null; }  // 429/5xx
      return (await r.json()) as T;
    } catch {                                       // ECONNRESET / timeout — retry then give up
      if (attempt < 2) { await backoff(attempt); continue; }
      return null;
    }
  }
  return null;
}

// Linear backoff between retries. An immediate retry against a host that just
// reset the connection (crates.io under load) tends to reset again; a short
// pause lets it recover. 250ms, 500ms.
function backoff(attempt: number): Promise<void> {
  return sleep(250 * (attempt + 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// How long to wait before retrying a failed HTTP response (audit 2026-08-13):
// a rate limiter that answers 429/503 WITH a Retry-After knows better than our
// linear guess — retrying earlier just burns the remaining attempts against a
// window that hasn't reopened. Honors both header forms (delta-seconds and
// HTTP-date), capped so an external header can never park the daemon, and any
// other status keeps the plain backoff.
export const RETRY_AFTER_CAP_MS = 10_000;
export function retryDelayMs(r: { status: number; headers: { get(n: string): string | null } }, attempt: number): number {
  if (r.status === 429 || r.status === 503) {
    const h = (r.headers.get("retry-after") || "").trim();
    if (h) {
      const secs = Number(h);
      const ms = Number.isFinite(secs) ? secs * 1000 : (+new Date(h) || 0) - Date.now();
      if (ms > 0) return Math.min(ms, RETRY_AFTER_CAP_MS);
    }
  }
  return 250 * (attempt + 1);
}

// fetchJson's plain-text twin (same retry/404/UA discipline) for endpoints that
// aren't JSON — the Go proxy's /@v/list is newline-separated versions. Capped:
// an external payload is untrusted and a module with thousands of tags must not
// ride into memory unbounded.
const TEXT_CAP = 256 * 1024;
async function fetchText(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": UA },
      });
      if (r.status === 404) return null;
      if (!r.ok) { if (attempt < 2) { await sleep(retryDelayMs(r, attempt)); continue; } return null; }
      return (await r.text()).slice(0, TEXT_CAP);
    } catch {
      if (attempt < 2) { await backoff(attempt); continue; }
      return null;
    }
  }
  return null;
}

// Encode a multi-segment package name (go module path, packagist vendor/package)
// for safe interpolation into a URL path. Keeps the `/` separators that the
// registry format requires, percent-encodes each segment, and DROPS traversal
// segments (`.`/`..`/empty) — encodeURIComponent leaves `..` intact since `.` is
// an unreserved char, so a malicious manifest name like `../../../x` would
// otherwise normalize the request path. Legitimate names are unaffected (R4 sec L1).
export function encodePkgPath(name: string): string {
  return name
    .split("/")
    .filter(seg => seg && seg !== "." && seg !== "..")
    .map(encodeURIComponent)
    .join("/");
}

// The Go module proxy additionally case-encodes paths: every uppercase letter
// becomes `!` + its lowercase (module escaping, golang.org/ref/mod#goproxy).
// Without it any module with a capital in its path 404s and reads as "unknown
// version" — proven live: github.com/Masterminds/semver/v3 → 404, while
// github.com/!masterminds/semver/v3 → 200 (#675). `!` survives
// encodeURIComponent untouched, so composing with encodePkgPath keeps the
// traversal-segment defense (R4 sec L1).
export function encodeGoModulePath(name: string): string {
  return encodePkgPath(name.replace(/[A-Z]/g, c => `!${c.toLowerCase()}`));
}

// Query one registry for the latest STABLE version of a package, along with its
// publish date when the registry exposes one. Returns {version:null} when the
// package isn't found, the ecosystem isn't supported, or the network fails —
// callers treat a null version as "unknown" (no outdated tag).
async function queryRegistry(ecosystem: string, name: string): Promise<VersionInfo> {
  const enc = encodeURIComponent(name);
  switch (ecosystem) {
    case "npm": {
      const j = await fetchJson<NpmResponse>(`https://registry.npmjs.org/${enc}`);
      const version = j?.["dist-tags"]?.latest ?? null;
      // npm's `time` maps every version → ISO publish date.
      const date = version ? (j?.time?.[version] ?? null) : null;
      return { version, date, description: pkgDescription(j?.description) };
    }
    case "crates.io": {
      const j = await fetchJson<CratesResponse>(`https://crates.io/api/v1/crates/${enc}`);
      const version = j?.crate?.max_stable_version ?? j?.crate?.newest_version ?? null;
      let date: string | null = null;
      if (version && Array.isArray(j?.versions)) {
        date = j.versions.find(v => v?.num === version)?.created_at ?? null;
      }
      return { version, date, description: pkgDescription(j?.crate?.description) };
    }
    case "pypi": {
      const j = await fetchJson<PypiResponse>(`https://pypi.org/pypi/${enc}/json`);
      const version = j?.info?.version ?? null;
      // releases[version] is the file list; any file's upload time is the
      // release date (they're published together).
      const files = version ? j?.releases?.[version] : null;
      const date = Array.isArray(files) && files.length
        ? (files[0]?.upload_time_iso_8601 ?? files[0]?.upload_time ?? null)
        : null;
      return { version, date, description: pkgDescription(j?.info?.summary) };
    }
    case "go": {
      // Case-encoding included (#675) on top of the traversal-segment defense:
      // an uppercase module path sent verbatim 404s at the proxy (R4 sec L1).
      const enc = encodeGoModulePath(name);
      const j = await fetchJson<GoProxyLatest>(`https://proxy.golang.org/${enc}/@latest`);
      const version = j?.Version ? String(j.Version).replace(/^v/, "") : null;
      return { version, date: j?.Time ?? null };
    }
    case "packagist": {
      const lower = name.toLowerCase();
      // `lower` keys the response map; `enc` encodes + strips traversal for the URL (R4 sec L1).
      const enc = encodePkgPath(lower);
      const j = await fetchJson<PackagistResponse>(`https://repo.packagist.org/p2/${enc}.json`);
      const versions = j?.packages?.[lower];
      if (Array.isArray(versions)) {
        for (const v of versions) {
          const ver = String(v?.version || "");
          if (ver && !/dev|alpha|beta|rc|snapshot/i.test(ver)) {
            return { version: ver.replace(/^v/, ""), date: v?.time ?? null };
          }
        }
      }
      return { version: null, date: null };
    }
    case "vcpkg": {
      // C/C++ has no universal registry. vcpkg's canonical version lives in the
      // port manifest in the microsoft/vcpkg repo. The manifest carries no publish
      // date, so `date` stays null — these libs surface in the dashboard's outdated
      // card (version comparison) but not the >1-week `?open` section (needs a date).
      // 404 (lib isn't a vcpkg port) → null version → treated as "unknown".
      const port = name.toLowerCase();
      // Encode the port name (untrusted) so it can't traverse the URL path (R4 sec L1).
      const j = await fetchJson<VcpkgManifest>(`https://raw.githubusercontent.com/microsoft/vcpkg/master/ports/${encodeURIComponent(port)}/vcpkg.json`);
      const raw = j?.version ?? j?.["version-semver"] ?? j?.["version-string"] ?? j?.["version-date"] ?? null;
      return { version: raw != null ? String(raw) : null, date: null };
    }
    case "github": {
      // A C/C++ library vendored from its GitHub repo (`owner/repo`): the latest
      // release (drafts/prereleases excluded by GitHub) carries its publish date.
      // A repo that tags without publishing releases 404s → "unknown".
      const repo = githubRepoPath(name);
      if (!repo) return { version: null, date: null };
      const j = await fetchJson<GithubRelease>(`https://api.github.com/repos/${repo}/releases/latest`);
      const version = j?.tag_name ? githubTagVersion(j.tag_name) : null;
      return { version, date: version ? (j?.published_at ?? null) : null };
    }
    case "nuget": {
      const entries = await nugetEntries(name, 4, true);
      const top = nugetStable(entries)[0];
      if (!top) return { version: null, date: null };
      const desc = entries.find(e => e.version === top.version)?.description;
      return { version: top.version, date: top.date, description: pkgDescription(desc) };
    }
    default:
      // maven / rubygems — not yet supported natively.
      return { version: null, date: null };
  }
}

export async function latestVersionInfo(ecosystem: string, name: string): Promise<VersionInfo> {
  const key = `${ecosystem}:${name}`;
  const cached = CACHE.get(key);
  if (cached) return { version: cached.version, date: cached.date, description: cached.description ?? null };
  const info = await queryRegistry(ecosystem, name);
  CACHE.set(key, { version: info.version, date: info.date, description: info.description ?? null },
    info.version == null ? NEG_TTL_MS : TTL_MS);
  return info;
}

export async function latestVersion(ecosystem: string, name: string): Promise<string | null> {
  return (await latestVersionInfo(ecosystem, name)).version;
}

// Look up many packages with a bounded number of concurrent requests so a large
// dependency list doesn't open hundreds of sockets at once.
export async function latestVersions(
  ecosystem: string,
  names: string[],
  concurrency = 4,
): Promise<Map<string, VersionInfo>> {
  const out = new Map<string, VersionInfo>();
  let next = 0;
  async function worker() {
    while (next < names.length) {
      const n = names[next++];
      out.set(n, await latestVersionInfo(ecosystem, n));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
  return out;
}

// ── Version history (P3) ─────────────────────────────────────────────────────
// The matured-target rule ("newest version older than 7 days") needs the FULL
// version→date list, not just the latest. The package docs we already fetch carry
// it (npm `time`, crates `versions`, pypi `releases`), so this is a different read
// of the same source — no new infrastructure. Pure-ish: network in fetchJson,
// the matured/verdict math lives in dep-check.ts (testable without network).
export interface VersionEntry {
  version: string; date: string | null;
  /** The registry marks this release deprecated: crates.io's `+deprecated`
   *  build tag (serde_yaml 0.9.34+deprecated is its official newest — it used to
   *  fail the stable regex and hand the advisor 0.9.33 as "latest", hiding the
   *  abandonment, #1111), or npm's per-version `deprecated` message. */
  deprecated?: boolean;
}

// Stable only: plain major.minor[.patch], no prerelease suffix. SemVer BUILD
// metadata (`+…`) does not change precedence and is allowed; the stored version
// is stripped of it (`cargo add x@0.9.34` resolves to 0.9.34+deprecated).
const STABLE_VER_RE = /^\d+\.\d+(?:\.\d+)?(?:\+[0-9A-Za-z.-]+)?$/;
const splitBuild = (ver: string): { version: string; build: string } => {
  const plus = ver.indexOf("+");
  return plus < 0 ? { version: ver, build: "" } : { version: ver.slice(0, plus), build: ver.slice(plus + 1) };
};

function sortVersionsDesc(entries: VersionEntry[]): VersionEntry[] {
  // One TOTAL order, honoring Array.sort's contract — a comparator built on
  // isVersionBehind alone is non-transitive (an unparseable version compares
  // "equal" to everything), and engine behavior on that is undefined.
  // Parseable versions descend semantically (stable above its own pre-release,
  // as isVersionBehind ranks them); unparseable ones sink below, lexically.
  return entries.sort((a, b) => {
    const av = parseVer(a.version);
    const bv = parseVer(b.version);
    if (av && bv) {
      for (let i = 0; i < av.length; i++) if (av[i] !== bv[i]) return bv[i] - av[i];
      const aPre = isPreRelease(a.version);
      const bPre = isPreRelease(b.version);
      if (aPre !== bPre) return aPre ? 1 : -1;
      return a.version.localeCompare(b.version);
    }
    if (av) return -1;
    if (bv) return 1;
    return b.version.localeCompare(a.version);
  });
}

async function queryHistory(ecosystem: string, name: string): Promise<VersionEntry[]> {
  const enc = encodeURIComponent(name);
  switch (ecosystem) {
    case "npm": {
      const j = await fetchJson<NpmResponse>(`https://registry.npmjs.org/${enc}`);
      const time = j?.time;
      if (!time || typeof time !== "object") return [];
      const out: VersionEntry[] = [];
      for (const [ver, date] of Object.entries(time)) {
        if (ver === "created" || ver === "modified" || !STABLE_VER_RE.test(ver)) continue;
        const dep = typeof j?.versions?.[ver]?.deprecated === "string" && j.versions[ver].deprecated !== "";
        out.push({ version: splitBuild(ver).version, date: typeof date === "string" ? date : null, ...(dep ? { deprecated: true } : {}) });
      }
      return sortVersionsDesc(out);
    }
    case "crates.io": {
      const j = await fetchJson<CratesResponse>(`https://crates.io/api/v1/crates/${enc}`);
      if (!Array.isArray(j?.versions)) return [];
      const out: VersionEntry[] = [];
      for (const v of j.versions) {
        const ver = String(v?.num || "");
        if (!ver || v?.yanked || !STABLE_VER_RE.test(ver)) continue;
        const { version, build } = splitBuild(ver);
        out.push({ version, date: v?.created_at ?? null, ...(/deprecated/i.test(build) ? { deprecated: true } : {}) });
      }
      return sortVersionsDesc(out);
    }
    case "pypi": {
      const j = await fetchJson<PypiResponse>(`https://pypi.org/pypi/${enc}/json`);
      const rel = j?.releases;
      if (!rel || typeof rel !== "object") return [];
      const out: VersionEntry[] = [];
      for (const [ver, files] of Object.entries(rel)) {
        if (!STABLE_VER_RE.test(ver)) continue;
        const f = Array.isArray(files) && files.length ? files[0] : null;
        if (f && files.every(x => x?.yanked)) continue;   // withdrawn by its authors
        out.push({ version: ver, date: f?.upload_time_iso_8601 ?? f?.upload_time ?? null });
      }
      return sortVersionsDesc(out);
    }
    case "go": {
      // Two-step by design (#674): /@v/list enumerates versions WITHOUT dates
      // (plain text, unordered), then per-version .info supplies the publish
      // time — priced at the TOP few candidates only (the advisor needs the
      // latest + up to MAX_STEPBACK matured picks), never the full history.
      const goEnc = encodeGoModulePath(name);
      const list = await fetchText(`https://proxy.golang.org/${goEnc}/@v/list`);
      if (!list) return [];
      // Tagged stable releases only: vX.Y.Z exactly — prereleases, pseudo-
      // versions (v0.0.0-2020…-abcdef) and +incompatible are not install advice.
      const entries = list.split("\n")
        .map(s => s.trim())
        .filter(v => /^v\d+\.\d+\.\d+$/.test(v))
        .map(v => ({ version: v.slice(1), date: null as string | null }));
      const top = sortVersionsDesc(entries).slice(0, GO_INFO_LIMIT);
      for (const e of top) {
        const info = await fetchJson<GoProxyLatest>(`https://proxy.golang.org/${goEnc}/@v/v${e.version}.info`);
        e.date = info?.Time ?? null;
      }
      return top;
    }
    case "rust-toolchain": {
      // The Rust compiler itself (not a crate): GitHub releases of rust-lang/rust
      // carry the stable tag + its publish date. One page covers ~a year.
      const j = await fetchJson<GithubRelease[]>("https://api.github.com/repos/rust-lang/rust/releases?per_page=20");
      if (!Array.isArray(j)) return [];
      const out: VersionEntry[] = [];
      for (const r of j) {
        if (r?.draft || r?.prerelease) continue;
        const ver = String(r?.tag_name || "").replace(/^v/, "");
        if (STABLE_VER_RE.test(ver)) out.push({ version: ver, date: r?.published_at ?? null });
      }
      return sortVersionsDesc(out);
    }
    case "github": {
      // One page of releases with their dates — enough for latest + matured picks.
      const repo = githubRepoPath(name);
      if (!repo) return [];
      const j = await fetchJson<GithubRelease[]>(`https://api.github.com/repos/${repo}/releases?per_page=30`);
      if (!Array.isArray(j)) return [];
      const out: VersionEntry[] = [];
      for (const r of j) {
        if (r?.draft || r?.prerelease) continue;
        const ver = r?.tag_name ? githubTagVersion(r.tag_name) : null;
        if (ver) out.push({ version: ver, date: r?.published_at ?? null });
      }
      return sortVersionsDesc(out);
    }
    case "nuget":
      // Ten newest pages ≈ the last ~640 releases (it was three, #1340: an older
      // install was told too small a "N releases behind"). Small packages have one
      // page; past ten the count is still an undercount, never a false "current".
      return nugetStable(await nugetEntries(name, 10, false));
    default:
      return []; // packagist/vcpkg: no cheap full history → matured math skipped
  }
}

// How many Go versions get a per-version .info date fetch (see case "go").
const GO_INFO_LIMIT = 8;

const HIST_CACHE = new TtlMap<VersionEntry[]>();

/** Stable version history (newest first) with publish dates. Cached like the
 *  latest-version path; empty list on failure/unsupported (caller skips matured). */
export async function versionHistory(ecosystem: string, name: string): Promise<VersionEntry[]> {
  const key = `${ecosystem}:${name}`;
  const cached = HIST_CACHE.get(key);
  if (cached) return cached;
  const hist = await queryHistory(ecosystem, name);
  HIST_CACHE.set(key, hist, hist.length === 0 ? NEG_TTL_MS : TTL_MS);
  return hist;
}

export async function versionHistories(
  ecosystem: string,
  names: string[],
  concurrency = 4,
): Promise<Map<string, VersionEntry[]>> {
  const out = new Map<string, VersionEntry[]>();
  let next = 0;
  async function worker(): Promise<void> {
    while (next < names.length) {
      const n = names[next++];
      out.set(n, await versionHistory(ecosystem, n));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
  return out;
}

function parseVer(v: string): number[] | null {
  const m = v.replace(/^[vV=^~><\s]+/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [1, 2, 3, 4].map(i => parseInt(m[i] || "0", 10));   // NuGet and PyPI use a 4th part
}

// A pre-release suffix right after the numeric core ("5.0.0-beta.1"), with the
// same prefix tolerance as parseVer.
const isPreRelease = (v: string) => /^\d[\d.]*-/.test(v.replace(/^[vV=^~><\s]+/, ""));

// True when `latest` is strictly newer than `current` (major→minor→patch→4th part).
// Unparseable inputs (git refs, "*", "latest") are treated as "not behind".
// Numeric tie: a pre-release is OLDER than its matching stable (semver §11) —
// without this, nearestFix rejected an available fix for a canary/beta install
// and the security tag claimed "no complete fix" while one existed (R9 F4).
// Comparing two pre-release suffixes to each other stays out of scope.
export function isVersionBehind(current: string, latest: string): boolean {
  const a = parseVer(current);
  const b = parseVer(latest);
  if (!a || !b) return false;
  for (let i = 0; i < a.length; i++) {
    if (b[i] !== a[i]) return b[i] > a[i];
  }
  return isPreRelease(current) && !isPreRelease(latest);
}

export type NativeScanStatus = "safe" | "outdated" | "indeterminate";

// Synthesize a version-only scan result from native registry data. It splits the
// THREE cases the tag-reconciliation loop must keep distinct:
//   - registry returned a version, installed is behind  → "outdated"
//   - registry returned a version, installed is current → "safe"
//   - registry returned null (transient ECONNRESET / 404) → "indeterminate":
//     the latest version is UNKNOWN. Callers must NOT treat this as up-to-date —
//     doing so deletes a real `outdated` tag and forges a false `update` tag,
//     silently losing a tracking item (R4 code-quality F1). `isLatest` is left
//     `undefined` (neither true nor false) so neither tag branch fires.
//   - the installed side names no version (`*`, `latest`, `workspace:*`, a git
//     ref) → "indeterminate" too: nothing was compared, so nothing is up to date.
//     `latestVersion` is still filled, which tells this case from the one above.
export function synthesizeStatus(
  installed: string,
  info: VersionInfo | undefined,
): { status: NativeScanStatus; isLatest: boolean | undefined; latestVersion: string; date: string | null } {
  const latest = info?.version || "";
  if (!latest) return { status: "indeterminate", isLatest: undefined, latestVersion: "", date: null };
  if (!parseVer(installed) || !parseVer(latest)) return { status: "indeterminate", isLatest: undefined, latestVersion: latest, date: info?.date ?? null };
  const isLatest = !isVersionBehind(installed, latest);
  return { status: isLatest ? "safe" : "outdated", isLatest, latestVersion: latest, date: info?.date ?? null };
}

// ── Language toolchain freshness (P3) ────────────────────────────────────────
// Standards files carry the STABLE intent ("use the newest stable toolchain +
// edition"); the VOLATILE value (1.96, edition 2024) is resolved here at inject
// time from each language's authoritative channel, so the rule never rots. Same
// fetch + cache machinery as the package registry above — a different SOURCE, not
// new infrastructure.

export interface ToolchainInfo {
  version: string | null; // latest stable toolchain version, e.g. "1.96.0"
  edition: string | null; // latest language edition/standard, when the language has one
}

// Rust editions stabilize every ~3 years and each is gated on a minimum rustc
// version. Low-churn enough to encode here (this is the STABLE part); "latest
// edition" = the newest one whose min version the fetched toolchain meets.
const RUST_EDITIONS: Array<{ edition: string; minVersion: string }> = [
  { edition: "2015", minVersion: "1.0.0" },
  { edition: "2018", minVersion: "1.31.0" },
  { edition: "2021", minVersion: "1.56.0" },
  { edition: "2024", minVersion: "1.85.0" },
];

/** Newest Rust edition the given toolchain version supports. null when unknown. */
export function latestEditionFor(version: string | null): string | null {
  if (!version || !parseVer(version)) return null;
  let best: string | null = null;
  for (const e of RUST_EDITIONS) {
    if (!isVersionBehind(version, e.minVersion)) best = e.edition; // version >= min
  }
  return best;
}

// C++ ratifies a standard every ~3 years. Latest RATIFIED is C++23; C++26 is not
// finalised and compiler support is incomplete, so the target stays C++23 until it
// matures (one-line bump here when it does).
const CPP_LATEST_STANDARD = "C++23";

/** The newest edition/standard the language defines, independent of any toolchain
 *  version. Network-free (local tables) so the edition CHECK works offline — the
 *  language half of the freshness model takes the absolute latest, no cooldown.
 *  null when the language has no edition concept. */
export function latestKnownEdition(lang: string): string | null {
  const l = (lang || "").toLowerCase();
  if (l === "rust") return RUST_EDITIONS[RUST_EDITIONS.length - 1]?.edition ?? null;
  if (l === "cpp" || l === "c++") return CPP_LATEST_STANDARD;
  return null;
}

// Per-language authoritative source for the latest STABLE toolchain. Each returns
// {version:null} on failure/unsupported → callers treat it as "unknown" and fall
// back to a textual pointer rather than a wrong literal.
async function queryToolchain(lang: string): Promise<ToolchainInfo> {
  switch (lang) {
    case "rust": {
      // GitHub's latest release tag is the stable version (e.g. "1.79.0") —
      // far lighter than the ~1MB channel-rust-stable.toml.
      const j = await fetchJson<GithubRelease>("https://api.github.com/repos/rust-lang/rust/releases/latest");
      const v = j?.tag_name ? String(j.tag_name).replace(/^v/, "") : null;
      return { version: v, edition: latestEditionFor(v) };
    }
    case "typescript": {
      // The compiler ships as the npm `typescript` package — reuse npm's dist-tags.
      const j = await fetchJson<NpmResponse>("https://registry.npmjs.org/typescript");
      return { version: j?.["dist-tags"]?.latest ?? null, edition: null };
    }
    case "go": {
      // go.dev publishes stable releases as JSON; the first `stable` entry is latest.
      const j = await fetchJson<GoDlRelease[]>("https://go.dev/dl/?mode=json");
      const v = Array.isArray(j) ? j.find(r => r?.stable)?.version : null;
      return { version: v ? String(v).replace(/^go/, "") : null, edition: null };
    }
    case "node": {
      const j = await fetchJson<NodeDistEntry[]>("https://nodejs.org/dist/index.json");
      const v = Array.isArray(j) && j.length ? j[0]?.version : null;
      return { version: v ? String(v).replace(/^v/, "") : null, edition: null };
    }
    default:
      // python / java / others — no native source yet; pointer fallback applies.
      return { version: null, edition: null };
  }
}

// Toolchains get their own cache (ToolchainInfo, not VersionInfo) but reuse the
// same TTLs and fetch/backoff as the package path.
const TC_CACHE = new TtlMap<ToolchainInfo>();

export async function latestToolchain(lang: string): Promise<ToolchainInfo> {
  // The registry kill switch covers toolchain lookups too (go.dev, nodejs.org,
  // GitHub, npm) — the docs promise "no outbound calls" under it, and this path
  // is reached from hook processes (pre-standards.js, parse-tags.ts) that never
  // passed through the server-side gates. Read live: hook env, not import env.
  if (registryCheckDisabled()) return { version: null, edition: null };
  const key = (lang || "").toLowerCase();
  const cached = TC_CACHE.get(key);
  if (cached) return cached;
  const info = await queryToolchain(key);
  TC_CACHE.set(key, info, info.version == null ? NEG_TTL_MS : TTL_MS);
  return info;
}
