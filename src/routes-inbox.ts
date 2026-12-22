// HTTP surface of the inbox and the specialist role: `-(ask:inbox)` and the
// dashboard read the same view here, and the project page answers a report or
// changes the role. The logic lives in inbox.ts / project-role.ts; this file only
// resolves the project, persists and broadcasts. Spread by routes-projects.ts.

import { loadData, withData } from "./data";
import { broadcast } from "./broadcast";
import { exportStatusMd } from "./export";
import { acceptMessage, inboxView, markInboxSeen, rejectMessage } from "./inbox";
import { currentLang } from "./i18n";
import { parseRole, setRole } from "./project-role";
import { resolveProjectFor } from "./project-resolve";
import { obj, str } from "./validators";

type ApiReq = Bun.BunRequest;
const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);

export function makeInboxRoutes(): Record<string, unknown> {
  return {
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
        return Response.json({ project, ...view });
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
          broadcast("project", { project: req.params.name });
          return Response.json({ ok: true, role });
        }, { touches: ["projects"] });
      },
    },
  };
}
