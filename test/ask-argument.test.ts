// #1538 / #1539 — ask:lib and ask:search: an argument written as code is still
// an argument, and a reply that cannot be read does not consume the command.
import { afterEach, describe, expect, test } from "bun:test";
import { serveAsks, type AskCtx } from "../src/hook-asks";
import { ASK_ROWS } from "../src/hook-ask-rows";
import { blankCode } from "../src/code-blank";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const ITEM = { items: [{ name: "demo", verdict: "ok", suggest: "1.0.0", suggestAgeDays: 30 }], results: [] };

function turn(replies: Array<() => Response> = []) {
  const served = new Set<string>(), urls: URL[] = [];
  globalThis.fetch = (async (u: string) => { urls.push(new URL(u)); return (replies.shift() ?? (() => Response.json(ITEM)))(); }) as unknown as typeof fetch;
  const run = async (msg: string) => {
    const feedback: string[] = [], blocks: string[] = [];
    await serveAsks(ASK_ROWS, {
      msg, strippedMsg: blankCode(msg), cwd: "D:/proj", server: "http://x", lang: "en", L: (en: string) => en, log: () => undefined, feedback,
      shouldServeAsk: async (c: string) => !served.has(c), markAskServed: async (c: string) => { served.add(c); },
      blockContinue: (async (t: string) => { blocks.push(t); }) as unknown as AskCtx["blockContinue"],
    });
    return { feedback: feedback.join(""), blocks: blocks.join("") };
  };
  return { run, urls, served };
}

describe("a backticked argument reaches the server", () => {
  for (const eol of ["", "\r\nنص", "\nنص"]) for (const [msg, key, want] of [
    ["-(ask:search) `demo`", "q", "demo"], ["-(ask:search) لماذا `demo` هنا", "q", "لماذا demo هنا"], ["-(ask:search) all: `demo`", "q", "demo"],
    ["-(ask:search) demo", "q", "demo"], ["-(ask:lib) `demo`", "names", "demo"], ["-(ask:lib) `npm:a` b", "names", "npm:a b"],
  ]) test(`${msg}${JSON.stringify(eol)}`, async () => {
    const t = turn();
    await t.run(msg + eol);
    expect(t.urls.map(u => u.searchParams.get(key))).toEqual([want]);
  });

  test("a command that is itself quoted stays an example", async () => {
    const t = turn();
    await t.run("`-(ask:search) demo`\n```\n-(ask:lib) demo\n```\n~~~\n-(ask:search) demo\n~~~");
    expect(t.urls).toEqual([]);
  });

  for (const cmd of ["ask:search", "ask:lib"]) test(`${cmd} with nothing after it is answered with a hint, once`, async () => {
    const t = turn();
    expect((await t.run(`-(${cmd})`)).feedback).toContain(cmd);
    expect((await t.run(`-(${cmd})`)).feedback).toBe("");
    expect(t.urls).toEqual([]);
  });
});

describe("ask:lib: an unreadable reply leaves the command retryable", () => {
  for (const [name, bad] of [["torn JSON", () => new Response('{"items":[')], ["null", () => Response.json(null)], ["no items", () => Response.json({})]] as const)
    test(name, async () => {
      const t = turn([bad]);
      const first = await t.run("-(ask:lib) demo");
      expect(first.feedback).toContain("Re-emit");
      expect(first.blocks).toBe("");
      expect(t.served.size).toBe(0);
      expect((await t.run("-(ask:lib) demo")).blocks).toContain("demo");
      await t.run("-(ask:lib) demo");
      expect(t.urls.length).toBe(2);   // answered once, then deduped
    });

  test("one bad batch out of two: the whole ask is retried", async () => {
    const t = turn([() => Response.json(ITEM), () => new Response("{")]);
    await t.run("-(ask:lib) a b c d e f g h i");
    expect(t.served.size).toBe(0);
  });
});
