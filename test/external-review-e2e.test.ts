// #1510 and #1512 against a real daemon: a release that waited for its check picks
// its number from the log as it is AFTER the check, and its outcome reaches the next
// prompt of the session that asked — even after the daemon was restarted.

import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asJson, startServer, stopServer, waitForServer } from "./_helpers";

const PORT = 17000;
const BASE = `http://127.0.0.1:${PORT}`;
const ENV = { DEVLOG_RELEASE_AUTOCHECK: "1", DEVLOG_AUTO_RESTART: "0", DEVLOG_NOTIFY: "0" };
let server: Subprocess, dataDir = "", proj = "";

const boot = async () => { server = startServer(dataDir, PORT, ENV); await waitForServer(BASE); };
const inject = async (type: string, session: string) =>
  (await fetch(`${BASE}/api/inject?cwd=${encodeURIComponent(proj)}&session_id=${session}&type=${type}&prompt=hi`, { signal: AbortSignal.timeout(15_000) })).text();
const post = async (entries: unknown[]) => asJson(await fetch(`${BASE}/api/tags`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: proj, session_id: "A", entries }) }));
const pending = () => JSON.parse(readFileSync(join(proj, ".devlog", "pending-release.json"), "utf8"));
const until = async (ok: () => boolean) => { for (let i = 0; i < 400; i++) { if (ok()) return; await Bun.sleep(40); } throw Error("timed out"); };

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "devlog-review-e2e-"));
  proj = join(dataDir, "shop");
  mkdirSync(join(proj, ".devlog"), { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", scripts: { test: "bun wait.ts" } }));
  writeFileSync(join(proj, "wait.ts"), 'await Bun.write(".devlog/started", "1"); while (!await Bun.file(".devlog/go").exists()) await Bun.sleep(30);');
  await boot();
  await inject("SessionStart", "A");
});
afterAll(async () => { await stopServer(server); rmSync(dataDir, { recursive: true, force: true }); });

test("a breaking change recorded during the check raises the major; the asker hears it after a restart", async () => {
  expect((await post([{ tag: "release", content: "better reports" }])).releaseChecking).toBeTruthy();
  await until(() => existsSync(join(proj, ".devlog", "started")));
  expect(pending()).toMatchObject({ tag: "release", content: "better reports" });
  await post([{ tag: "built", content: "new storage format", breaking: true }]);
  writeFileSync(join(proj, ".devlog", "go"), "1");
  await until(() => pending().status !== "checking");
  expect(pending()).toMatchObject({ status: "released", version: "v2.0.0" });
  expect(JSON.parse(readFileSync(join(proj, "package.json"), "utf8")).version).toBe("2.0.0");

  await stopServer(server);
  await boot();
  expect(await inject("UserPromptSubmit", "B")).not.toContain("2.0.0");
  expect(await inject("UserPromptSubmit", "A")).toContain("2.0.0");
  expect(await inject("UserPromptSubmit", "A")).not.toContain("2.0.0");
}, 60_000);
