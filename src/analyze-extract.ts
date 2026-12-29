// What a source file DECLARES to the rest of the project, read from its text: the
// modules it imports and the data types it defines (structs, enums, interfaces).
// Split out of analyze.ts, which composes these per-file readers into one map.
//
// Both read code, never prose: a commented-out import used to add an edge, and an
// example quoted in a help text used to add another. `code` has its comments
// blanked and `bare` its strings too, at the same offsets (code-comments.ts).

import type { DataType } from "./analyze";

/** The text between the bracket at `open` and its match, with everything nested
 *  deeper blanked — so a field of an inner object is not read as the outer's. */
function topLevel(bare: string, open: number): string {
  let depth = 0;
  let out = "";
  for (let i = open + 1; i < bare.length; i++) {
    const c = bare[i];
    if ("})]".includes(c)) { if (depth === 0) return out; depth--; out += " "; continue; }
    if ("{([".includes(c)) { depth++; out += " "; continue; }
    out += depth === 0 || c === "\n" ? c : " ";
  }
  return out;
}

export function extractImports(content: string, bare: string, ext: string): string[] {
  const imports: string[] = [];
  /** The keyword itself is code, not part of a quoted example. */
  const real = (m: RegExpMatchArray): boolean => bare[(m.index ?? 0) + m[0].search(/\b(?:import|export|require|from)\b/)] !== " ";
  if (["ts", "tsx", "js", "jsx", "vue", "svelte"].includes(ext)) {
    // The import clause is identifiers / `{…}` / `*` / `as` / commas and
    // whitespace — including NEWLINES: `.*?` without a multiline flag never
    // crossed a line, so every formatter-wrapped import lost its edge (#1075).
    // Bounding the clause to those shapes (instead of `[\s\S]*?`) keeps a stray
    // `export` far above from spanning down to an unrelated `from`. Each
    // alternative is anchored with a lookahead so a word or a whitespace run can
    // be consumed exactly one way — without that the clause backtracked
    // exponentially on `export const …` blocks that never reach a `from`.
    const LOCAL = String.raw`((?:\.|\$lib\/|@\/|~\/)[^'"\n]+)`;
    const CLAUSE = String.raw`(?:[\w$*]+(?![\w$*])|\{[^}]*\}|,|\s+(?!\s))*?`;
    for (const m of content.matchAll(new RegExp(String.raw`(?:^|[;}\s])(?:import|export)\s+(?:type\s+)?${CLAUSE}\s*from\s+['"]${LOCAL}['"]`, "g"))) {
      if (real(m)) imports.push(m[1]);
    }
    // Side-effect imports and dynamic import()
    for (const m of content.matchAll(new RegExp(String.raw`(?:^|[;}\s])import\s+['"]${LOCAL}['"]`, "g"))) if (real(m)) imports.push(m[1]);
    for (const m of content.matchAll(new RegExp(String.raw`\bimport\s*\(\s*['"]${LOCAL}['"]\s*\)`, "g"))) if (real(m)) imports.push(m[1]);
    for (const m of content.matchAll(new RegExp(String.raw`require\s*\(\s*['"]${LOCAL}['"]\s*\)`, "g"))) {
      if (real(m)) imports.push(m[1]);
    }
  } else if (ext === "py") {
    // Indented too: an import inside a function is a dependency like any other.
    for (const m of content.matchAll(/^[ \t]*(?:from\s+(\S+)\s+import\b|import\s+(\S+))/gm)) {
      const name = m[1] ?? m[2];
      if (!name.startsWith("__") && real(m)) imports.push(name);
    }
  } else if (ext === "rs") {
    // Keep the FULL path (`crate::app::state`): the old `(\w+)` kept only the
    // first segment, so every `use` resolved to `app` (#1080).
    for (const m of content.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:mod|use)\s+((?:\w+::)*\w+)/gm)) {
      imports.push(m[1]);
    }
  } else if (ext === "go") {
    for (const m of content.matchAll(/import\s+(?:[\w.]+\s+)?["']([^"']+)["']/g)) {
      if (real(m)) imports.push(m[1]);
    }
    for (const m of content.matchAll(/^\s*import\s*\(([^)]*)\)/gm)) {
      for (const p of m[1].matchAll(/["`]([^"`]+)["`]/g)) imports.push(p[1]);
    }
  } else if (["cpp", "cc", "cxx", "c", "h", "hpp", "hxx", "cu", "cuh"].includes(ext)) {
    // C/C++: #include "local.h" (not <system>)
    for (const m of content.matchAll(/^#include\s+"([^"]+)"/gm)) {
      imports.push(m[1]);
    }
  }
  return [...new Set(imports)];
}

