// «قادمة» (upcoming): the second, deferred tier of open work — recorded
// ambition, not tracked debt. An upcoming item keeps its `#N` and its closure
// path (-(done)/-(bug fix) work unchanged) but the release guard, the closure
// nags and the "Open now" counts all skip it. Motivation: the guard's
// strictness pushed deferred ideas OUT of DevLog (they hid in memory files
// where the dashboard can't see them). Extracted from tags-service.ts for the
// file-size budget; pure mutators over `data`, no I/O.

import type { DevLogData, PlanStep, TagEntry } from "./types";
import {
  assignNum, normalizeTagContent, openTodos, openBugs, openSecurity,
  SECURITY_OPEN_TAGS, singleHashNum, leadingNums, isStepClosed,
} from "./data";

export interface UpcomingChange {
  kind: "created" | "deferred" | "promoted" | "step-deferred" | "step-promoted"
      | "plan-promoted" | "no-match" | "security-refused" | "duplicate";
  num?: number;
  text?: string;      // item text / plan title
}

/**
 * `-(upcoming) <text>` → create a new deferred todo (numbered, upcoming=true).
 * `-(upcoming) #N [#M …]` → defer the open todo/bug #N in place (same number,
 * history intact). A `#N` that is an open PLAN STEP defers THAT STEP only
 * (#806 — it used to flag the whole plan, dragging unrelated siblings along).
 * Security items are refused on principle — a vulnerability is never "later".
 * Mutates `data`; returns one change record per outcome for hook feedback.
 */
export function applyUpcoming(content: string, data: DevLogData, project: string): UpcomingChange[] {
  const nums = leadingNums(content);
  if (!nums.length) {
    // Creation path: a brand-new deferred todo. Stored as a `todo` tag with the
    // upcoming flag so every existing #N/closure/dedup path applies untouched.
    // Dedup against OPEN todos only, checked BEFORE assignNum (which mutates the
    // project's number counter: a rejected echo used to burn a #N and leave a
    // gap). #754 fixed two things here: the match used to scan ALL todos — a
    // text identical to one closed months ago was refused — and the refusal
    // returned [] with no record, so the hook never told anyone.
    const norm = normalizeTagContent(content);
    const projTags = data.tags.filter(t => t.project === project);
    const openTwin = openTodos(projTags).find(t => normalizeTagContent(t.content) === norm);
    if (openTwin) {
      return [{ kind: "duplicate", num: openTwin.num, text: content }];
    }
    const entry: TagEntry = {
      id: crypto.randomUUID(), project, tag: "todo", content,
      upcoming: true, timestamp: new Date().toISOString(),
    };
    if (data.projects[project]) entry.num = assignNum(data, project);
    data.tags.push(entry);
    return [{ kind: "created", num: entry.num, text: content }];
  }

  const tags = data.tags.filter(t => t.project === project);
  const openByNum = new Map<number, TagEntry>();
  for (const t of [...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)]) {
    if (typeof t.num === "number") openByNum.set(t.num, t);
  }
  const out: UpcomingChange[] = [];
  for (const n of nums) {
    const item = openByNum.get(n);
    if (item) {
      if (SECURITY_OPEN_TAGS.has(item.tag)) {
        out.push({ kind: "security-refused", num: n, text: item.content });
      } else {
        item.upcoming = true;
        out.push({ kind: "deferred", num: n, text: item.content });
      }
      continue;
    }
    // An open plan step defers itself only — siblings stay committed (#806).
    const step = findOpenStep(data, project, n);
    if (step) {
      step.upcoming = true;
      out.push({ kind: "step-deferred", num: n, text: step.text });
      continue;
    }
    out.push({ kind: "no-match", num: n });
  }
  return out;
}

/** The open (not completed/dropped) plan step numbered `num`, or null. */
function findOpenStep(data: DevLogData, project: string, num: number): PlanStep | null {
  for (const p of data.plans) {
    if (p.project !== project) continue;
    const s = p.steps.find(s => s.num === num && !isStepClosed(s));
    if (s) return s;
  }
  return null;
}

/**
 * `-(todo) #N` — promotion: an upcoming item (or plan step) returns to the
 * committed tier the guard tracks. A step deferred on its own (`step.upcoming`)
 * is promoted alone; a step whose whole PLAN was deferred (dashboard ☾ /
 * legacy data) promotes the plan, since that is the flag that holds it back.
 * Returns null when #N names nothing upcoming, so the caller falls through to
 * the normal todo path.
 */
export function applyTodoPromotion(content: string, data: DevLogData, project: string): UpcomingChange | null {
  const num = singleHashNum(content);
  if (num === null) return null;
  const t = data.tags.find(x => x.project === project && x.num === num && x.upcoming);
  if (t) { delete t.upcoming; return { kind: "promoted", num, text: t.content }; }
  const step = findOpenStep(data, project, num);
  if (step?.upcoming) {
    // The plan's own flag would keep holding it: hand that flag to the siblings.
    const held = data.plans.find(p => p.upcoming && p.steps.includes(step));
    if (held) { for (const s of held.steps) if (!isStepClosed(s)) s.upcoming = true; delete held.upcoming; }
    delete step.upcoming; 
    return { kind: "step-promoted", num, text: step.text };
  }
  const plan = data.plans.find(p => p.project === project && p.upcoming
    && p.steps.some(s => s.num === num && !isStepClosed(s)));
  if (plan) { delete plan.upcoming; return { kind: "plan-promoted", num, text: plan.title }; }
  return null;
}
