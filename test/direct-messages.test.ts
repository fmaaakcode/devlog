// The record of messages sent with Claude Code's own SendMessage (src/direct-messages.ts).
// Invariant: it is a RECORD. It shows on the messages page of both projects and
// nowhere else: no count, no alert, no standing order, no number.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderOf, parseDirect, type SessionAddress } from "../src/direct-messages";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";

// The payload Claude Code 2.1.x really sends (captured 2026-12-26).
const payload = (to: string, message: unknown, id: string, response: unknown = { success: true, msg_id: "m" }) => ({
  hook_event_name: "PostToolUse", tool_name: "SendMessage", session_id: "s1", tool_use_id: id,
  tool_input: { to, summary: "x", message }, tool_response: response,
});

describe("reading the call", () => {
  test("a delivered text is taken; a failed one and a protocol object are not", () => {
    expect(parseDirect(payload("github-62", " hi ", "t1"))).toEqual({ to: "github-62", text: "hi", id: "direct-t1" });
    expect(parseDirect(payload("github-62", "hi", "t2", { success: false }))).toBeNull();
    expect(parseDirect(payload("github-62", "hi", "t3", [{ type: "text", text: "{\"success\":false}" }]))).toBeNull();
    expect(parseDirect(payload("github-62", { type: "shutdown_request" }, "t4"))).toBeNull();
    expect(parseDirect({ ...payload("a", "hi", "t5"), tool_name: "Bash" })).toBeNull();
  });
  test("a name or session id gives the folder; the live holder of a reused name wins", () => {
    const s = (name: string, cwd: string, at: number): SessionAddress => ({ name, cwd, at, sessionId: `id-${cwd}` });
    const all = [s("gh-1", "X:/old", 1), s("gh-1", "X:/new", 2)];
    expect(folderOf(all, "gh-1")).toBe("X:/new");
    expect(folderOf(all, "gh-1 [ab12]")).toBe("X:/new");
    expect(folderOf(all, "id-X:/old")).toBe("X:/old");
    expect(folderOf(all, "Explore")).toBeNull();
    expect(folderOf(all, "")).toBeNull();
  });
  test("the plugin listens to the tool", () => {
    const hooks = JSON.parse(readFileSync(join(import.meta.dir, "../hooks/hooks.json"), "utf8")).hooks;
    expect(hooks.PostToolUse.some((h: { matcher?: string }) => h.matcher?.split("|").includes("SendMessage"))).toBe(true);
  });
});

describe("through the server", () => {
  const PORT = 18647, BASE = `http://127.0.0.1:${PORT}`;
  let root: string, server: Subprocess;
  const at = (...p: string[]) => join(root, ...p);
  const hook = async (cwd: string, body: object) => asJson(await fetch(`${BASE}/api/hook`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd, ...body }),
  }));
  const inbox = async (p: string) => asJson(await fetch(`${BASE}/api/inbox?project=${p}`));
  const start = async (p: string) => await (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(at(p))}&session_id=s&type=SessionStart`)).text();

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "direct-msg-"));
    for (const d of ["data", "aljsr", "github", "other/github", "claude/sessions"]) mkdirSync(at(d), { recursive: true });
    const session = (name: string, folder: string) =>
      writeFileSync(at("claude", "sessions", `${name}.json`), JSON.stringify({ name, cwd: at(folder), sessionId: `id-${name}`, updatedAt: 1 }));
    session("github-62", "github"); session("aljsr-41", "aljsr"); session("stranger-1", "other/github");
    writeFileSync(at("claude", "sessions", "broken.json"), "{");
    server = startServer(at("data"), PORT, { CLAUDE_CONFIG_DIR: at("claude") });
    await waitForServer(BASE);
    await start("aljsr"); await start("github");
  });
  afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

  test("both projects list it, secrets blanked, and nothing waits on it", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    expect((await hook(at("aljsr"), payload("github-62", `upload v2 with ${token}`, "u1"))).recorded).toBe(true);
    for (const [p, incoming] of [["github", true], ["aljsr", false]] as const) {
      const view = await inbox(p);
      expect(view.mail).toHaveLength(1);
      expect(view.mail[0]).toMatchObject({ kind: "direct", from: "aljsr", to: "github", incoming });
      expect(view.mail[0].text).toContain("upload v2");
      expect(view.mail[0].text).not.toContain(token);
      expect(view.mail[0].num).toBeUndefined();
      expect(view.incoming).toEqual([]);
      expect(view.outgoing).toEqual([]);
    }
    expect(await start("github")).not.toContain("upload v2");
  });
  test("the same call twice, a helper, itself, and an untracked namesake add nothing", async () => {
    expect((await hook(at("aljsr"), payload("github-62", "again", "u1"))).recorded).toBe(false);
    expect((await hook(at("aljsr"), payload("Explore", "look", "u2"))).recorded).toBe(false);
    expect((await hook(at("aljsr"), payload("aljsr-41", "me", "u3"))).recorded).toBe(false);
    expect((await hook(at("aljsr"), payload("stranger-1", "wrong github", "u4"))).recorded).toBe(false);
    expect((await inbox("github")).mail).toHaveLength(1);
  });
  test("no standing order or mail mode picks it up", async () => {
    const { errands } = await import("../src/standing-orders");
    const { arrivals, inboxCounts, lastNewsAt } = await import("../src/inbox");
    const { recordDirect } = await import("../src/direct-messages");
    const p = (name: string) => ({ name, path: at(name), id: `id-${name}` });
    const d = { projects: { aljsr: p("aljsr"), github: p("github") }, tags: [], messages: [],
      orders: [{ id: "o", owner: "id-github", on: "news", text: "do it", at: "2000-01-01" }] } as unknown as Parameters<typeof recordDirect>[0];
    expect(recordDirect(d, at("aljsr"), at("github"), { to: "github-62", text: "hi", id: "direct-z" })).toBe(true);
    expect(errands(d, "github")).toEqual([]);
    expect(arrivals(d, "github", 0)).toEqual([]);
    expect(arrivals(d, "aljsr", 0)).toEqual([]);
    expect(inboxCounts(d, "github")).toMatchObject({ reports: 0, news: 0 });
    expect(inboxCounts(d, "aljsr").answers).toBe(0);
    expect(lastNewsAt(d, "github")).toBeNull();
  });
});

test("the page isolates each name, so an Arabic line never swaps sender and receiver", () => {
  const js = readFileSync(join(import.meta.dir, "../assets/dashboard-inbox.js"), "utf8");
  expect(js).toContain("const who = (name) => `<bdi>");
});
