// What a Codex session is told on top of DevLog's normal session context.
//
// The live trial (2026-12-26) showed why it is needed: Codex emitted -(ask:open)
// at the START of its reply, got the answer only when the reply ended, and spent
// a minute digging through the disk for the text of a task it already knew the
// number of. So it gets the open list up front, and is told when asks answer.

import { clipUnits } from "./text-clip";

export interface CodexOpenItem { num: number; tag: string; content: string; upcoming?: boolean }

const MAX_ITEMS = 20;
const MAX_CHARS = 300;

/** The addendum for SessionStart. Deferred items are only counted. `null` = the list
 *  did not arrive, which is not the same as having nothing open. */
export function codexSessionNote(list: CodexOpenItem[] | null, skillDir: string, ar: boolean): string {
  const items = list ?? [];
  const active = items.filter(i => !i.upcoming);
  const later = items.length - active.length;
  const lines = active.slice(0, MAX_ITEMS).map(i => {
    const text = i.content.replace(/\s+/g, " ").trim();
    return `- #${i.num} [${i.tag}] ${text.length > MAX_CHARS ? `${clipUnits(text, MAX_CHARS)}…` : text}`;
  });
  const rest = active.length - lines.length;
  if (rest > 0) lines.push(ar ? `- …و${rest} أخرى` : `- …and ${rest} more`);
  if (list && !active.length) lines.push(ar ? "لا شيء." : "None.");
  if (later) lines.push(ar ? `(و${later} مؤجلة)` : `(plus ${later} deferred)`);
  const open = list
    ? `${ar ? "العناصر المفتوحة الآن بنصوصها (لا تطلب `-(ask:open)` لمعرفتها):" : "Open items right now, in full (no need for `-(ask:open)`):"}\n${lines.join("\n")}`
    : ar ? "تعذّرت قراءة قائمة العناصر المفتوحة الآن، فلا تعتبرها فارغة. اطلبها بـ`-(ask:open)` إن احتجتها."
      : "The list of open items could not be read right now; do not take it for empty. Ask with `-(ask:open)` if you need it.";
  return ar
    ? `<devlog-codex>
${open}

أوامر \`-(ask:…)\` تُجاب بعد أن ينتهي ردك، لا أثناءه. إن احتجت الجواب قبل العمل فاكتب الأمر وأنهِ ردك فورًا، وسيصلك الجواب لتكمل. لا تكتبها ثم تتابع العمل، ولا تبحث عن بيانات DevLog في القرص.
التاقات في آخر الرد فقط. الصياغة الدقيقة عند الحاجة: ${skillDir}
</devlog-codex>`
    : `<devlog-codex>
${open}

\`-(ask:…)\` commands are answered AFTER your reply ends, not during it. If you need the answer before working, write the command and end the reply at once; the answer arrives and you continue. Never write one and keep working, and never search the disk for DevLog's data.
Tags go at the end of the reply only. Exact syntax when needed: ${skillDir}
</devlog-codex>`;
}

/** Append `note` to an /api/inject response without touching its other fields. */
export function appendContext(response: string, note: string): string {
  try {
    const o = JSON.parse(response);
    const h = o.hookSpecificOutput;
    if (!h) return response;
    h.additionalContext = [h.additionalContext, note].filter(Boolean).join("\n");
    return JSON.stringify(o);
  } catch { return response; }
}

/** Both roots in Codex's plugin cache, the daemon's version OLDER than ours = left
 *  behind by an update. "Different" is not enough: a session still open on the old
 *  version would then take the port back from the new one. A daemon started by Claude Code or from a checkout is
 *  never Codex's to replace. */
export function isStaleCodexDaemon(selfRoot: string, daemonRoot: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const self = norm(selfRoot), other = norm(daemonRoot);
  const inCache = (p: string) => p.includes("/.codex/plugins/cache/");
  const version = (p: string) => p.match(/\/(\d+\.\d+\.\d+)$/)?.[1];
  const mine = version(self), theirs = version(other);
  return inCache(self) && inCache(other) && !!mine && !!theirs && Bun.semver.order(mine, theirs) > 0;
}
