// HTTP surface of the inbox and the specialist role: `-(ask:inbox)` and the
// dashboard read the same view here, and the project page answers a report or
// changes the role. The logic lives in inbox.ts / project-role.ts; this file only
// resolves the project, persists and broadcasts. Spread by routes-projects.ts.

import { loadData, withData } from "./data";
import { broadcast } from "./broadcast";
import { exportStatusMd } from "./export";
import { attributionCwd } from "./hooks";
import { isRealCwd } from "./path-utils";
import { claimWatch, holdsWatch, isWatched, recordWake, wakeText } from "./mail-wait";
import { releasePending, takeReleaseWake } from "./release-wake";
import { acceptMessage, inboxView, mailLog, markInboxSeen, rejectMessage } from "./inbox";
import { currentLang } from "./i18n";
import { announceRole, parseRole, setRole } from "./project-role";
import { resolveProjectFor } from "./project-resolve";
import { makeOrderRoutes } from "./routes-orders";
import { obj, str } from "./validators";

type ApiReq = Bun.BunRequest;
/** Short on purpose: how long a request can outlive a killed session. */
const HOLD_MS = 25_000;
const POLL_MS = 1_000;
const GRACE_MS = Number(process.env.DEVLOG_WAKE_GRACE_MS) || 20_000;
const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);

export function makeInboxRoutes(): Record<string, unknown> {
  return {
    ...makeOrderRoutes(),
    // `seen=1` (the Stop hook, serving the session) marks news read and answers
    // known. The dashboard never sends it: a person glancing at the page must not
    // hide a message from the session that has yet to read it.
    "/api/inbox": {
      async GET(req: ApiReq) {
        const url = new URL(req.url);
        const nameOf = (d: Parameters<typeof resolveProjectFor>[0]) =>
          url.searchParams.get("project") || resolveProjectFor(d, url.searchParams.get("cwd") || "").name;
        const data = await loadData();
        const project = nameOf(data);
        if (!data.projects[project]) return Response.json({ error: "Not found" }, { status: 404 });
        const view = await inboxView(data, project);
        if (url.searchParams.get("seen") === "1" && (view.incoming.some(m => m.kind === "fyi") || view.outgoing.some(m => m.isNew))) {
          await withData(d => markInboxSeen(d, project, view), { touches: ["meta"] });
          broadcast("inbox", { project });
        }
        return Response.json({ project, ...view, mail: mailLog(data, project) });
      },
    },

    // One hold of mail-wait.sh. 200 = wake with this text, 202 = ask again,
    // 204 = nothing to wait for (another setting and no release under way, or a
    // later reply took over). Carries mail (mail-wait.ts) and release outcomes
    // (release-wake.ts).
    "/api/inbox/wait": {
      async GET(req: ApiReq, server: Bun.Server<undefined>) {
        const q = new URL(req.url).searchParams;
        const session = q.get("session_id") || "", watch = q.get("watch") || "";
        const cwd = attributionCwd(req.headers.get("x-devlog-project-dir") || "", q.get("cwd") || "", isRealCwd);
        const project = resolveProjectFor(await loadData(), cwd).name;
        const over = new Response(null, { status: 204 });
        if (!session || !watch) return over;
        const again = q.get("again") === "1";
        const floor = claimWatch(session, watch, again);
        if (floor === null) return over;
        server.timeout(req, 0);   // the hold outlives Bun's 10s idle limit
        const settled = again ? 0 : Date.now() + GRACE_MS;
        for (const end = Date.now() + HOLD_MS; Date.now() < end && !req.signal.aborted; await Bun.sleep(POLL_MS)) {
          const data = await loadData();
          if (!data.projects[project] || !holdsWatch(session, watch)) return over;
          const outcome = takeReleaseWake(project, session);
          if (outcome) return new Response(outcome);
          if (!isWatched(data, project)) {
            // The reply that asked to ship is still being processed by the other
            // Stop hook when this one starts: give it a moment to register.
            if (Date.now() >= settled && !releasePending(project, session)) return over;
            continue;
          }
          if (!wakeText(data, project, session, floor)) continue;
          // Decided again under the lock: two sessions of one folder must not both wake.
          const text = await withData(d => {
            const t = req.signal.aborted ? "" : wakeText(d, project, session, floor);
            if (t) recordWake(d, project, session, t);
            return t;
          }, { touches: ["meta"] });
          if (text) { broadcast("inject", { project }); return new Response(text); }
        }
        return new Response(null, { status: 202 });
      },
    },

    "/api/inbox/:project/:num": {
      async POST(req: ApiReq) {
        let body: Record<string, unknown>;
        try { body = obj(await req.json()); } catch { return Response.json({ error: "Invalid" }, { status: 400 }); }
        const { project } = req.params as { project: string };
        const num = Number((req.params as { num: string }).num);
        const action = str(body.action);
        if (!Number.isInteger(num) || (action !== "accept" && action !== "reject")) return Response.json({ error: "Invalid" }, { status: 400 });
        return await withData(async (data) => {
          if (!data.projects[project]) return Response.json({ error: "Not found" }, { status: 404 });
          const r = action === "accept" ? acceptMessage(data, project, num, str(body.as)) : rejectMessage(data, project, num, str(body.reason));
          if ("error" in r) return Response.json({ error: L(r.en, r.ar) }, { status: r.error === "inbox-no-match" ? 404 : r.error === "inbox-answered" ? 409 : 400 });
          const path = data.projects[project].path;
          if (path && r.opened) await exportStatusMd(path, data, project);
          broadcast("tags", { project });
          return Response.json({ ok: true, num });
        }, { touches: ["tags", "meta"] });
      },
    },

    "/api/project/:name/role": {
      async POST(req: ApiReq) {
        let body: Record<string, unknown>;
        try { body = obj(await req.json()); } catch { return Response.json({ error: "Invalid" }, { status: 400 }); }
        const role = parseRole(str(body.kind) === "specialist" ? `specialist: ${str(body.desc)}` : str(body.kind));
        if (role === "invalid") return Response.json({ error: "Invalid" }, { status: 400 });
        return await withData(data => {
          if (!setRole(data, req.params.name as string, role)) return Response.json({ error: "Not found" }, { status: 404 });
          announceRole(req.params.name as string);
          broadcast("project", { project: req.params.name });
          return Response.json({ ok: true, role });
        }, { touches: ["projects"] });
      },
    },
  };
}
