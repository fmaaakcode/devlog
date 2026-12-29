// The real Stop hook: whose words and whose project a reply belongs to.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";
import type { DevLogData } from "../src/types";

const PORT = 18945, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-turn-id-"));
let server: Subprocess;
beforeAll(async () => { server = startServer(join(root, "data"), PORT); await waitForServer(BASE); });
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

const all = async () => asJson<DevLogData>(await fetch(`${BASE}/api/data`));
async function open(name: string) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  return cwd;
}

test("two projects sending the same words under one session id both keep them", async () => {
  const sid = `same-${crypto.randomUUID()}`;
  for (const n of ["one", "two"]) {
    const r = await runHook(PORT, { cwd: await open(n), session_id: `${sid}`, last_assistant_message: "ok\n\n-(todo) the same words", stop_hook_active: false });
    expect(r.out).not.toContain("error");
    await Bun.sleep(50);
  }
  expect((await all()).tags.filter(t => t.content === "the same words").map(t => t.project).sort()).toEqual(["one", "two"]);
});

test("a picture sent without words does not borrow the previous request", async () => {
  const cwd = await open("pic");
  const tx = join(root, "tx.jsonl");
  const user = (uuid: string, content: unknown) => ({ type: "user", uuid, message: { role: "user", content } });
  const say = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
  writeFileSync(tx, [user("u1", "first request"), say("a1", "ok"), user("u2", [{ type: "image", source: {} }]), say("a2", "seen\n\n-(note) from the picture")]
    .map(l => JSON.stringify(l)).join("\n"));
  await runHook(PORT, { cwd, session_id: `pic-${crypto.randomUUID()}`, transcript_path: tx, stop_hook_active: false });
  const d = await all();
  expect(d.tags.some(t => t.content === "from the picture")).toBe(true);
  expect(JSON.stringify(d.prompts ?? [])).not.toContain("first request");
});
