// Two places where a file DevLog did not make was lost or let out: a page of the user's
// own under a new document's name (external review, batch 57 #1), and an environment file
// in a service's folder carried into the public copy (batch 54 #2).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeDoc } from "../src/doc-store";
import { planSnapshot, shippable } from "../src/publish-snapshot";

const root = mkdtempSync(join(tmpdir(), "devlog-keep-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a new document never lands on a page it did not write", async () => {
  const docs = join(root, ".devlog", "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "alpha.html"), "mine");
  const first = await writeDoc(root, "p", "report", "Alpha\nnew text");
  expect(readFileSync(join(docs, "alpha.html"), "utf8")).toBe("mine");
  expect(first.slug).toBe("alpha-2");
  // The same name again updates that document, it does not move on to alpha-3.
  expect((await writeDoc(root, "p", "report", "Alpha\nsecond")).slug).toBe("alpha-2");
});

test("an environment file is never shipped, in any folder", () => {
  for (const f of [".env", ".env.local", "backend/.env", "a/b/.env.production", "svc/.ENV", "backend/.env/keys.txt"]) expect([f, shippable(f)]).toEqual([f, false]);
  for (const f of ["src/env.ts", "src/.environment.ts", "docs/my.env.md", "backend/env/x.ts"]) expect([f, shippable(f)]).toEqual([f, true]);
  expect(planSnapshot("/s", ["backend/.env", "a.ts"], "/t", [], () => false).copy).toEqual(["a.ts"]);
});
