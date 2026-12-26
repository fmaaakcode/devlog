// Codex edits files with ONE tool, `apply_patch`, whose input is a patch covering
// any number of files. DevLog's event log and write gates understand Claude Code's
// Write / Edit calls, one file each — so the patch is rewritten as those calls:
//   *** Add File      → Write (path + whole content)
//   *** Update File   → one Edit per hunk (`*** Move to:` = the new path)
//   *** Delete File   → the `rm` a Claude session would have run
// Pure: paths come out absolute against `cwd`, nothing is read from disk.

import { isAbsolute, resolve } from "node:path";

export interface ToolCall { tool_name: "Write" | "Edit" | "Bash"; tool_input: Record<string, string> }

const HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;

export function patchToToolCalls(patch: string, cwd: string): ToolCall[] {
  const out: ToolCall[] = [];
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  let kind = "", path = "";
  let added: string[] = [], before: string[] = [], after: string[] = [];

  const endHunk = () => {
    // Context alone changes nothing.
    if (kind === "Update" && before.join("\n") !== after.join("\n"))
      out.push({ tool_name: "Edit", tool_input: { file_path: path, old_string: before.join("\n"), new_string: after.join("\n") } });
    before = []; after = [];
  };
  const endFile = () => {
    endHunk();
    if (kind === "Add") out.push({ tool_name: "Write", tool_input: { file_path: path, content: `${added.join("\n")}\n` } });
    if (kind === "Delete") out.push({ tool_name: "Bash", tool_input: { command: `rm "${path.replace(/\\/g, "/")}"`, description: "apply_patch: Delete File" } });
    kind = ""; added = [];
  };

  for (const line of patch.split(/\r?\n/)) {
    const h = line.match(HEADER);
    if (h) { endFile(); kind = h[1] ?? ""; path = abs((h[2] ?? "").trim()); continue; }
    if (line.startsWith("*** Move to: ")) { path = abs(line.slice(13).trim()); continue; }
    if (line.startsWith("*** End Patch")) break;
    if (line.startsWith("*** ")) continue;                       // Begin Patch, End of File
    if (kind === "Add") { if (line.startsWith("+")) added.push(line.slice(1)); continue; }
    if (kind !== "Update") continue;
    if (line.startsWith("@@")) endHunk();
    else if (line.startsWith("+")) after.push(line.slice(1));
    else if (line.startsWith("-")) before.push(line.slice(1));
    else { before.push(line.slice(1)); after.push(line.slice(1)); }
  }
  endFile();
  return out;
}

/** A Codex tool payload as the Claude-style calls DevLog understands. */
export function toToolCalls(payload: Record<string, unknown>): ToolCall[] {
  const input = (payload.tool_input || {}) as Record<string, unknown>;
  const command = typeof input.command === "string" ? input.command : "";
  if (!command) return [];
  if (payload.tool_name === "Bash") return [{ tool_name: "Bash", tool_input: { command } }];
  return payload.tool_name === "apply_patch" ? patchToToolCalls(command, String(payload.cwd || "")) : [];
}
