// Minimal markdown → HTML renderer. Supports a deliberate subset:
//   - headings (# .. ######)
//   - paragraphs
//   - lists (- * +, ordered 1.)
//   - tables (GFM pipe syntax with header row)
//   - code blocks (``` fenced) and inline code (`x`)
//   - bold (**x**) and italic (*x*)
//   - links [text](url)
//   - callouts: > [!note], > [!warning], > [!info]
//   - horizontal rule (--- on its own line)
// Everything else is rendered as escaped text. The output is sanitized: no
// raw <script>, no on* handlers, no javascript: URLs — enforced on the
// RENDERED HTML, never by deleting source text (#1027).

import { esc } from "./html-escape";
import { fencedLines, hiddenLines } from "./md-lines";

const ALLOWED_PROTO = /^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i;

// Kept under its historical name for callers; the implementation is the shared
// server escaper (#964).
export const escapeHtml = esc;

function safeUrl(raw: string): string {
  const u = raw.trim();
  if (ALLOWED_PROTO.test(u)) return u;
  // `docs/plan.md`: a path with no colon anywhere can name no protocol.
  if (/^[\p{L}\p{N}_.%][^:\p{Cc}]*$/u.test(u)) return u;
  // Reject javascript:, data:, vbscript:, etc.
  return "#";
}

// Inline parser: applies code → links → bold → italic in that order to avoid
// stomping on each other. Inputs are escaped first; processors operate on
// already-escaped strings and re-emit escaped output.
function inline(raw: string): string {
  // Finished pieces wait outside the string: left inside, `a*b*c` in a code span
  // lost its stars to the italic pass, and a link shown as code became a link.
  const held: string[] = [];
  const hold = (html: string) => `\uE000${held.push(html) - 1}\uE001`;
  let s = escapeHtml(raw.replace(/[\uE000\uE001]/g, ""));
  // inline code: `...`
  s = s.replace(/`([^`\n]+)`/g, (_, m) => hold(`<code class="dl-code-inline">${m}</code>`));
  // links: [text](url) — the url may hold one pair of brackets: file(2).md
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_, text, url) =>
    `${hold(`<a href="${safeUrl(url)}">`)}${text}</a>`);
  // bold: **x**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // italic: *x* (avoid eating ** that already became <strong>)
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  return s.replace(/\uE000(\d+)\uE001/g, (_, i) => held[Number(i)]);
}

interface ParseState {
  out: string[];
  i: number;
  lines: string[];
  /** Read by the same reader as the plan steps (md-lines.ts), so a checkbox the page
   *  shows as code is exactly one the plan does not track. */
  fenced: Set<number>;
  hidden: Set<number>;
}

// Header must contain at least one pipe; separator must be |---|---|
const startsTable = (lines: string[], i: number): boolean =>
  /\|/.test(lines[i]) && /^\s*\|?\s*:?-{2,}:?(\s*\|\s*:?-{2,}:?)+\s*\|?\s*$/.test(lines[i + 1] || "");

function parseTable(st: ParseState): boolean {
  if (!startsTable(st.lines, st.i)) return false;
  const headerLine = st.lines[st.i];

  const cells = (line: string) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));
  const headers = cells(headerLine);
  const rows: string[][] = [];
  st.i += 2;
  while (st.i < st.lines.length && /\|/.test(st.lines[st.i]) && st.lines[st.i].trim()) {
    rows.push(cells(st.lines[st.i]));
    st.i++;
  }
  let html = `<table class="dl-table">\n<thead><tr>`;
  for (const h of headers) html += `<th>${inline(h)}</th>`;
  html += `</tr></thead>\n<tbody>`;
  for (const r of rows) {
    html += `<tr>`;
    for (const c of r) html += `<td>${inline(c)}</td>`;
    html += `</tr>`;
  }
  html += `</tbody></table>`;
  st.out.push(html);
  return true;
}

// Opening fence: ``` plus an optional info string. The language token accepts
// what real fences carry — `c++`, `c#`, `objective-c`, `f#`, `.env` — and any
// trailing info (` title=x`, `{1,3}`) is tolerated (#1026). The old `\w*` only
// knew letters/digits: a ```c# line fell through as a PARAGRAPH, its body
// rendered as markdown, and its closing fence opened a code block that ate the
// rest of the document — prose became code and code became prose.
const FENCE_OPEN_RE = /^```[ \t]*([\w+#.-]*)(?:[ \t].*)?$/;
const FENCE_CLOSE_RE = /^```[ \t]*$/;

