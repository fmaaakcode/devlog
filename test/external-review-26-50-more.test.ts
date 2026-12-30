// External review, rounds 26–50, second pass: the smaller findings, one check each.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — plain browser module, no type declarations
import { computeActivity, tagMentionsFile } from "../assets/stack-map-graph-util.js";
// @ts-expect-error — plain browser module, no type declarations
import { nextNode } from "../assets/stack-map-keys.js";
// @ts-expect-error — plain browser module, no type declarations
import { techLine } from "../assets/tech-line.js";
import { clip } from "../src/clip";
import { extractCheckboxes } from "../src/doc-store";
import { renderDocHtml } from "../src/doc-templates";
import { duplicateReleases, numberGaps } from "../src/doctor-invariants";
import { renderMarkdown } from "../src/md-render";
import { dedupByAlias } from "../src/osv";
import { securityMessage } from "../src/phone-notify";
import { snapshotLag } from "../src/publish-snapshot";
import { isVersionBehind } from "../src/registry";
import { shellWriteTargets } from "../src/shell-write";
import { parseRules } from "../src/standards";
import { findDevlogDir } from "../src/standards-ack";
import { inspectTranscript } from "../src/transcript-canary";
import type { TagEntry } from "../src/types";

const dir = mkdtempSync(join(tmpdir(), "devlog-r26b-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("text and documents", () => {
  test("a cut never leaves half an emoji", () => {
    expect(clip(`${"a".repeat(8)}😀bcd`, 10).isWellFormed()).toBe(true);
    expect(clip("short", 10)).toBe("short");
  });

  test("code spans stay as written, and a link may end in (2).md", () => {
    const html = renderMarkdown("`a*b*c` `[a](http://b.c)` [f](./file(2).md)");
    expect(html).toContain(">a*b*c</code>");
    expect(html).toContain(">[a](http://b.c)</code>");
    expect(html).toContain('href="./file(2).md"');
  });

  test("a heading inside an example does not rename the phase of real steps", () => {
    const boxes = extractCheckboxes("## P1\n```md\n## P9\n- [ ] demo\n```\n- [ ] real\n");
    expect(boxes.find(b => b.text === "real")?.phase).toBe("P1");
  });

  test("the machine-readable date keeps the full instant", () => {
    const at = "2026-07-03T23:00:00Z";
    const meta = { name: "n", type: "report", createdAt: at, updatedAt: at, project: "p" } as unknown as Parameters<typeof renderDocHtml>[0];
    expect(renderDocHtml(meta, "x")).toContain(`datetime="${at}"`);
  });

  test("rules inside an example or a comment are not rules", () => {
    const rules = parseRules("# x\n```md\n## القواعد\n- demo\n```\n## القواعد\n- alpha\n<!--\n- hidden\n-->\n- beta\n");
    expect(rules.map(r => r.text)).toEqual(["alpha", "beta"]);
  });

  test(".devlog is found however deep the folder", () => {
    mkdirSync(join(dir, ".devlog"), { recursive: true });
    expect(findDevlogDir(join(dir, ...Array(45).fill("d")))).toBe(join(dir, ".devlog"));
  });
});

describe("libraries", () => {
  test("one flaw under three linked ids counts once, in any order (#1548)", () => {
    for (const ids of [["A", "B", "C"], ["C", "A", "B"], ["B", "C", "A"]]) {
      const vulns = ids.map(id => ({ id, aliases: id === "C" ? ["A", "B"] : [] })) as unknown as Parameters<typeof dedupByAlias>[0];
      expect(dedupByAlias(vulns)).toHaveLength(1);
    }
  });

  test("the fourth part of a version counts", () => {
    expect(isVersionBehind("1.0.0.1", "1.0.0.2")).toBe(true);
    expect(isVersionBehind("1.0.0.0", "1.0.0")).toBe(false);
  });

  test("the phone names the worst one first and says how many it left out", () => {
    const list = Array.from({ length: 9 }, (_, i) => ({ pkg: `k${i}`, version: "1", severity: i === 8 ? "critical" : "low" }));
    const m = securityMessage("p", list as Parameters<typeof securityMessage>[1], true, false);
    expect(m?.message.startsWith("k8@1")).toBe(true);
    expect(m?.message).toContain("1");
    expect(m?.message.split("\n")).toHaveLength(9);
  });
});

