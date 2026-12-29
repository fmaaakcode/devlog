// The lighter findings of the external review, rounds 5–8 (#1519): one check per
// behaviour that changed. The ten serious ones live in external-review.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { analyzeProject } from "../src/analyze";
import { writeClientReport } from "../src/client-report";
import { withData } from "../src/data";
import { exportStatusMd } from "../src/export";
import { generateStackMd } from "../src/export-stack";
import { backfillCorpus } from "../src/features";
import { sessionTouchedFiles } from "../src/file-story";
import { buildFileIndex, resolveImports } from "../src/import-resolve";
import { buildContext } from "../src/inject";
import { readPostReleaseRecord, runPostRelease } from "../src/post-release";
import { buildMap } from "../src/project-map";
import { autoCheckAllowed, readPending, runAutoCheck } from "../src/release-autocheck";
import { releasesDirFor, writeReleaseHtml } from "../src/release-html";
import { fetchNotes, parseChangelog } from "../src/release-notes";
import { buildReleasePreview } from "../src/release-preview";
import { makeFeatureRoutes } from "../src/routes-features";
import { makeInjectRoutes } from "../src/routes-inject";
import { makeStackRoutes } from "../src/routes-stack";
import { parseStack } from "../src/stack-parser";
import type { DevLogData, TagEntry } from "../src/types";
import { writeDoc } from "../src/upgrade-notes";

const base = mkdtempSync(join(tmpdir(), "devlog-light-"));
const lang = process.env.DEVLOG_LANG;
beforeAll(() => { process.env.DEVLOG_LANG = "en"; });
afterAll(() => {
  if (lang === undefined) delete process.env.DEVLOG_LANG; else process.env.DEVLOG_LANG = lang;
  rmSync(base, { recursive: true, force: true });
});
let n = 0;
const dir = (files: Record<string, string> = {}) => {
  const d = join(base, `d${n++}`);
  mkdirSync(d);
  for (const [f, body] of Object.entries(files)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), body); }
  return d;
};
const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const tag = (t: string, content: string, day: number, extra: Partial<TagEntry> = {}): TagEntry =>
  ({ id: `t${n++}`, project: "p", tag: t, content, timestamp: at(day), ...extra });
const data = (path: string, tags: TagEntry[] = [], over: Record<string, unknown> = {}, profile: Record<string, unknown> = {}): DevLogData => ({
  projects: { p: { name: "p", path, description: "", language: "TypeScript", framework: "", libraries: [], files: {}, directories: [], blueprint: [], totalFiles: 0, lastScan: at(1), ...profile } },
  tags, events: [], plans: [], worklog: [], injections: [], injectionConfig: {}, projectInjectionConfigs: {}, descendants: [], migrations: {}, ...over,
} as unknown as DevLogData);
const read = (root: string, f: string) => readFileSync(join(root, ".devlog", f), "utf8");
const step = (name: string, ok: boolean) => ({ name, cmd: "x", ok, ms: 1, tail: "" });

