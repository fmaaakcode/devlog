// External review, rounds 12–25: the fix's cause in search (#1526), sessions kept only
// in the archive (#1527), withdrawn reports (#1528), the deps page's search (#1529),
// a new folder named like a project whose folder is gone (#1530), and the small fixes.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";
import { parseCargoDeps, parseWorkspaceMembers } from "../src/cargo-workspace";
import { parseWorkflow } from "../src/ci-toolchain";
import type { ClosedItem } from "../src/closed-items";
import { applyShellOutcomes } from "../src/command-outcomes";
import { buildFileWhy } from "../src/file-why";
import { formatLibAdviceLines } from "../src/lib-advice-lines";
import { adviseLibraries } from "../src/lib-advisor";
import { lineDelta } from "../src/line-delta";
import { changedStamp, manifestStamps } from "../src/manifest-freshness";
import { judgedManifestText, parseCargoManifest } from "../src/manifest-check";
import { resolveProjectFor } from "../src/project-resolve";
import { patternSiblings, resetRecallIndexCache, searchTags, searchTagsIndexed, similarClosedBugs } from "../src/recall";
import { buildRecent } from "../src/recent";
import type { RetroItem } from "../src/retro";
import { ruleEffect } from "../src/rule-effect";
import { scanProject } from "../src/scanner";
import type { DevLogData, EventEntry, TagEntry } from "../src/types";
import { manifestVersions } from "../src/upgrade-gate";

const en = (e: string, _a: string) => e;
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "devlog-r12-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (rel: string, text: string) => { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), text); };

describe("search reads the cause of a fix (#1526)", () => {
  const fix = { id: "1", project: "p", tag: "bug fix", num: 7, content: "the page stays blank", cause: "a stale pointer in the ledger", timestamp: "2026-10-01T00:00:00Z" } as TagEntry;
  const other = { id: "2", project: "p", tag: "built", content: "a new button", timestamp: "2026-10-01T00:00:00Z" } as TagEntry;

  test("both searches find it and show it", () => {
    resetRecallIndexCache();
    for (const hits of [searchTags([fix, other], "ledger pointer"), searchTagsIndexed("r12", 1, [fix, other], "ledger pointer")]) {
      expect(hits.map(h => h.num)).toEqual([7]);
      expect(hits[0].snippet).toBe("the page stays blank ⇐ a stale pointer in the ledger");
    }
  });
  test("a row that already says its cause is not shown twice, and an emoji is never cut in half", () => {
    const own = { ...fix, content: "blank: a stale pointer in the ledger" };
    expect(searchTags([own], "ledger")[0].snippet).toBe(own.content);
    const long = { ...other, content: `button ${"😀".repeat(300)}` };
    expect(searchTags([long], "button")[0].snippet.isWellFormed()).toBe(true);
  });
});

describe("a withdrawn report is no solution (#1528)", () => {
  const item = (num: number, closedBy: string, text = "upload queue freezes after retry"): ClosedItem => ({ num, kind: "bug found", text, closedBy, closedAt: "2026-10-02T00:00:00Z", cause: "missing timeout" });

  test("neither the hint nor the sibling scan offers it; a real fix brings its cause", () => {
    const closed = [item(1, "dropped"), item(2, "bug fix")];
    const hits = similarClosedBugs("upload queue freezes on retry", closed);
    expect(hits.map(h => h.num)).toEqual([2]);
    expect(hits[0].cause).toBe("missing timeout");
    expect(patternSiblings("upload queue freezes on retry", closed).map(h => h.num)).toEqual([2]);
  });
  test("weak matches do not push out the real one", () => {
    const weak = Array.from({ length: 12 }, (_, i) => item(100 + i, "bug fix", "zebra"));
    const real = item(5, "bug fix", `zebra upload queue ${"filler words about something else entirely ".repeat(12)}`);
    expect(similarClosedBugs("zebra upload queue", [...weak, real]).map(h => h.num)).toEqual([5]);
  });
  test("ask:why says it was withdrawn", () => {
    const row = (tag: string, id: string, content: string, timestamp: string) => ({ id, project: "p", tag, num: 3, content, timestamp, files: ["D:/p/src/a.ts"] }) as TagEntry;
    const data = { projects: { p: { name: "p", path: "D:/p" } }, plans: [], events: [], prompts: [],
      tags: [row("bug found", "a", "upload freezes", "2026-10-01T00:00:00Z"), row("dropped", "b", "upload freezes", "2026-10-02T00:00:00Z")] } as unknown as DevLogData;
    expect(buildFileWhy(data, "p", "D:/p/src/a.ts").reports.map(r => [r.num, r.open, r.withdrawn])).toEqual([[3, false, true]]);
  });
});

