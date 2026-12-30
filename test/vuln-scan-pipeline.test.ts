// Full-pipeline coverage for runVulnScan (plan review-round-2 task 1.1: the module
// that auto-generates security tags sat at 13.7% lines — its silent failure would
// mean a false "no vulnerabilities" for every tracked project, the most dangerous
// failure mode a security feature can have).
//
// osv.test.ts / registry-fetch.test.ts already cover the leaf fetch+parse logic.
// This suite drives the ORCHESTRATION + mutation that only runVulnScan does:
// snapshot → network → tag reconciliation (create/close security, outdated→update)
// and the vulnResults storage/sanitization loop.
//
// Seam design (no new deps, per project policy):
//   • The store is the run-wide throwaway DEVLOG_DATA_DIR the preload set
//     (test/_isolation.preload.ts). bun test runs every file in ONE process and
//     src/data.ts freezes DATA_DIR at first import, so a per-file
//     `process.env.DEVLOG_DATA_DIR = tmp` before a dynamic import changes
//     nothing once any earlier file imported data.ts — this suite used to
//     believe it had its own dir, seeded/wiped the shared one, and deleted an
//     unused folder in afterAll while leaving the env pointed at it (#1207 /
//     F-9.300). Now it asserts the isolation it relies on instead of faking it,
//     and seeds through the real `withData` (module cache and disk agree).
//   • globalThis.fetch → an in-memory router for BOTH the registry (freshness)
//     and OSV (advisories) calls, so the pipeline runs fully offline.
//   • check-flags freezes REGISTRY/VULN_CHECK_DISABLED at first import too: the
//     suite asserts both are OFF in this process — a shell that exports either
//     would otherwise turn every case here into a silent no-op.
// Package names are unique per test so registry.ts's 6h response cache never
// serves a stale hit across cases.

import { test, expect, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectProfile, TagEntry } from "../src/types";

let projDir: string;
let DATA_DIR: string;
let runVulnScan: typeof import("../src/vuln-scan").runVulnScan;
let loadData: typeof import("../src/data").loadData;
let withData: typeof import("../src/data").withData;

const realFetch = globalThis.fetch;

// ── fake network config (reset per test) ──────────────────────────────────────
type Advisory = Record<string, unknown>;
type CFG = {
  registry: Record<string, { latest: string; date?: string }>; // pkg name → latest version (npm)
  crates?: Record<string, { latest: string; date?: string }>;  // pkg name → latest version (crates.io)
  osvVulns: Record<string, Advisory[]>;                          // pkg name → advisories (any ecosystem)
  osvByEco?: Record<string, Advisory[]>;                         // "<eco>:<name>" → advisories, wins over osvVulns
  osvThrows?: boolean;                                           // simulate an OSV outage
};
let cfg: CFG = { registry: {}, osvVulns: {} };

// Advisories for one OSV query, honoring the ecosystem the scanner SENT — the
// mixed-ecosystem suite plants a trap under npm:<name> that a correctly-routed
// crates.io query must never see.
const vulnsFor = (eco: string | undefined, name: string): Advisory[] =>
  cfg.osvByEco?.[`${eco}:${name}`] ?? cfg.osvVulns[name] ?? [];

// A minimal, fixable OSV advisory (one SEMVER range with a `fixed` event).
const advisory = (name: string, fixed = "9.9.9", over: Partial<Advisory> = {}): Advisory => ({
  id: `GHSA-${name}`,
  database_specific: { severity: "HIGH" },
  summary: `vuln in ${name}`,
  affected: [{ package: { name, ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed }] }] }],
  references: [{ type: "ADVISORY", url: `https://github.com/advisories/GHSA-${name}` }],
  ...over,
});

function installFetch() {
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    // ── OSV advisory endpoints ──
    if (url.includes("api.osv.dev")) {
      if (cfg.osvThrows) throw new Error("ENETDOWN: OSV unreachable");
      const body = init?.body ? JSON.parse(init.body) : {};
      if (url.includes("querybatch")) {
        const results = (body.queries || []).map((q: { package: { name: string; ecosystem?: string } }) =>
          vulnsFor(q.package.ecosystem, q.package.name).length ? { vulns: [{ id: "hit" }] } : {});
        return new Response(JSON.stringify({ results }), { status: 200 });
      }
      const name = body.package?.name;
      return new Response(JSON.stringify({ vulns: vulnsFor(body.package?.ecosystem, name) }), { status: 200 });
    }
    // ── registry freshness (npm shape covers our TypeScript fixtures) ──
    if (url.includes("registry.npmjs.org")) {
      const hit = Object.entries(cfg.registry).find(([name]) => url.includes(`/${name}`));
      if (!hit) return new Response("nf", { status: 404 });
      const [, { latest, date }] = hit;
      return new Response(JSON.stringify({ "dist-tags": { latest }, time: { [latest]: date || "2026-01-01T00:00:00Z" } }), { status: 200 });
    }
    // ── crates.io freshness (mixed-ecosystem fixtures) ──
    if (url.includes("crates.io/api")) {
      const hit = Object.entries(cfg.crates || {}).find(([name]) => url.includes(`/${name}`));
      if (!hit) return new Response("nf", { status: 404 });
      const [, { latest, date }] = hit;
      return new Response(JSON.stringify({
        crate: { max_stable_version: latest },
        versions: [{ num: latest, created_at: date || "2026-01-01T00:00:00Z" }],
      }), { status: 200 });
    }
    // ── vcpkg freshness (for the no-OSV-ecosystem case) ──
    if (url.includes("microsoft/vcpkg")) {
      const hit = Object.entries(cfg.registry).find(([name]) => url.includes(name));
      if (!hit) return new Response("nf", { status: 404 });
      return new Response(JSON.stringify({ version: hit[1].latest }), { status: 200 });
    }
    return new Response("nf", { status: 404 });
  }) as unknown as typeof fetch;
}

