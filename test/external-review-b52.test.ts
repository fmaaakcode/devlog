// External review, batch 52 (archive, undo, project transfer, tag queue): one check
// per confirmed finding. The archive lives in the preload's temp data folder.

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { emptyData } from "../src/data";
import { docsDirFor, writeDoc } from "../src/doc-store";
import { ARCHIVE_DIR, archiveEvents, clearArchive, clearArchiveReadCache, listArchiveMonths, purgeProjectArchive, readArchiveMonth, readUndoneMonth } from "../src/event-archive";
import { migrateDataFiles } from "../src/migrate";
import { applyImportBundle, mergeArchiveBundle, TRANSFER_KIND, TRANSFER_SCHEMA_VERSION, type TransferBundle } from "../src/project-transfer";
import { markWarmArchived, pruneEvents, restorePrune, rowsToArchive } from "../src/retention";
import { makeProjectRoutes } from "../src/routes-projects";
import { makeTagQueue } from "../src/tag-queue";
import type { DevLogData, EventEntry, PlanEntry, ProjectProfile, UndoneRecord } from "../src/types";
import { applyUndo } from "../src/undo";

const root = mkdtempSync(join(tmpdir(), "devlog-b52-"));
const wipe = () => { rmSync(ARCHIVE_DIR, { recursive: true, force: true }); clearArchiveReadCache(); };
afterAll(() => { wipe(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { wipe(); mkdirSync(ARCHIVE_DIR, { recursive: true }); });
let n = 0;
const fresh = () => { const d = join(root, `p${n++}`); mkdirSync(d); return d; };
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const ev = (id: string, project: string, over: Partial<EventEntry> = {}) =>
  ({ id, project, type: "change", timestamp: "2026-03-05T00:00:00.000Z", ...over }) as EventEntry;
const lines = (...rows: unknown[]) => rows.map(r => `${JSON.stringify(r)}\n`).join("");
const gz = (...rows: unknown[]) => gzipSync(Buffer.from(lines(...rows)));
const ids = async (month: string) => (await readArchiveMonth(month)).map(e => e.id).sort();
const profile = (name: string, over: Partial<ProjectProfile> = {}) => ({ name, path: "", nextItemNum: 1, ...over }) as ProjectProfile;
const store = (over: Partial<DevLogData>): DevLogData => ({ ...emptyData(), ...over });
const bundle = (project: string, over: Partial<TransferBundle> = {}) => ({
  kind: TRANSFER_KIND, schemaVersion: TRANSFER_SCHEMA_VERSION, exportedAt: daysAgo(0), project, profile: profile(project),
  tags: [], plans: [], events: [], worklog: [], prompts: [], archive: { events: {}, undone: {} }, ...over,
}) as unknown as TransferBundle;
const plan = (id: string, project: string, title: string, step: string) =>
  ({ id, project, title, steps: [{ text: step, done: false, num: 1 }], updatedAt: daysAgo(1) }) as unknown as PlanEntry;

describe("one month in two files", () => {
  test("migration joins the destination's rows with the source's", async () => {
    const src = fresh(), dest = fresh();
    for (const d of [src, dest]) mkdirSync(join(d, "archive"));
    writeFileSync(join(src, "projects.json"), "{}");
    writeFileSync(join(src, "archive", "events-2026-03.jsonl"), lines(ev("new", "b"), ev("both", "b")));
    writeFileSync(join(dest, "archive", "events-2026-03.jsonl.gz"), gz(ev("keep", "a"), ev("both", "b")));
    await migrateDataFiles(src, dest);
    const got = readFileSync(join(dest, "archive", "events-2026-03.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l).id);
    expect(got.sort()).toEqual(["both", "keep", "new"]);
  });

  test("the rollover keeps what only the compressed file held", async () => {
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), gz(ev("keep", "a")));
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl"), lines(ev("new", "b")));
    writeFileSync(join(ARCHIVE_DIR, "events-2026-04.jsonl.gz"), "cut short");
    writeFileSync(join(ARCHIVE_DIR, "events-2026-04.jsonl"), lines(ev("whole", "b")));
    expect(await archiveEvents([ev("now", "b")])).toBe(true);
    clearArchiveReadCache();
    expect(existsSync(join(ARCHIVE_DIR, "events-2026-03.jsonl"))).toBe(false);
    expect(await ids("2026-03")).toEqual(["keep", "new"]);
    expect(await ids("2026-04")).toEqual(["whole"]);
  });

  test("a purge reaches both files and nothing comes back", async () => {
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), gz(ev("a1", "a"), ev("b1", "b")));
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl"), lines(ev("a2", "a"), ev("b2", "b")));
    expect(await purgeProjectArchive(new Set(["a"]))).toBe(2);
    await archiveEvents([ev("now", "b")]);
    clearArchiveReadCache();
    expect(await ids("2026-03")).toEqual(["b1", "b2"]);
  });
});

