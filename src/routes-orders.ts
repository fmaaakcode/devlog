// The page's side of standing orders (standing-orders.ts): ⚙ → Messages lists what
// the user ordered for one project, and adds, pauses or removes. Spread by
// routes-inbox.ts. The mode (`mailAction`) is a setting: routes-inject.ts.

import { broadcast } from "./broadcast";
import { loadData, withData } from "./data";
import { currentLang } from "./i18n";
import { profileById } from "./inbox";
import { addOrder, affectedBy, announceStanding, changeOrder, ordersOf } from "./standing-orders";
import type { DevLogData } from "./types";
import { obj, str } from "./validators";

type ApiReq = Bun.BunRequest;
const bad = (error: string, status = 400) => Response.json({ error }, { status });
const listed = (data: DevLogData, project: string) => ordersOf(data, project).map(o => ({
  num: o.num, on: o.on, from: o.from ? profileById(data, o.from.id)?.[0] || o.from.name : "", text: o.text, at: o.at, off: !!o.off,
}));

async function change(req: ApiReq, run: (data: DevLogData, project: string, body: Record<string, unknown>) => { on: string } | Response): Promise<Response> {
  let body: Record<string, unknown>;
  try { body = obj(await req.json()); } catch { return bad("Invalid"); }
  const project = (req.params as { project: string }).project;
  return await withData(data => {
    if (!data.projects[project]) return bad("Not found", 404);
    const r = run(data, project, body);
    if (r instanceof Response) return r;
    announceStanding(affectedBy(data, project, r.on));
    broadcast("project", { project });
    return Response.json({ ok: true, orders: listed(data, project) });
  }, { touches: ["projects", "meta"] });
}

export function makeOrderRoutes(): Record<string, unknown> {
  return {
    "/api/orders/:project": {
      async GET(req: ApiReq) {
        const data = await loadData();
        const { project } = req.params as { project: string };
        return data.projects[project] ? Response.json({ project, orders: listed(data, project) }) : bad("Not found", 404);
      },
      POST: (req: ApiReq) => change(req, (data, project, body) => {
        const r = addOrder(data, project, str(body.on), str(body.from), str(body.text));
        return r.ok ? { on: r.order.on } : bad(r.error);
      }),
    },
    "/api/orders/:project/:num": {
      POST: (req: ApiReq) => change(req, (data, project, body) => {
        const num = Number((req.params as { num: string }).num);
        const action = str(body.action);
        const on = ordersOf(data, project).find(o => o.num === num)?.on;
        if (action !== "pause" && action !== "resume" && action !== "remove") return bad("Invalid");
        if (!on || !changeOrder(data, project, num, action)) return bad(currentLang() === "ar" ? "لا تعليمة بهذا الرقم" : "No order with that number", 404);
        return { on };
      }),
    },
  };
}
