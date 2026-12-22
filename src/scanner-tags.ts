// Which stored tags did the background library scanner write? They are news ABOUT
// a project, not work ON it: counting them as activity put projects untouched for
// half a year under «نشطة», and counted a vulnerability that merely went away as
// finished work.

import type { TagEntry } from "./types";

// The two texts runVulnScan (vuln-scan.ts) writes: `name@version — …` for a
// vulnerability and its closure, `name — updated to …` for a seen upgrade.
const CLAIM = /^@?[^\s@]+@\S+ — /;
const UPGRADE = / — (?:updated to|تم التحديث الى) /;

/** Judged by shape, because the log never recorded an author for these. A tag
 *  from a session carries a model, a session context or files; one the user
 *  adds from the dashboard has none either, but not this wording. */
export function isScannerTag(t: TagEntry): boolean {
  if (t.tag === "outdated" || t.secKey) return true;
  if (t.session_id || t.model || t.context || t.files?.length) return false;
  if (t.tag === "security" || t.tag === "security fix") return CLAIM.test(t.content);
  return t.tag === "update" && UPGRADE.test(t.content);
}
