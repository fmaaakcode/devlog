// Regression: ensure-server.sh owns the /api/inject POST and speaks to the
// user ONLY via stdout. The old form (`ensure-server.sh | curl`) reserved
// stdout for the pipe, so the Bun-missing hint went to stderr — which Claude
// Code discards for a hook that exits 0. Field test on a raw Windows 10 box:
// two full sessions on a machine without Bun produced zero visible output.
// These tests pin the three stdout contracts:
//   1. Bun missing  → {"systemMessage": ...} JSON, exit 0 (en + ar)
//   2. autostart off → stdin drained, inject attempted, exit 0 (no hang)
//   3. server alive  → the inject response (hookSpecificOutput JSON) is
//      relayed on stdout unchanged

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBash, scrubbedEnv } from "./_helpers";

const PROJECT_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(PROJECT_ROOT, "ensure-server.sh").replaceAll("\\", "/");

// Git Bash first on Windows — Bun.which("bash") can land on the WSL shim,
// which can't read Windows paths and would fail for the wrong reason.
const BASH = findBash();

// A PATH with coreutils but no bun (bun installs under ~/.bun/bin or a
// setup-bun dir, never /usr/bin:/bin). msys maps /usr/bin for Git Bash.
const NO_BUN_PATH = "/usr/bin:/bin";

// msys auto-converts well-known vars like HOME to POSIX form, but NOT our
// custom DEVLOG_BUN_HOME — a raw `C:\...` value would smuggle a colon into
// PATH (its separator in bash) and break the fallback append. Convert here.
function msysPath(p: string): string {
  if (process.platform !== "win32") return p;
  return p.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
}

