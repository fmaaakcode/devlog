// External review, rounds 9–11: mail between projects (#1521, #1522, #1524), the
// symbols the stack map is built from (#1523), and the small fixes (#1525).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDepsPayload, parseLibTag } from "../src/deps-explain";
import { folderOf } from "../src/direct-messages";
import { describeFile, filePurposeFromHeader } from "../src/file-purpose";
import { PROJECT_ASK_ROWS } from "../src/hook-ask-project";
import { currentLang } from "../src/i18n";
import { acceptMessage, arrivals, handleInboxTag, inboxCounts, inboxView, lastNewsAt, markInboxSeen, outcomeOf, rejectMessage, trimMessages, waitingMail } from "../src/inbox";
import { newMailLine } from "../src/inject";
import { wakeText } from "../src/mail-wait";
import { buildAboutPayload, missingLibMentions } from "../src/project-about";
import { ensureProjectIdentity } from "../src/project-identity";
import { extractSymbols } from "../src/symbols";
import type { DevLogData, InboxMessage } from "../src/types";

const lang = process.env.DEVLOG_LANG;
afterEach(() => { if (lang === undefined) delete process.env.DEVLOG_LANG; else process.env.DEVLOG_LANG = lang; });

describe("mail between projects", () => {
  const T0 = Date.UTC(2035, 0, 1);
  const at = (s: number) => new Date(T0 + s * 1000).toISOString();
  /** `a` reported #10 to `b`; the steps that follow happen one second apart. */
  const world = (...steps: string[]): DevLogData => {
    const p = (name: string) => ({ id: `id-${name}`, name, path: `X:/${name}`, nextItemNum: 10 });
    const d = { projects: { a: p("a"), b: p("b") }, tags: [], plans: [], events: [], messages: [], injections: [], rejections: [], injectionConfig: {}, projectInjectionConfigs: {} } as unknown as DevLogData;
    handleInboxTag({ data: d, tag: "to:b", content: "sample", project: "a", sentSoFar: 0, sessionId: "s" });
    msg(d).timestamp = at(0);
    for (const s of steps) step(d, s);
    return d;
  };
  const msg = (d: DevLogData) => (d.messages as InboxMessage[])[0];
  const row = (d: DevLogData, tag: string, content: string, s: number) => d.tags.push({ id: tag + s, project: "b", tag, content, timestamp: at(s) });
  const step = (d: DevLogData, s: string) => {
    if (s === "accepted") { acceptMessage(d, "b", 10, "bug"); msg(d).resolvedAt = d.tags[0].timestamp = at(1); }
    if (s === "rejected") { rejectMessage(d, "b", 10, "why"); msg(d).resolvedAt = at(1); }
    if (s === "fixed") row(d, "bug fix", "#10", 3);
    if (s === "withdrawn") row(d, "dropped", "#10", 3);
    if (s === "released") row(d, "release", "v2.0.1 — x", 5);
  };
  const read = async (d: DevLogData) => markInboxSeen(d, "a", await inboxView(d, "a"));

  test("reading marks what was SHOWN: a step that lands in between is still news", async () => {
    for (const [before, next] of [["accepted", "fixed"], ["accepted", "withdrawn"]]) {
      const d = world(before), page = await inboxView(d, "a");
      step(d, next);
      markInboxSeen(d, "a", page);
      expect(inboxCounts(d, "a").answers).toBe(1);
    }
  });
  test("an older page that arrives late does not undo a newer reading", async () => {
    const d = world("accepted"), old = await inboxView(d, "a");
    step(d, "fixed");
    await read(d);
    markInboxSeen(d, "a", old);
    expect(inboxCounts(d, "a").answers).toBe(0);
  });
  test("cleaning up keeps open work and unread answers, and drops what is over", async () => {
    const crowded = async (d: DevLogData, seen = false) => {
      if (seen) await read(d);
      for (let i = 0; i < 1000; i++) d.messages?.push({ id: `x${i}`, kind: "direct", from: { id: "z", name: "z", path: "" }, to: { id: "z", name: "z" }, text: "t", status: "accepted", timestamp: at(9), readAt: at(9) });
      trimMessages(d);
      return d.messages?.some(m => m.num === 10);
    };
    for (const steps of [[], ["accepted"], ["rejected"], ["accepted", "fixed"]]) expect(await crowded(world(...steps))).toBe(true);
    expect(await crowded(world("accepted"), true)).toBe(true);
    expect(await crowded(world("accepted", "fixed", "released"), true)).toBe(false);
    const d = world("accepted");
    await crowded(d);
    handleInboxTag({ data: d, tag: "to:b", content: "sample", project: "a", sentSoFar: 0, sessionId: "s" });
    expect(d.messages?.filter(m => m.kind === "report").length).toBe(1);
  });
  test("an open session is told of every step once: accepted, fixed, released", async () => {
    const d = world("accepted");
    const told = (since: number) => {
      d.injections = [{ id: "i", project: "a", type: "SessionStart", session_id: "s", content: "", chars: 0, timestamp: at(since) }];
      return !!newMailLine(d, "a", "s");
    };
    expect(told(0)).toBe(true);
    await read(d);
    for (const [s, before] of [["fixed", 2], ["released", 4]] as const) {
      step(d, s);
      expect([told(before), waitingMail(d, "a").n]).toEqual([true, 1]);
      expect(told(before + 2)).toBe(false);          // the prompt after it says nothing
      await read(d);
      expect([told(before), waitingMail(d, "a").n]).toEqual([false, 0]);
    }
    expect(lastNewsAt(d, "a")).toBe(at(5));
  });
  test("a silent session is woken with what happened, in words", () => {
    const d = world("accepted", "fixed");
    d.injectionConfig = { mailAlert: "now" };
    expect(arrivals(d, "a", T0 + 2000).map(x => x.kind)).toEqual(["fixed"]);
    expect(wakeText(d, "a", "s", T0 + 2000, T0 + 9000)).toContain("fixed your report #10, not released yet");
    step(d, "released");
    expect(wakeText(d, "a", "s", T0 + 4000, T0 + 9000)).toContain("fixed and out in v2.0.1");
  });
  test("the release named is the first after the fix, whatever order they were stored in", () => {
    const d = world("accepted", "fixed", "released");
    row(d, "release", "v2.0.0 — x", 4);
    expect(outcomeOf(d, msg(d)).version).toBe("v2.0.0");
  });
  test("a long report is not cut through an emoji", () => {
    const d = world();
    handleInboxTag({ data: d, tag: "to:b", content: `${"ا".repeat(1499)}😀end`, project: "a", sentSoFar: 0, sessionId: "s" });
    expect(d.messages?.[1].text.isWellFormed()).toBe(true);
  });
});

