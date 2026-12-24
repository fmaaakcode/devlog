// Tag-processing service (remediation round-3 P2). The `/api/tags` POST handler
// used to inline ~470 lines mixing six concerns: doc:* routing, atomic-content
// enforcement, #N closure resolution, undo (three modes), release version bump,
// and plan-step sync (two modes). Each concern now lives here as a named
// function that takes `data` and mutates it; the handler is a thin orchestrator.
//
// PURE REFACTOR — no behavior change. The regression-qa-integration suite
// (dedup / undo / closure) is the safety net and passes unmodified.

import { readFile } from "node:fs/promises";
import { SINGLE_LINE_TAGS } from "./tag-parser";
import type { DevLogData, PlanStep, TagEntry } from "./types";
import {
  normalizeTagContent, assignNum, openTodos, openBugs, openSecurity, openPlanSteps,
  CLOSER_KINDS, CLOSER_FOR, OPENER_TO_CLOSER, NUMBERED_OPENABLE, singleHashNum, leadingNums, isStepClosed, inflightClosures,
  latestCloserTs, withData,
} from "./data";
import { followChain, noteTold } from "./release-wake";
import { announceRelease, releaseListeners } from "./standing-orders";
import { discoverPostRelease, runPostRelease, describePostReleaseFailure, postReleaseDisabled } from "./post-release";import { applyTaskCompletion, applyTaskDrop, extractCheckboxes } from "./doc-store";
import { writeReleaseHtml, parseVersion, parseVersionMarker, isRealVersion } from "./release-html";
import { compareSemver, computeNextVersion, readManifestVersion, type VersionReject, type BumpType } from "./version-writer";
import { pathsEqual } from "./path-utils";

// Undo (the three `-(undo)` modes + the archive-before-delete contract) lives in
// ./undo.ts — extracted for the file-size budget when #584 landed. It imports
// pushRejection from here; the dependency runs one way only.

// ── Rejections ──────────────────────────────────────────────────────────────
// Surfaced back to Claude on the next SessionStart (P1.9). Capped at 20.
export function pushRejection(data: DevLogData, project: string, reason: string, detail: string): void {
  if (!data.rejections) data.rejections = [];
  data.rejections.push({ id: crypto.randomUUID(), project, reason, detail, timestamp: new Date().toISOString() });
  if (data.rejections.length > 20) data.rejections = data.rejections.slice(-20);
}

// ── Plan registration (shared by /api/plan and the doc:plan branch) ──────────
export type RegisterPlanResult = { ok: true } | { skipped: "different-owner"; owner: string };

/**
 * Upsert a PlanEntry keyed by file_path: preserve completion + `num` for steps
 * that already existed, number new ones, and refresh title/steps/updatedAt.
 * Returns `skipped` if a plan with that file_path belongs to another project.
 */
