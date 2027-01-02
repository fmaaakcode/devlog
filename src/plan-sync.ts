// Plan steps: registering a plan's steps and closing them, in the store and in
// the plan's own .md file. Extracted from tags-service.ts (file-size budget).
//
// A step's identity is its `#N`. Its TEXT is not: «Run the tests» at the end of
// every phase is a normal plan. Closing by number used to be rewritten to the
// step's text and matched by that text again, so `-(done) #2` closed step #1,
// ticked every twin in the file and answered «✓ closed #2». Everything here
// therefore carries the step itself down to the checkbox (stepRef), and text is
// only ever the way IN for the legacy text closer.

import { readFile } from "node:fs/promises";
import type { DevLogData, PlanEntry, PlanStep } from "./types";
import { assignNum, CLOSER_KINDS, isStepClosed, normalizeTagContent } from "./data";
import { applyTaskCompletion, applyTaskDrop, extractCheckboxes, normalizeStepText, taskLine, type StepRef } from "./doc-store";
import { pathsEqual } from "./path-utils";
import { currentLang } from "./i18n";
import { pushRejection } from "./tags-service";

const L = (en: string, ar: string) => (currentLang() === "ar" ? ar : en);

// ── Plan registration (shared by /api/plan and the doc:plan branch) ──────────
export type RegisterPlanResult = { ok: true } | { skipped: "different-owner"; owner: string };

/**
 * Pair each incoming step with the stored step it continues; every stored step
 * is used at most once, so twins keep their own numbers and states.
 *   1. same text in the same phase, in file order
 *   2. a stored step from before phases were recorded, in file order
 *   3. the step moved to another phase — only when its text is unique on both
 *      sides; among twins that would be a guess, and a wrong one hands a new
 *      step a finished step's number.
 * `key` is what "same text" means: exact for a file against its own plan,
 * normalized for the same plan written on two machines (project-transfer.ts).
 */
export function matchSteps(oldSteps: PlanStep[], steps: PlanStep[], key: (text: string) => string = t => t): Map<PlanStep, PlanStep> {
  const pairs = new Map<PlanStep, PlanStep>();
  const used = new Set<PlanStep>();
  const pass = (accept: (o: PlanStep, s: PlanStep) => boolean) => {
    for (const s of steps) {
      if (pairs.has(s)) continue;
      const o = oldSteps.find(x => !used.has(x) && key(x.text) === key(s.text) && accept(x, s));
      if (o) { pairs.set(s, o); used.add(o); }
    }
  };
  const count = (list: PlanStep[], text: string) => list.filter(x => key(x.text) === key(text)).length;
  pass((o, s) => o.phase === s.phase);
  pass(o => o.phase === undefined);
  pass((_, s) => count(oldSteps, s.text) === 1 && count(steps, s.text) === 1);
  return pairs;
}

/**
 * Upsert a PlanEntry keyed by file_path: preserve completion + `num` for steps
 * that already existed, number new ones, and refresh title/steps/updatedAt.
 * Returns `skipped` if a plan with that file_path belongs to another project.
 */
