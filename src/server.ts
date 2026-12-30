// The daemon: process entry point, HTTP + WebSocket server, and owner of
// everything that has to happen once per process rather than once per request.
// One daemon serves ALL tracked projects on a single port (7777 by default),
// started by whichever SessionStart hook fires first.
//
// Routes are NOT written here. This file composes the routes-*.ts groups and
// wraps every one of them in guard() via ./route-guard — the DNS-rebinding /
// cross-origin check that a hand-attached guard kept being forgotten on. Adding
// an endpoint means adding it to a routes-*.ts group, not to this file (the
// file-size ratchet exists to keep that true: server.ts was once 2015 lines).
//
// What genuinely belongs here: boot sequence (data migrations, backfills,
// cleanups, daemon lock), doInject — the SessionStart/UserPromptSubmit/
// PreToolUse endpoint, which owns the per-session and per-file gating that
// buildContext deliberately does not — the debounced fs.watch rescans,
// background loops (retention, vuln staleness, version check), the security
// headers/CSP, and the process-level error net that keeps a background-loop
// failure from silently killing history capture mid-session.

import { existsSync, watch } from "node:fs";
import { loadData, withData, dropCache, PORT, DATA_DIR, backfillNums, cleanupMalformedSecurityTags, cleanupMalformedOutdatedTags } from "./data";
import { storyInjected, recordStoryInjection } from "./file-story";
import { cleanupOrphanClosures } from "./orphan-closures";
import { cleanupOldBackups, cleanupOrphanTmp, backupStores } from "./maintenance";
import { acquireDaemonLock, releaseDaemonLock } from "./daemon-lock";
import { wsClients, broadcast } from "./broadcast";
import { applyPreservedScan, freshOrRelocatedProfile } from "./scanner";
import { makeRescanScheduler } from "./rescan-scheduler";
import { FRESHNESS_FILES, watchedDirs, isFreshnessHit, firstChangedSince, changedStamp, fileMtime } from "./manifest-freshness";
import { parseHookEvent, attributionCwd } from "./hooks";
import { exportStatusMd, generateStackMd } from "./export";
import { rebuildChangelogsMigration } from "./changelog-rebuild";
import { pendingAnnouncement } from "./release-autocheck";
import { buildContext, getEffectiveConfig, isDynamicTypeEnabled, markCarried, openSessionNotices, newSecurityAlerts, shownRejectionIds, startNotices, trimInjectionsLog } from "./inject";
import { primerFor } from "./primer";
import { migrateLegacyData } from "./migrate";
import { applyDescendants, gatherProcessState } from "./sessions";
import { rename as fsRename } from "node:fs/promises";
import { carryRelocated, healStore } from "./project-heal";
import { resolveProjectFor } from "./project-resolve";
import { applyRelocation, ensureProjectIdentity } from "./project-identity";
import { startVersionCheckLoop } from "./version-check";
import { markWarmArchived, pruneEvents, pushEvent, reportLostEvents, restorePrune, rowsToArchive } from "./retention";
import { archiveEvents, archiveUndone } from "./event-archive";
import { pathsEqual, isPathInside, normalizeSlashes, isRealCwd } from "./path-utils";
import { withLockRetry } from "./fs-retry";
import { str } from "./validators";
import { checkToken, readOrCreateToken, TOKEN_REQUIRED } from "./token";
import { scanCatalog, formatCatalogNames } from "./standards";
import type { ProjectProfile, TagEntry } from "./types";
import { softFail } from "./soft-fail";
import { runVulnScan } from "./vuln-scan";
import { makeStaticRoutes } from "./routes-static";
import { makeProcessRoutes } from "./routes-processes";
import { makeChangesRoutes } from "./routes-changes";
import { makeInjectRoutes } from "./routes-inject";
import { makeStackRoutes } from "./routes-stack";
import { makeScanRoutes } from "./routes-scan";
import { makeProjectRoutes } from "./routes-projects";
import { makePlanRoutes } from "./routes-plan";
import { makeTagsRoutes } from "./routes-tags";
import { makeStandardsRoutes } from "./routes-standards";
import { makeFeatureRoutes } from "./routes-features";
import { makeMiscRoutes } from "./routes-misc";
import { makeEventRoutes } from "./routes-events";
import { makeWorkspaceRoutes } from "./routes-workspace";
import { isMutatingRequest, noteMutation, startAutoRestart } from "./freshness";
import { injectSystemMessages } from "./inject-warnings";
import { makeLifecycleRoutes } from "./routes-lifecycle";
import { wrapRoutes } from "./route-guard";

// Wall-clock boot time (evaluated once at module load = server start). Exposed on
// /api/boot so the SessionStart hook can warn when the running daemon is older
// than the source on disk — the daemon loads code once and, without --watch,
// serves stale code until restarted (#326).
const BOOT_MS = Date.now();

