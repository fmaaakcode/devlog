// End-to-end proof for the routes-workspace extraction (plan review-round-2 task
// 3.1: worklog + ignore moved out of server.ts into ./routes-workspace). Drives
// the group through the real subprocess server (shapes + validation paths).

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { asJson, scrubbedEnv } from "./_helpers";
import { spawn, type Subprocess } from "bun";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_PORT = 17797;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const PROJECT_ROOT = join(import.meta.dir, "..");
const JSON_HEADERS = { "Content-Type": "application/json" };

let server: Subprocess;
let dataDir: string;
let projDir: string;

async function waitForServer(maxMs = 8000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/data`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return;
    } catch { /* not ready */ }
    await Bun.sleep(100);
  }
  throw new Error(`server failed to start within ${maxMs}ms`);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "devlog-ws-r-"));
  server = spawn({
    cmd: ["bun", join("src", "server.ts")],
    cwd: PROJECT_ROOT,
    env: { ...scrubbedEnv(), DEVLOG_DATA_DIR: dataDir, DEVLOG_PORT: String(TEST_PORT), DEVLOG_VERSION_CHECK_DISABLED: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitForServer();
  // F-4.87: the worklog stamps REGISTERED projects only, so register one the
  // way a session does (SessionStart inject) before the notes below.
  projDir = mkdtempSync(join(tmpdir(), "devlog-ws-proj-"));
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(projDir)}&session_id=ws-e2e&type=SessionStart`, { signal: AbortSignal.timeout(10000) });
});

afterAll(async () => {
  try { server.kill(); } catch { /* dead */ }
  await Promise.race([server.exited, Bun.sleep(2000)]);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projDir, { recursive: true, force: true });
});

describe("routes-workspace (extracted group) still mounts + behaves", () => {
  test("POST /api/worklog → 200 and appends to the worklog", async () => {
    const r = await fetch(`${BASE}/api/worklog`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ cwd: projDir, text: "did a thing" }),
    });
    expect(r.status).toBe(200);
    expect((await asJson(r)).ok).toBe(true);
    const data = await asJson(await fetch(`${BASE}/api/data`));
    expect(data.worklog.some((w: { text: string }) => w.text === "did a thing")).toBe(true);
  });

  test("POST /api/ignore without a path → 400", async () => {
    const r = await fetch(`${BASE}/api/ignore`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({}) });
    expect(r.status).toBe(400);
  });

  test("POST /api/ignore for a path outside any known project → 403", async () => {
    const r = await fetch(`${BASE}/api/ignore`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ path: "/definitely/not/a/project", file: "x.ts" }),
    });
    expect(r.status).toBe(403);
  });

  test("POST /api/ignore: the answer matches the tree, and hiding a folder keeps the names it hid (#1543)", async () => {
    const sub = join(projDir, "sub");
    mkdirSync(sub);
    for (const f of ["one.ts", "two.ts", "#three.ts"]) writeFileSync(join(sub, f), "x\n");
    const name = Object.entries((await asJson(await fetch(`${BASE}/api/data`))).projects as Record<string, { path: string }>)
      .find(([, p]) => p.path.replace(/\\/g, "/").toLowerCase() === projDir.replace(/\\/g, "/").toLowerCase())?.[0] ?? "";
    const toggle = async (file?: string) => {
      const r = await fetch(`${BASE}/api/ignore`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ path: sub, ...(file ? { file } : {}) }) });
      return (await asJson(r)).ignored as boolean;
    };
    const shown = async (what: string) => JSON.stringify(await asJson(await fetch(`${BASE}/api/tree/${encodeURIComponent(name)}`))).includes(`"${what}"`);
    expect(await shown("two.ts")).toBe(true);
    for (const f of ["one.ts", "#three.ts"]) {
      expect(await toggle(f)).toBe(true);
      expect(await shown(f)).toBe(false);
    }
    expect(await toggle()).toBe(true);
    expect(await shown("two.ts")).toBe(false);
    expect(await toggle()).toBe(false);
    expect([await shown("two.ts"), await shown("one.ts"), await shown("#three.ts")]).toEqual([true, false, false]);
    expect(readFileSync(join(sub, ".devignore"), "utf8")).toBe("one.ts\n\\#three.ts\n");
    expect([await toggle("one.ts"), await toggle("#three.ts")]).toEqual([false, false]);
    expect(existsSync(join(sub, ".devignore"))).toBe(false);   // an empty file would hide the folder
    writeFileSync(join(sub, ".devignore"), "");                // the older way to hide one still toggles
    expect(await toggle()).toBe(false);
    expect(await shown("two.ts")).toBe(true);
  });

  test("guard still wraps the group: non-JSON POST /api/worklog → 415", async () => {
    const r = await fetch(`${BASE}/api/worklog`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" });
    expect(r.status).toBe(415);
  });
});
