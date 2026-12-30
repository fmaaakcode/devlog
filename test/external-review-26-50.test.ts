// External review, rounds 26–50 (#1540–#1544, #1547 and the new findings). One
// test per defect; the same-name libraries live in lib-verdict.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicateReleases, duplicateTags } from "../src/doctor-invariants";
import { decideGate, type InstallPkg } from "../src/install-gate";
import { loadSettings, maybeSendDigest, saveSettings, updateSettings, type NotifySettings } from "../src/phone-notify";
import { makeNotifyRoutes } from "../src/routes-notify";
import { redactSecrets } from "../src/secret-redact";
import { shellWriteTargets } from "../src/shell-write";
import { ignoreLine, readDevignore } from "../src/skip-dirs";
import { addOrder, changeOrder } from "../src/standing-orders";
import type { DevLogData, TagEntry } from "../src/types";
import { compareSemver } from "../src/version-writer";
import { bumpCppManifests, bumpRcText, depsVersion } from "../src/version-writer-cpp";
import { loadVulnIgnore } from "../src/vuln-ignore";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "devlog-r26-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("standing orders that read alike once a value is blanked", () => {
  const add = (d: DevLogData, text: string) => {
    const r = addOrder(d, "a", "release", "", text);
    if (!r.ok) throw new Error(r.error);
    return r.order;
  };
  const store = () => ({ projects: { a: { name: "a", path: dir, id: "x" } }, orders: [], tags: [], plans: [] }) as unknown as DevLogData;

  test("a new one never wakes the paused one; the same one said again does", () => {
    const d = store();
    const first = add(d, "send with password=abcd1234");
    changeOrder(d, "a", first.num, "pause");
    const second = add(d, "send with password=zzzz9999");
    expect(second.num).not.toBe(first.num);
    expect(first.off).toBe(true);
    expect(JSON.stringify(d.orders)).not.toContain("zzzz9999");
    expect(add(d, "send with password=abcd1234").num).toBe(first.num);
    expect(first.off).toBeUndefined();
  });

  test("a count beside a token word is a setting; a secret is still blanked", () => {
    expect(redactSecrets("max_tokens=4096 token_count=128")).toBe("max_tokens=4096 token_count=128");
    expect(redactSecrets("API_TOKEN=123456 token_count=abcdef password=1234")).toBe("API_TOKEN=[redacted] token_count=[redacted] password=[redacted]");
  });
});

describe("what a command wrote", () => {
  const targets = (c: string) => shellWriteTargets(c).targets;

  test("a Node.js copy writes its destination", () => {
    expect(targets(`node -e "require('fs').copyFileSync('a.ts','b.ts')"`)).toEqual(["b.ts"]);
    expect(targets(`bun -e "await copyFile('a.ts', 'b.ts')"`)).toEqual(["b.ts"]);
    expect(targets(`bun -e "await copyFile(src, 'b.ts')"`)).toEqual(["b.ts"]);
    expect(shellWriteTargets(`node -e "fs.copyFileSync('a.ts', dest)"`)).toEqual({ targets: [], opaque: true });
  });

  test("a scratch script does not rewrite the files it imports (#1547)", () => {
    const script = (imp: string) => `cat > v.ts <<'E'\n${imp}\nwriteFileSync(f, base);\nE\nbun v.ts`;
    for (const imp of ["const o = await import(R + 'osv.ts');", "import { x } from '../src/osv.ts';", "const o = require('./osv.js');"]) {
      expect(targets(script(imp))).toEqual(["v.ts"]);
    }
    // Nor the files it reads by name.
    for (const read of ["readFileSync('src/osv.ts', 'utf8')", "await Bun.file('src/osv.ts').text()", "open('src/osv.ts', encoding='utf-8').read()", "open('src/osv.ts', 'r').read()", "Path('src/osv.ts').read_text()"]) {
      expect(targets(script(`s = ${read}`))).toEqual(["v.ts"]);
    }
    // A handle may be what is written to, and reading a file does not hide writing it.
    expect(targets(script("const f = Bun.file('src/osv.ts');"))).toContain("src/osv.ts");
    expect(targets(script("s = readFileSync('src/osv.ts'); writeFileSync('src/osv.ts', s);"))).toContain("src/osv.ts");
    // A path held in a variable is still a candidate.
    expect(targets("python - <<'E'\np='src/osv.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nE")).toEqual(["src/osv.ts"]);
  });
});

