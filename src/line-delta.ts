// How many lines an edit event added and removed — one answer for every surface
// that shows it (the changes list, ask:recent, the session summary, retention).
// Each had its own count: one read a missing counter as zero, the others counted
// the unchanged lines an edit quotes around its change as added AND removed.

import type { EventEntry } from "./types";

/** Lines of a text; the newline that ends the last one starts no other. */
const linesOf = (s: string | undefined): string[] => (s ? s.replace(/\r?\n$/, "").split(/\r?\n/) : []);

/** Stored counters win: retention strips the texts and keeps the numbers (#1056). */
export function lineDelta(e: Pick<EventEntry, "type" | "tool" | "content" | "old_string" | "new_string" | "lines_added" | "lines_removed">): { added: number; removed: number } {
  const isCreate = e.type === "create" || e.tool === "Create";
  const before = isCreate ? [] : linesOf(e.old_string);
  const after = linesOf(isCreate ? e.content : e.new_string || e.content);
  let head = 0, tail = 0;
  const shared = Math.min(before.length, after.length);
  while (head < shared && before[head] === after[head]) head++;
  while (tail < shared - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { added: e.lines_added ?? after.length - head - tail, removed: e.lines_removed ?? before.length - head - tail };
}
