// A number names ONE item, from the tag to the checkbox. Closing by `#N` used to
// be rewritten to the item's text and matched by that text again, so any second
// item with the same words was closed too — or closed INSTEAD (external review of
// v3.95.0). Driven through the real server: the log, the plan and the .md file
// must tell the same story.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";
import type { DevLogData } from "../src/types";

const PORT = 18931, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-closure-id-"));
const dataDir = join(root, "data");
let server: Subprocess;

beforeAll(async () => {
  mkdirSync(dataDir);
  // History written before closers recorded their numbers: it must keep reading
  // as closed after the upgrade, with no migration.
  const row = (id: string, tag: string, content: string, day: number, num?: number) =>
    ({ id, project: "legacy", tag, content, timestamp: `2026-01-0${day}T00:00:00.000Z`, ...(num ? { num } : {}) });
  mkdirSync(join(root, "legacy"));
  writeFileSync(join(dataDir, "projects.json"), JSON.stringify({ legacy: {
    name: "legacy", path: join(root, "legacy"), description: "", blueprint: [], language: "", framework: "", libraries: [],
    files: {}, directories: [], totalFiles: 0, lastScan: "2026-01-01T00:00:00.000Z", nextItemNum: 4,
  } }));
  writeFileSync(join(dataDir, "tags.json"), JSON.stringify([
    row("a", "todo", "old work", 1, 1), row("b", "done", "old work", 2),
    row("c", "bug found", "old bug", 1, 2), row("d", "bug fix", "#2 the cause", 2),
    row("e", "todo", "still open", 1, 3),
  ]));
  server = startServer(dataDir, PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

async function project(name: string) {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = async (...rows: Array<[string, string]>) => asJson(await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, session_id: "s", entries: rows.map(([tag, content]) => ({ tag, content })) }),
  }));
  const data = async () => {
    const d = await asJson<DevLogData>(await fetch(`${BASE}/api/data`));
    return { tags: d.tags.filter(t => t.project === name), plans: d.plans.filter(p => p.project === name) };
  };
  const open = async (): Promise<number[]> => (await asJson(await fetch(`${BASE}/api/open-items?cwd=${encodeURIComponent(cwd)}`)))
    .items.map((i: { num: number }) => i.num).sort((a: number, b: number) => a - b);
  const steps = async () => (await data()).plans[0].steps.map(s => [s.num, s.completed ? "done" : s.dropped ? "dropped" : "open"]);
  const md = async () => readFileSync((await data()).plans[0].file_path, "utf8");
  return { cwd, send, data, open, steps, md };
}
const TWINS = "Check\n### P1\n- [ ] Run tests\n### P2\n- [ ] Run tests\n### P3\n- [ ] Run tests";

