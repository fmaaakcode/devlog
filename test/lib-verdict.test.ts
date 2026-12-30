// Two libraries of one name in two registries keep two results — in the store, in
// every reader, and in the browser's copy of the same rule.
import { describe, expect, test } from "bun:test";
import * as web from "../assets/lib-verdict.js";
import * as node from "../src/lib-verdict";
import { openOutdatedLibs } from "../src/open-items";
import type { ProjectProfile, VulnResult } from "../src/types";

const v = (eco: string | undefined, o: Partial<VulnResult> = {}): VulnResult =>
  ({ status: "safe", icon: "check", message: "", vulns: 0, isLatest: true, ...(eco ? { eco } : {}), ...o });
const bad = v("crates.io", { status: "update", icon: "x", vulns: 1, severity: "high" });
const good = v("npm");

for (const [where, { addVerdict, verdictOf }] of [["server", node], ["browser", web]] as [string, typeof node][]) {
  describe(`same name, two registries — ${where}`, () => {
    test("each keeps its own result, whichever was scanned last", () => {
      for (const order of [[bad, good], [good, bad]]) {
        const map: Record<string, VulnResult> = {};
        for (const r of order) addVerdict(map, "demo", r);
        expect(verdictOf(map, "demo", "npm")).toEqual(good);
        expect(verdictOf(map, "demo", "crates.io")).toEqual(bad);
        expect(verdictOf(map, "demo")).toEqual(bad);          // a name alone reads the worse one
      }
    });

    test("one registry keeps the plain key, and rows stored before `eco` still answer", () => {
      const map: Record<string, VulnResult> = {};
      addVerdict(map, "demo", good);
      expect(Object.keys(map)).toEqual(["demo"]);
      expect(verdictOf(map, "demo", "crates.io")).toBeUndefined();   // never another registry's answer
      expect(verdictOf({ demo: v(undefined) }, "demo", "npm")?.status).toBe("safe");
      expect(verdictOf(undefined, "demo", "npm")).toBeUndefined();
    });
  });
}

test("the list of outdated libraries names each once, with its own version", () => {
  const behind = (eco: string, latestVersion: string) => v(eco, { isLatest: false, latestVersion, daysSinceLatest: 30 });
  const map: Record<string, VulnResult> = {};
  node.addVerdict(map, "demo", behind("npm", "2.0.0"));
  node.addVerdict(map, "demo", behind("crates.io", "9.0.0"));
  const libraries = [{ name: "demo", version: "1.0.0", eco: "npm" }, { name: "demo", version: "8.0.0", eco: "crates.io" }];
  const rows = openOutdatedLibs({ libraries, vulnResults: map } as unknown as ProjectProfile);
  expect(rows.map(r => [r.name, r.current, r.latest]).sort()).toEqual([["demo", "1.0.0", "2.0.0"], ["demo", "8.0.0", "9.0.0"]]);
});

test("a Java name with a colon is not taken for a split one", () => {
  expect(node.verdictList({ "maven:core": v("maven") }).map(([n]) => n)).toEqual(["maven:core"]);
});
