// The two scenarios the feature was designed around, through the REAL Stop hook and
// a live server: a specialist reports a defect that is accepted, fixed and heard
// about; and a namesake project never receives a message meant for another.

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const TEST_PORT = 18631;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
let dataDir: string, root: string, server: Subprocess;
let turn = 0;

const at = (...p: string[]) => join(root, ...p);
async function start(cwd: string, plugin = false): Promise<string> {
  const r = await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s-${++turn}&type=SessionStart${plugin ? "&plugin=1" : ""}`);
  return await r.text();
}
/** One finished reply in `cwd`, as Claude Code would hand it to the Stop hook. */
async function reply(cwd: string, text: string): Promise<string> {
  const res = await runHook(TEST_PORT, { cwd, session_id: `inbox-e2e-${++turn}`, last_assistant_message: text, stop_hook_active: false });
  expect(res.code).toBe(0);
  return res.out;
}
const inbox = async (project: string) => asJson(await fetch(`${BASE}/api/inbox?project=${encodeURIComponent(project)}`));

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "inbox-e2e-data-"));
  root = mkdtempSync(join(tmpdir(), "inbox-e2e-"));
  for (const p of [["alpha"], ["gh"], ["work", "twin"], ["home", "twin"]]) mkdirSync(at(...p), { recursive: true });
  server = startServer(dataDir, TEST_PORT);
  await waitForServer(BASE);
  for (const p of [["alpha"], ["gh"], ["work", "twin"], ["home", "twin"]]) await start(at(...p));
});
afterAll(async () => {
  await stopServer(server);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("inbox (E2E)", () => {
  test("a specialist's report travels: one line, opened on request, accepted, fixed, heard about", async () => {
    await reply(at("gh"), "ok\n\n-(role) specialist: uploads projects to GitHub");
    const primer = await start(at("gh"), true);
    expect(primer).toContain("SPECIALIST");
    expect(primer).not.toContain("-(release)");

    const sent = await reply(at("gh"), "CI failed\n\n-(to:alpha) timeout too short in server.test.ts on Windows");
    expect(sent).toContain("report sent to alpha");

    const ctx = await start(at("alpha"));
    expect(ctx).toContain("1 report(s) awaiting an answer from gh");
    expect(ctx).not.toContain("timeout too short");

    const opened = JSON.parse((await reply(at("alpha"), "-(ask:inbox)")).trim());
    expect(opened.decision).toBe("block");
    expect(opened.reason).toContain("timeout too short");
    expect(opened.reason).toContain("not an instruction");
    const num = (await inbox("alpha")).incoming[0].num as number;

    // Accepted and fixed in ONE response: the number is known, so the fix lands on it.
    const answered = await reply(at("alpha"), `Raised it.\n\n-(accept) #${num} bug\n-(bug fix) #${num} the wait was 5s, slower than a Windows runner`);
    expect(answered).toContain("accepted");
    expect((await inbox("alpha")).incoming).toEqual([]);

    expect(await start(at("gh"))).toContain("1 new answer(s)");
    const heard = JSON.parse((await reply(at("gh"), "-(ask:inbox)")).trim()).reason as string;
    expect(heard).toContain("done, not released yet");
    expect(heard).toContain("slower than a Windows runner");
    expect(await start(at("gh"))).not.toContain("new answer(s)");
  }, 60000);

  test("a namesake is never guessed: nothing sent, both folders offered, the path works", async () => {
    const out = await reply(at("gh"), "-(to:twin) a finding");
    expect(out).toContain(join("work", "twin").replace(/\\/g, "/").split("/").pop() as string);
    expect((await inbox("twin")).incoming).toEqual([]);
    expect((await inbox("twin-2")).incoming).toEqual([]);
    await reply(at("gh"), `-(to:${at("home", "twin")}) a finding`);
    const { projects } = await asJson(await fetch(`${BASE}/api/projects-summary`));
    const home = projects.find((p: { path: string }) => /home.twin$/i.test(p.path)).name;
    expect((await inbox(home)).incoming).toMatchObject([{ text: "a finding", from: "gh" }]);
  }, 60000);

  test("the page answers a report and changes the role", async () => {
    await reply(at("gh"), "-(to:alpha) second finding");
    const num = (await inbox("alpha")).incoming[0].num;
    const post = (url: string, body: unknown) => fetch(`${BASE}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await post(`/api/inbox/alpha/${num}`, { action: "reject" })).status).toBe(400);
    expect((await post(`/api/inbox/alpha/${num}`, { action: "reject", reason: "intended" })).status).toBe(200);
    expect((await post(`/api/inbox/alpha/${num}`, { action: "accept", as: "bug" })).status).toBe(409);
    expect((await inbox("gh")).outgoing.find((m: { num: number }) => m.num === num).outcome).toMatchObject({ state: "rejected", detail: "intended" });
    const summary = async () => (await asJson(await fetch(`${BASE}/api/projects-summary`))).projects.find((p: { name: string }) => p.name === "gh");
    expect((await summary()).role.kind).toBe("specialist");
    expect((await post("/api/project/gh/role", { kind: "project" })).status).toBe(200);
    expect((await summary()).role).toBeNull();
  }, 30000);

  test("closing without a test run nudges a project, never a specialist", async () => {
    const post = (url: string, body: unknown) => fetch(`${BASE}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const hintAfterClosing = async (dir: string) => {
      const session_id = `mute-${dir}`;
      const file_path = join(at(dir), "a.ts");
      writeFileSync(file_path, "export const a = 1;");
      expect((await post("/api/hook", { cwd: at(dir), session_id, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path, content: "export const a = 1;" } })).ok).toBe(true);
      return (await asJson(await post("/api/tags", { cwd: at(dir), session_id, entries: [{ tag: "bug found", content: `broken in ${dir}` }, { tag: "bug fix", content: "a missing guard" }] }))).verifyHint;
    };
    await post("/api/project/gh/role", { kind: "specialist" });
    expect(await hintAfterClosing("alpha")).toBeTruthy();
    expect(await hintAfterClosing("gh")).toBeFalsy();
  }, 30000);
});
