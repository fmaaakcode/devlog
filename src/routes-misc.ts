// Misc / utility routes, extracted from server.ts (plan review-round-2 task 3.1).
// The small leftovers that don't belong to a bigger domain: the data snapshot,
// liveness + identity probes, dashboard feature flags, upstream-update info,
// single-event delete, the confirmed data wipe, the status.md export (one
// project + all), and the portable project bundle (export/import between
// machines). All shared imports, so makeMiscRoutes() takes no injected
// server state. Spread into server.ts's routeDefs.

import { loadData, withData, cleanupMissingProjects, DATA_DIR, PORT, PLUGIN_MODE } from "./data";
import { buildExportBundle, validateBundle, applyImportBundle, mergeArchiveBundle, type TransferBundle } from "./project-transfer";
import { backupStores } from "./maintenance";
import { clearArchive } from "./event-archive";
import { clearRuleTelemetry } from "./rule-telemetry";
import { broadcast } from "./broadcast";
import { appendAudit } from "./audit";
import { exportStatusMd } from "./export";
import { getCachedUpdates, checkAllToolUpdates } from "./version-check";
import { matureToolchain } from "./toolchain-latest";
import { machineCompilersNow } from "./cxx-toolchain";
import { softFail } from "./soft-fail";
import { makeNotifyRoutes } from "./routes-notify";
import { join } from "node:path";

type ApiReq = Bun.BunRequest;

