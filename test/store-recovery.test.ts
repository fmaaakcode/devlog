// Recovery paths that trusted what they found on disk (external review of v3.95.0).
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHIVE_DIR, archiveUndone, clearArchiveReadCache, currentArchiveMonth, readUndoneMonth } from "../src/event-archive";
import { atomicWriteText, ORPHAN_TMP_RE, tmpPathFor } from "../src/atomic-write";
import { DATA_DIR, dropCache, loadData, withData } from "../src/data";
import { isTombstone } from "../src/maintenance";
import { migrateDataFiles } from "../src/migrate";
import { restoreNewestBackup } from "../src/store-incidents";
import { parseTags } from "../src/tag-parser";
import type { ProjectProfile } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "devlog-recovery-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (name: string) => { const d = join(root, name); mkdirSync(d); return d; };

test("an undone row stays readable after a torn last line", async () => {
  const month = currentArchiveMonth();
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  appendFileSync(join(ARCHIVE_DIR, `undone-${month}.jsonl`), '{"undoneAt":"2026-01-01","entry":{"id":"torn');
  const entry = { id: "kept", project: "p", tag: "todo", content: "x", timestamp: "2026-01-01T00:00:00.000Z" };
  expect(await archiveUndone([{ undoneAt: "2026-01-02", project: "p", kind: "tag", entry }])).toBe(true);
  clearArchiveReadCache();
  expect((await readUndoneMonth(month)).some(r => (r.entry as { id?: string }).id === "kept")).toBe(true);
});

describe("restoring a backup", () => {
  const setup = (name: string, files: Record<string, string>) => {
    const d = dir(name);
    for (const [f, body] of Object.entries(files)) writeFileSync(join(d, f), body);
    return join(d, "tags.json");
  };
  test("a wrong shape and an empty copy give way to the older rows", async () => {
    const p = setup("shape", { "tags.2026-01-03.bak": "{}", "tags.2026-01-02.bak": "[]", "tags.2026-01-01.bak": '[{"id":"a"}]' });
    expect((await restoreNewestBackup<unknown[]>(p, []))?.from).toBe("tags.2026-01-01.bak");
    expect(readFileSync(p, "utf8")).toBe('[{"id":"a"}]');
  });
  test("only an empty copy of the right shape: used", async () => {
    const p = setup("empty", { "tags.2026-01-03.bak": "{}", "tags.2026-01-02.bak": "[]" });
    expect((await restoreNewestBackup<unknown[]>(p, []))?.from).toBe("tags.2026-01-02.bak");
  });
});

test("migration replaces a torn store at the destination and keeps the torn file", async () => {
  const src = dir("mig-src"), dest = dir("mig-dest");
  writeFileSync(join(src, "tags.json"), '[{"id":"a"}]');
  writeFileSync(join(src, "plans.json"), '["old"]');
  writeFileSync(join(src, "projects.json"), "{}");
  writeFileSync(join(dest, "tags.json"), '[{"id":');
  writeFileSync(join(dest, "plans.json"), '["mine"]');
  await migrateDataFiles(src, dest);
  expect(readFileSync(join(dest, "tags.json"), "utf8")).toBe('[{"id":"a"}]');
  expect(readFileSync(join(dest, "plans.json"), "utf8")).toBe('["mine"]');
  expect(readdirSync(dest).some(f => f.startsWith("tags.json.corrupt-"))).toBe(true);
});

test("a missing folder is swept only when its date proves the wait", () => {
  const p = (disconnectedSince: string) => ({ path: join(root, "gone"), disconnectedSince }) as ProjectProfile;
  const day = 86_400_000, at = (ms: number) => new Date(Date.now() + ms).toISOString();
  expect(["invalid", at(-day), at(day), at(-40 * day)].map(d => isTombstone(p(d)))).toEqual([false, false, false, true]);
});

test("writes of one file in the same millisecond do not share a temp file", async () => {
  const names = [tmpPathFor("x", 5), tmpPathFor("x", 5)];
  expect(new Set(names).size).toBe(2);
  expect(names.every(n => ORPHAN_TMP_RE.test(n))).toBe(true);
  const f = join(root, "same.json");
  await Promise.all(Array.from({ length: 20 }, (_, i) => atomicWriteText(f, `${i}`)));
  expect(existsSync(f)).toBe(true);
});

test("a store put back by hand is saved over, even with content seen before", async () => {
  const order = (id: string) => ({ id, project: "p", tag: "note", content: id, timestamp: "2026-01-01T00:00:00.000Z" });
  await withData(d => { d.tags = [order("a")]; });
  const file = join(DATA_DIR, "tags.json");
  writeFileSync(file, JSON.stringify([order("a"), order("b")]));
  dropCache();
  expect((await loadData()).tags.length).toBe(2);
  await withData(d => { d.tags = [order("a")]; });
  expect(JSON.parse(readFileSync(file, "utf8")).length).toBe(1);
});

describe("what ends a document", () => {
  test("a loosely spelled release line is text; a real tag still ends it", () => {
    const [doc, next] = parseTags("-(doc:plan) Plan\n- (release) Schedule\nthe end\n-(todo) after");
    expect(doc.content).toBe("Plan\n- (release) Schedule\nthe end");
    expect(next).toMatchObject({ tag: "todo", content: "after" });
    expect(parseTags("-(doc:plan) Plan\nx\n-(release) go").map(t => t.tag)).toEqual(["doc:plan", "release"]);
  });
  test("a bare undo reaches the server; other empty tags do not", () => {
    expect(parseTags("-(undo)\n-(todo)\n").map(t => t.tag)).toEqual(["undo"]);
  });
});
