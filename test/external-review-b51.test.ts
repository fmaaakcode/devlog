// External review, batch 51 (stores, locks, recovery): one check per confirmed finding.
// Store cases run in a child process: DATA_DIR and the cache are fixed per process.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupMalformedSecurityTags } from "../src/data";
import { withFileLock } from "../src/file-lock";
import { addAck, readAcks } from "../src/standards-ack";
import { openIncidents, restoreNewestBackup } from "../src/store-incidents";
import type { DevLogData, TagEntry } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "devlog-b51-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => { const d = join(root, `p${n++}`); mkdirSync(d); return d; };
const SRC = join(import.meta.dir, "../src").replaceAll("\\", "/");
const tag = (id: string, t = "todo", content = id) => ({ id, tag: t, content, project: "p", timestamp: "2026-11-02T03:00:00Z" });
const put = (dir: string, f: string, v: unknown) => writeFileSync(join(dir, f), typeof v === "string" ? v : JSON.stringify(v));

/** Run `body` in its own process on `dir`; returns what it passed to out(). */
async function child(dir: string, body: string): Promise<unknown> {
  const f = join(fresh(), "c.ts");
  writeFileSync(f, `import { mock } from "bun:test";
import * as fsp from "node:fs/promises";
const real = { ...fsp };
const out = (v) => console.log("OUT" + JSON.stringify(v));
${body}
process.exit(0);`);
  const p = Bun.spawn([process.execPath, f], { env: { ...process.env, DEVLOG_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const line = o.split("\n").find(l => l.startsWith("OUT"));
  if (!line) throw new Error(e || o);
  return JSON.parse(line.slice(3));
}

describe("stores", () => {
  test("a corrupt store that cannot be moved aside fails the load and stays as it was", async () => {
    const dir = fresh(), torn = '[{"id":"a"}';
    put(dir, "projects.json", {}); put(dir, "tags.json", torn); put(dir, "tags.2026-12-01.bak", [tag("saved")]);
    const r = await child(dir, `let held = true;
mock.module("node:fs/promises", () => ({ ...real, rename: async (a, b) => {
  if (held && String(b).includes(".corrupt-")) throw Object.assign(new Error("held"), { code: "EPERM" });
  return real.rename(a, b);
} }));
const { withData, loadData } = await import("${SRC}/data.ts");
let first = "";
try { await withData(d => { d.worklog.push({ project: "p" }); }); } catch (e) { first = e.code; }
const kept = await Bun.file(${JSON.stringify(join(dir, "tags.json"))}).text();
held = false;
out({ first, kept, later: (await loadData()).tags.map(t => t.id) });`);
    expect(r).toEqual({ first: "EPERM", kept: torn, later: ["saved"] });
    expect(readdirSync(dir).some(f => f.startsWith("tags.json.corrupt-"))).toBe(true);
    expect(openIncidents(dir)).toHaveLength(1);
  });

  test("all store files gone with backups still there: restored and reported", async () => {
    const dir = fresh();
    put(dir, "projects.2026-12-01.bak", { p: { name: "p" } }); put(dir, "tags.2026-12-01.bak", [tag("saved")]);
    const r = await child(dir, `const d = await (await import("${SRC}/data.ts")).loadData();
out([Object.keys(d.projects), d.tags.map(t => t.id)]);`);
    expect(r).toEqual([["p"], ["saved"]]);
    expect(openIncidents(dir).map(i => i.store).sort()).toEqual(["projects.json", "tags.json"]);
  });

  test("a real first boot stays empty and reports nothing", async () => {
    const dir = fresh();
    expect(await child(dir, `out((await (await import("${SRC}/data.ts")).loadData()).tags);`)).toEqual([]);
    expect(openIncidents(dir)).toEqual([]);
  });

  test("a failed save has finished all its writes before the next one starts", async () => {
    const dir = fresh();
    const r = await child(dir, `let slow = false;
mock.module("node:fs/promises", () => ({ ...real, rename: async (a, b) => {
  if (slow && String(b).endsWith("events.json")) throw Object.assign(new Error("full"), { code: "ENOSPC" });
  if (slow && String(b).endsWith("tags.json")) await Bun.sleep(400);
  return real.rename(a, b);
} }));
const { withData } = await import("${SRC}/data.ts");
const add = id => withData(d => { d.tags.push({ id, tag: "todo", content: id, project: "p", timestamp: "2026-11-02T03:00:00Z" }); d.events.push({ id }); });
await add("seed");
slow = true; let first = "";
try { await add("failed"); } catch (e) { first = e.code; }
slow = false;
await add("success");
await Bun.sleep(700);
out([first, JSON.parse(await Bun.file(${JSON.stringify(join(dir, "tags.json"))}).text()).some(t => t.id === "success")]);`);
    expect(r).toEqual(["ENOSPC", true]);
  });

  test("the newest copy of a day wins, whatever its name says", async () => {
    const dir = fresh();
    const at = (f: string, id: string, iso: string) => { put(dir, f, [tag(id)]); utimesSync(join(dir, f), new Date(iso), new Date(iso)); };
    at("tags.2026-12-29T23-00-00-000Z-pre-import.bak", "yesterday", "2026-12-30T20:00:00Z");
    at("tags.2026-12-30T08-00-00-000Z-pre-import.bak", "early", "2026-12-30T08:00:00Z");
    at("tags.2026-12-30.bak", "late", "2026-12-30T09:00:00Z");
    const newest = async () => (await restoreNewestBackup<TagEntry[]>(join(dir, "tags.json"), []))?.value[0].id;
    expect(await newest()).toBe("late");
    at("tags.2026-12-30T10-00-00-000Z-pre-clear.bak", "latest", "2026-12-30T10:00:00Z");
    expect(await newest()).toBe("latest");
  });

  test("the malformed-package cleanup removes only the rows it archived", async () => {
    for (const id of ["same", undefined]) {
      const data = { migrations: {}, tags: [{ ...tag("x", "security", "undefined@1 — bad"), id }, { ...tag("y"), id }] } as unknown as DevLogData;
      const archived: string[] = [];
      expect(await cleanupMalformedSecurityTags(data, async rows => { archived.push(...rows.map(r => r.tag)); return true; })).toBe(1);
      expect(archived).toEqual(["security"]);
      expect(data.tags.map(t => t.tag)).toEqual(["todo"]);
    }
  });

  test("an incident line without a date or a store is skipped, the rest are shown", () => {
    const dir = fresh(), at = new Date().toISOString();
    put(dir, "store-incidents.jsonl", ['{"store":"tags.json"}', `{"at":"${at}"}`, '{"store":"tags.json","at":"soon"}', "null", `{"store":"plans.json","at":"${at}"}`].join("\n"));
    expect(openIncidents(dir).map(i => i.store)).toEqual(["plans.json"]);
  });
});

describe("files shared between processes", () => {
  test("acks that cannot be read are never written over", async () => {
    const dir = fresh();
    mkdirSync(join(dir, ".devlog"));
    await addAck(dir, "K:1"); await addAck(dir, "K:2");
    const real = fsp.readFile;
    let busy = 2;
    const spy = spyOn(fsp, "readFile").mockImplementation((async (p: string, o: never) => {
      if (String(p).endsWith("standards-ack") && busy-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real(p, o);
    }) as never);
    try {
      expect((await addAck(dir, "third")).ok).toBe(true);
      expect(readAcks(dir)).toEqual(["K:1", "K:2", "third"]);
      busy = 99;
      expect((await addAck(dir, "fourth")).ok).toBe(false);
    } finally { spy.mockRestore(); }
    expect(readAcks(dir)).toEqual(["K:1", "K:2", "third"]);
  });

  test("an old lock is taken over only when its holder no longer runs", async () => {
    const file = join(fresh(), "x.md"), lock = `${file}.lock`;
    const old = new Date(Date.now() - 60_000);
    const gone = Bun.spawn([process.execPath, "-e", "0"]);
    await gone.exited;
    writeFileSync(lock, `${gone.pid}:dead`); utimesSync(lock, old, old);
    expect(await withFileLock(file, async () => "ran")).toBe("ran");
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, `${process.pid}:alive`); utimesSync(lock, old, old);
    let ran = false;
    await expect(withFileLock(file, async () => { ran = true; })).rejects.toThrow();
    expect(ran).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe(`${process.pid}:alive`);
  }, 20_000);
});