describe("plan steps with the same text", () => {
  test("done #2 closes step 2 and ticks only its box", async () => {
    const p = await project("twin-done");
    await p.send(["doc:plan", TWINS]);
    const r = await p.send(["done", "#2"]);
    expect(r.closed).toEqual([{ num: 2, text: "Run tests" }]);
    expect(await p.steps()).toEqual([[1, "open"], [2, "done"], [3, "open"]]);
    expect(await p.md()).toBe("### P1\n- [ ] Run tests\n### P2\n- [x] Run tests\n### P3\n- [ ] Run tests");
    expect(await p.open()).toEqual([1, 3]);
  });

  test("numbers and states survive an append", async () => {
    const p = await project("twin-append");
    await p.send(["doc:plan", TWINS]);
    await p.send(["done", "#2"]);
    await p.send(["doc:update", "Check\nSome prose"]);
    expect(await p.steps()).toEqual([[1, "open"], [2, "done"], [3, "open"]]);
  });

  test("dropped removes one line, and the next closure still finds its own", async () => {
    const p = await project("twin-drop");
    await p.send(["doc:plan", "Check\n- [ ] Run tests\n- [ ] Run tests\n- [ ] Run tests"]);
    await p.send(["dropped", "#1"]);
    await p.send(["done", "#3"]);
    expect(await p.steps()).toEqual([[1, "dropped"], [2, "open"], [3, "done"]]);
    expect(await p.md()).toBe("- [ ] Run tests\n- [x] Run tests");
  });

  // A dropped step's line is gone from the file, so a line that is there belongs to an
  // open or done twin first. Matched in file order, the open step lost its number and its
  // place in the log while its box stayed in the document (external review, batch 56 #3).
  for (const [name, plan, left] of [
    ["in one phase", "Check\n### P1\n- [ ] Verify\n- [ ] Verify", [2]],
    ["among three", "Check\n### P1\n- [ ] Verify\n- [ ] Verify\n- [ ] Verify", [2, 3]],
    ["in two phases, then moved to a third", "Check\n### P1\n- [ ] Verify\n### P2\n- [ ] Verify", [2]],
  ] as Array<[string, string, number[]]>) test(`an append keeps the open twin of a dropped step: ${name}`, async () => {
    const p = await project(`twin-drop-append-${name.length}`);
    await p.send(["doc:plan", plan]);
    await p.send(["dropped", "#1"]);
    if (name.includes("moved")) await p.send(["doc:plan", "Check\n### P3\n- [ ] Verify"]);
    await p.send(["doc:update", "Check\n- [ ] Next"]);
    expect(await p.open()).toEqual([...left, Math.max(...left) + 1]);
    const r = await p.send(["done", `#${left[0]}`]);
    expect(r.closed).toEqual([{ num: left[0], text: "Verify" }]);
    expect(await p.md()).toContain("- [x] Verify");
  });

  test("the whole document sent again does not revive the dropped twin", async () => {
    const p = await project("twin-drop-resend"), plan = "Check\n### P1\n- [ ] Verify\n- [ ] Verify";
    await p.send(["doc:plan", plan]);
    await p.send(["dropped", "#1"]);
    await p.send(["doc:plan", plan]);
    expect(await p.open()).toEqual([2]);
  });

  test("undo removes one step and one line", async () => {
    const p = await project("twin-undo");
    await p.send(["doc:plan", TWINS]);
    await p.send(["undo", "#2"]);
    expect(await p.steps()).toEqual([[1, "open"], [3, "open"]]);
    expect(await p.md()).toBe("### P1\n- [ ] Run tests\n### P2\n### P3\n- [ ] Run tests");
  });

  test("closing a whole phase leaves the other phases alone", async () => {
    const p = await project("twin-phase");
    await p.send(["doc:plan", TWINS]);
    await p.send(["done", "P2"]);
    expect(await p.steps()).toEqual([[1, "open"], [2, "done"], [3, "open"]]);
    expect(await p.open()).toEqual([1, 3]);
  });
});

describe("one number, one item", () => {
  test("a todo does not close the plan step worded like it", async () => {
    const p = await project("todo-vs-step");
    await p.send(["todo", "Review export"], ["doc:plan", "Check\n- [ ] Review export"]);
    await p.send(["done", "#1"]);
    expect(await p.open()).toEqual([2]);
    expect(await p.md()).toBe("- [ ] Review export");
  });

  test("a todo that mentions a phase does not close that phase", async () => {
    const p = await project("todo-phase");
    await p.send(["todo", "Read P1 notes"], ["doc:plan", "Check\n### P1\n- [ ] one\n- [ ] two"]);
    await p.send(["done", "#1"]);
    expect(await p.open()).toEqual([2, 3]);
  });

  test("a todo whose text IS a phase code closes, and says so once", async () => {
    const p = await project("todo-is-phase");
    await p.send(["todo", "P1"]);
    const r = await p.send(["done", "#1"]);
    expect(r.closed).toEqual([{ num: 1, text: "P1" }]);
    expect(r.rejections ?? []).toEqual([]);
    expect(await p.open()).toEqual([]);
  });

  test("dropping a todo leaves the bug with the same words open", async () => {
    const p = await project("todo-vs-bug");
    await p.send(["todo", "Write tests"], ["bug found", "Write tests"]);
    await p.send(["dropped", "#1"]);
    expect(await p.open()).toEqual([2]);
  });

  test("an item reported again gets its own closure and its own date", async () => {
    const p = await project("again");
    await p.send(["bug found", "crash"]);
    await p.send(["bug fix", "#1 first cause"]);
    await p.send(["bug found", "crash"]);
    expect(await p.open()).toEqual([2]);
    await p.send(["bug fix", "#2 second cause"]);
    expect(await p.open()).toEqual([]);
    const closers = (await p.data()).tags.filter(t => t.tag === "bug fix").map(t => [t.closes, t.cause]);
    expect(closers).toEqual([[[1], "first cause"], [[2], "second cause"]]);
  });
});

