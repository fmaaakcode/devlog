// Blank the comments out of a source file while keeping every other character
// (and every newline) in place, so regex-based detectors run over CODE only.
//
// Why: the analyzer's text signatures ("HTTP Server" from `Bun.serve`, the
// security section's `openssl`/`GCM`, the project-level "File Watcher" label)
// fired on comments and prose as readily as on calls — data.ts became an entry
// point for MENTIONING Bun.serve in a comment, and three files earned "TLS/SSL"
// for a comment naming openssl (#1076, #1077, #1079). Matching on the stripped
// text is the shared fix for that whole class (audit round 10, root cause R2).
//
// Reuses the tokenizer, which already knows each language's string and regex
// syntax, so a `//` inside a regex literal or a `#` inside a string is not a
// comment here either. HTML/XML comments are handled separately because the
// tokenizer is not markup-aware.

import { tokenize, TokenType, type Token } from "./tokenizer";

const MARKUP_EXT = new Set(["html", "htm", "vue", "svelte", "xml", "svg"]);

function blankRange(chars: string[], start: number, end: number): void {
  for (let k = start; k < end && k < chars.length; k++) {
    if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
  }
}

/** Quoted text that is safe to blank. Not templates — `${fn()}` inside one is a
 *  real call — nor regexes; and a plain string that seems to span lines is an
 *  apostrophe in JSX prose, so what follows it is code. */
const isQuoted = (t: Token): boolean =>
  t.type === TokenType.String && /^(?:"""|''')/.test(t.value) || t.type === TokenType.String && /^["']/.test(t.value) && !t.value.includes("\n");

export interface CodeViews {
  /** Comments blanked. */
  code: string;
  /** Comments AND quoted strings blanked: only what executes. Same offsets. */
  bare: string;
}

export function codeViews(content: string, ext: string): CodeViews {
  if (!content) return { code: content, bare: content };
  const chars = content.split("");
  if (MARKUP_EXT.has(ext)) {
    for (const m of content.matchAll(/<!--[\s\S]*?(?:-->|$)/g)) blankRange(chars, m.index, m.index + m[0].length);
    // A single-file component is its script: its JS comments are comments. In a
    // plain HTML page inline scripts stay as they are — prose lives in the markup.
    if (ext === "vue" || ext === "svelte") {
      for (const m of content.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/gi)) {
        const at = m.index + m[1].length;
        for (const t of tokenize(m[2], "ts")) {
          if (t.type === TokenType.Comment && t.start !== undefined && t.end !== undefined) blankRange(chars, at + t.start, at + t.end);
        }
      }
    }
    const code = chars.join("");
    return { code, bare: code };
  }
  const quoted: Token[] = [];
  for (const t of tokenize(content, ext)) {
    if (t.start === undefined || t.end === undefined) continue;
    if (t.type === TokenType.Comment) blankRange(chars, t.start, t.end);
    else if (isQuoted(t)) quoted.push(t);
  }
  const code = chars.join("");
  for (const t of quoted) blankRange(chars, t.start as number, t.end as number);
  return { code, bare: chars.join("") };
}

export const stripCodeComments = (content: string, ext: string): string => codeViews(content, ext).code;
