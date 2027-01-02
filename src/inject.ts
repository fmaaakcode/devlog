// Everything DevLog says TO Claude. buildContext() renders the text block that
// `/api/inject` returns to the hooks: the SessionStart project card (identity,
// standards, recent work, open items, last release), the conditional
// UserPromptSubmit reminders, and the PreToolUse per-file story. If Claude
// "knows" something at the start of a session, it was assembled here.
//
// Two rules shape the whole file. (1) Cost: SessionStart runs on every session,
// so each section is gated — by the effective injection config (global defaults
// < project overrides, see getEffectiveConfig) and by "is there anything worth
// saying?". A section with nothing to report must render nothing, not an empty
// heading. (2) Language: the output is read by Claude AND shown to the user,
// and it steers the language Claude replies in — hence the L(en, ar) helper and
// the English default with DEVLOG_LANG=ar opt-in.
//
// Pure: no I/O, no globals. The caller (server.ts doInject) loads the data,
// applies the once-per-session/once-per-file gating, and logs the injection.

import { clip } from "./clip";
import { verdictOf } from "./lib-verdict";
import type { DevLogData, InjectionConfig, ProjectProfile, TagEntry, InjectionEntry } from "./types";
import { blankCode } from "./code-blank";
import { roleNews } from "./project-role";
import { specialistDuty } from "./primer";
import { takeReleaseAnnouncement } from "./release-autocheck";
import {
  DEFAULT_INJECTION_CONFIG, CLOSURE_TAGS,
  openTodos, openBugs, openSecurity, openPlanSteps, openOutdatedLibs, type OpenPlanStep, type OutdatedLib, DATA_DIR,
} from "./data";
import { currentLang } from "./i18n";
import { incidentLine, openIncidents } from "./store-incidents";
import { formatFileStoryContext } from "./file-story";
import { closedItems } from "./closed-items";
import { similarClosedBugs, type SimilarBug } from "./recall";
import { inboxCounts } from "./inbox";
import { errandText, standingLines, standingNews } from "./standing-orders";
export { markCarried } from "./standing-orders";
import { isSpecialist } from "./project-role";
import { toolchainNewsLine } from "./toolchain-news";

const MAX_BUILT = 5;

// The injected SessionStart/UserPromptSubmit context is read by Claude AND shown
// to the user (verbose/transcript mode + the dashboard's Injection Preview), and
// its language nudges the language Claude replies/tags in. So it follows the same
// English-default policy as the enforcement messages. L(en, ar) picks the variant
// from DEVLOG_LANG. The "write content in the user's language" primer line keeps a
// DEVLOG_LANG=ar user getting Arabic tags even with an English-injected context.
const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);

export function getEffectiveConfig(data: DevLogData, project: string): InjectionConfig {
  const override = data.projectInjectionConfigs?.[project] || {};
  return { ...DEFAULT_INJECTION_CONFIG, ...data.injectionConfig, ...override };
}

export function isDynamicTypeEnabled(config: InjectionConfig, type: string): boolean {
  if (type === "SessionStart") return config.sessionStart;
  if (type === "UserPromptSubmit") return config.userPromptSubmit;
  if (type === "PreToolUse") return config.preToolUseRead;
  return false;
}

function safe(s: string): string {
  return s.replace(/</g, "‹").replace(/>/g, "›");
}

// Newest `#N`s named per open-items line (#1193); `#1234, ` is 7 chars, so the
// line stays under the 300-char budget with room for the «(+N more)» tail.
const MAX_OPEN_PER_LINE = 30;

// Per-line caps for the free-text sections (#808). The block is rebuilt from
// live tags every session, so its size tracks how verbosely tags happen to be
// written — and that drifted hard: the median `built` line went 68 → 260 chars
// across this project's history and was still climbing, while one release line
// reached 1424. Two thirds of the block was a single section.
//
// Only the RENDERING is clipped. The full text stays in the store, the
// dashboard, the exports and `?open` — one command away. These sections exist
// to say "here is what happened recently", which a headline does; the tail
// (test counts, function names, how it was proven) is detail the reader can
// pull when it matters.
const MAX_BUILT_LINE = 120;
const MAX_RELEASE_LINE = 240;   // ~the recent median (239); kills the 1424 outlier
const MAX_REJECTION_LINE = 120;
export const MAX_REJECTIONS_SHOWN = 3;

/** Ids of the rejections a SessionStart build for `project` lists — the newest
 *  MAX_REJECTIONS_SHOWN, and NONE when the summary is off (the block is not
 *  built there). doInject clears exactly these after the injection (F-3.64 /
 *  F-4.6): clearing the whole project used to drop the fourth-and-older
 *  unseen, and drop them even when nothing was shown. */
export function shownRejectionIds(data: DevLogData, project: string): string[] {
  if (!getEffectiveConfig(data, project).sessionStart) return [];
  return (data.rejections || []).filter(r => r.project === project).slice(-MAX_REJECTIONS_SHOWN).map(r => r.id);
}
const MAX_DESC_LINE = 200;     // a one-line project identity, not a paragraph

/** The inbox in ONE line (inbox.ts): a count and who sent it, never the text —
 *  the user's condition for the feature was that it must not pull the session
 *  off its own work. Empty when nothing waits. */
