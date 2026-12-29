// Injection routes, extracted from server.ts (plan review-round-2 task 3.1). This
// group owns context injection + its history + config: run an inject, preview it
// without logging, list/delete history entries, and read/write the global +
// per-project config. Unlike routes-processes/changes, two collaborators stay in
// server.ts — the big doInject() orchestrator and the shared MAX_INJECTIONS_LOG
// cap — so they're injected via `deps` (the routes-static pattern) rather than
// moved. Everything else is a direct import. Spread into server.ts's routeDefs.

import { loadData, withData, DEFAULT_INJECTION_CONFIG } from "./data";
import { broadcast } from "./broadcast";
import { resolveProjectFor } from "./project-resolve";
import { getEffectiveConfig, buildContext } from "./inject";
import { ENFORCE_MARKER } from "./standards";
import { appendRuleTelemetry } from "./rule-telemetry";
import { announceStanding } from "./standing-orders";
import { refreshToolchainNews } from "./toolchain-news";
import { softFail } from "./soft-fail";
import { obj } from "./validators";
import { join } from "node:path";
import { mkdir, writeFile, rm } from "node:fs/promises";
import type { InjectionConfig } from "./types";

type ApiReq = Bun.BunRequest;

// The subset of an inject request body the routes forward to doInject. Loose by
// design (hooks send varied shapes); doInject does the real validation.
type InjectBody = Record<string, unknown>;

/** The hooks read enforcement from `.devlog/standards-off`, never from here. */
async function syncStandardsMarker(projPath: string, enforce: boolean): Promise<void> {
  const marker = join(projPath, ".devlog", ENFORCE_MARKER);
  try {
    if (enforce) { await rm(marker, { force: true }); return; }
    await mkdir(join(projPath, ".devlog"), { recursive: true });
    await writeFile(marker, `disabled ${new Date().toISOString()}\n`, "utf-8");
  } catch (e) {
    console.error("[/api/injection/config standards-marker] error:", e instanceof Error ? e.message : e);
  }
}

export interface InjectRouteDeps {
  // The injection orchestrator (scan → resolve → build → log). Stays in server.ts
  // because it wires many server-local scan/migrate helpers; forwarded here.
  doInject: (body: InjectBody) => Promise<Response>;
  MAX_INJECTIONS_LOG: number;
}

/** Before a session opens: is there a newer Rust/Bun than the last one known?
 *  Bounded (toolchain-news.ts), and no lookup at all when the project opted out. */
async function learnToolchainNews(body: InjectBody): Promise<void> {
  if (body.hook_event_name !== "SessionStart" || body.entrypoint === "sdk-cli") return;
  try {
    const data = await loadData();
    const { name } = resolveProjectFor(data, String(body.project_dir || body.cwd || ""));
    if (getEffectiveConfig(data, name).toolchainNews) await refreshToolchainNews(data.projects[name]);
  } catch (e) { softFail("learnToolchainNews", e); }
}

