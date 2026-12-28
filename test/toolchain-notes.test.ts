// `-(ask:upgrade) rust|bun`: the language, not a library. No network: histories
// and pages are injected. Also the session-start line that announces a release.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUpgrade } from "../src/hook-ask-upgrade";
import type { VersionEntry } from "../src/registry";
import type { HttpGet } from "../src/release-notes";
import { _resetToolchainNews, markReviewed, refreshToolchainNews, reviewedVersion, toolchainNewsLine } from "../src/toolchain-news";
import { compactNotes, coversLatest, prepareToolchain, toolchainName, usesTool } from "../src/toolchain-notes";
import type { ProjectProfile } from "../src/types";

const NOW = new Date("2026-12-28T12:00:00Z");
const ago = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const ver = (version: string, d: number): VersionEntry => ({ version, date: ago(d) });
const HIST = [ver("1.101.0", 4), ver("1.100.1", 31), ver("1.100.0", 46), ver("1.99.1", 73), ver("1.99.0", 88)];
const rel = (v: string, body: string, d: number) => ({ tag_name: v, body, html_url: `https://github.com/rust-lang/rust/releases/tag/${v}`, published_at: ago(d) });
const get: HttpGet = async url => url.includes("/releases?") ? { ok: true, text: JSON.stringify([
  rel("1.101.0", "## Compatibility Notes\n- [Reject `#[cfg]` here](https://github.com/rust-lang/rust/pull/1)", 4),
  rel("1.100.1", "- Fix CVE-2026-1234", 31), rel("1.100.0", "- new api", 46), rel("1.99.1", "- fix", 73), rel("1.99.0", "- old", 88)]) } : { ok: false, why: "not-found" };
const en = (e: string): string => e;
const rust = (version: string, extra = {}) => ({ language: "Rust", runtime: { name: "rustc", version }, ...extra }) as unknown as ProjectProfile;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "toolchain-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); _resetToolchainNews(); });
const run = (profile: ProjectProfile, over: object = {}, deps: object = {}) => prepareToolchain(
  { projectPath: dir, profile, name: "rust", cacheRoot: dir, ...over }, { history: async () => HIST, get, machine: async () => "1.101.0", now: NOW, ...deps });

describe("which name is a language", () => {
  test("aliases; ordinary libraries are left alone", () => {
    expect(["rust", "Rust", "rustc", "bun", "golang", "nodejs"].map(toolchainName)).toEqual(["rust", "rust", "rust", "bun", "go", "node"]);
    expect(["hono", "serde", "constructor", "toString"].map(toolchainName)).toEqual([null, null, null, null]);
  });
  test("the scanner's bare 'Bun' for any TypeScript project is not proof of Bun", () => {
    expect(usesTool({ language: "TypeScript", runtime: { name: "Bun", version: "" } } as ProjectProfile, "bun")).toBe(false);
    expect(usesTool({ language: "TypeScript", runtime: { name: "Bun", version: ">=1.4.5" } } as ProjectProfile, "bun")).toBe(true);
    expect(usesTool({ language: "Rust" } as ProjectProfile, "rust")).toBe(true);
    expect(usesTool({ language: "Go" } as ProjectProfile, "rust")).toBe(false);
  });
});