async function runScript(opts: { env?: Record<string, string>; args?: string[]; payload?: string }) {
  // A PATH override rides ARGV (a bash -c wrapper), never the spawn env (#561):
  // Bun.spawn on Windows merges the parent environment into the child, and the
  // resulting PATH-vs-Path case collision is resolved by map layout — with the
  // real process.env spread plus a few keys, the override silently LOSES and
  // the script sees the machine's true PATH (real bun found → the "no bun"
  // scenario collapses; Git's /usr/bin lost → coreutils vanish). Same lesson
  // as --bun-home above: argv provably crosses everywhere, env doesn't.
  const { PATH: pathOverride, ...restEnv } = opts.env ?? {};
  const cmd = pathOverride !== undefined
    ? [BASH as string, "-c", 'export PATH="$0"; exec bash "$1" "${@:2}"', pathOverride, SCRIPT, ...(opts.args ?? [])]
    : [BASH as string, SCRIPT, ...(opts.args ?? [])];
  const proc = spawn({
    cmd,
    cwd: PROJECT_ROOT,
    env: { ...scrubbedEnv(), ...restEnv },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  proc.stdin.write(opts.payload ?? "{}");
  proc.stdin.end();
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
}

describe.skipIf(!BASH)("ensure-server.sh stdout contract", () => {
  // `--bun-home` points the script's ~/.bun/bin fallback at an empty dir —
  // these tests simulate a machine with no bun anywhere. Passed as an ARGUMENT,
  // not an env var: two CI-red rounds on the Windows runner (HOME, then
  // DEVLOG_BUN_HOME) died on unprovable env propagation into Git Bash children;
  // argv provably crosses everywhere. The guard test below pins the env
  // question itself so a future failure names the real culprit.
  let bareHome: string;
  beforeAll(() => { bareHome = mkdtempSync(join(tmpdir(), "ensure-hook-home-")); });
  afterAll(() => { rmSync(bareHome, { recursive: true, force: true }); });

  test("assumption guard: custom env vars DO reach Git Bash children", async () => {
    // DEVLOG_LANG (and PORT) ride the environment in production. If this fails
    // on some runner, the bug is env propagation — migrate those to arguments
    // too; do NOT paper over the scenario tests.
    const proc = spawn({
      cmd: [BASH as string, "-c", 'printf "%s" "$DEVLOG_ENV_PROBE"'],
      env: { ...scrubbedEnv(), DEVLOG_ENV_PROBE: "probe-7f2" },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(code).toBe(0);
    expect(out).toBe("probe-7f2");
  });

  test("Bun missing → systemMessage JSON on stdout, exit 0 (English default)", async () => {
    const { code, out, err } = await runScript({
      args: ["--bun-home", msysPath(bareHome)],
      env: { PATH: NO_BUN_PATH, DEVLOG_LANG: "en", DEVLOG_PORT: "17915", DEVLOG_DEBUG: "1" },
    });
    expect(code).toBe(0);
    // Read the script's own testimony BEFORE asserting behavior: three CI-red
    // rounds went to deducing these two values — now a failure log prints them.
    expect(err).toContain(`BUN_HOME=${msysPath(bareHome)}`);
    expect(err).toContain("bun=(not found)");
    const parsed = JSON.parse(out.trim());
    expect(parsed.systemMessage).toContain("Bun is not installed");
    expect(parsed.systemMessage).toContain("bun.sh/install");
    // Stale-PATH wording (#525): a new session in an old window isn't enough.
    expect(parsed.systemMessage).toContain("NEW terminal window");
    // The message must NOT ride the discarded channel anymore.
    expect(err).not.toContain("Bun is not installed");
  });

  test("Bun missing under DEVLOG_LANG=ar → Arabic systemMessage", async () => {
    const { code, out, err } = await runScript({
      args: ["--bun-home", msysPath(bareHome)],
      env: { PATH: NO_BUN_PATH, DEVLOG_LANG: "ar", DEVLOG_PORT: "17915", DEVLOG_DEBUG: "1" },
    });
    expect(code).toBe(0);
    expect(err).toContain(`BUN_HOME=${msysPath(bareHome)}`);
    expect(err).toContain("bun=(not found)");
    const parsed = JSON.parse(out.trim());
    expect(parsed.systemMessage).toContain("Bun غير مثبّت");
    expect(parsed.systemMessage).toContain("نافذة طرفية جديدة");
    expect(parsed.systemMessage).toContain("bun.sh/install");
  });

  test("stale PATH but bun at <bun-home>/.bun/bin → fallback finds OUR shim, no message", async () => {
    // A shim standing in for the real binary at the default install location:
    // `command -v bun` must succeed via the fallback even though PATH is stale.
    // The shim drops a marker file when executed, so this asserts the fallback
    // found THE SHIM — not a real ~/.bun/bin that happens to exist on the
    // machine (the CI-red trap: this test once passed on the Windows runner
    // for the wrong reason and couldn't tell anyone).
    const home = mkdtempSync(join(tmpdir(), "ensure-hook-bunhome-"));
    try {
      const binDir = join(home, ".bun", "bin");
      const marker = join(home, "shim-ran.marker");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "bun"), `#!/bin/sh\n: > "${msysPath(marker)}"\nexit 0\n`);
      chmodSync(join(binDir, "bun"), 0o755);
      const { code, out, err } = await runScript({
        args: ["--bun-home", msysPath(home)],
        env: { PATH: NO_BUN_PATH, DEVLOG_PORT: "17914", DEVLOG_LANG: "en", DEVLOG_DEBUG: "1" },
      });
      expect(code).toBe(0);
      // Testimony first: the fallback resolved to OUR temp root and the bun it
      // found lives inside it — not a real install elsewhere on the machine.
      expect(err).toContain(`BUN_HOME=${msysPath(home)}`);
      expect(err).toContain("fallback_dir_exists=yes");
      expect(err).toContain(`bun=${msysPath(join(binDir, "bun"))}`);
      // No install hint — and the dead test port means no inject response either.
      expect(out).not.toContain("systemMessage");
      // The fingerprint: our shim actually executed (spawn path went through it).
      expect(existsSync(marker)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15000);

  test("autostart off + dead port → stdin drained, empty stdout, exit 0", async () => {
    const { code, out } = await runScript({
      env: { DEVLOG_AUTOSTART_OFF: "1", DEVLOG_PORT: "17913" },
      payload: JSON.stringify({ hook_event_name: "SessionStart", cwd: PROJECT_ROOT }),
    });
    expect(code).toBe(0);
    expect(out.trim()).toBe("");
  });
});

// Passthrough against a real server: the response Claude Code used to get from
// the outer curl must now arrive via the script itself.
const TEST_PORT = 17812;
const BASE = `http://127.0.0.1:${TEST_PORT}`;

describe.skipIf(!BASH)("ensure-server.sh inject passthrough (live server)", () => {
  let dataDir: string, projDir: string, server: Subprocess;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "ensure-hook-data-"));
    projDir = mkdtempSync(join(tmpdir(), "ensure-hook-proj-"));
    server = spawn({
      cmd: ["bun", join("src", "server.ts")],
      cwd: PROJECT_ROOT,
      env: { ...scrubbedEnv(), DEVLOG_DATA_DIR: dataDir, DEVLOG_PORT: String(TEST_PORT), DEVLOG_VERSION_CHECK_DISABLED: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { if ((await fetch(`${BASE}/api/ping`, { signal: AbortSignal.timeout(500) })).ok) break; } catch { /* not up yet */ }
      await Bun.sleep(100);
    }
  });
  afterAll(async () => {
    try { server.kill(); } catch { /* already exited */ }
    await Promise.race([server.exited, Bun.sleep(2000)]);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(projDir, { recursive: true, force: true });
  });

  test("relays the server's hookSpecificOutput JSON on stdout", async () => {
    const { code, out } = await runScript({
      env: { DEVLOG_PORT: String(TEST_PORT) },
      args: ["--plugin"],
      payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "ensure-hook-e2e", cwd: projDir }),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.trim());
    expect(parsed.hookSpecificOutput).toBeDefined();
    expect(parsed.hookSpecificOutput.hookEventName).toBeDefined();
  });
});

// Plugin-update takeover: a plugin update never restarts the daemon, so the old
// version keeps the port and issues stale verdicts under current-version hooks
// (live 2026-07-23: a 3.25.0 daemon refused a 3.26.0 session's go: asks). The
// script must kill a port-holding daemon ONLY when both its own root and the
// daemon's root are plugin-cache paths of different versions — a dev-rooted
// daemon stays untouched. The fake daemon below serves /api/ping and
// /api/daemon-id with a scripted root; --self-root is the test seam for the
// script's own root (argv, same rationale as --bun-home).
describe.skipIf(!BASH)("ensure-server.sh plugin-update takeover", () => {
  const CACHE_A = "C:/Users/x/.claude/plugins/cache/devlog/devlog/1.0.0";

  function spawnFakeDaemon(port: number, root: string): Subprocess {
    return spawn({
      cmd: ["bun", "-e", `
        Bun.serve({ port: ${port}, fetch(req) {
          const p = new URL(req.url).pathname;
          if (p === "/api/ping") return new Response("ok");
          if (p === "/api/daemon-id") return Response.json({ pid: process.pid, root: ${JSON.stringify(root)}, port: ${port} });
          return new Response("nf", { status: 404 });
        }});
      `],
      cwd: PROJECT_ROOT,
      stdout: "pipe", stderr: "pipe",
    });
  }
  async function waitPing(port: number): Promise<void> {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { if ((await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(500) })).ok) return; } catch { /* not up yet */ }
      await Bun.sleep(100);
    }
    throw new Error("fake daemon never came up");
  }
  // A plugin-cache-SHAPED temp root with no src/server.ts inside: the takeover's
  // respawn attempt no-ops harmlessly instead of launching a real server.
  function makeCacheRoot(version: string): string {
    const base = mkdtempSync(join(tmpdir(), "ensure-takeover-"));
    const root = join(base, "plugins", "cache", "devlog", "devlog", version);
    mkdirSync(root, { recursive: true });
    return root;
  }

  test("daemon from a DIFFERENT plugin-cache version is killed", async () => {
    const port = 17916;
    const fake = spawnFakeDaemon(port, CACHE_A);
    const selfRoot = makeCacheRoot("2.0.0");
    try {
      await waitPing(port);
      const { code, err } = await runScript({
        env: { DEVLOG_PORT: String(port), DEVLOG_DEBUG: "1" },
        args: ["--plugin", "--self-root", msysPath(selfRoot)],
        payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "takeover-e2e", cwd: PROJECT_ROOT }),
      });
      expect(code).toBe(0);
      expect(err).toContain("takeover: stale plugin daemon");
      const died = await Promise.race([fake.exited.then(() => true), Bun.sleep(6000).then(() => false)]);
      expect(died).toBe(true);
    } finally {
      try { fake.kill(); } catch { /* already dead — the point */ }
      rmSync(join(selfRoot, "..", "..", "..", "..", ".."), { recursive: true, force: true });
    }
  }, 30000);

  test("dev-rooted daemon is NEVER touched by a plugin hook (deliberate setup)", async () => {
    const port = 17917;
    const fake = spawnFakeDaemon(port, "D:/some/dev/tree");
    const selfRoot = makeCacheRoot("2.0.0");
    try {
      await waitPing(port);
      const { code, err } = await runScript({
        env: { DEVLOG_PORT: String(port), DEVLOG_DEBUG: "1" },
        args: ["--plugin", "--self-root", msysPath(selfRoot)],
        payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "takeover-e2e-dev", cwd: PROJECT_ROOT }),
      });
      expect(code).toBe(0);
      expect(err).not.toContain("takeover: stale plugin daemon");
      // Still alive: the ping answers after the script finished.
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
      expect(r.ok).toBe(true);
    } finally {
      try { fake.kill(); } catch { /* cleanup */ }
      await Promise.race([fake.exited, Bun.sleep(2000)]);
      rmSync(join(selfRoot, "..", "..", "..", "..", ".."), { recursive: true, force: true });
    }
  }, 30000);

  test("a session left on an OLDER version never takes the port back (#1469)", async () => {
    const port = 17992;
    const fake = spawnFakeDaemon(port, CACHE_A.replace("1.0.0", "3.10.0"));
    const selfRoot = makeCacheRoot("3.9.0");
    try {
      await waitPing(port);
      const { code, err } = await runScript({
        env: { DEVLOG_PORT: String(port), DEVLOG_DEBUG: "1" },
        args: ["--plugin", "--self-root", msysPath(selfRoot)],
        payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "takeover-e2e-older", cwd: PROJECT_ROOT }),
      });
      expect(code).toBe(0);
      expect(err).not.toContain("takeover: stale plugin daemon");
      // Still alive: the ping answers after the script finished.
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
      expect(r.ok).toBe(true);
    } finally {
      try { fake.kill(); } catch { /* cleanup */ }
      await Promise.race([fake.exited, Bun.sleep(2000)]);
      rmSync(join(selfRoot, "..", "..", "..", "..", ".."), { recursive: true, force: true });
    }
  }, 30000);

  test("same plugin-cache version already on the port → no kill, no respawn", async () => {
    const port = 17918;
    const selfRoot = makeCacheRoot("3.0.0");
    // The daemon reports the SAME root the script owns (spelled with backslashes,
    // as the real /api/daemon-id does on Windows) — spelling must not trigger it.
    const fake = spawnFakeDaemon(port, selfRoot.replaceAll("/", "\\"));
    try {
      await waitPing(port);
      const { code, err } = await runScript({
        env: { DEVLOG_PORT: String(port), DEVLOG_DEBUG: "1" },
        args: ["--plugin", "--self-root", msysPath(selfRoot)],
        payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "takeover-e2e-same", cwd: PROJECT_ROOT }),
      });
      expect(code).toBe(0);
      expect(err).not.toContain("takeover: stale plugin daemon");
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
      expect(r.ok).toBe(true);
    } finally {
      try { fake.kill(); } catch { /* cleanup */ }
      await Promise.race([fake.exited, Bun.sleep(2000)]);
      rmSync(join(selfRoot, "..", "..", "..", "..", ".."), { recursive: true, force: true });
    }
  }, 30000);

  // Readiness round 2 (2026-08-18): a FOREIGN HTTP service on the port used to
  // pass as a live DevLog — `curl -s` exits 0 on any response — so the hooks
  // talked to a stranger forever and nothing was ever said. The probe now reads
  // the body: not "ok" → a systemMessage on stdout, exit 0, no spawn attempt.
  test("foreign HTTP service on the port → visible message, no takeover, no spawn", async () => {
    const port = 17701;
    const foreign = spawn({
      cmd: ["bun", "-e", `Bun.serve({ port: ${port}, fetch() { return new Response("<html>not devlog</html>"); } });`],
      cwd: PROJECT_ROOT, stdout: "pipe", stderr: "pipe",
    });
    const selfRoot = makeCacheRoot("4.0.0");
    try {
      await waitPing(port);
      const { code, out, err } = await runScript({
        env: { DEVLOG_PORT: String(port), DEVLOG_DEBUG: "1", DEVLOG_LANG: "en" },
        args: ["--plugin", "--self-root", msysPath(selfRoot)],
        payload: JSON.stringify({ hook_event_name: "SessionStart", session_id: "foreign-port", cwd: PROJECT_ROOT }),
      });
      expect(code).toBe(0);
      const msg = JSON.parse(out.trim()) as { systemMessage?: string };
      expect(msg.systemMessage ?? "").toContain(`Port ${port} is held by another service`);
      expect(msg.systemMessage ?? "").toContain("DEVLOG_PORT");
      expect(err).not.toContain("takeover: stale plugin daemon");
      // The stranger is untouched: still answering after the script finished.
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
      expect(await r.text()).toContain("not devlog");
    } finally {
      try { foreign.kill(); } catch { /* cleanup */ }
      await Promise.race([foreign.exited, Bun.sleep(2000)]);
      rmSync(join(selfRoot, "..", "..", "..", "..", ".."), { recursive: true, force: true });
    }
  }, 30000);
});
