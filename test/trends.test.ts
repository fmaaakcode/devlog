// #788 — the trends surface: monthlyTrend (extracted from the study aggregates
// so GET /api/trends can serve it alone) and the weekly history
// chart above the files card
// (assets/dashboard-trends.js, md-render philosophy: tiny subset, no deps,
// sanitized output). Fixture conventions follow study.test.ts.

import { describe, expect, test } from "bun:test";
import { monthlyTrend, weeklyTrend } from "../src/study";
import { isScannerTag } from "../src/scanner-tags";
// The "*.js" ambient shim (src/embedded.d.ts) types asset imports as embedded
// text — this test needs the REAL module, same pattern as the i18n guard.
// @ts-expect-error — bun resolves it as a genuine ES module at runtime
import { trendSvg } from "../assets/dashboard-trends.js";

const baseProject: any = {
  name: "p", path: "D:/proj", description: "", about: "", language: "TS",
  blueprint: [], libraries: [], files: {}, directories: [], totalFiles: 0, lastScan: "",
};

let _id = 0;
function makeData(tags: any[]): any {
  return { projects: { p: baseProject }, tags: tags.map(t => ({ id: `t${_id++}`, ...t })), events: [], plans: [], worklog: [] };
}

describe("monthlyTrend", () => {
  test("buckets openers by open month, closures by close month, releases by their month; sorted", () => {
    const rows = monthlyTrend(makeData([
      { tag: "todo", project: "p", num: 1, content: "task", timestamp: "2026-01-05T00:00:00Z" },
      { tag: "done", project: "p", content: "#1 task", timestamp: "2026-02-03T00:00:00Z" },
      { tag: "bug found", project: "p", num: 2, content: "crash", timestamp: "2026-02-10T00:00:00Z" },
      { tag: "release", project: "p", content: "v1.0.0 — first", timestamp: "2026-01-10T00:00:00Z" },
    ]), "p");
    expect(rows.map(r => r.month)).toEqual(["2026-01", "2026-02"]);
    expect(rows[0]).toEqual({ month: "2026-01", opened: 1, closed: 0, released: 1 });
    expect(rows[1]).toEqual({ month: "2026-02", opened: 1, closed: 1, released: 0 });
  });

  test("closed plan steps don't count as closures — they were never counted as opened (#1137)", () => {
    const data = makeData([
      { tag: "todo", project: "p", num: 1, content: "task", timestamp: "2026-04-01T00:00:00Z" },
      { tag: "done", project: "p", content: "#1 task", timestamp: "2026-04-02T00:00:00Z" },
    ]);
    data.plans = [{
      id: "pl1", project: "p", title: "plan", timestamp: "2026-04-01T00:00:00Z",
      steps: [
        { num: 2, text: "step a", completed: true, completedAt: "2026-04-03T00:00:00Z" },
        { num: 3, text: "step b", dropped: true, completedAt: "2026-04-04T00:00:00Z" },
        { num: 4, text: "step c" },
      ],
    }];
    const rows = monthlyTrend(data, "p");
    expect(rows).toEqual([{ month: "2026-04", opened: 1, closed: 1, released: 0 }]);
  });

  test("non-version release tags and other projects don't count", () => {
    const rows = monthlyTrend(makeData([
      { tag: "release", project: "p", content: "not a version", timestamp: "2026-03-01T00:00:00Z" },
      { tag: "todo", project: "other", content: "elsewhere", timestamp: "2026-03-02T00:00:00Z" },
    ]), "p");
    expect(rows).toEqual([]);
  });
});

