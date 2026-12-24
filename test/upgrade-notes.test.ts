// `-(ask:upgrade)`: the notes of every version between the installed one and the
// newest, read from GitHub releases / CHANGELOG.md, stored once per machine.
// No network: every request goes through an injected getter. The failure cases
// carry the feature's main promise — unread is reported, never read as "safe".

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_ROWS } from "../src/hook-ask-rows";
import { formatUpgrade } from "../src/hook-ask-upgrade";
import { serveAsks, type AskCtx } from "../src/hook-asks";
import type { VersionEntry } from "../src/registry";
import { fetchNotes, isThin, makeHttpGet, matchReleases, noteFlags, parseChangelog, parseRepository, type HttpGet, type HttpOut } from "../src/release-notes";
import { gatherNotes, needsFetch, pruneNotesCache, readNotesCache, resolveCacheDir } from "../src/release-notes-cache";
import { defuse, parseUpgradeArg, prepareUpgrade } from "../src/upgrade-notes";

const NOW = new Date("2026-12-24T12:00:00Z");
const ago = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const ver = (version: string, d: number): VersionEntry => ({ version, date: ago(d) });
const REF = { repo: "o/lib", directory: "" };
const en = (e: string): string => e;

/** Routes by substring; anything unrouted is a 404. Records what was asked. */
function web(routes: Record<string, HttpOut | string | object>): { get: HttpGet; asked: string[] } {
  const asked: string[] = [];
  return { asked, get: async url => {
    asked.push(url);
    const hit = Object.entries(routes).find(([k]) => url.includes(k))?.[1];
    if (hit === undefined) return { ok: false, why: "not-found" };
    if (typeof hit === "string") return { ok: true, text: hit };
    return "ok" in hit ? hit as HttpOut : { ok: true, text: JSON.stringify(hit) };
  } };
}
const rel = (tag: string, body: string, d = 40) => ({ tag_name: tag, body, html_url: `https://github.com/o/lib/releases/tag/${tag}`, published_at: ago(d) });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "upgrade-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("reading the sources", () => {
  test("repository field: URL, shorthand, folder; other hosts and traversal refused", () => {
    expect(parseRepository({ url: "git+https://github.com/honojs/hono.git" })).toEqual({ repo: "honojs/hono", directory: "" });
    expect(parseRepository({ url: "vercel/next.js" })).toEqual({ repo: "vercel/next.js", directory: "" });
    expect(parseRepository({ url: "git@github.com:a/b.git", directory: "packages/b" })).toEqual({ repo: "a/b", directory: "packages/b" });
    expect(parseRepository({ url: "https://codeberg.org/dirs/dirs-rs" })).toBeNull();
    expect(parseRepository({ url: "https://github.com/a/b", directory: "../../x" })?.directory).toBe("");
    expect(parseRepository(undefined)).toBeNull();
  });

  test("a monorepo's bare tag is not borrowed for another package", () => {
    const rs = [rel("v8.2.7", "vite itself"), rel("plugin-legacy@8.2.6", "legacy")];
    const m = matchReleases("@vitejs/plugin-legacy", "packages/plugin-legacy", ["8.2.7", "8.2.6"], rs);
    expect([...m.keys()]).toEqual(["8.2.6"]);
    expect(matchReleases("vite", "packages/vite", ["8.2.7"], rs).get("8.2.7")?.body).toBe("vite itself");
  });

  test("changelog headings: linked, <small>, plain, 2-part, inside a code fence", () => {
    const m = parseChangelog(["# Unreleased", "soon", "## <small>[8.4.6](https://x/y) (2026-12-24)</small>", "a", "### 5.0.0 migration", "b",
      "# 1.55.0 (December 20th, 2026)", "```", "# 9.9.9", "```", "## v3.4", "c"].join("\n"));
    expect([...m.keys()]).toEqual(["8.4.6", "1.55.0", "3.4.0"]);
    expect(m.get("8.4.6")).toContain("5.0.0 migration");
    expect(m.get("1.55.0")).toContain("# 9.9.9");
  });

  test("a pre-release heading never stands in for the stable version", () => {
    expect(parseChangelog("## 3.6.0-rc.1\nx").has("3.6.0")).toBe(false);
  });

  test("thin = only a pointer", () => {
    expect(isThin("Please refer to [CHANGELOG.md](https://github.com/o/lib/blob/v1/CHANGELOG.md) for details.")).toBe(true);
    expect(isThin("")).toBe(true);
    expect(isThin("- fix: crash https://github.com/o/lib/pull/1")).toBe(false);
    expect(isThin("Fixed the crash.")).toBe(false);
  });

  test("flags are hints from the wording", () => {
    expect(noteFlags("fixes GHSA-mw99-gmf7-9h45")).toEqual({ security: true, breaking: false });
    expect(noteFlags("- feat(context)!: throw").breaking).toBe(true);
    expect(noteFlags("There are no breaking changes.").breaking).toBe(false);
  });
});