describe("the answer", () => {
  test("starts from the declared minimum even when the machine is on the newest", async () => {
    const a = await run(rust("1.99"));
    expect([a.verdict, a.installed, a.target, a.machine]).toEqual(["ok", "1.99", "1.101.0", "1.101.0"]);
    expect(a.versions?.map(v => v.version)).toEqual(["1.101.0", "1.100.1", "1.100.0", "1.99.1"]);
    expect([a.versions?.[0].breaking, a.versions?.[1].security]).toEqual([true, true]);
    expect([a.suggest, a.latestWait, coversLatest(a)]).toEqual(["1.100.1", 3, true]);
    const t = formatUpgrade(a, en);
    expect(t).toContain("Reject `#[cfg]` here");
    expect(t).not.toContain("pull/1)");
    expect(t).toContain("compatibility");
    expect(t).not.toContain("OSV did not answer");
  });

  test("nothing declared and the machine is current: the current line is shown, not a bare 'up to date'", async () => {
    const a = await run(rust(""));
    expect([a.verdict, a.review, a.versions?.map(v => v.version)]).toEqual(["ok", true, ["1.101.0"]]);
    expect(formatUpgrade(a, en)).toContain("notes of the current line");
  });

  test("a named version stops there and does not count as having seen the newest", async () => {
    const a = await run(rust("1.99.0"), { target: "1.100.1" });
    expect([a.versions?.[0].version, coversLatest(a)]).toEqual(["1.100.1", false]);
    expect((await run(rust("1.99"), { target: "9.9.9" })).verdict).toBe("bad-target");
  });

  test("an earlier review is mentioned only when something newer follows it", async () => {
    expect((await run(rust("1.99"), { reviewed: "1.101.0" })).reviewed).toBeUndefined();
    const t = formatUpgrade(await run(rust("1.99"), { reviewed: "1.100.0" }), en);
    expect(t).toContain("received the notes up to 1.100.0");
    expect(t).toContain("if the user asked, cover the whole range");
  });

  test("a history that starts after the baseline says what was left out", async () => {
    expect((await run(rust("1.80"))).oldestRead).toBe("1.99.0");
    expect((await run(rust("1.99.0"))).oldestRead).toBeUndefined();
  });

  test("unreadable notes are unknown, and the release stays unseen", async () => {
    const a = await run(rust("1.100.1"), {}, { get: async () => ({ ok: false, why: "offline" }) });
    expect([a.versions?.[0].source, coversLatest(a)]).toEqual(["unfetched", false]);
    expect(formatUpgrade(a, en)).toContain("NOT READ");
  });

  test("other languages are named as such, never offered as a library", async () => {
    const t = formatUpgrade(await run(rust("1.99"), { name: "node" }), en);
    expect(t).toContain("not a library");
    expect(t).not.toContain("ask:lib");
    expect((await run({ language: "Go" } as ProjectProfile)).verdict).toBe("toolchain-not-used");
  });

  test("Bun is read from its blog; x.y.0 may live under x.y", async () => {
    const blog: HttpGet = async u => u.endsWith("bun-v1.5.md") ? { ok: true, text: "---\ntitle: x\n---\n\nbig release" }
      : u.endsWith("bun-v1.4.5.md") ? { ok: true, text: "security release" } : { ok: false, why: "not-found" };
    const a = await run({ language: "TypeScript", runtime: { name: "Bun", version: ">=1.4.4" } } as ProjectProfile, { name: "bun" },
      { get: blog, history: async () => [ver("1.5.0", 10), ver("1.4.5", 39), ver("1.4.4", 67)], machine: async () => "1.5.0" });
    expect(a.versions?.map(v => [v.version, v.source, v.url])).toEqual([["1.5.0", "release", "https://bun.com/blog/bun-v1.5"], ["1.4.5", "release", "https://bun.com/blog/bun-v1.4.5"]]);
    expect(a.text).toContain("big release");
    expect(a.text).not.toContain("title: x");
  });

  test("long notes go to a file with line ranges", async () => {
    const long: HttpGet = async u => u.includes("/releases?") ? { ok: true, text: JSON.stringify([rel("1.101.0", "- change\n".repeat(2000), 4)]) } : { ok: false, why: "not-found" };
    const a = await run(rust("1.100.1"), {}, { get: long });
    expect(a.file).toBe(".devlog/upgrades/rust.md");
    expect(readFileSync(join(dir, a.file as string), "utf8").split("\n")[(a.versions?.[0].lines?.[0] ?? 0) - 1]).toContain("Rust 1.101.0");
  });
});

test("compactNotes: addresses go, names and code stay", () => {
  expect(compactNotes('<a id="x"></a>\n\n- [`<[T]>::split_once`](https://d/x.html#impl-From\\<%26T(a)\\>) and `a[0](b)`\n```\n[k](v)\n```'))
    .toBe("- `<[T]>::split_once` and `a[0](b)`\n```\n[k](v)\n```");
});

describe("the session-start line", () => {
  const realFlag = process.env.DEVLOG_REGISTRY_CHECK_DISABLED;
  afterEach(() => {
    if (realFlag === undefined) delete process.env.DEVLOG_REGISTRY_CHECK_DISABLED; else process.env.DEVLOG_REGISTRY_CHECK_DISABLED = realFlag;
  });
  test("said until the release was gone through, per project; silent for other languages", async () => {
    delete process.env.DEVLOG_REGISTRY_CHECK_DISABLED;
    await refreshToolchainNews(rust("1.99"), Date.now(), async () => HIST);
    const line = toolchainNewsLine("news-a", rust("1.99"), en);
    expect(line).toContain("Rust 1.101.0");
    expect(line).toContain("-(ask:upgrade) rust");
    expect(toolchainNewsLine("news-a", { language: "Go" } as ProjectProfile, en)).toBe("");
    await markReviewed("news-a", "rust", "1.101.0");
    await markReviewed("news-a", "rust", "1.100.0");   // an older ask never rolls it back
    _resetToolchainNews();                              // survives a restart
    expect(reviewedVersion("news-a", "rust")).toBe("1.101.0");
    expect(toolchainNewsLine("news-a", rust("1.99"), en)).toBe("");
    expect(toolchainNewsLine("news-b", rust("1.99"), en)).toContain("Rust 1.101.0");
  });
});
