// Scan / vuln routes, extracted from server.ts (plan review-round-2 task 3.1). The
// "scan a project" domain: run an on-demand vuln scan, a smart staleness check,
// and a full manual rescan (rescan → stack-md → status export → vuln). Everything
// is a shared import except checkAndRescanIfStale, which stays server-local (it's
// also driven by the periodic sweep), so it's injected via deps. Spread into
// server.ts's routeDefs.

import { existsSync } from "node:fs";
import { DATA_DIR, loadData, withData, normalizeTagContent, assignNum, openSecurity } from "./data";
import { runVulnScan } from "./vuln-scan";
import { scanFreshProfile, applyPreservedScan } from "./scanner";
import { generateStackMd, exportStatusMd } from "./export";
import { broadcast } from "./broadcast";
import { softFail } from "./soft-fail";
import { resolveProjectFor } from "./project-resolve";
import { ecoMap } from "./eco-map";
import { adviseLibraries, parseLibNames, installCmd, defaultEcoFor } from "./lib-advisor";
import { REGISTRY_CHECK_DISABLED, VULN_CHECK_DISABLED } from "./check-flags";
import { enumerateDepTree } from "./lockfile-tree";
import { resolveCacheDir } from "./release-notes-cache";
import { markAsked, parseUpgradeArg, pendingUpgrades, prepareUpgrade, wasAsked } from "./upgrade-notes";
import { coversLatest, prepareToolchain, toolchainLabel, toolchainName } from "./toolchain-notes";
import { markReviewed, reviewedVersion } from "./toolchain-news";
import type { ProjectProfile } from "./types";

type ApiReq = Bun.BunRequest;

export interface ScanRouteDeps {
  // Manifest-mtime staleness check → schedules a debounced rescan. Server-local
  // (shared with the periodic sweep), so forwarded here.
  checkAndRescanIfStale: (name: string) => Promise<void>;
}

