// External review, batches 54, 55 and 57: version numbers written to the wrong place,
// an undo that reported the wrong thing, and documents saved halfway.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDoc, docsDirFor, readIndex, removeCheckboxFromBody, writeDoc } from "../src/doc-store";
import { handleDocTag } from "../src/doc-tag";
import { judgedManifestText, parseCargoManifest } from "../src/manifest-check";
import { changedStamp, manifestStamps } from "../src/manifest-freshness";
import { RESPONSE_ROWS, type ResponseRowCtx, type TagsResponse } from "../src/hook-response-rows";
import { renderMarkdown } from "../src/md-render";
import { rollbackRelease } from "../src/release-rollback";
import { applyRelease } from "../src/tags-service";
import type { DevLogData, TagEntry } from "../src/types";
import { bumpManifests, compareSemver, computeNextVersion, readManifestVersion, type VersionReject } from "../src/version-writer";

const sure = <T>(v: T | undefined): T => { if (v === undefined) throw new Error("missing"); return v; };
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "devlog-b3-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (rel: string, body: string | Uint8Array) => { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), body); };
const read = (rel: string) => readFileSync(join(dir, rel), "utf8");
const world = () => ({ projects: { p: { name: "p", path: dir } }, tags: [], plans: [], events: [], rejections: [], messages: [], injections: [] }) as unknown as DevLogData;
const release = async (data: DevLogData, v: string) => {
  const tag = { id: v, project: "p", tag: "release", content: `v${v} — x`, timestamp: new Date().toISOString() } as TagEntry;
  data.tags.push(tag);
  await applyRelease(tag, data, "p", dir);
  return tag;
};
const undo = (data: DevLogData, tag: TagEntry) => { data.tags = data.tags.filter(t => t !== tag); return rollbackRelease(tag, data, "p"); };
const said = (rb: unknown) => sure(RESPONSE_ROWS.find(r => r.key === "rollback")).text({ rollback: rb } as TagsResponse, { L: (en: string) => en } as unknown as ResponseRowCtx) as string;

describe("the version goes to the project's own field only", () => {
  test("a Windows resource in an old code page keeps every other byte (55·1)", async () => {
    const body = (v: string) => Buffer.from(`#pragma code_page(1252)\r\nVS_VERSION_INFO VERSIONINFO\r\nFILEVERSION ${v.replaceAll(".", ",")}\r\nPRODUCTVERSION ${v.replaceAll(".", ",")}\r\nBEGIN\r\n VALUE "CompanyName", "Café"\r\n VALUE "FileVersion", "${v}"\r\n VALUE "ProductVersion", "${v}"\r\nEND\r\n`, "latin1");
    write("app.rc", body("1.0.0.7"));
    const data = world(), tag = await release(data, "2.0.1");
    expect(readFileSync(join(dir, "app.rc")).equals(body("2.0.1.7"))).toBe(true);
    await undo(data, tag);
    expect(readFileSync(join(dir, "app.rc")).equals(body("1.0.0.7"))).toBe(true);
  });

  for (const q of ["'", '"']) for (const pad of ["", " ", "  ", "\t"]) {
    test(`Cargo.toml: quote ${q}, next table after ${JSON.stringify(pad)} (55·2)`, async () => {
      const body = (v: string) => `[package]\nname = "x"\n${pad}version=${q}${v}${q}\n\n${pad}[dependencies.helper]\nversion="0.4.0"\n`;
      write("Cargo.toml", body("1.0.0"));
      expect(await readManifestVersion(dir)).toBe("1.0.0");
      await bumpManifests(dir, "v2.0.1");
      expect(read("Cargo.toml")).toBe(body("2.0.1"));
    });
  }

  test("an example inside a long description is text, a table inside it too (55·2)", async () => {
    const body = (v: string) => `[ package ] # mine\ndescription = """\nversion = "9.9.9"\n[dependencies]\n"""\nkeywords = [\n  "a",\n  "b"\n]\nversion = "${v}"\n`;
    write("Cargo.toml", body("1.0.0"));
    const data = world(), tag = await release(data, "2.0.1");
    expect(read("Cargo.toml")).toBe(body("2.0.1"));
    await undo(data, tag);
    expect(read("Cargo.toml")).toBe(body("1.0.0"));
  });

  test("no version of its own: refused, the dependency untouched (55·2)", async () => {
    const body = `[package]\nname = "x"\n  [dependencies.helper]\nversion = "0.4.0"\n`;
    write("Cargo.toml", body);
    const rejected: VersionReject[] = [];
    expect(await bumpManifests(dir, "v2.0.1", rejected)).toEqual([]);
    expect(rejected.map(r => r.reason)).toEqual(["unsupported-layout"]);
    expect(read("Cargo.toml")).toBe(body);
  });

  test("a Python pre-release is above the versions before it (55·5)", async () => {
    for (const v of ["2.0.8rc1", "2.0.8a1", "2.0.8.dev3", "2.0.8b2"]) {
      expect(compareSemver("2.0.1", v)).toBe(-1);
      expect(compareSemver(v, "2.0.8")).toBe(-1);
      expect(computeNextVersion(v, "patch")).toBe("2.0.8");
    }
    const order = ["2.0.8.dev1", "2.0.8a1", "2.0.8b1", "2.0.8rc1", "2.0.8rc2", "2.0.8rc10", "2.0.8", "2.0.8.post1", "2.0.9"];
    for (let i = 1; i < order.length; i++) expect(compareSemver(order[i - 1], order[i])).toBe(-1);
    expect(compareSemver("2.0.8rc1", "2.0.8-rc.1")).toBe(0);
    write("pyproject.toml", `[project]\nname = "x"\nversion = "2.0.8rc1"\n`);
    const rejected: VersionReject[] = [];
    await bumpManifests(dir, "v2.0.1", rejected);
    expect(rejected.map(r => r.reason)).toEqual(["downgrade"]);
    await bumpManifests(dir, "v2.0.8");
    expect(read("pyproject.toml")).toContain(`"2.0.8"`);
  });

  for (const [name, member] of [
    ["plain", `[package]\nname = "app"\nversion.workspace = true\n`],
    ["indented", `[package]\n  name = 'app'\n  version.workspace = true\n`],
    ["own table", `[package]\nname = "app"\n[package.version]\nworkspace = true\n`],
    ["inline table", `[package]\nname = "app"\nversion = { workspace = true }\n`],
  ]) test(`Cargo.lock follows a member that inherits its version: ${name} (55·6)`, async () => {
    write("Cargo.toml", `[workspace]\nmembers = ["crates/*"]\n[workspace.package]\nversion = "1.0.0"\n`);
    write("crates/app/Cargo.toml", member);
    write("Cargo.lock", `[[package]]\nname = "app"\nversion = "1.0.0"\n`);
    await bumpManifests(dir, "v2.0.0");
    expect(read("Cargo.lock")).toContain(`version = "2.0.0"`);
  });
});