// Global safety net: this daemon is the SOLE capture point for the user's dev
// history, launched once per SessionStart with no supervisor. An uncaught error
// in a background loop (sweep, retention, fs.watch) or a rename EPERM from an AV
// scanner would otherwise kill the process mid-session — and every subsequent
// hook POST silently hits a dead port until the next session (R4 devops F1).
// Log and stay alive instead; a corrupt-state crash is rarer than a transient
// one, and a logged anomaly beats a silent data-capture gap.
// dropCache: an error that bypassed withData's catch may leave the shared
// store object half-mutated in memory; stay alive, but force the next reader
// to reload the last consistent state from disk instead of persisting it.
process.on("unhandledRejection", (e) => { console.error("[fatal:unhandledRejection]", e); dropCache(); });
process.on("uncaughtException", (e) => { console.error("[fatal:uncaughtException]", e); dropCache(); });

const MAX_INJECTIONS_LOG = 100;
const RESCAN_DEBOUNCE_MS = 500;

// Rename a path, retrying briefly on Windows lock errors. Closing an fs.watch
// handle releases the OS directory handle lazily, so the first rename right
// after releasing our watcher can still hit EPERM/EBUSY; a few short retries
// clear that. A lock that survives all retries is external (terminal/editor)
// and is surfaced to the caller.
async function renameWithRetry(from: string, to: string, attempts = 6): Promise<void> {
  await withLockRetry(() => fsRename(from, to), attempts);
}

// Debounced manifest rescans + cancel-on-delete live in ./rescan-scheduler (#1052).
const { scheduleRescan, cancelRescan } = makeRescanScheduler(RESCAN_DEBOUNCE_MS);

const VULN_STALE_MS = 24 * 60 * 60 * 1000;

async function checkAndRescanIfStale(name: string) {
  try {
    const data = await loadData();
    const project = data.projects[name];
    if (!project?.path) return;
    const lastScanMs = new Date(project.lastScan).getTime();
    // Manifests AND lockfiles, root AND nested layouts (#861) — see
    // manifest-freshness.ts for why the old root-manifests-only probe left
    // whole layouts with no time bound on their staleness.
    const changed = project.manifestStamps ? await changedStamp(project.path, project.manifestStamps)
      : await firstChangedSince(project.path, lastScanMs, fileMtime);
    if (changed) {
      console.log(`[sweep] ${name}: ${changed} changed since last scan`);
      scheduleRescan(project.path, name);
      return;
    }
    // Manifests unchanged — but vuln data may be stale (CVEs published since last scan)
    // libScanDate is the sweep clock (any pass); vulnScanDate alone is the
    // security claim and stays absent for projects OSV can't cover (#1104).
    const lastScan = project.libScanDate || project.vulnScanDate;
    const lastVulnMs = lastScan ? new Date(lastScan).getTime() : 0;
    if (!lastVulnMs || Date.now() - lastVulnMs > VULN_STALE_MS) {
      runVulnScan(name).catch(e => softFail("runVulnScan", e));
    }
  } catch (e) { softFail("checkAndRescanIfStale", e); }
}

// `resolveProjectFor` (cwd → owning project) lives in ./project-resolve so its
// fold-vs-independent decision is unit-testable in isolation. See that module
// for why a cwd inside a registered project isn't always a subfolder of it.

// A hook can hand us a `cwd` that the shell never expanded (a literal "$NAME"
// / "%CD%") or one that points at a path which no longer exists. Resolving such
// a value still yields a plausible basename, so without this gate the server
// would mint a phantom project and write `.devlog/` files under the bogus path
// — exactly what produced the stray `$NAME/` folder. A real project cwd is
// absolute AND present on disk; anything else is treated as "no project".
// Empty cwd stays legal (callers already gate on it) — only a *non-empty* but
// malformed cwd is rejected here. The predicate itself lives in path-utils
// (#1199) so /api/tags gates on the SAME definition.