export function inboxLine(data: DevLogData, project: string, since = 0): string {
  const c = inboxCounts(data, project, since);
  const bits = [
    c.reports ? L(`${c.reports} report(s) awaiting an answer`, `${c.reports} بلاغ ينتظر ردًا`) : "",
    c.news ? L(`${c.news} news`, `${c.news} خبر`) : "",
  ].filter(Boolean).join(L(" and ", " و"));
  const from = c.senders.slice(0, 3).map(s => safe(clipLine(s, 30))).join(L(", ", "، ")) + (c.senders.length > 3 ? "…" : "");
  const parts = [
    bits ? L(`${bits} from ${from}`, `${bits} من ${from}`) : "",
    c.answers ? L(`${c.answers} new answer(s) to reports you sent`, `${c.answers} رد جديد على بلاغاتك`) : "",
  ].filter(Boolean).join(" · ");
  return parts && L(`✉ Inbox: ${parts}. Mention it; open with \`-(ask:inbox)\` only when the user asks.`,
    `✉ الوارد: ${parts}. اذكره للمستخدم، ولا تفتحه بـ\`-(ask:inbox)\` إلا إذا طلب.`);
}

/** Truncate at a word boundary, falling back to a hard cut when a single token
 *  runs past the limit (a long path, a stack frame). */