describe("several numbers in one closer", () => {
  test("each number is closed, confirmed and ticked on its own", async () => {
    const p = await project("run");
    await p.send(["doc:plan", "Check\n- [ ] one\n- [ ] two\n- [ ] three"]);
    const r = await p.send(["done", "#1 #2 both verified"]);
    expect(r.closed.map((c: { num: number }) => c.num)).toEqual([1, 2]);
    expect(await p.md()).toBe("- [x] one\n- [x] two\n- [ ] three");
    expect(await p.open()).toEqual([3]);
  });

  test("a wrong number in the run is reported, the right one still closes", async () => {
    const p = await project("run-wrong");
    await p.send(["todo", "one"]);
    const r = await p.send(["done", "#1 #99"]);
    expect(r.closed.map((c: { num: number }) => c.num)).toEqual([1]);
    expect(r.closureHints.map((h: { num: number }) => h.num)).toEqual([99]);
  });
});

describe("release guard", () => {
  test("a closer that closed nothing does not let the release through", async () => {
    const p = await project("rel-blocked");
    writeFileSync(join(p.cwd, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    const r = await p.send(["done", "#1"], ["todo", "Review export"], ["release:patch", "Ready"]);
    expect(await p.open()).toEqual([1]);
    expect(r.releaseBlocked.openItems.map((i: { num: number }) => i.num)).toEqual([1]);
    expect(JSON.parse(readFileSync(join(p.cwd, "package.json"), "utf8")).version).toBe("1.0.0");
  });

  test("close-then-release in one response still works", async () => {
    const p = await project("rel-ok");
    writeFileSync(join(p.cwd, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    await p.send(["todo", "one"], ["todo", "two"]);
    const r = await p.send(["done", "#1"], ["upcoming", "#2"], ["release:patch", "Ready"]);
    expect(r.releaseBlocked).toBeNull();
    expect(JSON.parse(readFileSync(join(p.cwd, "package.json"), "utf8")).version).toBe("1.0.1");
  });
});

describe("older history and other surfaces", () => {
  test("closures stored before numbers were recorded stay closed", async () => {
    const p = await project("legacy");
    expect(await p.open()).toEqual([3]);
  });

  test("a plan re-emitted without checkboxes leaves no step open behind it", async () => {
    const p = await project("no-boxes");
    await p.send(["doc:plan", "Check\n- [ ] one"]);
    await p.send(["doc:plan", "Check\nprose only"]);
    expect(await p.open()).toEqual([]);
  });

  test("an imported release does not bring its list of written files", async () => {
    const p = await project("import-release");
    const res = await fetch(`${BASE}/api/project-import`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      kind: "devlog-project-export", schemaVersion: 1, exportedAt: "2026-01-01", project: "import-release",
      profile: { name: "import-release", path: "" }, plans: [], events: [], worklog: [], archive: { events: {}, undone: {} },
      tags: [{ id: "rel", project: "import-release", tag: "release", content: "v1.0.1 — x", timestamp: "2026-01-01T00:00:00.000Z",
        prevVersion: "1.0.0", bumped: [{ file: "../package.json", from: "1.0.0", to: "1.0.1" }] }] }) });
    expect(res.status).toBe(200);
    const rel = (await p.data()).tags.find(t => t.tag === "release");
    expect([rel?.prevVersion, rel?.bumped]).toEqual(["1.0.0", undefined]);
  });

  test("an imported closer never closes a local item it does not name", async () => {
    const p = await project("import");
    await p.send(["todo", "local work"]);
    const bundle = (tag: object) => ({ kind: "devlog-project-export", schemaVersion: 1, exportedAt: "2026-01-01", project: "import",
      profile: { name: "import", path: "" }, plans: [], events: [], worklog: [], archive: { events: {}, undone: {} },
      tags: [{ project: "import", tag: "done", timestamp: new Date().toISOString(), ...tag }] });
    for (const tag of [{ id: "r1", content: "#1" }, { id: "r2", content: "their work", closes: [1] }]) {
      const res = await asJson(await fetch(`${BASE}/api/project-import`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bundle(tag)) }));
      expect(res.unresolvedRefs).toBe(1);
    }
    expect(await p.open()).toEqual([1]);
  });
});