async function doInject(body: Record<string, unknown>) {
  // Attribution anchor: the session's project dir (X-DevLog-Project-Dir, from
  // CLAUDE_PROJECT_DIR) outranks the payload cwd, which follows shell `cd`
  // drift and minted phantom subfolder projects (the `reports` incident).
  const cwd = attributionCwd(str(body.project_dir), str(body.cwd), isRealCwd);
  const type = str(body.hook_event_name) || str(body.type) || "SessionStart";
  const sessionId = str(body.session_id);
  // Position memory (#486): the file a PreToolUse Read is about to open.
  const toolInput = body.tool_input as { file_path?: unknown } | undefined;
  const injFile = type === "PreToolUse" ? normalizeSlashes(str(toolInput?.file_path)) : "";

  // Reject a malformed cwd before any resolution/scan/write (data-integrity).
  if (cwd && !isRealCwd(cwd)) {
    console.warn(`[doInject] ignoring hook with non-existent/relative cwd='${cwd}' — no project created, no files written.`);
    return Response.json({ hookSpecificOutput: { hookEventName: type, additionalContext: "" } });
  }

  // Phase 1 (no lock): resolve + run the expensive disk walk OUTSIDE the
  // mutation lock so a rescan never freezes concurrent writers, and so the
  // whole load→mutate→save cycle runs UNDER `withData` instead of on the bare
  // shared cache (remediation R3 P3 #1). Skip the scan when a same-named folder
  // elsewhere is stored, to avoid overwriting the existing project's profile.
  const snapshot = await loadData();
  const resolved = resolveProjectFor(snapshot, cwd);
  const name = resolved.name;
  const effectiveCwd = resolved.cwd;
  // Fresh scan or relocation candidate — moved verbatim to scanner.ts
  // (freshOrRelocatedProfile) under the R9 size ratchet.
  // A marker/index-recognised move is persisted under the lock (identity.ts); its rescan rides the next /api/hook.
  const { fresh, relocateFromPath } = resolved.relocatedFrom !== undefined ? { fresh: null, relocateFromPath: null } : await freshOrRelocatedProfile(snapshot.projects[name], cwd, effectiveCwd, name);

  // Phase 2 (locked): apply the scan result, log the event, build the
  // injection, and persist — all inside `withData` so nothing half-applied
  // can be observed or overwritten by a concurrent handler.
  let additionalContext = "";
  // R9 F1: deep analysis runs OFF the lock, same as /api/hook (see routes-events).
  let stackJob: { cwd: string; profile: ProjectProfile } | null = null;
  await withData(async (data) => {
    await applyRelocation(data, resolved);
    if (fresh) {
      const isNew = !data.projects[name];
      applyPreservedScan(data, name, fresh);
      if (relocateFromPath) await carryRelocated(data, name, relocateFromPath);
      if (isNew) stackJob = { cwd: effectiveCwd, profile: data.projects[name] };
      runVulnScan(name).catch(e => softFail("runVulnScan", e));
    }
    ensureProjectIdentity(data, name);

    // PreToolUse is a read probe, not a work event — recording it would seed a
    // junk "change"-typed entry per file open (parseHookEvent has no branch
    // for it) and pollute recall/session summaries.
    if (type !== "PreToolUse") {
      const entry = parseHookEvent({ ...body, hook_event_name: type });
      entry.project = name;   // resolved parent name, not raw basename (subfolder fix)
      await pushEvent(data.events, entry);
      broadcast("hook", { project: name, event: entry.event, tool: entry.tool, file_path: entry.file_path, type: entry.type, description: entry.description, command: entry.command });
    }

    // Injection — conditional on config, project presence, and non-empty content.
    // Defend against folder-name collision: only inject when the stored project
    // points at the same path as the current cwd (or an ancestor of cwd, e.g.
    // when cwd is a subfolder like src-tauri/ that we resolved to the parent).
    const stored = data.projects[name];
    const samePath = stored && effectiveCwd && pathsEqual(stored.path, effectiveCwd);
    if (stored && samePath && process.env.DEVLOG_INJECT_OFF !== "1") {
      const config = getEffectiveConfig(data, name);
      const userPrompt = str(body.prompt) || str(body.user_prompt) || str(body.message);
      // ?open is an explicit user request — bypass the config gate so it
      // works even when UserPromptSubmit auto-injection is disabled.
      const isOpenCmd = type === "UserPromptSubmit" && /\?open\b/i.test(userPrompt);
      // `outdatedLibs` is independent of the SessionStart summary toggle: when
      // the user disabled SessionStart but kept it on, still fire on SessionStart
      // so buildContext can inject the standalone outdated-libs block.
      const wantOutdated = type === "SessionStart" && config.outdatedLibs === true;
      // describeNudge mirrors outdatedLibs: fire on SessionStart even when the
      // summary is off, so buildContext can emit the standalone desc/about nudge.
      const wantDescribe = type === "SessionStart" && config.describeNudge === true;
      // Bypass the toggles: a high-severity finding or mail that arrived mid-session;
      // buildContext keeps the ordinary reminder behind the toggle.
      const wantAlert = type === "SessionStart" ? startNotices(data, name).length > 0
        : type === "UserPromptSubmit" && (newSecurityAlerts(data, name, sessionId).length > 0 || !!openSessionNotices(data, name, sessionId) || !!pendingAnnouncement(stored.path, sessionId));
      const usual = isDynamicTypeEnabled(config, type) || isOpenCmd || wantOutdated || wantDescribe;
      // A file's story injects at most once per session — the first Read is
      // the "position recall" moment; every later Read of the same file would
      // repeat known context and burn budget. Session-scoped memory (أ‑5):
      // checking data.injections here broke after 100 injections, because that
      // log is trimmed globally across projects and sessions.
      const alreadyInjected = type === "PreToolUse" && !!injFile && !!sessionId && storyInjected(sessionId, injFile);
      if ((usual || wantAlert) && !alreadyInjected) {
        // Standards catalog names — injected on SessionStart only (awareness
        // that a rules library exists; content is pulled on demand via the
        // -(ask:rules) command handled in the Stop hook). Skipped in the
        // outdated-only path (SessionStart summary off) — no full context built.
        let catalogNames: string | undefined;
        if (type === "SessionStart" && config.sessionStart) {
          try {
            const cat = await scanCatalog(effectiveCwd);
            if (cat.length) catalogNames = formatCatalogNames(cat);
          } catch (e) { softFail("doInject.scanCatalog", e); }
        }
        const built = buildContext(data, name, type, { sessionId, userPrompt, catalogNames, filePath: injFile, headless: body.entrypoint === "sdk-cli" });
        // Prepend the protocol primer for plugin sessions (SessionStart only).
        // The `plugin` flag comes per-request from the inject hook (?plugin=1),
        // so the primer reaches every plugin session regardless of which one
        // started the shared server. Included even when buildContext returns ""
        // so a brand-new project's first session still learns the vocabulary.
        const primer = !usual ? "" : primerFor(type, { plugin: !!body.plugin, specialist: stored.role?.kind === "specialist" });
        const content = [primer, built].filter(Boolean).join("\n");
        if (content) {
          data.injections.push({
            id: crypto.randomUUID(),
            project: name,
            type,
            content,
            chars: content.length,
            session_id: sessionId || undefined,
            timestamp: new Date().toISOString(),
            ...(injFile ? { file_path: injFile } : {}),
          });
          // Watermark-sparing eviction (#1051) — see trimInjectionsLog.
          data.injections = trimInjectionsLog(data.injections, MAX_INJECTIONS_LOG);
          // Recorded only when content actually went out, mirroring the old
          // log-based check: an empty build must not silence the next Read.
          if (type === "PreToolUse" && injFile && sessionId) recordStoryInjection(sessionId, injFile);
          // Clear the rejections this SessionStart actually SHOWED (P1.9 —
          // shown once, never repeated). Only those (F-3.64): the old filter
          // dropped every rejection of the project while the block listed the
          // last three, so the fourth onward was never seen by anyone; and it
          // dropped them even when the summary is off and the block was never
          // built (F-4.6) — a silent discard. The unshown remainder rides the
          // next SessionStart.
          if (type === "SessionStart" && data.rejections?.length) {
            const shown = new Set(shownRejectionIds(data, name));
            if (shown.size) data.rejections = data.rejections.filter(r => !shown.has(r.id));
          }
          markCarried(data, name, content); broadcast("inject", { project: name, type, chars: content.length });
          additionalContext = content;
        }
      }
    }

    // Not on PreToolUse: a status.md rewrite per file OPEN would put disk I/O
    // on the read hot-path for zero new information (no event was recorded).
    // effectiveCwd, not the raw cwd (#1053): a subfolder folded into its parent
    // project wrote a phantom `.devlog/` INSIDE the subfolder.
    if (effectiveCwd && type !== "PreToolUse") await exportStatusMd(effectiveCwd, data, name);
  // Narrowed save (audited under bun test): an inject logs an event, may apply
  // a scan to the project, and writes the injection log + shown rejections
  // (meta). Tags are read here, never written; plans only when the folder moved.
  }, { touches: ["events", "projects", "meta", ...(resolved.relocatedFrom !== undefined || relocateFromPath ? ["plans" as const] : [])] });
  if (stackJob) {
    const { cwd: stackCwd, profile } = stackJob;
    generateStackMd(stackCwd, profile).catch(e => softFail("generateStackMd", e));
  }

  // Everything the USER must be told about broken tooling (stale daemon #326,
  // transcript-shape drift #582) rides the one channel Claude Code shows for an
  // exit-0 hook: `systemMessage`. inject-warnings.ts owns which fire when and
  // merges them, so a third alert never grows this function again.
  const systemMessage = await injectSystemMessages(type, {
    root: ASSET_ROOT, bootMs: BOOT_MS, transcriptPath: str(body.transcript_path),
    sessionId, project: name, projectCwd: effectiveCwd || "", hookRoot: str(body.hook_root), plugin: body.plugin === true,
  });
  return Response.json({
    hookSpecificOutput: { hookEventName: type, additionalContext },
    ...(systemMessage ? { systemMessage } : {}),
  });
}

