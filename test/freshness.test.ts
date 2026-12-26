// #326: daemon-freshness comparison, now IN the server and unit-testable (the
// portability fix moved it out of the GNU-only `find -newermt` shell). Pins the
// pure verdict + the mtime gather so a regression surfaces here, not silently on
// macOS.

import { test, expect, describe, afterEach } from "bun:test";
import { isStale, isMutatingRequest, newestSourceMtime, shouldAutoRestart, staleInjectWarning, criticalEnv, envDrift, foreignRootWarning, isPluginCacheRoot } from "../src/freshness";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("isStale (pure verdict)", () => {
  test("stale when a source file is newer than boot", () => {
    expect(isStale(1000, 2000)).toBe(true);
  });
  test("fresh when nothing is newer than boot", () => {
    expect(isStale(2000, 1000)).toBe(false);
  });
  test("equal mtime is NOT stale (strict >)", () => {
    expect(isStale(1500, 1500)).toBe(false);
  });
  test("no source found (0) is never stale — the compiled-binary case", () => {
    expect(isStale(Date.now(), 0)).toBe(false);
  });
});

describe("foreign-rooted daemon (#600)", () => {
  test("daemon serving a DIFFERENT tree than the probing hook → warning naming the daemon's root", () => {
    const w = foreignRootWarning("C:/Users/x/.claude/plugins/devlog", "D:/helper");
    expect(w).not.toBeNull();
    expect(w).toContain("C:/Users/x/.claude/plugins/devlog");
  });

  test("same root → silent, tolerant of slash/case/trailing-slash noise (Windows)", () => {
    expect(foreignRootWarning("D:\\Helper\\", "d:/helper")).toBeNull();
    expect(foreignRootWarning("D:/helper", "D:/helper")).toBeNull();
  });

  test("MSYS spelling of the same tree is not foreign — git-bash hooks send /d/helper", () => {
    expect(foreignRootWarning("D:\\helper", "/d/helper")).toBeNull();
    expect(foreignRootWarning("D:/helper", "/c/other")).not.toBeNull();   // different drive stays foreign
  });

  test("no hook root advertised (older hook) → silent, never a false alarm", () => {
    expect(foreignRootWarning("D:/helper", "")).toBeNull();
  });

  test("plugin-vs-plugin version mismatch → dedicated wording naming both roots", () => {
    const daemon = "C:\\Users\\x\\.claude\\plugins\\cache\\devlog\\devlog\\3.25.0";
    const hook = "/c/users/x/.claude/plugins/cache/devlog/devlog/3.26.0";
    const w = foreignRootWarning(daemon, hook);
    expect(w).not.toBeNull();
    expect(w).toContain("3.25.0");
    expect(w).toContain("3.26.0");
    // The generic "restart from this root" dev wording is wrong here — the fix
    // is killing the old plugin daemon, and the message must say so.
    expect(w!.includes("plugin version") || w!.includes("نسخة إضافة")).toBe(true);
  });

  test("a plugin daemon of the same or a newer version is not a defect (#1469)", () => {
    const at = (home: string, v: string) => `C:/Users/x/${home}/plugins/cache/devlog/devlog/${v}`;
    expect(foreignRootWarning(at(".codex", "3.10.0"), at(".claude", "3.10.0"))).toBeNull();
    expect(foreignRootWarning(at(".claude", "3.10.0"), at(".claude", "3.9.0"))).toBeNull();
    expect(foreignRootWarning(at(".claude", "3.9.0"), at(".claude", "3.10.0"))).not.toBeNull();
  });

  test("isPluginCacheRoot tells cache paths from dev trees, either slash direction", () => {
    expect(isPluginCacheRoot("C:\\Users\\x\\.claude\\plugins\\cache\\devlog\\devlog\\3.25.0")).toBe(true);
    expect(isPluginCacheRoot("/c/users/x/.claude/plugins/cache/devlog/devlog/3.26.0")).toBe(true);
    expect(isPluginCacheRoot("D:/helper")).toBe(false);
    expect(isPluginCacheRoot("")).toBe(false);
  });
});

