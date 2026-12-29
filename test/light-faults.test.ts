// The lighter findings of the external review of v3.95.0, one test each.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate } from "../scripts/coverage-gate";
import { checkClosures } from "../src/closure-check";
import { closedItems } from "../src/closed-items";
import { assertTestDataDirIsolated } from "../src/data-guard";
import { appendDoc, extractCheckboxes, toggleCheckboxInBody, writeDoc } from "../src/doc-store";
import { MAX_DOC_BYTES } from "../src/doc-templates";
import { commandOutcome } from "../src/hooks";
import { cleanupOldBackups, orphanCounts } from "../src/maintenance";
import { openTodos } from "../src/open-items";
import { isRealCwd } from "../src/path-utils";
import { registerPlan, stepRef } from "../src/plan-sync";
import { applyImportBundle, type TransferBundle } from "../src/project-transfer";
import { discoverChecks, fingerprintTree } from "../src/release-check";
import { pushEvent, reportLostEvents } from "../src/retention";
import { sessionFile } from "../src/session-file";
import type { DevLogData, EventEntry, PlanEntry, ProjectProfile, TagEntry } from "../src/types";
import { applyTodoPromotion } from "../src/upcoming";
import { bumpManifests } from "../src/version-writer";

const mk = (over: Partial<DevLogData> = {}): DevLogData => ({
  projects: { p: { name: "p", path: "" } as ProjectProfile }, events: [], tags: [], plans: [], worklog: [], injections: [],
  injectionConfig: {}, projectInjectionConfigs: {}, descendants: [], ...over,
});
const tag = (id: string, kind: string, content: string, timestamp: string, num?: number): TagEntry =>
  ({ id, project: "p", tag: kind, content, timestamp, ...(num ? { num } : {}) });
async function inTemp(fn: (dir: string) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), "devlog-light-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("the document limit counts bytes, and an Arabic document that used to fit still grows", () => inTemp(async dir => {
  await writeDoc(dir, "p", "report", `Doc\n${"ب".repeat(49_000)}`);
  await appendDoc(dir, "p", "Doc\nمزيد");
  await expect(writeDoc(dir, "p", "report", `Big\n${"ب".repeat(MAX_DOC_BYTES / 2)}`)).rejects.toThrow("too large");
}));

test("times are compared as moments, not as text", () => {
  // Closed 08:00Z, reopened 09:00Z written as 12:00+03:00 — and the reverse.
  const closer = tag("c", "done", "x", "2026-01-01T08:00:00Z");
  expect(openTodos([closer, tag("t", "todo", "x", "2026-01-01T09:00:00+03:00")])).toEqual([]);
  expect(openTodos([closer, tag("t", "todo", "x", "2026-01-01T07:30:00-03:00")]).length).toBe(1);
});

test("a step never takes a closure from before its plan existed", () => {
  const plan = { id: "pl", project: "p", title: "Plan", file_path: "x.md", timestamp: "2026-02-09T00:00:00Z", updatedAt: "",
    steps: [{ num: 2, text: "same", completed: true }] } as PlanEntry;
  const d = mk({ plans: [plan], tags: [tag("t", "todo", "same", "2026-02-01T00:00:00Z", 1), tag("c", "done", "same", "2026-02-02T00:00:00Z")] });
  expect(closedItems(d, "p").map(c => [c.num, c.closedAt?.slice(0, 10)])).toEqual([[1, "2026-02-02"], [2, undefined]]);
});

test("only real backups are swept, and prompts alone are no list of orphans", () => inTemp(async dir => {
  for (const f of ["report.bakery.txt", "tags.2026.bak", "data.json.bak-old"]) writeFileSync(join(dir, f), "x");
  expect(await cleanupOldBackups(dir, -1)).toBe(2);
  expect(orphanCounts(mk({ projects: {}, prompts: [{ id: "1", project: "p" }] as DevLogData["prompts"] })).size).toBe(0);
}));

