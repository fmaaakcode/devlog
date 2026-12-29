// Stage 3: Symbol extraction from condensed tokens
// Extracts functions, classes, methods, structs, enums with high accuracy

import { type Token, TokenType, tokenize, condenseBrackets, significantTokens, extractIncludes } from "./tokenizer";
import { bodyEnd, groupText, simplifyParams } from "./symbols-shared";
import { extractCpp } from "./symbols-cpp";
import { extractJS } from "./symbols-js";

export interface Symbol {
  name: string;
  kind: "function" | "method" | "class" | "struct" | "enum" | "interface" | "type" | "trait" | "impl";
  params: string;
  isExported: boolean;
  isAsync: boolean;
  line: number;
  endLine: number;
  parent?: string;        // class/struct name for methods
  children?: string[];    // method names for classes
  bodyTokens?: Token[];   // for deeper analysis
}

// Main extraction function — works for all languages
export function extractSymbols(source: string, ext: string): { symbols: Symbol[]; includes: string[] } {
  const rawTokens = tokenize(source, ext);
  const includes = extractIncludes(rawTokens);
  const condensed = condenseBrackets(rawTokens);
  const tokens = significantTokens(condensed);

  let symbols: Symbol[] = [];

  if (["ts", "tsx", "js", "jsx"].includes(ext)) {
    symbols = extractJS(condensed);
  } else if (["cpp", "cc", "cxx", "c", "h", "hpp", "hxx", "cu", "cuh"].includes(ext)) {
    symbols = extractCpp(tokens);
  } else if (ext === "rs") {
    symbols = extractRust(tokens);
  } else if (ext === "py") {
    symbols = extractPython(tokens, source);
  } else if (ext === "go") {
    symbols = extractGo(tokens);
  }

  // Deduplicate by name (keep the one with more info / larger body)
  const seen = new Map<string, Symbol>();
  for (const s of symbols) {
    const existing = seen.get(s.name);
    if (!existing || (s.endLine - s.line) > (existing.endLine - existing.line)) {
      seen.set(s.name, s);
    }
  }
  symbols = [...seen.values()];

  return { symbols, includes };
}

// ============ Rust ============

function extractRust(tokens: Token[]): Symbol[] {
  const symbols: Symbol[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // pub? fn name(params) { body }
    if (t.type === TokenType.Keyword && (t.value === "fn" || t.value === "pub" || t.value === "async")) {
      let isExported = false;
      let isAsync = false;
      let j = i;
      if (t.value === "pub") { isExported = true; j++; }
      if (j < tokens.length && tokens[j].type === TokenType.Keyword && tokens[j].value === "async") { isAsync = true; j++; }
      if (j < tokens.length && tokens[j].type === TokenType.Keyword && tokens[j].value === "fn") {
        j++;
        if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
          const name = tokens[j].value;
          j++;
          // Skip generics
          if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "angle") j++;
          // Params
          let params = "";
          if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "paren") {
            params = groupText(tokens[j]);
            j++;
          }
          // Skip return type and where clause — find brace body
          while (j < tokens.length && !(tokens[j].type === TokenType.Group && tokens[j].groupType === "brace")) j++;
          const body = j < tokens.length ? tokens[j] : null;
          symbols.push({
            name, kind: "function", params: simplifyParams(params, "rs"),
            isExported, isAsync, line: t.line, endLine: body ? bodyEnd(body) : t.line,
          });
        }
      }
    }

    // pub? struct/enum Name { ... }
    if (t.type === TokenType.Keyword && (t.value === "struct" || t.value === "enum")) {
      const isExported = i > 0 && tokens[i - 1].type === TokenType.Keyword && tokens[i - 1].value === "pub";
      const j = i + 1;
      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        symbols.push({
          name: tokens[j].value, kind: t.value as "struct" | "enum", params: "",
          isExported, isAsync: false, line: t.line, endLine: t.line,
        });
      }
    }

    // impl Name { ... }
    if (t.type === TokenType.Keyword && t.value === "impl") {
      let j = i + 1;
      // Skip generics
      if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "angle") j++;
      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        // `impl [<…>] Path::Name[<…>] [for Path::Type[<…>]] [where …] { … }` —
        // methods belong to the TYPE after `for`, not to the trait: naming
        // them by the trait collapsed `impl Display for A` and `impl Display
        // for B` into one `Display::fmt` (#1088).
        const readPath = (): string => {
          let last = "";
          while (j < tokens.length) {
            const tok = tokens[j];
            if (tok.type === TokenType.Identifier) { last = tok.value; j++; continue; }
            if (tok.type === TokenType.Operator && (tok.value === "::" || tok.value === "&" || tok.value === "*")) { j++; continue; }
            if (tok.type === TokenType.Group && tok.groupType === "angle") { j++; continue; }
            if (tok.type === TokenType.Keyword && (tok.value === "mut" || tok.value === "dyn")) { j++; continue; }
            break;
          }
          return last;
        };
        let structName = readPath();
        if (j < tokens.length && tokens[j].type === TokenType.Keyword && tokens[j].value === "for") {
          j++;
          structName = readPath() || structName;
        }
        // Skip where clause — find brace body
        while (j < tokens.length && !(tokens[j].type === TokenType.Group && tokens[j].groupType === "brace")) j++;
        if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "brace") {
          // Extract methods inside impl block
          if (tokens[j].children) {
            const implSymbols = extractRust(significantTokens(tokens[j].children ?? []));
            for (const s of implSymbols) {
              if (s.kind === "function") {
                s.kind = "method";
                s.name = `${structName}::${s.name}`;
                s.parent = structName;
              }
              symbols.push(s);
            }
          }
        }
      }
    }

    // trait Name { ... }
    if (t.type === TokenType.Keyword && t.value === "trait") {
      const j = i + 1;
      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        symbols.push({
          name: tokens[j].value, kind: "trait", params: "",
          isExported: i > 0 && tokens[i - 1].value === "pub",
          isAsync: false, line: t.line, endLine: t.line,
        });
      }
    }
  }

  return symbols;
}

