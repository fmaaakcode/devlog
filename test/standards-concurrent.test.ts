import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as std from "../src/standards";
import { withFileLock } from "../src/file-lock";

const TMP = mkdtempSync(join(tmpdir(), "devlog-rules-"));
const LANGS = join(TMP, "std", "languages");
const FILE = join(LANGS, "rust.md");
const PREV = process.env.DEVLOG_STANDARDS_DIR;
process.env.DEVLOG_STANDARDS_DIR = join(TMP, "std");
afterAll(async () => {
  if (PREV === undefined) delete process.env.DEVLOG_STANDARDS_DIR; else process.env.DEVLOG_STANDARDS_DIR = PREV;
  await rm(TMP, { recursive: true, force: true });
});
beforeEach(async () => {
  await mkdir(LANGS, { recursive: true });
  await writeFile(FILE, "## Rules\n- alpha\n- beta\n");
});
const rules = async (file = FILE) => std.parseRules(await readFile(file, "utf-8")).map(r => r.text).sort();

describe("rule writes never lose each other", () => {
  test("eight adds in one process all survive", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `new ${i}`);
    const res = await Promise.all(names.map(n => std.addRule("rust", n, undefined, "global")));
    expect(res.every(r => r.ok)).toBe(true);
    expect(await rules()).toEqual(["alpha", "beta", ...names]);
    expect((await readdir(LANGS)).filter(f => f !== "rust.md")).toEqual([]);   // no lock or temp left
  });

  test("four separate processes (one Stop hook per session) all survive", async () => {
    const src = resolve(import.meta.dir, "../src/standards.ts").replaceAll("\\", "/");
    const go = join(TMP, "go");
    const code = `const s = await import(${JSON.stringify(src)});
      console.log("ready");
      while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(2);
      const r = await s.addRule("rust", "proc " + process.argv.at(-1), undefined, "global");
      process.exit(r.ok ? 0 : 1);`;
    const script = join(TMP, "child.ts");
    await writeFile(script, code);
    const procs = [0, 1, 2, 3].map(i => Bun.spawn([process.execPath, script, String(i)], { env: { ...process.env }, stdout: "pipe" }));
    await Promise.all(procs.map(p => p.stdout.getReader().read()));
    await writeFile(go, "");
    expect(await Promise.all(procs.map(p => p.exited))).toEqual([0, 0, 0, 0]);
    expect(await rules()).toEqual(["alpha", "beta", "proc 0", "proc 1", "proc 2", "proc 3"]);
  }, 30_000);

  test("first rules of a new project file: the template never lands over one", async () => {
    const proj = join(TMP, "proj");
    await mkdir(join(proj, ".devlog"), { recursive: true });
    await Promise.all(["one", "three", "two"].map(n => std.addRule("rust", n, proj)));
    expect(await rules(join(proj, ".devlog", "standards", "languages", "rust.md"))).toEqual(["one", "three", "two"]);
    expect(await rules()).toEqual(["alpha", "beta"]);
  });

  test("acks added together all survive", async () => {
    const proj = join(TMP, "proj");
    await mkdir(join(proj, ".devlog"), { recursive: true });
    await Promise.all(["a", "b", "c"].map(k => std.addAck(proj, k)));
    expect(std.readAcks(proj).sort()).toEqual(["a", "b", "c"]);
  });

  test("a lock left by a dead process is taken over", async () => {
    await writeFile(`${FILE}.lock`, "dead");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${FILE}.lock`, old, old);
    expect((await std.addRule("rust", "gamma", undefined, "global")).ok).toBe(true);
    expect(await rules()).toEqual(["alpha", "beta", "gamma"]);
  });

  test("the lock is released when the guarded work throws", async () => {
    await expect(withFileLock(FILE, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await Bun.file(`${FILE}.lock`).exists()).toBe(false);
  });
});

describe("rule:rm takes one whole number", () => {
  const run = (arg: string) => std.runRuleCommands(std.parseRuleCommands(`-(rule:rm) global:rust ${arg}`));
  for (const arg of ["#1.5", "#1abc", "#1 #2", "#", "#0", "#9"]) test(`${arg} removes nothing`, async () => {
    await run(arg);
    expect(await rules()).toEqual(["alpha", "beta"]);
  });
  for (const arg of ["#1", "1", "#1  "]) test(`${JSON.stringify(arg)} removes the first`, async () => {
    await run(arg);
    expect(await rules()).toEqual(["beta"]);
  });
});