export function registerPlan(
  data: DevLogData,
  project: string,
  title: string,
  parsed: Array<PlanStep & { sample?: true }>,
  filePath: string,
): RegisterPlanResult {
  // Spelling-insensitive: the two producers feed this key independently — the
  // FileChanged hook passes the payload's path verbatim (may arrive
  // forward-slashed or case-drifted) while doc-store builds a Windows-canonical
  // one. A raw string match minted a DUPLICATE plan with fresh #N numbers.
  const ownerIdx = data.plans.findIndex(p => pathsEqual(p.file_path, filePath));
  // An example inside a code block is no step — unless this plan already tracks it
  // from before the two were told apart: dropping it would lose a numbered item.
  const real = parsed.filter(s => !s.sample);
  let steps: PlanStep[] = real;
  if (ownerIdx >= 0) {
    const owner = data.plans[ownerIdx];
    if (owner.project !== project) return { skipped: "different-owner", owner: owner.project };
    // A dropped step has no line in the file any more, so the lines there are go to its
    // open and done twins first; only a line left over can be the dropped one, sent again.
    const pairs = matchSteps(owner.steps.filter(o => !o.dropped), real);
    for (const [s, o] of matchSteps(owner.steps.filter(o => o.dropped), real.filter(s => !pairs.has(s)))) pairs.set(s, o);
    if (real.length < parsed.length) {
      const taken = new Set(pairs.values());
      const known = matchSteps(owner.steps.filter(o => !taken.has(o)), parsed.filter(s => s.sample));
      for (const [s, o] of known) pairs.set(s, o);
      steps = parsed.filter(s => !s.sample || known.has(s)).map(s => { delete s.sample; return s; });
    }
    for (const step of steps) {
      const match = pairs.get(step);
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

// ── Closing steps ─────────────────────────────────────────────────────────────
/** Where `step`'s own checkbox sits in the plan file: its text, its phase, and
 *  which one it is among the twins there. A dropped step has no line in the
 *  file any more, so it is not counted. Take it BEFORE mutating the step. */
export function stepRef(plan: PlanEntry, step: PlanStep): StepRef {
  const twins = plan.steps.filter(s => (s === step || !s.dropped) && s.text === step.text && s.phase === step.phase);
  return { text: step.text, phase: step.phase, nth: twins.indexOf(step), of: twins.length };
}

// Separator-agnostic: the stored path's spelling follows whichever producer
// registered it (payload paths may be forward-slashed on Windows); matching
// on the platform `sep` alone silently skipped the on-disk checkbox sync.
const isDocPlan = (plan: PlanEntry) => /[\\/]\.devlog[\\/]docs[\\/]/.test(plan.file_path || "");

/** Close exactly this step: `done` completes it, `dropped` archives it in place
 *  (#410). doc:plan steps round-trip to their .md; a native ~/.claude/plans file
 *  has no checkbox to touch and must never reach applyDocMutation. Returns why the file
 *  does NOT show the closure, or null: unreported, the log and the file part in silence. */
async function closeStep(tag: string, plan: PlanEntry, step: PlanStep, projectPath: string, project: string): Promise<string | null> {
  const ref = stepRef(plan, step);
  if (tag === "done") step.completed = true;
  else step.dropped = true;
  plan.updatedAt = new Date().toISOString();
  if (!isDocPlan(plan)) return null;
  try {
    const changed = tag === "done"
      ? await applyTaskCompletion(projectPath, project, plan.file_path, ref, true)
      : await applyTaskDrop(projectPath, project, plan.file_path, ref);
    // Unchanged is fine when the box was already ticked by hand.
    if (changed || await taskLine(plan.file_path, ref) !== "missing") return null;
    return L("no line with that text: reworded or removed by hand", "لا سطر بهذا النص: عُدّل أو حُذف يدويًا");
  } catch (e) {
    console.error("[/api/tags plan-sync] error:", (e as Error)?.message);
    return (e as Error)?.message || String(e);
  }
}

/** One notice per closer, however many steps it closed. The closure stands: the work is
 *  finished whether or not the file could be written. */
function reportStale(data: DevLogData, project: string, plan: PlanEntry, failed: Array<{ step: PlanStep; why: string }>): void {
  if (!failed.length) return;
  const names = failed.map(f => (typeof f.step.num === "number" ? `#${f.step.num}` : f.step.text.slice(0, 60))).join(", ");
  pushRejection(data, project, "plan-file-not-updated", L(
    `${names} WAS closed in the log, but its line in ${plan.file_path} was not updated (${failed[0].why}). Do not close it again: fix that line in the file, and tell the user.`,
    `${names} أُغلق في السجل، لكن سطره في ${plan.file_path} لم يُحدَّث (${failed[0].why}). لا تُغلقه مرة ثانية: صحّح السطر في الملف وأخبر المستخدم.`));
}

/** Close the open plan step numbered `num`. False when no plan here has one. */
export async function closePlanStepByNum(tag: string, num: number, data: DevLogData, project: string): Promise<boolean> {
  const projectPath = data.projects[project]?.path ?? "";
  for (const plan of data.plans) {
    if (plan.project !== project) continue;
    const step = plan.steps.find(s => s.num === num && !isStepClosed(s));
    if (!step) continue;
    const why = await closeStep(tag, plan, step, projectPath, project);
    if (why) reportStale(data, project, plan, [{ step, why }]);
    return true;
  }
  return false;
}

/** Steps a bare-phase closure actually closed, for per-step expansion. */
export interface PhaseExpansion { phase: string; steps: Array<{ num?: number; text: string }> }

/**
 * The closers that carry NO number: text and phase codes (`#N` goes through
 * closePlanStepByNum). Mode 1: exact (normalized) text match closes a single
 * step. Mode 2: a lone `Pn`/`Pn.m` phase code closes every open step with that
 * phase. `done` checks the box; `dropped` removes the line.
 * Mode 1 is settled across EVERY plan, and against the other items, before mode 2
 * is considered: text that names an item is that item's name, whatever phase code it
 * mentions. Tried plan by plan, `-(dropped) Review P1 notes` deleted the P1 steps of
 * an earlier plan and never reached the step it named.
 *
 * A BARE phase code (the content is nothing but `Pn`) returns the steps it
 * closed so the caller stores one resolved closure per step instead of the
 * literal — a stored «done P1» tells the log/recall nothing (SNIP audit,
 * directive 2026-07-27: every stored closure reads by its item, like `#N`).
 * Prose that merely mentions a phase keeps its own text; a non-phase closure
 * returns null. "refused": the text fits several different steps, and the caller must
 * not store it as a closure.
 */
export async function syncPlanSteps(tag: string, content: string, data: DevLogData, project: string): Promise<PhaseExpansion | "refused" | null> {
  const projectPath = data.projects[project]?.path;
  if (!projectPath) return null;
  const barePhase = /^P\d+(?:\.\d+)?$/.test(content.trim());
  const phaseClosed: PhaseExpansion["steps"] = [];
  const plans = data.plans.filter(p => p.project === project && p.file_path);
  // Mode 1. A dropped step is retained in plan.steps (#410), so only an OPEN one is
  // closed — otherwise a re-emitted text closer would re-process finished work.
  // The whole text decides, code included; a closer with no code at all may have lost it
  // on the way, and then finds a step by the rest — if only one step reads that way.
  const text = normalizeTagContent(content), rest = content.includes("`") ? "" : normalizeStepText(content);
  const exact = (s: PlanStep) => normalizeTagContent(s.text) === text;
  const loose = (s: PlanStep) => rest !== "" && normalizeStepText(s.text) === rest;
  const open = plans.flatMap(plan => plan.steps.filter(s => !isStepClosed(s)).map(step => ({ plan, step })));
  const exactly = open.filter(o => exact(o.step)), fits = exactly.length ? exactly : open.filter(o => loose(o.step));
  if (new Set(fits.map(o => normalizeTagContent(o.step.text))).size > 1) {
    const list = fits.map(o => `${o.step.num === undefined ? "" : `#${o.step.num} `}«${o.step.text.slice(0, 60)}»`).join(L(", ", "، "));
    pushRejection(data, project, "ambiguous-text", L(
      `\`-(${tag}) ${content.slice(0, 80)}\` was NOT applied: this text fits more than one plan step (${list}), so nothing was closed. Name the one you mean: \`-(${tag}) #N\`.`,
      `\`-(${tag}) ${content.slice(0, 80)}\` لم يُطبَّق: هذا النص يطابق أكثر من خطوة (${list})، فلم يُغلق شيء. سمِّ المقصودة برقمها: \`-(${tag}) #N\`.`));
    return "refused";
  }
  if (fits.length) {
    const { plan, step } = fits[0], why = await closeStep(tag, plan, step, projectPath, project);
    if (why) reportStale(data, project, plan, [{ step, why }]);
    return null;
  }
  // The name of a step already closed, or of a todo/bug (open or closed), is no phase.
  if (!barePhase && (plans.some(p => p.steps.some(s => exact(s) || loose(s)))
    || data.tags.some(t => t.project === project && CLOSER_KINDS[tag]?.includes(t.tag) && normalizeTagContent(t.content) === text))) return null;

  const phaseMatches = content.match(/\bP\d+(?:\.\d+)?\b/g) || [];
  const phaseCode = phaseMatches.length === 1 ? phaseMatches[0] : null;
  if (phaseMatches.length > 1) {
    pushRejection(data, project, "ambiguous-phase",
      `\`-(${tag}) ${content.slice(0, 80)}\` — multiple phase tokens (${phaseMatches.join(", ")}). Use exactly one.`);
  }

  for (const plan of plans) {
    // Mode 2: phase-close fallback. Backfill phase info on legacy plans once.
    if (!phaseCode) continue;
    if (!plan.steps.some(s => s.phase)) {
      try {
        // Each file line is used once, in order, so twins get their own phases.
        const left = extractCheckboxes(await readFile(plan.file_path, "utf-8"));
        for (const s of plan.steps) {
          if (s.dropped) continue;   // its line is gone from the file
          const at = left.findIndex(x => normalizeTagContent(x.text) === normalizeTagContent(s.text));
          if (at < 0) continue;
          const [line] = left.splice(at, 1);
          if (line.phase) s.phase = line.phase;
        }
      } catch (e) {
        console.error("[/api/tags phase-backfill] error:", (e as Error)?.message);
      }
    }
    const targets = plan.steps.filter(s => s.phase === phaseCode && !isStepClosed(s));
    if (targets.length === 0) continue;

    const failed: Array<{ step: PlanStep; why: string }> = [];
    for (const target of targets) {
      const why = await closeStep(tag, plan, target, projectPath, project);
      if (why) failed.push({ step: target, why });
      phaseClosed.push({ ...(typeof target.num === "number" ? { num: target.num } : {}), text: target.text });
    }
    reportStale(data, project, plan, failed);
    console.log(`[plan] phase-close ${phaseCode} on ${plan.title}: ${targets.length} steps via -(${tag})`);
    break;
  }
  // Expansion applies only to the documented bulk syntax (bare `Pn`).
  if (!barePhase) return null;
  return { phase: content.trim(), steps: phaseClosed };
}