describe("symbols of JS and TS", () => {
  const all = (src: string) => extractSymbols(src, "ts").symbols;
  const one = (src: string, name = "calc") => all(src).find(s => s.name === name);
  const names = (src: string) => all(src).map(s => s.name);

  test.each([
    ["const calc = (x: number) => x + 1;", 1],
    ["const calc = (x: number) =>\n  x > 0\n    ? x\n    : 0;\nconst z = 1;", 4],
    ["const calc = (x: number) => x\nother()", 1],
    ["const calc = (x: A) => x.map(y => {\n  return y;\n}).filter(Boolean)\nconst z = 1", 3],
    ["const calc = () => `a\nb`;", 2],
    ["const calc = x => x + 1;", 1],
    ["const calc: (x: number) => number = (x) => x + 1;", 1],
    ["const calc = <T>(x: T) => x;", 1],
    ["const calc = async <T,>(x: T): Promise<T> => {\n  return x;\n}", 3],
    ["function calc<T extends { id: string }>(x: T) {\n  return x.id;\n}", 3],
    ["function calc(a = {}, o?: { b?: string }): { c: T } | null {\n  return null;\n}", 3],
    ["function* calc() { yield 1; }", 1],
    ["function calc(x: string): string;\nfunction calc(x: any) {\n  return x;\n}", 4],
    ["const calc = (n: number) => {\n  return `${n ? `${n}\n` : \"\"}{`;\n}\nconst z = 1;", 4],
  ])("%s ends where it ends", (src, end) => { expect(one(src)?.endLine).toBe(end); });

  test("nested templates, with quotes in a regex, do not turn code into text", () => {
    expect(names('const a = `${s.replace(/"/g, "x")} ${b ? `y ${"}"}` : ""}`;\nfunction after() {}')).toEqual(["after"]);
  });
  test("a slash after an asserted value divides; after a negation it opens a regex", () => {
    expect(names("const f = (x: N) => x! / 2;\nconst g = (s: string) => !/[{`]/.test(s);\nfunction calc() {}")).toEqual(["f", "g", "calc"]);
  });
  test("a comparison is not a list of types", () => {
    expect(names("const one = A < b;\nfunction calc() {}\nconst two = C > d;")).toEqual(["calc"]);
    expect(names("const t = a < b ? 1 : c > (d);\nfunction calc() {}")).toEqual(["calc"]);
  });
  test.each([
    ["function calc<T>(entry: T, id: number) {}", "(entry, id)"],
    ["function calc(input: Map<string, number>, trace: boolean) {}", "(input, trace)"],
    ['function calc(a = "x,y", b = 3) {}', "(a, b)"],
    ["function calc(cb: (x: number, y: number) => void, z?: string) {}", "(cb, z?)"],
    ["function calc(a: number, // first, and\n  ...rest: string[]) {}", "(a, ...rest)"],
    ["function calc({ a, b: c = 1 }: { a: X; b: Y }, [d]: Z) {}", "({ a, b }, [d])"],
  ])("parameters of %s", (src, params) => { expect(one(src)?.params).toBe(params); });

  test("methods are members, not calls", () => {
    const cls = "export default class Order {\n  item = createItem();\n  static n = 1\n  @Log() async save() { return 2; }\n  load<T>(n: T) { return n; }\n  get() {}\n  get size() { return 1; }\n}";
    expect(names(cls)).toEqual(["Order", "Order.save", "Order.load", "Order.get", "Order.size"]);
    expect([one(cls, "Order.save")?.isAsync, one(cls, "Order")?.isExported]).toEqual([true, true]);
    expect(names("const Tools = { now: clock(), async load() {}, x: { y() {} } };")).toEqual(["Tools", "Tools.load"]);
  });
  test("default exports are exports; an imported type is not declared here", () => {
    expect(one("export default async function calc() {}")).toMatchObject({ isExported: true, isAsync: true });
    expect(names('import type A from "./a";')).toEqual([]);
  });
  test("`type` can be a name", () => {
    expect(names("function type(a: string) {}\nconst b = 1;")).toEqual(["type"]);
  });
  test("lines stay right after a continued string", () => {
    expect(one('const x = "a\\\nb";\nfunction calc() {}')?.line).toBe(3);
  });
});

