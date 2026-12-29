// JavaScript / TypeScript symbols: functions, arrows, classes with their methods,
// objects of methods, interfaces and type aliases. Split out of symbols.ts, which
// dispatches one extractor per language.
//
// Everything is read from the declaration's own structure, never by looking for
// the next bracket: a body is the group the grammar puts there, an arrow without
// braces ends where its expression ends, and a method is a member of the body, not
// any `name(` inside it (#1523). Strings stay in the token list: an expression
// may end in one, and a template may be its last line.

import { bodyEnd } from "./symbols-shared";
import { type Token, TokenType } from "./tokenizer";
import type { Symbol as CodeSymbol } from "./symbols";

const STATEMENT_KEYWORDS = new Set(["const", "let", "var", "export", "function", "class", "import", "return", "if", "for", "while", "switch", "async", "interface", "enum"]);

const isGroup = (t: Token | undefined, kind: Token["groupType"]): boolean => t?.type === TokenType.Group && t.groupType === kind;
const isOp = (t: Token | undefined, value: string): boolean => t?.type === TokenType.Operator && t.value === value;
const isKw = (t: Token | undefined, value: string): boolean => t?.type === TokenType.Keyword && t.value === value;
const isWord = (t: Token | undefined): boolean => t?.type === TokenType.Identifier || t?.type === TokenType.Keyword;
/** `type` is a keyword here and still a legal name. */
const isName = (t: Token | undefined): t is Token => t?.type === TokenType.Identifier || isKw(t, "type");

/** Tokens that carry meaning here: strings included, trivia not. */
const meaningful = (tokens: Token[]): Token[] =>
  tokens.filter(t => t.type !== TokenType.Comment && t.type !== TokenType.Newline && t.type !== TokenType.Preprocessor);

/** The line a token ends on. */
const lastLine = (t: Token): number =>
  t.type === TokenType.Group ? bodyEnd(t) : t.type === TokenType.String ? t.line + t.value.split("\n").length - 1 : t.line;

/** Starting AT the `:` of a return type, the index of the body's brace group, or -1
 *  when the declaration has no body (an overload). A brace group belongs to the
 *  type when what follows it continues a type (`| null`, `[]`, `=>`, `.`) (#1086). */
function skipReturnType(tokens: Token[], from: number): number {
  for (let j = from + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (isGroup(tok, "brace")) {
      const nx = tokens[j + 1];
      const continues = nx && (
        (nx.type === TokenType.Operator && ["|", "&", "=>", ".", "?"].includes(nx.value)) ||
        isGroup(nx, "brace") || (isGroup(nx, "bracket") && nx.line === lastLine(tok))
      );
      if (!continues) return j;
    } else if (tok.type === TokenType.Semicolon || (tok.type === TokenType.Keyword && STATEMENT_KEYWORDS.has(tok.value))) return -1;
  }
  return -1;
}

/** Index of the body after a parameter list that ends just before `at`, or -1. */
function bodyIndex(tokens: Token[], at: number): number {
  if (isGroup(tokens[at], "brace")) return at;
  return isOp(tokens[at], ":") ? skipReturnType(tokens, at) : -1;
}

/** For `(params): ReturnType => body`, the arrow's own `=>`: one that directly
 *  follows a paren group is a function TYPE inside the annotation (#1085). */
function findArrow(tokens: Token[], from: number): number {
  if (isOp(tokens[from], "=>")) return from;
  if (!isOp(tokens[from], ":")) return -1;
  for (let j = from + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (isOp(tok, "=>")) { if (!isGroup(tokens[j - 1], "paren")) return j; continue; }
    if (tok.type === TokenType.Semicolon || (tok.type === TokenType.Keyword && STATEMENT_KEYWORDS.has(tok.value))) return -1;
  }
  return -1;
}

/** Index just past the expression that starts at `from`: it runs to a `;` or `,` of
 *  its own level, or to a line break after which nothing can continue it. */