function makeProject(over: Partial<ProjectProfile> = {}): ProjectProfile {
  return {
    name: "vs-fixture", path: projDir, description: "", blueprint: [],
    language: "TypeScript", framework: "", libraries: [], files: {},
    directories: [], totalFiles: 0, lastScan: "2026-01-01T00:00:00Z", ...over,
  };
}

// Reset the whole dataset to a single project + optional pre-existing tags, going
// through withData so the in-memory cache and disk agree with what runVulnScan reads.
async function seed(project: ProjectProfile, tags: TagEntry[] = []) {
  await withData(data => {
    data.projects = { [project.name]: project };
    data.tags = tags;
  });
}

const tagsFor = async (name: string, kind: string) =>
  (await loadData()).tags.filter(t => t.project === name && t.tag === kind);

const PREV_FLAGS = { registry: process.env.DEVLOG_REGISTRY_CHECK_DISABLED, vuln: process.env.DEVLOG_VULN_CHECK_DISABLED };

beforeAll(async () => {
  projDir = mkdtempSync(join(tmpdir(), "devlog-vs-proj-"));
  // Only effective if this file is the first importer of check-flags — kept so
  // a solo run of this file behaves like the full run; the assertion below is
  // what actually guarantees the pipeline is live in BOTH modes.
  delete process.env.DEVLOG_REGISTRY_CHECK_DISABLED;
  delete process.env.DEVLOG_VULN_CHECK_DISABLED;
  ({ runVulnScan } = await import("../src/vuln-scan"));
  const data = await import("../src/data");
  ({ loadData, withData } = data);
  DATA_DIR = data.DATA_DIR;
  const flags = await import("../src/check-flags");
  expect(flags.REGISTRY_CHECK_DISABLED).toBe(false);
  expect(flags.VULN_CHECK_DISABLED).toBe(false);
  // The store this suite seeds and wipes is the preload's throwaway, under the run root.
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  expect(norm(DATA_DIR).startsWith(norm(tmpdir()))).toBe(true);
});

afterAll(() => {
  globalThis.fetch = realFetch;
  rmSync(projDir, { recursive: true, force: true });
  if (PREV_FLAGS.registry === undefined) delete process.env.DEVLOG_REGISTRY_CHECK_DISABLED; else process.env.DEVLOG_REGISTRY_CHECK_DISABLED = PREV_FLAGS.registry;
  if (PREV_FLAGS.vuln === undefined) delete process.env.DEVLOG_VULN_CHECK_DISABLED; else process.env.DEVLOG_VULN_CHECK_DISABLED = PREV_FLAGS.vuln;
});

beforeEach(() => {
  cfg = { registry: {}, osvVulns: {} };
  installFetch();
});

describe("runVulnScan — guard/early-return paths", () => {
  test("unknown project → undefined, no network", async () => {
    await seed(makeProject({ name: "p-empty", libraries: [] }));
    let touched = false;
    globalThis.fetch = (async () => { touched = true; return new Response("{}"); }) as unknown as typeof fetch;
    expect(await runVulnScan("does-not-exist")).toBeUndefined();
    expect(touched).toBe(false);
  });

  test("project with no libraries → undefined, no network", async () => {
    await seed(makeProject({ name: "p-nolibs", libraries: [] }));
    let touched = false;
    globalThis.fetch = (async () => { touched = true; return new Response("{}"); }) as unknown as typeof fetch;
    expect(await runVulnScan("p-nolibs")).toBeUndefined();
    expect(touched).toBe(false);
  });

  test("language with no registry mapping (Zig) → skip, no tags mutated", async () => {
    await seed(makeProject({ name: "p-zig", language: "Zig", libraries: [{ name: "zpkg", version: "1.0.0" }] }));
    expect(await runVulnScan("p-zig")).toBeUndefined();
    expect((await loadData()).projects["p-zig"].vulnResults).toBeUndefined();
    expect((await loadData()).tags).toHaveLength(0);
  });
});

