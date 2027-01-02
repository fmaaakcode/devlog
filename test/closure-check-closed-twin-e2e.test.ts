// Two similar todos, the right one closed — and the hook then demanded the other one
// too: it looks only at what is STILL open, so the closed item the work was about was
// no longer a candidate (external review, batch 58 #6). Real server and Stop hook.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { checkClosures } from "../src/closure-check";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18949, BASE = `http://127.0.0.1:${PORT}`;
const EAST = "deploy production payment worker east", WEST = "deploy production payment worker west";
const root = mkdtempSync(join(tmpdir(), "devlog-twin-"));
let server: Subprocess;
beforeAll(async () => {
  mkdirSync(join(root, "data"));
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

let n = 0;
async function project(...todos: string[]) {
  const cwd = join(root, `twin${n++}`), session_id = `h${n}`, file = join(cwd, "t.jsonl");
  mkdirSync(cwd);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  if (todos.length) await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, session_id: "s", entries: todos.map(content => ({ tag: "todo", content })) }),
  });
  // One user turn; each call appends a reply, the way a continuation re-reads the turn.
  const rows: unknown[] = [{ type: "user", uuid: `u${n}`, message: { role: "user", content: "go" } }];
  const reply = async (text: string) => {
    rows.push({ type: "assistant", uuid: `a${rows.length}`, message: { role: "assistant", content: [{ type: "text", text }] } });
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n"));
    return (await runHook(PORT, { hook_event_name: "Stop", session_id, cwd, transcript_path: file, last_assistant_message: text, stop_hook_active: rows.length > 2 },
      { DEVLOG_HOOK_STATE_DIR: join(cwd, "state") })).out;
  };
  const open = async (): Promise<number[]> => (await asJson(await fetch(`${BASE}/api/open-items?cwd=${encodeURIComponent(cwd)}`))).items.map((i: { num: number }) => i.num);
  return { reply, open };
}

test("the work's own item was closed by number: its twin is not demanded", async () => {
  const p = await project(EAST, WEST);
  expect(await p.reply(`ok\n\n-(built) ${WEST}\n-(done) #2`)).not.toContain("closure-check");
  expect(await p.open()).toEqual([1]);
});

test("the same for an item opened and closed in this reply, and on the continuation", async () => {
  const p = await project(EAST);
  expect(await p.reply(`ok\n\n-(todo) ${WEST}\n-(built) ${WEST}\n-(done) rolled out`)).not.toContain("closure-check");
  expect(await p.reply("more\n\n-(note) a second reply in the same turn")).not.toContain("closure-check");
  expect(await p.open()).toEqual([1]);
});

test("more than ten items closed in one reply", async () => {
  const others = Array.from({ length: 12 }, (_, i) => `separate chore ${"abcdefghijkl"[i]}${i}${i}`);
  const p = await project(EAST, WEST, ...others);
  expect(await p.reply(`ok\n\n-(built) ${WEST}\n-(done) #2 ${others.map((_, i) => `#${i + 3}`).join(" ")}`)).not.toContain("closure-check");
});

test("the twin that WAS built and not closed is still demanded", async () => {
  const p = await project(EAST, WEST);
  const out = await p.reply(`ok\n\n-(built) ${EAST}\n-(done) #2`);
  expect(out).toContain("closure-check");
  expect(out).toContain("-(done) #1");
});

const AT = (h: number) => `2027-01-02T${String(h).padStart(2, "0")}:00:00.000Z`;
test("an item reopened after the closure is its own work", () => {
  const r = checkClosures([{ tag: "built", content: WEST }], [{ num: 9, tag: "todo", content: WEST, openedAt: AT(5) }],
    [{ num: 2, text: WEST, closedAt: AT(4) }]);
  expect(r.unclosed.map(m => m.item.num)).toEqual([9]);
});

test("two different names in backticks warn instead of blocking", () => {
  const ask = (built: string, item: string) => {
    const r = checkClosures([{ tag: "built", content: built }], [{ num: 1, tag: "todo", content: item }]);
    return [r.unclosed.length, r.warnings.length];
  };
  const on = (name: string) => `deploy production payment worker \`${name}\``;
  expect(ask(on("west"), on("east"))).toEqual([0, 1]);
  expect(ask(on("east"), on("east"))).toEqual([1, 0]);
  expect(ask(`${on("east")} with \`retry()\``, on("east"))).toEqual([1, 0]);
  expect(ask(on("east"), "deploy production payment worker")).toEqual([1, 0]);
});
