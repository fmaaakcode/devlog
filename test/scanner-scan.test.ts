// Coverage for scanner.ts's scan pipeline (internal audit report #6: scanner.ts
// sat at ~45%). detectLanguage is pure; scanDirectory/detectPackages/
// scanFreshProfile touch disk, so we build a small real project in a temp dir
// (same pattern as scanner-tree.test.ts) and assert the observable profile.

import { test, expect, describe } from "bun:test";
import { scanDirectory, detectLanguage, detectPackages, detectRuntime, scanFreshProfile } from "../src/scanner";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function withTmp(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "scan-"));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("detectLanguage (pure: extension histogram → dominant language)", () => {
  test("picks the language with the most files", () => {
    expect(detectLanguage({ ts: 10, js: 2, json: 5 })).toBe("TypeScript");
    expect(detectLanguage({ py: 3, ts: 1 })).toBe("Python");
    expect(detectLanguage({ rs: 4 })).toBe("Rust");
  });
  test("ts+tsx and js+jsx fold into one language score", () => {
    // 3 JS-family vs 2 TS-family → JavaScript wins.
    expect(detectLanguage({ js: 2, jsx: 1, ts: 1, tsx: 1 })).toBe("JavaScript");
  });
  test("no recognized source files → Unknown", () => {
    expect(detectLanguage({})).toBe("Unknown");
    expect(detectLanguage({ json: 5, md: 3 })).toBe("Unknown");
  });
});

describe("scanDirectory (extension counts across a tree)", () => {
  test("counts files by extension, skipping dotfiles/build dirs", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "a.ts"), "export const a = 1;");
      await writeFile(join(dir, "b.ts"), "const b = 2;");
      await writeFile(join(dir, "c.js"), "var c = 3;");
      await writeFile(join(dir, "readme.md"), "# hi");
      // #1205 (F-9.169 family): the title promised "skipping dotfiles/build dirs"
      // over a fixture with neither — a scanner that counted node_modules or
      // .git would have passed. Plant every skip class the scanner names:
      // a dot-directory, a dotfile, and the build/vendor dirs from SKIP_DIRS.
      await mkdir(join(dir, ".git"), { recursive: true });
      await writeFile(join(dir, ".git", "config.ts"), "// never counted");
      await writeFile(join(dir, ".eslintrc.js"), "module.exports = {};");
      for (const skip of ["node_modules", "dist", "build", "target", "__pycache__"]) {
        await mkdir(join(dir, skip, "deep"), { recursive: true });
        await writeFile(join(dir, skip, "deep", "x.ts"), "export const x = 1;");
        await writeFile(join(dir, skip, "y.js"), "var y = 1;");
      }
      // A NESTED ordinary directory still counts — depth is not the skip rule.
      await mkdir(join(dir, "src", "lib"), { recursive: true });
      await writeFile(join(dir, "src", "lib", "d.ts"), "export const d = 4;");
      const counts = await scanDirectory(dir);
      expect(counts.ts).toBe(3);        // a, b, src/lib/d — none from .git / node_modules / dist / build / target
      expect(counts.js).toBe(1);        // c — not .eslintrc.js, not the skip dirs' y.js
      expect(counts.md).toBe(1);
    });
  });
});