// Library scanning is native — registry.ts queries each ecosystem's official
// registry (npm, crates.io, PyPI, Go, Packagist) directly. No external vuln
// server, no API key, no extra process to run.

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
]);

const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
]);

function guard(req: Request): Response | null {
  // Host check defends against DNS rebinding: attacker resolves
  // evil.com -> 127.0.0.1, browser sends Host: evil.com — we reject.
  const host = (req.headers.get("host") || "").toLowerCase();
  if (host && !ALLOWED_HOSTS.has(host)) {
    return new Response("Forbidden host", { status: 403 });
  }
  // Sec-Fetch-Site is sent by modern browsers (2020+). cross-site requests
  // (including <img>/<iframe> CSRF without Origin header) are rejected here.
  const sfs = req.headers.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") {
    return new Response("Forbidden cross-site", { status: 403 });
  }
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return new Response("Forbidden origin", { status: 403 });
  }
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") {
    const ct = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (ct && ct !== "application/json") {
      return Response.json({ error: "application/json required" }, { status: 415 });
    }
  }
  // Optional token on the destructive routes (4.2). No-op unless
  // DEVLOG_REQUIRE_TOKEN=1, so default behavior is unchanged.
  return checkToken(req, new URL(req.url).pathname);
}

// How the guard is attached to every route shape lives in ./route-guard; the
// deps below are what it needs from this module. Holds the freshness watchdog:
// GET must NOT count (#619) — the full story is on isMutatingRequest.
const ROUTE_GUARD_DEPS = {
  guard,
  onRequest: (method: string) => { if (isMutatingRequest(method)) noteMutation(); },
};