describe("an undo says what it did, file by file", () => {
  const pkg = (v: string) => `{ "version": "${v}" }`;
  const PLUGIN = ".claude-plugin/plugin.json";
  const log = () => read(".devlog/DEVLOG_CHANGELOG.md");
  const start = async () => {
    write("package.json", pkg("1.0.0")); write(PLUGIN, pkg("0.6.0")); write(".devlog/DEVLOG_CHANGELOG.md", "# log\n");
    const data = world();
    return { data, tag: await release(data, "2.0.0") };
  };

  test("the version named is the one a file went back to (54·4)", async () => {
    const { data, tag } = await start();
    write("package.json", pkg("3.0.0"));
    const r = await undo(data, tag);
    expect([read("package.json"), read(PLUGIN)]).toEqual([pkg("3.0.0"), pkg("0.6.0")]);
    expect(r?.restoredTo).toBe("0.6.0");
    for (const text of [said(r), log()]) { expect(text).toContain("0.6.0"); expect(text).not.toContain("1.0.0"); }
  });

  test("a missing file and one that cannot be written are not «changed since» (54·5)", async () => {
    const { data, tag } = await start();
    rmSync(join(dir, "package.json"));
    rmSync(join(dir, PLUGIN)); mkdirSync(join(dir, PLUGIN));   // reading it fails, and not because it is absent
    const r = await undo(data, tag);
    expect(r?.manifestsFailed.map(f => [f.file, f.missing])).toEqual([["package.json", true], [PLUGIN, false]]);
    expect(r).toMatchObject({ restoredTo: null, leftAsIs: false, manifestsKept: [] });
    for (const text of [said(r), log()]) { expect(text).toContain("package.json"); expect(text).toContain("missing"); expect(text).not.toContain("changed"); }
  });
});

describe("the edition check judges the package, not any line called edition (54·7)", () => {
  const before = `[package]\nname = "x"\nedition = "2024"\n\n[package.metadata.demo]\nedition = "2020"\n`;
  const judged = (b: string, o: string, n: string) => parseCargoManifest(judgedManifestText("Cargo.toml", b, { old_string: o, new_string: n })).edition;
  test("another table's field is free; the package's own and the workspace's are not", () => {
    expect(judged(before, `edition = "2020"`, `edition = "2021"`)).toBeNull();
    expect(judged(before, `edition = "2024"`, `edition = "2021"`)).toBe("2021");
    expect(judged(`${before}[workspace.package]\nedition = "2024"\n`, `[workspace.package]\nedition = "2024"`, `[workspace.package]\nedition = "2021"`)).toBe("2021");
  });
});