export function registerPlan(
  data: DevLogData,
  project: string,
  title: string,
  steps: PlanStep[],
  filePath: string,
): RegisterPlanResult {
  // Spelling-insensitive: the two producers feed this key independently — the
  // FileChanged hook passes the payload's path verbatim (may arrive
  // forward-slashed or case-drifted) while doc-store builds a Windows-canonical
  // one. A raw string match minted a DUPLICATE plan with fresh #N numbers.
  const ownerIdx = data.plans.findIndex(p => pathsEqual(p.file_path, filePath));
  if (ownerIdx >= 0) {
    const owner = data.plans[ownerIdx];
    if (owner.project !== project) return { skipped: "different-owner", owner: owner.project };
    const oldSteps = owner.steps;
    for (const step of steps) {
      const match = oldSteps.find(s => s.text === step.text);
      if (match?.completed) step.completed = true;
      // The .md knows [x]/[ ] only — `dropped` / step-level `upcoming` (#806) must survive a re-register.
      if (match?.dropped) step.dropped = true;
      if (match?.upcoming) step.upcoming = true;
      if (match?.num) step.num = match.num;
      else if (data.projects[project]) step.num = assignNum(data, project);
    }
    owner.title = title;
    owner.steps = steps;
    owner.updatedAt = new Date().toISOString();
  } else {
    if (data.projects[project]) {
      for (const step of steps) {
        if (!step.num) step.num = assignNum(data, project);
      }
    }
    data.plans.push({
      id: crypto.randomUUID(),
      project,
      title,
      steps,
      file_path: filePath,
      timestamp: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
  return { ok: true };
}

// ── Atomic-content enforcement ────────────────────────────────────────────--
// One source with the parser (#486/#487 duplicate): the same tags the parser
// cuts at end-of-line are the ones ingest collapses to a single capped line.
const HEADLINE_TAGS = SINGLE_LINE_TAGS;
const BODY_TAGS = new Set(["built", "refactor", "decision", "insight", "about", "story"]);
// Narrative layer P2: a story is the batch's turning points, not a report — the
// cap is what keeps it a story instead of a second changelog.
const STORY_MAX = 1200;

/**
 * Headline tags collapse to a single ≤200-char line (everything after the first
 * newline is dropped so each item earns its own tag + #N). Body tags keep their
 * body but truncate at the first nested bullet / heading. `about` is exempt.
 */
export function enforceAtomicContent(tag: string, content: string): string {
  if (HEADLINE_TAGS.has(tag)) {
    const line = content.split(/\r?\n/)[0].trim();
    // The cap is for the text: a leading `#A #B …` run cut at 200 lost items (#1434).
    const run = line.match(/^(?:\s*#\d+)+/)?.[0].length ?? 0;
    return line.slice(0, run + 200);
  }
  if (BODY_TAGS.has(tag) && tag !== "about") {
    const m = content.match(/\r?\n[ \t]*(?:-[ \t]|#{1,6}[ \t])/);
    let out = m && typeof m.index === "number" ? content.slice(0, m.index).trimEnd() : content;
    if (tag === "story" && out.length > STORY_MAX) out = `${out.slice(0, STORY_MAX).trimEnd()}…`;
    return out;
  }
  return content;
}

// «قادمة» (upcoming) — the deferred tier — lives in ./upcoming.ts (extracted
// for the file-size budget): applyUpcoming / applyTodoPromotion / UpcomingChange.

// ── Closure-by-number resolution ──────────────────────────────────────────--
// CLOSER_KINDS / OPENER_TO_CLOSER / NUMBERED_OPENABLE and the #N parsers are the
// single source of truth in data.ts (#409); imported above.

/**
 * The single number a closer TARGETS: a bare `#N` (as singleHashNum), or exactly
 * ONE leading `#N` followed by prose — the everyday closer form
 * (`-(bug fix) #12 fixed the race`). Shared by closure diagnosis, resolution,
 * and confirmation so all three see the same forms. Tails used to bypass all of
 * them because only the bare form was understood while APPLICATION accepted
 * tails via leadingNums — first silently storing junk with zero feedback (the
 * diagnosis gap caught live during processturn-week P4), then applying valid
 * tailed closures without the «✓ أُغلق» echo, pushing Claude to re-verify
 * (#482). Multi-number leading runs still return null: they keep today's
 * batch-closure behavior rather than letting one number speak for the run.
 */
function singleClosureNum(content: string): number | null {
  const bare = singleHashNum(content);
  if (bare !== null) return bare;
  const nums = leadingNums(content);
  return nums.length === 1 ? nums[0] : null;
}

/**
 * `-(done) #5` / `-(bug fix) 12` / `-(done) #5 <tail>` → rewrite content to the
 * open item's text so all downstream matching (dedup, plan sync, export) uses
 * one code path. Falls back to an open plan-step lookup for done/dropped.
 * Returns content unchanged if the tag isn't a closer or the content doesn't
 * carry a single target number (text / `Pn` / multi-number closures).
 */
export function resolveClosureNumber(tag: string, content: string, data: DevLogData, project: string): string {
  const closerOpeners = CLOSER_KINDS[tag];
  if (!closerOpeners) return content;
  const num = singleClosureNum(content);
  if (num === null) return content;
  // Order-aware like open-items (#743): a closer only shadows openers at or
  // before its own timestamp, so a re-reported item after its fix stays
  // resolvable by its fresh number instead of being born closed.
  // Shadow set per OPENER type from CLOSER_FOR, never hand-written: the old list
  // knew `dropped` as a todo closer only and `bug fix:interim` as nothing (#1002).
  const projTags = data.tags.filter(t => t.project === project);
  const closedAtFor = new Map(closerOpeners.map(o => [o, latestCloserTs(projTags, CLOSER_FOR[o] ?? [])] as const));
  const found = projTags.find(t => {
    if (typeof t.num !== "number" || t.num !== num || !closerOpeners.includes(t.tag)) return false;
    const ts = closedAtFor.get(t.tag)?.get(normalizeTagContent(t.content));
    return ts === undefined || ts < (t.timestamp || "");
  });
  if (found) return found.content;
  if (tag === "done" || tag === "dropped") {
    for (const plan of data.plans) {
      if (plan.project !== project) continue;
      const step = plan.steps.find(s => s.num === num && !isStepClosed(s));
      if (step) return step.text;
    }
  }
  return content;
}

// ── Positive closure confirmation (#228) ─────────────────────────────────────
// ── Same-response atomic open+close (#633) ──────────────────────────────────
export interface BatchOpener { num: number; tag: string; content: string }

/**
 * Pair a closer that resolves to NOTHING with the single compatible opener
 * stored earlier in the SAME batch — the "found AND fixed in one response"
 * case. A model cannot know the number of an item born in the response it is
 * still writing (numbers are assigned at ingest), so it either guesses the
 * next `#N` (slip #465 — reproduced verbatim by a fresh model on macOS
 * 2026-07-17) or burns a whole turn on `-(ask:open)`. Exactly-one candidate
 * keeps the pairing unambiguous; zero or several returns null and the normal
 * mismatch feedback (now carrying the live open list, #632) takes over.
 */
export function pairSameResponseClosure(
  closerTag: string,
  batchOpeners: BatchOpener[],
  alreadyClosed: Set<number>,
): BatchOpener | null {
  const compatible = CLOSER_KINDS[closerTag];
  if (!compatible) return null;
  const candidates = batchOpeners.filter(o => compatible.includes(o.tag) && !alreadyClosed.has(o.num));
  return candidates.length === 1 ? candidates[0] : null;
}

export interface ClosureConfirm { num: number; text: string; }

/**
 * After a closure has passed diagnoseClosureMismatch and resolveClosureNumber,
 * report the {num, text} it actually closed so the Stop hook can echo back
 * «✓ أُغلق #N — text». Echoing the TEXT is the point: it lets Claude (and the
 * user) catch a wrong-but-COMPATIBLE number — closing #229 when #228 was meant,
 * which diagnoseClosureMismatch can't flag because both are open todos. Bare
 * `#N` and single `#N <tail>` closers are confirmed (#482); text / `Pn` /
 * multi-number closures return null (their outcome isn't a single numbered
 * item). `resolved` is the post-resolution content (the opener's text); pass
 * the pre-resolution content as `original`.
 */
export function confirmClosure(tag: string, original: string, resolved: string): ClosureConfirm | null {
  if (!CLOSER_KINDS[tag]) return null;
  const num = singleClosureNum(original);
  if (num === null) return null;
  return { num, text: resolved.slice(0, 100) };
}

// ── Closure text divergence (#315) ───────────────────────────────────────────
export interface ClosureTextDivergence { num: number; openerText: string; }

// A few structural words that carry no topical signal, so their presence on both
// sides shouldn't count as "related". Kept tiny + bilingual (this repo's tags mix
// Arabic and English); the check is deliberately conservative.
const CLOSURE_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "not", "src",
  "على", "في", "من", "عند", "إلى", "الى", "لا", "مع", "أو", "او", "كل", "بعد", "قبل", "بلا",
]);
// Significant tokens: Unicode letter/number runs of length ≥3, lowercased, minus
// pure numbers and stopwords. Works across Arabic, Latin, and code identifiers.
function closureSigTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of (s || "").toLowerCase().matchAll(/[\p{L}\p{N}_.]{3,}/gu)) {
    const tok = m[0];
    if (/^\d+$/.test(tok) || CLOSURE_STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

/**
 * Flag a `-(bug fix)/-(done)/… #N <tail>` closure whose TRAILING description
 * shares NO significant token with the open item #N's text — the wrong-but-
 * type-compatible number slip that neither diagnoseClosureMismatch nor the #228
 * confirmation can catch (both accept any single `#N`, valid or not for THIS
 * item). This is the exact gap that let `-(bug fix) #310 <cwd-guard text>`
 * silently target the race bug.
 *
 * Returns null when: not a closer, no `#N`, no trailing text (bare `#N` has
 * nothing to compare), `#N` matches no open item of a compatible type, either
 * side has <3 significant tokens (too short to judge), or they share ≥1 token.
 * Only ZERO overlap fires, so a legitimately differently-worded fix is never
 * blocked.
 */
export function diagnoseClosureTextDivergence(
  tag: string, content: string, data: DevLogData, project: string,
): ClosureTextDivergence | null {
  const openers = CLOSER_KINDS[tag];
  if (!openers) return null;
  const m = content.match(/^#?\s*(\d+)\s+(\S[\s\S]*)$/);   // `#N` + non-empty tail
  if (!m) return null;
  const num = parseInt(m[1], 10);
  const tail = m[2];
  const tags = data.tags.filter(t => t.project === project);
  let openerText: string | undefined;
  for (const t of [...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)]) {
    if (t.num === num && openers.includes(t.tag)) { openerText = t.content; break; }
  }
  if (!openerText) return null;   // no open compatible item — diagnoseClosureMismatch owns that
  const tailTokens = closureSigTokens(tail);
  const openerTokens = closureSigTokens(openerText);
  if (tailTokens.size < 3 || openerTokens.size < 3) return null;
  for (const tok of tailTokens) if (openerTokens.has(tok)) return null;   // related → fine
  return { num, openerText: openerText.slice(0, 100) };
}

// ── Wrong-verb closure diagnosis ─────────────────────────────────────────────
export interface ClosureMismatch {
  // wrong verb for an OPEN item · no open item at all · a re-close of work that's
  // ALREADY closed with the RIGHT verb (idempotent no-op — the caller drops it
  // silently) · a re-close of already-closed work with the WRONG verb (a likely
  // number typo aimed at a different open item — surfaced, not swallowed) (#396).
  kind: "wrong-verb" | "no-match" | "already-closed" | "already-closed-wrong-verb";
  num: number;
  usedCloser: string;  // the verb Claude emitted, e.g. "done"
  openerTag?: string;  // (already-closed-)wrong-verb: the item's actual type, e.g. "bug found"
  suggested?: string;  // wrong-verb only: the verb that WOULD close it, e.g. "bug fix"
  /** already-closed only (T-152): this same response ALSO opened exactly one
   *  compatible item that nothing closes — the #465 slip shape with a REAL
   *  (yesterday's) number instead of a phantom one. Surfaced, never auto-paired:
   *  the number names a real item, so the model must confirm which it meant. */
  batchOpenerNum?: number;
}

/**
 * Diagnose a `#N` closure that won't actually close anything, so the server can
 * skip the junk tag and the Stop hook can correct Claude. Two failure modes:
 *
 *   - `wrong-verb`: `#N` is an OPEN item of a type this verb can't close (e.g.
 *     `-(done)` on a `bug found`) — the trap that left bug #224 open.
 *   - `no-match`: `#N` matches no open item at all (typo'd / already-closed
 *     number) — would otherwise store a phantom `#N` closure that closes nothing.
 *
 * Returns null when the closure is fine: not a closer verb, content carries no
 * single diagnosable `#N` (text / `Pn` / multi-number closures resolve
 * elsewhere), the verb is correct for the open item, or `#N` is an open plan
 * step (a valid `done`/`dropped` target).
 */
export function diagnoseClosureMismatch(
  tag: string, content: string, data: DevLogData, project: string,
): ClosureMismatch | null {
  const compatible = CLOSER_KINDS[tag];
  if (!compatible) return null;                  // not a closer verb
  // Bare `#N` OR one leading `#N` + prose tail — the tail form used to bypass
  // this whole diagnosis while the application path accepted it (caught live
  // during processturn-week P4 dogfooding).
  const num = singleClosureNum(content);
  if (num === null) return null;                 // text / Pn / multi-number closure
  const tags = data.tags.filter(t => t.project === project);

  // An open todo / bug / security with this number?
  let openerTag: string | undefined;
  for (const t of [...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)]) {
    if (t.num === num) { openerTag = t.tag; break; }
  }
  if (openerTag) {
    if (compatible.includes(openerTag)) return null; // verb is correct for this type
    return { kind: "wrong-verb", num, usedCloser: tag, openerTag, suggested: OPENER_TO_CLOSER[openerTag] ?? "?" };
  }

  // No open tag — but an open plan step is a valid done/dropped target.
  if ((tag === "done" || tag === "dropped") && openPlanSteps(data, project).some(s => s.num === num)) {
    return null;
  }

  // #N isn't OPEN. Before flagging a phantom closure, check whether it names an
  // item that already EXISTS but is CLOSED — a re-emitted closer. (Since the
  // turn ledger, a hook continuation no longer re-sends already-posted closers;
  // what reaches here is a genuine cross-turn re-close — a pasted stale number
  // or a re-emitted line — plus the ledger's zero-degree fallback path.)
  // Numbers are unique per item, so a
  // numbered openable tag with this #N that we didn't find OPEN above must be
  // closed; a completed plan step is likewise closed. Re-closing closed work is a
  // no-op, not a typo → "already-closed", which the caller drops SILENTLY (no
  // phantom tag, no mismatch nag that would falsely say "closes nothing").
  const closedTag = tags.find(t => typeof t.num === "number" && t.num === num && NUMBERED_OPENABLE.has(t.tag));
  // A dropped step is closed too (isStepClosed), not just a completed one — a
  // `-(dropped)` no longer splices the step away, so re-emitting the closer over
  // a hook continuation resolves to already-closed instead of a false no-match (#395).
  const closedStepExists = data.plans.some(p =>
    p.project === project && p.steps.some(s => s.num === num && isStepClosed(s)));
  if (closedTag || closedStepExists) {
    // The item exists but is CLOSED. Re-closing with the RIGHT verb is a pure
    // idempotent no-op → silent "already-closed" (kept as the second,
    // ledger-independent shield per processturn-design §7). But re-closing
    // with the WRONG verb for the
    // item's type signals Claude typo'd the NUMBER — it meant a different, still-
    // OPEN item — so surface it instead of swallowing it (#396). Plan steps are
    // closed by done/dropped; a tag by its own type-matched closer (CLOSER_KINDS).
    const compatibleWithClosed = closedTag
      ? compatible.includes(closedTag.tag)
      : (tag === "done" || tag === "dropped");
    if (compatibleWithClosed) return { kind: "already-closed", num, usedCloser: tag };
    return { kind: "already-closed-wrong-verb", num, usedCloser: tag, openerTag: closedTag?.tag ?? "plan-step" };
  }

  // Nothing open OR closed matches this number → a phantom closure that closes nothing.
  return { kind: "no-match", num, usedCloser: tag };
}

// ── Release: HTML + manifest version bump ─────────────────────────────────--
// Returned to the Stop hook (via the /api/tags response) so Claude learns the
// outcome in-turn and can continue post-release steps (e.g. build) instead of
// stopping to ask the user whether DevLog processed it. `null` = not a release
// (or unknown project). Only ever produced for a NEWLY-stored release tag — a
// re-emit dedups before reaching here, which keeps the hook's exit(2) from looping.
export interface ReleaseResult {
  version: string;
  bumped: { file: string; from: string; to: string }[];
  // Manifests the writer refused or couldn't reach: "downgrade" (current is
  // NEWER than the released version — a typo caught, not silently written),
  // "unsupported-layout" (no literal version to bump, e.g. a virtual Cargo
  // workspace or a version-less package.json) or "io-error" (the write itself
  // failed — `error` says why, #1126). Surfaced to Claude so the user learns
  // the manifest lagged instead of reading "no manifest to bump".
  rejected: { file: string; current: string; attempted: string; reason?: "downgrade" | "unsupported-layout" | "io-error"; error?: string }[];
  htmlGenerated: boolean;
  /** Post-release steps the daemon started in the background (post-release.ts):
   *  "snapshot" (mirror to the recorded public checkout), "build". Empty when
   *  the project declares none or the chain is disabled — the row then keeps
   *  the manual instruction. */
  postRelease?: string[];
}

export interface ReleaseDowngrade { version: string; latest: string; }

/**
 * A release whose version is LOWER than the highest already-released version is
 * almost always a typo — and an EQUAL one is a duplicate: a second release tag
 * for the same number splits that release's range material between two tags
 * (field evidence #567: a doubled v2.8.3 made backfillCorpus list the release
 * twice with its built/update lines shorn between them). Detected BEFORE the
 * tag is stored so the caller can reject it wholesale — no tag, no vX.Y.Z.html,
 * no index entry, no manifest bump — keeping release history strictly
 * ascending (the dashboard/index are built from these tags). Returns null for
 * the first release or a forward bump. Pure.
 */
export function detectReleaseDowngrade(content: string, data: DevLogData, project: string): ReleaseDowngrade | null {
  // Same token boundary as the intent resolver (#742/#773 pattern sweep):
  // parseVersion's first-word fallback swallowed a prose-leading number — a
  // version-less `-(release) 2.5x faster parsing` compared "2.5x" against the
  // latest release and rejected a legitimate release as a phantom downgrade.
  // No explicit version in the content ⇒ nothing to downgrade-check; the auto
  // path computes a forward bump by construction.
  const m = (content || "").trim().match(EXPLICIT_VERSION_RE);
  if (!m) return null;
  const version = m[0];
  let latest: string | null = null;
  for (const t of data.tags) {
    if (t.project !== project || t.tag !== "release") continue;
    // Stored side of the same boundary (#782 sweep): a historical free-prose
    // release tag («2026-07-06 notes») parses to a junk "version" that would
    // poison `latest` — compareSemver reads its 2026 as a major — and reject
    // every real release after it forever. Only whole-token versions count.
    if (!isRealVersion(t.content)) continue;
    const v = parseVersion(t.content).version;
    if (latest === null || compareSemver(v, latest) > 0) latest = v;
  }
  if (latest === null) return null;
  return compareSemver(version, latest) <= 0 ? { version, latest } : null;
}

// Its sibling guard — the implausible-leap refusal (#857) — lives in
// src/release-leap.ts and imports EXPLICIT_VERSION_RE from here: one regex, no
// parallel copy (#742/#773). Split for this file's size ratchet, not by design.

export interface ReleaseIntent { version: string; from: string; bump: BumpType; auto?: boolean; warning?: { suggested: BumpType }; }

const BUMP_RANK: Record<BumpType, number> = { patch: 0, minor: 1, major: 2 };

/**
 * Evidence-based suggested bump from the work tags accrued since the last
 * release: any breaking change (`-(built!)` etc.) → major; any feature-level
 * work (`built` / `update`, or a declared `-(feature)` capability) → minor;
 * otherwise patch. Advisory only — used to warn when the declared bump is
 * lower than the evidence, never to override it. Backfilled features
 * (`[vX.Y.Z]` marker) are PAST releases' history, never bump evidence — the
 * same exclusion the release nudge applies.
 */
export function suggestBumpSince(data: DevLogData, project: string, sinceMs: number): BumpType {
  let hasFeature = false;
  for (const t of data.tags) {
    if (t.project !== project || t.tag === "release") continue;
    const ts = +new Date(t.timestamp || 0);
    if (sinceMs && ts <= sinceMs) continue;
    if (t.breaking) return "major";
    if (t.tag === "built" || t.tag === "update") hasFeature = true;
    else if (t.tag === "feature" && !parseVersionMarker(t.content)) hasFeature = true;
  }
  return hasFeature ? "minor" : "patch";
}

export interface ReleaseIntentConflict { declared: BumpType; version: string; }

/**
 * A `-(release:type)` whose reason STARTS with a version number is almost
 * always a user who believes that number will be honored — it won't be: an
 * intent tag treats everything after the type as free-form reason text (field
 * incident: `-(release:minor) v1.102.0 — …` recorded v1.104.0, silently
 * swallowing the number, and the user had to rollback). A version deeper in
 * the reason ("upgrade to Bun 1.2") is legitimate prose and never matches.
 * Detected BEFORE resolveReleaseIntent so the caller rejects the tag wholesale
 * — nothing stored, no bump, no HTML — and the Stop hook shows the two valid
 * forms to re-emit. Pure.
 */
// Token boundary after the number (#742): «2.5x faster parsing» is prose, not
// a version — only a dotted number that ENDS there (or before a separator)
// counts. Prerelease/build suffixes (v1.2.3-rc1) stay matched. ONE shared
// pattern for both the conflict detector and resolveReleaseIntent (#773): the
// intent resolver carried its own boundary-less copy, so «-(release) 2.5x
// faster» slipped past it as an explicit version and minted a phantom 2.5.
// Exported for release-leap.ts — the ONE spelling of "a whole-token version at
// the start of the content"; a second copy is how #742/#773 happened.
// Build metadata (`+build.7`) is part of the token (#1023): applyRelease and
// the version writer both capture it, so a `-(release) v2.0.0+build.7 …` that
// failed THIS test was treated as a version-less intent, given a computed
// number, and the user's own number was swallowed into the prose.
export const EXPLICIT_VERSION_RE = /^v?\d+(?:\.\d+)+(?:-[\w.]+)?(?:\+[\w.]+)?(?=$|[\s—–:|،,])/i;

export function detectReleaseIntentConflict(tag: string, content: string): ReleaseIntentConflict | null {
  const declared: BumpType | null =
    tag === "release:major" ? "major" : tag === "release:minor" ? "minor" : tag === "release:patch" ? "patch" : null;
  if (!declared) return null;
  const m = (content || "").trim().match(EXPLICIT_VERSION_RE);
  if (!m) return null;
  return { declared, version: /^v/i.test(m[0]) ? m[0] : `v${m[0]}` };
}

/**
 * Semver-intent release. `-(release:patch|minor|major)` (or a bare `-(release)`
 * with no explicit version) declares intent, not a number. Compute the next
 * version from the project's HIGHEST current version — the max of its manifests
 * and its last release tag, so the number can never move backward — and rewrite
 * `entry` in place into a standard `release` tag (`vX.Y.Z — reason`) so every
 * downstream step (downgrade guard, open-items guard, manifest bump, HTML,
 * changelog, dashboard) runs unchanged. Returns the intent (for feedback), or
 * null when the entry is not an intent tag — an explicit `-(release) vX.Y.Z`
 * passes through untouched. Mutates `entry`.
 */
export async function resolveReleaseIntent(
  entry: { tag: string; content: string },
  data: DevLogData,
  project: string,
  projectPath: string | undefined,
): Promise<ReleaseIntent | null> {
  let declared: BumpType | null = null;
  if (entry.tag === "release:major") declared = "major";
  else if (entry.tag === "release:minor") declared = "minor";
  else if (entry.tag === "release:patch") declared = "patch";
  else if (entry.tag === "release") {
    // Explicit `-(release) vX.Y.Z ...` keeps its number. A bare version-less
    // `-(release) reason` leaves `declared` null → DevLog AUTO-detects the type
    // from the accrued evidence. This is the easy path: the user need not pick a
    // type or a number — just "release". Same boundary as the conflict detector
    // (#773): a reason that merely STARTS with a number is not a version.
    if (EXPLICIT_VERSION_RE.test((entry.content || "").trim())) return null;
  } else {
    return null;
  }

  // Current = max(manifest versions, last release tag) → a bump never regresses.
  let current = "0.0.0";
  let lastReleaseTime = 0;
  const consider = (v: string | null | undefined) => {
    if (!v) return;
    const clean = v.replace(/^v/i, "");
    if (/\d/.test(clean) && compareSemver(clean, current) > 0) current = clean;
  };
  if (projectPath) consider(await readManifestVersion(projectPath));
  for (const t of data.tags) {
    if (t.project !== project || t.tag !== "release") continue;
    // Same stored-side boundary as detectReleaseDowngrade (#782 sweep): junk
    // historical content must never become `current` and inflate the next bump.
    if (isRealVersion(t.content)) consider(parseVersion(t.content).version);
    const ts = +new Date(t.timestamp || 0);
    if (ts > lastReleaseTime) lastReleaseTime = ts;
  }

  // Auto-detect the type from the accrued evidence when the user didn't declare
  // one (bare `-(release)`); otherwise honor the declared type.
  const suggested = suggestBumpSince(data, project, lastReleaseTime);
  const bump = declared ?? suggested;
  const version = computeNextVersion(current, bump);
  const reason = (entry.content || "").trim();
  entry.tag = "release";
  entry.content = `v${version}${reason ? ` — ${reason}` : ""}`;

  // Warn only when an EXPLICIT declaration is lower than the evidence (never for
  // auto, where bump already equals the evidence). Advisory — never overrides.
  const warning = declared && BUMP_RANK[declared] < BUMP_RANK[suggested] ? { suggested } : undefined;
  return { version, from: current, bump, auto: !declared, ...(warning ? { warning } : {}) };
}

// ── Open-items release guard (server-side, defense in depth) ─────────────────
export interface ReleaseOpenItem { num?: number; tag: string; content: string; planTitle?: string; }
export interface ReleaseBlocked { openItems: ReleaseOpenItem[]; }

/**
 * Work items that should block a release. The Stop hook (parse-tags.js) checks
 * the SAME policy, but it's advisory: it lives in the hook layer, fails OPEN if
 * `/api/open-items` is unreachable, and counts only NUMBERED items. A release
 * still slipped through with open tasks. This is the in-process backstop —
 * `applyRelease`'s caller refuses to store the tag / bump the manifest when it
 * returns non-null, exactly like detectReleaseDowngrade.
 *
 * Closes the three gaps:
 *   - server has no guard → this runs in /api/tags, no network, can't fail open.
 *   - numberedOnly        → counts UN-numbered open items too (full open set).
 *   - in-flight closures  → subtracts every `#N` a closure in THIS batch closes,
 *     so close-then-release in one turn still passes (order-independent).
 *
 * `batchEntries` is the raw entries array of the current /api/tags request.
 * Returns null when nothing is open. Pure.
 */
export function detectReleaseOpenItems(
  data: DevLogData,
  project: string,
  batchEntries: { tag: string; content: string }[],
): ReleaseBlocked | null {
  // In-flight closures, type-matched (mirrors the Stop-hook guard): done/dropped
  // close todos + plan steps, bug fix closes bugs, security fix closes security*.
  // In-flight DEFERRALS count too (2026-07-13 deadlock): `-(upcoming) #N` in the same batch
  // moves the item to the tier that never blocks a release — without this, the
  // documented defer-then-release flow deadlocks (the deferral that would
  // satisfy the guard is held by the guard). Security is never subtracted this
  // way: applyUpcoming refuses to defer it, so the guard must keep blocking.
  // Type-matched through CLOSER_FOR (see inflightClosures): a `-(done) #N` aimed
  // at a bug does NOT clear it, exactly as the ingest-side guard refuses that
  // pairing. An un-numbered item can't be closed by `#N`, so it stays open —
  // surfaced by text so Claude can still close it with -(done) <text>.
  const inflight = inflightClosures(batchEntries);
  const inflightDeferred = inflight.deferred;
  const stillOpen = (num: number | undefined, openerTag: string) => !inflight.closes(num, openerTag);

  // «قادمة» never blocks a release — that's the whole point of the tier. The
  // release page snapshots them in its own «قادم» section instead.
  const tags = data.tags.filter(t => t.project === project);
  // A plan STEP defers on its own (#806): in-flight `-(upcoming) #N` clears N only, siblings still gate.
  const allSteps = openPlanSteps(data, project);
  const deferred = (num: number | undefined) => typeof num === "number" && inflightDeferred.has(num);
  const out: ReleaseOpenItem[] = [];
  for (const t of openTodos(tags)) if (!t.upcoming && stillOpen(t.num, "todo") && !deferred(t.num)) out.push({ num: t.num, tag: "todo", content: t.content });
  for (const t of openBugs(tags)) if (!t.upcoming && stillOpen(t.num, "bug found") && !deferred(t.num)) out.push({ num: t.num, tag: "bug found", content: t.content });
  for (const t of openSecurity(tags)) if (stillOpen(t.num, t.tag)) out.push({ num: t.num, tag: t.tag, content: t.content });
  // Plan steps live under the todo vocabulary — closed by `-(done)`/`-(dropped)`.
  for (const s of allSteps) if (!s.planUpcoming && stillOpen(s.num, "todo") && !deferred(s.num)) out.push({ num: s.num, tag: "plan-step", content: s.text, planTitle: s.planTitle });
  return out.length ? { openItems: out } : null;
}

export async function applyRelease(tagEntry: TagEntry, data: DevLogData, project: string, effectiveCwd: string): Promise<ReleaseResult | null> {
  const content = tagEntry.content;
  if (!/^v?\d/.test(content) || !data.projects[project]) return null;
  // Full capture — prerelease and build metadata included — so the recorded
  // release version matches what the writer (whose VERSION_RE captures the
  // same span) puts in the manifests, instead of a truncated 2.0.0 alongside
  // manifests saying 2.0.0+build.7.
  const version = content.match(/v?\d+(?:\.\d+)+(?:-[\w.]+)?(?:\+[\w.]+)?/)?.[0] || content.split(/\s+/)[0];

  let htmlGenerated = false;
  try {
    await writeReleaseHtml(data, project, tagEntry);
    htmlGenerated = true;
  } catch (e) {
    console.error("[/api/tags release-html] error:", (e as Error)?.message);
  }
  // Auto-bump manifest version (package.json / Cargo.toml). The cwd-match guard
  // mirrors doc:* so a release tag with mismatched cwd can't write a foreign repo.
  let bumped: ReleaseResult["bumped"] = [];
  const rejected: ReleaseResult["rejected"] = [];
  const projPath = data.projects[project]?.path;
  if (projPath && effectiveCwd && pathsEqual(projPath, effectiveCwd)) {
    try {
      const { bumpManifests } = await import("./version-writer");
      const rej: VersionReject[] = [];
      bumped = await bumpManifests(projPath, content, rej);
      // Remember the version we bumped FROM so a future rollback can restore it
      // even with no earlier release tag to fall back on (QA #2).
      if (bumped.length) tagEntry.prevVersion = bumped[0].from;
      for (const r of rej) rejected.push({ file: r.file, current: r.current, attempted: r.attempted, reason: r.reason, ...(r.error ? { error: r.error } : {}) });
      if (bumped.length) {
        console.log(`[/api/tags release] bumped: ${bumped.map(u => `${u.file} ${u.from}→${u.to}`).join(", ")}`);
      }
      if (rejected.length) {
        console.error(`[/api/tags release] manifest rejects: ${rejected.map(u => u.reason === "unsupported-layout" ? `${u.file} (unsupported layout)` : u.reason === "io-error" ? `${u.file} (write failed: ${u.error})` : `${u.file} ${u.current}→${u.attempted}`).join(", ")}`);
      }
    } catch (e) {
      console.error("[/api/tags release version-bump] error:", (e as Error)?.message);
    }
  }
  // Post-release chain (post-release.ts): mirror + build, same cwd guard, NOT awaited. Outcome → release-wake.ts; a failure is also a rejection (#1213).
  noteTold(project, releaseListeners(data, project));
  let postRelease: string[] = [];
  if (projPath && effectiveCwd && pathsEqual(projPath, effectiveCwd) && !postReleaseDisabled()) {
    const steps = discoverPostRelease(projPath);
    postRelease = steps.map(s => s.name);
    if (steps.length) {
      followChain(project, version, runPostRelease(projPath, version, { steps, log: line => console.log(`[post-release ${project}] ${line}`) }))
        .then(async rec => {
          if (rec.ok) return void await withData(async d => { announceRelease(d, project, version, content); }, { touches: ["projects", "meta"] });
          const detail = describePostReleaseFailure(rec);          await withData(async d => { pushRejection(d, project, "post-release", `v${version}: ${detail}`); }, { touches: ["meta"] });
        })
        .catch(e => console.error(`[post-release ${project}] chain error:`, (e as Error)?.message));
    }
  }
  if (!postRelease.length) announceRelease(data, project, version, content);
  return { version, bumped, rejected, htmlGenerated, postRelease };
}

// ── Plan-step sync for -(done) / -(dropped) ───────────────────────────────--
/** Steps a bare-phase closure actually closed, for per-step expansion. */
export interface PhaseExpansion { phase: string; steps: Array<{ num?: number; text: string }> }

/**
 * Close steps in any plan for this project. Mode 1: exact (normalized) text
 * match closes a single step. Mode 2: a lone `Pn`/`Pn.m` phase code closes
 * every open step with that phase. `done` checks the box; `dropped` removes the
 * step. doc:plan steps round-trip to their .md; native ~/.claude/plans steps
 * are updated in memory only (no checkbox file).
 *
 * A BARE phase code (the content is nothing but `Pn`) returns the steps it
 * closed so the caller stores one resolved closure per step instead of the
 * literal — a stored «done P1» tells the log/recall nothing (SNIP audit,
 * directive 2026-07-27: every stored closure reads by its item, like `#N`).
 * Prose that merely mentions a phase keeps its own text; a non-phase closure
 * returns null.
 */
export async function syncPlanSteps(tag: string, content: string, data: DevLogData, project: string): Promise<PhaseExpansion | null> {
  const projectPath = data.projects[project]?.path;
  if (!projectPath) return null;
  const barePhase = /^P\d+(?:\.\d+)?$/.test(content.trim());
  const phaseClosed: PhaseExpansion["steps"] = [];
  const norm = (s: string) =>
    s.replace(/`[^`\n]*`/g, " ").replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase();

  const phaseMatches = content.match(/\bP\d+(?:\.\d+)?\b/g) || [];
  const phaseCode = phaseMatches.length === 1 ? phaseMatches[0] : null;
  if (phaseMatches.length > 1) {
    pushRejection(data, project, "ambiguous-phase",
      `\`-(${tag}) ${content.slice(0, 80)}\` — multiple phase tokens (${phaseMatches.join(", ")}). Use exactly one.`);
  }

  let textMatched = false;
  for (const plan of data.plans) {
    if (plan.project !== project) continue;
    if (!plan.file_path) continue;
    // Separator-agnostic: the stored path's spelling follows whichever producer
    // registered it (payload paths may be forward-slashed on Windows); matching
    // on the platform `sep` alone silently skipped the on-disk checkbox sync.
    const isDocPlan = /[\\/]\.devlog[\\/]docs[\\/]/.test(plan.file_path);

    // Mode 1: exact text match on an OPEN step (preferred — most precise). A
    // dropped step is now retained in plan.steps (#410), so exclude closed steps —
    // otherwise a re-emitted text closer would re-process already-closed work.
    const stepIdx = plan.steps.findIndex(s => !isStepClosed(s) && norm(s.text) === norm(content));
    if (stepIdx >= 0) {
      const step = plan.steps[stepIdx];
      try {
        if (tag === "done") {
          step.completed = true;
          if (isDocPlan) await applyTaskCompletion(projectPath, project, plan.file_path, step.text, true);
        } else {
          step.dropped = true;  // archive in place, don't splice (#410)
          if (isDocPlan) await applyTaskDrop(projectPath, project, plan.file_path, step.text);
        }
      } catch (e) {
        console.error("[/api/tags plan-sync] error:", (e as Error)?.message);
      }
      plan.updatedAt = new Date().toISOString();
      textMatched = true;
      break;
    }

    // Mode 2: phase-close fallback. Backfill phase info on legacy plans once.
    if (!phaseCode) continue;
    const hasAnyPhase = plan.steps.some(s => s.phase);
    if (!hasAnyPhase) {
      try {
        const md = await readFile(plan.file_path, "utf-8");
        const fresh = extractCheckboxes(md);
        for (const s of plan.steps) {
          const f = fresh.find(x => norm(x.text) === norm(s.text));
          if (f?.phase) s.phase = f.phase;
        }
      } catch (e) {
        console.error("[/api/tags phase-backfill] error:", (e as Error)?.message);
      }
    }
    const targets = plan.steps.filter(s => s.phase === phaseCode && !isStepClosed(s));
    if (targets.length === 0) continue;

    let touched = 0;
    for (const step of [...targets]) {
      try {
        // Same isDocPlan guard as mode 1: a native ~/.claude/plans file must
        // never reach applyDocMutation — it only failed by accident before
        // (access() on a non-.devlog path), not by design.
        if (tag === "done") {
          step.completed = true;
          if (isDocPlan) await applyTaskCompletion(projectPath, project, plan.file_path, step.text, true);
        } else {
          step.dropped = true;  // archive in place, don't splice (#410)
          if (isDocPlan) await applyTaskDrop(projectPath, project, plan.file_path, step.text);
        }
        touched++;
        phaseClosed.push({ ...(typeof step.num === "number" ? { num: step.num } : {}), text: step.text });
      } catch (e) {
        console.error("[/api/tags doc-plan-sync phase] error:", (e as Error)?.message);
      }
    }
    if (touched > 0) {
      plan.updatedAt = new Date().toISOString();
      console.log(`[plan] phase-close ${phaseCode} on ${plan.title}: ${touched} steps via -(${tag})`);
      break;
    }
  }
  // Expansion applies only to the documented bulk syntax (bare `Pn`). A step
  // whose literal text is "P1" (mode 1 above) stays a normal text closure.
  if (textMatched || !barePhase) return null;
  return { phase: content.trim(), steps: phaseClosed };
}