describe("ask:recent sees the archive (#1527)", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const edit = (id: string, session_id: string, at: string, file: string) => ({ id, project: "p", event: "PostToolUse", type: "change", tool: "Edit", file_path: `D:/p/${file}`, timestamp: at, session_id, old_string: "one\ntwo", new_string: "one\nTWO\nthree" }) as EventEntry;

  test("the rest of a half-kept session, and a session kept nowhere else", async () => {
    const [a, b, c] = [ago(1), ago(1.01), ago(1.5)];
    const archived = [edit("e2", "half", b, "src/archived.ts"), edit("e3", "gone", c, "src/only.ts"), edit("e4", "old", ago(100), "src/old.ts")];
    mkdirSync(join(dir, "archive"));
    for (const e of archived) {
      const f = join(dir, "archive", `events-${e.timestamp.slice(0, 7)}.jsonl`);
      writeFileSync(f, `${existsSync(f) ? readFileSync(f, "utf8") : ""}${JSON.stringify(e)}\n`);
    }
    writeFileSync(join(dir, "projects.json"), JSON.stringify({ p: { name: "p", path: "D:/p", libraries: [], files: {}, directories: [], blueprint: [] } }));
    writeFileSync(join(dir, "events.json"), JSON.stringify([edit("e1", "half", a, "src/hot.ts")]));
    const server = startServer(dir, 17706);
    try {
      await waitForServer("http://127.0.0.1:17706");
      const r = await asJson(await fetch("http://127.0.0.1:17706/api/recent?project=p&sessions=3"));
      expect(r.sessions.map((s: { sessionId: string; files: { path: string }[] }) => [s.sessionId, s.files.map(f => f.path).sort()]))
        .toEqual([["half", ["src/archived.ts", "src/hot.ts"]], ["gone", ["src/only.ts"]], ["old", ["src/old.ts"]]]);
    } finally { await stopServer(server); }
  }, 20_000);

  test("time order for tags and prompts, and line counts from the text when no counter was stored", () => {
    const tag = (content: string, at: string) => ({ id: content, project: "p", tag: "built", content, timestamp: at, session_id: "s" });
    const data = { projects: { p: { name: "p", path: "D:/p" } }, plans: [], events: [edit("e", "s", ago(1), "a.ts")],
      tags: [tag("later", ago(1)), tag("early", ago(2))],
      prompts: [{ project: "p", session_id: "s", text: "second", timestamp: ago(1) }, { project: "p", session_id: "s", text: "first", timestamp: ago(2) }] } as unknown as DevLogData;
    const [s] = buildRecent(data, "p").sessions;
    expect(s.tags.map(t => t.text)).toEqual(["early", "later"]);
    expect(s.prompts).toEqual(["first", "second"]);
    expect(s.files).toEqual([{ path: "a.ts", edits: 1, linesAdded: 2, linesRemoved: 1 }]);
  });
});

test("line counts: unchanged lines and the closing newline are not work, stored counters win", () => {
  const d = (e: Partial<EventEntry>) => { const { added, removed } = lineDelta({ type: "change", ...e } as EventEntry); return [added, removed]; };
  expect(d({ type: "create", content: "a\nb\n" })).toEqual([2, 0]);
  expect(d({ old_string: "a\nb\nc", new_string: "a\nX\nc" })).toEqual([1, 1]);
  expect(d({ old_string: "a\na", new_string: "a\na\na" })).toEqual([1, 0]);
  expect(d({ old_string: "a\r\nb", new_string: "a\nb" })).toEqual([0, 0]);
  expect(d({ old_string: "a", new_string: "" })).toEqual([0, 1]);
  expect(d({ lines_added: 9, lines_removed: 0, old_string: "a", new_string: "b" })).toEqual([9, 0]);
});

test("the deps page search passes over section titles and hides the empty ones (#1529)", async () => {
  const src = readFileSync(join(import.meta.dir, "../assets/deps.js"), "utf8");
  const body = src.match(/search\.addEventListener\("input", \(\) => \{([\s\S]*?)\n {2}\}\);/)?.[1] ?? "";
  const el = (search?: string) => ({ dataset: search === undefined ? {} : { search }, hidden: false });
  const [react, forcedHead, minimist, orphanHead, jquery] = [el("react ui"), el(), el("minimist"), el(), el("jquery cdn")];
  const list = { children: [react, forcedHead, minimist, orphanHead, jquery] };
  const run = (value: string) => { new Function("search", "list", body)({ value }, list); return list.children.map(e => !e.hidden); };
  expect(run("jquery")).toEqual([false, false, false, true, true]);
  expect(run("react")).toEqual([true, false, false, false, false]);
  expect(run("")).toEqual([true, true, true, true, true]);
});