test("migration sets aside a store of the wrong shape and copies the source", async () => {
  const src = fresh(), dest = fresh();
  writeFileSync(join(src, "projects.json"), "{}");
  writeFileSync(join(src, "tags.json"), '[{"id":"t"}]');
  writeFileSync(join(dest, "tags.json"), "{}");
  expect(await migrateDataFiles(src, dest)).toEqual(["tags.json", "projects.json"]);
  expect(JSON.parse(readFileSync(join(dest, "tags.json"), "utf8"))).toEqual([{ id: "t" }]);
  expect(readdirSync(dest).some(f => f.startsWith("tags.json.corrupt-"))).toBe(true);
});

describe("rows that share an id across projects", () => {
  const rows = () => [
    ev("k", "a", { timestamp: daysAgo(9), new_string: "old-a" }),
    ev("k", "b", { timestamp: daysAgo(1), new_string: "old-b" }),
    ev("k", "c", { timestamp: daysAgo(9), retention: "warm" }),
  ];
  test("a failed archive puts each row back as it was", () => {
    const data = store({ events: rows() });
    restorePrune(data, pruneEvents(data));
    expect(data.events.map(e => [e.project, e.new_string])).toEqual([["a", "old-a"], ["b", "old-b"], ["c", undefined]]);
  });
  test("only the rows archived this pass are marked archived", () => {
    const data = store({ events: rows() });
    const res = pruneEvents(data);
    expect(rowsToArchive(res).map(e => e.project)).toEqual(["a"]);
    markWarmArchived(data, res.warmedEvents);
    expect(data.events.filter(e => e.archived).map(e => e.project)).toEqual(["a"]);
  });
});

describe("import", () => {
  test("a month that cannot be merged is named, and its live rows will be archived again", async () => {
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), "damaged");
    const live = [ev("lost", "p", { archived: true }), ev("ok", "p", { archived: true })];
    const r = await mergeArchiveBundle({ events: { "2026-03": [ev("lost", "p")], "2026-04": [ev("ok", "p")] }, undone: {} } as TransferBundle["archive"], "p", live);
    expect(r).toEqual({ added: 1, months: 1, failed: ["events-2026-03"] });
    expect(live.map(e => !!e.archived)).toEqual([false, true]);
    expect(readFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), "utf8")).toBe("damaged");
  });

  test("a plan recorded under another project is left alone", () => {
    const mine = plan("same", "a", "A plan", "a-local");
    for (const known of [["a", "b"], ["a"]]) {
      const projects = Object.fromEntries(known.map(k => [k, profile(k)]));
      const data = store({ projects, plans: [structuredClone(mine)] });
      const s = applyImportBundle(data, bundle("b", { plans: [plan("same", "b", "B plan", "b-imported"), plan("other", "b", "Second", "b-two")] }));
      expect(data.plans.find(p => p.id === "same")).toEqual(mine);
      expect(data.plans.find(p => p.id === "other")?.project).toBe("b");
      expect([s.added.plans, s.added.planSteps, s.skipped]).toEqual([1, 0, 1]);
    }
  });

  test("undone steps with one text and time stay apart by project, plan and number", async () => {
    const undone = (project: string, planTitle: string, num: number) =>
      ({ undoneAt: "2026-03-05T00:00:00.000Z", project, kind: "plan-step", planTitle, entry: { text: "review", num } }) as unknown as UndoneRecord;
    writeFileSync(join(ARCHIVE_DIR, "undone-2026-03.jsonl"), lines(undone("a", "x", 1)));
    const archive = { events: {}, undone: { "2026-03": [undone("b", "x", 1), undone("b", "y", 1), undone("b", "x", 2)] } } as TransferBundle["archive"];
    expect((await mergeArchiveBundle(archive, "b")).added).toBe(3);
    expect((await mergeArchiveBundle(archive, "b")).added).toBe(0);
    expect(await readUndoneMonth("2026-03")).toHaveLength(4);
  });
});

