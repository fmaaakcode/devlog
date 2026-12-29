// Resolving a hook's cwd to the project it belongs to. The hard case is a cwd
// that lives *inside* an already-registered project's path. Two structurally
// different situations look identical to a pure path check:
//
//   (a) genuine build-subfolder — e.g. Tauri's `src-tauri/`, part of the SAME
//       project/repo as its parent. We want to FOLD it into the parent so it
//       doesn't spawn a phantom second project.
//   (b) independent sibling project under a container folder — e.g.
//       `D:\projects\app-a` under the container `D:\projects`. Each subfolder is
//       its OWN project. Folding it into the container makes the real project
//       invisible and misattributes all its tags/events to the container.
//
// `isPathInside` alone can't tell these apart, so a container that happened to
// get registered (one stray session opened directly in it) silently swallows
// every subfolder worked on afterwards. The fix layers two cheap, positive
// signals and INVERTS the default — fold only with evidence of subfolder-ness,
// otherwise treat the cwd as its own project (a harmless duplicate at worst,
// never a swallowed project):
//
//   Layer A (pure, registry-only): if the enclosing parent already contains
//     ANOTHER registered project that is a sibling/cousin of cwd, the parent is
//     a container of independent projects, not a project-with-subfolders →
//     don't fold.
//   Scan layer (parent profile + child fs): the parent's OWN scanned profile
//     lists this subfolder in `directories`, and the child carries no project
//     markers of its own (.git / manifest) → fold. Covers no-git projects
//     generically (the `reports` incident: a plain data subfolder of a
//     registered html/md project was minted as a phantom because Layer B had
//     no git to consult).
//   Layer B (git, only when the above are inconclusive): fold only when cwd and
//     the parent resolve to the SAME git repository (the real Tauri case). No
//     shared repo / no git → don't fold.

import { readGitRemote } from "./git-remote";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { normalizePath, pathsEqual, isPathInside, normalizeSlashes, safeProjectKey } from "./path-utils";
import { bunSpawnSync } from "./spawn";
// The same conventional-subfolder list the scanner already folds manifests from
// (src-tauri/, frontend/, …). lockfile-tree imports node:path only, so this keeps
// the module dependency-light. If the SCANNER treats a subfolder as part of the
// parent project, the RESOLVER folding its events there is the symmetric call.
import { NESTED_MANIFEST_DIRS } from "./lockfile-tree";
import { readMarkerId, sameFolder, ownsLegacyIndex } from "./project-identity";
import type { ProjectProfile } from "./types";

type ProjectsMap = Record<string, ProjectProfile>;
type TagRefs = ReadonlyArray<{ id: string; project: string }>;
export type GitRootFn = (dir: string) => string | null;

// Last path segment, mirroring data.ts:projectName. Inlined to keep this module
// dependency-light (path-utils + types only) and trivially unit-testable.
function baseName(cwd: string): string {
  return safeProjectKey(normalizeSlashes(cwd).split("/").filter(Boolean).pop() || "unknown");
}

// Parent directory of cwd ("" at a root). Forward-slash normalized like
// baseName. split/filter/join would silently drop the leading "/" of an
// absolute POSIX path ("/home/u/app" → "home/u"), which made every
// pathsEqual(parentDir(cwd), …) comparison false on macOS/Linux and leaked a
// RELATIVE cwd out of the .devlog-no-encloser branch — so re-prefix it.
function parentDir(cwd: string): string {
  const norm = normalizeSlashes(cwd);
  const segs = norm.split("/").filter(Boolean);
  segs.pop();
  if (!segs.length) return "";
  return (norm.match(/^\/{1,2}/)?.[0] ?? "") + segs.join("/");   // "//host/share" keeps both
}

// Default git-root resolver: `git -C <dir> rev-parse --show-toplevel`. Returns
// the repo root (forward-slash) or null when dir isn't in a repo / git is
// absent / anything fails. Synchronous on purpose — it's only ever called in
// Layer B, which the common hook paths (exact match, container with children)
// never reach, so steady-state hook handling spawns no subprocess.
export const gitToplevel: GitRootFn = (dir: string): string | null => {
  if (!dir) return null;
  try {
    const r = bunSpawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"], {
      stdout: "pipe", stderr: "ignore",
    });
    if (r.exitCode !== 0) return null;
    const out = r.stdout.toString().trim();
    return out || null;
  } catch {
    return null;
  }
};