// Security headers applied to every HTML response. `script-src 'self'` (no
// 'unsafe-inline'): every inline on*= handler and inline <script> has been moved
// to external files (dashboard.js delegated [data-action] listener + assets/
// stack-map.js), so even if tag content slipped past esc() into an innerHTML
// sink, the browser refuses to run injected inline script — the manual esc()
// discipline is now backed by a platform guarantee. `style-src` keeps
// 'unsafe-inline' (the dashboard sets many element .style values / inline style
// attributes; that's not a script-execution vector). `connect-src 'self'` still
// breaks the external-exfil step of any XSS.
const CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:${PORT} ws://localhost:${PORT}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
const HTML_SECURITY_HEADERS = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
} as const;

function htmlResponse(file: unknown) {
  return new Response(file as Bun.BunFile | string, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...HTML_SECURITY_HEADERS },
  });
}

// In dev (`bun src/server.ts`) serve dashboard assets straight from disk so
// edits show on reload without restarting. In a compiled binary import.meta.dir
// points into Bun's virtual fs, so fall back to the bytes embedded at build time.
const DEV_ASSETS = !(import.meta.dir.includes("$bunfs") || import.meta.dir.includes("~BUN"));
const ASSET_ROOT = import.meta.dir.replace(/[\\/]src$/, "");

const routeDefs = {
    // Static / file-serving routes live in ./routes-static (report #3); spread
    // here so Bun.serve sees one flat route table. Server-local helpers are
    // injected so that module needs no import back into server.ts.
    ...makeStaticRoutes({ htmlResponse, DEV_ASSETS, ASSET_ROOT }),

    "/ws": {
      GET(req: Request, server: Bun.Server<undefined>) {
        // Defense-in-depth: explicit Origin/Host check before WS upgrade.
        // The wrapRoutes guard runs first; this is a belt for the suspenders.
        const origin = req.headers.get("origin");
        if (origin && !ALLOWED_ORIGINS.has(origin)) {
          return new Response("Forbidden", { status: 403 });
        }
        const host = (req.headers.get("host") || "").toLowerCase();
        if (host && !ALLOWED_HOSTS.has(host)) {
          return new Response("Forbidden", { status: 403 });
        }
        if (server.upgrade(req)) return;
        return new Response("WebSocket upgrade failed", { status: 400 });
      },
    },

    // Optional destructive-endpoint token (4.2). Localhost-only via guard(); the
    // dashboard reads it once so it can attach X-DevLog-Token when the feature is
    // enabled. Returns { required:false } (and no token) when it's off.
    "/api/token": {
      GET() {
        return Response.json(TOKEN_REQUIRED ? { required: true, token: readOrCreateToken() } : { required: false });
      },
    },

    // Lifecycle routes (boot/freshness verdict, stop, restart) live in
    // ./routes-lifecycle; `stopAll` releases both loopback listeners so the
    // successor binds cleanly (hoisted — assigned meaning after Bun.serve).
    ...makeLifecycleRoutes({ bootMs: BOOT_MS, assetRoot: ASSET_ROOT, stopAll: () => stopAllListeners() }),

    // Event / session-capture routes (hook, session-summary) live in
    // ./routes-events (plan 3.1). pushEvent/scheduleRescan/isRealCwd/MANIFEST_FILES
    // stay server-local and are injected via deps.
    // FRESHNESS_FILES, not the manifest names alone (#861): an edit to a
    // lockfile moves the reported versions just as much as a manifest edit.
    ...makeEventRoutes({ pushEvent, scheduleRescan, isRealCwd, MANIFEST_FILES: FRESHNESS_FILES }),

    // Plan + changelog routes (plan, plan/:id, changelog/since-last-release) live
    // in ./routes-plan (plan 3.1); spread here.
    ...makePlanRoutes(),

    // Open items for a project (todos, bugs, security, plan steps still open).
    // Used by the Stop hook's closure-check to flag unclosed work.
    // Standards / report routes (open-items, standards, dep-freshness, audit)
    // live in ./routes-standards (plan 3.1); spread here.
    ...makeStandardsRoutes(),

    // Tag-processing routes (tags, tag/:id, classify) live in ./routes-tags
    // (plan 3.1) — the protocol pipeline; spread here.
    ...makeTagsRoutes(),

    // Feature-inventory + client-report routes (features, client-report) live
    // in ./routes-features; spread here.
    ...makeFeatureRoutes({ htmlResponse }),

    // Project delete/rename routes live in ./routes-projects (plan 3.1). The three
    // fs.watch helpers own the server's live watcher map, so they're injected.
    ...makeProjectRoutes({ releaseWatchersUnder, refreshWatchers, renameWithRetry, cancelRescan }),

    // Workspace-mutation routes (worklog, ignore) live in ./routes-workspace
    // (plan 3.1); spread here.
    ...makeWorkspaceRoutes(),

    // Stack-map + file-tree routes (stack, stack/layout, tree) live in
    // ./routes-stack (plan 3.1); spread here.
    ...makeStackRoutes(),

    // Scan / vuln routes (vuln, check-stale, scan) live in ./routes-scan (plan
    // 3.1). checkAndRescanIfStale stays server-local (shared with the sweep) and
    // is injected via deps.
    ...makeScanRoutes({ checkAndRescanIfStale }),

    // Runtime feature flags for the dashboard. Native version scanning is always
    // available (no external server), so the scan button is always enabled.
    // Misc / utility routes (config, updates, event/:id, data/clear, export,
    // export-all) live in ./routes-misc (plan 3.1); spread here.
    ...makeMiscRoutes(),

    // Injection routes (inject, preview, history list/delete, config) live in
    // ./routes-inject (plan 3.1). doInject + MAX_INJECTIONS_LOG stay server-local
    // (they wire scan/migrate helpers) and are injected via deps.
    ...makeInjectRoutes({ doInject, MAX_INJECTIONS_LOG }),

    // Recall / code-edit-history routes (changes, changes/last, changes/by-id,
    // changes/session) live in ./routes-changes (plan 3.1); spread here.
    ...makeChangesRoutes(),

    // Process / session routes (sessions, processes, refresh, kill-pid) live in
    // ./routes-processes (plan 3.1); spread here so Bun.serve sees one flat table.
    ...makeProcessRoutes(),

};