export function extractDataTypes(content: string, bare: string, ext: string, file: string): DataType[] {
  const types: DataType[] = [];
  /** Every `head {` in the code, with its own-level body. */
  const bodies = (head: RegExp): { name: string; body: string }[] =>
    [...bare.matchAll(head)].map(m => ({ name: m[1], body: topLevel(bare, m.index + m[0].length - 1) }));

  if (ext === "rs") {
    // Rust structs
    for (const { name, body } of bodies(/\bstruct\s+(\w+)\s*\{/g)) {
      const fields = [...body.matchAll(/(\w+)\s*:(?!:)/g)].map(f => f[1]);
      if (fields.length > 0) types.push({ name, kind: "struct", fields, file });
    }
    // Rust enums
    for (const { name, body } of bodies(/\benum\s+(\w+)\s*\{/g)) {
      const variants = [...body.matchAll(/\b([A-Z]\w*)/g)].map(v => v[1]);
      if (variants.length > 0) types.push({ name, kind: "enum", fields: variants, file });
    }
  }

  if (["ts", "tsx"].includes(ext)) {
    // TypeScript interfaces
    for (const { name, body } of bodies(/\binterface\s+(\w+)\s*\{/g)) {
      const fields = [...body.matchAll(/(\w+)\s*[?:]?\s*:/g)].map(f => f[1]);
      if (fields.length > 0) types.push({ name, kind: "interface", fields, file });
    }
    // TypeScript type with object shape
    for (const { name, body } of bodies(/\btype\s+(\w+)\s*=\s*\{/g)) {
      const fields = [...body.matchAll(/(\w+)\s*[?:]?\s*:/g)].map(f => f[1]);
      if (fields.length > 0) types.push({ name, kind: "type", fields, file });
    }
  }

  if (ext === "py") {
    for (const m of content.matchAll(/class\s+(\w+).*?:\s*\n((?:\s+.+\n)*)/g)) {
      const fields = [...m[2].matchAll(/self\.(\w+)\s*=/g)].map(f => f[1]).filter(f => !f.startsWith("_"));
      if (fields.length > 0) types.push({ name: m[1], kind: "class", fields, file });
    }
  }

  if (["cpp", "cc", "cxx", "c", "h", "hpp", "hxx", "cu", "cuh"].includes(ext)) {
    // C++ classes with members
    for (const m of content.matchAll(/^class\s+(\w+)\s*(?::\s*(?:public|private|protected)\s+\w+)?\s*\{([\s\S]*?)\n\};/gm)) {
      const fields: string[] = [];
      // Member variables
      for (const f of m[2].matchAll(/(?:std::\w+|int|bool|float|double|char|string|wstring|vector|unique_ptr|shared_ptr|HWND|HANDLE|\w+_t|\w+Ptr|ComPtr)\s*[<*&]?\s*[>]?\s+(\w+)\s*[;=]/g)) {
        if (!fields.includes(f[1])) fields.push(f[1]);
      }
      // Methods (declarations)
      for (const f of m[2].matchAll(/(?:virtual\s+)?(?:\w+[*&\s]+)(\w+)\s*\(/g)) {
        if (!["if", "for", "while", "return", "class"].includes(f[1]) && !fields.includes(f[1])) {
          fields.push(`${f[1]}()`);
        }
      }
      if (fields.length > 0) types.push({ name: m[1], kind: "class", fields, file });
    }
    // C++ structs
    for (const m of content.matchAll(/^struct\s+(\w+)\s*\{([^}]*)\}/gm)) {
      const fields = [...m[2].matchAll(/(?:\w+[*&\s]+)(\w+)\s*[;=]/g)].map(f => f[1]);
      if (fields.length > 0) types.push({ name: m[1], kind: "struct", fields, file });
    }
    // C++ enums
    for (const m of content.matchAll(/^enum\s+(?:class\s+)?(\w+)\s*(?::\s*\w+)?\s*\{([^}]*)\}/gm)) {
      const variants = [...m[2].matchAll(/(\w+)/g)].map(v => v[1]).filter(v => v[0] === v[0].toUpperCase() || /^[A-Z_]+$/.test(v));
      if (variants.length > 0) types.push({ name: m[1], kind: "enum", fields: variants, file });
    }
  }

  return types;
}