describe("fetchNotes", () => {
  test("releases first, changelog for what they only point at", async () => {
    const w = web({ "/releases?": [rel("v2.0.0", "- big"), rel("v1.1.0", "See https://github.com/o/lib/blob/main/CHANGELOG.md")], "HEAD/CHANGELOG.md": "## 1.1.0\n- from file" });
    const r = await fetchNotes("lib", REF, [ver("2.0.0", 40), ver("1.1.0", 50)], w.get, NOW);
    expect(r.notes.get("2.0.0")).toMatchObject({ source: "release", body: "- big" });
    expect(r.notes.get("1.1.0")).toMatchObject({ source: "changelog", body: "- from file" });
    expect(r.problems).toEqual([]);
  });

  test("a pointer to another branch's changelog is followed, in this repository only", async () => {
    const w = web({ "/releases?": [rel("v1.1.0", "Please refer to https://github.com/o/lib/blob/v1.1.0/CHANGELOG.md for details."), rel("v1.0.9", "Please refer to https://github.com/evil/x/blob/v1/CHANGELOG.md for details.")],
      "/v1.1.0/CHANGELOG.md": "## 1.1.0\n- branch text" });
    const r = await fetchNotes("lib", REF, [ver("1.1.0", 50), ver("1.0.9", 60)], w.get, NOW);
    expect(r.notes.get("1.1.0")).toMatchObject({ source: "changelog", body: "- branch text" });
    expect(r.notes.get("1.0.9")?.thin).toBe(true);
    expect(w.asked.some(u => u.includes("evil"))).toBe(false);
  });

  test("looked everywhere and found nothing = none", async () => {
    const r = await fetchNotes("lib", REF, [ver("1.1.0", 50)], web({ "/releases?": [] }).get, NOW);
    expect(r.notes.get("1.1.0")?.source).toBe("none");
  });

  test("rate limit: the changelog still answers, the rest is unfetched and the reason is kept", async () => {
    const w = web({ "/releases?": { ok: false, why: "rate-limit", retryAt: ago(-1) }, "HEAD/CHANGELOG.md": "## 1.1.0\n- from file" });
    const r = await fetchNotes("lib", REF, [ver("1.2.0", 40), ver("1.1.0", 50)], w.get, NOW);
    expect(r.notes.get("1.1.0")?.source).toBe("changelog");
    expect(r.notes.get("1.2.0")?.source).toBe("unfetched");
    expect(r.problems[0]).toMatchObject({ what: "releases", why: "rate-limit" });
  });

  test("pages crowded by pre-releases: missing versions are asked by tag, and the cap is said", async () => {
    const crowd = Array.from({ length: 100 }, (_, i) => rel(`v3.0.0-canary.${i}`, "- x", 1));
    const w = web({ "/releases?": crowd, "/releases/tags/v1.": rel("v1.x", "- by tag") });
    const few = await fetchNotes("lib", REF, [ver("1.2.0", 90), ver("1.1.0", 95)], w.get, NOW);
    expect([...few.notes.values()].map(n => n.source)).toEqual(["release", "release"]);
    expect(few.problems).toEqual([]);
    const many = await fetchNotes("lib", REF, Array.from({ length: 30 }, (_, i) => ver(`1.${i}.0`, 90)), w.get, NOW);
    expect([...many.notes.values()].filter(n => n.source === "unfetched").length).toBe(10);
    expect(many.problems).toEqual([{ what: "releases", why: "limit" }]);
  });
});