describe("releases", () => {
  test("a store that refuses the failure reason does not leave the request «checking»", async () => {
    const root = dir();
    await runAutoCheck({ root, project: "p", tag: "release", content: "one", cwd: root },
      { runCheck: async () => step("c", false), notify: () => 0, onFail: async () => { throw new Error("disk full"); } }).catch(() => 0);
    expect(readPending(root)?.status).toBe("failed");
    expect(autoCheckAllowed("stale", readPending(root), "two")).toBe(true);
  });
  test("an older chain that ends last does not write over the newer one", async () => {
    const root = dir(), gate = Promise.withResolvers<void>();
    const steps = [{ name: "build" as const, cmd: ["x"] }];
    const old = runPostRelease(root, "1.0.1", { steps, notify: () => 0, runner: async s => { await gate.promise; return step(s.name, true); } });
    await runPostRelease(root, "1.0.2", { steps, notify: () => 0, runner: async s => step(s.name, false) });
    gate.resolve();
    expect((await old).ok).toBe(true);
    expect(await readPostReleaseRecord(root)).toMatchObject({ version: "1.0.2", ok: false });
  });
  test("the preview links the last page under its recorded name, and links nothing that has no page", async () => {
    const root = dir({ "package.json": '{"name":"p","version":"1.0.1"}' });
    const recorded = await buildReleasePreview(data(root, [tag("release", "1.0.1 — x", 1), tag("built", "y", 2)]), "p");
    expect(recorded?.html).toContain('href="1.0.1.html"');
    const none = await buildReleasePreview(data(root, [tag("built", "y", 2)]), "p");
    expect(none?.html).toContain("v1.0.1");
    expect(none?.html).not.toContain('href="v1.0.1.html"');
  });
  describe("a page baked again", () => {
    const bakeable = () => {
      const root = dir();
      const rel = tag("release", "v1.0.1 — x", 4);
      const events = [1, 2].map(i => ({ project: "p", type: "create", timestamp: at(i), file_path: join(root, `${i}.ts`), content: "a\nb", session_id: `s${i}` }));
      const d = data(root, [tag("built", "y", 2), rel], { events });
      const file = join(releasesDirFor(root), "v1.0.1.json");
      return { d, file, bake: () => writeReleaseHtml(d, "p", rel), facts: () => JSON.parse(readFileSync(file, "utf8")) };
    };
    test("keeps its numbers when some events are gone, and promises nothing it did not promise", async () => {
      const p = bakeable();
      await p.bake();
      const before = p.facts();
      p.d.events.pop();
      p.d.tags.push(tag("todo", "later work", 5, { upcoming: true, num: 8 }));
      await p.bake();
      expect(p.facts()).toEqual(before);
    });
    test("stays as it is when its record is unreadable and its events are gone", async () => {
      const p = bakeable();
      const html = await p.bake();
      const before = readFileSync(html, "utf8");
      p.d.events = [];
      writeFileSync(p.file, "{");
      await p.bake();
      expect(readFileSync(html, "utf8")).toBe(before);
    });
    test("is not written at all when its record cannot be", async () => {
      const p = bakeable();
      mkdirSync(p.file, { recursive: true });
      let failed = false;
      await p.bake().catch(() => { failed = true; });
      expect(failed).toBe(true);
      expect(existsSync(p.file.replace(/json$/, "html"))).toBe(false);
    });
  });
});

describe("library notes", () => {
  test("a changelog shared by two packages gives each its own text; a compound suffix is its own version", () => {
    const md = "## @demo/other@1.0.0\n- B\n## @demo/kit@1.0.0\n- A";
    expect(parseChangelog(md, "@demo/kit").get("1.0.0")).toBe("- A");
    const mixed = parseChangelog("## 1.2.0\n- fixed\n## 1.1.0-rc-test\n- early\n## 1.0.0\n- first");
    expect([mixed.get("1.2.0"), mixed.get("1.1.0-rc-test")]).toEqual(["- fixed", "- early"]);
  });
  test("two packages never share one file", async () => {
    const root = dir();
    expect(await writeDoc(root, "@demo/kit", "a")).not.toBe(await writeDoc(root, "demo-kit", "b"));
  });
  test("a list page is not called exact, and a pointer that could not be read is reported", async () => {
    const run = (rel: object) => fetchNotes("kit", { repo: "s/kit", directory: "" }, [{ version: "1.0.0", date: at(1) }], async url =>
      url.includes("api.github") ? { ok: true, text: JSON.stringify([{ tag_name: "v1.0.0", ...rel }]) }
        : { ok: false, why: url.includes("/v1.0.0/") ? "offline" : "not-found" });
    expect((await run({ body: "- improvement" })).notes.get("1.0.0")?.exact).toBeUndefined();
    const thin = await run({ body: "https://github.com/s/kit/blob/v1.0.0/CHANGELOG.md", html_url: "https://x.test/1" });
    expect(thin.problems).toContainEqual({ what: "changelog", why: "offline" });
  });
});

test("the snapshot plan skips a file git still lists but the disk no longer has", () => {
  const from = dir({ "a.txt": "new", "z.txt": "gone" }), to = dir({ "a.txt": "old" });
  const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd });
  for (const d of [from, to]) git(d, "init", "-q");
  git(from, "add", "z.txt");
  rmSync(join(from, "z.txt"));
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "publish-snapshot.ts"), "--dry", "--to", to, from], { env: process.env }).stdout.toString();
  expect(out).toContain("+ a.txt");
  expect(out).not.toContain("+ z.txt");
  expect(out).toContain("deleted on disk");
});

