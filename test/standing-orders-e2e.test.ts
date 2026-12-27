// The case the feature was built for, on a live server through the real hooks: the
// user tells the GitHub folder once «upload every release», ships from another
// folder, and the silent GitHub session is woken with the order — no question asked.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asJson, findBash, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18677;
const BASH = findBash();
const BASE = `http://127.0.0.1:${PORT}`;
let dataDir: string, root: string, server: Subprocess;
let turn = 0;
const at = (p: string) => join(root, p);
const post = (url: string, body: unknown) => fetch(`${BASE}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const start = async (dir: string) => (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at(dir))}&session_id=s-${++turn}&type=SessionStart`)).text();
/** A finished turn with the words that opened it, read from a transcript as live. */
async function reply(dir: string, prompt: string, text: string): Promise<string> {
  const file = join(root, `t-${++turn}.jsonl`);
  writeFileSync(file, [
    { type: "user", uuid: `u-${turn}`, message: { role: "user", content: prompt } },
    { type: "assistant", uuid: `a-${turn}`, message: { role: "assistant", content: [{ type: "text", text }] } },
  ].map(l => JSON.stringify(l)).join("\n"));
  return (await runHook(PORT, { cwd: at(dir), session_id: `ord-${turn}`, transcript_path: file, stop_hook_active: false })).out;
}
const orders = async (p: string) => (await asJson(await fetch(`${BASE}/api/orders/${p}`))).orders;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "ord-data-"));
  root = mkdtempSync(join(tmpdir(), "ord-"));
  for (const p of ["app", "gh"]) mkdirSync(at(p));
  writeFileSync(join(at("app"), "package.json"), JSON.stringify({ name: "app", version: "1.0.0", scripts: { build: "bun --version" } }));
  server = startServer(dataDir, PORT, { DEVLOG_WAKE_GRACE_MS: "1500", DEVLOG_POST_RELEASE_DISABLED: "0", DEVLOG_RELEASE_AUTOCHECK: "1" });
  await waitForServer(BASE);
  for (const p of ["app", "gh"]) await start(p);
});
afterAll(async () => {
  await stopServer(server);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("standing orders (E2E)", () => {
  test("a woken turn cannot give an order; the user's turn can, and is told so", async () => {
    expect(await reply("gh", "<task-notification>\n<summary>Stop hook feedback</summary>", "-(order:release) push it")).toContain("only the user changes standing orders");
    expect(await orders("gh")).toEqual([]);
    expect(await reply("gh", "always upload any project's release", "Done.\n\n-(order:release) upload it the usual way")).toContain("standing order saved: #1");
    expect(await start("app")).toContain("DevLog tells gh by itself");
  }, 30000);

  test.skipIf(!BASH)("a release wakes the silent listener with the order, after its steps", async () => {
    const p = Bun.spawn([BASH as string, join(import.meta.dir, "..", "mail-wait.sh").replaceAll("\\", "/")], {
      stdin: new Blob([JSON.stringify({ session_id: "gh-open", hook_event_name: "Stop" })]), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, DEVLOG_PORT: String(PORT), CLAUDE_PROJECT_DIR: at("gh"), CLAUDE_CODE_ENTRYPOINT: "cli" },
    });
    const err = new Response(p.stderr).text();
    await Bun.sleep(1000);
    await reply("app", "ship it", "-(built) a thing\n-(release) first cut");
    expect(await p.exited).toBe(2);
    expect(await err).toMatch(/release v1\.\d+\.\d+ of app, recorded by DevLog itself/);
    expect(await err).toContain("upload it the usual way");
    expect(await start("gh")).not.toContain("carry it out now");     // handed over once
  }, 60000);

  test("the page: add, pause, remove; «do» is never for every project at once", async () => {
    const add = await asJson(await post("/api/orders/app", { on: "report", from: at("gh"), text: "check it first" }));
    expect(add.orders).toMatchObject([{ on: "report", from: "gh", text: "check it first", off: false }]);
    const num = add.orders[0].num;
    expect((await asJson(await post(`/api/orders/app/${num}`, { action: "pause" }))).orders[0].off).toBe(true);
    expect((await asJson(await post(`/api/orders/app/${num}`, { action: "remove" }))).orders).toEqual([]);
    expect((await post(`/api/orders/app/${num}`, { action: "remove" })).status).toBe(404);
    expect((await post("/api/orders/app", { on: "whenever", text: "x" })).status).toBe(400);
    const cfg = (config: object, project?: string) => post("/api/injection/config", { project, config });
    expect((await cfg({ mailAction: "do" })).status).toBe(400);
    expect((await cfg({ mailAction: "do" }, "app")).status).toBe(200);
    expect((await asJson(await fetch(`${BASE}/api/injection/config?project=app`))).effective.mailAction).toBe("do");
    expect((await cfg({ mailSend: "loud" }, "app")).status).toBe(400);
    expect((await cfg({ mailSend: "send" }, "app")).status).toBe(200);
    expect((await cfg({ mailAction: null, mailSend: null }, "app")).status).toBe(200);
    expect((await asJson(await fetch(`${BASE}/api/injection/config?project=app`))).override).toEqual({});
  }, 30000);
});