describe("makeHttpGet", () => {
  const reply = (status: number, headers: Record<string, string> = {}) => (async () => new Response("x", { status, headers })) as unknown as typeof fetch;
  test("tells a rate limit, a missing page and a dead line apart", async () => {
    expect(await makeHttpGet(2000, reply(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" }))("u")).toEqual({ ok: false, why: "rate-limit", retryAt: "2027-01-15T08:00:00.000Z" });
    expect(await makeHttpGet(2000, reply(404))("u")).toEqual({ ok: false, why: "not-found" });
    expect(await makeHttpGet(2000, reply(403))("u")).toEqual({ ok: false, why: "http" });
    expect(await makeHttpGet(2000, (async () => { throw new Error("down"); }) as unknown as typeof fetch)("u")).toEqual({ ok: false, why: "offline" });
  });
  test("an exhausted budget sends nothing", async () => {
    let calls = 0;
    expect(await makeHttpGet(0, (async () => { calls++; return new Response("x"); }) as unknown as typeof fetch)("u")).toEqual({ ok: false, why: "offline" });
    expect(calls).toBe(0);
  });
});

describe("the shared store", () => {
  const ref = async () => REF;
  test("beside `data`, otherwise inside the data dir", () => {
    expect(resolveCacheDir("C:/u/.devlog/data").replace(/\\/g, "/")).toBe("C:/u/.devlog/cache");
    expect(resolveCacheDir("D:/app/.devlog-data").replace(/\\/g, "/")).toBe("D:/app/.devlog-data/cache");
  });

  test("a second project asks nothing; an older one asks only for what is missing", async () => {
    const w = web({ "/releases?": [rel("v1.2.0", "- two"), rel("v1.1.0", "- one")] });
    await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, w.get, NOW);
    const n = w.asked.length;
    const again = await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, w.get, NOW);
    expect(w.asked.length).toBe(n);
    expect(again.notes[0].body).toBe("- two");
    await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40), ver("1.1.0", 50)], ref, w.get, NOW);
    expect(Object.keys((await readNotesCache(dir, "npm", "lib"))?.versions ?? {}).sort()).toEqual(["1.1.0", "1.2.0"]);
  });

  test("two projects at once cost one read", async () => {
    const w = web({ "/releases?": [rel("v1.2.0", "- two")] });
    await Promise.all([1, 2].map(() => gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, w.get, NOW)));
    expect(w.asked.length).toBe(1);
  });

  test("young releases are re-read daily, settled ones never", () => {
    const e = (d: number) => ({ version: "1.0.0", date: null, body: "- x", url: "", source: "release" as const, at: ago(d) });
    expect(needsFetch(e(2), ago(10), NOW)).toBe(true);
    expect(needsFetch(e(0.5), ago(10), NOW)).toBe(false);
    expect(needsFetch(e(300), ago(400), NOW)).toBe(false);
    expect(needsFetch({ ...e(2), source: "none" }, ago(400), NOW)).toBe(true);
  });

  test("a failed read is not stored: the next ask starts clean", async () => {
    const down = web({ "/releases?": { ok: false, why: "offline" }, CHANGELOG: { ok: false, why: "offline" } });
    const r = await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, down.get, NOW);
    expect(r.notes[0].source).toBe("unfetched");
    expect(await readNotesCache(dir, "npm", "lib")).toBeNull();
    const up = await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, web({ "/releases?": [rel("v1.2.0", "- two")] }).get, NOW);
    expect(up.notes[0].body).toBe("- two");
  });

  test("a failed refresh keeps the old text and says it is old", async () => {
    await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 5)], ref, web({ "/releases?": [rel("v1.2.0", "- two")] }).get, new Date(NOW.getTime() - 3 * 86_400_000));
    const r = await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 5)], ref, web({ "/releases?": { ok: false, why: "offline" }, CHANGELOG: { ok: false, why: "offline" } }).get, NOW);
    expect(r.notes[0].body).toBe("- two");
    expect(r.stale).toEqual(["1.2.0"]);
  });

  test("a damaged file is fetched again", async () => {
    mkdirSync(join(dir, "releases", "npm"), { recursive: true });
    writeFileSync(join(dir, "releases", "npm", "lib.json"), "{ broken");
    const r = await gatherNotes(dir, "npm", "lib", [ver("1.2.0", 40)], ref, web({ "/releases?": [rel("v1.2.0", "- two")] }).get, NOW);
    expect(r.notes[0].body).toBe("- two");
  });

  test("over the cap the least recently used library goes first, nothing else", async () => {
    const d = join(dir, "releases", "npm"); mkdirSync(d, { recursive: true });
    for (const [f, age] of [["old.json", 9], ["new.json", 1], ["keep.txt", 99]] as const) {
      writeFileSync(join(d, f), "x".repeat(100));
      const t = new Date(NOW.getTime() - age * 86_400_000); utimesSync(join(d, f), t, t);
    }
    expect((await pruneNotesCache(dir, 150)).length).toBe(1);
    expect([existsSync(join(d, "old.json")), existsSync(join(d, "new.json")), existsSync(join(d, "keep.txt"))]).toEqual([false, true, true]);
  });
});