describe("session context", () => {
  const plan = (texts: string[]) => ({ id: "pl", project: "p", title: "T", timestamp: at(1), steps: texts.map((text, i) => ({ num: i + 1, text, completed: false })) });
  test("the «may close» hint reads Arabic as it reads English", () => {
    for (const text of ["export customer invoices spreadsheet", "تصدير فواتير العملاء الشهرية"]) {
      expect(buildContext(data("X:/p", [tag("built", text, 2)], { plans: [plan([text])] }), "p", "SessionStart", {})).toContain("may close #1");
    }
  });
  test("a long plan and a long deferred list are cut, with the true count", () => {
    const deferred = Array.from({ length: 100 }, (_, i) => tag("todo", `d${i}`, 2, { num: 200 + i, upcoming: true }));
    const lines = buildContext(data("X:/p", deferred, { plans: [plan(Array.from({ length: 110 }, (_, i) => `s${i}`))] }), "p", "SessionStart", {}).split("\n");
    const planLine = lines.find(l => l.startsWith('plan "')) ?? "", later = lines.find(l => l.startsWith("upcoming (")) ?? "";
    expect(planLine).toContain("#1, #2");
    expect(planLine).toContain("+80 more");
    expect(later).toContain("+70 more");
    expect(Math.max(planLine.length, later.length)).toBeLessThan(300);
  });
});

describe("exported files", () => {
  test("a changelog cut at its end is completed; an index left behind repeats nothing; trimmed history stays trimmed", async () => {
    const root = dir(), log = join(root, ".devlog", "DEVLOG_CHANGELOG.md"), idx = join(root, ".devlog", ".changelog-index.json");
    const tags = ["Alpha", "Beta", "Gamma"].map((c, i) => tag("built", c, i + 1));
    const run = (t = tags) => exportStatusMd(root, data(root, t), "p");
    const count = (w: string) => readFileSync(log, "utf8").split(w).length - 1;
    await run();
    const whole = readFileSync(log, "utf8"), index = readFileSync(idx, "utf8");
    writeFileSync(log, whole.slice(0, whole.indexOf("Gamma") + 2));
    await run();
    expect(readFileSync(log, "utf8")).toBe(whole);
    const more = [...tags, tag("built", "Delta", 4)];
    rmSync(log); rmSync(idx);
    await run();
    await run(more);
    writeFileSync(idx, index);
    await run(more);
    expect(count("Delta")).toBe(1);
    writeFileSync(log, readFileSync(log, "utf8").split("\n").filter(l => !l.includes("Alpha")).join("\n"));
    await run(more);
    expect(count("Alpha")).toBe(0);
  });
  test("deleting the last row empties the files, but only in the project's own folder", async () => {
    const root = dir(), other = dir();
    for (const r of [root, other]) await exportStatusMd(r, data(r, [tag("built", "OldWork", 1)]), "p");
    // An empty store on its own (lost, or another server's) must not touch them.
    const files = ["DEVLOG_STATUS.md", "DEVLOG_GITHUB.md", ".changelog-index.json"], before = files.map(x => read(root, x));
    expect((await exportStatusMd(root, data(root), "p")).written).toBe(false);
    expect(files.map(x => read(root, x))).toEqual(before);
    await exportStatusMd(root, data(root), "p", { emptied: true });
    expect(read(root, "DEVLOG_STATUS.md") + read(root, "DEVLOG_GITHUB.md")).not.toContain("OldWork");
    expect((await exportStatusMd(other, data(root), "p", { emptied: true })).written).toBe(false);
    expect(read(other, "DEVLOG_STATUS.md")).toContain("OldWork");
  });
  test("similar changes are both listed, a part does not finish the whole, a deferred step is marked", async () => {
    const root = dir();
    const steps = [{ num: 3, text: "LaterStep", completed: false, upcoming: true }];
    await exportStatusMd(root, data(root, [
      tag("built", "Generate a complete customer usage report for March", 1),
      tag("built", "Generate a complete customer usage report for April", 2),
      tag("built", "login", 3)], { plans: [{ id: "x", project: "p", title: "T", timestamp: at(1), steps }] }, { blueprint: ["login and billing"] }), "p");
    for (const f of ["DEVLOG_STATUS.md", "DEVLOG_GITHUB.md"]) for (const m of ["March", "April"]) expect(read(root, f)).toContain(m);
    expect(read(root, "DEVLOG_STATUS.md")).toContain("- [ ] login and billing");
    expect(read(root, "DEVLOG_STATUS.md")).toContain("- ☾ `#3` LaterStep");
  });
  test("the commit title is the newest change; the advice does not contradict itself; a capability is named", async () => {
    const root = dir(), gh = async (tags: TagEntry[]) => { await exportStatusMd(root, data(root, tags), "p"); return read(root, "DEVLOG_GITHUB.md"); };
    expect(await gh([tag("update", "Older package", 1), tag("built", "Newest item", 2)])).toContain("feat: Newest item");
    const breaking = await gh([tag("release", "v1.0.0 — x", 1), tag("security fix", "rotate", 2, { breaking: true })]);
    expect(breaking).toContain("MAJOR");
    expect(breaking).not.toContain("immediate PATCH");
    expect(await gh([tag("feature", "Settle payments", 1, { num: 5 })])).toContain("Settle payments");
  });
  test("a missing project folder is refused, never created", async () => {
    const gone = join(base, "gone");
    let why = "";
    await writeClientReport(data(gone), "p").catch(e => { why = String(e); });
    expect(why).toContain("missing");
    expect(existsSync(gone)).toBe(false);
  });
  test("a feature pinned to a version that never existed counts where the list shows it", () => {
    expect(backfillCorpus(data("X:/p", [tag("feature", "[v9.9.9] x", 1, { num: 1 }), tag("release", "v1.0.0 — y", 2)]), "p").uncovered).toEqual([]);
  });
});