// Plugin first-run: migrate a legacy .devlog-data into the stable per-user data
// dir BEFORE serving, so the first data read sees the migrated history. No-op
// outside plugin mode or when the target is already populated.
try {
  const m = await migrateLegacyData();
  if (m.migrated) console.log(`DevLog migrated legacy data from ${m.from} (${m.files?.length} files)`);
} catch (e) {
  console.error("[migrate] error:", (e as Error).message);
}

// Single-writer gate (#435): refuse to boot a second daemon over a data dir a
// LIVE daemon already serves — two in-memory caches saving to the same files is
// a silent last-write-wins clobber. Stale locks are taken over transparently.
{
  const lock = await acquireDaemonLock(DATA_DIR, PORT);
  if (!lock.ok) {
    console.error(`[lock] a live DevLog daemon (pid ${lock.holder.pid}, port ${lock.holder.port}) already serves ${DATA_DIR} — refusing a second writer. Stop it first, or set DEVLOG_DATA_DIR to a different directory.`);
    process.exit(1);
  }
  process.on("exit", () => releaseDaemonLock(DATA_DIR));
}

const routes = wrapRoutes(routeDefs, ROUTE_GUARD_DEPS);
const websocket = {
  perMessageDeflate: true,
  open(ws: Bun.ServerWebSocket) { wsClients.add(ws); },
  close(ws: Bun.ServerWebSocket) { wsClients.delete(ws); },
  message(ws: Bun.ServerWebSocket, msg: string | Buffer) { if (msg === "ping") ws.send("pong"); },
};
const serverV4 = Bun.serve({ port: PORT, hostname: "127.0.0.1", websocket, routes });
// #458: Windows resolves `localhost` to ::1 FIRST. With only a 127.0.0.1
// listener, that ::1 attempt hangs ~200ms per NEW connection before falling
// back to IPv4 — every dashboard fetch over http://localhost paid it (measured
// 210ms connect vs 0.5ms on 127.0.0.1). A second loopback listener on ::1 (also
// loopback-only, same threat model — `[::1]` is already in ALLOWED_HOSTS)
// answers immediately. Guarded so a host with IPv6 disabled still boots on IPv4.
let serverV6: Bun.Server<undefined> | null = null;
try {
  serverV6 = Bun.serve({ port: PORT, hostname: "::1", websocket, routes });
} catch (e) {
  console.error(`[serve] ::1 loopback listener unavailable (localhost may be slow on Windows): ${(e as Error)?.message}`);
}

// Deterministic port hand-over: release BOTH loopback listeners so the
// successor binds cleanly. Shared by the manual restart route and the watchdog.
function stopAllListeners(): void {
  try { serverV4.stop(true); } catch { /* already closing */ }
  try { serverV6?.stop(true); } catch { /* already closing */ }
}

// Freshness watchdog: self-restart when the code on disk is newer than this
// process AND the system is idle (source quiet + no mutating request).
// Opt out with DEVLOG_AUTO_RESTART=0; the dashboard banner stays as fallback.
startAutoRestart({ root: ASSET_ROOT, bootMs: BOOT_MS, stop: stopAllListeners });

console.log(`DevLog running at http://127.0.0.1:${PORT} (also http://localhost:${PORT})`);

