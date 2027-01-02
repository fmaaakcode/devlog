// `#1abc` and `#1.5` name no item. Only the digits at the front used to be read, so
// `-(done) #1abc` closed item #1, confirmed it, and let the release in the same reply
// through (external review, batch 58 #1). Driven through the real server and Stop hook.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { brokenNumRef, leadingNums } from "../src/open-items";
import { REOPEN_MARK_RE } from "../src/reopen";
import { linkStoryNums } from "../src/story-nudge";
import type { DevLogData } from "../src/types";
import { asJson, runHook, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18946, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-whole-num-"));
let server: Subprocess;
beforeAll(async () => {
  mkdirSync(join(root, "data"));
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

let n = 0;
async function project() {
  const name = `whole${n++}`, cwd = join(root, name);
  mkdirSync(cwd);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = async (...rows: Array<[string, string]>) => asJson(await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, session_id: "s", entries: rows.map(([tag, content]) => ({ tag, content })) }),
  }));
  const open = async (): Promise<number[]> => (await asJson(await fetch(`${BASE}/api/open-items?cwd=${encodeURIComponent(cwd)}`)))
    .items.filter((i: { upcoming?: boolean }) => !i.upcoming).map((i: { num: number }) => i.num).sort();
  const tags = async () => (await asJson<DevLogData>(await fetch(`${BASE}/api/data`))).tags.filter(t => t.project === name);
  const stop = (msg: string) => runHook(PORT, { hook_event_name: "Stop", session_id: `h${n}`, cwd, last_assistant_message: msg },
    { DEVLOG_HOOK_STATE_DIR: join(cwd, "state") });
  return { send, open, tags, stop };
}

test("a reference is a whole number, and one bad number spoils its run", () => {
  for (const bad of ["#1abc", "#1.5", "#12-14", "#1/2", "#1,2", "#12و#13", "#1٢", "#1 #2abc why", "#1_x"]) {
    expect([bad, leadingNums(bad)]).toEqual([bad, []]);
    expect(brokenNumRef(bad)).not.toBeNull();
  }
  expect(brokenNumRef("#1 #2abc why")).toBe("#2abc");
  const good: Array<[string, number[]]> = [["#1", [1]], ["#12 #13 cause", [12, 13]], ["#5 — same root as #11abc", [5]], ["#1. done", [1]],
    ["#1: cause", [1]], ["#1، السبب", [1]], ["#1- cause", [1]], ["#1#2", [1, 2]], ["text about #1abc", []], ["", []]];
  for (const [text, nums] of good) { expect([text, leadingNums(text)]).toEqual([text, nums]); expect(brokenNumRef(text)).toBeNull(); }
});

test("a reopen mark and a story's lead read numbers by the same rule", () => {
  for (const bad of ["#1abc", "#12abc", "#1.5 x", "#1-2"]) {
    expect([bad, REOPEN_MARK_RE.test(`⟲ ${bad}`)]).toEqual([bad, false]);
    expect(linkStoryNums(`${bad} text`)).toEqual({ nums: [], text: `${bad} text` });
  }
  expect(linkStoryNums("#4 #5x text").nums).toEqual([]);
  expect(REOPEN_MARK_RE.exec("⟲ #12، came back")?.[1]).toBe("12");
  expect(REOPEN_MARK_RE.exec("⟲ #12.")?.[1]).toBe("12");
  expect(linkStoryNums("#4، #5 text")).toEqual({ nums: [4, 5], text: "text" });
});

describe("a broken number closes nothing and says so", () => {
  for (const [opener, closer, ref] of [["todo", "done", "#1abc"], ["todo", "dropped", "#1.5"], ["bug found", "bug fix", "#1abc"], ["security", "security fix", "#1-2"], ["todo", "done", "#1 #2x"]] as const) {
    test(`-(${closer}) ${ref}`, async () => {
      const p = await project();
      await p.send([opener, "export the monthly invoices"]);
      const r = await p.send([closer, `${ref} the cause was a missing guard`]);
      expect(r.closed ?? []).toEqual([]);
      expect(r.rejections.map((x: { reason: string }) => x.reason)).toEqual(["broken-number"]);
      expect(await p.open()).toEqual([1]);
      expect(await p.tags()).toHaveLength(1);
    });
  }

  test("it is not paired with an item opened in the same reply", async () => {
    const p = await project();
    await p.send(["todo", "export the monthly invoices"], ["done", "#9abc"]);
    expect(await p.open()).toEqual([1]);
  });

  test("-(upcoming) #1abc neither defers #1 nor opens an item called «#1abc»", async () => {
    const p = await project();
    await p.send(["todo", "export the monthly invoices"]);
    const r = await p.send(["upcoming", "#1abc"]);
    expect(r.rejections).toHaveLength(1);
    expect(await p.open()).toEqual([1]);
    expect(await p.tags()).toHaveLength(1);
  });
});

describe("the Stop hook with a release in the same reply", () => {
  for (const ref of ["#1abc", "#1.5"]) {
    test(`${ref}: no release, the item stays open, the reply names the bad number`, async () => {
      const p = await project();
      await p.send(["todo", "export the monthly invoices"]);
      const h = await p.stop(`ok\n\n-(done) ${ref}\n-(release) v1.0.0 — first`);
      expect(await p.open()).toEqual([1]);
      expect((await p.tags()).some(t => t.tag === "release")).toBe(false);
      expect(h.out).toContain(ref);
    });
  }

  test("a whole number with a cause still closes and releases", async () => {
    const p = await project();
    await p.send(["bug found", "totals are wrong"]);
    await p.stop("ok\n\n-(bug fix) #1 — the sum skipped the last row\n-(release) v1.0.0 — first");
    expect(await p.open()).toEqual([]);
    expect((await p.tags()).some(t => t.tag === "release")).toBe(true);
  });
});
