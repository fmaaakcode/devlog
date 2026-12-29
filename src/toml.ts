// Bun's own TOML parser behind one guard: a manifest is judged and scanned while
// someone is typing in it, so text that is not valid TOML yet answers null and the
// caller falls back to reading lines.

export type TomlTable = Record<string, unknown>;

export function parseToml(text: string): TomlTable | null {
  try { return Bun.TOML.parse(text) as TomlTable; } catch { return null; }
}

/** `v` when it is a table, else an empty one. */
export const tomlTable = (v: unknown): TomlTable => (v && typeof v === "object" && !Array.isArray(v) ? v as TomlTable : {});