describe("small ones", () => {
  test("a file's purpose is its own header, never a note inside an import or a pointer write", () => {
    const title = "This module keeps records in memory";
    expect(filePurposeFromHeader(`import {\n  // ${title}\n  a\n} from "x";`)).toBe("");
    expect(filePurposeFromHeader(`import {\n  a\n} from "x"\nconst y = 1\n// ${title}`)).toBe("");
    expect(filePurposeFromHeader(`import {\n  // note\n  a\n} from "x"\n// ${title}`)).toBe(title);
    expect(filePurposeFromHeader("*pointer = read_value();")).toBe("");
    expect(filePurposeFromHeader(`// ${"a".repeat(109)}😀xyz`).isWellFormed()).toBe(true);
  });
  test("the language is Arabic for ar and its locales only, and then all in Arabic", () => {
    const of = (v: string) => { process.env.DEVLOG_LANG = v; return currentLang(); };
    expect(["archive", "ar", "ar-SA", "AR_EG"].map(of)).toEqual(["en", "ar", "ar", "ar"]);
    expect(describeFile({ path: "x.ts", functions: [], routes: ["GET /"], patterns: [], exports: [], context: "server", lines: 1 } as never)).toBe("1 نقطة نهاية");
  });
  test("the ignore rule comes back when it was removed and the marker was not", () => {
    const dir = mkdtempSync(join(tmpdir(), "devlog-ignore-")), rule = join(dir, ".devlog", ".gitignore");
    try {
      const data = { projects: { p: { name: "p", path: dir } } } as never;
      ensureProjectIdentity(data, "p");
      rmSync(rule);
      ensureProjectIdentity(data, "p");
      expect(readFileSync(rule, "utf8")).toContain("project.json");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("a session id wins over a newer session named the same", () => {
    const s = [{ name: "x", sessionId: "id1", cwd: "first", at: 1 }, { name: "id1", sessionId: "id2", cwd: "second", at: 2 }];
    expect([folderOf(s, "id1"), folderOf(s, "x")]).toEqual(["first", "first"]);
  });
  test("an address is no package, and one package is named once", () => {
    expect(missingLibMentions("user@domain.com/path @x/z و@X/Z", new Set(), [])).toEqual(["@x/z"]);
  });
  test("a forced library shows its folder; dashes are no purpose; an orphan purpose does not blame the text", () => {
    const L = (en: string) => en;
    const show = (key: string, d: unknown) => PROJECT_ASK_ROWS.find(r => r.key === key)?.format?.(d as never, [] as never, { L } as never) as string;
    const data = (p: object, tags: object[] = []) => ({ projects: { p }, tags }) as unknown as DevLogData;
    const deps = show("ask:deps", buildDepsPayload(data({ forced: [{ name: "b", version: "1", dir: "tool" }] }), "p"));
    expect(deps).toContain("tool/");
    expect(deps).not.toContain("No libraries known");
    expect(parseLibTag("x — —")).toBeNull();
    const orphan = [{ project: "p", tag: "lib", content: "unused — old", timestamp: "2026-01-01T00:00:00.000Z" }];
    expect(show("ask:about", buildAboutPayload(data({}, orphan), "p"))).not.toContain("corrected description");
  });
});