function expressionEnd(tokens: Token[], from: number): number {
  let j = from;
  for (; j < tokens.length; j++) {
    const tok = tokens[j];
    if (tok.type === TokenType.Semicolon || tok.type === TokenType.Comma) return j;
    const prev = tokens[j - 1];
    if (j === from || tok.line === lastLine(prev)) continue;
    const waiting = (prev.type === TokenType.Operator && prev.value !== "!") ||
      (prev.type === TokenType.Keyword && !["this", "default"].includes(prev.value));
    const goesOn = (tok.type === TokenType.Operator && !["@", "!", "~"].includes(tok.value)) || isGroup(tok, "paren") || isGroup(tok, "bracket") ||
      (tok.type === TokenType.String && tok.value.startsWith("`")) || (isWord(tok) && /^(?:instanceof|in|as|satisfies|extends)$/.test(tok.value));
    if (!waiting && !goesOn) return j;
  }
  return j;
}

/** Split a list's tokens at the commas of its own level. */
function splitList(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === TokenType.OpenBrace || t.type === TokenType.OpenBracket || t.type === TokenType.OpenParen) depth++;
    else if (t.type === TokenType.CloseBrace || t.type === TokenType.CloseBracket || t.type === TokenType.CloseParen) depth--;
    if (t.type === TokenType.Comma && depth === 0) parts.push([]);
    else parts[parts.length - 1].push(t);
  }
  return parts.filter(p => p.length);
}

/** One parameter's name: what stands before its own `:` or `=`. */
function paramName(part: Token[]): string {
  const rest = part.findIndex(t => !isOp(t, "."));
  const p = rest > 0 ? part.slice(rest) : part;
  const dots = rest === 3 ? "..." : "";
  const open = p[0];
  if (open?.type === TokenType.OpenBrace || open?.type === TokenType.OpenBracket || isGroup(open, "brace") || isGroup(open, "bracket")) {
    let inner = open.children;
    if (!inner) {
      let depth = 0;
      const end = p.findIndex(t => {
        if (t.type === TokenType.OpenBrace || t.type === TokenType.OpenBracket) depth++;
        if (t.type === TokenType.CloseBrace || t.type === TokenType.CloseBracket) depth--;
        return depth === 0;
      });
      inner = p.slice(1, end < 0 ? undefined : end);
    }
    const names = splitList(meaningful(inner)).map(paramName).filter(Boolean).join(", ");
    return open.type === TokenType.OpenBrace || isGroup(open, "brace") ? `${dots}{ ${names} }` : `${dots}[${names}]`;
  }
  let name = "";
  for (const t of p) {
    if (isOp(t, ":") || isOp(t, "=")) break;
    if (isOp(t, "?")) { name += "?"; break; }
    if (isWord(t)) name = t.value;   // the last word: before it stand decorators and modifiers
  }
  return name && dots + name;
}

const paramsOf = (group: Token): string =>
  `(${splitList(meaningful(group.children ?? [])).map(paramName).filter(Boolean).join(", ")})`;

/** Methods among a class body's or an object literal's OWN members. */
function members(body: Token, parent: string, inClass: boolean): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  const toks = meaningful(body.children ?? []);
  for (let k = 0; k < toks.length;) {
    const start = toks[k];
    if (start.type === TokenType.Semicolon || start.type === TokenType.Comma) { k++; continue; }
    let isAsync = false;
    let n = k;
    // Decorators and modifiers. The same word can be the member's own name:
    // `get()`, `static = 1`, so a word is a prefix only when a name follows it.
    for (; n < toks.length; n++) {
      if (isOp(toks[n], "@")) { n++; if (isGroup(toks[n + 1], "paren")) n++; continue; }
      if (isOp(toks[n], "*")) continue;
      const next = toks[n + 1];
      if (!isWord(toks[n]) || !next || !(isWord(next) || isGroup(next, "bracket") || isOp(next, "*") || next.type === TokenType.String)) break;
      if (!/^(?:async|get|set|static|public|private|protected|readonly|abstract|override|declare|accessor)$/.test(toks[n].value)) break;
      if (toks[n].value === "async") isAsync = true;
    }
    const name = toks[n];
    const at = isGroup(toks[n + 1], "angle") ? n + 2 : n + 1;
    if (isWord(name) && isGroup(toks[at], "paren")) {
      const b = bodyIndex(toks, at + 1);
      out.push({
        name: `${parent}.${name.value}`, kind: "method", params: paramsOf(toks[at]),
        isExported: false, isAsync, line: name.line, endLine: b < 0 ? name.line : bodyEnd(toks[b]), parent,
      });
      k = b < 0 ? Math.max(expressionEnd(toks, at + 1), at + 1) : b + 1;
      continue;
    }
    // Any other member: a class field runs like an expression, an object's
    // property runs to its comma.
    k = Math.max(k + 1, n);
    if (inClass) k = isGroup(toks[n], "brace") ? n + 1 : Math.max(k, expressionEnd(toks, n));   // `static { … }`
    else while (k < toks.length && toks[k].type !== TokenType.Comma) k++;
  }
  return out;
}

