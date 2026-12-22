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