// The inject-warnings gate (#600 exemption, narrowed): plugin sessions stay
// silent about a dev-rooted daemon (deliberate setup) but MUST warn when the
// daemon is an older plugin version — the blanket exemption used to silence
// exactly the live 2026-07-23 failure (3.25.0 daemon under a 3.26.0 session).
describe("foreign-root warning gate for plugin sessions", () => {
  const baseCtx = {
    bootMs: 0, transcriptPath: "", sessionId: "gate-test", project: "",
  };

  test("plugin session + plugin-vs-plugin mismatch → warns", async () => {
    const { injectSystemMessages } = await import("../src/inject-warnings");
    const msg = await injectSystemMessages("SessionStart", {
      ...baseCtx,
      root: "C:\\Users\\x\\.claude\\plugins\\cache\\devlog\\devlog\\3.25.0",
      hookRoot: "C:\\Users\\x\\.claude\\plugins\\cache\\devlog\\devlog\\3.26.0",
      plugin: true,
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("3.25.0");
  });

  test("plugin session + dev-rooted daemon → still silent (deliberate dev setup)", async () => {
    const { injectSystemMessages } = await import("../src/inject-warnings");
    const msg = await injectSystemMessages("SessionStart", {
      ...baseCtx,
      root: "D:/helper",
      hookRoot: "C:\\Users\\x\\.claude\\plugins\\cache\\devlog\\devlog\\3.26.0",
      plugin: true,
    });
    expect(msg ?? "").not.toContain("D:/helper");
  });
});

describe("critical-env fingerprint (#595)", () => {
  test("criticalEnv resolves the three values that pick store/port/language", () => {
    const e = criticalEnv();
    expect(typeof e.dataDir).toBe("string");
    expect(e.dataDir.length).toBeGreaterThan(0);
    expect(Number.isInteger(e.port)).toBe(true);
    expect(["en", "ar"]).toContain(e.lang);
  });

  test("aligned envs report no drift", () => {
    const e = { dataDir: "D:/x/data", port: 7777, lang: "en" };
    expect(envDrift(e, { ...e })).toEqual([]);
  });

  test("slash/case path noise is not drift (Windows)", () => {
    expect(envDrift(
      { dataDir: "D:\\Data\\DevLog\\", port: 7777, lang: "ar" },
      { dataDir: "d:/data/devlog", port: 7777, lang: "ar" },
    )).toEqual([]);
  });

  test("each drifted value is named — the 2026-07-08 stale-lang revival shape", () => {
    expect(envDrift(
      { dataDir: "D:/old-store", port: 7777, lang: "en" },
      { dataDir: "D:/new-store", port: 8888, lang: "ar" },
    )).toEqual(["DEVLOG_DATA_DIR", "DEVLOG_PORT", "DEVLOG_LANG"]);
    expect(envDrift(
      { dataDir: "D:/s", port: 7777, lang: "en" },
      { dataDir: "D:/s", port: 7777, lang: "ar" },
    )).toEqual(["DEVLOG_LANG"]);
  });
});

// #619: wrapRoutes noted EVERY guarded method — including GET — so any polling
// client (an open dashboard tab, a monitoring probe) reset the idle clock
// forever and the self-restart never fired. Only real mutations may hold it.
describe("isMutatingRequest (what holds the watchdog)", () => {
  test("GET never holds the restart", () => {
    expect(isMutatingRequest("GET")).toBe(false);
  });
  test("mutating methods hold it", () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(isMutatingRequest(m)).toBe(true);
  });
});

describe("shouldAutoRestart (the watchdog's pure decision)", () => {
  // Base: booted at t=0, source edited at t=60s, checked at t=120s, last
  // mutating request at t=10s, no prior attempt → every guard satisfied.
  const base = {
    now: 120_000, bootMs: 0, newestSourceMs: 60_000,
    lastMutationMs: 10_000, attemptedForMtime: 0,
  };

  test("restarts when stale + source quiet + idle + first attempt", () => {
    expect(shouldAutoRestart(base)).toBe(true);
  });

  test("never when not stale", () => {
    expect(shouldAutoRestart({ ...base, newestSourceMs: 0 })).toBe(false);
    expect(shouldAutoRestart({ ...base, bootMs: 70_000 })).toBe(false);
  });

  test("holds while the source is still settling (edit burst ≠ a version)", () => {
    expect(shouldAutoRestart({ ...base, newestSourceMs: base.now - 5_000 })).toBe(false);
  });

  test("holds while mutating traffic is fresh (a session is mid-turn)", () => {
    expect(shouldAutoRestart({ ...base, lastMutationMs: base.now - 5_000 })).toBe(false);
  });

  test("one shot per source state — a failed respawn can't loop", () => {
    expect(shouldAutoRestart({ ...base, attemptedForMtime: base.newestSourceMs })).toBe(false);
  });

  test("a NEWER edit re-arms after an attempt", () => {
    expect(shouldAutoRestart({
      ...base, attemptedForMtime: base.newestSourceMs, newestSourceMs: 90_000,
    })).toBe(true);
  });

  test("thresholds are tunable", () => {
    const c = { ...base, newestSourceMs: base.now - 5_000 };
    expect(shouldAutoRestart(c)).toBe(false);              // default 20s quiet
    expect(shouldAutoRestart({ ...c, quietMs: 1_000 })).toBe(true);
  });

  // The v3.70.5 release sat at "checking" with no process behind it: its
  // auto-check ran minutes after the POST returned, the idle clock read
  // "nothing in flight", and a self-restart killed the check.
  test("never while background work holds it — and the held beat is not spent", () => {
    expect(shouldAutoRestart({ ...base, holds: 1 })).toBe(false);
    expect(shouldAutoRestart({ ...base, holds: 0 })).toBe(true);
  });

  test("holdRestart: each hold releases once, however often its release is called", async () => {
    const { holdRestart, restartHolds } = await import("../src/freshness");
    const start = restartHolds();
    const a = holdRestart();
    const b = holdRestart();
    expect(restartHolds()).toBe(start + 2);
    a(); a();                     // idempotent: a double release can't free b's hold
    expect(restartHolds()).toBe(start + 1);
    b();
    expect(restartHolds()).toBe(start);
  });
});

describe("newestSourceMtime (portable mtime gather)", () => {
  let dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
  const mk = () => { const d = mkdtempSync(join(tmpdir(), "fresh-")); dirs.push(d); return d; };

  test("returns the newest mtime across src/**/*.ts + root hooks", async () => {
    const root = mk();
    mkdirSync(join(root, "src", "sub"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x");
    writeFileSync(join(root, "src", "sub", "b.ts"), "y");   // nested → recursive walk
    writeFileSync(join(root, "parse-tags.ts"), "z");
    // Pin an old time on everything, then bump one file to a known-newest time.
    const old = 1_000_000; // seconds
    for (const p of ["src/a.ts", "src/sub/b.ts", "parse-tags.ts"]) utimesSync(join(root, p), old, old);
    const newest = 2_000_000; // seconds
    utimesSync(join(root, "src", "sub", "b.ts"), newest, newest);
    const got = await newestSourceMtime(root);
    expect(Math.round(got / 1000)).toBe(newest); // ms → s
  });

  test("returns 0 when there is no src/ and no root hooks (compiled binary)", async () => {
    const root = mk(); // empty
    expect(await newestSourceMtime(root)).toBe(0);
  });

  test("ignores non-source files in src/", async () => {
    const root = mk();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "notes.md"), "ignored");
    utimesSync(join(root, "src", "notes.md"), 9_000_000, 9_000_000);
    expect(await newestSourceMtime(root)).toBe(0); // .md doesn't count
  });

  // Assets + root html + package.json are import-baked into the server, so
  // their edits make the daemon stale exactly like src edits (the original
  // watch list missed them — the 2026-07-04 stale-dashboard sessions).
  test("counts assets/**/*.js, root *.html and package.json", async () => {
    const root = mk();
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets", "app.js"), "a");
    writeFileSync(join(root, "dashboard.html"), "h");
    writeFileSync(join(root, "package.json"), "{}");
    const old = 1_000_000;
    for (const p of ["assets/app.js", "dashboard.html", "package.json"]) utimesSync(join(root, p), old, old);

    utimesSync(join(root, "assets", "app.js"), 3_000_000, 3_000_000);
    expect(Math.round(await newestSourceMtime(root) / 1000)).toBe(3_000_000);

    utimesSync(join(root, "dashboard.html"), 4_000_000, 4_000_000);
    expect(Math.round(await newestSourceMtime(root) / 1000)).toBe(4_000_000);

    utimesSync(join(root, "package.json"), 5_000_000, 5_000_000);
    expect(Math.round(await newestSourceMtime(root) / 1000)).toBe(5_000_000);
  });

  test("ignores non-baked files in assets/ (e.g. images)", async () => {
    const root = mk();
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets", "photo.jpeg"), "binary");
    utimesSync(join(root, "assets", "photo.jpeg"), 9_000_000, 9_000_000);
    expect(await newestSourceMtime(root)).toBe(0);
  });
});

// The systemMessage variant of the verdict: the ensure-server.sh stderr relay
// was discarded by Claude Code on exit 0, so the warning must ride the inject
// response instead (server.ts doInject, SessionStart only).
describe("staleInjectWarning (systemMessage on the inject response)", () => {
  let dirs: string[] = [];
  const savedLang = process.env.DEVLOG_LANG;
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
    if (savedLang === undefined) delete process.env.DEVLOG_LANG;
    else process.env.DEVLOG_LANG = savedLang;
  });
  const mkSrc = () => {
    const d = mkdtempSync(join(tmpdir(), "fresh-warn-"));
    dirs.push(d);
    mkdirSync(join(d, "src"), { recursive: true });
    writeFileSync(join(d, "src", "a.ts"), "x");   // mtime = now
    return d;
  };

  test("boot older than the sources → warning; fresh boot → null", async () => {
    process.env.DEVLOG_LANG = "en";
    const root = mkSrc();
    const warn = await staleInjectWarning(root, 1); // booted at epoch+1ms → stale
    expect(warn).toContain("older than the code on disk");
    expect(await staleInjectWarning(root, Date.now() + 60_000)).toBeNull();
  });

  test("DEVLOG_LANG=ar → the Arabic wording", async () => {
    process.env.DEVLOG_LANG = "ar";
    expect(await staleInjectWarning(mkSrc(), 1)).toContain("أقدم من الكود");
  });

  test("no sources on disk (compiled binary) → never warns", async () => {
    const d = mkdtempSync(join(tmpdir(), "fresh-warn-empty-"));
    dirs.push(d);
    expect(await staleInjectWarning(d, 1)).toBeNull();
  });
});