// Layer A — true when `parentPath` encloses some OTHER registered project that is
// NOT inside `cwd` and isn't `cwd` itself: a genuine sibling/cousin, proving the
// parent is a container of independent projects. `parent` is always the DEEPEST
// enclosing registered project, so any registered project found inside it cannot
// be an ancestor of cwd — it's a sibling (or a descendant of cwd, which we
// exclude). Pure; no I/O.
export function parentHasSiblingProject(
  projects: ProjectsMap,
  parentName: string,
  parentPath: string,
  cwd: string,
): boolean {
  for (const [n, p] of Object.entries(projects)) {
    if (n === parentName || !p?.path) continue;
    if (!isPathInside(parentPath, p.path)) continue;       // not under the parent
    if (pathsEqual(p.path, cwd) || isPathInside(cwd, p.path)) continue; // cwd itself / under cwd
    return true;                                            // a real sibling project exists
  }
  return false;
}

// Layer B — true when cwd and the parent belong to the SAME git repository, i.e.
// cwd is a real subfolder of the parent's project (the Tauri case). Inverted
// default: no git on either side, or different repos, → false (don't fold).
export function sharesGitRepo(
  parentPath: string,
  cwd: string,
  gitRootOf: GitRootFn,
): boolean {
  const childRoot = gitRootOf(cwd);
  if (!childRoot) return false;
  const parentRoot = gitRootOf(parentPath);
  if (!parentRoot) return false;
  return pathsEqual(childRoot, parentRoot);
}

// Independence markers — a folder carrying any of these is (very likely) a
// project of its own, never a foldable data subfolder. `.git` keeps the git
// layers authoritative for repo-owning children; the manifests catch the
// no-git-but-real-project case. Distinct from server.ts's MANIFEST_FILES
// (rescan triggers): this list answers "could this folder stand alone?".
const OWN_PROJECT_MARKERS = [
  ".git", "package.json", "Cargo.toml", "pyproject.toml", "requirements.txt",
  "go.mod", "composer.json", "deno.json", "Gemfile",
];

export type MarkerFn = (dir: string) => boolean;

export const hasOwnProjectMarkers: MarkerFn = (dir: string): boolean => {
  try { return OWN_PROJECT_MARKERS.some(m => existsSync(join(dir, m))); }
  catch { return false; }
};

// Scan layer — true when the registered parent's own scanned profile already
// lists cwd's first path segment under it in `directories` (the scanner saw it
// as part of THIS project), and cwd itself shows no independence markers. This
// is the positive no-git fold signal Layer B can't provide: a plain subfolder
// (reports/, assets/, …) of a manifest-less project. Ranked AFTER Layer A so a
// registered container with registered children can never swallow a new
// sibling through its own directory listing.
export function parentListsSubdir(
  parent: ProjectProfile | undefined,
  parentPath: string,
  cwd: string,
  hasMarkers: MarkerFn = hasOwnProjectMarkers,
): boolean {
  const dirs = parent?.directories;
  if (!dirs?.length) return false;
  const pSegs = normalizeSlashes(parentPath).split("/").filter(Boolean);
  const cSegs = normalizeSlashes(cwd).split("/").filter(Boolean);
  if (cSegs.length <= pSegs.length) return false;
  const first = cSegs[pSegs.length].toLowerCase();
  if (!dirs.some(d => d.toLowerCase() === first)) return false;
  return !hasMarkers(cwd);
}

// Convention layer — a positive fold signal that works WITHOUT git (bug #529:
// a no-git Tauri project minted `src-tauri` — and `.devlog` before it — as
// phantom projects, and the first phantom made Layer A read the parent as a
// "container", blocking every later fold). True when cwd is a DIRECT child of
// the registered parent, its name is one of the conventional build-subfolders
// the scanner already merges manifests from, and cwd does not belong to a
// DIFFERENT git repo than the parent (an independent project that happens to
// use a conventional name keeps its own identity via its own repo).
export function isConventionalSubfolder(
  parentPath: string,
  cwd: string,
  gitRootOf: GitRootFn,
): boolean {
  if (!NESTED_MANIFEST_DIRS.includes(baseName(cwd))) return false;
  if (!pathsEqual(parentDir(cwd), parentPath)) return false;   // direct child only
  const childRoot = gitRootOf(cwd);
  if (!childRoot) return true;                                  // no repo of its own → convention wins
  const parentRoot = gitRootOf(parentPath);
  return parentRoot != null && pathsEqual(childRoot, parentRoot);
}