describe("runVulnScan — CVE axis (security tags)", () => {
  test("direct dep with a fixable CVE → creates a security tag + stores the verdict", async () => {
    cfg.registry = { infa: { latest: "1.0.0" } };                 // on latest (no outdated noise)
    cfg.osvVulns = { infa: [advisory("infa", "1.0.1")] };
    await seed(makeProject({ name: "p-cve", libraries: [{ name: "infa", version: "1.0.0" }] }));

    const out = await runVulnScan("p-cve");
    expect(out).toBeDefined();
    const sec = await tagsFor("p-cve", "security");
    expect(sec).toHaveLength(1);
    expect(sec[0].content.startsWith("infa@1.0.0")).toBe(true);
    expect(sec[0].num).toBeGreaterThan(0);                        // numbered via assignNum

    const stored = (await loadData()).projects["p-cve"].vulnResults?.infa;
    expect(stored?.status).toBe("update");
    expect(stored?.fixVersion).toBe("1.0.1");
    expect(stored?.severity).toBe("high");
  });

  test("a second scan does not duplicate the same security tag", async () => {
    cfg.registry = { dupa: { latest: "2.0.0" } };
    cfg.osvVulns = { dupa: [advisory("dupa", "2.0.1")] };
    await seed(makeProject({ name: "p-dup", libraries: [{ name: "dupa", version: "2.0.0" }] }));
    await runVulnScan("p-dup");
    await runVulnScan("p-dup");
    expect(await tagsFor("p-dup", "security")).toHaveLength(1);
  });

  test("previously-vulnerable dep now clean → auto-closes with a security fix", async () => {
    cfg.registry = { fixa: { latest: "3.0.0" } };
    cfg.osvVulns = {};                                            // OSV now reports nothing
    const openSec: TagEntry = {
      id: "old-sec", project: "p-close", tag: "security",
      content: "fixa@3.0.0 — old advisory", timestamp: "2026-01-01T00:00:00Z", num: 5,
    };
    await seed(makeProject({ name: "p-close", libraries: [{ name: "fixa", version: "3.0.0" }] }), [openSec]);

    await runVulnScan("p-close");
    const fixes = await tagsFor("p-close", "security fix");
    expect(fixes).toHaveLength(1);
    expect(fixes[0].content).toBe("fixa@3.0.0 — old advisory");   // closes by copying the exact text
  });

  test("transitive dep (lockfile-only) with a CVE → security tag + stored as transitive", async () => {
    // A dedicated project dir with an npm lockfile that adds a transitive package
    // absent from the direct library list — the tree scan must still catch it.
    const treeDir = mkdtempSync(join(tmpdir(), "devlog-vs-tree-"));
    mkdirSync(treeDir, { recursive: true });
    writeFileSync(join(treeDir, "package-lock.json"), JSON.stringify({
      packages: {
        "": { name: "root" },
        "node_modules/directx": { version: "1.0.0" },
        "node_modules/transy": { version: "2.0.0" },   // transitive, vulnerable
      },
    }));
    cfg.registry = { directx: { latest: "1.0.0" } };
    cfg.osvVulns = { transy: [advisory("transy", "2.0.1")] };
    await seed(makeProject({ name: "p-trans", path: treeDir, libraries: [{ name: "directx", version: "1.0.0" }] }));

    await runVulnScan("p-trans");
    const sec = await tagsFor("p-trans", "security");
    expect(sec.some(t => t.content.startsWith("transy@2.0.0"))).toBe(true);
    expect((await loadData()).projects["p-trans"].vulnResults?.transy.transitive).toBe(true);
    rmSync(treeDir, { recursive: true, force: true });
  });
});

describe("runVulnScan — freshness axis (outdated / update tags)", () => {
  test("dep behind latest, no CVE → creates an outdated tag", async () => {
    cfg.registry = { olda: { latest: "5.0.0" } };
    await seed(makeProject({ name: "p-old", libraries: [{ name: "olda", version: "1.0.0" }] }));
    await runVulnScan("p-old");
    const out = await tagsFor("p-old", "outdated");
    expect(out).toHaveLength(1);
    expect(out[0].content.startsWith("olda@1.0.0")).toBe(true);
    expect(await tagsFor("p-old", "security")).toHaveLength(0);   // freshness must not forge security
  });

  test("an unparsable registry date is stored as empty, never as text (#1155)", async () => {
    // A registry answering «unknown» for the publish date reached the dashboard
    // verbatim, where `new Date(...).toISOString()` threw and took the whole
    // project view down. Storage now keeps only dates that parse.
    cfg.registry = { baddate: { latest: "5.0.0", date: "unknown" } };
    await seed(makeProject({ name: "p-baddate", libraries: [{ name: "baddate", version: "1.0.0" }] }));
    await runVulnScan("p-baddate");
    const stored = (await loadData()).projects["p-baddate"]?.vulnResults?.baddate;
    expect(stored).toBeDefined();
    expect(stored?.latestReleaseDate).toBe("");
  });

  test("dep now on latest with a prior outdated tag → drops it + records an update tag", async () => {
    cfg.registry = { upa: { latest: "4.0.0" } };
    const stale: TagEntry = {
      id: "old-outdated", project: "p-upd", tag: "outdated",
      content: "upa@3.0.0 — latest: 4.0.0", timestamp: "2026-01-01T00:00:00Z",
    };
    await seed(makeProject({ name: "p-upd", libraries: [{ name: "upa", version: "4.0.0" }] }), [stale]);
    await runVulnScan("p-upd");
    expect(await tagsFor("p-upd", "outdated")).toHaveLength(0);   // stale tag removed
    expect(await tagsFor("p-upd", "update")).toHaveLength(1);     // proof-of-update recorded
  });
});

