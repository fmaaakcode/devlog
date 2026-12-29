// Faults that lose or misstate a record without a word (external review of
// v3.95.0): two daemons on one new folder, a number handed out twice, a wipe
// that leaves things behind, a version or document read only in part.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";
import type { DevLogData } from "../src/types";

const PORT = 18941, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-record-safety-"));
const dataDir = join(root, "data");
let server: Subprocess;

const project = (name: string, extra: object = {}) => ({
  name, path: join(root, name), description: "", blueprint: [], language: "", framework: "", libraries: [],
  files: {}, directories: [], totalFiles: 0, lastScan: "2026-01-01T00:00:00.000Z", ...extra,
});
const row = (id: string, tag: string, content: string, day: number, num?: number) =>
  ({ id, project: "behind", tag, content, timestamp: `2026-01-0${day}T00:00:00.000Z`, ...(num ? { num } : {}) });

beforeAll(async () => {
  mkdirSync(dataDir);
  mkdirSync(join(root, "behind"));
  writeFileSync(join(dataDir, "projects.json"), JSON.stringify({ behind: project("behind", { id: "id-behind", nextItemNum: 3 }) }));
  writeFileSync(join(dataDir, "tags.json"), JSON.stringify([
    row("a", "todo", "has the number", 1, 3), row("b", "todo", "never numbered", 1),
    // Reported, fixed, reported again — the last one is open and must get a number.
    row("c", "bug found", "came back", 1), row("d", "bug fix", "came back", 2), row("e", "bug found", "came back", 3),
  ]));
  server = startServer(dataDir, PORT);
  await waitForServer(BASE);
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

const all = async () => asJson<DevLogData>(await fetch(`${BASE}/api/data`));
async function fresh(name: string, version?: string) {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  if (version) writeFileSync(join(cwd, "package.json"), JSON.stringify({ name, version }));
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  const send = async (...entries: Array<{ tag: string; content: string; breaking?: boolean }>) => asJson(await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd, session_id: "s", entries }),
  }));
  return { cwd, send, version: () => JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version as string,
    tags: async () => (await all()).tags.filter(t => t.project === name) };
}

describe("numbers", () => {
  test("a counter behind the rows never hands out a used number; a returned bug gets one", async () => {
    let tags: DevLogData["tags"] = [];
    for (let i = 0; i < 40 && !tags.find(t => t.id === "b")?.num; i++) { tags = (await all()).tags.filter(t => t.project === "behind"); await Bun.sleep(50); }
    const num = (id: string) => tags.find(t => t.id === id)?.num;
    expect([num("a"), num("b"), num("c"), num("e")]).toEqual([3, 4, undefined, 5]);
  });
});

describe("release version", () => {
  test("the breaking mark survives a repeat, in one reply and across replies", async () => {
    const one = await fresh("brk-one", "1.0.0");
    await one.send({ tag: "built", content: "new API" }, { tag: "built", content: "new API", breaking: true }, { tag: "release", content: "go" });
    expect(one.version()).toBe("2.0.0");
    const two = await fresh("brk-two", "1.0.0");
    await two.send({ tag: "built", content: "new API" });
    await two.send({ tag: "built", content: "new API", breaking: true });
    await two.send({ tag: "release", content: "go" });
    expect(two.version()).toBe("2.0.0");
  });

  test.each([["V1.0.1", "1.0.1"], ["v1.2 — small", "1.2.0"], ["v2.0.0-rc-test", "2.0.0-rc-test"], ["2.5x faster", "1.0.1"]])(
    "%s from 1.0.0 writes %s everywhere", async (asked, written) => {
      const p = await fresh(`ver-${written}-${asked.length}`, "1.0.0");
      await p.send({ tag: "release", content: asked });
      expect(p.version()).toBe(written);
      expect((await p.tags()).find(t => t.tag === "release")?.content).toStartWith(`v${written}`);
    });

  test.each(["v2", "v1.2.x", "1.2.3_4"])("%s is refused out loud, nothing stored", async (asked) => {
    const p = await fresh(`bad-${asked}`, "1.0.0");
    const r = await p.send({ tag: "release", content: asked });
    expect(JSON.stringify(r.rejections)).toContain(asked);
    expect([p.version(), (await p.tags()).length]).toEqual(["1.0.0", 0]);
  });
});

test("a bare undo removes nothing and says so", async () => {
  const p = await fresh("undo");
  await p.send({ tag: "todo", content: "keep me" });
  const r = await p.send({ tag: "undo", content: "" });
  expect(JSON.stringify(r.rejections)).toContain("-(undo) #N");
  expect((await p.tags()).length).toBe(1);
});

test("documents written at the same moment are all listed", async () => {
  const { writeDoc, readIndex } = await import("../src/doc-store");
  const dir = join(root, "docs-race");
  mkdirSync(dir);
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeDoc(dir, "p", "report", `Doc ${i}\nbody`)));
  expect((await readIndex(join(dir, ".devlog", "docs"))).length).toBe(8);
});

test("two daemons started together on a folder that does not exist: one serves", async () => {
  const dir = join(root, "not", "there", "yet");
  const pair = [startServer(dir, 18942), startServer(dir, 18943)];
  const first = await Promise.race(pair.map(async (p, i) => { await p.exited; return i; }));
  expect(pair[first].exitCode).toBe(1);
  await waitForServer(`http://127.0.0.1:${first ? 18942 : 18943}`);
  await stopServer(pair[1 - first]);
}, 30000);

// Last: it empties the store.
test("«clear all» leaves no message and no standing order", async () => {
  const p = await fresh("mail");
  await p.send({ tag: "to:behind", content: "please look" });
  const metaFile = join(dataDir, "meta.json");
  expect(JSON.parse(readFileSync(metaFile, "utf8")).messages.length).toBe(1);
  const r = await fetch(`${BASE}/api/data/clear`, { method: "DELETE", headers: { "X-Confirm": "yes" } });
  expect(r.status).toBe(200);
  const meta = JSON.parse(readFileSync(metaFile, "utf8"));
  for (const [k, v] of Object.entries(meta)) expect([k, Object.keys(v as object).length]).toEqual([k, 0]);
  expect(readdirSync(dataDir).some(f => f.includes("pre-clear"))).toBe(true);
});
