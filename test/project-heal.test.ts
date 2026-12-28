// A project that moved or was renamed keeps its plans: the stored path of each
// plan follows the folder (external review of v3.95.0, point A4), and a folder's
// id is trusted over the path it happens to sit at.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";
import { healProjects, needsHealing, rehomePlans } from "../src/project-heal";
import { applyRelocation, readMarkerId, writeMarker } from "../src/project-identity";
import { resolveProjectFor } from "../src/project-resolve";
import { pathsEqual } from "../src/path-utils";
import type { DevLogData, PlanEntry, ProjectProfile } from "../src/types";

const PORT = 18937, BASE = `http://127.0.0.1:${PORT}`;
const ID_A = "11111111-1111-4111-8111-111111111111", ID_B = "22222222-2222-4222-8222-222222222222";
const root = mkdtempSync(join(tmpdir(), "devlog-heal-"));
let server: Subprocess;
beforeAll(async () => { mkdirSync(join(root, "data")); server = startServer(join(root, "data"), PORT); await waitForServer(BASE); });
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

const store = (projects: Record<string, Partial<ProjectProfile>>, plans: Array<[string, string]> = []): DevLogData => ({
  projects: Object.fromEntries(Object.entries(projects).map(([name, p]) => [name, { name, ...p }])),
  plans: plans.map(([project, file_path], i) => ({ id: String(i), project, title: `p${i}`, steps: [], file_path }) as unknown as PlanEntry),
  tags: [], events: [], worklog: [], descendants: [], projectInjectionConfigs: {},
}) as unknown as DevLogData;

const post = async (path: string, body: object) => fetch(`${BASE}${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const send = (cwd: string, tag: string, content: string) => post("/api/tags", { cwd, session_id: "s", entries: [{ tag, content }] });
const inject = (cwd: string) => fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
const plansOf = async (name: string) => (await asJson<DevLogData>(await fetch(`${BASE}/api/data`))).plans.filter(p => p.project === name);

describe("a plan follows its project (real server)", () => {
  test("rename from the dashboard: the next closure ticks the file in the new folder", async () => {
    const cwd = join(root, "before");
    mkdirSync(cwd);
    await inject(cwd);
    await send(cwd, "doc:plan", "Check\n- [ ] one\n- [ ] two");
    const res = await post("/api/project/before/rename", { newName: "after" });
    expect(res.status).toBe(200);
    const moved = join(root, "after");
    await send(moved, "done", "#1");
    const [plan, ...extra] = await plansOf("after");
    expect(extra).toEqual([]);
    expect(pathsEqual(plan.file_path, join(moved, ".devlog", "docs", "check.md"))).toBe(true);
    expect(readFileSync(plan.file_path, "utf8")).toBe("- [x] one\n- [ ] two");
    // Re-emitting it updates the same plan instead of registering a second one.
    await send(moved, "doc:plan", "Check\n- [x] one\n- [ ] two");
    expect((await plansOf("after")).map(p => p.steps.map(s => s.num))).toEqual([[1, 2]]);
  });

  test("folder moved by hand", async () => {
    const cwd = join(root, "here"), moved = join(root, "sub", "there");
    mkdirSync(cwd); mkdirSync(join(root, "sub"));
    await inject(cwd);
    await send(cwd, "doc:plan", "Check\n- [ ] one");
    // The daemon may hold a watcher on the folder for a moment (Windows).
    for (let i = 0; ; i++) { try { renameSync(cwd, moved); break; } catch (e) { if (i > 40) throw e; await Bun.sleep(100); } }
    await inject(moved);
    await send(moved, "done", "#1");
    expect(readFileSync(join(moved, ".devlog", "docs", "check.md"), "utf8")).toBe("- [x] one");
  });
});

test("data from before the fix is repaired when the daemon starts, with no user step", async () => {
  const data = join(root, "old-data"), app = join(root, "old-app"), file = join(app, ".devlog", "docs", "check.md");
  mkdirSync(data); mkdirSync(join(app, ".devlog", "docs"), { recursive: true });
  writeFileSync(file, "- [ ] one");
  const d = store({ app: { path: app, description: "", libraries: [], files: {}, directories: [], lastScan: new Date().toISOString() } }, [["app", "/gone/app/.devlog/docs/check.md"]]);
  writeFileSync(join(data, "projects.json"), JSON.stringify(d.projects));
  writeFileSync(join(data, "plans.json"), JSON.stringify(d.plans));
  writeFileSync(join(data, "tags.json"), "[]");
  const s = startServer(data, PORT + 1), base = `http://127.0.0.1:${PORT + 1}`;
  try {
    await waitForServer(base);
    let got: DevLogData | undefined;
    for (let i = 0; i < 50 && !got?.projects.app?.id; i++) { await Bun.sleep(100); got = await asJson<DevLogData>(await fetch(`${base}/api/data`)); }
    expect(got?.projects.app.id).toBe(readMarkerId(app) as string);
    expect(got?.plans[0].file_path).toBe(file);
    expect(readFileSync(file, "utf8")).toBe("- [ ] one");
  } finally { await stopServer(s); }
});