// A closed block: ``` or more, or ~~~, indented or not. One never closed falls through
// to parseCodeBlock.
function parseFencedBlock(st: ParseState): boolean {
  if (!st.fenced.has(st.i)) return false;
  const [, mark, info] = st.lines[st.i].match(/^\s*(`{3,}|~{3,})(.*)$/) as RegExpMatchArray;
  const lang = info.match(/^[ \t]*([\w+#.-]*)/)?.[1] ?? "";
  const buf: string[] = [];
  const closes = (l: string) => { const m = l.match(/^\s*(`{3,}|~{3,})\s*$/); return !!m && m[1][0] === mark[0] && m[1].length >= mark.length; };
  for (st.i++; !closes(st.lines[st.i]); st.i++) buf.push(st.lines[st.i]);
  st.i++;
  st.out.push(`<pre class="dl-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
  return true;
}

/** A comment over several lines is shown as written: as Markdown, its boxes and headings
 *  looked like the document's own. */
function parseComment(st: ParseState): boolean {
  if (!st.hidden.has(st.i) || st.fenced.has(st.i)) return false;
  const buf = [st.lines[st.i]];
  while (!st.lines[st.i].includes("-->")) buf.push(st.lines[++st.i]);
  if (buf.length === 1) return false;
  st.i++;
  st.out.push(`<pre class="dl-code"><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
  return true;
}