describe("runVulnScan — mixed-ecosystem project (Tauri: npm + crates.io)", () => {
  test("Rust crate in a TypeScript project is checked against crates.io, not the same-named npm package", async () => {
    // The a Tauri app bug: crate reqwest@0.13.1 used to be compared to npm's dead
    // `reqwest` Ajax package (latest 2.0.5, 2015) → bogus outdated tag. The npm
    // entry below is the trap; the crates.io entry is the truth.
    cfg.registry = { fronty: { latest: "1.0.0" }, reqwest: { latest: "2.0.5", date: "2015-10-15T00:00:00Z" } };
    cfg.crates = { reqwest: { latest: "0.13.1" } };
    await seed(makeProject({
      name: "p-mixed-fresh",
      libraries: [
        { name: "fronty", version: "1.0.0", eco: "npm" },
        { name: "reqwest", version: "0.13.1", eco: "crates.io" },
      ],
    }));

    await runVulnScan("p-mixed-fresh");
    expect(await tagsFor("p-mixed-fresh", "outdated")).toHaveLength(0); // 0.13.1 IS the crates.io latest
    const stored = (await loadData()).projects["p-mixed-fresh"].vulnResults?.reqwest;
    expect(stored?.latestVersion).toBe("0.13.1");
    expect(stored?.isLatest).toBe(true);
  });

  test("one name, version and advisory in two registries: two tags, and fixing one leaves the other open", async () => {
    cfg.registry = { twinvul: { latest: "1.0.0" } };
    cfg.crates = { twinvul: { latest: "1.0.0" } };
    const hit = (eco: string) => [advisory("twinvul", "1.0.1", { affected: [{ package: { name: "twinvul", ecosystem: eco }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }] }] })];
    cfg.osvByEco = { "npm:twinvul": hit("npm"), "crates.io:twinvul": hit("crates.io") };
    const libs = ["npm", "crates.io"].map(eco => ({ name: "twinvul", version: "1.0.0", eco }));
    await seed(makeProject({ name: "p-twinvul", libraries: libs }));
    const open = async () => {
      const { openSecurity } = await import("../src/open-items");
      return openSecurity((await loadData()).tags.filter(t => t.project === "p-twinvul")).map(t => t.secKey).sort();
    };
    await runVulnScan("p-twinvul");
    await runVulnScan("p-twinvul");
    expect(await open()).toEqual(["crates.io:twinvul@1.0.0", "npm:twinvul@1.0.0"]);
    expect(await tagsFor("p-twinvul", "security")).toHaveLength(2);
    cfg.osvByEco = { "npm:twinvul": hit("npm") };
    await runVulnScan("p-twinvul");
    expect(await open()).toEqual(["npm:twinvul@1.0.0"]);
  });

  test("npm and crates.io libraries of one name: two stored results, and one's update never clears the other's row", async () => {
    cfg.registry = { twinlib: { latest: "1.0.0" } };
    cfg.crates = { twinlib: { latest: "9.0.0" } };
    const npm = { name: "twinlib", version: "1.0.0", eco: "npm" }, crate = { name: "twinlib", version: "8.0.0", eco: "crates.io" };
    for (const [project, libraries] of [["p-twin-a", [npm, crate]], ["p-twin-b", [crate, npm]]] as const) {
      await seed(makeProject({ name: project, libraries: [...libraries] }));
      await runVulnScan(project);
      await runVulnScan(project);
      const stored = (await loadData()).projects[project].vulnResults;
      expect(stored?.["npm:twinlib"]?.isLatest).toBe(true);
      expect(stored?.["crates.io:twinlib"]?.latestVersion).toBe("9.0.0");
      expect(stored?.twinlib?.isLatest).toBe(false);
      expect((await tagsFor(project, "outdated")).map(t => t.content.split(" ")[0])).toEqual(["twinlib@8.0.0"]);
      expect(await tagsFor(project, "update")).toHaveLength(0);
    }
  });

  test("same crate at two lockfile versions: the tag blames the INFECTED version, not the direct one", async () => {
    // The reqwest situation found live in a Tauri app: the project depends on 0.13.x
    // while a transitive dep pins 0.12.x in the same Cargo.lock. If only the old
    // version is hit, the security tag must name IT — blaming the clean direct
    // version sends the developer chasing the wrong upgrade.
    const treeDir = mkdtempSync(join(tmpdir(), "devlog-vs-dualver-"));
    mkdirSync(join(treeDir, "src-tauri"), { recursive: true });
    writeFileSync(join(treeDir, "src-tauri", "Cargo.lock"), `[[package]]
name = "dualia"
version = "0.12.28"

[[package]]
name = "dualia"
version = "0.13.4"
`);
    cfg.crates = { dualia: { latest: "0.13.4" } };
    // The shared fake router keys advisories by name only, so wrap it: only the
    // 0.12.28 query returns the advisory (fixed in 0.13.0 → 0.13.4 is clean).
    const dualAdvisory = advisory("dualia", "0.13.0");
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
      const url = String(input);
      if (url.includes("api.osv.dev")) {
        const body = init?.body ? JSON.parse(init.body) : {};
        if (url.includes("querybatch")) {
          const results = (body.queries || []).map((q: { package: { name: string }; version?: string }) =>
            q.package.name === "dualia" && q.version === "0.12.28" ? { vulns: [{ id: "hit" }] } : {});
          return new Response(JSON.stringify({ results }), { status: 200 });
        }
        const hit = body.package?.name === "dualia" && body.version === "0.12.28";
        return new Response(JSON.stringify({ vulns: hit ? [dualAdvisory] : [] }), { status: 200 });
      }
      return prevFetch(input as string, init as RequestInit);
    }) as unknown as typeof fetch;

    await seed(makeProject({
      name: "p-dualver", path: treeDir,
      libraries: [{ name: "dualia", version: "0.13.4", eco: "crates.io" }],
    }));
    await runVulnScan("p-dualver");

    const sec = await tagsFor("p-dualver", "security");
    expect(sec).toHaveLength(1);
    expect(sec[0].content.startsWith("dualia@0.12.28")).toBe(true); // the infected version named
    rmSync(treeDir, { recursive: true, force: true });
  });

  test("OSV advisories are ecosystem-routed: npm trap ignored for a crate, RustSec hit still caught", async () => {
    // Tauri tree: npm lockfile at root, Cargo.lock in src-tauri/. thiserror has a
    // (malware) advisory ONLY under npm — the crate must come back clean. quinny
    // has a RustSec advisory under crates.io — proof the Rust side now has real
    // CVE coverage instead of zero.
    const treeDir = mkdtempSync(join(tmpdir(), "devlog-vs-mixed-"));
    writeFileSync(join(treeDir, "package-lock.json"), JSON.stringify({
      packages: { "": { name: "root" }, "node_modules/fronty2": { version: "1.0.0" } },
    }));
    mkdirSync(join(treeDir, "src-tauri"), { recursive: true });
    writeFileSync(join(treeDir, "src-tauri", "Cargo.lock"), `[[package]]
name = "thiserror"
version = "2.0.18"

[[package]]
name = "quinny"
version = "0.11.14"
`);
    cfg.registry = { fronty2: { latest: "1.0.0" } };
    cfg.osvByEco = {
      "npm:thiserror": [advisory("thiserror", "9.9.9")],          // the trap
      "crates.io:quinny": [advisory("quinny", "0.11.99")],        // the real one
    };
    await seed(makeProject({
      name: "p-mixed-osv", path: treeDir,
      libraries: [{ name: "fronty2", version: "1.0.0", eco: "npm" }],
    }));

    await runVulnScan("p-mixed-osv");
    const sec = await tagsFor("p-mixed-osv", "security");
    expect(sec.some(t => t.content.startsWith("thiserror@"))).toBe(false); // npm trap not crossed
    expect(sec.some(t => t.content.startsWith("quinny@0.11.14"))).toBe(true); // RustSec coverage real
    rmSync(treeDir, { recursive: true, force: true });
  });
});

