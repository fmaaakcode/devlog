// Where a field sits in a TOML file, for a writer that must change one value and keep
// everything else as the user wrote it. Bun's parser gives the values, not their place,
// and looking for a line that starts with `[` or `version =` took an example inside a
// long description, or an indented table's dependency, for the project's own version.

interface Statement { table: string; start: number; text: string }

const bare = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, "$2");

/** Every `key = value` with the table it belongs to, in order. Strings (long ones
 *  included), comments and arrays over several lines are stepped over whole. */
export function tomlStatements(raw: string): Statement[] {
  const out: Statement[] = [];
  let table = "", i = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < raw.length) {
    const start = i;
    for (let depth = 0; i < raw.length;) {
      const c = raw[i];
      if (c === "#") { while (i < raw.length && raw[i] !== "\n") i++; continue; }
      if (c === '"' || c === "'") {
        const long = raw.startsWith(c.repeat(3), i), close = long ? c.repeat(3) : c;
        i += close.length;
        while (i < raw.length && !raw.startsWith(close, i) && (long || raw[i] !== "\n")) i += c === '"' && raw[i] === "\\" ? 2 : 1;
        if (raw.startsWith(close, i)) i += close.length;
        while (long && raw[i] === c) i++;   // a long string may end in quotes of its own
        continue;
      }
      if (c === "[" || c === "{") depth++; else if (c === "]" || c === "}") depth--;
      i++;
      if (c === "\n" && depth <= 0) break;
    }
    const text = raw.slice(start, i);
    const head = text.match(/^[ \t]*(\[\[?)([^[\]]+)\]/);
    if (head) table = head[1] === "[" ? head[2].split(".").map(bare).join(".") : `[[${head[2].trim()}]]`;
    else if (text.trim()) out.push({ table, start, text });
  }
  return out;
}

/** A one-line string value and the exact place it is written. */
export interface TomlString {
  from: string;    // the value
  start: number;   // offset of `prefix` in the file
  len: number;     // length of prefix + value + suffix
  prefix: string;  // everything up to the value: `version = "`
  suffix: string;  // the closing quote
}

/** The string `key` of `[table]` (written with or without the brackets), or null when
 *  it is absent or not a plain one-line string. */
export function findTomlString(raw: string, table: string, key: string): TomlString | null {
  const name = table.replace(/^\[(?!\[)|(?<!\])\]$/g, "");
  const re = new RegExp(`^([ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=[ \\t]*(["']))([^"'\\n]+)(\\2)`);
  for (const s of tomlStatements(raw)) {
    const m = s.table === name ? s.text.match(re) : null;
    if (m) return { from: m[3], start: s.start, len: m[0].length, prefix: m[1], suffix: m[4] };
  }
  return null;
}
