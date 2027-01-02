// A closer written as text, not `#N`, closed every open item worded that way: one
// `-(dropped) X` withdrew todo #1 AND bug #2 with no word about either (external
// review, batch 58 #3). Text that fits two KINDS of item now closes nothing and the
// reply names the numbers. Driven through the real server and Stop hook.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { DevLogData } from "../src/types";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18947, BASE = `http://127.0.0.1:${PORT}`, X = "export the monthly invoices";
const root = mkdtempSync(join(tmpdir(), "devlog-ambiguous-"));
let server: Subprocess;
beforeAll(async () => {
  mkdirSync(join(root, "data"));
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

let n = 0;
async function project() {
  const name = `amb${n++}`, cwd = join(root, name);
  mkdirSync(cwd);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = async (...rows: Array<[string, string]>) => asJson(await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, session_id: "s", entries: rows.map(([tag, content]) => ({ tag, content })) }),
  }));
  const open = async (): Promise<number[]> => (await asJson(await fetch(`${BASE}/api/open-items?cwd=${encodeURIComponent(cwd)}`)))
    .items.map((i: { num: number }) => i.num).sort();
  const tags = async () => (await asJson<DevLogData>(await fetch(`${BASE}/api/data`))).tags.filter(t => t.project === name);
  const stop = (msg: string) => runHook(PORT, { hook_event_name: "Stop", session_id: `h${n}`, cwd, last_assistant_message: msg },
    { DEVLOG_HOOK_STATE_DIR: join(cwd, "state") });
  return { send, open, tags, stop };
}
const reasons = (r: Record<string, any>): string[] => r.rejections.map((x: { reason: string }) => x.reason);

test("dropped text that fits a todo and a bug closes neither and names both", async () => {
  const p = await project();
  await p.send(["todo", X], ["bug found", X]);
  const r = await p.send(["dropped", `Export the  monthly \`invoices\``]);
  expect(reasons(r)).toEqual(["ambiguous-text"]);
  expect(r.rejections[0].detail).toContain("#1");
  expect(r.rejections[0].detail).toContain("#2");
  expect(await p.open()).toEqual([1, 2]);
  expect(await p.tags()).toHaveLength(2);
  // The number it asked for settles it, and the other item stays.
  expect(reasons(await p.send(["dropped", "#1"]))).toEqual([]);
  expect(await p.open()).toEqual([2]);
  // One item left with that wording: the text names it alone.
  expect(reasons(await p.send(["dropped", X]))).toEqual([]);
  expect(await p.open()).toEqual([]);
});

test("the same when all three lines come in one reply, and the hook says so", async () => {
  const p = await project();
  const h = await p.stop(`ok\n\n-(todo) ${X}\n-(bug found) ${X}\n-(dropped) ${X}`);
  expect(await p.open()).toEqual([1, 2]);
  expect(h.out).toContain("ambiguous-text");
});

for (const verb of ["done", "dropped"]) {
  test(`-(${verb}) text that fits a todo and a plan step`, async () => {
    const p = await project();
    await p.send(["doc:plan", `Billing\n# Billing\n\n## P1\n- [ ] ${X}\n- [ ] send them`]);
    await p.send(["todo", X]);
    const before = await p.open();
    expect(before).toHaveLength(3);
    expect(reasons(await p.send([verb, X]))).toEqual(["ambiguous-text"]);
    expect(await p.open()).toEqual(before);
  });
}

test("text that fits one kind still closes", async () => {
  const p = await project();
  await p.send(["todo", X], ["bug found", X]);
  expect(reasons(await p.send(["bug fix", X]))).toEqual([]);   // no todo takes this verb
  expect(await p.open()).toEqual([1]);
  expect(reasons(await p.send(["done", X]))).toEqual([]);
  expect(await p.open()).toEqual([]);
  await p.send(["security:own", X], ["security:dep", X]);      // the scanner's own wording: one kind
  expect(reasons(await p.send(["security fix", X]))).toEqual([]);
  expect(await p.open()).toEqual([]);
});
