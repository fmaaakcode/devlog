// The Stop hook's release guard sorted closers into hand-written buckets that knew
// neither `bug fix:interim`, nor `dropped` on a bug, nor a bare `done 1`: it refused
// the release — and held back the closer itself — in a reply the server accepts
// (external review, batch 58 #4). Each reply goes through both and must end alike.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { checkClosures } from "../src/closure-check";
import type { DevLogData } from "../src/types";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18948, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-parity-"));
let server: Subprocess;
beforeAll(async () => {
  mkdirSync(join(root, "data"));
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

let n = 0;
type Row = [tag: string, content: string];
/** Opens the items, sends one reply by the given path, and reports what was left. */
async function run(via: "hook" | "api", openers: Row[], reply: Row[]) {
  const name = `par${n++}`, cwd = join(root, name);
  mkdirSync(cwd);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = (rows: Row[]) => fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, session_id: "s", entries: rows.map(([tag, content]) => ({ tag, content })) }),
  });
  await send(openers);
  if (via === "api") await send(reply);
  else await runHook(PORT, { hook_event_name: "Stop", session_id: `h${n}`, cwd, last_assistant_message: `ok\n\n${reply.map(([t, c]) => `-(${t}) ${c}`).join("\n")}` },
    { DEVLOG_HOOK_STATE_DIR: join(cwd, "state") });
  const open = (await asJson(await fetch(`${BASE}/api/open-items?cwd=${encodeURIComponent(cwd)}`))).items
    .filter((i: { upcoming?: boolean }) => !i.upcoming).map((i: { num: number }) => i.num).sort();
  const tags = (await asJson<DevLogData>(await fetch(`${BASE}/api/data`))).tags.filter(t => t.project === name);
  return { open, released: tags.some(t => t.tag === "release") };
}

const PLAN: Row = ["doc:plan", "Billing\n# Billing\n\n## P1\n- [ ] export invoices\n- [ ] send them"];
const BUG: Row = ["bug found", "totals are wrong"], TODO: Row = ["todo", "export invoices"];
const CASES: Array<[name: string, opener: Row, closers: Row[], ships: boolean]> = [
  ["interim fix of a bug", BUG, [["bug fix:interim", "#1 hides the bad row for now"]], true],
  ["withdrawn bug", BUG, [["dropped", "#1 misread the report"]], true],
  ["bare number on a todo", TODO, [["done", "1"]], true],
  ["full fix", BUG, [["bug fix", "#1 the sum skipped the last row"]], true],
  ["deferred todo", TODO, [["upcoming", "#1"]], true],
  ["both plan steps", PLAN, [["done", "#1 #2"]], true],
  ["wrong verb", BUG, [["done", "#1"]], false],
  ["security is never withdrawn", ["security", "token in the log"], [["dropped", "#1"]], false],
  ["one step deferred, its sibling still open", PLAN, [["upcoming", "#1"]], false],
];
for (const [name, opener, closers, ships] of CASES) {
  test(`${name}: hook and server agree`, async () => {
    const reply: Row[] = [...closers, ["release", "v1.0.0 — first"]];
    const [hook, api] = [await run("hook", [opener], reply), await run("api", [opener], reply)];
    expect({ hook: hook.released, api: api.released }).toEqual({ hook: ships, api: ships });
    if (ships) expect([hook.open, api.open]).toEqual([[], []]);
  });
}

test("the unclosed-work check counts the same closers", () => {
  const item = { num: 1, tag: "bug found", content: "export monthly customer invoices" };
  const ask = (tag: string, content: string) => checkClosures(
    [{ tag: "built", content: item.content }, { tag, content }], [item]).unclosed.length;
  expect(ask("built", "something else")).toBe(1);
  expect([ask("bug fix:interim", "#1 stopgap"), ask("dropped", "#1 misread"), ask("bug fix", "1")]).toEqual([0, 0, 0]);
});