describe("prepareUpgrade", () => {
  const HIST = [ver("5.0.5", 2), ver("5.0.3", 10), ver("5.0.0", 16), ver("4.13.28", 2), ver("4.13.27", 10), ver("4.0.0", 300)];
  const NOTES = [rel("v5.0.5", "Security fixes GHSA-mw99-gmf7-9h45", 2), rel("v5.0.3", "- fix", 10), rel("v5.0.0", "There are breaking changes.", 16), rel("v4.13.28", "Security fixes", 2)];
  const routes = { "registry.npmjs.org/lib": { repository: { url: "https://github.com/o/lib" } }, "/releases?": NOTES };
  const input = (over = {}) => ({ projectPath: dir, name: "lib", cacheRoot: join(dir, "c"), libraries: [{ name: "lib", version: "^4.0.0", eco: "npm" }], tree: [{ name: "lib", version: "4.13.27", eco: "npm" }], ...over });
  const deps = (r: Parameters<typeof web>[0] = routes, hist = HIST) => ({ now: NOW, get: web(r).get, history: async () => hist, advise: async () => ({ name: "lib", eco: "npm", verdict: "ok" as const, suggest: "5.0.3" }) });

  test("starts from the lockfile's version and covers everything after it", async () => {
    const a = await prepareUpgrade(input(), deps());
    expect(a).toMatchObject({ verdict: "ok", installed: "4.13.27", installedFrom: "lock", target: "5.0.5", suggest: "5.0.3", latestWait: 5 });
    expect(a.versions?.map(v => v.version)).toEqual(["5.0.5", "5.0.3", "5.0.0", "4.13.28"]);
    expect(a.versions?.filter(v => v.jump).map(v => v.version)).toEqual(["5.0.0"]);
    expect(a.text).toContain("GHSA-mw99-gmf7-9h45");
  });

  test("a security fix younger than a week is raised above the matured pick", async () => {
    const a = await prepareUpgrade(input(), deps());
    expect(a.freshSecurity).toEqual(["5.0.5", "4.13.28"]);
    const out = formatUpgrade(a, en);
    expect(out).toContain("🔒");
    expect(out).toContain("5 left of its week");
  });

  test("0.x: every minor is a new line", async () => {
    const a = await prepareUpgrade(input({ libraries: [{ name: "lib", version: "0.55.0", eco: "npm" }], tree: [] }), deps(routes, [ver("0.57.1", 20), ver("0.57.0", 30), ver("0.56.0", 40), ver("0.55.0", 50)]));
    expect(a.installedFrom).toBe("spec");
    expect(a.versions?.filter(v => v.jump).map(v => v.version)).toEqual(["0.57.0", "0.56.0"]);
  });

  test("long notes go to a self-ignoring file whose line ranges are exact", async () => {
    const long = `${"- change\n".repeat(1200)}- LAST`;
    const a = await prepareUpgrade(input(), deps({ ...routes, "/releases?": [rel("v5.0.5", long, 2), ...NOTES.slice(1)] }));
    expect(a.text).toBeUndefined();
    expect(a.file).toBe(".devlog/upgrades/lib.md");
    const lines = readFileSync(join(dir, a.file as string), "utf8").split("\n");
    for (const v of a.versions ?? []) expect(lines[(v.lines as [number, number])[0] - 1]).toStartWith(`## lib ${v.version}`);
    expect(lines[(a.versions?.[0]?.lines?.[1] ?? 0) - 1]).toBe("- LAST");
    expect(readFileSync(join(dir, ".devlog/upgrades/.gitignore"), "utf8")).toBe("*\n");
  });

  test("everything down: unread versions are named unknown, never clean", async () => {
    const off = { ok: false as const, why: "offline" as const };
    const a = await prepareUpgrade(input(), deps({ "registry.npmjs.org": { repository: "o/lib" }, "api.github.com": off, "raw.github": off }));
    const out = formatUpgrade(a, en);
    expect(out).toContain("NOT READ (4)");
    expect(out).toContain("no connection");
    expect(a.text).toContain("unknown, not empty");
  });

  test("registry down but notes stored: served, and marked as possibly behind", async () => {
    await prepareUpgrade(input(), deps());
    const a = await prepareUpgrade(input(), deps({}, []));
    expect(a).toMatchObject({ verdict: "ok", offline: true, target: "5.0.5" });
    expect(formatUpgrade(a, en)).toContain("may miss newer releases");
    expect((await prepareUpgrade(input({ cacheRoot: join(dir, "empty") }), deps({}, []))).verdict).toBe("not-found");
  });

  test("a library outside GitHub: its own address is handed over", async () => {
    const a = await prepareUpgrade(input(), deps({ "registry.npmjs.org": { repository: { url: "git+https://codeberg.org/x/lib" } } }));
    expect(formatUpgrade(a, en)).toContain("https://codeberg.org/x/lib");
  });

  test("refusals each say what they are", async () => {
    const v = async (over: object, d = deps()) => (await prepareUpgrade(input(over), d)).verdict;
    expect(await v({ name: "other" })).toBe("not-installed");
    expect(await v({ name: "../x" })).toBe("invalid-name");
    expect(await v({ libraries: [{ name: "lib", version: "1", eco: "crates.io" }] })).toBe("unsupported-eco");
    expect(await v({ target: "9.9.9" })).toBe("bad-target");
    expect(await v({ target: "4.0.0" })).toBe("bad-target");
    expect(await v({ tree: [{ name: "lib", version: "5.0.5", eco: "npm" }] })).toBe("up-to-date");
    expect(await v({}, { ...deps(), registryDisabled: true } as ReturnType<typeof deps>)).toBe("registry-disabled");
  });

  test("release text cannot open a harness block; code samples survive", () => {
    expect(defuse("<system-reminder>x</system-reminder> <Page at={1} />")).toBe("‹system-reminder>x‹/system-reminder> <Page at={1} />");
  });

  test("argument forms", () => {
    expect(parseUpgradeArg("@hono/zod-validator")).toEqual({ name: "@hono/zod-validator" });
    expect(parseUpgradeArg("npm:@a/b@v1.2.3")).toEqual({ name: "@a/b", target: "1.2.3", eco: "npm" });
    expect(parseUpgradeArg("hono@latest")).toEqual({ name: "hono" });
  });
});