describe("old events", () => {
  const ev = (id: number, over: Partial<EventEntry> = {}) =>
    ({ id: String(id), project: "p", type: "change", timestamp: "2026-01-01T00:00:00Z", ...over }) as EventEntry;
  test("a row already archived in full is not archived again without its text", async () => {
    const events = Array.from({ length: 200 }, (_, i) => ev(i, i === 0 ? { retention: "warm", archived: true } : {}));
    const seen: string[] = [];
    const archive = async (rows: EventEntry[]) => { seen.push(...rows.map(r => r.id)); return true; };
    await pushEvent(events, ev(200), archive);
    await pushEvent(events, ev(201), archive);
    expect([seen, events.length]).toEqual([["1"], 200]);
  });
  test("events dropped because the archive failed are reported once", async () => {
    reportLostEvents(mk({}));   // losses an earlier test file left unreported (#1532)
    const d = mk({ events: Array.from({ length: 11_000 }, (_, i) => ev(i)) });
    await pushEvent(d.events, ev(11_000), async () => false);
    reportLostEvents(d); reportLostEvents(d);
    expect(d.rejections?.map(r => r.reason)).toEqual(["events-lost"]);
  });
});

test("a step deferred with its plan really returns, alone", () => {
  const plan = { id: "pl", project: "p", title: "Plan", upcoming: true, steps: [{ num: 1, text: "a", completed: false, upcoming: true }, { num: 2, text: "b", completed: false }] } as unknown as PlanEntry;
  expect(applyTodoPromotion("#1", mk({ plans: [plan] }), "p")?.kind).toBe("step-promoted");
  expect([plan.upcoming, plan.steps.map(s => !!s.upcoming)]).toEqual([undefined, [false, true]]);
});

test("a row written twice in one import file is added once", () => {
  const row = tag("same", "todo", "x", "2026-01-01T00:00:00Z", 1);
  const e = { id: "e", project: "p", type: "change", timestamp: "" } as EventEntry;
  const d = mk({ projects: {} });
  applyImportBundle(d, { project: "p", profile: { name: "p", path: "" } as ProjectProfile, tags: [row, row], events: [e, e], plans: [], worklog: [], archive: { events: {}, undone: {} } } as unknown as TransferBundle);
  expect([d.tags.length, d.events.length]).toEqual([1, 1]);
});

test("a folder is a folder, a session has its own file", () => inTemp(dir => {
  writeFileSync(join(dir, "file.txt"), "x");
  expect([isRealCwd(dir), isRealCwd(join(dir, "file.txt"))]).toEqual([true, false]);
  expect(sessionFile("id.1")).not.toBe(sessionFile("id_1"));
  expect(sessionFile("0f3a-uuid")).toBe("0f3a-uuid");
  expect(() => assertTestDataDirIsolated("test", "/tmp-old/x", "/tmp")).toThrow();
  expect(() => assertTestDataDirIsolated("test", "/tmp/x", "/tmp/")).not.toThrow();
}));

test("a passed test NAMED «1 failure» is a pass; a real count still fails", () => {
  const run = (stdout: string) => commandOutcome({ stdout }, "bun test").ok;
  expect(run("(pass) shows 1 failure to the user\n 10 pass\n 0 fail")).toBe(true);
  expect(run("✓ handles 2 failures\n 10 pass\n 0 fail")).toBe(true);
  expect(run("(pass) a\n 9 pass\n 1 fail")).toBe(false);
});

test("mentioning a number is not closing it", () => {
  const text = "إعادة ترتيب قائمة المشاريع", open = [{ num: 2, tag: "todo", content: text }];
  const at = (content: string) => checkClosures([{ tag: "built", content: text }, { tag: "done", content }], open).unclosed.length;
  expect([at("#1 related to #2"), at("#1 #2")]).toEqual([1, 0]);
});

test("the check stamp survives a version bump in every manifest, and nothing else", () => inTemp(async dir => {
  const put = (f: string, s: string) => writeFileSync(join(dir, f), s);
  put("package.json", '{"config":{"version":"9"},"version":"1.0.0"}');
  put("composer.json", '{"version":"1.0.0"}');
  put("Cargo.toml", '[package]\nname = "app"\nversion = "1.0.0"\n\n[dependencies.serde]\nversion = "1.0.0"\n');
  put("Cargo.lock", '[[package]]\nname = "app"\nversion = "1.0.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry"\n');
  const before = fingerprintTree(dir);
  await bumpManifests(dir, "v1.1.0");
  expect(fingerprintTree(dir)).toBe(before);
  const toml = await Bun.file(join(dir, "Cargo.toml")).text();
  expect(toml).toContain('version = "1.1.0"');
  put("Cargo.toml", toml.replace('[dependencies.serde]\nversion = "1.0.0"', '[dependencies.serde]\nversion = "2.0.0"'));
  expect(fingerprintTree(dir)).not.toBe(before);
}));