describe("checks on the record", () => {
  const rel = (content: string, s: number, more = {}) =>
    ({ id: `${content}${s}`, project: "p", tag: "release", content, timestamp: new Date(1.7e12 + s * 1000).toISOString(), ...more }) as TagEntry;

  test("a count is not a version, and an empty release has no twin", () => {
    expect(duplicateReleases([rel("12 tests added", 0), rel("25 tests added", 5)])).toBeNull();
    expect(duplicateReleases([rel("", 0), rel("  ", 5)])).toBeNull();
    expect(duplicateReleases([rel("v1.0.0 — x", 0), rel("v1.0.0: x", 5)])?.items).toHaveLength(1);
  });

  test("an unreadable number does not hide the gap", () => {
    const tags = [1, Number.NaN, 3].map(num => rel("x", 0, { tag: "todo", num }));
    expect(numberGaps(tags, [])?.items).toEqual(["#2"]);
  });

  test("a public copy newer than this one is not behind it", () => {
    const src = join(dir, "s"), pub = join(dir, "d");
    for (const [p, version] of [[src, "2.0.0"], [pub, "3.0.0"]]) {
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify({ version }));
    }
    expect(snapshotLag(src, { target: pub, at: "", version: "3.0.0" } as Parameters<typeof snapshotLag>[1])).toBeNull();
  });

  test("a transcript with a null line is still read", () => {
    const user = (t: string, promptId: string) => JSON.stringify({ type: "user", promptId, message: { role: "user", content: t } });
    const odd = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", value: "x" }] } });
    const codes = inspectTranscript(["null", user("hi", "p1"), odd, user("n", "p2")].join("\n")).findings.map(f => f.code);
    expect(codes).toContain("assistant-text-shape");
  });
});

test("what a command wrote: comments, spaces, saved text, dry runs", () => {
  const targets = (c: string) => shellWriteTargets(c).targets;
  expect(targets("cp a.ts b.ts # note here")).toEqual(["b.ts"]);
  expect(targets("echo hi > my\\ file.ts")).toEqual(["my file.ts"]);
  expect(targets("cat > README.md <<'E'\nuse writeFileSync('src/x.ts', s)\nE")).toEqual(["README.md"]);
  expect(targets("git stash list")).toEqual([]);
  expect(targets("bun add --dry-run x")).toEqual([]);
});

describe("the pages", () => {
  test("a range keeps its meaning; a plain minimum is shortened", () => {
    const node = (version: string) => techLine({ runtime: { name: "node", version } });
    expect(node(">=20")).toContain("20+");
    for (const v of ["<20", "<=20", ">20", ">=18 <22", "^18 || ^20"]) expect(node(v)).toContain(v);
  });

  test("activity goes to the file named, not to one that looks like it", () => {
    for (const s of ["src/data.ts.bak", "data.ts.map", "data.ts/child"]) expect(tagMentionsFile(s, "src/data.ts")).toBe(false);
    for (const s of ["./src/data.ts", "fixed src/data.ts.", "data.ts: x"]) expect(tagMentionsFile(s, "src/data.ts")).toBe(true);
    const lit = (content: string) => {
      const nodes = ["index.ts", "lib/index.ts"].map(path => ({ path, label: "index.ts" })) as Array<{ path: string; label: string; activity?: unknown }>;
      computeActivity(nodes, [{ tag: "built", content, timestamp: Date.now() }]);
      return nodes.map(n => !!n.activity);
    };
    expect(lit("index.ts")).toEqual([true, false]);   // the root file's own path
    expect(lit("./index.ts")).toEqual([true, false]);
    expect(lit("lib/index.ts")).toEqual([false, true]);
  });

  test("an arrow goes to the nearest file that way", () => {
    const at = { x: 0, y: 0 }, right = { x: 100, y: 5 }, far = { x: 300, y: 0 }, up = { x: 10, y: -80 };
    const nodes = [at, right, far, up];
    expect(nextNode(nodes, at, "ArrowRight")).toBe(right);
    expect(nextNode(nodes, at, "ArrowUp")).toBe(up);
    expect(nextNode(nodes, at, "ArrowLeft")).toBeNull();
  });

  test("only Arabic opens the Arabic page", async () => {
    const src = (await Bun.file(join(import.meta.dir, "..", "index.html")).text()).match(/\/(\^ar[^/]+)\/\.test\(lang\)/)?.[1] ?? "";
    const isArabic = (l: string) => new RegExp(src).test(l);
    expect(["ar", "ar-sa", "arn", "arc", "en"].map(isArabic)).toEqual([true, true, false, false, false]);
  });
});