export function clipLine(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

// A "N days ago" suffix for outdated-library lines, in the active language.
function ageAgo(days: number): string {
  return L(`(${days}d ago)`, `(منذ ${days} يوم)`);
}

// One outdated-library line: the target is the newest matured release, the age
// is how long the FIRST newer release has been out, plus how many were missed.
function outdatedLine(l: OutdatedLib): string {
  const cur = l.current ? `${safe(l.current)} ` : "";
  const n = l.behind && l.behind > 1 ? L(` — ${l.behind} releases behind`, ` — متأخر ${l.behind} إصدارات`) : "";
  return `- ${safe(l.name)} ${cur}→ ${safe(l.latest)} ${ageAgo(l.daysBehind)}${n}`;
}

// Compact list of #N references grouped by category. Replaces the verbose
// "list every item with full text" approach — terse summaries fit the
// SessionStart and UserPromptSubmit budgets. «قادمة» items are NOT part of
// "Open now" (they're deferred by design); they get one awareness line at the
// end, gated by the `upcomingItems` toggle.
function formatOpenSummary(data: DevLogData, project: string, showUpcoming: boolean): string[] {
  const tags = data.tags.filter(t => t.project === project);
  const todos = openTodos(tags).filter(t => !t.upcoming);
  const bugs = openBugs(tags).filter(t => !t.upcoming);
  const security = openSecurity(tags);
  const allSteps = openPlanSteps(data, project, { numberedOnly: true });
  const planSteps = allSteps.filter(s => !s.planUpcoming)
    .map(s => ({ num: s.num as number, planTitle: s.planTitle }));
  const upcoming = [
    ...[...openTodos(tags), ...openBugs(tags)].filter(t => t.upcoming),
    ...allSteps.filter(s => s.planUpcoming),
  ];

  const total = todos.length + bugs.length + security.length + planSteps.length;
  if (total === 0 && !(showUpcoming && upcoming.length)) return [];

  // Per-line cap (#1193): the size guard pins «no line over 300» against a
  // 20-item fixture, but this join had no bound of its own — the live store's
  // 174 open bugs rendered a ~1200-char line under a green test. The heading
  // keeps the true total; the line names the newest MAX_OPEN_PER_LINE.
  const fmt = (items: TagEntry[]) => {
    const shown = items.slice(-MAX_OPEN_PER_LINE);
    const line = shown.map(t => typeof t.num === "number" ? `#${t.num}` : safe(clip(t.content, 30))).join(", ");
    const more = items.length - shown.length;
    return more > 0 ? `${line}${L(` (+${more} more)`, ` (+${more} أخرى)`)}` : line;
  };

  const out: string[] = [];
  if (total > 0) {
    out.push(L(`## Open now (${total})`, `## المفتوح حالياً (${total})`));
    if (todos.length)    out.push(`todos: ${fmt(todos)}`);
    if (bugs.length)     out.push(`bugs: ${fmt(bugs)}`);
    if (security.length) out.push(`security: ${fmt(security)}`);
    if (planSteps.length) {
      const byPlan: Record<string, number[]> = {};
      for (const s of planSteps) { byPlan[s.planTitle] ||= []; byPlan[s.planTitle].push(s.num); }
      for (const [title, nums] of Object.entries(byPlan)) {
        // The next steps come first in a plan, so its line keeps the head.
        const more = nums.length - MAX_OPEN_PER_LINE;
        out.push(`plan "${safe(title)}": ${nums.slice(0, MAX_OPEN_PER_LINE).map(n => `#${n}`).join(", ")}${more > 0 ? L(` (+${more} more)`, ` (+${more} أخرى)`) : ""}`);
      }
    }
  }
  if (showUpcoming && upcoming.length) {
    const all = upcoming.map(u => typeof u.num === "number" ? `#${u.num}` : "").filter(Boolean);
    const more = all.length - MAX_OPEN_PER_LINE;
    const nums = all.slice(-MAX_OPEN_PER_LINE).join(", ") + (more > 0 ? L(` (+${more} more)`, ` (+${more} أخرى)`) : "");
    out.push(L(
      `upcoming (deferred, blocks nothing): ${nums} — pick one up with \`-(todo) #N\`.`,
      `قادمة (مؤجلة، لا توقف شيئًا): ${nums} — تبنَّ واحدة بـ\`-(todo) #N\`.`));
  }
  if (total > 0) {
    out.push(L(
      "> Rule: close with `#N` only. Copying the text breaks the match on a single differing byte.",
      "> القاعدة: أَغلِق بـ`#N` فقط. نسخ النص يَكسر الإغلاق ببايت واحد مختلف."));
  }
  return out;
}

// Detailed list (full text + #N + opened-at date) — used when the user
// explicitly types "?open" in their prompt. Costs more tokens but recovers
// full context. «قادمة» items ride their own section at the end.
function formatOpenDetailed(data: DevLogData, project: string): string[] {
  const tags = data.tags.filter(t => t.project === project);
  const todos = openTodos(tags).filter(t => !t.upcoming);
  const bugs = openBugs(tags).filter(t => !t.upcoming);
  const security = openSecurity(tags);
  const upcomingTags = [...openTodos(tags), ...openBugs(tags)].filter(t => t.upcoming);
  const numPrefix = (t: TagEntry) => typeof t.num === "number" ? `#${t.num} — ` : "";
  // "when was this added?" — every detailed line carries its opening date+time.
  const since = (iso?: string) => iso ? ` [${iso.slice(0, 16).replace("T", " ")}]` : "";

  const parts: string[] = [];
  if (todos.length) {
    parts.push(L(`## Remaining todos (${todos.length})`, `## مهام باقية (${todos.length})`));
    for (const t of todos) parts.push(`- ${numPrefix(t)}${safe(t.content)}${since(t.timestamp)}`);
  }
  if (bugs.length) {
    parts.push(L(`## Open bugs (${bugs.length})`, `## أخطاء مفتوحة (${bugs.length})`));
    for (const t of bugs) parts.push(`- ${numPrefix(t)}${safe(t.content)}${since(t.timestamp)}`);
  }
  if (security.length) {
    parts.push(L(`## Open security (${security.length})`, `## ثغرات مفتوحة (${security.length})`));
    for (const t of security) parts.push(`- ${numPrefix(t)}${safe(t.content)}${since(t.timestamp)}`);
  }
  const upcomingSteps: OpenPlanStep[] = [];
  const stepsByPlan = new Map<string, OpenPlanStep[]>();
  for (const s of openPlanSteps(data, project, { numberedOnly: true })) {
    if (s.planUpcoming) { upcomingSteps.push(s); continue; }
    const arr = stepsByPlan.get(s.planTitle) || [];
    arr.push(s);
    stepsByPlan.set(s.planTitle, arr);
  }
  for (const [title, open] of stepsByPlan) {
    parts.push(L(`## Plan "${safe(title)}" (${open.length} open)`, `## خطة "${safe(title)}" (${open.length} مفتوحة)`));
    for (const s of open) parts.push(`- #${s.num} — ${safe(s.text)}${since(s.openedAt)}`);
  }
  if (upcomingTags.length || upcomingSteps.length) {
    const n = upcomingTags.length + upcomingSteps.length;
    parts.push(L(
      `## Upcoming (${n}) — deferred, blocks nothing; promote with \`-(todo) #N\``,
      `## قادمة (${n}) — مؤجلة لا توقف شيئًا؛ رقِّها بـ\`-(todo) #N\``));
    for (const t of upcomingTags) parts.push(`- ${numPrefix(t)}${safe(t.content)}${since(t.timestamp)}`);
    for (const s of upcomingSteps) parts.push(`- #${s.num} — ${safe(s.text)} (${safe(s.planTitle)})${since(s.openedAt)}`);
  }
  // Outdated libraries — only those whose newer version is >1 week old. These
  // have no `#N` (the vuln scan owns them), so they're shown for awareness; a
  // `-(update)` tag closes them once you bump.
  const profile = data.projects[project];
  const outdated = profile ? openOutdatedLibs(profile) : [];
  if (outdated.length) {
    parts.push(L(
      `## Outdated libraries (${outdated.length}) — a newer version has been out for over a week`,
      `## مكتبات منتهية (${outdated.length}) — إصدار أحدث متاح منذ أكثر من أسبوع`));
    for (const l of outdated) parts.push(outdatedLine(l));
  }
  return parts;
}

// The outdated-libraries section (oldest first), so Claude sees what is behind
// at SessionStart without the user having to type ?open. Empty when the toggle
// is off or no library qualifies. Shared by the full SessionStart context and
// the standalone outdated-only injection — the latter keeps this awareness even
// when the full summary is off.
//
// Capped like every other list here (`MAX_BUILT`, rejections' last 3): it used
// to print EVERY qualifying library, the one section whose size grew without
// bound — a dependency-heavy project could outweigh the rest of the block on
// its own. The heading still carries the true total, and `?open` lists them all.
const MAX_OUTDATED = 10;
function outdatedSection(profile: ProjectProfile, config: InjectionConfig): string[] {
  if (!config.outdatedLibs) return [];
  const outdated = openOutdatedLibs(profile);
  if (!outdated.length) return [];
  const out: string[] = [];
  out.push(L(
    `## Outdated libraries (${outdated.length}) — a newer version out for >a week`,
    `## مكتبات منتهية (${outdated.length}) — إصدار أحدث متاح منذ ›أسبوع`));
  for (const l of outdated.slice(0, MAX_OUTDATED)) out.push(outdatedLine(l));
  const rest = outdated.length - MAX_OUTDATED;
  if (rest > 0) out.push(L(`- …and ${rest} more — \`?open\` lists them all.`,
                          `- …و${rest} أخرى — \`?open\` يسردها كلها.`));
  return out;
}

/**
 * Cap the injections log at `cap` rows, evicting oldest-first but sparing each
 * (project, session)'s newest NON-story row (#1051). The cap is global across
 * projects and sessions, and that newest row is the session's alert watermark
 * (lastInjectionTime): a busy sibling session pushing 100 file stories used to
 * evict it, `since` fell to 0, and security/recall/closure reminders stayed
 * silent for the rest of the session. The cap itself stays hard — only the
 * eviction ORDER changed — so watermarks of long-gone sessions still age out.
 *
 * Mail wakes go last of all: the hourly cap counts them and a project's newest one
 * marks what its silent sessions were already told. Evicted by another project's
 * sessions, the cap started over and an old message woke the user again.
 */
export const WAKE_TYPE = "MailWake";
export const WAKE_WINDOW_MS = 3_600_000;
export function trimInjectionsLog(log: InjectionEntry[], cap: number): InjectionEntry[] {
  if (log.length <= cap) return log;
  const keep = new Set<string>(), wakes = new Set<string>();
  const seen = new Set<string>();
  const recent = Date.now() - WAKE_WINDOW_MS;
  for (let i = log.length - 1; i >= 0; i--) {
    const inj = log[i];
    if (inj.type === WAKE_TYPE) {
      if (!seen.has(`wake ${inj.project}`) || Date.parse(inj.timestamp) > recent) { wakes.add(inj.id); keep.add(inj.id); }
      seen.add(`wake ${inj.project}`);
    }
    if (inj.type === "PreToolUse") continue;
    const k = `${inj.project} ${inj.session_id ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k); keep.add(inj.id);
  }
  const gone = new Set(log.filter(i => !keep.has(i.id)).slice(0, log.length - cap).map(i => i.id));
  let over = log.length - gone.size - cap;
  const out = log.filter(i => !gone.has(i.id) && (wakes.has(i.id) || over-- <= 0));
  return out.length > cap ? out.slice(-cap) : out;
}

/**
 * Returns ISO timestamp of the most recent injection for this session, or 0
 * if there has been none. Used to gate UserPromptSubmit injection on
 * "did anything happen since last time?".
 */
export function lastInjectionTime(data: DevLogData, project: string, sessionId: string | undefined): number {
  if (!sessionId) return 0;
  let max = 0;
  for (const inj of data.injections) {
    if (inj.project !== project) continue;
    if (inj.session_id !== sessionId) continue;
    // A PreToolUse file story carries NO alerts (buildContext short-circuits to
    // the story), so it must not advance the watermark (#1050): a security tag
    // opened between two Reads was stamped "already delivered" by the second
    // Read and the UserPromptSubmit reminder never showed it.
    if (inj.type === "PreToolUse") continue;
    const t = +new Date(inj.timestamp);
    if (t > max) max = t;
  }
  return max;
}

/**
 * Did Claude emit a closure (done/dropped/bug fix/security fix) for this
 * project after the given timestamp? Drives the "remind about siblings"
 * behavior on UserPromptSubmit.
 */
function hasClosureSince(data: DevLogData, project: string, since: number): TagEntry[] {
  if (!since) return [];
  return data.tags.filter(t =>
    t.project === project &&
    CLOSURE_TAGS.has(t.tag) &&
    +new Date(t.timestamp) > since
  );
}

/**
 * Vuln-scan security tags that appeared AFTER this session's last injection —
 * the in-session delivery gap found live 2026-07-13 (project LA): the scan
 * opened a security tag within minutes of `bun add astro@5.12`, but the
 * UserPromptSubmit reminder only fired on closures/builds, so Claude kept
 * building on the vulnerable base and only the NEXT SessionStart would have
 * told it. Scanner tags only — content `name@version — …` matched against the
 * profile's vulnResults; a manual `-(security)` was written by Claude itself,
 * it already knows. Gated to what genuinely must interrupt: `danger` status
 * (malware / no complete fix) or high/critical severity — lower ones keep
 * their existing surfaces (dashboard + SessionStart summary). Watermarked by
 * lastInjectionTime so each tag is delivered once; a session with no
 * injection log has no baseline and stays silent (SessionStart already
 * carried the open list).
 */
export function newSecurityAlerts(data: DevLogData, project: string, sessionId: string | undefined): TagEntry[] {
  const since = lastInjectionTime(data, project, sessionId);
  if (!since) return [];
  const vulnResults = data.projects[project]?.vulnResults;
  if (!vulnResults) return [];
  return openSecurity(data.tags.filter(t => t.project === project)).filter(t => {
    if (+new Date(t.timestamp) <= since) return false;
    // "name@version — msg" → name is everything before the descriptor's LAST
    // `@` (scoped npm names carry a leading one: `@astrojs/check@0.9.4`).
    const desc = t.content.split(" — ")[0];
    const at = desc.lastIndexOf("@");
    if (at <= 0) return false;
    const vr = verdictOf(vulnResults, desc.slice(0, at), t.secKey?.split(":")[0]);
    if (!vr) return false;
    return vr.status === "danger" || vr.severity === "high" || vr.severity === "critical";
  });
}

/** Messages that reached an ALREADY OPEN session: the SessionStart line is long
 *  gone, so without this the user had to ask «did it arrive?». Same watermark as
 *  the alerts above — said once, and silent for a session with no baseline. */
export function newMailLine(data: DevLogData, project: string, sessionId: string | undefined): string {
  if (getEffectiveConfig(data, project).mailAlert === "off") return "";
  const own = sessionBaseline(data, project, sessionId);
  return own ? inboxLine(data, project, own) : "";
}

/** Since when a session can have missed something: its last injection, or — when
 *  every summary is off and nothing was ever injected — its first event. Without
 *  the second, such a session was never told of its mail at all. */
export function sessionBaseline(data: DevLogData, project: string, sessionId: string | undefined): number {
  if (!sessionId) return 0;
  const first = () => data.events.find(e => e.project === project && e.session_id === sessionId);
  return lastInjectionTime(data, project, sessionId) || Date.parse(first()?.timestamp || "") || 0;
}

/** What a session is told at its start even with the summary off: a specialist's
 *  duties and waiting mail. (With another start block on, the primer that rides
 *  along carries the duties.) */
export function startNotices(data: DevLogData, project: string): string[] {
  const c = getEffectiveConfig(data, project);
  const duty = isSpecialist(data.projects[project]) && !c.outdatedLibs && !c.describeNudge ? specialistDuty(currentLang() === "ar") : "";
  return [duty, c.mailAlert === "off" ? "" : inboxLine(data, project), ...standingLines(data, project), errandText(data, project)].filter(Boolean);
}

/** What an already open session is told with its next prompt whatever the reminder
 *  toggle says: mail, and a role changed from the page. Each once. */
export function openSessionNotices(data: DevLogData, project: string, sessionId: string | undefined): string {
  const since = sessionBaseline(data, project, sessionId);
  return [newMailLine(data, project, sessionId), roleNews(data, project, since), standingNews(data, project, since), errandText(data, project)].filter(Boolean).join("\n");
}

/** A fresh bug paired with the historically closed bugs it resembles. */
export interface RecallHint { bug: TagEntry; similar: SimilarBug[] }

/**
 * Auto-recall (the log answered back, unprompted): `-(bug found)` tags that
 * appeared after this session's last injection, matched against historically
 * CLOSED bugs — when a fix for a similar problem already exists, its number,
 * date and files are offered BEFORE Claude re-derives it. Same watermark
 * discipline as newSecurityAlerts (delivered once, silent without a baseline);
 * unlike security it is advisory, so callers keep it behind the
 * `userPromptSubmit` toggle. The MIN_SHARED_TOKENS gate lives in recall.ts —
 * an unrelated bug produces no hint, not a weak one.
 */
export function newRecallHints(data: DevLogData, project: string, sessionId: string | undefined): RecallHint[] {
  const since = lastInjectionTime(data, project, sessionId);
  if (!since) return [];
  const fresh = openBugs(data.tags.filter(t => t.project === project))
    .filter(t => !t.upcoming && +new Date(t.timestamp) > since);
  if (!fresh.length) return [];
  const closed = closedItems(data, project);
  const out: RecallHint[] = [];
  for (const bug of fresh) {
    const similar = similarClosedBugs(bug.content, closed, 2);
    if (similar.length) out.push({ bug, similar });
  }
  return out;
}

// The "describe this project" nudges (short `desc` + long `about`). Pulled out
// so both buildContext paths — the full SessionStart context AND the standalone
// block emitted when the summary toggle is off — share one definition. Gated by
// `config.describeNudge` at the call sites, not here. Self-silencing: each line
// drops once its field is set; `about` waits for ≥3 builds so brand-new projects
// aren't nagged for the long writeup.
function describeNudgeLines(profile: ProjectProfile, projectTags: TagEntry[]): string[] {
  const out: string[] = [];
  if (!profile.description && projectTags.length > 0) {
    out.push(L(
      "> ⚠ This project has no description — emit `-(desc) ...`, one line summarizing its purpose.",
      "> ⚠ هذا المشروع بلا وصف — أصدر `-(desc) ...` بسطر واحد يلخّص غرضه."));
  }
  const builtCount = projectTags.filter(t => t.tag === "built").length;
  if (!profile.about && builtCount >= 3) {
    out.push(L(
      "> ⚠ This project has no `about` — emit `-(about) ...`, multi-line, explaining its structure and purpose.",
      "> ⚠ هذا المشروع بلا `about` — أصدر `-(about) ...` متعدّد الأسطر يشرح البنية والغرض."));
  }
  return out;
}

export function buildContext(
  data: DevLogData,
  project: string,
  type: string = "SessionStart",
  ctx: { sessionId?: string; userPrompt?: string; catalogNames?: string; filePath?: string; headless?: boolean } = {},
): string {
  const profile = data.projects[project];
  if (!profile) return "";

  // Position memory (#486): PreToolUse Read injects a compact "what happened
  // to THIS file?" story. File-scoped, unlike everything below — short-circuit.
  // Once-per-file-per-session gating lives in doInject (owner of the log).
  if (type === "PreToolUse") {
    return formatFileStoryContext(data, project, ctx.filePath || "");
  }

  // Manual recall: user typed `?open` as a command. Require it ALONE on a line
  // (after stripping code fences / inline code) so merely quoting or explaining
  // `?open` in a longer prompt doesn't false-fire the injection — the trigger a
  // bare `/\?open\b/` anywhere caused (plugin-review #6). Mirrors the standalone-
  // line + code-strip guard the assistant-side `-(ask:open)` already uses.
  const strippedPrompt = blankCode(ctx.userPrompt || "");
  const promptHasOpenCmd = type === "UserPromptSubmit" && /^[ \t]*\?open[ \t]*$/im.test(strippedPrompt);
  if (promptHasOpenCmd) {
    const detailed = formatOpenDetailed(data, project);
    const header = L(`## ${project} — everything open`, `## ${project} — كل المفتوح`);
    if (!detailed.length) {
      return [
        "<devlog-context>",
        header,
        L("✓ No open items (todos / bugs / security / plan steps).",
          "✓ لا يوجد عناصر مفتوحة (todos / bugs / security / خطوات خطط)."),
        "</devlog-context>",
      ].join("\n");
    }
    return ["<devlog-context>", header, ...detailed, "</devlog-context>"].join("\n");
  }

  // UserPromptSubmit: inject when *either* a closure happened since last
  // reminder (siblings reminder), OR ≥2 builds happened without closure
  // (built-without-done warning — catches the "Claude builds, forgets to
  // close #N" failure mode that closure-only triggering misses), OR the vuln
  // scan opened a high-severity security tag mid-session (its own trigger —
  // a fresh vuln must not wait for a closure to hitch a ride on, and it
  // bypasses the `userPromptSubmit` toggle: security is never deferrable).
  if (type === "UserPromptSubmit") {
    const config = getEffectiveConfig(data, project);
    const last = lastInjectionTime(data, project, ctx.sessionId);
    const closures = hasClosureSince(data, project, last);
    // No baseline (last === 0) → nothing is "since" (#1039), like the three
    // sibling checks. Comparing against 0 counted every `built` in the
    // project's history and reminded «⚠ 900 -(built) without a closure».
    const builtSince = last === 0 ? [] : data.tags.filter(t =>
      t.project === project && t.tag === "built" && +new Date(t.timestamp) > last,
    );
    const secAlerts = newSecurityAlerts(data, project, ctx.sessionId);
    // The reminder stays behind its toggle even when a security alert forced
    // this call past the doInject gate — the alert must not smuggle it in.
    const wantReminder = config.userPromptSubmit && (closures.length > 0 || builtSince.length >= 2);
    // Auto-recall is advisory (unlike security) — the toggle governs it too.
    const recallHints = config.userPromptSubmit ? newRecallHints(data, project, ctx.sessionId) : [];
    const mail = openSessionNotices(data, project, ctx.sessionId);
    // A release the daemon finished on the model's behalf (release-autocheck.ts):
    // said once, first, then never again. Read before the early exit — it is news
    // even when nothing else is (#1512).
    const released = takeReleaseAnnouncement(profile.path, currentLang() === "ar", ctx.sessionId);
    if (!wantReminder && secAlerts.length === 0 && recallHints.length === 0 && !mail && !released) return "";
    const parts: string[] = mail ? [mail] : [];
    if (secAlerts.length) {
      parts.push(L(
        `⚠ The security scan opened ${secAlerts.length} new high-severity item(s) — address them BEFORE building further:`,
        `⚠ الفحص الأمني فتح ${secAlerts.length} عنصرًا جديدًا عالي الخطورة — عالجه قبل مواصلة البناء:`));
      for (const t of secAlerts) {
        parts.push(`- ${typeof t.num === "number" ? `#${t.num} — ` : ""}${safe(t.content)}`);
      }
      parts.push(L(
        "> Upgrade to the fix version; the next scan closes the tag automatically.",
        "> رقِّ لإصدار الإصلاح؛ الفحص التالي يغلق التاق تلقائيًا."));
    }
    if (recallHints.length) {
      parts.push(L(
        "🧠 Recall — a similar problem was already solved in this project:",
        "🧠 ذاكرة — مشكلة شبيهة انحلّت سابقًا في هذا المشروع:"));
      for (const h of recallHints) {
        for (const s of h.similar) {
          const ref = typeof s.num === "number" ? `#${s.num} ` : "";
          const when = s.closedAt ? ` — ${L("closed", "أُغلقت")} ${s.closedAt.slice(0, 10)}` : "";
          const where = s.closerFiles?.length ? ` · ${s.closerFiles.join(", ")}` : "";
          const cause = s.cause ? ` — ${L("cause", "السبب")}: ${safe(s.cause)}` : "";
          parts.push(`- ${ref}${safe(s.text)}${cause}${when}${where}`);
        }
      }
      parts.push(L(
        "> Check the old fix (`-(ask:closed) #N`) before solving from scratch.",
        "> راجع الحل القديم (`-(ask:closed) #N`) قبل الحل من الصفر."));
    }
    if (wantReminder) {
      const summary = formatOpenSummary(data, project, config.upcomingItems);
      if (summary.length) {
        // Closures the Stop hook already confirmed to Claude («✓ أُغلق #N»)
        // are NOT news — re-announcing them made one closure surface three
        // times in the session viewer (tag → Stop confirm → this line). The
        // list of what is still open is the reminder's real value, so it
        // still rides; only the count line changes framing. Unconfirmed
        // closures (queue-drained batches, pre-`confirmed` history) keep
        // the original announcement — for them this IS the first report.
        const unconfirmed = closures.filter(t => !t.confirmed);
        parts.push(unconfirmed.length > 0
          ? L(`✓ ${unconfirmed.length} item(s) closed since the last reminder`,
              `✓ أُغلق ${unconfirmed.length} عنصر منذ آخر تذكير`)
          : closures.length > 0
          ? L("Still open after your last closure:", "الباقي مفتوحًا بعد إغلاقك الأخير:")
          : L(`⚠ ${builtSince.length} \`-(built)\` without any closure since the last reminder — check whether some close an open #N.`,
              `⚠ ${builtSince.length} \`-(built)\` بدون أيّ إغلاق منذ آخر تذكير — تحقَّق هل بعضها يُغلِق #N من المفتوح.`));
        parts.push(...summary);
      }
    }
    if (released) parts.unshift(safe(released));   // the detail quotes a check's output
    if (!parts.length) return "";
    return ["<devlog-context>", ...parts, "</devlog-context>"].join("\n");
  }

  // SessionStart (default): full project profile + compact open summary.
  // The outdated-libs block is an INDEPENDENT toggle: when the user disabled the
  // SessionStart summary but kept `outdatedLibs` on, inject ONLY that block (it
  // rides its own gate in doInject, separate from `sessionStart`).
  const config = getEffectiveConfig(data, project);
  const outSec = outdatedSection(profile, config);
  // Not for `claude -p`: its one answer belongs to whoever scripted it.
  const news = config.toolchainNews && !ctx.headless ? [toolchainNewsLine(project, profile, L)].filter(Boolean) : [];
  if (!config.sessionStart) {
    // Summary off, but the independent blocks still ride their own gates:
    // outdated-libs and the desc/about nudge. Emit a standalone envelope when
    // either has content so a project with the summary disabled can never stay
    // description-less forever.
    const standalone = [...startNotices(data, project), ...news, ...outSec];
    if (config.describeNudge) {
      standalone.push(...describeNudgeLines(profile, data.tags.filter(t => t.project === project)));
    }
    return standalone.length ? ["<devlog-context>", ...standalone, "</devlog-context>"].join("\n") : "";
  }

  const tags = data.tags.filter(t => t.project === project);
  const built = tags.filter(t => t.tag === "built").slice(-MAX_BUILT).reverse();
  const lastRelease = [...tags].reverse().find(t => t.tag === "release");

  const parts: string[] = [];
  parts.push("<devlog-context>");
  parts.push(L(
    "Automatic context from DevLog — don't repeat it in your reply, use it to understand the project only.",
    "سياق تلقائي من DevLog — لا تكرره في ردك، استخدمه لفهم المشروع فقط."));
  parts.push("");
  parts.push(L(`## Project: ${project}`, `## المشروع: ${project}`));
  if (isSpecialist(profile)) parts.push(L(`role: specialist${profile.role?.desc ? ` — ${safe(profile.role.desc)}` : ""}`, `الدور: مختص${profile.role?.desc ? ` — ${safe(profile.role.desc)}` : ""}`));
  const inbox = config.mailAlert === "off" ? "" : inboxLine(data, project);
  if (inbox) parts.push(inbox);
  parts.push(...standingLines(data, project), ...[errandText(data, project)].filter(Boolean), ...news);
  // `desc` is by contract a ONE-LINE identity; clip it like the rest so a
  // paragraph pasted into it can't quietly become the biggest line in the block.
  if (profile.description) parts.push(`desc: ${safe(clipLine(profile.description, MAX_DESC_LINE))}`);
  // Only the flag here — the text runs to 5000 chars. `-(ask:about)` serves it
  // with the scanner's facts and the drift checks (#1342) when it is needed.
  // Same in both languages and kept short: inject-size-budget's ceiling binds.
  if (profile.about) parts.push("about: yes → -(ask:about)");
  if (profile.lastScan) parts.push(L(`Last scan: ${profile.lastScan.slice(0, 10)}`, `آخر فحص: ${profile.lastScan.slice(0, 10)}`));

  // Nudge Claude to fill a missing description/about (see describeNudgeLines).
  // Gated by its own toggle so it can be silenced independently of the summary.
  if (config.describeNudge) parts.push(...describeNudgeLines(profile, tags));

  // Standards catalog — awareness only (names, not content). Standards are
  // SILENT by user decision (2026-09-26): a category that does not fit the open
  // project, pulled on Claude's own initiative, does more harm than good — so
  // the names are listed only so Claude knows what exists WHEN THE USER ASKS.
  if (ctx.catalogNames) {
    parts.push("");
    parts.push(L("## Available standards", "## معايير متاحة (Standards)"));
    parts.push(ctx.catalogNames);
    parts.push(L(
      "> Pull a category with `-(ask:rules) <category>` ONLY when the user asks for it — never on your own initiative. Add a rule with `-(rule:add)`, full list with `-(rules:list)`. Rules land in this project's layer; `global:` promotes one that fits every project.",
      "> اسحب التصنيف بـ `-(ask:rules) <التصنيف>` فقط حين يطلبه المستخدم — لا من تلقاء نفسك. أضِف قاعدة بـ `-(rule:add)`، القائمة الكاملة بـ `-(rules:list)`. القواعد تُكتب لهذا المشروع؛ `global:` يرفع ما ينفع الجميع."));
  }

  if (built.length) {
    parts.push("");
    parts.push(L(`## Recently built (${built.length})`, `## آخر ما اتبنى (${built.length})`));
    // Build a hint table: open plan steps tokenized for keyword overlap.
    const STOP = new Set([
      "the","a","an","of","to","in","on","at","for","and","or","with","by","is","are",
      "add","fix","update","refactor","remove","make","use","do","done","new","old",
      "from","into","this","that","then","when","also","be","have","has",
      "على","إلى","الى","عند","بعد","قبل","التي","الذي","هذا","هذه","كان","إذا","ثم","مع","بلا","إضافة","إصلاح","تحديث",
    ]);
    const tokenize = (s: string) => (s.toLowerCase().match(/\p{L}[\p{L}\p{N}_-]{2,}/gu) || []).filter(t => !STOP.has(t));
    const planStepIndex = openPlanSteps(data, project, { numberedOnly: true })
      .map(s => ({ num: s.num as number, tokens: new Set(tokenize(s.text)) }));
    for (const t of built) {
      const btoks = tokenize(t.content);
      let best: { num: number; overlap: number } | null = null;
      for (const step of planStepIndex) {
        let overlap = 0;
        for (const tk of btoks) if (step.tokens.has(tk)) overlap++;
        if (overlap >= 3 && (!best || overlap > best.overlap)) best = { num: step.num, overlap };
      }
      const hint = best ? L(` ← may close #${best.num}`, ` ← قد يُغلِق #${best.num}`) : "";
      // Clip only here — the plan-step hint above matched on the FULL content,
      // so truncating earlier would silently weaken the `← may close #N` link.
      parts.push(`- ${safe(clipLine(t.content, MAX_BUILT_LINE))}${hint}`);
    }
  }

  const openSummary = formatOpenSummary(data, project, config.upcomingItems);
  if (openSummary.length) {
    parts.push("");
    parts.push(...openSummary);
    parts.push(L("> Type `?open` for the full text.", "> اكتب `?open` لرؤية النصوص الكاملة."));

    // SessionStart-level warning: ≥3 builds since the last closure or release.
    // SessionStart fires once per session, so this is a cold-start nudge.
    // The UserPromptSubmit trigger above catches in-session drift.
    const lastClosureOrRelease = [...tags].reverse().find(t =>
      CLOSURE_TAGS.has(t.tag) || t.tag === "release",
    );
    const since = lastClosureOrRelease ? +new Date(lastClosureOrRelease.timestamp) : 0;
    const builtSince = tags.filter(t => t.tag === "built" && +new Date(t.timestamp) > since);
    if (builtSince.length >= 3) {
      parts.push("");
      parts.push(L(
        `> ⚠ ${builtSince.length} \`-(built)\` without any \`-(done) #N\` since the last closure. If some close an open item, acknowledge it in your reply.`,
        `> ⚠ ${builtSince.length} \`-(built)\` بدون أيّ \`-(done) #N\` منذ آخر إغلاق. لو بعضها يُغلِق مفتوحاً، أَدرِك ذلك في ردك.`));
    }
  }

  if (lastRelease) {
    parts.push("");
    parts.push(L("## Latest release", "## آخر إصدار"));
    parts.push(safe(clipLine(lastRelease.content, MAX_RELEASE_LINE)));
  }

  // Outdated-library awareness (count + 3 oldest). Same block reused for the
  // standalone injection above; here it's appended to the full context.
  if (outSec.length) {
    parts.push("");
    parts.push(...outSec);
  }

  // P1.9: surface rejected closures from previous sessions so Claude can
  // learn the pattern. doInject clears exactly the ones listed here
  // (shownRejectionIds) — the rest ride the next SessionStart (F-3.64).
  const projectRejections = (data.rejections || []).filter(r => r.project === project);
  if (projectRejections.length) {
    const shown = projectRejections.slice(-MAX_REJECTIONS_SHOWN);
    const more = projectRejections.length - shown.length;
    parts.push("");
    parts.push(L(`## ⚠ Previously rejected (${projectRejections.length})${more > 0 ? ` — last ${shown.length}, ${more} more next session` : ""}`,
      `## ⚠ رُفِض في السابق (${projectRejections.length})${more > 0 ? ` — آخر ${shown.length}، و${more} في الجلسة التالية` : ""}`));
    for (const r of shown) parts.push(`- ${safe(clipLine(r.detail, MAX_REJECTION_LINE))}`);
  }

  // A corrupt store was quarantined (and restored from a backup when one
  // parsed): every project's session hears it until the user deals with it.
  const incidents = openIncidents(DATA_DIR);
  if (incidents.length) {
    parts.push("");
    parts.push(L("## 🛑 DevLog data store damaged — tell the user", "## 🛑 تلف في مخزن بيانات DevLog — أخبر المستخدم"));
    for (const i of incidents) parts.push(`- ${safe(incidentLine(i, L))}`);
  }

  parts.push("</devlog-context>");
  return parts.join("\n");
}