describe("runVulnScan — informational notices and superseded tags (open-vulns card accuracy)", () => {
  test("unmaintained-only package: no security tag created, a stale one auto-closes", async () => {
    // The gtk-family case: RustSec 'unmaintained' notices were counted as
    // moderate CVEs and filled the open-vulns card. They must scan as safe.
    cfg.registry = { gtky: { latest: "1.0.0" } };
    cfg.osvVulns = { gtky: [advisory("gtky", "9.9.9", {
      database_specific: {},
      affected: [{ package: { name: "gtky", ecosystem: "npm" },
        database_specific: { informational: "unmaintained" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }],
    })] };
    const stale: TagEntry = {
      id: "gtky-sec", project: "p-notice", tag: "security",
      content: "gtky@1.0.0 — 1 ثغرة (moderate) — لا إصلاح كامل", timestamp: "2026-01-01T00:00:00Z", num: 7,
    };
    await seed(makeProject({ name: "p-notice", libraries: [{ name: "gtky", version: "1.0.0" }] }), [stale]);

    await runVulnScan("p-notice");
    const fixes = await tagsFor("p-notice", "security fix");
    expect(fixes).toHaveLength(1);                                   // stale claim closed
    expect((await tagsFor("p-notice", "security"))).toHaveLength(1); // only the original (now closed) tag
    const stored = (await loadData()).projects["p-notice"].vulnResults?.gtky;
    expect(stored?.vulns).toBe(0);
    expect(stored?.notices).toBe(1);
    expect(stored?.status).toBe("safe");
  });

  test("supersede: a stale open tag for the same package with different text closes when the fresh tag lands", async () => {
    // The openssl/tar leftover: an old cross-ecosystem claim stayed open next to
    // the corrected tag. One open claim per package.
    cfg.registry = { supra: { latest: "1.0.0" } };
    cfg.osvVulns = { supra: [advisory("supra", "1.0.1")] };
    const staleClaim: TagEntry = {
      id: "supra-old", project: "p-supersede", tag: "security",
      content: "supra@1.0.0 — 12 ثغرة (high) — رقِّ لـ7.5.16", timestamp: "2026-01-01T00:00:00Z", num: 9,
    };
    await seed(makeProject({ name: "p-supersede", libraries: [{ name: "supra", version: "1.0.0" }] }), [staleClaim]);

    await runVulnScan("p-supersede");
    const sec = await tagsFor("p-supersede", "security");
    const fixes = await tagsFor("p-supersede", "security fix");
    expect(sec).toHaveLength(2);                                     // old + fresh
    expect(fixes.map(f => f.content)).toContain(staleClaim.content); // old claim closed
    const freshOpen = sec.filter(s => !fixes.some(f => f.content === s.content));
    expect(freshOpen).toHaveLength(1);                               // exactly one open claim
    expect(freshOpen[0].content.startsWith("supra@1.0.0")).toBe(true);
    expect(freshOpen[0].content).toContain("1.0.1");                 // the current truth
  });

  test("a hand-authored security:dep for the same package is superseded too (the test-temp dup)", async () => {
    // Claude declared the vuln itself (`-(security:dep) lodashy@1.0.0 …`) before
    // the sweep ran. `=== "security"` blindness left both claims open — the
    // third recurrence of that filter bug (#235, #159). All variants reconcile.
    cfg.registry = { lodashy: { latest: "1.0.0" } };
    cfg.osvVulns = { lodashy: [advisory("lodashy", "1.0.1")] };
    const manual: TagEntry = {
      id: "manual-dep", project: "p-dep-dup", tag: "security:dep",
      content: "lodashy@1.0.0 مصابة بثغرة حقن — مُبقاة عمداً بطلب المستخدم", timestamp: "2026-01-01T00:00:00Z", num: 4,
    };
    await seed(makeProject({ name: "p-dep-dup", libraries: [{ name: "lodashy", version: "1.0.0" }] }), [manual]);

    await runVulnScan("p-dep-dup");
    const fixes = await tagsFor("p-dep-dup", "security fix");
    expect(fixes.map(f => f.content)).toContain(manual.content);      // manual claim superseded
    const scanTags = await tagsFor("p-dep-dup", "security");
    expect(scanTags).toHaveLength(1);                                 // the scanner's claim is THE open one
  });

  test("a hand-authored security:dep auto-closes when the vuln is gone (no orphan-forever)", async () => {
    cfg.registry = { fixb: { latest: "2.0.0" } };
    cfg.osvVulns = {};                                                // clean now
    const manual: TagEntry = {
      id: "manual-dep2", project: "p-dep-close", tag: "security:dep",
      content: "fixb@1.0.0 — vulnerable, kept deliberately", timestamp: "2026-01-01T00:00:00Z", num: 7,
    };
    await seed(makeProject({ name: "p-dep-close", libraries: [{ name: "fixb", version: "2.0.0" }] }), [manual]);

    await runVulnScan("p-dep-close");
    const fixes = await tagsFor("p-dep-close", "security fix");
    expect(fixes.map(f => f.content)).toContain(manual.content);
  });

  test("security:own about the project's OWN code is never touched (no pkg@ prefix)", async () => {
    cfg.registry = { safec: { latest: "1.0.0" } };
    cfg.osvVulns = {};
    const own: TagEntry = {
      id: "own-1", project: "p-own", tag: "security:own",
      content: "تسريب مفتاح API في ملف الإعدادات — يحتاج تدوير", timestamp: "2026-01-01T00:00:00Z", num: 2,
    };
    await seed(makeProject({ name: "p-own", libraries: [{ name: "safec", version: "1.0.0" }] }), [own]);

    await runVulnScan("p-own");
    expect(await tagsFor("p-own", "security fix")).toHaveLength(0);   // untouched
  });
});

describe("runVulnScan — safety invariants (the reason for this suite)", () => {
  test("OSV outage → never fabricates 'clean'; an open security tag survives", async () => {
    cfg.registry = { neta: { latest: "1.0.0" } };                // registry is fine…
    cfg.osvThrows = true;                                        // …only OSV is down
    const openSec: TagEntry = {
      id: "keep-sec", project: "p-outage", tag: "security",
      content: "neta@1.0.0 — real advisory", timestamp: "2026-01-01T00:00:00Z", num: 1,
    };
    await seed(makeProject({ name: "p-outage", libraries: [{ name: "neta", version: "1.0.0" }] }), [openSec]);

    await runVulnScan("p-outage");
    // Indeterminate must leave every tag untouched — no false auto-close.
    expect(await tagsFor("p-outage", "security")).toHaveLength(1);
    expect(await tagsFor("p-outage", "security fix")).toHaveLength(0);
  });

  test("ecosystem OSV can't query by name (C++/vcpkg) → freshness only, never touches security", async () => {
    cfg.registry = { cpplib: { latest: "2.0.0" } };
    const openSec: TagEntry = {
      id: "cpp-sec", project: "p-cpp", tag: "security",
      content: "cpplib@1.0.0 — hand-written", timestamp: "2026-01-01T00:00:00Z", num: 1,
    };
    await seed(makeProject({ name: "p-cpp", language: "C++", libraries: [{ name: "cpplib", version: "1.0.0" }] }), [openSec]);

    await runVulnScan("p-cpp");
    // No OSV data → the security tag is neither created nor auto-closed; only
    // freshness (outdated) may move.
    expect(await tagsFor("p-cpp", "security")).toHaveLength(1);
    expect(await tagsFor("p-cpp", "security fix")).toHaveLength(0);
    expect(await tagsFor("p-cpp", "outdated")).toHaveLength(1);
  });
});

// ── Audit round 10, wave 4 ─────────────────────────────────────────────────────
// Message language comes from DEVLOG_LANG (user-level on the dev machine may be
// "ar"); the fixtures below pin it explicitly so wording assertions hold anywhere.
const withLang = async (lang: string, fn: () => Promise<unknown>) => {
  const prev = process.env.DEVLOG_LANG;
  process.env.DEVLOG_LANG = lang;
  try { await fn(); } finally { if (prev === undefined) delete process.env.DEVLOG_LANG; else process.env.DEVLOG_LANG = prev; }
};
describe("wave 4 — the tree complements the direct list (#1099 F-5.65, #1100 F-5.66)", () => {
  test("direct lib missing from a stale lockfile is still judged — its open tag is NOT auto-closed as 'fixed'", async () => {
    // Stale package-lock.json lacks the newly added direct dep. Before: no verdict
    // → "no CVE" → the open security tag was closed with a security fix that
    // never happened, and no tag could ever be created for it.
    const treeDir = mkdtempSync(join(tmpdir(), "devlog-vs-stale-"));
    writeFileSync(join(treeDir, "package-lock.json"), JSON.stringify({
      packages: { "": { name: "root" }, "node_modules/oldie": { version: "1.0.0" } },
    }));
    cfg.registry = { oldie: { latest: "1.0.0" }, newdep: { latest: "4.17.21" } };
    cfg.osvVulns = { newdep: [advisory("newdep", "4.17.21")] };
    const openSec: TagEntry = {
      id: "stale-sec", project: "p-stale", tag: "security",
      content: "newdep@4.17.15 — 1 vuln(s) (high) — upgrade to 4.17.21", timestamp: "2026-01-01T00:00:00Z", num: 1,
    };
    await seed(makeProject({
      name: "p-stale", path: treeDir,
      libraries: [{ name: "oldie", version: "1.0.0", eco: "npm" }, { name: "newdep", version: "4.17.15", eco: "npm" }],
    }), [openSec]);

    await withLang("en", () => runVulnScan("p-stale"));
    expect(await tagsFor("p-stale", "security fix")).toHaveLength(0);
    const sec = await tagsFor("p-stale", "security");
    expect(sec.some(t => t.content.startsWith("newdep@4.17.15"))).toBe(true);
    rmSync(treeDir, { recursive: true, force: true });
  });

  test("Django + React: pypi direct libs reach OSV although only an npm lockfile exists", async () => {
    const treeDir = mkdtempSync(join(tmpdir(), "devlog-vs-mixed-"));
    writeFileSync(join(treeDir, "package-lock.json"), JSON.stringify({
      packages: { "": { name: "root" }, "node_modules/reacto": { version: "18.0.0" } },
    }));
    cfg.registry = { reacto: { latest: "18.0.0" } };
    cfg.osvByEco = { "PyPI:djangoish": [advisory("djangoish", "3.2.0", { affected: [{ package: { name: "djangoish", ecosystem: "PyPI" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "3.2.0" }] }] }] })] };
    await seed(makeProject({
      name: "p-dj", path: treeDir, language: "Python",
      libraries: [{ name: "djangoish", version: "3.0.0", eco: "pypi" }, { name: "reacto", version: "18.0.0", eco: "npm" }],
    }));

    await runVulnScan("p-dj");
    const sec = await tagsFor("p-dj", "security");
    expect(sec.some(t => t.content.startsWith("djangoish@3.0.0"))).toBe(true);
    expect(sec[0].secKey).toBe("pypi:djangoish@3.0.0");
    rmSync(treeDir, { recursive: true, force: true });
  });
});