/** Build the injection route group. Spread into server.ts's routeDefs. */
export function makeInjectRoutes({ doInject, MAX_INJECTIONS_LOG }: InjectRouteDeps): Record<string, unknown> {
  return {
    "/api/inject": {
      async GET(req: ApiReq) {
        const url = new URL(req.url);
        return doInject({
          cwd: url.searchParams.get("cwd") || "",
          session_id: url.searchParams.get("session_id") || "",
          hook_event_name: url.searchParams.get("type") || "SessionStart",
          prompt: url.searchParams.get("prompt") || "",
          // Per-request primer signal: a plugin's inject hook sends ?plugin=1,
          // a manual/dev project's hook does not. Decides the primer independent
          // of which session started the shared server.
          plugin: url.searchParams.get("plugin") === "1",
          // The sending hook's own repo root (#600) — headers carry raw Windows
          // paths without URL-encoding gymnastics.
          hook_root: req.headers.get("x-devlog-hook-root") || "",
          // The session's project dir (CLAUDE_PROJECT_DIR) — attribution anchor
          // that survives shell-cwd drift; doInject prefers it over cwd.
          project_dir: req.headers.get("x-devlog-project-dir") || "",
        });
      },
      async POST(req: ApiReq) {
        const url = new URL(req.url);
        let body: InjectBody = {};
        try { body = obj(await req.json()); } catch { /* missing/invalid JSON body → treat as empty */ }
        body.plugin = url.searchParams.get("plugin") === "1";
        body.hook_root = req.headers.get("x-devlog-hook-root") || "";
        body.project_dir = req.headers.get("x-devlog-project-dir") || "";
        body.entrypoint = req.headers.get("x-devlog-entrypoint") || "";
        await learnToolchainNews(body);
        return doInject(body);
      },
    },

    // Preview injection without logging (for dashboard)
    "/api/inject/preview": {
      async GET(req: ApiReq) {
        const url = new URL(req.url);
        const cwd = url.searchParams.get("cwd") || "";
        const data = await loadData();
        const project = url.searchParams.get("project") || resolveProjectFor(data, cwd).name;
        if (!data.projects[project]) return Response.json({ content: "", chars: 0, enabled: false });
        const config = getEffectiveConfig(data, project);
        const previewType = url.searchParams.get("type") || "SessionStart";
        const userPrompt = url.searchParams.get("prompt") || "";
        const content = buildContext(data, project, previewType, { userPrompt });
        return Response.json({ content, chars: content.length, config });
      },
    },

    // List injection history
    "/api/injections": {
      async GET(req: ApiReq) {
        const url = new URL(req.url);
        const project = url.searchParams.get("project");
        const asked = Number(url.searchParams.get("limit") || "50");
        if (!Number.isInteger(asked) || asked < 1) return Response.json({ error: "limit must be a positive whole number" }, { status: 400 });
        const limit = Math.min(asked, MAX_INJECTIONS_LOG);
        const data = await loadData();
        let items = data.injections;
        if (project) items = items.filter(i => i.project === project);
        items = items.slice(-limit).reverse();
        return Response.json({ items, total: data.injections.length });
      },
    },

    // Delete one injection from history
    "/api/injection/:id": {
      async DELETE(req: ApiReq) {
        return await withData(async (data) => {
          const before = data.injections.length;
          data.injections = data.injections.filter(i => i.id !== req.params.id);
          if (data.injections.length < before) {
            broadcast("inject", {});
            return Response.json({ ok: true });
          }
          return Response.json({ error: "Not found" }, { status: 404 });
        });
      },
    },

    // Injection config (global and per-project toggles)
    "/api/injection/config": {
      async GET(req: ApiReq) {
        const url = new URL(req.url);
        const project = url.searchParams.get("project");
        const data = await loadData();
        if (project) {
          return Response.json({
            project,
            effective: getEffectiveConfig(data, project),
            override: data.projectInjectionConfigs[project] || {},
          });
        }
        // The dashboard renders a toggle per key and reads a missing key as OFF,
        // so the global tab is served the RESOLVED config (defaults + deltas),
        // not the sparse stored one (#810). `globalOverrides` exposes what the
        // user actually pinned, for callers that need to tell them apart.
        return Response.json({
          global: { ...DEFAULT_INJECTION_CONFIG, ...data.injectionConfig },
          globalOverrides: data.injectionConfig,
          overrides: data.projectInjectionConfigs,
        });
      },
      async POST(req: ApiReq) {
        try {
          const body = await req.json() as { project?: string; config?: Partial<InjectionConfig> };
          return await withData(async (data) => {
            const project = body.project;
            const patch = body.config || {};
            const allowed: (keyof InjectionConfig)[] = ["sessionStart", "userPromptSubmit", "preToolUseRead", "outdatedLibs", "describeNudge", "toolchainNews", "upcomingItems", "claudeMd", "contextMd", "standardsEnforce"];
            const clean: Partial<InjectionConfig> = {};
            // "false" is a true string: a value that is no boolean is refused, not guessed.
            if (allowed.some(k => k in patch && typeof patch[k] !== "boolean")) return Response.json({ error: "Invalid" }, { status: 400 });
            for (const k of allowed) if (k in patch) Object.assign(clean, { [k]: patch[k] });
            const mail = patch.mailAlert as unknown;
            if (mail === "now" || mail === "prompt" || mail === "off") clean.mailAlert = mail;
            // null = this project follows the global choice again.
            else if (mail === null && project) delete data.projectInjectionConfigs[project]?.mailAlert;
            else if (mail !== undefined) return Response.json({ error: "Invalid" }, { status: 400 });

            // "do" lets another project's report change this one's code, so it is
            // chosen project by project, never for all of them at once.
            const action = patch.mailAction as unknown;
            if (action === "ask" || action === "check" || (action === "do" && project)) {
              clean.mailAction = action;
              clean.mailActionAt = new Date().toISOString();
            } else if (action === null && project) {
              delete data.projectInjectionConfigs[project]?.mailAction;
              delete data.projectInjectionConfigs[project]?.mailActionAt;
            } else if (action !== undefined) return Response.json({ error: "Invalid" }, { status: 400 });
            const out = patch.mailSend as unknown;
            if (out === "usual" || out === "ask" || out === "send") clean.mailSend = out;
            else if (out === null && project) delete data.projectInjectionConfigs[project]?.mailSend;
            else if (out !== undefined) return Response.json({ error: "Invalid" }, { status: 400 });
            if (action !== undefined || out !== undefined) announceStanding(project ? [project] : Object.keys(data.projects));

            if (project) {
              const existing = data.projectInjectionConfigs[project] || {};
              data.projectInjectionConfigs[project] = { ...existing, ...clean };
            } else {
              data.injectionConfig = { ...data.injectionConfig, ...clean };
            }

            // Standards enforcement is read by the Stop/PreToolUse hooks from a
            // local `.devlog/standards-off` marker (no server call on the write
            // hot-path). Keep that marker in sync with the per-project flag here.
            if (project && "standardsEnforce" in clean) {
              const projPath = data.projects[project]?.path;
              if (projPath) {
                await syncStandardsMarker(projPath, clean.standardsEnforce !== false);
                // Rule telemetry (#787): a project-wide exemption toggle is a
                // gate decision too — in-process append (same single writer).
                await appendRuleTelemetry([{
                  gate: "lifecycle", action: "exempt", rule: ENFORCE_MARKER, project,
                  detail: clean.standardsEnforce === false ? "disabled" : "enabled",
                }]);
              }
            }
            broadcast("inject", { config: true });
            return Response.json({ ok: true });
          });
        } catch {
          return Response.json({ error: "Invalid" }, { status: 400 });
        }
      },
      async DELETE(req: ApiReq) {
        const url = new URL(req.url);
        const project = url.searchParams.get("project");
        if (!project) return Response.json({ error: "project required" }, { status: 400 });
        return await withData(async (data) => {
          if (data.projectInjectionConfigs[project]) {
            delete data.projectInjectionConfigs[project];
            // Back to the default: the marker the hooks read must follow, or the
            // dashboard says «on» while enforcement stays off.
            const path = data.projects[project]?.path;
            if (path) await syncStandardsMarker(path, getEffectiveConfig(data, project).standardsEnforce !== false);
            broadcast("inject", { config: true });
          }
          return Response.json({ ok: true });
        });
      },
    },
  };
}
