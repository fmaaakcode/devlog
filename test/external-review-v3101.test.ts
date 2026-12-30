// External review of v3.101.1: one check per confirmed finding.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDoc, docsDirFor, readIndex, writeDoc } from "../src/doc-store";
import { handleDocTag } from "../src/doc-tag";
import { serveAsks, type AskCtx } from "../src/hook-asks";
import { ASK_ROWS } from "../src/hook-ask-rows";
import { renderMarkdown } from "../src/md-render";
import { openPlanSteps } from "../src/open-items";
import { latestEditionFor, synthesizeStatus } from "../src/registry";
import { neutralizeVersion } from "../src/release-check";
import { redactSecrets } from "../src/secret-redact";
import { shellWriteTargets } from "../src/shell-write";
import { shellWriteEvents } from "../src/shell-write-events";
import { addRule, lacksWhenApplies, parseRules, removeRule } from "../src/standards";
import type { DevLogData, EventEntry } from "../src/types";
import { bumpCppManifests } from "../src/version-writer-cpp";
import { bumpManifests, compareSemver, readManifestVersion } from "../src/version-writer";

const root = mkdtempSync(join(tmpdir(), "devlog-r3101-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => { const d = join(root, `p${n++}`); mkdirSync(d); return d; };

describe("documents", () => {
  test("two processes appending to one document both keep their text", async () => {
    const dir = fresh(), go = join(dir, "go"), worker = join(dir, "w.ts");
    await writeDoc(dir, "p", "report", "One\nOLD");
    writeFileSync(worker, `import { appendDoc } from ${JSON.stringify(join(import.meta.dir, "../src/doc-store"))};
const [,, dir, go, id] = process.argv;
while (!(await Bun.file(go).exists())) await Bun.sleep(1);
for (let i = 0; i < 5; i++) await appendDoc(dir, "p", "One\\n<" + id + i + ">");`);
    const procs = ["A", "B"].map(id => Bun.spawn([process.execPath, worker, dir, go, id], { stderr: "inherit" }));
    await Bun.sleep(300);
    writeFileSync(go, "x");
    expect(await Promise.all(procs.map(p => p.exited))).toEqual([0, 0]);
    const body = readFileSync(join(docsDirFor(dir), "one.md"), "utf8");
    for (const id of ["A", "B"]) for (let i = 0; i < 5; i++) expect(body).toContain(`<${id}${i}>`);
    expect(existsSync(join(docsDirFor(dir), "index.json.lock"))).toBe(false);
  }, 20_000);

  test("a save cut off halfway is completed by the next writer", async () => {
    const dir = fresh(), docs = docsDirFor(dir);
    await writeDoc(dir, "p", "report", "One\nOLD");
    const at = "2026-01-02T03:04:05.000Z";
    const note = (slug: string, name: string) => writeFileSync(join(docs, ".unfinished.json"), JSON.stringify({ project: "p", meta: { slug, name, type: "report", createdAt: at, updatedAt: at } }));
    // Died after the .md of an existing document.
    note("one", "One");
    writeFileSync(join(docs, "one.md"), "NEW");
    await writeDoc(dir, "p", "report", "Three\nx");
    expect(readFileSync(join(docs, "one.html"), "utf8")).toContain("NEW");
    // Died before a new document reached the list.
    note("two", "Two");
    writeFileSync(join(docs, "two.md"), "second");
    await writeDoc(dir, "p", "report", "Four\nx");
    expect((await readIndex(docs)).map(e => e.name).sort()).toEqual(["Four", "One", "Three", "Two"]);
    expect(existsSync(join(docs, ".unfinished.json"))).toBe(false);
    // A note from a cloned repository cannot name a file outside the folder.
    note("../../evil", "Evil");
    await writeDoc(dir, "p", "report", "Five\nx");
    expect((await readIndex(docs)).map(e => e.name)).not.toContain("Evil");
  });

  test("a rebuilt list keeps the creation time", async () => {
    const dir = fresh(), docs = docsDirFor(dir);
    await writeDoc(dir, "p", "report", "One\nx");
    const born = (await readIndex(docs))[0].createdAt;
    await Bun.sleep(5);
    await appendDoc(dir, "p", "One\ny");
    writeFileSync(join(docs, "index.json"), "{");
    expect((await readIndex(docs))[0].createdAt).toBe(born);
  });

  test("a plan rewritten as a report leaves no open step, and says which went", async () => {
    const dir = fresh();
    const data = { projects: { p: { path: dir } }, tags: [], plans: [], events: [], rejections: [] } as unknown as DevLogData;
    await handleDocTag({ tag: "doc:plan" }, "Conv\n- [x] finished\n- [ ] live", data, "p", dir);
    expect(openPlanSteps(data, "p")).toHaveLength(1);
    await handleDocTag({ tag: "doc:report" }, "Conv\nno tasks", data, "p", dir);
    expect(openPlanSteps(data, "p")).toHaveLength(0);
    expect(data.plans[0].steps.map(s => s.text)).toEqual(["finished"]);
    expect(data.rejections?.at(-1)?.reason).toBe("plan-replaced");
  });

  test("a bare relative link, a list from 4 and a table under text survive", () => {
    expect(renderMarkdown("[a](docs/x.md)")).toContain('href="docs/x.md"');
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "x:y", "\u0001javascript:x"]) expect(renderMarkdown(`[a](${bad})`)).toContain('href="#"');
    expect(renderMarkdown("4. four\n5. five")).toContain('start="4"');
    expect(renderMarkdown("1. one")).not.toContain("start=");
    const html = renderMarkdown("text\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(html).toContain("<p>text</p>");
    expect(html).toContain("<td>1</td>");
  });
});

describe("versions", () => {
  test("pyproject with single quotes is read, bumped and stamped like double quotes", async () => {
    const dir = fresh(), f = join(dir, "pyproject.toml");
    writeFileSync(f, "[project]\nname = 'x'\nversion = '1.0.0'\n");
    expect(await readManifestVersion(dir)).toBe("1.0.0");
    const before = neutralizeVersion("pyproject.toml", readFileSync(f, "utf8"));
    await bumpManifests(dir, "2.0.0");
    expect(readFileSync(f, "utf8")).toContain("version = '2.0.0'");
    expect(neutralizeVersion("pyproject.toml", readFileSync(f, "utf8"))).toBe(before);
  });

  test("a dependencies.json cut off is reported, an unrelated one is not", async () => {
    const dir = fresh(), f = join(dir, "dependencies.json");
    writeFileSync(f, '{"project":{"language":"C++","version":"1.0');
    expect(await bumpCppManifests(dir, "2.0.0", compareSemver, false)).toMatchObject([{ reason: "unsupported-layout" }]);
    writeFileSync(f, '{"other":1}');
    expect(await bumpCppManifests(dir, "2.0.0", compareSemver, false)).toEqual([]);
  });

  test("a version that cannot be compared is unknown, never up to date", () => {
    for (const v of ["*", "latest", "workspace:*", "git#ref"]) {
      expect(synthesizeStatus(v, { version: "2.0.0", date: null })).toMatchObject({ status: "indeterminate", isLatest: undefined, latestVersion: "2.0.0" });
    }
    expect(synthesizeStatus("^2.0.0", { version: "2.0.0", date: null }).status).toBe("safe");
    expect(latestEditionFor("stable")).toBeNull();
  });
});

describe("what a command wrote", () => {
  const t = (c: string) => shellWriteTargets(c).targets;
  test("a message is not a write; the same text about to run still is", () => {
    expect(t(`echo "use writeFileSync('example.ts')"`)).toEqual([]);
    expect(t(`git commit -m "docs: writeFileSync('example.ts')"`)).toEqual([]);
    expect(t(`echo "writeFileSync('example.ts')" || true`)).toEqual([]);
    expect(t(`echo "require('fs').writeFileSync('a.ts','')" | node`)).toEqual(["a.ts"]);
    expect(t(`echo "writeFileSync('a.ts')" > s.js && node s.js`)).toContain("a.ts");
    expect(t(`echo "$(node -e "writeFileSync('a.ts')")"`)).toContain("a.ts");
    expect(t("echo hi > a.ts")).toEqual(["a.ts"]);
  });
  test("go get and composer require edit their manifest", () => {
    expect(t("go get demo")).toEqual(["go.mod"]);
    expect(t("composer require demo")).toEqual(["composer.json"]);
    for (const c of ["go run main.go", "go build ./...", "composer install", "go get"]) expect(t(c)).toEqual([]);
  });
  test("the file history follows a leading cd", () => {
    const at = (command: string, base?: string) => shellWriteEvents({ id: "1", type: "command", command } as EventEntry, base).map(e => e.file_path);
    expect(at("cd sub && touch main.ts", "D:/proj")).toEqual(["D:/proj/sub/main.ts"]);
    expect(at("Set-Location مجلد; touch main.ts", "D:/proj")).toEqual(["D:/proj/مجلد/main.ts"]);
    expect(at("cd ../other && touch a.ts", "D:/proj")).toEqual(["D:/other/a.ts"]);
    expect(at("cd sub && touch D:/x/a.ts", "D:/proj")).toEqual(["D:/x/a.ts"]);
    expect(at("touch main.ts", "D:/proj")).toEqual(["D:/proj/main.ts"]);
  });
});

test("settings that only mention tokens stay readable; secrets do not", () => {
  for (const s of ["tokenizer=arabic", "tokenizer: arabic", "tokenizer_path=a.json", "tokens_per_second=75", "tokens_per_second: 75.5"]) expect(redactSecrets(s)).toBe(s);
  for (const s of ["GITHUB_TOKEN=abcd1234", "tokenizer_api_key=abcd", "token=75x", "tokenizer=sk-abcdefghijklmnopqrstuv", "tokenizer_secret=abc"]) expect(redactSecrets(s)).toContain("[redacted]");
});

describe("rules", () => {
  test("a sub-point belongs to its rule and leaves with it", async () => {
    const dir = fresh(), std = join(dir, ".devlog", "standards", "languages");
    mkdirSync(std, { recursive: true });
    const f = join(std, "zz.md");
    writeFileSync(f, "# zz\n\n## Rules\n- alpha\n- main\n  - child\n\n  - after a gap\n- beta\n  more\n");
    expect(parseRules(readFileSync(f, "utf8")).map(r => r.text)).toEqual(["alpha", "main", "beta"]);
    expect((await removeRule("zz", 2, dir, "project")).ok).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("# zz\n\n## Rules\n- alpha\n- beta\n  more\n");
    expect((await addRule("zz", "gamma", dir, "project")).ok).toBe(true);
    expect(parseRules(readFileSync(f, "utf8")).map(r => r.text)).toEqual(["alpha", "beta", "gamma"]);
  });
  test("a comment is not a condition", () => {
    expect(lacksWhenApplies("## When it applies\n<!-- todo -->\n## Rules\n- a")).toBe(true);
    expect(lacksWhenApplies("## When it applies\nAny Rust code.\n## Rules\n- a")).toBe(false);
  });
});

describe("asks", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  async function run(msg: string, reply: (url: string) => Response) {
    globalThis.fetch = (async (u: string | URL) => reply(decodeURIComponent(String(u)))) as unknown as typeof fetch;
    const served: string[] = [], blocks: string[] = [], feedback: string[] = [];
    await serveAsks(ASK_ROWS, {
      msg, strippedMsg: msg, cwd: "D:/proj", server: "http://127.0.0.1:1", lang: "en", L: (en: string) => en, log: () => { /* quiet */ },
      shouldServeAsk: async (c: string) => !served.includes(c), markAskServed: async (c: string) => { served.push(c); },
      blockContinue: (async (t: string) => { blocks.push(t); }) as AskCtx["blockContinue"], feedback,
    });
    return { served, blocks: blocks.join("\n"), feedback: feedback.join("\n") };
  }

  test("a failed first question does not hold back the second of its kind", async () => {
    for (const fail of [() => new Response("down", { status: 503 }), () => { throw new Error("ECONNRESET"); }]) {
      const r = await run("-(ask:map) one\n-(ask:map) two\n-(ask:closed) #1\n-(ask:closed) #2", u =>
        /q=one|num=1$/.test(u) ? fail() : Response.json({ entries: [], items: [] }));
      expect(r.served.sort()).toEqual(["ask:closed #2", "ask:map two"]);
      expect(r.feedback).toContain("ask-failed");
    }
  });

  test("a library reply that skips names is a failure, not an answer", async () => {
    const r = await run("-(ask:lib) a b c", () => Response.json({ items: [{ name: "a", verdict: "not-found" }] }));
    expect(r.served).toEqual([]);
    expect(r.feedback).toContain("1 of 3");
  });
});