test("the stack map reads back every file, owner and relation it wrote", async () => {
  const root = dir({
    "a/index.ts": "export function aFunc() {\n  return 7;\n}\n", "b/index.ts": "export function bFunc() {\n  return 7;\n}\n",
    "Importance.ts": "export const x = 1;\n", "one,two.ts": "export const sum = 1;\n", "package-lock.json": "{}",
    "main.ts": "import { sum } from './one,two';\nimport { aFunc } from './a/index';\nexport const r = sum + aFunc();\n",
  });
  const libraries = [{ name: "app", version: "1.0.0", dir: "a" }, { name: "app", version: "3.0.0", dir: "b" }];
  await generateStackMd(root, data(root, [], {}, { libraries, files: { ts: 5 } }).projects.p);
  const text = read(root, "DEVLOG_STACK.md"), s = parseStack(text);
  expect(s.files.map(f => f.path).sort()).toEqual(["Importance.ts", "a/index.ts", "b/index.ts", "main.ts", "one,two.ts"]);
  expect(s.functions.map(f => f.file).sort()).toEqual(["a/index.ts", "b/index.ts"]);
  expect(s.fileRelations.map(r => `${r.from}>${r.to}`).sort()).toEqual(["main.ts>a/index.ts", "main.ts>one,two.ts"]);
  expect(text).toContain("(Node.js)");
  expect(text).toContain("- app `1.0.0` ← `a`");
});

