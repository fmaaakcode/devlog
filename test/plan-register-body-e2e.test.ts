// A /api/plan body without usable `content` was read as an EMPTY plan: the stored steps
// were replaced by nothing under «Untitled plan», and sending the real file again gave
// every step a new number, all open (external review, batch 56 #2).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { DevLogData } from "../src/types";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 18950, BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "devlog-plan-body-"));
const cwd = join(root, "proj"), file_path = join(root, "plans", "native.md");
const MD = "# Billing\n\n### 1. Export\n\n### 2. Send\n";
let server: Subprocess;
const post = (path: string, body: unknown) => fetch(`${BASE}${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const plans = async () => (await asJson<DevLogData>(await fetch(`${BASE}/api/data`))).plans
  .map(p => ({ title: p.title, steps: p.steps.map(s => [s.num, s.text, s.completed]) }));

beforeAll(async () => {
  mkdirSync(join(root, "data")); mkdirSync(cwd);
  server = startServer(join(root, "data"), PORT);
  await waitForServer(BASE);
  await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(cwd)}&session_id=s&type=SessionStart`);
  await post("/api/plan", { cwd, file_path, content: MD });
  await post("/api/tags", { cwd, session_id: "s", entries: [{ tag: "done", content: "#1" }] });
});
afterAll(async () => { await stopServer(server); rmSync(root, { recursive: true, force: true }); });

const KEPT = [{ title: "Billing", steps: [[1, "Export", true], [2, "Send", false]] }];
for (const [name, body] of [
  ["null content", { cwd, file_path, content: null }],
  ["no content field", { cwd, file_path }],
  ["content of another type", { cwd, file_path, content: { text: MD } }],
  ["blank content", { cwd, file_path, content: " \n" }],
  ["no file path", { cwd, content: MD }],
  ["cut-off JSON", `{"cwd":${JSON.stringify(cwd)},"file_pa`],
] as const) {
  test(`${name}: refused, the stored plan is untouched`, async () => {
    const res = await post("/api/plan", body);
    expect(res.status).toBe(400);
    expect(typeof (await asJson(res)).error).toBe("string");
    expect(await plans()).toEqual(KEPT);
  });
}

test("the real file, sent again or edited, keeps numbers and progress", async () => {
  expect((await post("/api/plan", { cwd, file_path, content: MD })).status).toBe(200);
  expect(await plans()).toEqual(KEPT);
  await post("/api/plan", { cwd, file_path, content: `${MD}\n### 3. Archive\n` });
  expect((await plans())[0].steps).toEqual([[1, "Export", true], [2, "Send", false], [3, "Archive", false]]);
});
