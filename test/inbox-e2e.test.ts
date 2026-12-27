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
  server = startServer(dataDir, TEST_PORT, { DEVLOG_WAKE_GRACE_MS: "1500", DEVLOG_RELEASE_AUTOCHECK: "1", DEVLOG_POST_RELEASE_DISABLED: "0" });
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
    const wait = (dir: string, session: string, entrypoint = "cli") => {
      const p = Bun.spawn([BASH as string, join(import.meta.dir, "..", "mail-wait.sh").replaceAll("\\", "/")], {
        stdin: new Blob([JSON.stringify({ session_id: session, hook_event_name: "Stop" })]), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, DEVLOG_PORT: String(TEST_PORT), CLAUDE_PROJECT_DIR: at(dir), CLAUDE_CODE_ENTRYPOINT: entrypoint },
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

    test("never holds `claude -p` open, while an open conversation keeps waiting", async () => {
      await mode("now", "alpha");
      const open = wait("alpha", "p-open"), print = wait("alpha", "p-print", "sdk-cli");
      const late = Bun.sleep(8000).then(() => "still waiting");
      expect(await Promise.race([print.done, late])).toEqual({ err: "", code: 0 });
      await Bun.sleep(3000);                                     // past the server's grace
      expect(open.p.exitCode).toBeNull();
      await mode(null, "alpha");
      expect((await open.done).code).toBe(0);
    }, 30000);

    test("the release this session asked for reports back by itself — green after its steps, red with the reason", async () => {
      const ship = (dir: string, session: string) => runHook(TEST_PORT, { cwd: at(dir), session_id: session, last_assistant_message: "-(built) a thing\n-(release) first cut", stop_hook_active: false });
      const pkg = (dir: string, test: string) => {
        mkdirSync(at(dir), { recursive: true });
        writeFileSync(at(dir, "package.json"), JSON.stringify({ name: dir, version: "1.0.0", scripts: { test, build: "bun --version" } }));
      };
      pkg("shipper", "bun --version");
      pkg("breaker", "bun no-such-exporter.ts");
      await Promise.all(["shipper", "breaker"].map(async (dir) => {
        await start(at(dir));
        const asker = wait(dir, `asked-${dir}`), other = wait(dir, `other-${dir}`);
        await ship(dir, `asked-${dir}`);
        const woke = await asker.done;
        expect(woke.code).toBe(2);
        if (dir === "shipper") expect(woke.err).toMatch(/release v1\.\d+\.\d+ is recorded and its steps are done \(build\)/);
        else {
          expect(woke.err).toContain("did NOT happen");
          expect(woke.err).toContain("no-such-exporter");
        }
        expect((await other.done).code).toBe(0);            // only the session that asked
        // …and the next prompt does not say it a second time.
        const next = await (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at(dir))}&session_id=asked-${dir}&type=UserPromptSubmit`)).text();
        expect(next).not.toContain("deferred release");
      }));
    }, 60000);

    test("a cleared session nobody has written in yet, every summary off, is woken — and is told its duties", async () => {
      const dir = "gh", conf = { sessionStart: false, userPromptSubmit: false, outdatedLibs: false, describeNudge: false };
      await post("/api/injection/config", { project: dir, config: { ...conf, mailAlert: "now" } });
      const opening = await start(at(dir), true);
      expect(opening).toContain("SPECIALIST");
      expect(opening).not.toContain("<devlog-protocol>");       // the summary stays off
      const fresh = wait(dir, "cleared");                        // what the SessionStart hook runs
      await Bun.sleep(1200);
      await reply(at("alpha"), "-(to:gh) publish v2");
      const woke = await fresh.done;
      expect([woke.code, woke.err.includes("publish v2")]).toEqual([2, true]);
      // Without the wake, a session with nothing ever injected still hears it, once.
      await mode("prompt", dir);
      const say = async () => (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at(dir))}&session_id=bare&type=UserPromptSubmit`)).text();
      await say();
      await Bun.sleep(5);
      await reply(at("alpha"), "-(to:gh) publish v3");
      expect(await say()).toContain("Inbox");
      expect(await say()).not.toContain("Inbox");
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

  test("a session that becomes a specialist is told so at once, with its duties", async () => {
    const out = await reply(at("home", "twin"), "-(role) specialist: watches the server");
    expect(out).toContain("registered as a specialist: watches the server");
    expect(out).toContain("Never fix another project's code");
    expect(await reply(at("home", "twin"), "-(role) project")).toContain("now an ordinary project");
  }, 30000);

  test("a role changed from the page reaches the open session once", async () => {
    const say = async (type: string) => (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at("alpha"))}&session_id=role-open&type=${type}`)).text();
    await say("SessionStart");
    await Bun.sleep(5);
    expect((await post("/api/project/alpha/role", { kind: "specialist", desc: "runs the router" })).status).toBe(200);
    expect(await say("UserPromptSubmit")).toContain("registered as a specialist: runs the router");
    expect(await say("UserPromptSubmit")).not.toContain("registered as a specialist");
    await post("/api/project/alpha/role", { kind: "project" });
  }, 30000);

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
