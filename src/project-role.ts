// What a tracked folder IS: an ordinary software project (the default, stored as
// nothing at all) or a SPECIALIST — a folder whose session does one job for other
// projects (uploads to GitHub, runs the router, watches a server). The role only
// changes what DevLog SAYS to that session (primer.ts) and how the dashboard
// labels it; capture, numbering and closure are identical.
//
// The user decides, never the scanner: a folder without code may just as well be
// a project that has not started yet, so there is no detection here on purpose.
// Set from a session with `-(role) specialist: <what it does>` or from the
// project page; both write this one field, and `-(role) project` removes it.

import { currentLang } from "./i18n";
import { specialistDuty } from "./primer";
import type { DevLogData, ProjectProfile, ProjectRole } from "./types";

const DESC_MAX = 120;
const SPECIALIST = /^(?:specialist|مختص)(?![\p{L}\p{N}])\s*[:：—–-]?\s*/iu;
const PROJECT = /^(?:project|مشروع)\s*$/iu;

/** `-(role)` content → the role to store, `null` for an ordinary project, or
 *  "invalid" when it names neither (nothing is guessed from a typo). */
export function parseRole(content: string): ProjectRole | null | "invalid" {
  const c = (content || "").trim();
  if (PROJECT.test(c)) return null;
  const m = c.match(SPECIALIST);
  if (!m) return "invalid";
  const desc = c.slice(m[0].length).replace(/\s+/g, " ").trim().slice(0, DESC_MAX);
  return { kind: "specialist", ...(desc ? { desc } : {}) };
}

/** Store (or clear) the role. False when the project is not registered. */
export function setRole(data: DevLogData, project: string, role: ProjectRole | null): boolean {
  const p = data.projects[project];
  if (!p) return false;
  if (role) p.role = role;
  else delete p.role;
  return true;
}

export const isSpecialist = (p: Pick<ProjectProfile, "role"> | undefined): boolean => p?.role?.kind === "specialist";

/** The confirmation a session gets: what it is now, and what that asks of it.
 *  Without it a session told «you are a specialist» went digging through DevLog's
 *  own data files to find out whether that was true. */
export function roleNotice(role: ProjectRole | undefined): string {
  const ar = currentLang() === "ar";
  if (!role) {
    return ar ? "✓ هذا المجلد الآن مشروع عادي: الإصدارات وقدرات العميل والمكتبات تنطبق عليه من جديد."
      : "✓ This folder is now an ordinary project: releases, client features and libraries apply to it again.";
  }
  const head = ar ? `✓ سُجّل هذا المجلد مختصًا${role.desc ? `: ${role.desc}` : ""}. يسري من الآن، ولا حاجة للتحقق.`
    : `✓ This folder is registered as a specialist${role.desc ? `: ${role.desc}` : ""}. In effect now; nothing to verify.`;
  return `${head}\n${specialistDuty(ar)}`;
}

// Changed from the dashboard while sessions are open: each hears it with its next
// prompt. In memory: a session that starts later reads the role in its primer.
const changedAt = new Map<string, number>();
export function announceRole(project: string, now = Date.now()): void { changedAt.set(project, now); }
/** The notice for a session last spoken to at `since`; "" when it already knows. */
export function roleNews(data: DevLogData, project: string, since: number): string {
  return since && (changedAt.get(project) || 0) > since ? roleNotice(data.projects[project]?.role) : "";
}