describe("detectPackages (manifest → framework + libraries)", () => {
  test("npm package.json: framework detected, dev deps flagged", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({
        name: "demo",
        dependencies: { react: "^18.0.0" },
        devDependencies: { typescript: "^5.0.0" },
      }));
      const { framework, libraries } = await detectPackages(dir);
      expect(framework.toLowerCase()).toContain("react");
      const react = libraries.find(l => l.name === "react");
      const ts = libraries.find(l => l.name === "typescript");
      expect(react?.version).toBe("^18.0.0");
      expect(ts?.dev).toBe(true);
    });
  });

  test("Cargo.toml: Rust dependencies enumerated", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "Cargo.toml"),
        `[package]\nname = "demo"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1.0"\ntokio = { version = "1.35" }\n`);
      const { libraries } = await detectPackages(dir);
      const names = libraries.map(l => l.name);
      expect(names).toContain("serde");
      expect(names).toContain("tokio");
    });
  });

  test("Tauri layout: merged npm + Cargo list keeps each library's own ecosystem", async () => {
    await withTmp(async dir => {
      // package.json at root, Cargo.toml in src-tauri/ — the merge that used to
      // flatten everything into the project language's single ecosystem, so
      // Rust crates (reqwest!) got checked against same-named npm packages.
      await writeFile(join(dir, "package.json"), JSON.stringify({
        name: "demo", dependencies: { vite: "^6.0.0" },
      }));
      await mkdir(join(dir, "src-tauri"));
      await writeFile(join(dir, "src-tauri", "Cargo.toml"),
        `[package]\nname = "demo"\nversion = "0.1.0"\n\n[dependencies]\nreqwest = "0.13"\n`);
      const { libraries } = await detectPackages(dir);
      const eco = new Map(libraries.map(l => [l.name, l.eco]));
      expect(eco.get("vite")).toBe("npm");
      expect(eco.get("reqwest")).toBe("crates.io");
    });
  });

  test("manifest-less root: a subfolder of ANY name is read (a project that keeps package.json in core/)", async () => {
    await withTmp(async dir => {
      await mkdir(join(dir, "core"));
      await writeFile(join(dir, "core", "package.json"), JSON.stringify({ dependencies: { unpdf: "1.8.1" } }));
      await mkdir(join(dir, "node_modules", "x"), { recursive: true });
      await writeFile(join(dir, "node_modules", "x", "package.json"), JSON.stringify({ dependencies: { leaked: "1.0.0" } }));
      const names = (await detectPackages(dir)).libraries.map(l => l.name);
      expect(names).toEqual(["unpdf"]);
    });
  });

  test("manifest-less root: the runtime comes from the same subfolder the libraries do", async () => {
    await withTmp(async dir => {
      await mkdir(join(dir, "core"));
      await writeFile(join(dir, "core", "package.json"), JSON.stringify({ dependencies: { hono: "4.0.0" } }));
      await writeFile(join(dir, "core", "bun.lock"), "{}");
      await writeFile(join(dir, "core", "index.ts"), "export {};\n");
      const p = await scanFreshProfile(dir);
      expect(p.runtime?.name).toBe("Bun");
    });
  });

  test("a root manifest keeps arbitrary subfolders out (examples/ never leaks in)", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { hono: "4.0.0" } }));
      await mkdir(join(dir, "examples"));
      await writeFile(join(dir, "examples", "package.json"), JSON.stringify({ dependencies: { express: "5.0.0" } }));
      const names = (await detectPackages(dir)).libraries.map(l => l.name);
      expect(names).toEqual(["hono"]);
    });
  });

  test("Python pyproject.toml: deps with version operators stripped", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "pyproject.toml"),
        `[project]\nname = "x"\ndependencies = ["requests>=2.0", "flask==3.0"]\n`);
      const names = (await detectPackages(dir)).libraries.map(l => l.name);
      expect(names).toContain("requests");
      expect(names).toContain("flask");
    });
  });

  // ج‑4 (audit 2026-08-13): pyproject.toml used to be fallback-only, so a
  // multi-language repo lost its Python deps — including from the OSV scan.
  test("multi-language repo: package.json + pyproject.toml both contribute", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({
        name: "demo", dependencies: { vite: "^6.0.0" },
      }));
      await writeFile(join(dir, "pyproject.toml"),
        `[project]\nname = "x"\ndependencies = ["requests>=2.0"]\n`);
      const { libraries } = await detectPackages(dir);
      const eco = new Map(libraries.map(l => [l.name, l.eco]));
      expect(eco.get("vite")).toBe("npm");
      expect(eco.get("requests")).toBe("pypi");
    });
  });

  test("requirements.txt + pyproject.toml: same package not duplicated", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "requirements.txt"), `requests==2.31.0\n`);
      await writeFile(join(dir, "pyproject.toml"),
        `[project]\nname = "x"\ndependencies = ["requests>=2.0", "flask==3.0"]\n`);
      const { libraries } = await detectPackages(dir);
      const reqs = libraries.filter(l => l.name === "requests");
      expect(reqs).toHaveLength(1);
      expect(reqs[0].version).toBe("2.31.0"); // first manifest wins
      expect(libraries.map(l => l.name)).toContain("flask");
    });
  });

  test("Python requirements.txt: comments skipped, versions parsed", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "requirements.txt"), `# deps\nrequests==2.31.0\nflask>=3.0\n`);
      const libs = (await detectPackages(dir)).libraries;
      expect(libs.find(l => l.name === "requests")?.version).toBe("2.31.0");
    });
  });

  test("go.mod: require block modules enumerated", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "go.mod"),
        `module demo\ngo 1.22\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n)\n`);
      const names = (await detectPackages(dir)).libraries.map(l => l.name);
      expect(names).toContain("github.com/gin-gonic/gin");
    });
  });
});