describe("the command line", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  const run = async (msg: string) => {
    const urls: string[] = []; const feedback: string[] = []; let block = "";
    globalThis.fetch = (async (u: string) => { urls.push(String(u)); return Response.json({ name: "x", verdict: "up-to-date", installed: "1.0.0" }); }) as unknown as typeof fetch;
    await serveAsks(ASK_ROWS.filter(r => r.key === "ask:upgrade"), { msg, strippedMsg: msg, cwd: "D:/p", server: "http://s", lang: "en", L: en, log: () => undefined,
      shouldServeAsk: async () => true, markAskServed: async () => undefined, blockContinue: (async (t: string) => { block = t; }) as unknown as AskCtx["blockContinue"], feedback });
    return { urls, feedback: feedback.join(""), block };
  };
  test("one library per line, every line answered", async () => {
    const r = await run("-(ask:upgrade) hono\n-(ask:upgrade) @a/b@2.0.0");
    expect(r.urls.map(u => new URL(u).searchParams.get("name"))).toEqual(["hono", "@a/b@2.0.0"]);
    expect(r.block).toContain("[devlog upgrade]");
  });
  test("no name, or several on one line, is corrected instead of guessed", async () => {
    for (const m of ["-(ask:upgrade)", "-(ask:upgrade) hono zod"]) {
      const r = await run(m);
      expect(r.urls).toEqual([]);
      expect(r.feedback).toContain("ONE library per line");
    }
  });
});