// One-time backfill: number any tags/plan steps that pre-date the numbering
// feature, so existing items get badges in the dashboard + injected context.
(async () => {
  try {
    let didBroadcast = false;
    await withData(async (data) => {
      let dirty = false;
      if (backfillNums(data)) {
        dirty = true;
        console.log("[backfill] assigned nums to legacy items");
      }
      // Archive-before-delete for the one-time cleanups (#1016): the rows go to
      // the `undone` stream first; a refused archive keeps them and retries next boot.
      const archiveRows = (rows: TagEntry[]) => archiveUndone(rows.map(entry => ({
        undoneAt: new Date().toISOString(), project: entry.project, kind: "tag" as const, entry,
      })));
      const removedSec = await cleanupMalformedSecurityTags(data, archiveRows);
      if (removedSec > 0) {
        dirty = true;
        console.log(`[migrate] cleanup_malformed_security_v2: removed ${removedSec} tag(s)`);
      }
      const removedOut = await cleanupMalformedOutdatedTags(data, archiveRows);
      if (removedOut > 0) {
        dirty = true;
        console.log(`[migrate] cleanup_malformed_outdated_v2: removed ${removedOut} tag(s)`);
      }
      const removedOrphans = cleanupOrphanClosures(data);
      if (removedOrphans > 0) {
        dirty = true;
        console.log(`[migrate] cleanup_orphan_closures_v1: removed ${removedOrphans} orphan closure(s)`);
      }
      const rebuiltLogs = await rebuildChangelogsMigration(data);
      if (rebuiltLogs > 0) {
        dirty = true;
        console.log(`[migrate] changelog_rebuild_v1: rebuilt ${rebuiltLogs} changelog(s) from unique tags`);
      }
      didBroadcast = dirty;
    });
    if (didBroadcast) broadcast("tags", {});
  } catch (e) {
    console.error("[backfill] error:", (e as Error)?.message);
  }
  // Prune stale migration/drop backups (>30d) in the data dir — no lock needed,
  // it touches only loose .bak files, not the live store (#devops footnote).
  try {
    const removedBaks = await cleanupOldBackups(DATA_DIR);
    if (removedBaks > 0) console.log(`[cleanup] removed ${removedBaks} stale .bak file(s) (>30 days)`);
  } catch (e) {
    console.error("[cleanup .bak] error:", (e as Error)?.message);
  }
  // Crash-orphaned atomic-write siblings (F-4.94): named so a recurring orphan
  // points at the store whose write keeps dying.
  const orphanTmp = await cleanupOrphanTmp(DATA_DIR);
  if (orphanTmp.length) console.log(`[cleanup] removed ${orphanTmp.length} orphan tmp file(s) (>1h): ${orphanTmp.join(", ")}`);
  // Daily store safety copies (boot + 24h beat): registry + the history
  // stores nothing else can rebuild; see backupStores's doc.
  const backed = await backupStores(DATA_DIR);
  if (backed.length) console.log(`[backup] daily store copies written: ${backed.join(", ")}`);
})();

setInterval(() => {
  backupStores(DATA_DIR).catch(e => softFail("backupStores", e));
}, 24 * 3600 * 1000);

// Background loop that probes GitHub for new releases of devlog + vuln
// once an hour. Disabled if DEVLOG_VERSION_CHECK_DISABLED=1.
startVersionCheckLoop();

// Periodic descendant snapshot: tracks bg processes + detects orphans
// Adaptive process-tree poll (4.3): the PowerShell+WMI snapshot is expensive, so
// instead of a fixed 10s beat we back off toward 60s when the machine is idle
// (no tracked descendants and nothing changed) and snap back to fast the moment
// there's work — a change or any tracked process. Keeps the background cost near
// zero on an idle machine while staying responsive during an active session.
const DESCENDANT_POLL_MIN_MS = 10000;
const DESCENDANT_POLL_MAX_MS = 60000;
let descendantPollDelay = DESCENDANT_POLL_MIN_MS;
let descendantPollBusy = false;
async function pollDescendants() {
  if (!descendantPollBusy) {
    descendantPollBusy = true;
    try {
      let count = 0; let changed = false;
      const state = await gatherProcessState((await loadData()).descendants.length > 0); // off the lock — see its doc
      await withData(async (data) => {
        const before = data.descendants.length;
        applyDescendants(data, state);
        count = data.descendants.length;
        changed = before !== count || data.descendants.some(d => d.orphaned);
      }, { touches: ["meta"] });
      if (changed) broadcast("processes", { count });
      descendantPollDelay = (changed || count > 0)
        ? DESCENDANT_POLL_MIN_MS
        : Math.min(descendantPollDelay * 2, DESCENDANT_POLL_MAX_MS);
    } catch (e) { softFail("descendantPoll", e); }
    finally { descendantPollBusy = false; }
  }
  setTimeout(pollDescendants, descendantPollDelay);
}
setTimeout(pollDescendants, DESCENDANT_POLL_MIN_MS);

// Periodic retention pruning: hot 7d full, warm 7-30d metadata, cold 30+d gone.
// Events within a release window are protected (full content kept).
const RETENTION_POLL_MS = 6 * 60 * 60 * 1000; // 6h
async function runRetention(reason: string) {
  try {
    let before = 0; let after = 0;
    const r = await withData(async (data) => {
      before = (data.events || []).length;
      reportLostEvents(data);
      const res = pruneEvents(data);
      // Archive-before-delete, now archive-before-strip too: the store must not
      // persist a removal OR a content strip until the archive holds the full
      // rows. On a failed archive write, put everything back — it ages right
      // past the cutoffs again, so the next cycle (6h) retries.
      const toArchive = rowsToArchive(res);
      if (toArchive.length && !(await archiveEvents(toArchive))) {
        restorePrune(data, res);
        res.removed = 0;
        res.warmed = 0;
      } else {
        markWarmArchived(data, res.warmedEvents);
      }
      after = data.events.length;
      return res;
    });
    if (r && (r.warmed || r.removed)) {
      broadcast("retention", { warmed: r.warmed, removed: r.removed, protected: r.protected });
      console.log(`[retention ${reason}] events ${before}→${after} (warmed=${r.warmed} removed=${r.removed} protected=${r.protected})`);
    }
  } catch (e) {
    console.error("[retention] error:", (e as Error)?.message);
  }
}
runRetention("startup");
setInterval(() => runRetention("interval"), RETENTION_POLL_MS);

