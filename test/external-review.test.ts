// The ten faults of the external review, rounds 5–8 (#1509–#1518): one check per
// fault, each red before its fix. The two that need a live daemon are in
// external-review-e2e.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeProject, type ProjectAnalysis } from "../src/analyze";
import { collectClientReport, renderClientReportHtml } from "../src/client-report";
import { exportGithubMd } from "../src/export";
import { generateStackMd } from "../src/export-stack";
import { buildFileStory, fileMatcher } from "../src/file-story";
import { fileWeight } from "../src/file-weight";
import {
  OWNER_MS, markAnnounced, pendingAnnouncement, readPending, runAutoCheck, takeReleaseAnnouncement, wasAnnounced, writePending,
  type PendingRelease, type RepostAnswer,
} from "../src/release-autocheck";
import { runReleaseCheck, verifyStamp, type CheckStep } from "../src/release-check";
import { followChain, followCheck, noteReleaser, releasePending, releaseProblems, takeReleaseWake } from "../src/release-wake";
import { incidentLine, openIncidents, restoreMissing } from "../src/store-incidents";
import type { DevLogData, ProjectProfile, TagEntry } from "../src/types";

const base = mkdtempSync(join(tmpdir(), "devlog-review-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const dir = (files: Record<string, string> = {}) => {
  const d = join(base, `d${n++}`);
  mkdirSync(d);
  for (const [f, body] of Object.entries(files)) { mkdirSync(join(d, f, ".."), { recursive: true }); writeFileSync(join(d, f), body); }
  return d;
};
const tag = (t: string, content: string, extra: Partial<TagEntry> = {}): TagEntry =>
  ({ id: `x${n++}`, project: "p", tag: t, content, timestamp: "2026-06-01T00:00:00Z", ...extra });
const data = (path: string, tags: TagEntry[] = [], profile: Partial<ProjectProfile> = {}): DevLogData => ({
  projects: { p: { name: "p", path, description: "", language: "TypeScript", framework: "", libraries: [], files: {}, directories: [], blueprint: [], totalFiles: 0, lastScan: "", ...profile } },
  tags, events: [], plans: [], worklog: [], injections: [], projectInjectionConfigs: {}, descendants: [], migrations: {},
} as unknown as DevLogData);

describe("#1509 a tree that changes under its own check", () => {
  const pkg = '{"name":"x","version":"1.0.0","scripts":{"test":"t"}}';
  const step = (s: CheckStep, ok = true) => ({ name: s.name, cmd: "t", ok, ms: 1, tail: "" });
  test("an edit after the check read the file is checked again, and its failure counts", async () => {
    const root = dir({ "package.json": pkg, "a.txt": "green" });
    let runs = 0;
    const stamp = await runReleaseCheck(root, { runner: s => {
      const seen = readFileSync(join(root, "a.txt"), "utf8");
      if (!runs++) writeFileSync(join(root, "a.txt"), "red!!!");
      return step(s, seen === "green");
    } });
    expect([runs, stamp.ok]).toEqual([2, false]);
    expect((await verifyStamp(root)).status).toBe("failed");
  });
  test("a check that rewrites its own output with the same contents ends green", async () => {
    const root = dir({ "package.json": pkg });
    const stamp = await runReleaseCheck(root, { runner: s => {
      rmSync(join(root, "out.txt"), { force: true });
      Bun.sleepSync(15);   // a new mtime every run
      writeFileSync(join(root, "out.txt"), "formatted");
      return step(s);
    } });
    expect(stamp.changedDuring).toBeUndefined();
    expect((await verifyStamp(root)).status).toBe("ok");
  });
  test("still changing on the second round → stale, naming the file", async () => {
    const root = dir({ "package.json": pkg });
    let i = 0;
    const stamp = await runReleaseCheck(root, { runner: s => { writeFileSync(join(root, "a.txt"), "x".repeat(++i)); return step(s); } });
    expect(stamp.changedDuring).toEqual(["a.txt"]);
    expect((await verifyStamp(root)).status).toBe("stale");
  });
  test("a file git ignores is not an edit", async () => {
    const root = dir({ "package.json": pkg, ".gitignore": "out.txt\n" });
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    let i = 0;
    await runReleaseCheck(root, { runner: s => { writeFileSync(join(root, "out.txt"), "x".repeat(++i)); return step(s); } });
    expect([i, (await verifyStamp(root)).status]).toEqual([1, "ok"]);
  });
});

const rec = (root: string, over: Partial<PendingRelease> = {}): PendingRelease =>
  ({ project: "p", tag: "release", content: "x", cwd: root, requestedAt: `t${n++}`, attempt: 1, status: "released", version: "1.1.0", sessionId: "A", finishedAt: new Date().toISOString(), ...over });

describe("#1511 a release that was recorded but not completed says so", () => {
  const rejected = [{ file: "Cargo.toml", current: "3.0.0", attempted: "1.1.0", reason: "downgrade" as const }];
  test("what counts as a problem", () => {
    expect(releaseProblems({ htmlGenerated: true, rejected: [], bumped: [1] })).toEqual([]);
    expect(releaseProblems({ htmlGenerated: false, rejected }).length).toBe(2);
    const noVersion = [{ file: "package.json", reason: "unsupported-layout" }];
    expect([releaseProblems({ rejected: noVersion, bumped: [1] }).length, releaseProblems({ rejected: noVersion, bumped: [] }).length]).toEqual([0, 1]);
  });
  test("the prompt line and both wakes name the file", async () => {
    const root = dir();
    const repost = async (): Promise<RepostAnswer> => ({ release: { version: "1.1.0", htmlGenerated: false, bumped: [], rejected } });
    const run = () => runAutoCheck({ root, project: "part", tag: "release", content: "x", cwd: root, sessionId: "A" },
      { runCheck: async () => ({ name: "c", cmd: "c", ok: true, ms: 1, tail: "" }), repost, notify: () => 0 });
    noteReleaser("part", "A");
    await followCheck("part", run(), { stale: () => false, delivered: () => 0 });
    expect(takeReleaseWake("part", "A")).toContain("Cargo.toml");
    expect(takeReleaseAnnouncement(root, false, "A")).toContain("Cargo.toml");
    await followChain("part", "1.1.0", Promise.resolve({ version: "1.1.0", startedAt: "", ok: true, steps: [] }), releaseProblems({ rejected }));
    expect(takeReleaseWake("part", "A")).toContain("Cargo.toml");
  });
});

describe("#1512 the outcome belongs to the session that asked", () => {
  test("a session that asks meanwhile does not receive it", async () => {
    const work = Promise.withResolvers<PendingRelease>();
    noteReleaser("own", "A");
    const done = followCheck("own", work.promise, { stale: () => false, delivered: () => 0 });
    noteReleaser("own", "B");
    expect([releasePending("own", "A"), releasePending("own", "B")]).toEqual([true, false]);
    work.resolve(rec(""));
    await done;
    expect(takeReleaseWake("own", "B")).toBe("");
    expect(takeReleaseWake("own", "A")).toContain("1.1.0");
  });
  test("another session's prompt waits; it carries it once the asking one is long gone", () => {
    const root = dir();
    writePending(root, rec(root));
    expect(takeReleaseAnnouncement(root, false, "B")).toBeNull();
    expect(pendingAnnouncement(root, "B", Date.now() + OWNER_MS + 1000)?.version).toBe("1.1.0");
    expect(takeReleaseAnnouncement(root, false, "A")).toContain("1.1.0");
    expect(takeReleaseAnnouncement(root, false, "A")).toBeNull();
  });
  test("a late delivery of one request does not silence the next one", () => {
    const root = dir();
    const first = rec(root), second = rec(root, { status: "failed", detail: "lint red" });
    writePending(root, first);
    writePending(root, second);
    markAnnounced(root, first);
    expect([wasAnnounced(root, first), wasAnnounced(root, second)]).toEqual([false, false]);
    expect(takeReleaseAnnouncement(root, false, "A")).toContain("lint red");
  });
  test("steps already reported as done are not announced as started", async () => {
    const root = dir(), r = rec(root);
    writePending(root, r);
    noteReleaser("chain", "A");
    const check = Promise.withResolvers<PendingRelease>();
    const followed = followCheck("chain", check.promise, { stale: x => wasAnnounced(root, x), delivered: x => markAnnounced(root, x) });
    await followChain("chain", "v1.1.0", Promise.resolve({ version: "1.1.0", startedAt: "", ok: true, steps: [] }));
    check.resolve(r);
    await followed;
    expect(takeReleaseWake("chain", "A")).toContain("1.1.0");
    expect(readPending(root)?.announced).toBe(true);
  });
});

test("#1513 notes added below the map survive every regeneration", async () => {
  const root = dir({ "a.ts": "export const a = 1;\n" });
  const file = join(root, ".devlog", "DEVLOG_STACK.md");
  const project = data(root).projects.p;
  await generateStackMd(root, project);
  for (const note of ["note one", "note two"]) {
    writeFileSync(file, `${readFileSync(file, "utf8")}\n${note}\n`);
    await generateStackMd(root, project);
    expect(readFileSync(file, "utf8")).toContain(note);
  }
  // The dashboard button does overwrite — twice, and each text is kept.
  await generateStackMd(root, project, true);
  writeFileSync(file, `${readFileSync(file, "utf8")}\nnote three\n`);
  await generateStackMd(root, project, true);
  const kept = readdirSync(join(root, ".devlog")).filter(f => f.startsWith("DEVLOG_STACK.legacy")).map(f => readFileSync(join(root, ".devlog", f), "utf8")).join("");
  for (const note of ["note one", "note two", "note three"]) expect(kept).toContain(note);
  expect(readFileSync(file, "utf8")).not.toContain("note");
});

describe("#1514 a store file that vanished", () => {
  test("comes back from its backup, and says so", async () => {
    const d = dir({ "tags.2026-01-02.bak": "[", "tags.2026-01-01.bak": '[{"id":"a"}]' });
    expect(await restoreMissing<unknown[]>(join(d, "tags.json"), [])).toEqual([{ id: "a" }]);
    expect(readFileSync(join(d, "tags.json"), "utf8")).toContain('"a"');
    const [incident] = openIncidents(d);
    expect(incident.restoredFrom).toBe("tags.2026-01-01.bak");
    expect(incidentLine(incident, en => en)).toContain("was missing");
  });
  test("a first boot restores nothing and reports nothing", async () => {
    const d = dir({ "projects.2026-01-01.bak": "{}" });
    expect(await restoreMissing<unknown[]>(join(d, "tags.json"), [])).toBeNull();
    expect([existsSync(join(d, "tags.json")), openIncidents(d).length]).toEqual([false, 0]);
  });
  test("a file that reappears while we look is left alone", async () => {
    const d = dir({ "tags.2026-01-01.bak": '[{"id":"old"}]' });
    setTimeout(() => writeFileSync(join(d, "tags.json"), '[{"id":"live"}]'), 200);
    expect(await restoreMissing<unknown[]>(join(d, "tags.json"), [])).toBeNull();
    expect(readFileSync(join(d, "tags.json"), "utf8")).toContain("live");
  });
});

describe("#1515 two files of one name", () => {
  const files = ["core.ts", "src/core.ts", "one.ts", "lib/x.ts"].map(path => ({ path }));
  const analysis = (list = files) => ({ files: list, graph: { "one.ts": ["src/core.ts"] } }) as unknown as ProjectAnalysis;
  const d = data("X:/demo", [
    tag("bug found", "a", { num: 1, files: ["X:/demo/src/core.ts"] }),
    tag("bug found", "b", { num: 2, files: ["X:/demo/core.ts"] }),
  ]);
  test("each keeps its own dependents and reports, whatever the order or spelling", () => {
    for (const list of [files, [...files].reverse()]) {
      for (const p of ["core.ts", "./core.ts", "X:/demo/core.ts", "x:\\DEMO\\core.ts"]) {
        const w = fileWeight(d, "p", p, analysis(list));
        expect([w.file, w.dependents, w.reports]).toEqual(["core.ts", 0, 1]);
      }
      const w = fileWeight(d, "p", "X:/demo/src/core.ts", analysis(list));
      expect([w.file, w.dependents, w.reports]).toEqual(["src/core.ts", 1, 1]);
    }
    expect(buildFileStory(d, "p", "core.ts").tags.map(t => t.num)).toEqual([2]);
  });
  test("a new path is unknown; a short name works only when one file has it", () => {
    expect(fileWeight(d, "p", "new/core.ts", analysis()).unknown).toBe(true);
    expect(fileWeight(d, "p", "x.ts", analysis()).file).toBe("lib/x.ts");
    const two = [{ path: "a/y.ts" }, { path: "b/y.ts" }] as typeof files;
    expect(fileWeight(d, "p", "y.ts", analysis(two)).unknown).toBe(true);
  });
  test("history stored under another root still belongs to the relative path", () => {
    expect(fileMatcher(d, "p", "src/core.ts")("E:/old/src/core.ts")).toBe(true);
  });
});

test("#1516 the client report counts one set of libraries and claims only what was checked", () => {
  const libraries = [{ name: "app", version: "1.0.0" }, { name: "t1", version: "1.0.0", dev: true }, { name: "t2", version: "1.0.0", dev: true }];
  const old = { isLatest: false, daysSinceLatest: 16, latestVersion: "2.0.0" };
  const report = (vulnResults?: Record<string, unknown>) => collectClientReport(data("X:/demo", [], { libraries, vulnResults } as Partial<ProjectProfile>), "p");
  expect(report({ t1: old, t2: old }).stack).toMatchObject({ libsTotal: 1, libsOutdated: 0 });
  expect(report({ app: old, t1: old }).stack.libsOutdated).toBe(1);
  const says = (r?: Record<string, unknown>) => /all up to date|كلها محدّثة/.test(renderClientReportHtml(report(r)));
  expect([says(), says({ app: { isLatest: false, daysSinceLatest: 1, latestVersion: "2.0.0" } }), says({ app: { isLatest: true } })]).toEqual([false, false, true]);
});

test("#1517 DEVLOG_GITHUB.md counts from the manifest when it is ahead of the last release", async () => {
  const root = dir({ "package.json": '{"name":"p","version":"4.0.0"}' });
  await exportGithubMd(root, data(root, [tag("release", "v1.0.0 — x"), tag("built", "y", { timestamp: "2026-06-02T00:00:00Z" })]), "p");
  const md = readFileSync(join(root, ".devlog", "DEVLOG_GITHUB.md"), "utf8");
  expect(md).toContain("v4.1.0");
  expect(md).not.toContain("v1.1.0");
});

test("#1518 every method of a route is listed, and only methods", async () => {
  const root = dir({ "src/web.ts": `export const routes = {
  "/api/a": {
    GET(req) { return fetch("x", { method: "PUT" }); },
    async POST(req) { const o = { a: { b: "}" } }; return o; },
    DELETE: () => 1,
  },
  "/other": { PATCH() { return 1; } },
  "/api/b": { async POST() { return GET(1); } },
};
`, "src/one.ts": 'export const r = {"/api/c": {GET(){return 1}, POST(){return 2}}};\n' });
  const { apiRoutes } = await analyzeProject(root);
  expect(apiRoutes.map(r => `${r.method} ${r.path}`).sort()).toEqual(["DELETE /api/a", "GET /api/a", "GET /api/c", "POST /api/a", "POST /api/b", "POST /api/c"]);
});