test("a vuln-ignore saved with Windows line endings reads the same", async () => {
  mkdirSync(join(dir, ".devlog"));
  for (const nl of ["\n", "\r\n"]) {
    writeFileSync(join(dir, ".devlog", "vuln-ignore"), ["# note", "X-1 # why", "pkg:demo # old", ""].join(nl));
    const ig = await loadVulnIgnore(dir);
    expect([[...ig.ids], [...ig.packages]]).toEqual([["X-1"], ["demo"]]);
  }
});

describe("C++ versions (#1540)", () => {
  test("project.version is the one that moves, whatever stands before it", async () => {
    const f = join(dir, "dependencies.json");
    for (const before of ['"metadata":{"version":"0.1.0"},', '"note":"a } \\" b",', '"list":[{"version":"0.2.0"},1,null],', ""]) {
      const text = (ver: string) => `{"libs":{"project":{"version":"7.7.7"}},"project":{"language":"C++",${before}"version":"${ver}"}}`;
      writeFileSync(f, text("1.0.0"));
      const r = await bumpCppManifests(dir, "2.0.0", compareSemver, false);
      expect(r).toEqual([{ file: f, from: "1.0.0", to: "2.0.0" }]);
      expect(readFileSync(f, "utf8")).toBe(text("2.0.0"));
    }
  });

  test("a nested version alone is not the project's", () => {
    expect(depsVersion('{"project":{"language":"C++","metadata":{"version":"0.1.0"}}}')).toBeNull();
  });

  test("every language block of an .rc moves; a commented row does not", () => {
    const block = (v: string) => `VALUE "FileVersion", "${v}"\n VALUE "ProductVersion", "${v}"\n`;
    const rc = (n: string, v: string) => `VS_VERSION_INFO VERSIONINFO\nFILEVERSION ${n}\nPRODUCTVERSION ${n}\n BLOCK "040904b0"\n ${block(v)} BLOCK "040104b0"\n ${block(v)}// VALUE "FileVersion", "0.9.0.0"\n`;
    const r = bumpRcText(rc("1,0,0,0", "1.0.0.0"), "2.0.0", compareSemver, false);
    expect(r && "text" in r && r.text).toBe(rc("2,0,0,0", "2.0.0.0"));
  });

  test("a second resource driven by a macro refuses the whole file", () => {
    const rc = "VS_VERSION_INFO VERSIONINFO\nFILEVERSION 1,0,0,0\nPRODUCTVERSION 1,0,0,0\nFILEVERSION VER_A,0,0,0\n";
    expect(bumpRcText(rc, "2.0.0", compareSemver, false)).toEqual({ reject: "unsupported-layout", current: "" });
  });
});

test("one command, one name, two registries: each gets its own advice (#1541)", () => {
  const pkgs: InstallPkg[] = [{ eco: "npm", name: "demo", version: "" }, { eco: "crates", name: "demo", version: "" }];
  const advice = [
    { name: "demo", eco: "npm", verdict: "ok", suggest: "1.0.0", deprecated: true },
    { name: "demo", eco: "crates.io", verdict: "ok", suggest: "3.0.0" },
  ];
  for (const a of [advice, [...advice].reverse()]) {
    const { blocks } = decideGate(pkgs, a);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatch(/npm:demo.*1\.0\.0.*deprecated/);
    expect(blocks[1]).toMatch(/crates:demo.*3\.0\.0/);
  }
  // An answer that names no registry still counts.
  expect(decideGate([pkgs[0]], [{ name: "demo", verdict: "ok", suggest: "1.0.0" }]).blocks[0]).toContain("⛔ demo:");
});