// Periodic project sweep — every 5 minutes, walk all known projects and let
// `checkAndRescanIfStale` decide whether to rescan (manifest mtime > lastScan)
// or revuln (>24h since last vuln scan). Catches changes made outside the
// Claude Code session (manual `npm install`, IDE edits, etc.).
const PROJECT_SWEEP_MS = 5 * 60 * 1000;
let sweepBusy = false;
async function sweepProjects(reason: string) {
  if (sweepBusy) return;
  sweepBusy = true;
  try {
    const data = await loadData();
    await healStore(data).catch(e => softFail("healStore", e));
    // Collect the per-project checks and await them as a batch so `sweepBusy`
    // stays held until every stale-check resolves — otherwise the `finally`
    // below clears it while checks are still running (R3 P3 #5). They still run
    // concurrently; we only gate the release on all of them settling.
    const checks: Promise<void>[] = [];
    for (const [name, p] of Object.entries(data.projects)) {
      if (!p.path || !existsSync(p.path)) continue;
      checks.push(checkAndRescanIfStale(name));
    }
    await Promise.all(checks);
    if (checks.length > 0) console.log(`[sweep ${reason}] checked ${checks.length} projects`);
  } catch (e) {
    console.error("[sweep] error:", (e as Error)?.message);
  } finally {
    sweepBusy = false;
  }
}
sweepProjects("startup");
setInterval(() => sweepProjects("interval"), PROJECT_SWEEP_MS);

// fs.watch on each project root — fires when files appear/change/disappear,
// even if the change came from outside Claude Code (manual npm install, IDE
// save, git pull). We only react when the touched filename is a known
// manifest; everything else we ignore to keep noise low. The watcher map
// is rebuilt opportunistically every sweep so newly-added projects get
// covered without a server restart.
const projectWatchers = new Map<string, ReturnType<typeof watch>>();

// `dirPath` is the directory being watched, `projectPath` the project a hit
// belongs to: fs.watch is non-recursive, so a nested layout (src-tauri/,
// backend/…) needs its OWN watcher while still rescanning the project (#861).
function watchProject(name: string, projectPath: string, dirPath: string = projectPath) {
  if (projectWatchers.has(dirPath)) return;
  try {
    const w = watch(dirPath, { recursive: false }, (_event, filename) => {
      if (!filename) return;
      const base = filename.toString().split(/[\\/]/).pop() || "";
      if (!isFreshnessHit(projectPath, dirPath, base)) return;
      scheduleRescan(projectPath, name);
    });
    w.on("error", () => {
      // Path went away — drop the watcher; sweep will re-add if it returns.
      projectWatchers.delete(dirPath);
      try { w.close(); } catch { /* watcher already dead/closing — nothing to release */ }
    });
    projectWatchers.set(dirPath, w);
  } catch (e) {
    // Watch can fail on missing paths or permission issues — the project just
    // loses live manifest watching, but that death should be visible in debug
    // mode instead of the watcher silently never existing.
    softFail(`watchProject(${dirPath})`, e);
  }
}

// Close + forget our fs.watch handles for a directory AND every project folder
// nested inside it. Required before renaming/moving a directory on Windows,
// where an open watcher handle locks it — and a watcher on a CHILD folder locks
// the parent too, so releasing only the root is not enough (a nested project
// like `<repo>/doc` would still block the parent rename). refreshWatchers()
// re-adds watchers for current project paths afterward.
function releaseWatchersUnder(rootPath: string) {
  for (const wp of [...projectWatchers.keys()]) {
    if (pathsEqual(wp, rootPath) || isPathInside(rootPath, wp)) {
      const w = projectWatchers.get(wp);
      if (w) { try { w.close(); } catch { /* watcher already dead/closing — nothing to release */ } }
      projectWatchers.delete(wp);
    }
  }
}

async function refreshWatchers() {
  try {
    const data = await loadData();
    const live = new Set<string>();
    for (const [name, p] of Object.entries(data.projects)) {
      if (!p.path || !existsSync(p.path)) continue;
      // Root + existing nested layout dirs + CI workflows; `live` must list every
      // watched dir or the prune below would drop the nested ones each sweep.
      for (const dir of watchedDirs(p.path, p.manifestStamps)) {
        if (!existsSync(dir)) continue;
        live.add(dir);
        watchProject(name, p.path, dir);
      }
    }
    // Drop watchers for projects that disappeared
    for (const [path, w] of projectWatchers) {
      if (!live.has(path)) {
        try { w.close(); } catch { /* watcher already dead/closing — nothing to release */ }
        projectWatchers.delete(path);
      }
    }
  } catch (e) { softFail("refreshWatchers", e); }
}
refreshWatchers();
setInterval(refreshWatchers, PROJECT_SWEEP_MS);