describe("deleting history says when some of it stays", () => {
  test("purge names a month it could not read", async () => {
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), "damaged");
    writeFileSync(join(ARCHIVE_DIR, "events-2026-04.jsonl.gz"), gz(ev("x", "p")));
    const failed: string[] = [];
    expect(await purgeProjectArchive(new Set(["p"]), failed)).toBe(1);
    expect(failed).toEqual(["events-2026-03"]);
  });

  test("a full wipe removes a damaged month, and names one it cannot delete", async () => {
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), "damaged");
    mkdirSync(join(ARCHIVE_DIR, "events-2026-04.jsonl"));   // unlink fails on a folder
    const failed: string[] = [];
    await clearArchive(failed);
    expect(failed).toEqual(["events-2026-04"]);
    expect(await listArchiveMonths()).toEqual(["2026-04"]);
  });

  test("deleting a project is refused, with the project still there, then works", async () => {
    const { withData, loadData } = await import("../src/data");
    await withData(d => { d.projects["b52-del"] = profile("b52-del"); });
    writeFileSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"), "damaged");
    const route = (makeProjectRoutes as unknown as (...a: unknown[]) => Record<string, { DELETE(r: unknown): Promise<Response> }>)({})["/api/project/:name"];
    const req = Object.assign(new Request("http://x/", { method: "DELETE" }), { params: { name: "b52-del" } });
    const res = await route.DELETE(req);
    expect(res.status).toBe(409);
    expect((await res.json() as { archiveKept: string[] }).archiveKept).toEqual(["events-2026-03"]);
    expect((await loadData()).projects["b52-del"]).toBeDefined();
    rmSync(join(ARCHIVE_DIR, "events-2026-03.jsonl.gz"));
    expect((await route.DELETE(req)).status).toBe(200);
    expect((await loadData()).projects["b52-del"]).toBeUndefined();
  });
});

test("undoing a step whose plan file cannot be written says the line is still there", async () => {
  const dir = fresh();
  const { mdPath } = await writeDoc(dir, "p", "plan", "Plan\n- [ ] first\n- [ ] second");
  const steps = ["first", "second"].map((text, i) => ({ text, done: false, num: i + 1 }));
  const data = store({
    projects: { p: profile("p", { path: dir }) },
    plans: [{ id: "x", project: "p", title: "Plan", file_path: mdPath, steps, updatedAt: "" }] as unknown as PlanEntry[],
  });
  const real = fsp.rename;
  const spy = spyOn(fsp, "rename").mockImplementation((async (a: string, b: string) => {
    if (String(b).startsWith(docsDirFor(dir))) throw Object.assign(new Error("held"), { code: "EACCES" });
    return real(a, b);
  }) as never);
  try { expect((await applyUndo("#1", data, "p")).outcome).toBe("removed"); }
  finally { spy.mockRestore(); }
  expect(readFileSync(mdPath, "utf8")).toContain("first");
  expect(data.rejections?.map(r => r.reason)).toEqual(["undo-doc-failed"]);
  expect((await applyUndo("#2", data, "p")).outcome).toBe("removed");
  expect(data.rejections).toHaveLength(1);
});

test("a batch parked for a month keeps its 30 days once it is refused", async () => {
  const dir = fresh(), old = new Date(Date.now() - 31 * 86_400_000);
  const server = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 400 }) });
  try {
    writeFileSync(join(dir, "1.json"), "{}"); utimesSync(join(dir, "1.json"), old, old);
    writeFileSync(join(dir, "0.json.rejected"), "{}"); utimesSync(join(dir, "0.json.rejected"), old, old);
    const q = makeTagQueue(dir, `http://127.0.0.1:${server.port}`, () => undefined);
    await q.flushTagQueue();
    await q.flushTagQueue();
    expect(readdirSync(dir)).toEqual(["1.json.rejected"]);
  } finally { server.stop(true); }
});