// Each plan used to be tried for a text match AND for the phase code in the text before
// the next plan was looked at: `-(dropped) Review P1 notes` deleted every P1 step of an
// earlier plan and left the step it named open (external review, batch 56 #1).
describe("text that names an item is never read as a phase", () => {
  const FIRST = "first\n### P1\n- [ ] One\n- [ ] Two", SECOND = "second\n### P2\n- [ ] Review P1 notes\n- [ ] Move P1 into P2";
  const plans = async (p: Awaited<ReturnType<typeof project>>) => (await p.data()).plans
    .map(x => [x.title, ...x.steps.map(s => s.completed ? "done" : s.dropped ? "dropped" : "open")]).sort();
  const firstMd = async (p: Awaited<ReturnType<typeof project>>) =>
    readFileSync((await p.data()).plans.find(x => x.title === "first")?.file_path ?? "", "utf8");

  for (const [verb, state] of [["dropped", "dropped"], ["done", "done"]] as const) {
    test(`-(${verb}) a step of a later plan, sent twice`, async () => {
      const p = await project(`phase-text-${verb}`);
      await p.send(["doc:plan", FIRST]);
      await p.send(["doc:plan", SECOND]);
      await p.send([verb, "Review P1 notes"]);
      expect(await plans(p)).toEqual([["first", "open", "open"], ["second", state, "open"]]);
      await p.send([verb, "Review P1 notes"]);   // already closed: still that step's name
      expect(await plans(p)).toEqual([["first", "open", "open"], ["second", state, "open"]]);
      expect(await firstMd(p)).toContain("- [ ] One");
      expect(await firstMd(p)).toContain("- [ ] Two");
    });
  }

  test("a step naming two phases closes without an «ambiguous» refusal", async () => {
    const p = await project("phase-two");
    await p.send(["doc:plan", FIRST]);
    await p.send(["doc:plan", SECOND]);
    expect((await p.send(["done", "Move P1 into P2"])).rejections).toEqual([]);
    expect(await plans(p)).toEqual([["first", "open", "open"], ["second", "open", "done"]]);
  });

  test("a todo whose words mention a phase closes alone", async () => {
    const p = await project("phase-todo");
    await p.send(["doc:plan", FIRST]);
    await p.send(["todo", "Review P1 notes"]);
    await p.send(["done", "Review P1 notes"]);
    expect(await p.open()).toEqual([1, 2]);
  });

  test("the phase code itself still closes its phase", async () => {
    const p = await project("phase-bare");
    await p.send(["doc:plan", SECOND]);
    await p.send(["doc:plan", FIRST]);
    await p.send(["done", "P1"]);
    expect(await plans(p)).toEqual([["first", "done", "done"], ["second", "open", "open"]]);
  });
});