describe("notification settings (#1542)", () => {
  const on: NotifySettings = { enabled: true, server: "https://ntfy.example", topic: "old-topic", token: "", detailed: false, events: { security: true, release: true, outdatedDigest: true } };
  const prev = { DEVLOG_NTFY_URL: process.env.DEVLOG_NTFY_URL, DEVLOG_NOTIFY: process.env.DEVLOG_NOTIFY };
  beforeEach(() => { delete process.env.DEVLOG_NTFY_URL; process.env.DEVLOG_NOTIFY = "1"; });
  afterEach(async () => {
    if (prev.DEVLOG_NTFY_URL === undefined) delete process.env.DEVLOG_NTFY_URL; else process.env.DEVLOG_NTFY_URL = prev.DEVLOG_NTFY_URL;
    if (prev.DEVLOG_NOTIFY === undefined) delete process.env.DEVLOG_NOTIFY; else process.env.DEVLOG_NOTIFY = prev.DEVLOG_NOTIFY;
    await saveSettings({ ...on, enabled: false, topic: "" });
  });

  test("two changes at once are both kept", async () => {
    await saveSettings(on);
    const h = makeNotifyRoutes()["/api/notify"] as { POST(r: Request): Promise<Response> };
    const post = (b: object) => h.POST(new Request("http://x/", { method: "POST", body: JSON.stringify(b) }));
    const rs = await Promise.all([post({ detailed: true }), post({ events: { release: false } }), post({ topic: "bad topic!" })]);
    expect(rs.map(r => r.status)).toEqual([200, 200, 400]);
    expect(loadSettings()).toMatchObject({ detailed: true, topic: "old-topic", events: { release: false } });
  });

  const digest = async (during: (s: NotifySettings) => NotifySettings, onSend?: () => Promise<void>) => {
    await saveSettings(on);
    const sent: string[] = [];
    const ok = await maybeSendDigest(
      async () => { await updateSettings(during); return [{ project: "p", outdated: 2 }]; },
      async (_u, init) => { sent.push(JSON.parse(String(init.body)).topic); await onSend?.(); return new Response("{}"); },
    );
    return { ok, sent, stamped: !!loadSettings().lastDigestAt };
  };

  test("switched off while it was being prepared: nothing leaves", async () => {
    expect(await digest(s => ({ ...s, enabled: false }))).toEqual({ ok: false, sent: [], stamped: false });
    expect(await digest(s => ({ ...s, events: { ...s.events, outdatedDigest: false } }))).toEqual({ ok: false, sent: [], stamped: false });
  });

  test("a new channel gets it, and one chosen after sending is still owed its first", async () => {
    expect(await digest(s => ({ ...s, topic: "new-topic" }))).toEqual({ ok: true, sent: ["new-topic"], stamped: true });
    const late = async () => { await updateSettings(s => ({ ...s, topic: "later" })); };
    expect(await digest(s => s, late)).toEqual({ ok: true, sent: ["old-topic"], stamped: false });
  });
});

test("a hidden folder keeps the names it already hid, and a # name is a name (#1543)", async () => {
  const f = join(dir, ".devignore");
  writeFileSync(f, "a.ts\n# note\n*\n\\#b.ts\n");
  const rule = await readDevignore(dir);
  expect([rule.skipDir, [...rule.names]]).toEqual([true, ["a.ts", "#b.ts"]]);
  expect([ignoreLine("#b.ts"), ignoreLine("a.ts")]).toEqual(["\\#b.ts", "a.ts"]);
  expect(existsSync(f)).toBe(true);
});

test("rows with unreadable dates are not twins (#1544)", () => {
  const row = (tag: string, content: string, timestamp: string, id: string) => ({ id, project: "p", tag, content, timestamp }) as TagEntry;
  const pair = (tag: string, at: string) => [row(tag, "v1.0.0 — same", at, "1"), row(tag, "v1.0.0 — same", at, "2")];
  expect(duplicateReleases(pair("release", "not a date"))).toBeNull();
  expect(duplicateTags(pair("built", ""))).toBeNull();
  expect(duplicateReleases(pair("release", "2026-12-01T00:00:00Z"))?.code).toBe("DUPLICATE_RELEASES");
});

test("the landing pages do not claim that nothing is ever sent", () => {
  for (const [page, claim, phone] of [["landing.html", "لا شيء يخرج للإنترنت", "إشعارات الهاتف إن فعّلتها"], ["landing-en.html", "nothing leaves for the internet", "phone notifications if you turn them on"]]) {
    const html = readFileSync(join(import.meta.dir, "..", page), "utf8");
    expect(html).not.toContain(claim);
    expect(html).toContain(phone);
  }
});