describe("wave 4 — security-tag identity is eco:name@version, not the wording (#1101 F-5.67)", () => {
  test("a language flip rewords the open tag in place: same #N, no phantom 'security fix'", async () => {
    cfg.registry = { flipper: { latest: "2.0.0" } };
    cfg.osvVulns = { flipper: [advisory("flipper", "2.0.0")] };
    await seed(makeProject({ name: "p-flip", libraries: [{ name: "flipper", version: "1.0.0", eco: "npm" }] }));
    await withLang("en", () => runVulnScan("p-flip"));
    const first = (await tagsFor("p-flip", "security"))[0];
    expect(first.content).toContain("upgrade to 2.0.0");
    await withLang("ar", () => runVulnScan("p-flip"));
    const sec = await tagsFor("p-flip", "security");
    expect(sec).toHaveLength(1);
    expect(sec[0].num).toBe(first.num);
    expect(sec[0].id).toBe(first.id);
    expect(sec[0].content).toContain("رقِّ لـ2.0.0");
    expect(await tagsFor("p-flip", "security fix")).toHaveLength(0);
  });

  test("a different pinned version IS a new claim: the old one is superseded, the new one numbered", async () => {
    cfg.registry = { pinny: { latest: "3.0.0" } };
    cfg.osvVulns = { pinny: [advisory("pinny", "3.0.0")] };
    await seed(makeProject({ name: "p-pin", libraries: [{ name: "pinny", version: "1.0.0", eco: "npm" }] }));
    await runVulnScan("p-pin");
    await withData(d => { d.projects["p-pin"].libraries = [{ name: "pinny", version: "2.0.0", eco: "npm" }]; });
    await runVulnScan("p-pin");
    const sec = await tagsFor("p-pin", "security");
    expect(sec.map(t => t.secKey)).toEqual(["npm:pinny@1.0.0", "npm:pinny@2.0.0"]);
    expect(await tagsFor("p-pin", "security fix")).toHaveLength(1);
  });

  test("a legacy text-identity tag with the same wording is adopted under the key (no fork)", async () => {
    cfg.registry = { legacyx: { latest: "2.0.0" } };
    cfg.osvVulns = { legacyx: [advisory("legacyx", "2.0.0")] };
    const legacy: TagEntry = {
      id: "legacy-sec", project: "p-legacy", tag: "security",
      content: "legacyx@1.0.0 — 1 vuln(s) (high) — upgrade to 2.0.0", timestamp: "2026-01-01T00:00:00Z", num: 7,
    };
    await seed(makeProject({ name: "p-legacy", libraries: [{ name: "legacyx", version: "1.0.0", eco: "npm" }] }), [legacy]);
    await withLang("en", () => runVulnScan("p-legacy"));
    const sec = await tagsFor("p-legacy", "security");
    expect(sec).toHaveLength(1);
    expect(sec[0].num).toBe(7);
    expect(sec[0].secKey).toBe("npm:legacyx@1.0.0");
  });
});

