// The two scenarios the feature was designed around, through the REAL Stop hook and
// a live server: a specialist reports a defect that is accepted, fixed and heard
// about; and a namesake project never receives a message meant for another.

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asJson, findBash, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const TEST_PORT = 18631;
const BASH = findBash();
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
const post = (url: string, body: unknown) => fetch(`${BASE}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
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

  test("mail that arrives while a session is open is announced once, with the next prompt", async () => {
    const ask = async (type: string) => (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at("alpha"))}&session_id=open-one&type=${type}`)).text();
    await ask("SessionStart");
    expect(await ask("UserPromptSubmit")).not.toContain("Inbox");
    await Bun.sleep(5);
    await reply(at("gh"), "-(fyi:alpha) published, all green");
    expect(await ask("UserPromptSubmit")).toContain("1 news");
    expect(await ask("UserPromptSubmit")).not.toContain("Inbox");
  }, 60000);

  describe.skipIf(!BASH)("mail-wait.sh, as Claude Code runs it", () => {
    const wait = (dir: string, session: string) => {
      const p = Bun.spawn([BASH as string, join(import.meta.dir, "..", "mail-wait.sh").replaceAll("\\", "/")], {
        stdin: new Blob([JSON.stringify({ session_id: session, hook_event_name: "Stop" })]), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, DEVLOG_PORT: String(TEST_PORT), CLAUDE_PROJECT_DIR: at(dir) },
      });
      return { p, done: (async () => ({ err: await new Response(p.stderr).text(), code: await p.exited }))() };
    };
    const mode = (mailAlert: unknown, project?: string) => post("/api/injection/config", { ...(project ? { project } : {}), config: { mailAlert } });

    test("leaves at once unless the user chose to be told immediately", async () => {
      expect((await wait("alpha", "w-0").done).code).toBe(0);
      expect((await mode("loud")).status).toBe(400);
      expect((await mode("now", "alpha")).status).toBe(200);
      expect((await mode(null, "alpha")).status).toBe(200);
      const c = await asJson(await fetch(`${BASE}/api/injection/config?project=alpha`));
      expect([c.effective.mailAlert, c.override]).toEqual(["prompt", {}]);
    }, 30000);

    test("a silent session wakes with the message; an older watcher of it leaves quietly", async () => {
      await mode("now", "alpha");
      const old = wait("alpha", "w-1");
      await Bun.sleep(1500);
      const live = wait("alpha", "w-1");
      expect((await old.done).code).toBe(0);
      await reply(at("gh"), "-(to:alpha) the badge — الشارة points at the old repo");
      const woke = await live.done;
      expect(woke.code).toBe(2);
      expect(woke.err).toContain("الشارة points at the old repo");
      await mode(null, "alpha");
    }, 30000);
  });

  test("a specialist that logs work without telling anyone is reminded once", async () => {
    const say = async (text: string) => (await runHook(TEST_PORT, { cwd: at("gh"), session_id: "forgetful", last_assistant_message: text, stop_hook_active: false })).out;
    expect(await say("-(note) the workflow uses an old runner")).toContain("Does any of it concern another project?");
    expect(await say("-(note) and an old cache action")).not.toContain("concern another project");
  }, 30000);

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
    const num = (await inbox("alpha")).incoming.find((m: { kind: string }) => m.kind === "report").num;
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