// Combine the layers: fold cwd into the enclosing parent only with positive
// evidence it's a real subfolder. The convention layer outranks Layer A on
// purpose — one earlier phantom sibling (the #529 cascade) must not turn the
// parent into a "container" and re-mint src-tauri forever. Otherwise container
// (Layer A) short-circuits before any git call.
export function shouldFoldIntoParent(
  projects: ProjectsMap,
  parentName: string,
  parentPath: string,
  cwd: string,
  gitRootOf: GitRootFn,
  hasMarkers: MarkerFn = hasOwnProjectMarkers,
): boolean {
  if (isConventionalSubfolder(parentPath, cwd, gitRootOf)) return true;
  if (parentHasSiblingProject(projects, parentName, parentPath, cwd)) return false;
  if (parentListsSubdir(projects[parentName], parentPath, cwd, hasMarkers)) return true;
  return sharesGitRepo(parentPath, cwd, gitRootOf);
}

// Resolve a hook's cwd to { name, cwd } of the project it should be attributed
// to. An exact path match always wins. Otherwise we find the deepest enclosing
// registered project and fold into it ONLY when `shouldFoldIntoParent` agrees;
// every other case (no encloser, or an enclosing container) registers the cwd as
// its own project. `gitRootOf` is injectable for tests; production omits it.
//
// `registered` says whether the name came from the registry (exact or fold) or
// is the basename fallback — a name that is only a folder's last segment and
// may collide with a registered project living somewhere else (§5.1, #1066).
// Registration paths ignore it (the fallback IS how a new project is born);
// attribution-only readers (telemetry stamp) must not stamp a fallback name.
//
// Identity (project-identity.ts) runs before the fold layers: a folder carrying
// `.devlog/project.json` names its project by id, so a MOVE resolves to the
// old project with `relocatedFrom` set (the writers persist the new path) and
// a COPY of a live project gets a fresh name. A same-named folder with no
// marker, while the registered one still lives elsewhere, gets `<name>-2`…
// instead of being silently merged into it.
export interface ResolvedProject { name: string; cwd: string; registered: boolean; relocatedFrom?: string }

/** The disk probes identity resolution needs — injectable for tests. */
export interface IdentityProbe {
  readId: (dir: string) => string | null;
  exists: (path: string) => boolean;
  sameFolder: (a: string, b: string) => boolean;
  ownsLegacy: (name: string, dir: string, tags: TagRefs | undefined) => boolean;
  repoSlug?: (dir: string) => string | undefined;
}
export const diskIdentity: IdentityProbe = {
  readId: readMarkerId, exists: existsSync, sameFolder, ownsLegacy: ownsLegacyIndex,
  repoSlug: dir => readGitRemote(dir).slug,
};

// First free `<base>`, `<base>-2`, `<base>-3`… — deterministic, so every reader
// agrees on the name before the first hook registers it.
function freeName(projects: ProjectsMap, base: string): string {
  if (!projects[base]) return base;
  let n = 2;
  while (projects[`${base}-${n}`]) n++;
  return `${base}-${n}`;
}

// A basename fallback whose name is already registered at ANOTHER path.
function claimFallback(
  data: { projects: ProjectsMap; tags?: TagRefs }, fallback: ResolvedProject, probe: IdentityProbe,
): ResolvedProject {
  const stored = data.projects[fallback.name];
  if (!stored?.path || pathsEqual(stored.path, fallback.cwd)) return fallback;
  // A subfolder named like its own project (`D:/app/app`) stays the project's —
  // minting `app-2` there is the phantom-subfolder class of #529/#691.
  if (isPathInside(stored.path, fallback.cwd)) return { name: fallback.name, cwd: stored.path, registered: true };
  if (probe.exists(stored.path)) {
    // Both folders live: the same directory under two spellings, or a real
    // namesake that must not borrow the registered project's history.
    if (probe.sameFolder(stored.path, fallback.cwd)) return { name: fallback.name, cwd: stored.path, registered: true };
    return { name: freeName(data.projects, fallback.name), cwd: fallback.cwd, registered: false };
  }
  // Registered folder gone, no marker here: a move only on DevLog's own evidence,
  // or the same repository (the scanner's git-slug relocation claims that one).
  // Anything else is a new project that happens to reuse the name: handing it the
  // old one filed its work under a project that is not there (#1530).
  if (probe.ownsLegacy(fallback.name, fallback.cwd, data.tags)) {
    return { name: fallback.name, cwd: fallback.cwd, registered: true, relocatedFrom: stored.path };
  }
  const sameRepo = !!stored.gitRepoSlug && probe.repoSlug?.(fallback.cwd) === stored.gitRepoSlug;
  if (sameRepo || !probe.exists(fallback.cwd)) return fallback;
  return { name: freeName(data.projects, fallback.name), cwd: fallback.cwd, registered: false };
}