describe("a new folder with the name of a project whose folder is gone (#1530)", () => {
  const none = () => null;
  const probe = (slug?: string) => ({ readId: none, exists: (p: string) => !p.startsWith("C:/old"), sameFolder: () => false, ownsLegacy: () => false, repoSlug: () => slug });
  const data = { projects: { app: { name: "app", path: "C:/old/app", gitRepoSlug: "me/app" } } } as unknown as DevLogData;

  test("it is a project of its own, whichever way it is reached", () => {
    expect(resolveProjectFor(data, "D:/new/app", none, () => false, probe())).toMatchObject({ name: "app-2", registered: false });
    expect(resolveProjectFor(data, "D:/new/app/.devlog", none, () => false, probe())).toMatchObject({ name: "app-2", cwd: "D:/new/app" });
  });
  test("the same repository moved keeps its name", () => {
    expect(resolveProjectFor(data, "D:/new/app", none, () => false, probe("me/app")).name).toBe("app");
    expect(resolveProjectFor(data, "D:/new/app", none, () => false, probe("else/app")).name).toBe("app-2");
  });
  test("read from the folder's own .git/config", () => {
    write("app/.git/config", "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/me/app.git\n");
    write("two/app/readme.md", "x");
    const at = (p: string) => resolveProjectFor(data, join(dir, p).replaceAll("\\", "/"), none, () => false).name;
    expect([at("app"), at("two/app")]).toEqual(["app", "app-2"]);
  });
});

describe("Cargo.toml is read as TOML", () => {
  const text = `[package]
name = 'demo'
custom-edition = "2015"
edition = '2021' # not "2018"
[dependencies]
# old = "0.1"
serde = '1.0' # "9.9"
web = { package = "axum", version = '0.7' }
[target.'cfg(windows)'.dependencies]
winapi = "0.3"
[dependencies.tokio]
version = '1.40'
[workspace]
members = ['crates/a', # "crates/ghost"
  "./crates/b"]
`;
  test("comments, single quotes, renames and tables", () => {
    expect(Object.fromEntries(parseCargoDeps(text).map(d => [d.name, d.version]))).toEqual({ serde: "1.0", axum: "0.7", tokio: "1.40", winapi: "0.3" });
    expect(parseWorkspaceMembers(text)).toEqual(["crates/a", "crates/b"]);
    expect(parseCargoManifest(text)).toEqual({ edition: "2021", version: null });
    expect(manifestVersions("crates.io", text)?.get("serde")).toBe("1.0");
  });
  test("a file caught mid-edit is still read by line", () => {
    expect(parseCargoDeps(`[dependencies]\nserde = '1.0'\nbroken = {`).map(d => d.name)).toEqual(["serde"]);
    expect(parseCargoManifest(`custom-edition = "2015"\nedition = "2021"\nbroken = {`).edition).toBe("2021");
  });
  test("an edit that moves the edition without naming it is judged by the resulting file", () => {
    const before = `[package]\nname = "demo"\nedition = "2024"\n`;
    expect(parseCargoManifest(judgedManifestText("Cargo.toml", before, { old_string: "2024", new_string: "2021" })).edition).toBe("2021");
    expect(judgedManifestText("Cargo.toml", before, { old_string: `"demo"`, new_string: `"other"` })).toBe(`"other"`);
  });
});

test("a dependency file deleted, restored or added while the daemon was down is noticed", async () => {
  write("package.json", "{}");
  write("bun.lock", "x");
  const stamps = await manifestStamps(dir);
  expect(Object.keys(stamps).sort()).toEqual(["bun.lock", "package.json"]);
  expect(await changedStamp(dir, stamps)).toBeNull();
  rmSync(join(dir, "bun.lock"));
  expect(await changedStamp(dir, stamps)).toBe("bun.lock");
  write("bun.lock", "x");
  utimesSync(join(dir, "bun.lock"), new Date("2020-01-01"), new Date("2020-01-01"));
  expect(await changedStamp(dir, stamps)).toBe("bun.lock");
  expect(await changedStamp(dir, await manifestStamps(dir))).toBeNull();
  write("My.App.csproj", "<Project/>");
  expect(await changedStamp(dir, { ...stamps, "bun.lock": +new Date("2020-01-01") })).toBe("My.App.csproj");
  expect(await changedStamp(join(dir, "unplugged"), stamps)).toBeNull();
  expect((await scanProject(dir, () => "x")).manifestStamps).toEqual(await manifestStamps(dir));
});

