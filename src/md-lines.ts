// Which lines of a Markdown file are not content: code blocks and HTML comments.
// One reader for the plan steps (doc-store) and the rules files (standards), so a
// step or a rule shown inside an example is never taken for a real one.

/** Line numbers inside closed ``` / ~~~ blocks, the marks included. An unclosed
 *  fence is a typo, not a reason to lose every line after it. */
export function fencedLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  let open: { mark: string; at: number } | null = null;
  lines.forEach((l, i) => {
    const m = l.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!m) return;
    // «```x``` is code» is a sentence: a backtick fence has no backtick after its mark.
    if (!open) { if (m[1][0] === "~" || !m[2].includes("`")) open = { mark: m[1], at: i }; }
    else if (m[1][0] === open.mark[0] && m[1].length >= open.mark.length && !m[2].trim()) {
      for (let k = open.at; k <= i; k++) inside.add(k);
      open = null;
    }
  });
  return inside;
}

/** Fenced lines plus the lines of `<!-- … -->` blocks that start a line. */
export function hiddenLines(lines: string[]): Set<number> {
  const hidden = fencedLines(lines);
  for (let i = 0; i < lines.length; i++) {
    if (hidden.has(i) || !/^\s*<!--/.test(lines[i])) continue;
    let end = i;
    while (end < lines.length && !lines[end].includes("-->")) end++;
    if (end === lines.length) continue;   // never closed: same rule as a fence
    for (let k = i; k <= end; k++) hidden.add(k);
    i = end;
  }
  return hidden;
}