/** Build the scan/vuln route group. Spread into server.ts's routeDefs. */
export function makeScanRoutes({ checkAndRescanIfStale }: ScanRouteDeps): Record<string, unknown> {
  return {
    "/api/vuln/:project": {
      async GET(req: ApiReq) {
        try {
          const name = req.params.project;
          const data = await loadData();
          if (!data.projects[name]) return Response.json({ error: "Not found" }, { status: 404 });
          const result = await runVulnScan(name);
          return Response.json({ project: name, ...result });
        } catch { return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Smart staleness check — fire-and-forget, broadcasts via WS when done
    "/api/check-stale/:project": {
      async POST(req: ApiReq) {
        const name = req.params.project;
        checkAndRescanIfStale(name);
        return Response.json({ ok: true });
      },
    },

    // Library-version advisor (`-(ask:lib)`): the exact version to install —
    // newest stable ≥7 days old that OSV certifies clean. Read-only, touches no
    // tags/profile. Default ecosystem comes from the cwd's project language; an
    // explicit `npm:`/`pypi:`/`crates:`/`go:`/`nuget:` prefix on a name overrides it, so the
    // advisor works even from an unregistered cwd when every name is prefixed.
    "/api/lib-advice": {
      async GET(req: ApiReq) {
        try {
          const url = new URL(req.url);
          const raw = (url.searchParams.get("names") || "").replace(/,/g, " ");
          const requests = parseLibNames(raw);
          if (!requests.length) return Response.json({ error: "names required" }, { status: 400 });
          const cwd = url.searchParams.get("cwd") || "";
          const data = await loadData();
          const { name: project } = resolveProjectFor(data, cwd);
          const defaultEco = defaultEcoFor(data.projects[project], ecoMap);
          // Same kill switches as the scan/audit routes (audit 2026-08-18): the
          // advisor is the one outbound path the flags used to miss.
          // A project that already has a library of that name means the library.
          const own = new Set((data.projects[project]?.libraries || []).map(l => l.name));
          const flags = { registryDisabled: REGISTRY_CHECK_DISABLED, osvDisabled: VULN_CHECK_DISABLED, language: (n: string) => own.has(n) ? null : toolchainLabel(n) };
          const items = (await adviseLibraries(defaultEco, requests, flags)).map(it =>
            it.suggest ? { ...it, installCmd: installCmd(it.eco, it.name, it.suggest) } : it);
          return Response.json({ project, items, ...(REGISTRY_CHECK_DISABLED ? { disabled: "registry" } : {}) });
        } catch { return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Release notes between the installed version and the newest (`-(ask:upgrade)`).
    // Keeps the notes in the shared cache; long ones are also written to
    // .devlog/upgrades/ inside the asking project. Logic: upgrade-notes.ts.
    "/api/upgrade-notes": {
      async GET(req: ApiReq) {
        try {
          const url = new URL(req.url);
          const arg = parseUpgradeArg(url.searchParams.get("name") || "");
          if (!arg.name) return Response.json({ error: "name required" }, { status: 400 });
          const data = await loadData();
          const { name: project } = resolveProjectFor(data, url.searchParams.get("cwd") || "");
          const proj = data.projects[project];
          const libraries = (proj?.libraries || [])
            .map(l => ({ name: l.name, version: l.version, eco: l.eco || ecoMap[proj.language] || "" }))
            .filter(l => !arg.eco || l.eco === arg.eco);
          // `rust` / `bun` is the language itself, unless a library here has that name.
          const tool = arg.eco || libraries.some(l => l.name === arg.name) ? null : toolchainName(arg.name);
          if (tool) {
            const a = await prepareToolchain({
              projectPath: proj?.path || "", profile: proj, name: tool, target: arg.target,
              cacheRoot: resolveCacheDir(DATA_DIR), reviewed: project ? reviewedVersion(project, tool) : undefined,
            }, { registryDisabled: REGISTRY_CHECK_DISABLED });
            if (project && a.latest && coversLatest(a)) await markReviewed(project, tool, a.latest);
            return Response.json({ project, ...a });
          }
          const answer = await prepareUpgrade({
            projectPath: proj?.path || "", libraries, name: arg.name, target: arg.target,
            tree: proj?.path ? await enumerateDepTree(proj.path) : [], cacheRoot: resolveCacheDir(DATA_DIR),
          }, { registryDisabled: REGISTRY_CHECK_DISABLED, osvDisabled: VULN_CHECK_DISABLED });
          if (project) markAsked(project, answer.eco, answer.name);
          return Response.json({ project, ...answer });
        } catch (e) { softFail("upgrade-notes", e); return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Which of the raises a tool call would make were never asked about — the
    // upgrade reminder in pre-standards.js. Reads local data only: no network.
    "/api/upgrade-reminder": {
      async POST(req: ApiReq) {
        try {
          const body = (await req.json().catch(() => null)) as { cwd?: unknown; raises?: unknown; all?: unknown } | null;
          const data = await loadData();
          const { name: project } = resolveProjectFor(data, typeof body?.cwd === "string" ? body.cwd : "");
          const proj = data.projects[project];
          if (!proj) return Response.json({ pending: [], all: [] });
          const libraries = (proj.libraries || []).map(l => ({ name: l.name, version: l.version, eco: l.eco || ecoMap[proj.language] || "" }));
          const raises = (Array.isArray(body?.raises) ? body.raises : []).slice(0, 50)
            .map((r: { eco?: unknown; name?: unknown; to?: unknown }) => ({ eco: String(r?.eco ?? ""), name: String(r?.name ?? ""), to: String(r?.to ?? "") }));
          const pending = raises.length ? pendingUpgrades(project, raises, libraries, proj.path ? await enumerateDepTree(proj.path) : []) : [];
          // "Everything" is settled once any library of that kind was asked about.
          const all = (Array.isArray(body?.all) ? body.all.map(String) : []).flatMap(eco => {
            const names = [...new Set(libraries.filter(l => l.eco === eco).map(l => l.name))];
            return !names.length || names.some(n => wasAsked(project, eco, n)) ? [] : [{ eco, names: names.slice(0, 8) }];
          });
          return Response.json({ pending, all });
        } catch (e) { softFail("upgrade-reminder", e); return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Conscious override of a KNOWN-vulnerable pinned install (#630). The gate
    // blocked `bun add lodash@4.17.20` naming its vulns; the verbatim re-issue
    // passed — this records the accepted risk as an open `security` tag at that
    // very moment, instead of leaving a scan-sweep-sized blind window. Tag text
    // arrives in the scanner's own format, so the sweep's later claim dedupes
    // against it and the upgrade auto-close retires it like any scan tag.
    "/api/install-override": {
      async POST(req: ApiReq) {
        try {
          const body = (await req.json().catch(() => null)) as { cwd?: unknown; pins?: unknown } | null;
          const cwd = String(body?.cwd || "");
          const pins = Array.isArray(body?.pins) ? (body.pins as Array<{ text?: unknown }>) : [];
          if (!pins.length) return Response.json({ error: "pins required" }, { status: 400 });
          const snapshot = await loadData();
          const { name: project } = resolveProjectFor(snapshot, cwd);
          // Unknown cwd: nothing to attach the tag to — fail-open, the scan
          // backstop owns the project once it gets registered.
          if (!snapshot.projects[project]) return Response.json({ ok: false, reason: "unknown-project" });
          let created = 0;
          await withData(async (data) => {
            // OPEN claims only (#743): a pin identical to a fixed-and-CLOSED
            // security tag is a reintroduced risk, not an echo — it must mint
            // a fresh open tag (order-aware openSecurity keeps it open even
            // though an old fix shares its text).
            const existing = new Set(
              openSecurity(data.tags.filter(t => t.project === project)).map(t => normalizeTagContent(t.content)),
            );
            const now = new Date().toISOString();
            for (const p of pins.slice(0, 8)) {
              const text = String(p?.text || "").slice(0, 100).trim();
              if (!text) continue;
              const norm = normalizeTagContent(text);
              if (existing.has(norm)) continue;
              data.tags.push({ id: crypto.randomUUID(), project, tag: "security", content: text, timestamp: now, num: assignNum(data, project) });
              existing.add(norm);
              created++;
            }
          });
          if (created) broadcast("tags", { project });
          return Response.json({ ok: true, project, created });
        } catch { return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Manual rescan
    "/api/scan/:project": {
      async POST(req: ApiReq) {
        try {
          const name = req.params.project;
          // Phase 1 (no lock): resolve the path from a snapshot and do the full
          // disk walk off the mutation lock — rescanPreserve inside withData
          // froze every writer for the whole scan on each manual rescan (R9 F1).
          // Only the cheap merge runs under the lock, same as /api/hook.
          const snapshot = await loadData();
          const path0 = snapshot.projects[name]?.path || "";
          // #1063: a folder that is not reachable right now (unplugged drive,
          // network share, deleted) must not be scanned — the empty result
          // would replace the real profile. Say so; the profile stays intact.
          if (path0 && !existsSync(path0)) {
            return Response.json({ error: "project folder is not accessible", path: path0 }, { status: 409 });
          }
          let fresh: ProjectProfile | null = null;
          if (path0) {
            try { fresh = await scanFreshProfile(path0); } catch (e) { softFail("scan.scanFreshProfile", e); }
          }
          let projectPath = "";
          let scanned: ProjectProfile | null = null;
          await withData(async (data) => {
            const existing = data.projects[name];
            // Guard the rare concurrent path change between the two phases —
            // a scan of the old folder must not be merged into the new one.
            if (existing?.path && fresh && existing.path === path0) {
              applyPreservedScan(data, name, fresh);
              projectPath = existing.path;
              scanned = data.projects[name];
              broadcast("scan", { project: name });
            }
          });
          if (!projectPath) return Response.json({ error: "Not found" }, { status: 404 });
          // Deep analysis off the lock too; generate-once makes this a no-op
          // when DEVLOG_STACK.md already exists.
          if (scanned) generateStackMd(projectPath, scanned).catch(e => softFail("generateStackMd", e));
          // exportStatusMd reads via loadData internally — runs after lock release.
          try { const data = await loadData(); await exportStatusMd(projectPath, data, name); } catch (e) { softFail("exportStatusMd", e); }
          runVulnScan(name).catch(e => softFail("runVulnScan", e));
          return Response.json({ ok: true, project: scanned });
        } catch { return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },
  };
}