describe("weeklyTrend", () => {
  const now = Date.parse("2026-03-30T12:00:00Z");
  test("covers first tag → now without gaps; counts completions, plan steps included; splits vulnerabilities", () => {
    const rows = weeklyTrend(makeData([
      { tag: "security:own", project: "p", content: "xss", timestamp: "2026-03-10T00:00:00Z" },
      { tag: "security", project: "p", content: "lib@1 — CVE", timestamp: "2026-03-10T00:00:00Z" },
      { tag: "security:dep", project: "p", content: "lib@2 — CVE", timestamp: "2026-03-10T00:00:00Z" },
      { tag: "done", project: "p", content: "plan step text", timestamp: "2026-03-29T00:00:00Z" },
      { tag: "dropped", project: "p", content: "#9", timestamp: "2026-03-29T00:00:00Z" },
      { tag: "release", project: "p", content: "v1.0.0 — x", timestamp: "2026-03-29T00:00:00Z" },
      { tag: "todo", project: "other", content: "not ours", timestamp: "2025-01-01T00:00:00Z" },
    ]), "p", now);
    expect(rows.length).toBe(3);
    expect(rows[0]).toMatchObject({ opened: 2, done: 0, own: 1, libs: 2 });
    expect(rows[1]).toMatchObject({ opened: 0, done: 0, own: 0, libs: 0 });
    expect(rows[2]).toMatchObject({ done: 1, released: 1, end: new Date(now).toISOString() });
  });

  test("a garbage or future timestamp neither stretches nor breaks the chart", () => {
    const rows = weeklyTrend(makeData([
      { tag: "todo", project: "p", content: "a", timestamp: "1970-01-01T00:00:00Z" },
      { tag: "todo", project: "p", content: "b", timestamp: "nonsense" },
      { tag: "todo", project: "p", content: "c", timestamp: "2027-01-01T00:00:00Z" },
    ]), "p", now);
    expect(rows.length).toBe(1);
    expect(rows[0].opened).toBe(1);
  });
});

describe("scanner-written tags are not activity", () => {
  const at = "2026-03-29T00:00:00Z";
  test("they feed the red line only; the same words from a session count as work", () => {
    const cve = "@hono/node-server@2.1.3 — 2 vulns";
    const [row] = weeklyTrend(makeData([
      { tag: "security", project: "p", content: "astro@7 — 9 ثغرة", secKey: "npm:astro@7", timestamp: at },
      { tag: "security fix", project: "p", content: cve, timestamp: at },
      { tag: "security fix", project: "p", content: cve, model: "m", timestamp: at },
      { tag: "security fix", project: "p", content: "#18 closed by hand", timestamp: at },
    ]), "p", Date.parse("2026-03-30T12:00:00Z"));
    expect(row).toMatchObject({ opened: 0, done: 2, libs: 1 });
  });

  test("what the user or a session writes is never taken for the scanner", () => {
    const t = (tag: string, content: string, extra = {}): any => ({ id: "x", project: "p", tag, content, timestamp: at, ...extra });
    expect(isScannerTag(t("outdated", "hono@4 — latest: 5"))).toBe(true);
    expect(isScannerTag(t("update", "bun — updated to 1.5"))).toBe(true);
    expect(isScannerTag(t("update", "ترقية biome من 2.5.3 إلى 2.5.5"))).toBe(false);
    expect(isScannerTag(t("todo", "added from the page"))).toBe(false);
    expect(isScannerTag(t("security", "a key left in a file"))).toBe(false);
  });
});

describe("trendSvg", () => {
  const w = (done = 0, own = 0, libs = 0) => ({ end: "2026-01-01T00:00:00Z", opened: 0, done, released: 0, own, libs });

  test("under two weeks or malformed input draws nothing", () => {
    for (const bad of [null, [], [w(3)]]) expect(trendSvg(bad)).toBe("");
  });

  test("a project without vulnerabilities has no red line at all", () => {
    const svg = trendSvg([w(1), w(5), w(0)]);
    expect(svg).toContain("var(--emerald)");
    expect(svg).not.toContain("var(--pink)");
    expect(svg).not.toContain("NaN");
  });

  test("red is drawn per affected run, returning to the baseline, even at the edges", () => {
    const svg = trendSvg([w(1, 2), w(1), w(1), w(1, 0, 1), w(1, 1), w(1)]);
    const runs = [...svg.matchAll(/<polyline points="([^"]+)"/g)].map(m => m[1].split(" "));
    expect(runs.map(r => r.length)).toEqual([2, 4]);
    expect(runs[1][0].endsWith(",97.00")).toBe(true);
    expect(runs[1][3].endsWith(",97.00")).toBe(true);
  });
});
