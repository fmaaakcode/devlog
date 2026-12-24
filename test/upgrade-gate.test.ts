// The upgrade reminder: raising an installed library without having pulled
// `-(ask:upgrade)` is stopped once. The two commands that slipped past in the
// downloader project (2026-12-24) are replayed here in the shape they had.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { isHigher, manifestRaises, manifestVersions, shellRaises } from "../src/upgrade-gate";
import { markAsked, pendingUpgrades } from "../src/upgrade-notes";

const CARGO = '[package]\nname = "x"\nversion = "0.1.0"\n\n[dependencies]\nureq = { version = "3.4.2", features = ["rustls"] }\nserde_json = "1"\n\n[dependencies.windows-sys]\nversion = "0.61.2"\n';
const PKG = JSON.stringify({ version: "1.0.0", dependencies: { hono: "^4.13.27", "@a/b": "1.0.0" } });
// Both path families run on every OS: the first version used this machine's
// `resolve` with a Windows path and could only pass on Windows (#1458).
const P = "D:/proj";
const io = { read: (p: string) => (/cargo\.toml$/i.test(p) ? CARGO : /package\.json$/i.test(p) ? PKG : ""), resolve: win32.resolve, win: true };
const of = (cmd: string) => { const r = shellRaises(cmd, P, P, io); return [...r.raises.map(x => `${x.eco}:${x.name}@${x.to}`), ...r.all.map(a => `${a}:*`)]; };

describe("what a command raises", () => {
  test("update commands of both ecosystems", () => {
    expect(of("cargo update -p serde_json --precise 1.0.157 2>&1; diff a b")).toEqual(["crates.io:serde_json@1.0.157"]);
    expect(of("cargo update serde_json@1.0.151")).toEqual(["crates.io:serde_json@"]);
    expect(of("bun update hono")).toEqual(["npm:hono@"]);
    expect(of("npm update @a/b@2.0.0")).toEqual(["npm:@a/b@2.0.0"]);
    expect(of("bun add hono@5.0.5")).toEqual(["npm:hono@5.0.5"]);
    expect(of("cargo update")).toEqual(["crates.io:*"]);
    expect(of("pnpm up")).toEqual(["npm:*"]);
  });

  test("the real downloader command: sed on Cargo.toml, then cargo update, then work in a copy", () => {
    const cmd = `cd /d/proj; S=/c/tmp/check\ncp Cargo.lock $S/Cargo.lock.before\nsed -i 's/ureq = { version = "3.4.2"/ureq = { version = "3.6.0"/' Cargo.toml\ncargo update -p ureq --precise 3.6.0 2>&1; grep -n ureq Cargo.toml\ncd $S && cargo test --locked`;
    expect(of(cmd)).toEqual(["crates.io:ureq@3.6.0"]);
    expect(of("sed -i '/^windows-sys/{s/0\\.61\\.2/0.101.0/;}' Cargo.toml && cargo check")).toEqual(["crates.io:windows-sys@0.101.0"]);
    expect(of("python - <<'E'\ns=open('package.json').read().replace('\"hono\": \"^4.13.27\"','\"hono\": \"5.0.5\"')\nopen('package.json','w').write(s)\nE")).toEqual(["npm:hono@5.0.5"]);
  });

  test("one sed over several libraries: each keeps its own number", () => {
    expect(of(`sed -i 's/^ureq = "3.4"/ureq = "3.6"/; s/windows-sys = "0.61.2"/windows-sys = "0.101.0"/' Cargo.toml`)).toEqual(["crates.io:ureq@3.6", "crates.io:windows-sys@0.101.0"]);
    expect(of(`sed -i 's/ureq = "3.4.2"/ureq = "3.4.0"/; s/other = "8.0"/other = "9.0"/' Cargo.toml`)).toEqual([]);
  });

  test("silent on what is not a raise here", () => {
    for (const c of [
      'cd "$S/trial" && cargo update -p ureq', "cd D:/elsewhere && bun add hono@5.0.5",           // a trial copy
      "sed -i 's/3.4.2/3.4.0/' Cargo.toml", "sed -i 's/version = \"0.1.0\"/version = \"0.2.0\"/' Cargo.toml", // a downgrade, its own version
      "grep hono package.json", 'echo "cargo update"', "bun upgrade", "rustup update", "npm update -g npm", "cargo update --dry-run",
      "bun install", "cargo build", "git commit -m 'bump hono 5.0.5 in package.json'",
    ]) expect({ c, r: of(c) }).toEqual({ c, r: [] });
  });
});

describe("paths off Windows (#1459)", () => {
  const SED = `sed -i 's/ureq = "3.4.2"/ureq = "3.6.0"/' `;
  // Only the project's own manifest exists: a mangled path reads nothing.
  const at = (project: string, cmd: string) => shellRaises(cmd, project, project, {
    read: p => (p === `${project}/Cargo.toml` ? '[dependencies]\nureq = "3.4.2"\n' : ""), resolve: posix.resolve, win: false,
  }).raises.map(r => `${r.name}@${r.to}`);
  test("a project under a one-letter root folder is seen however the command names it", () => {
    for (const p of ["/home/u/proj", "/d/proj"]) for (const c of [`${SED}Cargo.toml`, `${SED}${p}/Cargo.toml`, `cd ${p} && ${SED}Cargo.toml`])
      expect({ c, r: at(p, c) }).toEqual({ c, r: ["ureq@3.6.0"] });
  });
  test("a trial copy under one is not mistaken for the project", () => {
    expect(at("/home/u/proj", "cd /w/trial && cargo update -p ureq")).toEqual([]);
    expect(at("/home/u/proj", `${SED}/w/trial/Cargo.toml`)).toEqual([]);
  });
});