describe("wave 4 — two scan clocks (#1104 F-5.71 / #1139 F-6.45)", () => {
  test("C++/vcpkg project: libScanDate stamped, vulnScanDate never (and a stale one is removed)", async () => {
    cfg.registry = { cpplib2: { latest: "2.0.0" } };
    await seed(makeProject({ name: "p-clock-cpp", language: "C++", vulnScanDate: "2026-05-01T00:00:00Z", libraries: [{ name: "cpplib2", version: "1.0.0" }] }));
    await runVulnScan("p-clock-cpp");
    const p = (await loadData()).projects["p-clock-cpp"];
    expect(p.libScanDate).toBeTruthy();
    expect(p.vulnScanDate).toBeUndefined();
  });

  test("OSV outage: the previous real security date survives, the sweep clock still advances", async () => {
    cfg.registry = { outy: { latest: "1.0.0" } };
    cfg.osvThrows = true;
    await seed(makeProject({ name: "p-clock-out", vulnScanDate: "2026-05-01T00:00:00Z", libraries: [{ name: "outy", version: "1.0.0", eco: "npm" }] }));
    await runVulnScan("p-clock-out");
    const p = (await loadData()).projects["p-clock-out"];
    expect(p.vulnScanDate).toBe("2026-05-01T00:00:00Z");
    expect(p.libScanDate).toBeTruthy();
  });

  test("complete OSV pass stamps both", async () => {
    cfg.registry = { cleany: { latest: "1.0.0" } };
    await seed(makeProject({ name: "p-clock-ok", libraries: [{ name: "cleany", version: "1.0.0", eco: "npm" }] }));
    await runVulnScan("p-clock-ok");
    const p = (await loadData()).projects["p-clock-ok"];
    expect(p.vulnScanDate).toBeTruthy();
    expect(p.vulnScanDate).toBe(p.libScanDate as string);
  });
});