describe("routes", () => {
  // The handlers read the store of the test preload's own data folder.
  const call = async (routes: object, path: string, params: Record<string, string>, method = "GET", body?: unknown, query = "") => {
    const h = (routes as Record<string, Record<string, (r: Request) => Promise<Response>>>)[path][method];
    return h(Object.assign(new Request(`http://localhost/x${query}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) }), { params }));
  };
  const project = "light-routes";
  const add = (path: string) => withData(async d => { d.projects[project] = data(path, [], {}, { name: project }).projects.p; });
  test("settings: a default restored reaches the hooks' marker; a value that is no boolean and a zero limit are refused", async () => {
    const root = dir(), r = makeInjectRoutes({ doInject: async () => new Response(), MAX_INJECTIONS_LOG: 100 } as never);
    await add(root);
    const cfg = "/api/injection/config", marker = join(root, ".devlog", "standards-off");
    await call(r, cfg, {}, "POST", { project, config: { standardsEnforce: false } });
    expect(existsSync(marker)).toBe(true);
    await call(r, cfg, {}, "DELETE", undefined, `?project=${project}`);
    expect(existsSync(marker)).toBe(false);
    expect((await call(r, cfg, {}, "POST", { project, config: { userPromptSubmit: "false" } })).status).toBe(400);
    for (const limit of ["0", "-1", "bad"]) expect((await call(r, "/api/injections", {}, "GET", undefined, `?limit=${limit}`)).status).toBe(400);
    expect((await call(r, "/api/injections", {}, "GET", undefined, "?limit=1")).status).toBe(200);
  });
  test("map: a long file name keeps its place whole; regenerating a missing folder is an error", async () => {
    const root = dir({ ".devlog/x": "" }), r = makeStackRoutes(), layout = "/api/stack/:project/layout";
    await add(root);
    const long = `${"a/".repeat(80)}x.ts`;
    await call(r, layout, { project }, "POST", { positions: { [long]: { x: 1, y: 2 } } });
    const saved = await (await call(r, layout, { project })).json() as { positions: object };
    expect(Object.keys(saved.positions)).toEqual([long]);
    await add(join(base, "gone"));
    expect((await call(r, "/api/stack/:project/regenerate", { project }, "POST")).status).toBe(404);
  });
  test("study: the newest one whose file exists is the baseline", async () => {
    const docs = [{ slug: "study-2026-01-01", day: 1 }, { slug: "study-2026-01-05", day: 5 }].map(s => ({ slug: s.slug, name: s.slug, type: "report", createdAt: at(s.day), updatedAt: at(s.day) }));
    const root = dir({ ".devlog/docs/index.json": JSON.stringify(docs), ".devlog/docs/study-2026-01-01.md": "# old study\nfinding one" });
    await add(root);
    const body = await (await call(makeFeatureRoutes({ htmlResponse: b => new Response(String(b)) }), "/api/study", {}, "GET", undefined, `?project=${project}`)).text();
    expect(body).toContain("study-2026-01-01");
  });
});

describe("reading code", () => {
  const code = "export const value = 1;\n";
  test("imports: real ones only, in every spelling", async () => {
    const { graph, entryPoints, files } = await analyzeProject(dir({
      "file.ts": code, "a.ts": code, "b.ts": code, "c.ts": code, "module.mjs": code, "typed.mts": code,
      "entry.ts": "import { value } from './file';\nexport const v = value;\n",
      "notes.ts": "// import './a'\n// import './b'\n// import './c'\nexport const real = 1;\n",
      "example.ts": "export const help = \"example: import './a'\";\n",
      "client.js": "import './module.mjs';\nimport './typed.mjs';\n",
      "local.py": "def hello():\n    return 1\n", "start.py": "def later():\n    import local\n    return local.hello()\n",
      "go.mod": "module demo.example\n", "mod.go": 'package demo\nimport (\n  m "demo.example/pkg"\n  "other.example/lib/pkg"\n)\n', "pkg/a.go": "package pkg\n",
      "thirdPartyOrders.ts": code, "alias.ts": "export { value as cost } from './a';\n",
    }));
    expect(graph["entry.ts"]).toEqual(["file.ts"]);
    expect([graph["notes.ts"] ?? [], graph["example.ts"] ?? []]).toEqual([[], []]);
    expect(entryPoints).not.toContain("notes.ts");
    expect([...graph["client.js"]].sort()).toEqual(["module.mjs", "typed.mts"]);
    expect([graph["start.py"], graph["mod.go"]]).toEqual([["local.py"], ["pkg/a.go"]]);
    expect(files.some(f => f.path === "thirdPartyOrders.ts")).toBe(true);
    expect(files.find(f => f.path === "alias.ts")?.exports).toContain("cost");
  });
  test("a path that leaves the project, or another module's folder of the same name, is no file of ours", () => {
    expect(resolveImports("app/x.py", ["....data"], "py", buildFileIndex(["app/x.py", "data.py"]))).toEqual([]);
    expect(resolveImports("main.go", ["outside.example/lib/model"], "go", buildFileIndex(["main.go", "model/d.go"], "local.example"))).toEqual([]);
  });
  test("calls and writes come from code, not from comments or quoted text; templates still count", async () => {
    const { files } = await analyzeProject(dir({ "x.ts": `export function compute() {
  return 9;
}
export function notes(xs: number[]) {
  // compute() and writeFile()
  const s = "compute()";
  return xs.filter(x => x > 0).length + s.length;
}
export function shown() {
  return \`\${compute()}\`;
}
` }));
    const fn = (name: string) => files[0].functions.find(f => f.name === name);
    expect([fn("notes")?.calls, fn("notes")?.writes, fn("shown")?.calls]).toEqual([[], [], ["compute"]]);
  });
  test("types keep their own fields and their file", async () => {
    const { dataTypes } = await analyzeProject(dir({
      "a/model.ts": "export interface Order { id: number; address: { city: string }; total: number }\n// interface Dummy { t: string }\n",
      "s.rs": "pub enum State { Ready, Busy(String) }\n",
    }));
    expect(dataTypes.map(t => [t.name, t.file, t.fields])).toEqual([["Order", "a/model.ts", ["id", "address", "total"]], ["State", "s.rs", ["Ready", "Busy"]]]);
  });
  test("routes: the root path, one decorator once, no map reads, no commented script, no quoted server", async () => {
    const { apiRoutes, entryPoints } = await analyzeProject(dir({
      "root.ts": "app.get('/', home);\n", "foo.py": '@app.get("/hello")\ndef x():\n    return 1\n', "list.ts": "const m = new Map(); m.get('/items');\n",
      "s.vue": "<script>\n// app.get('/example', h)\n</script>\n", "ui.ts": 'export const text = "Bun.serve is an example";\n',
      "src/tag-parser.ts": code, "src/export.ts": 'export const r = { "/api/items": { GET() { return 1; } } };\n',
    }));
    expect(apiRoutes.map(r => `${r.method} ${r.path}`).sort()).toEqual(["GET /", "GET /api/items", "GET /hello"]);
    expect(entryPoints).not.toContain("ui.ts");
  });
  test("lines: an empty file has none, and the last newline adds none", async () => {
    const { files } = await analyzeProject(dir({ "empty.ts": "", "end.ts": "a();\n", "open.ts": "a();" }));
    expect(Object.fromEntries(files.map(f => [f.path, f.lines]))).toEqual({ "empty.ts": 0, "end.ts": 1, "open.ts": 1 });
  });
  test("of two functions with one name, the imported one ranks higher", async () => {
    const same = "export function calculate() {\n  return 3;\n}\n";
    const { fnRanks } = await analyzeProject(dir({ "y.ts": same, "z.ts": same, "x.ts": "import { calculate } from './y';\nexport function start() {\n  return calculate();\n}\n" }));
    expect(fnRanks["y.ts:calculate"]).toBeGreaterThan(fnRanks["z.ts:calculate"]);
  });
  test("the map searches every export, and a short name still narrows", () => {
    const sample = { files: [{ path: "ui/order.ts", description: "", exports: [..."abcdef", "findReceipt"] }, { path: "db/order.ts", description: "", exports: [] }] } as never;
    expect(buildMap(sample, "findReceipt").matched).toBe(1);
    expect(buildMap(sample, "ui order").entries.map(e => e.path)).toEqual(["ui/order.ts"]);
  });
});

test("the files linked to a tag are the LAST twenty edited, not the last twenty first seen", () => {
  const edit = (f: number, i: number) => ({ project: "p", session_id: "s", type: "change", timestamp: new Date(1000 * (i + 1)).toISOString(), file_path: `X:/p/${f}.ts` });
  const kept = sessionTouchedFiles(data("X:/p", [], { events: [...Array.from({ length: 21 }, (_, i) => edit(i, i)), edit(0, 30)] }), "s", "p");
  expect([kept.length, kept.includes("X:/p/0.ts"), kept.includes("X:/p/1.ts")]).toEqual([20, true, false]);
});