describe("rehomePlans", () => {
  const home = join("/new/app", ".devlog", "docs", "a.md");
  test("an old folder's path moves to the current one, whatever machine wrote it", () => {
    for (const old of ["/Users/mac/app/.devlog/docs/a.md", "C:\\old\\app\\.devlog\\docs\\a.md"]) {
      const d = store({ app: { path: "/new/app" } }, [["app", old]]);
      expect(rehomePlans(d, "app", p => p === home)).toEqual([{ project: "app", title: "p0", from: old, to: home }]);
      expect(d.plans[0].file_path).toBe(home);
      expect(needsHealing(d, p => p === home)).toBe(false);
    }
  });
  test("left alone: no such file here, a native plan, a path another plan holds", () => {
    const old = "/old/app/.devlog/docs/a.md";
    expect(rehomePlans(store({ app: { path: "/new/app" } }, [["app", old]]), "app", () => false)).toEqual([]);
    expect(rehomePlans(store({ app: { path: "/new/app" } }, [["app", "/home/me/.claude/plans/a.md"]]), "app", () => true)).toEqual([]);
    expect(rehomePlans(store({ app: { path: "/new/app" } }, [["app", old], ["app", home]]), "app", () => true)).toEqual([]);
  });
  test("healProjects gives an id only to a folder DevLog already writes in", () => {
    const used = join(root, "used"), bare = join(root, "bare");
    mkdirSync(join(used, ".devlog"), { recursive: true }); mkdirSync(bare);
    const d = store({ used: { path: used }, bare: { path: bare }, gone: { path: join(root, "gone") } });
    expect(healProjects(d).ids).toEqual(["used"]);
    expect(readMarkerId(used)).toBe(d.projects.used.id as string);
    expect(existsSync(join(bare, ".devlog"))).toBe(false);
    expect(needsHealing(d)).toBe(false);
  });
});

describe("the id decides, not the path", () => {
  test("another project's folder now sits at this path: it is that project", async () => {
    const at = join(root, "slot"), gone = join(root, "slot-old");
    mkdirSync(at);
    writeMarker(at, ID_B);
    const d = store({ a: { path: at, id: ID_A }, b: { path: gone, id: ID_B } });
    const r = resolveProjectFor(d, at);
    expect(r).toMatchObject({ name: "b", relocatedFrom: gone });
    await applyRelocation(d, r);
    expect([d.projects.a.path, d.projects.b.path]).toEqual(["", at]);
    expect(resolveProjectFor(d, at)).toMatchObject({ name: "b", registered: true });
    // `a` is recognised again wherever its own folder turns up.
    const elsewhere = join(root, "slot-a");
    mkdirSync(elsewhere);
    writeMarker(elsewhere, ID_A);
    expect(resolveProjectFor(d, elsewhere)).toMatchObject({ name: "a", relocatedFrom: "" });
  });
  test("a copy of a live project, or an unknown id, stays the registered one", () => {
    const at = join(root, "keep"), live = join(root, "live");
    mkdirSync(at); mkdirSync(live);
    writeMarker(at, ID_B);
    expect(resolveProjectFor(store({ a: { path: at, id: ID_A }, b: { path: live, id: ID_B } }), at).name).toBe("a");
    expect(resolveProjectFor(store({ a: { path: at, id: ID_A } }), at).name).toBe("a");
  });
});