// ============ Python ============

// Python block end by indentation: the block a `def`/`class` header owns runs
// through the last non-blank line indented DEEPER than the header. Blank lines
// never terminate a block (they carry no indent of their own). Without this,
// every Python symbol stored endLine=line, so fn.lines was always 1 — wrecking
// the analysis body window and the stack map's size-based ranking.
function pythonBlockEnd(lines: string[], startLine: number): number {
  const headerIndent = lines[startLine - 1]?.match(/^\s*/)?.[0].length ?? 0;
  let end = startLine;
  for (let ln = startLine + 1; ln <= lines.length; ln++) {
    const text = lines[ln - 1];
    if (text.trim() === "") continue;
    const indent = text.match(/^\s*/)?.[0].length ?? 0;
    if (indent <= headerIndent) break;
    end = ln;
  }
  return end;
}

function extractPython(tokens: Token[], source: string): Symbol[] {
  const symbols: Symbol[] = [];
  const lines = source.split("\n");
  // Python uses indentation, so we track scope from newlines
  let currentClass = "";

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // class Name:
    if (t.type === TokenType.Keyword && t.value === "class") {
      const j = i + 1;
      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        currentClass = tokens[j].value;
        symbols.push({
          name: currentClass, kind: "class", params: "",
          isExported: !currentClass.startsWith("_"),
          isAsync: false, line: t.line, endLine: pythonBlockEnd(lines, t.line),
        });
      }
    }

    // async? def name(params):
    if (t.type === TokenType.Keyword && (t.value === "def" || t.value === "async")) {
      let isAsync = false;
      let j = i;
      if (t.value === "async") { isAsync = true; j++; }
      if (j < tokens.length && tokens[j].type === TokenType.Keyword && tokens[j].value === "def") {
        j++;
        if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
          const name = tokens[j].value;
          j++;
          let params = "";
          if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "paren") {
            params = groupText(tokens[j]);
          }
          // Check if this is a method (indented under class)
          const lineText = lines[t.line - 1] || "";
          const indent = lineText.match(/^\s*/)?.[0].length || 0;
          const isMethod = indent >= 4 && currentClass;

          symbols.push({
            name: isMethod ? `${currentClass}.${name}` : name,
            kind: isMethod ? "method" : "function",
            params: simplifyParams(params, "py"),
            isExported: !name.startsWith("_"),
            isAsync, line: t.line, endLine: pythonBlockEnd(lines, t.line),
            parent: isMethod ? currentClass : undefined,
          });
        }
      }
    }
  }

  return symbols;
}

// ============ Go ============

function extractGo(tokens: Token[]): Symbol[] {
  const symbols: Symbol[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // func (receiver) Name(params) returns { body }
    // func Name(params) returns { body }
    if (t.type === TokenType.Keyword && t.value === "func") {
      let j = i + 1;
      let receiver = "";

      // Method receiver: (r *Type)
      if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "paren") {
        receiver = groupText(tokens[j]).replace(/^\*/, "").split(/\s+/).pop() || "";
        j++;
      }

      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        const name = tokens[j].value;
        j++;
        let params = "";
        if (j < tokens.length && tokens[j].type === TokenType.Group && tokens[j].groupType === "paren") {
          params = groupText(tokens[j]);
          j++;
        }
        // Skip return type — find brace body
        while (j < tokens.length && !(tokens[j].type === TokenType.Group && tokens[j].groupType === "brace")) j++;
        const body = j < tokens.length ? tokens[j] : null;
        symbols.push({
          name: receiver ? `${receiver}.${name}` : name,
          kind: receiver ? "method" : "function",
          params: simplifyParams(params, "go"),
          isExported: name[0] === name[0].toUpperCase(),
          isAsync: false, line: t.line, endLine: body ? bodyEnd(body) : t.line,
          parent: receiver || undefined,
        });
      }
    }

    // type Name struct/interface { ... }
    if (t.type === TokenType.Keyword && t.value === "type") {
      let j = i + 1;
      if (j < tokens.length && tokens[j].type === TokenType.Identifier) {
        const name = tokens[j].value;
        j++;
        if (j < tokens.length && tokens[j].type === TokenType.Keyword && (tokens[j].value === "struct" || tokens[j].value === "interface")) {
          symbols.push({
            name, kind: tokens[j].value as "struct" | "interface", params: "",
            isExported: name[0] === name[0].toUpperCase(),
            isAsync: false, line: t.line, endLine: t.line,
          });
        }
      }
    }
  }

  return symbols;
}