// Phone notifications (phone-notify.ts): a NEW security claim is announced once,
// tersely; a rescan that finds the same claim says nothing.
describe("runVulnScan — phone notification on a new vulnerability", () => {
  const PREV_NOTIFY = process.env.DEVLOG_NOTIFY;
  const sent: { topic: string; title: string; message: string }[] = [];
  const settleSends = async () => { for (let i = 0; i < 20; i++) await Bun.sleep(10); };

  beforeEach(() => {
    sent.length = 0;
    process.env.DEVLOG_NOTIFY = "1";
    writeFileSync(join(DATA_DIR, "notify.json"), JSON.stringify({ enabled: true, topic: "devlog-testtopic", events: { security: true } }));
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
      if (String(input) === "https://ntfy.sh/") { sent.push(JSON.parse(init?.body || "{}")); return new Response("{}", { status: 200 }); }
      return inner(input as string, init as RequestInit);
    }) as unknown as typeof fetch;
  });
  afterAll(() => {
    rmSync(join(DATA_DIR, "notify.json"), { force: true });
    if (PREV_NOTIFY === undefined) delete process.env.DEVLOG_NOTIFY; else process.env.DEVLOG_NOTIFY = PREV_NOTIFY;
  });

  test("first scan sends one terse message; the second sends nothing", async () => {
    cfg.registry = { phna: { latest: "1.0.0" } };
    cfg.osvVulns = { phna: [advisory("phna", "1.0.1")] };
    await seed(makeProject({ name: "p-phone", libraries: [{ name: "phna", version: "1.0.0" }] }));

    await runVulnScan("p-phone");
    await settleSends();
    expect(sent).toHaveLength(1);
    expect(sent[0].topic).toBe("devlog-testtopic");
    expect(sent[0].title).toContain("p-phone");
    expect(`${sent[0].title}\n${sent[0].message}`).not.toContain("phna");   // no library name by default

    await runVulnScan("p-phone");
    await settleSends();
    expect(sent).toHaveLength(1);
  });

  test("disabled settings send nothing", async () => {
    writeFileSync(join(DATA_DIR, "notify.json"), JSON.stringify({ enabled: false, topic: "devlog-testtopic" }));
    cfg.registry = { phnb: { latest: "1.0.0" } };
    cfg.osvVulns = { phnb: [advisory("phnb", "1.0.1")] };
    await seed(makeProject({ name: "p-phone-off", libraries: [{ name: "phnb", version: "1.0.0" }] }));
    await runVulnScan("p-phone-off");
    await settleSends();
    expect(await tagsFor("p-phone-off", "security")).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });
});