function parseCodeBlock(st: ParseState): boolean {
  const fence = st.lines[st.i].match(FENCE_OPEN_RE);
  if (!fence) return false;
  const lang = fence[1] || "";
  st.i++;
  const buf: string[] = [];
  while (st.i < st.lines.length && !FENCE_CLOSE_RE.test(st.lines[st.i])) {
    buf.push(st.lines[st.i]);
    st.i++;
  }
  if (st.i < st.lines.length) st.i++; // consume closing fence
  st.out.push(`<pre class="dl-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
  return true;
}

function parseList(st: ParseState): boolean {
  const first = st.lines[st.i];
  const orderedRe = /^(\s*)(\d+)\.\s+(.*)$/;
  const unorderedRe = /^(\s*)[-*+]\s+(.*)$/;
  const isOrdered = orderedRe.test(first);
  const isUnordered = unorderedRe.test(first);
  if (!isOrdered && !isUnordered) return false;

  const tag = isOrdered ? "ol" : "ul";
  const items: string[] = [];
  let hasTask = false;
  // GFM checkbox: "- [ ] x" or "- [x] x" (only for unordered lists)
  const taskRe = /^\[([ xX])\]\s+(.*)$/;
  while (st.i < st.lines.length) {
    const line = st.lines[st.i];
    const m = isOrdered ? line.match(orderedRe) : line.match(unorderedRe);
    if (!m) break;
    const text = isOrdered ? m[3] : m[2];
    const task = !isOrdered ? text.match(taskRe) : null;
    if (task) {
      hasTask = true;
      const done = task[1].toLowerCase() === "x";
      const label = task[2];
      items.push(
        `<li class="dl-task" data-checked="${done}">` +
        `<input type="checkbox" disabled${done ? " checked" : ""}> ` +
        `<span>${inline(label)}</span></li>`
      );
    } else {
      items.push(`<li>${inline(text)}</li>`);
    }
    st.i++;
  }
  const cls = hasTask ? "dl-list dl-task-list" : "dl-list";
  const from = isOrdered ? Number(first.match(orderedRe)?.[2]) : 1;   // a list cut by a paragraph goes on from 4
  st.out.push(`<${tag} class="${cls}"${from !== 1 ? ` start="${from}"` : ""}>${items.join("")}</${tag}>`);
  return true;
}

function parseCallout(st: ParseState): boolean {
  const line = st.lines[st.i];
  if (!/^>/.test(line)) return false;

  // GFM-style typed callout: "> [!warning] body". Any other "> ..." is a
  // generic blockquote and renders as a default callout (no kind class).
  const typed = line.match(/^>\s*\[!(\w+)\]\s*(.*)$/);
  let cls = "note";
  const buf: string[] = [];
  if (typed) {
    const kind = typed[1].toLowerCase();
    const known = ["note", "warning", "info", "tip", "important"];
    cls = known.includes(kind) ? kind : "note";
    if (typed[2]) buf.push(typed[2]);
    st.i++;
  } else {
    cls = "note";
    buf.push(line.replace(/^>\s?/, ""));
    st.i++;
  }
  while (st.i < st.lines.length && /^>\s?(.*)$/.test(st.lines[st.i])) {
    // Stop if the next line starts a new typed callout
    if (/^>\s*\[!\w+\]/.test(st.lines[st.i])) break;
    buf.push(st.lines[st.i].replace(/^>\s?/, ""));
    st.i++;
  }
  st.out.push(`<div class="dl-callout dl-callout-${cls}"><p>${inline(buf.join(" "))}</p></div>`);
  return true;
}

function parseHeading(st: ParseState): boolean {
  const m = st.lines[st.i].match(/^(#{1,6})\s+(.*)$/);
  if (!m) return false;
  const level = m[1].length;
  st.out.push(`<h${level} class="dl-h${level}">${inline(m[2].trim())}</h${level}>`);
  st.i++;
  return true;
}

function parseHr(st: ParseState): boolean {
  if (!/^---+\s*$/.test(st.lines[st.i])) return false;
  st.out.push(`<hr class="dl-hr">`);
  st.i++;
  return true;
}

function parseBlank(st: ParseState): boolean {
  if (st.lines[st.i].trim() !== "") return false;
  st.i++;
  return true;
}

function parseParagraph(st: ParseState): void {
  const buf: string[] = [];
  while (st.i < st.lines.length) {
    const line = st.lines[st.i];
    if (line.trim() === "") break;
    if (/^#{1,6}\s/.test(line)) break;
    if (/^```/.test(line) || st.fenced.has(st.i) || (buf.length && st.hidden.has(st.i))) break;
    if (/^>\s/.test(line)) break;
    if (/^---+\s*$/.test(line)) break;
    if (/^\s*([-*+]|\d+\.)\s/.test(line)) break;
    if (startsTable(st.lines, st.i)) break;
    buf.push(line);
    st.i++;
  }
  if (buf.length) st.out.push(`<p>${inline(buf.join(" "))}</p>`);
}

// Defense in depth AFTER rendering, on the HTML we produced (#1027). Every
// byte of source text reaches the output escaped (inline()/escapeHtml), so a
// `<script>` or an `onerror=` in the SOURCE is already inert text — a
// pre-parse strip on the raw markdown only deleted documentation: an XSS
// example inside a ```html block vanished silently, and prose words that
// merely start with "on" (` once="true"`, ` onboarding="x"`) were erased.
// Applied to the rendered HTML, the same patterns can only hit a real tag —
// which our templates never emit — so this costs zero content and still
// catches a future template regression.
function sanitizeHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/(<[a-z][^>]*?)\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "$1");
}

export function renderMarkdown(md: string): string {
  const lines = md.split(/\r?\n/);
  const st: ParseState = { out: [], i: 0, lines, fenced: fencedLines(lines), hidden: hiddenLines(lines) };
  while (st.i < st.lines.length) {
    const before = st.i;
    if (parseBlank(st)) continue;
    if (parseFencedBlock(st)) continue;
    if (parseComment(st)) continue;
    if (parseCodeBlock(st)) continue;
    if (parseHeading(st)) continue;
    if (parseHr(st)) continue;
    if (parseCallout(st)) continue;
    if (parseTable(st)) continue;
    if (parseList(st)) continue;
    parseParagraph(st);
    // Safety net: if no parser advanced (unrecognized syntax), drop the line
    // as a paragraph so we never spin forever.
    if (st.i === before) {
      const line = st.lines[st.i];
      if (line.trim()) st.out.push(`<p>${inline(line)}</p>`);
      st.i++;
    }
  }
  return sanitizeHtml(st.out.join("\n"));
}