test("an npm package keeps its version next to a crate of the same name", async () => {
  write("package.json", JSON.stringify({ dependencies: { uuid: "9.0.0" } }));
  write("Cargo.toml", `[package]\nname = "x"\n[dependencies]\nserde = "1"\n`);
  write("Cargo.lock", `[[package]]\nname = "uuid"\nversion = "1.1.1"\n\n[[package]]\nname = "serde"\nversion = "1.0.200"\n`);
  expect(Object.fromEntries((await scanProject(dir, () => "x")).libraries.map(l => [l.name, l.version]))).toEqual({ uuid: "9.0.0", serde: "1.0.200" });
});

test("a commented-out CI pin is not a pin", () => {
  expect(parseWorkflow("# bun-version: 1.0.0\n  node-version: 22 # was 20\n  go-version: # none\n", "ci.yml").map(t => [t.tool, t.version])).toEqual([["Node", "22"]]);
});

test("without a security answer the advice still says deprecated, and what it skipped", async () => {
  const NOW = +new Date("2026-08-01T00:00:00Z");
  const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
  const osv = (version: string, ok: boolean) => ({ ok, version, vulns: ok ? 2 : 0, status: ok ? "update" : "indeterminate", message: ok ? "2 vulns" : "" });
  const [it] = await adviseLibraries("npm", [{ name: "demo" }], {
    now: new Date(NOW),
    history: async () => [{ version: "2.0.0", date: day(10) }, { version: "1.0.0", date: day(20), deprecated: true }],
    osvCheck: async (_e: string, _n: string, v: string) => osv(v, v === "2.0.0"),
  } as unknown as Parameters<typeof adviseLibraries>[2]);
  expect(it).toMatchObject({ verdict: "ok-unverified", suggest: "1.0.0", deprecated: true, steppedBack: true });
  const [line] = formatLibAdviceLines([it], en);
  expect(line).toContain("DEPRECATED");
  expect(line).toContain("2.0.0");
  expect(line).toContain("NO security certificate");
});

test("a rule's verdict comes from the exact numbers, not the rounded ones", () => {
  const NOW = +new Date("2026-08-01T00:00:00Z"), DAY = 86_400_000;
  const report = (daysAgo: number): RetroItem => ({ kind: "security", text: "x", openedAt: new Date(NOW - daysAgo * DAY).toISOString(), ageDays: daysAgo });
  const judge = (adopted: number, reports: number[]) => ruleEffect([{ ts: new Date(NOW - adopted * DAY).toISOString(), gate: "write", action: "adopt", rule: "security", detail: "r" }] as never, reports.map(report), NOW)[0];
  // 13.6 days is not 14: no rate yet.
  expect(judge(13.6, [50, 45, 40, 35, 30, 5]).afterRatePerMonth).toBeNull();
  // 10 reports in 30 days, then 7 in 30: exactly 30% fewer.
  const row = judge(30, [60, 58, 56, 54, 52, 50, 48, 46, 44, 42, 28, 24, 20, 16, 12, 8, 4]);
  expect([row.reportsBefore, row.reportsAfter, row.verdict]).toEqual([10, 7, "improved"]);
});

test("a result sent again never settles a later run of the same command", () => {
  const cmd = (id: string, tool_use_id?: string) => ({ id, type: "command", session_id: "s", command: "bun test", ...(tool_use_id ? { tool_use_id } : {}) }) as EventEntry;
  const failed = { tool_use_id: "t1", command: "bun test", ok: false, exit_code: 1 };
  const events = [cmd("a", "t1")];
  applyShellOutcomes(events, "s", [failed], c => c);
  events.push(cmd("b"));
  applyShellOutcomes(events, "s", [failed], c => c);
  expect(events.map(e => e.ok)).toEqual([false, undefined]);
  // Matched by text once, known by its id afterwards.
  applyShellOutcomes(events, "s", [{ ...failed, tool_use_id: "t2", ok: true }], c => c);
  events.push(cmd("c"));
  applyShellOutcomes(events, "s", [{ ...failed, tool_use_id: "t2", ok: true }], c => c);
  expect(events.map(e => e.ok)).toEqual([false, true, undefined]);
});