export function extractJS(condensed: Token[]): CodeSymbol[] {
  const tokens = meaningful(condensed);
  const symbols: CodeSymbol[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== TokenType.Keyword) continue;
    // What stands before the declaration word.
    let isExported = false, isAsync = false, line = t.line;
    for (let p = i - 1; p >= 0 && tokens[p].type === TokenType.Keyword && ["export", "default", "async", "abstract"].includes(tokens[p].value); p--) {
      if (tokens[p].value === "export") isExported = true;
      if (tokens[p].value === "async") isAsync = true;
      line = tokens[p].line;
    }

    if (t.value === "function") {
      let j = i + 1;
      if (isOp(tokens[j], "*")) j++;
      const name = tokens[j++];
      if (!isName(name)) continue;
      if (isGroup(tokens[j], "angle")) j++;
      if (!isGroup(tokens[j], "paren")) continue;
      const b = bodyIndex(tokens, j + 1);
      const body = b < 0 ? null : tokens[b];
      symbols.push({
        name: name.value, kind: "function", params: paramsOf(tokens[j]),
        isExported, isAsync, line, endLine: body ? bodyEnd(body) : line, bodyTokens: body?.children,
      });
    }

    // const Name[: Type] = [async] [<T>] (params) => … | param => … | { method() {} }
    if (t.value === "const" || t.value === "let" || t.value === "var") {
      const name = tokens[i + 1];
      if (!isName(name)) continue;
      let j = i + 2;
      if (isOp(tokens[j], ":")) {
        while (j < tokens.length && !isOp(tokens[j], "=") && tokens[j].type !== TokenType.Semicolon &&
          !(tokens[j].type === TokenType.Keyword && STATEMENT_KEYWORDS.has(tokens[j].value))) j++;
      }
      if (!isOp(tokens[j], "=")) continue;
      j++;
      if (isGroup(tokens[j], "brace")) {
        const methods = /^\p{Lu}/u.test(name.value) && name.value.length > 2 ? members(tokens[j], name.value, false) : [];
        if (methods.length) {
          symbols.push({
            name: name.value, kind: "class", params: `{${methods.length} methods}`, isExported, isAsync: false, line, endLine: bodyEnd(tokens[j]),
            children: methods.map(m => m.name.split(".").pop() ?? m.name),
          }, ...methods);
        }
        continue;
      }
      const asyncArrow = isKw(tokens[j], "async");
      if (asyncArrow) j++;
      if (isGroup(tokens[j], "angle")) j++;
      const head = tokens[j];
      const arrow = isGroup(head, "paren") ? findArrow(tokens, j + 1)
        : head?.type === TokenType.Identifier && isOp(tokens[j + 1], "=>") ? j + 1 : -1;
      if (arrow < 0 || !tokens[arrow + 1]) continue;
      const body = tokens[arrow + 1];
      symbols.push({
        name: name.value, kind: "function", params: isGroup(head, "paren") ? paramsOf(head) : `(${head.value})`,
        isExported, isAsync: asyncArrow, line,
        endLine: isGroup(body, "brace") ? bodyEnd(body) : lastLine(tokens[expressionEnd(tokens, arrow + 1) - 1]),
      });
    }

    if (t.value === "class" && tokens[i + 1]?.type === TokenType.Identifier) {
      const name = tokens[i + 1].value;
      let j = i + 2;
      while (j < tokens.length && !isGroup(tokens[j], "brace")) j++;
      if (j >= tokens.length) continue;
      symbols.push({ name, kind: "class", params: "", isExported, isAsync: false, line, endLine: bodyEnd(tokens[j]) },
        ...members(tokens[j], name, true));
    }

    // `import type A` names a type declared elsewhere.
    if ((t.value === "interface" || t.value === "type") && tokens[i + 1]?.type === TokenType.Identifier && !isKw(tokens[i - 1], "import")) {
      symbols.push({ name: tokens[i + 1].value, kind: t.value, params: "", isExported, isAsync: false, line: t.line, endLine: t.line });
    }
  }
  return symbols;
}