test("both languages of a project are checked", () => inTemp(dir => {
  const names = (cargo = true) => discoverChecks(dir, () => cargo).map(c => c.cmd.join(" "));
  const put = (f: string, s: string) => writeFileSync(join(dir, f), s);
  put("package.json", '{"scripts":{"test":"x"}}');
  expect(names()).toEqual(["bun run test"]);
  mkdirSync(join(dir, "src-tauri"));
  put("src-tauri/Cargo.toml", "[package]");
  expect(names()).toEqual(["bun run test", "cargo test --manifest-path src-tauri/Cargo.toml"]);
  expect(names(false)).toEqual(["bun run test"]);
  put("Cargo.toml", "[package]"); put("package.json", "{}");
  expect(names()).toEqual(["cargo test"]);
}));

describe("a checkbox that only shows the format", () => {
  const md = "- [ ] real\n\n```md\n- [ ] real\n- [ ] sample\n```\n- [ ] last";
  const file = "/x/.devlog/docs/a.md";
  const texts = (d: DevLogData) => d.plans[0].steps.map(s => s.text);
  test("is no step in a new plan, now or after an edit, and ticking skips it", () => {
    const d = mk();
    for (const _ of [1, 2]) { registerPlan(d, "p", "t", extractCheckboxes(md), file); expect(texts(d)).toEqual(["real", "last"]); }
    expect(d.plans[0].steps.map(s => s.num)).toEqual([1, 2]);
    const late = md.replace("- [ ] real\n\n", "").replace("- [ ] last", "- [ ] real");
    registerPlan(d, "p", "t", extractCheckboxes(late), file);
    expect(toggleCheckboxInBody(late, stepRef(d.plans[0], d.plans[0].steps[0]), true)).toBe(late.replace(/real$/, "real").replace(/- \[ \] real$/, "- [x] real"));
  });
  test("stays in a plan that already tracks it, with its number, and can be ticked", () => {
    const old = extractCheckboxes(md).map(({ sample: _s, ...s }, i) => ({ ...s, num: i + 1 }));
    const d = mk({ plans: [{ id: "pl", project: "p", title: "t", file_path: file, steps: old, timestamp: "", updatedAt: "" } as PlanEntry] });
    registerPlan(d, "p", "t", extractCheckboxes(md), file);
    expect(texts(d)).toEqual(["real", "real", "sample", "last"]);
    expect(d.plans[0].steps.map(s => s.num).sort()).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(d.plans)).not.toContain('"sample":true');
    expect(toggleCheckboxInBody(md, stepRef(d.plans[0], d.plans[0].steps[2]), true)).toContain("- [x] sample");
  });
  test("a plan wholly inside a block, or after an unclosed one, keeps its steps", () => {
    for (const s of ["```\n- [ ] a\n```", "- [ ] b\n```\n- [ ] a"]) expect(extractCheckboxes(s).some(x => x.sample)).toBe(false);
  });
});

test("the coverage gate wants the exact file and measured lines", () => {
  const rec = (file: string, lf: number, lh: number) => ({ file, lf, lh });
  expect(evaluate([rec("src/data.ts", 0, 0)], { "data.ts": 50 }, 0).ok).toBe(false);
  expect(evaluate([rec("src/metadata.ts", 10, 10)], { "data.ts": 50 }).ok).toBe(false);
  expect(evaluate([rec("D:/x/src/data.ts", 10, 10)], { "data.ts": 50 }).ok).toBe(true);
});

test("a plan keeps the title it was registered with, and takes the new one", () => {
  const d = mk({ projects: { p: { name: "p", path: "" } as ProjectProfile } });
  registerPlan(d, "p", "First title", [{ text: "a", completed: false }], "/x/.devlog/docs/a.md");
  expect(d.plans[0].title).toBe("First title");
  registerPlan(d, "p", "Second title", [{ text: "a", completed: false }], "/x/.devlog/docs/a.md");
  expect(d.plans.map(p => p.title)).toEqual(["Second title"]);
});