describe("what a manifest edit raises", () => {
  test("parsing: inline table, plain string, own table; the package's version is not a library", () => {
    expect([...manifestVersions("crates.io", CARGO)]).toEqual([["ureq", "3.4.2"], ["serde_json", "1"], ["windows-sys", "0.61.2"]]);
    expect(manifestVersions("npm", "{ broken").size).toBe(0);
  });
  test("only a library declared before and higher now", () => {
    expect(manifestRaises("crates.io", CARGO, CARGO.replace("3.4.2", "3.6.0"))).toEqual([{ eco: "crates.io", name: "ureq", to: "3.6.0" }]);
    expect(manifestRaises("crates.io", CARGO, CARGO.replace("3.4.2", "3.4.1").replace('serde_json = "1"', 'serde_json = "1"\nnew = "9"'))).toEqual([]);
    expect(isHigher("workspace:*", "2.0.0")).toBe(false);
    expect(isHigher("0.9.0", "0.10.0")).toBe(true);
  });
});

describe("the daemon's answer", () => {
  const libs = [{ name: "hono", version: "^4.0.0", eco: "npm" }];
  const tree = [{ name: "hono", version: "4.13.27", eco: "npm" }, { name: "deep", version: "1.0.0", eco: "npm" }];
  const pend = (name: string, to: string, project = "p1") => pendingUpgrades(project, [{ eco: "npm", name, to }], libs, tree).map(p => `${p.name} ${p.installed}`);
  test("direct libraries only, measured against the lockfile, until asked", () => {
    expect(pend("hono", "5.0.5")).toEqual(["hono 4.13.27"]);
    expect(pend("hono", "")).toEqual(["hono 4.13.27"]);
    expect(pend("hono", "4.13.27")).toEqual([]);
    expect(pend("deep", "2.0.0")).toEqual([]);
    markAsked("p1", "npm", "hono");
    expect(pend("hono", "5.0.5")).toEqual([]);
    expect(pend("hono", "5.0.5", "p2")).toEqual(["hono 4.13.27"]);
  });
});

describe("the hook, end to end", () => {
  const ROOT = join(import.meta.dir, "..");
  const ACK = join(ROOT, ".devlog", "upgrade-ack");
  const SID = `upg-${process.pid}-${Date.now().toString(36)}`;
  let server: ReturnType<typeof Bun.serve>;
  let dir = "";
  let hits = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "upg-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "Cargo.toml"), CARGO);
    server = Bun.serve({ port: 0, async fetch(req) {
      if (new URL(req.url).pathname !== "/api/upgrade-reminder") return Response.json({});
      hits++;
      const b = await req.json() as { raises: { eco: string; name: string }[] };
      return Response.json({ pending: b.raises.map(r => ({ ...r, installed: "3.4.2" })), all: [] });
    } });
  });
  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
    if (existsSync(ACK)) for (const f of readdirSync(ACK)) if (f.startsWith(SID)) rmSync(join(ACK, f), { force: true });
  });
  const hook = async (tool_name: string, tool_input: object, sid = SID, env: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", join(ROOT, "pre-standards.js")], {
      cwd: ROOT, stdin: new Response(JSON.stringify({ tool_name, tool_input, session_id: sid, cwd: dir })), stdout: "pipe", stderr: "pipe",
      env: { ...process.env as Record<string, string>, CLAUDE_PROJECT_DIR: dir, DEVLOG_PORT: String(server.port), DEVLOG_LANG: "en", DEVLOG_UPGRADE_GATE: "", ...env },
    });
    const err = await new Response(proc.stderr).text();
    return { code: await proc.exited, err };
  };

  test("a command: stopped once with the line to emit, then it passes", async () => {
    const cmd = { command: "cargo update -p ureq --precise 3.6.0" };
    const first = await hook("Bash", cmd);
    expect(first.code).toBe(2);
    expect(first.err).toContain("\n-(ask:upgrade) ureq\n");
    expect((await hook("Bash", cmd)).code).toBe(0);
  });

  test("an edit of the manifest is caught too; other edits cost no request", async () => {
    const edit = { file_path: join(dir, "Cargo.toml"), old_string: 'version = "3.4.2"', new_string: 'version = "3.6.0"' };
    expect((await hook("Edit", edit, `${SID}-e`)).err).toContain("ask:upgrade) ureq");
    const before = hits;
    expect((await hook("Edit", { ...edit, old_string: "rustls", new_string: "native-tls" }, `${SID}-f`)).code).toBe(0);
    expect((await hook("Write", { file_path: join(dir, "src", "a.rs"), content: "fn a() {}" }, `${SID}-f`)).code).toBe(0);
    expect(hits).toBe(before);
    expect(readFileSync(join(dir, "Cargo.toml"), "utf8")).toBe(CARGO);
  });

  test("switched off, or the daemon down: nothing is held", async () => {
    const cmd = { command: "cargo update -p ureq" };
    expect((await hook("Bash", cmd, `${SID}-g`, { DEVLOG_UPGRADE_GATE: "0" })).code).toBe(0);
    expect((await hook("Bash", cmd, `${SID}-g`, { DEVLOG_PORT: "9" })).code).toBe(0);
  });
});