// The registered folder may have been replaced by ANOTHER project's folder. Its
// marker says so, but only a project whose own folder is gone has really moved
// here; anything else (a copy, an id nobody knows) stays an exact path match.
function movedOver(projects: ProjectsMap, name: string, cwd: string, probe: IdentityProbe): ResolvedProject | null {
  const id = probe.readId(cwd);
  if (!id || projects[name]?.id === id) return null;
  const owner = Object.entries(projects).find(([n, p]) => n !== name && p?.id === id);
  if (!owner || (owner[1].path && probe.exists(owner[1].path))) return null;
  return { name: owner[0], cwd, registered: true, relocatedFrom: owner[1].path || "" };
}

export function resolveProjectFor(
  data: { projects: ProjectsMap; tags?: TagRefs },
  cwd: string,
  gitRootOf: GitRootFn = gitToplevel,
  hasMarkers: MarkerFn = hasOwnProjectMarkers,
  probe: IdentityProbe = diskIdentity,
): ResolvedProject {
  const fallback: ResolvedProject = { name: baseName(cwd), cwd, registered: false };
  if (!cwd) return fallback;

  let candidate: ResolvedProject | null = null;
  let bestLen = -1;
  for (const [n, p] of Object.entries(data.projects)) {
    const ppath = p?.path;
    if (!ppath) continue;
    if (pathsEqual(ppath, cwd)) return movedOver(data.projects, n, cwd, probe) ?? { name: n, cwd: ppath, registered: true };   // exact match wins
    if (isPathInside(ppath, cwd)) {
      const len = normalizePath(ppath).length;
      if (len > bestLen) { bestLen = len; candidate = { name: n, cwd: ppath, registered: true }; }
    }
  }

  // Identity marker: positive proof cwd is a project root, so it outranks folding.
  const id = probe.readId(cwd);
  const owner = id ? Object.entries(data.projects).find(([, p]) => p?.id === id) : undefined;
  if (owner) {
    const [n, p] = owner;
    if (!p.path || !probe.exists(p.path)) return { name: n, cwd, registered: true, relocatedFrom: p.path || "" };
    if (probe.sameFolder(p.path, cwd)) return { name: n, cwd: p.path, registered: true };
    return { name: freeName(data.projects, baseName(cwd)), cwd, registered: false };   // a copy
  }

  // A dot-folder anywhere below the encloser (.devlog, .github/workflows, …) is
  // never a project of its own: with any enclosing registered project, fold
  // unconditionally — no Layer A/B. `.devlog` in particular is DevLog's OWN
  // metadata folder; minting it as a project is how the #529 cascade started,
  // so even with NO enclosing project it resolves to its parent DIRECTORY
  // rather than itself. Other dot-paths without an encloser keep the old
  // fallback (a real repo like `.dotfiles` opened directly must still register
  // as itself — the fold above only fires when someone registered an ancestor).
  const base = baseName(cwd);
  const hasDotSegment = normalizeSlashes(cwd).split("/")
    .some(s => s.startsWith(".") && s !== "." && s !== "..");
  if (hasDotSegment) {
    if (candidate) return candidate;
    if (base === ".devlog") {
      const parent = parentDir(cwd);
      // The same answer the folder itself gets — its name may be taken (#1530).
      if (parent) return resolveProjectFor(data, parent, gitRootOf, hasMarkers, probe);
    }
    return fallback;
  }

  if (candidate && shouldFoldIntoParent(data.projects, candidate.name, candidate.cwd, cwd, gitRootOf, hasMarkers)) {
    return candidate;
  }
  return claimFallback(data, fallback, probe);
}
