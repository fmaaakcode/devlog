// Undoing a release puts back exactly what that release wrote (external review
// of v3.95.0, points D2 and D3), through applyRelease + rollbackRelease on disk.
import { test, expect, describe, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rollbackRelease } from "../src/release-rollback";
import { restoreRecorded } from "../src/manifest-restore";
import { applyRelease } from "../src/tags-service";
import { jsonVersion, syncCargoLockContent } from "../src/version-writer";
import type { DevLogData, TagEntry } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "devlog-rbf-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function project(files: Record<string, string>) {
  const dir = join(root, `p${n++}`);
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  const data = { projects: { p: { name: "p", path: dir, description: "", blueprint: [], libraries: [], files: {}, directories: [], lastScan: "" } },
    tags: [], events: [], plans: [], worklog: [], descendants: [], rejections: [], injections: [], projectInjectionConfigs: {}, migrations: {} } as unknown as DevLogData;
  const read = () => Object.fromEntries(Object.keys(files).map(f => [f, readFileSync(join(dir, f), "utf8")]));
  const release = async (v: string) => {
    const tag = { id: `r${v}`, project: "p", tag: "release", content: `v${v} — x`, timestamp: new Date().toISOString() } as TagEntry;
    data.tags.push(tag);
    await applyRelease(tag, data, "p", dir);
    return tag;
  };
  const undo = async (tag: TagEntry) => { data.tags = data.tags.filter(t => t !== tag); return rollbackRelease(tag, data, "p"); };
  return { dir, read, release, undo };
}
const pkg = (version: string) => `{\n  "name": "x",\n  "version": "${version}"\n}\n`;
const PLUGIN = ".claude-plugin/plugin.json";

describe("undo restores each file to its own version", () => {
  test("files that disagreed before the release disagree again after the undo", async () => {
    const files = {
      "package.json": pkg("1.0.0"), [PLUGIN]: pkg("0.6.0"),
      "Cargo.toml": '[package]\nname = "x"\nversion = "0.9.0"\n\n[workspace.package]\nversion = "0.8.0"\n',
      "Cargo.lock": '[[package]]\nname = "x"\nversion = "0.9.0"\n',
      "pyproject.toml": '[project]\nname = "x"\nversion = "0.7.0"\n',
      "dependencies.json": '{ "project": { "language": "C++", "version": "0.5.0" } }',
      "app.rc": '1 VERSIONINFO\n#define VS_VERSION_INFO 1\nFILEVERSION 0,4,0,7\nPRODUCTVERSION 0,3,0,0\nBEGIN\n VALUE "FileVersion", "0.4.0.7"\n VALUE "ProductVersion", "0.3.0.0"\nEND\n',
    };
    const p = project(files);
    const tag = await p.release("1.0.1");
    expect(tag.bumped?.map(b => b.file).sort()).toEqual(Object.keys(files).sort());
    expect(Object.values(p.read()).every(t => /1[.,]0[.,]1/.test(t))).toBe(true);
    const r = await p.undo(tag);
    expect(p.read()).toEqual(files);
    expect(r).toMatchObject({ manifestsKept: [], leftAsIs: false });
  });

  test("a file the release refused is not touched by the undo", async () => {
    const files = { "package.json": pkg("1.0.0"), [PLUGIN]: pkg("3.0.0") };
    const p = project(files);
    await p.undo(await p.release("1.0.1"));
    expect(p.read()).toEqual(files);
  });

  test("a file already at the released version stays there", async () => {
    const files = { "package.json": pkg("1.0.1"), [PLUGIN]: pkg("1.0.0") };
    const p = project(files);
    await p.undo(await p.release("1.0.1"));
    expect(p.read()).toEqual(files);
  });

  test("undoing an older release leaves the newer version in place", async () => {
    const p = project({ "package.json": pkg("1.0.0") });
    const first = await p.release("1.0.1");
    await p.release("1.0.2");
    const r = await p.undo(first);
    expect(p.read()["package.json"]).toBe(pkg("1.0.2"));
    expect(r).toMatchObject({ restoredTo: null, leftAsIs: true });
  });

  test("a release stored before files were recorded: only files still at it move", async () => {
    const p = project({ "package.json": pkg("1.0.0"), [PLUGIN]: pkg("3.0.0") });
    const tag = await p.release("1.0.1");
    delete tag.bumped;
    await p.undo(tag);
    expect(p.read()).toEqual({ "package.json": pkg("1.0.0"), [PLUGIN]: pkg("3.0.0") });
  });
});

describe("a tampered record", () => {
  test("never reaches outside the project, another file, or writes non-version text", async () => {
    const p = project({ "package.json": pkg("1.0.1"), "other.json": pkg("1.0.1"), "in/package.json": pkg("1.0.1") });
    const outside = join(root, "package.json");
    writeFileSync(outside, pkg("1.0.1"));
    const before = p.read();
    const rec = (file: string, from = "9.9.9") => ({ file, from, to: "1.0.1" });
    const bad = [rec("../package.json"), rec("..\\package.json"), rec(outside), rec("other.json"), rec("in/package.json"),
      rec("../x.rc"), rec("C:x.rc"), rec("package.json", '1", "scripts": { "a": "b')];
    const r = await restoreRecorded(p.dir, bad);
    expect(r.restored).toEqual([]);
    expect(r.kept).toHaveLength(bad.length);
    expect(p.read()).toEqual(before);
    expect(readFileSync(outside, "utf8")).toBe(pkg("1.0.1"));
  });
});

test("an older release with a tampered previous version writes nothing", async () => {
  const p = project({ "package.json": pkg("1.0.1") });
  const tag = { id: "t", project: "p", tag: "release", content: "v1.0.1 — x", timestamp: "", prevVersion: '1", "a": "b' } as TagEntry;
  await p.undo(tag);
  expect(p.read()["package.json"]).toBe(pkg("1.0.1"));
});

describe("only the project's own version field is written", () => {
  test("a nested version before the real one", async () => {
    const nested = '{"name":"x","config":{"version":"0.1.0"},"note":"a \\"version\\": \\"9\\"","version":"1.0.0"}';
    const p = project({ "package.json": nested });
    await p.release("1.0.1");
    expect(JSON.parse(p.read()["package.json"])).toEqual({ ...JSON.parse(nested), version: "1.0.1" });
    expect(jsonVersion('{"config":{"version":"0.1.0"}}')).toBeNull();
    expect(jsonVersion('{"files":["version"],"version" : "2.0.0"}')?.from).toBe("2.0.0");
  });
  test("a dependency in Cargo.lock that shares the crate's name", () => {
    const dep = '[[package]]\nname = "x"\nversion = "0.4.0"\nsource = "registry+example"\n\n';
    const own = (v: string) => `[[package]]\nname = "x"\nversion = "${v}"\n`;
    expect(syncCargoLockContent(dep + own("1.0.0"), "x", "1.0.1")?.content).toBe(dep + own("1.0.1"));
    expect(syncCargoLockContent(dep, "x", "1.0.1")).toBeNull();
  });
});