test("the first .NET project, deep in a folder of any name, is noticed (54·9)", async () => {
  write("package.json", "{}");
  const stamps = await manifestStamps(dir);
  write("modules/Business/Lib.csproj", "<Project/>");
  expect(await changedStamp(dir, stamps)).toBe("modules/Business/Lib.csproj");
  expect(await changedStamp(dir, await manifestStamps(dir))).toBeNull();
});

describe("documents", () => {
  const docs = () => docsDirFor(dir);
  const md = (slug: string) => readFileSync(join(docs(), `${slug}.md`), "utf8");

  test("a save that fails midway is taken back, so the retry adds once (57·4)", async () => {
    const data = world();
    await writeDoc(dir, "p", "report", "First\nbody\n");
    const page = join(docs(), "first.html"), html = readFileSync(page);
    rmSync(page); mkdirSync(page);   // the page cannot be replaced
    await handleDocTag({ tag: "doc:update" }, "First\nextra", data, "p", dir);
    expect(md("first")).not.toContain("extra");
    expect(data.rejections?.[0]).toMatchObject({ reason: "doc-failed" });
    expect(data.rejections?.[0].detail).not.toContain("does not exist");
    rmSync(page, { recursive: true }); writeFileSync(page, html);
    await appendDoc(dir, "p", "First\nextra");
    expect(md("first").split("extra")).toHaveLength(2);
    expect(readFileSync(page, "utf8").split("extra")).toHaveLength(2);
  });

  test("a new document that fails leaves nothing behind, and the retry gets its own name (57·4)", async () => {
    await writeDoc(dir, "p", "report", "First\nbody");
    // Another program takes the page's name between the text and the page. The moment is
    // short, so try until it is hit.
    let hit = "";
    for (let i = 0; i < 30 && !hit; i++) {
      const name = `try${i}`, page = join(docs(), `${name}.html`);
      const saving = writeDoc(dir, "p", "report", `${name}\nbody`).then(() => "", () => name);
      for (let k = 0; k < 20_000 && !existsSync(join(docs(), `${name}.md`)); k++) await new Promise(r => setImmediate(r));
      if (!existsSync(page)) try { mkdirSync(page); } catch { /* too late this time */ }
      hit = await saving;
    }
    expect(hit).not.toBe("");
    rmSync(join(docs(), `${hit}.html`), { recursive: true });
    expect(existsSync(join(docs(), `${hit}.md`))).toBe(false);
    const listed = (await readIndex(docs())).length;
    await writeDoc(dir, "p", "report", `${hit}\nbody`);
    const last = (await readIndex(docs())).slice(listed);
    expect(last.map(e => e.slug)).toEqual([hit]);
  });

  test("a step whose line is gone from its phase takes no line from another (57·6)", () => {
    const body = "### P1 — a\n\n### P2 — b\n- [ ] Verify\n";
    expect(removeCheckboxFromBody(body, { text: "Verify", phase: "P1" })).toBeNull();
    expect(removeCheckboxFromBody(body, { text: "Verify", phase: "P2" })).not.toBeNull();
    // Its phase heading was reworded away: the one line left is still its own.
    expect(removeCheckboxFromBody("### Later\n- [ ] Verify\n", { text: "Verify", phase: "P1" })).not.toBeNull();
  });

  test("an update goes to the document it names or to none (57·8)", async () => {
    await writeDoc(dir, "p", "report", "Review!\none");
    await writeDoc(dir, "p", "report", "Review?\ntwo");
    await expect(appendDoc(dir, "p", "Review.\nextra")).rejects.toThrow("Review!");
    expect(md("review") + md("review-2")).not.toContain("extra");
    await appendDoc(dir, "p", "Review?\nA");
    await appendDoc(dir, "p", "review-2\nB");      // by its file name
    await appendDoc(dir, "p", "REVIEW!\nC");       // only the case differs
    expect(md("review-2")).toMatch(/A\n\nB/);
    expect(md("review")).toContain("C");
  });

  test("the page shows an example as code, whatever its fence (57·9)", () => {
    const boxes = (s: string) => renderMarkdown(s).split('type="checkbox"').length - 1;
    for (const f of ["```", "````", "~~~", "  ```", "~~~~"]) {
      const html = renderMarkdown(`Text\n${f}md\n- [ ] example\n${f}\n\n- [ ] Actual`);
      expect(html.split('type="checkbox"')).toHaveLength(2);
      expect(html).toMatch(/<code>- \[ \] example<\/code>/);
    }
    expect(renderMarkdown("````md\n```\n- [ ] x\n```\n````")).toContain("```\n- [ ] x\n```");
    expect(boxes("<!--\n- [ ] hidden\n-->\n- [ ] Actual")).toBe(1);
    expect(renderMarkdown("```x``` is code\n\nprose\n\n```\ncode\n```")).toContain("<p>prose</p>");
  });
});