/** Build the misc/utility route group. Spread into server.ts's routeDefs. */
export function makeMiscRoutes(): Record<string, unknown> {
  return {
    ...makeNotifyRoutes(),
    // cleanupMissingProjects mutates + may saveData, so run it under the lock
    // rather than on the bare shared cache from a GET handler (R3 P3 #2).
    "/api/data": { async GET() { const data = await withData(async (d) => { await cleanupMissingProjects(d); return d; }); return Response.json(data); } },

    // Lightweight liveness probe — does NOT serialize the ~5MB dataset like
    // /api/data does. Used by ensure-server.sh and any supervisor to answer
    // "is the port alive?" without CPU cost (R4 devops F3).
    "/api/ping": { GET() { return new Response("ok", { status: 200 }); } },

    // Identity probe for the data-dir single-writer lock (#435): answers "WHICH
    // daemon is this?" so acquireDaemonLock can tell a live holder from a stale
    // lock (freed port, pid reuse, foreign server). Localhost-only via guard().
    // `root` (#600): the tree this process serves — lets any probe distinguish a
    // working-tree daemon from a plugin-copy one without guessing from the pid.
    "/api/daemon-id": { GET() { return Response.json({ pid: process.pid, dataDir: DATA_DIR, port: PORT, root: join(import.meta.dir, "..") }); } },

    // Runtime feature flags for the dashboard. Native version scanning is always
    // available (no external server), so the scan button is always enabled.
    // `machineBun` is the Bun this daemon runs on — the header's runtime
    // dropdown shows it as "this machine", never as the project's runtime (#1090).
    "/api/config": {
      // `machineTools`: C/C++ compilers installed here (GCC/Clang/MSVC). Never
      // awaited: the first call starts the probe and answers without it; the
      // dashboard's periodic config re-check picks it up once settled.
      GET() {
        const machineTools = machineCompilersNow();
        return Response.json({ vulnEnabled: true, vulnConfigured: true, machineBun: Bun.version, ...(machineTools && { machineTools }) });
      },
    },

    // Upstream tool versions (DevLog + Vuln Watch). The dashboard polls this on
    // init to render an "update available" badge. Refreshed by the version-check
    // loop every hour. POST forces an immediate refresh.
    // Newest mature (≥7 days) release of a runtime tool, for the header's
    // runtime dropdown (#1256). Cached in registry.ts; unknown tool → nulls.
    "/api/toolchain-latest/:tool": {
      async GET(req: ApiReq) {
        return Response.json(await matureToolchain(req.params.tool));
      },
    },

    "/api/updates": {
      GET() {
        // pluginMode lets the dashboard show the right upgrade path: a plugin
        // install updates via `/plugin marketplace update`, not `git pull`.
        return Response.json({ ...getCachedUpdates(), pluginMode: PLUGIN_MODE });
      },
      async POST() {
        try {
          const fresh = await checkAllToolUpdates();
          return Response.json({ ...fresh, pluginMode: PLUGIN_MODE });
        } catch (e) {
          return Response.json({ error: e instanceof Error ? e.message : "check failed" }, { status: 500 });
        }
      },
    },

    // Delete event
    "/api/event/:id": {
      async DELETE(req: ApiReq) {
        return await withData(async (data) => {
          const before = data.events.length;
          data.events = data.events.filter(e => e.id !== req.params.id);
          if (data.events.length < before) { broadcast("hook", {}); return Response.json({ ok: true }); }
          return Response.json({ error: "Not found" }, { status: 404 });
        });
      },
    },

    // Clear all data
    "/api/data/clear": {
      async DELETE(req: ApiReq) {
        if (req.headers.get("X-Confirm") !== "yes") {
          return Response.json({ error: "Add X-Confirm: yes header" }, { status: 400 });
        }
        await appendAudit("data.clear", req);
        // #757 pattern sweep: the wipe was the last removal path with NO copy
        // behind it. Dated .bak twins (they age out with the existing backup
        // pruning) make a fat-fingered confirm survivable without defeating the
        // wipe — unlike project purge, which deliberately never archives.
        await backupStores(DATA_DIR, "pre-clear");
        // Mutate the shared object under the withData lock — a direct
        // saveData() here raced any in-flight handler holding the lock, which
        // then resumed and wrote its stale snapshot BACK over the wipe (the
        // client had already seen ok:true).
        await withData(async (data) => {
          data.projects = {}; data.events = []; data.tags = []; data.plans = [];
          data.worklog = []; data.injections = []; data.descendants = [];
          data.projectInjectionConfigs = {};
          data.injectionConfig = {};   // no deltas = every setting on its default (#810)
          data.rejections = []; data.migrations = {};
          data.prompts = [];   // the user's own words — the one meta.json field the wipe skipped (#1060)
          // Without this, a re-sent old tag batch after a full wipe is dropped
          // as "already-processed replay" — clear must actually mean zero.
          data.processedBatches = [];
        });
        // The stores outside meta/tags/events/plans/projects (#1060): every cold
        // archive month + the undo trail, and the rule-telemetry JSONL. Left
        // behind, a project re-registered under the same name inherited
        // pre-wipe history through file-story deep=1, /api/undone and retro.
        const archiveRows = await clearArchive();
        const telemetryCleared = await clearRuleTelemetry();
        broadcast("hook", {});   // the dashboard re-reads; a wiped store looked unchanged until reload
        return Response.json({ ok: true, archiveRows, telemetryCleared });
      },
    },

    // Portable project bundle — the project's ENTIRE recorded history (profile,
    // tags, plans, events, worklog, monthly archive) as one downloadable JSON.
    // GET so the dashboard offers it as a plain download link; the store is
    // per-machine, so this file is how a log follows its code to another
    // computer (git never carries it).
    "/api/project-export/:project": {
      async GET(req: ApiReq) {
        try {
          const data = await loadData();
          const name = req.params.project;
          const bundle = await buildExportBundle(data, name);
          if (!bundle) return Response.json({ error: "Not found" }, { status: 404 });
          const safe = name.replace(/[^\w.-]+/g, "_");
          const date = new Date().toISOString().slice(0, 10);
          return new Response(JSON.stringify(bundle), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="devlog-export-${safe}-${date}.json"`,
            },
          });
        } catch { return Response.json({ error: "Export failed" }, { status: 500 }); }
      },
    },

    // Merge a bundle exported on another machine into this store. Unknown
    // project registers as-is; an existing one merges: id-dedup (idempotent
    // re-import), #N renumbered past the local high-water mark, relatedTo
    // remapped, profile fill-empty. Store mutation runs under the withData
    // lock; the archive months merge in their own file-level pass after it.
    "/api/project-import": {
      async POST(req: ApiReq) {
        let raw: unknown;
        try { raw = await req.json(); } catch { return Response.json({ error: "Body is not valid JSON" }, { status: 400 }); }
        const invalid = validateBundle(raw);
        if (invalid) return Response.json({ error: invalid }, { status: 400 });
        const bundle = raw as TransferBundle;
        try {
          await appendAudit("project.import", req);
          await backupStores(DATA_DIR, "pre-import");
          const summary = await withData(async (data) => applyImportBundle(data, bundle));
          summary.archive = await mergeArchiveBundle(bundle.archive, bundle.project);
          broadcast("hook", {});
          return Response.json({ ok: true, ...summary });
        } catch (e) {
          return Response.json({ error: e instanceof Error ? e.message : "Import failed" }, { status: 500 });
        }
      },
    },

    // Export status (one project)
    "/api/export/:project": {
      async POST(req: ApiReq) {
        try {
          const data = await loadData();
          const name = req.params.project;
          const project = data.projects[name];
          if (!project?.path) return Response.json({ error: "Not found" }, { status: 404 });
          const out = await exportStatusMd(project.path, data, name); // pass the key (#F3 tail)
          // #1058: a missing folder is refused, not conjured; say so instead of
          // reading back a file that was never written.
          if (!out.written) return Response.json({ error: out.reason, detail: out.detail }, { status: out.reason === "folder-missing" ? 409 : out.reason === "nothing-to-export" ? 404 : 500 });
          const md = await Bun.file(join(project.path, ".devlog", "DEVLOG_STATUS.md")).text();
          return Response.json({ ok: true, path: join(project.path, ".devlog", "DEVLOG_STATUS.md"), content: md });
        } catch { return Response.json({ error: "Failed" }, { status: 500 }); }
      },
    },

    // Export all. `exported` lists only projects whose mirror files were
    // actually written; `skipped` names the rest with the reason (#1058 — the
    // old list counted a project as exported even when the write was swallowed).
    "/api/export-all": {
      async POST() {
        const data = await loadData();
        const results: string[] = [];
        const skipped: Array<{ name: string; reason: string }> = [];
        for (const [name, project] of Object.entries(data.projects)) {
          if (!project.path) continue;
          try {
            const out = await exportStatusMd(project.path, data, name);
            if (out.written) results.push(name); else skipped.push({ name, reason: out.reason || "unknown" });
          } catch (e) { softFail("exportStatusMd", e); skipped.push({ name, reason: "write-failed" }); }
        }
        return Response.json({ ok: true, exported: results, skipped });
      },
    },
  };
}
