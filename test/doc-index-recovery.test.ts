// A damaged document list is rebuilt from the documents, never read as empty:
// the next document used to replace the whole list with itself.
import { test, expect, afterAll, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docsDirFor, readIndex, writeDoc, appendDoc, applyTaskCompletion } from "../src/doc-store";

const root = mkdtempSync(join(tmpdir(), "devlog-idx-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dir = "", docs = "", n = 0;
const index = () => join(docs, "index.json");
const list = async () => (await readIndex(docs)).map(e => [e.slug, e.name, e.type]).sort();
const FULL = [["a-b", 'A & "B" <c>', "report"], ["plan", "Plan", "plan"]];

beforeEach(async () => {
  dir = join(root, `p${n++}`);
  docs = docsDirFor(dir);
  await writeDoc(dir, "p", "report", 'A & "B" <c>\nbody');
  rmSync(docs, { recursive: true });
  await writeDoc(dir, "p", "report", "A & \"B\" <c>\nbody");
  await writeDoc(dir, "p", "plan", "Plan\n- [ ] one");
  writeFileSync(join(docs, "mine.md"), "the user's own file");
});
const slugs = async () => (await list()).map(r => r.slice(1));
const names = FULL.map(r => r.slice(1));

for (const [what, text] of [["cut off", '[{"slug":"pl'], ["empty", ""], ["not a list", "{}"]] as const) {
  test(`${what}: still listed, and the next document keeps the others`, async () => {
    writeFileSync(index(), text);
    expect(await slugs()).toEqual(names);
    const r = await writeDoc(dir, "p", "readme", "New\nx");
    expect(r.recovered).toBe(2);
    expect(await slugs()).toEqual([...names, ["New", "readme"]].sort());
    const kept = readdirSync(docs).filter(f => f.startsWith("index.json.corrupt-"));
    expect(kept.map(f => readFileSync(join(docs, f), "utf8"))).toEqual([text]);
    expect((await writeDoc(dir, "p", "readme", "New\ny")).recovered).toBeUndefined();
  });
}

test("a missing list is rebuilt too, and a re-emitted plan replaces itself", async () => {
  rmSync(index());
  expect((await writeDoc(dir, "p", "plan", "Plan\n- [ ] two")).slug).toBe("plan");
  expect(await slugs()).toEqual(names);
});

test("update and checkbox closure survive a damaged list", async () => {
  writeFileSync(index(), "[");
  expect(await applyTaskCompletion(dir, "p", join(docs, "plan.md"), "one", true)).toBe(true);
  writeFileSync(index(), "[");
  await appendDoc(dir, "p", "Plan\nmore");
  expect(readFileSync(join(docs, "plan.md"), "utf8")).toBe("- [x] one\n\nmore\n");
  expect(await slugs()).toEqual(names);
});

test("a list that cannot be read stops the write instead of replacing it", async () => {
  rmSync(index());
  mkdirSync(index());   // reading a folder fails with something other than "not found"
  await expect(writeDoc(dir, "p", "readme", "New\nx")).rejects.toThrow();
  expect(readdirSync(docs)).not.toContain("new.md");
  expect(await readIndex(docs)).toEqual([]);
});

test("a healthy list never picks up files it does not know", async () => {
  writeFileSync(index(), "[]");
  expect(await readIndex(docs)).toEqual([]);
});