describe("detectRuntime (project → how it runs)", () => {
  // #1090: the runtime is what the PROJECT declares (engines, lockfile,
  // .nvmrc…), never the tool installed on the developer machine — `bun
  // --version` used to label every undeclared JS project "Bun <local version>".
  test("JS/TS project with a bun lockfile resolves to Bun (family only, no machine version)", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({
        name: "x", scripts: { dev: "vite" }, dependencies: { vite: "^5" },
      }));
      await writeFile(join(dir, "bun.lock"), "{}");
      const rt = await detectRuntime(dir, "TypeScript");
      expect(rt?.name).toBe("Bun");
      expect(rt?.version).toBe("");
    });
  });
  test("a Node project (package-lock.json + .nvmrc) is Node, not the machine's Bun", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "x" }));
      await writeFile(join(dir, "package-lock.json"), "{}");
      await writeFile(join(dir, ".nvmrc"), "v20.11.0\n");
      const rt = await detectRuntime(dir, "TypeScript");
      expect(rt?.name).toBe("Node");
      expect(rt?.version).toBe("20.11.0");
    });
  });
  test("an undeclared runtime is undefined — never the developer machine's toolchain", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "x" }));
      expect(await detectRuntime(dir, "TypeScript")).toBeUndefined();
      await writeFile(join(dir, "main.py"), "print(1)\n");
      expect(await detectRuntime(dir, "Python")).toBeUndefined();
      await writeFile(join(dir, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\n');
      expect(await detectRuntime(dir, "Rust")).toBeUndefined();
    });
  });
});

describe("scanFreshProfile (full pipeline → ProjectProfile)", () => {
  test("TypeScript project: language + libraries resolved", async () => {
    await withTmp(async dir => {
      await writeFile(join(dir, "index.ts"), "export function main() {}\nconst x = 1;");
      await writeFile(join(dir, "util.ts"), "export const u = 2;");
      await writeFile(join(dir, "package.json"), JSON.stringify({
        name: "demo", dependencies: { react: "^18.0.0" },
      }));
      const prof = await scanFreshProfile(dir);
      expect(prof.language).toBe("TypeScript");
      expect((prof.libraries || []).map(l => l.name)).toContain("react");
    });
  });
});

describe("memory frontmatter (#962/#963: real YAML, both layouts, non-strict fallback)", () => {
  test("nested metadata.type + flat type + broken YAML → all three surface, none throw", async () => {
    await withTmp(async root => {
      // Project dir + a fake CLAUDE_CONFIG_DIR holding its memory folder.
      const proj = join(root, "proj");
      const cfg = join(root, "cfg");
      const { claudeProjectSlug } = await import("../src/path-utils");
      const mem = join(cfg, "projects", claudeProjectSlug(proj), "memory");
      await mkdir(proj, { recursive: true });
      await mkdir(mem, { recursive: true });
      await writeFile(join(proj, "a.ts"), "export const a = 1;");
      await writeFile(join(mem, "nested.md"),
        "---\nname: nested-one\ndescription: nested layout\nmetadata:\n  node_type: memory\n  type: feedback\n---\n\nbody nested\n");
      await writeFile(join(mem, "flat.md"),
        "---\nname: flat-one\ndescription: flat layout\ntype: reference\n---\n\nbody flat\n");
      // Not strict YAML: unquoted `: ` inside description makes Bun.YAML.parse
      // throw. The scanner must neither crash nor drop the file — the line
      // regex fallback recovers name/description/type (indented type included).
      await writeFile(join(mem, "loose.md"),
        "---\nname: loose-one\ndescription: has a colon: right here\nmetadata:\n  type: project\n---\n\nbody loose\n");
      // Wrong/forged type → whitelist blanks it, file still listed.
      await writeFile(join(mem, "forged.md"),
        "---\nname: forged\ndescription: x\nmetadata:\n  type: <img src=x onerror=alert(1)>\n---\n\nbody\n");
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = cfg;
      try {
        const profile = await scanFreshProfile(proj);
        const byFile = Object.fromEntries((profile.memoryFiles ?? []).map(f => [f.file, f]));
        expect(Object.keys(byFile).sort()).toEqual(["flat.md", "forged.md", "loose.md", "nested.md"]);
        expect(byFile["nested.md"]).toMatchObject({ name: "nested-one", description: "nested layout", type: "feedback" });
        expect(byFile["flat.md"]).toMatchObject({ name: "flat-one", description: "flat layout", type: "reference" });
        expect(byFile["loose.md"]).toMatchObject({ name: "loose-one", description: "has a colon: right here", type: "project" });
        expect(byFile["forged.md"].type).toBe("");
        expect(byFile["nested.md"].body).toBe("body nested");
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    });
  });
});
