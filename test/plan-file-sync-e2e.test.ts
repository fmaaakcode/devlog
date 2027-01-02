// A plan lives twice — in the log and in its .md file — and each test here is a way the
// two used to part, or a way a plan was read wrong (external review, batch 56 #4–#9).
// Driven through the real server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Subprocess } from "bun";
import type { DevLogData } from "../src/types";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18951, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-plan-file-"));
let server: Subprocess;
beforeAll(async () => {
  mkdirSync(join(root, "data"));
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

let n = 0;
async function project() {
  const name = `pf${n++}`, cwd = join(root, name);
  mkdirSync(cwd);
  const post = (path: string, body: unknown) => fetch(`${BASE}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = async (...rows: Array<[string, string]>) =>
    asJson(await post("/api/tags", { cwd, session_id: "s", entries: rows.map(([tag, content]) => ({ tag, content })) }));
  const data = async () => {
    const d = await asJson<DevLogData>(await fetch(`${BASE}/api/data`));
    return { tags: d.tags.filter(t => t.project === name), plan: d.plans.filter(p => p.project === name)[0] };
  };
  const steps = async () => (await data()).plan.steps.map(s => [s.text, s.completed ? "done" : s.dropped ? "dropped" : "open"]);
  const file = async () => (await data()).plan.file_path;
  const md = async () => readFileSync(await file(), "utf8");
  return { cwd, post, send, data, steps, file, md };
}
const reasons = (r: Record<string, any>): string[] => r.rejections.map((x: { reason: string }) => x.reason);

describe("steps that differ only inside backticks (#4)", () => {
  const PLAN = "Check\n- [ ] Run `alpha`\n- [ ] Run `beta`";
  for (const [verb, state] of [["done", "done"], ["dropped", "dropped"]] as const) {
    test(`-(${verb}) the full text closes the one it names`, async () => {
      const p = await project();
      await p.send(["doc:plan", PLAN]);
      await p.send([verb, "Run `beta`"]);
      expect(await p.steps()).toEqual([["Run `alpha`", "open"], ["Run `beta`", state]]);
      expect(await p.md()).toContain("- [ ] Run `alpha`");
      expect(await p.md()).not.toContain("- [ ] Run `beta`");
    });
  }

  test("text whose code was lost on the way fits both: nothing closes, and it says so", async () => {
    const p = await project();
    await p.send(["doc:plan", PLAN]);
    const r = await p.send(["done", "Run"]);
    expect(reasons(r)).toEqual(["ambiguous-text"]);
    expect(r.rejections[0].detail).toContain("#1");
    expect(r.rejections[0].detail).toContain("#2");
    expect((await p.steps()).map(s => s[1])).toEqual(["open", "open"]);
    expect((await p.data()).tags.some(t => t.tag === "done")).toBe(false);
  });

  test("the same text still finds a single step", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n- [ ] Build `alpha` now\n- [ ] Ship"]);
    await p.send(["done", "Build now"]);
    expect((await p.steps()).map(s => s[1])).toEqual(["done", "open"]);
    expect(await p.md()).toContain("- [x] Build `alpha` now");
  });
});

describe("a closed step whose file was not updated says so (#5)", () => {
  test("the line was reworded by hand", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n- [ ] Task\n- [ ] Other"]);
    writeFileSync(await p.file(), (await p.md()).replace("Task", "Task, reworded"));
    const r = await p.send(["done", "#1"]);
    expect(r.closed.map((c: { num: number }) => c.num)).toEqual([1]);   // the work IS done: the log keeps it
    expect(reasons(r)).toEqual(["plan-file-not-updated"]);
    expect(r.rejections[0].detail).toContain("#1");
    expect(await p.md()).toContain("- [ ] Task, reworded");
  });

  test("only the code in the line changed: another step's box is not ticked", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n- [ ] Run `alpha`\n- [ ] Run `beta`"]);
    writeFileSync(await p.file(), (await p.md()).replace("- [ ] Run `alpha`\n", ""));
    expect(reasons(await p.send(["done", "#1"]))).toEqual(["plan-file-not-updated"]);
    expect(await p.md()).toContain("- [ ] Run `beta`");
  });

  test("the save itself fails; a whole phase is one notice", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n### P1\n- [ ] One\n- [ ] Two"]);
    const block = join(dirname(await p.file()), ".unfinished.json");
    mkdirSync(block);   // the writer's own note cannot be written
    const r = await p.send(["done", "P1"]);
    rmSync(block, { recursive: true });
    expect(reasons(r)).toEqual(["plan-file-not-updated"]);
    expect(r.rejections[0].detail).toContain("#1");
    expect(r.rejections[0].detail).toContain("#2");
  });

  test("a box already ticked by hand, and a normal closure, are silent", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n- [ ] Task\n- [ ] Other\n- [ ] Third"]);
    writeFileSync(await p.file(), (await p.md()).replace("- [ ] Task", "- [x] Task"));
    expect(reasons(await p.send(["done", "#1"]))).toEqual([]);
    expect(reasons(await p.send(["done", "#2"]))).toEqual([]);
    expect(reasons(await p.send(["dropped", "#3"]))).toEqual([]);
    expect(await p.md()).toBe("- [x] Task\n- [x] Other");
  });
});

test("a cut-off or mistyped «upcoming» body changes nothing (#6)", async () => {
  const p = await project();
  await p.send(["doc:plan", "Check\n- [ ] Task"]);
  const path = `/api/plan/${(await p.data()).plan.id}/upcoming`;
  for (const body of ['{"upcoming":f', "[true]", '{"upcoming":"false"}', '{"upcoming":null}']) {
    expect([body, (await p.post(path, body)).status]).toEqual([body, 400]);
    expect((await p.data()).plan.upcoming).toBeUndefined();
  }
  for (const [body, want] of [["", true], ['{"upcoming":false}', false], ["{}", true]] as const) {
    expect((await asJson(await p.post(path, body))).upcoming).toBe(want);
  }
});

test("a numbered heading in an example or a comment is no step (#7)", async () => {
  const p = await project(), file_path = join(root, "plans", "native.md");
  const content = "<!--\n# Draft title\n-->\n# Title\n### 1. real\n~~~\n### 2. example\n~~~\n<!--\n### 3. hidden\n-->\n### 4. end\n";
  await p.post("/api/plan", { cwd: p.cwd, file_path, content });
  expect((await p.data()).plan.title).toBe("Title");
  expect(await p.steps()).toEqual([["real", "open"], ["end", "open"]]);
});

describe("a comment inside a plan document (#8)", () => {
  test("its heading does not rename the phase, its box is no step", async () => {
    const p = await project();
    await p.send(["doc:plan", "Check\n### P1\n<!--\n### P9\n- [ ] Example\n-->\n- [ ] Actual"]);
    expect(await p.steps()).toEqual([["Actual", "open"]]);
    const r = await p.send(["done", "P1"]);
    expect(reasons(r)).toEqual([]);
    expect(await p.md()).toContain("- [x] Actual");
    expect(await p.md()).toContain("- [ ] Example");
  });

  test("a document with only a commented box has no steps; one wholly in a block still does", async () => {
    const p = await project(), q = await project();
    await p.send(["doc:plan", "Check\nText\n<!--\n- [ ] Example\n-->"]);
    expect((await p.data()).plan).toBeUndefined();
    await q.send(["doc:plan", "Check\n~~~\n- [ ] Real one\n~~~\n<!--\n- [ ] Example\n-->"]);
    expect(await q.steps()).toEqual([["Real one", "open"]]);
  });
});

test("the changelog and the status file name a pre-release whole (#9)", async () => {
  const p = await project();
  await p.send(["release", "v1.2.3-rc.4+build.5 — first try"]);
  await p.send(["built", "Something new"]);
  const at = `${BASE}/api/changelog/since-last-release?cwd=${encodeURIComponent(p.cwd)}`;
  expect((await asJson(await fetch(at))).sinceVersion).toBe("v1.2.3-rc.4+build.5");
  expect((await (await fetch(`${at}&format=md`)).text()).split("\n")[0]).toContain("v1.2.3-rc.4+build.5");
});
