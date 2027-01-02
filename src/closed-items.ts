import type { DevLogData, TagEntry } from "./types";
import {
  openTodos, openBugs, openSecurity, openPlanSteps,
  closedNums, normalizeTagContent, CLOSER_FOR, CLOSER_KINDS, closerNums, isStepClosed,
} from "./data";

// Inverse of the open-item resolver (data.ts): which numbered items are NOW
// CLOSED, and — crucially — WHEN and by what. DevLog already stores the closer
// tag (`-(done)/-(dropped)/-(bug fix)/-(security fix)`) with its own timestamp +
// content, so this needs NO new storage: it walks existing tags and pairs each
// closed opener with the closer that closed it.
//
// Motivates `-(ask:closed) #N`: without a "how/when closed" trace, Claude re-runs
// the whole open list — or re-investigates the code — just to confirm one item is
// done (observed in the wild: it re-derived a finished todo from bundle size, then
// re-pulled all 27 open items to see one disappear). This lets it verify a single
// item in one line.

export interface ClosedItem {
  num?: number;
  kind: string;          // opener type: todo | bug found | security* | plan-step
  text: string;          // opener text
  openedAt?: string;     // ISO timestamp the item was ADDED (steps: plan registration)
  closedBy?: string;     // closer tag, or "plan-complete" for a checkbox-completed step
  closedAt?: string;     // ISO timestamp of the closure (absent for checkbox completion)
  closerText?: string;   // closer tag content
  closerId?: string;     // the closer row id — what a failure-class backfill (#998) addresses
  planTitle?: string;    // plan-step items only
  files?: string[];      // opener ∪ closer session files (position memory #486); feeds ask:retro
  closerFiles?: string[];// the FIX's own footprint — where it was fixed, not where it was found (#585)
  relatedTo?: number;    // the closed report this one reopened (#556); feeds retro ⟲
  model?: string;        // model that OPENED the item (#695) — who reported/committed to it
  closerModel?: string;  // model that CLOSED it (#695) — "fix #N was done by whom?", answerable years later
  context?: string;      // contextual memory: prose around the OPENER — how the problem was described
  closerContext?: string;// prose around the CLOSER — the reasoning of the fix ("why this way?")
  cause?: string;        // #998: what the closer wrote after `#N` — the cause itself, not prose around it
  failureClass?: string; // #998: closed-vocabulary failure class from the closer (absent = unclassified)
  failureClassBackfilled?: true; // #998: class assigned after the fact, never by the closer
}

// Openers and their closers partition into groups that share a closer-set
// (todo+plan-step ↔ done/dropped, bug ↔ bug fix, security* ↔ security fix).
// Derived from CLOSER_FOR/CLOSER_KINDS so it can't drift from the closure
// vocabulary (#409). The group id is just the sorted closer list.
const groupKey = (closers: readonly string[]) => [...closers].sort().join("|");
const openerGroup = (openerTag: string): string | undefined => {
  const cs = CLOSER_FOR[openerTag];
  return cs ? groupKey(cs) : undefined;
};
// A closer can belong to MORE than one group: `dropped` withdraws a todo
// (done|dropped) AND a bug (bug fix|bug fix:interim|dropped). Taking only the
// first opener filed `-(dropped) #N` under the todo group alone, so a withdrawn
// bug came back closed but with no closer and no date (#1002).
const closerGroups = (closerTag: string): string[] => {
  const groups = (CLOSER_KINDS[closerTag] ?? []).map(openerGroup).filter((g): g is string => !!g);
  return [...new Set(groups)];
};

interface CloserIndex { byText: Map<string, TagEntry[]>; byNum: Map<number, TagEntry>; }

const tsOf = (t: { timestamp?: string }): number => +new Date(t.timestamp || 0) || 0;

/**
 * Index every closer once, grouped by the opener-set it can close and keyed by
 * BOTH normalized text (text closers and older history, oldest first) and each leading `#N` (the
 * most recent). Turns closer lookup from a full scan per opener —
 * O(openers × closers) — into a short per-text list (#407).
 */
function buildCloserIndex(tags: TagEntry[]): Map<string, CloserIndex> {
  const idx = new Map<string, CloserIndex>();
  const newer = (a: TagEntry | undefined, b: TagEntry) => (!a || tsOf(b) > tsOf(a)) ? b : a;
  for (const t of tags) {
    for (const g of closerGroups(t.tag)) {
      let e = idx.get(g);
      if (!e) { e = { byText: new Map(), byNum: new Map() }; idx.set(g, e); }
      if (!t.closes) {   // a closer that recorded its numbers is never paired by text
        const norm = normalizeTagContent(t.content);
        const list = e.byText.get(norm);
        if (list) list.push(t); else e.byText.set(norm, [t]);
      }
      for (const n of closerNums(t)) e.byNum.set(n, newer(e.byNum.get(n), t));
    }
  }
  for (const e of idx.values()) for (const list of e.byText.values()) list.sort((a, b) => tsOf(a) - tsOf(b));
  return idx;
}

/**
 * The closer for `opener` within `group`: the one that named its `#num`, else one
 * matched by text. The number wins even over a LATER text closer: that one closed
 * some other item with the same words, and used to rewrite how and when this one
 * was closed. `verb` narrows the text match to what really happened. A closer is
 * stored with its item's TEXT, so two items sharing a text (a reopen under a new
 * number) share one text key: each takes the first closer at or after its own
 * opening that an earlier item hasn't claimed (`used`, filled as openers are
 * walked oldest first) — the newest-only rule handed both items the second
 * closure (#1303). One closer that text-closed both still serves both.
 */
function findCloser(
  idx: Map<string, CloserIndex>, group: string | undefined,
  opener: { content: string; num?: number; timestamp?: string }, used: Set<string>, verb?: string,
): TagEntry | undefined {
  const e = group ? idx.get(group) : undefined;
  if (!e) return undefined;
  const byN = typeof opener.num === "number" ? e.byNum.get(opener.num) : undefined;
  if (byN && tsOf(byN) >= tsOf(opener)) return byN;
  const list = e.byText.get(normalizeTagContent(opener.content)) ?? [];
  const from = tsOf(opener);
  const after = list.filter(c => tsOf(c) >= from && (!verb || c.tag === verb));
  const byT = after.find(c => !used.has(c.id)) ?? after[0];   // never one from before the item was opened
  if (byT) used.add(byT.id);
  return byT ?? byN;
}

/**
 * All CLOSED items for a project (todo/bug/security openers + plan steps),
 * most-recently-closed first. An opener is "closed" iff it's no longer returned
 * by the matching open* resolver — so the closed view can never disagree with the
 * open view.
 */
export function closedItems(data: DevLogData, project: string): ClosedItem[] {
  const tags = data.tags.filter(t => t.project === project);
  const out: ClosedItem[] = [];
  const closerIdx = buildCloserIndex(tags);   // one pass; O(1) lookups below (#407)

  // Tag openers: closed = opener whose id is NOT in the still-open set.
  const openIds = new Set(
    [...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)].map(t => t.id),
  );
  const used = new Set<string>();             // closers already paired (#1303)
  for (const t of [...tags].sort((a, b) => tsOf(a) - tsOf(b))) {
    const group = openerGroup(t.tag);
    if (!group || openIds.has(t.id)) continue;   // not an opener, or still open
    const closer = findCloser(closerIdx, group, t, used);
    // The problem's footprint = where it was reported ∪ where it was fixed.
    const files = [...new Set([...(t.files || []), ...(closer?.files || [])])].slice(0, 8);
    // The FIX's own footprint, kept separate from that union (#585): "did the fix
    // touch a test?" is a question only the closer's files can answer — the opener's
    // files are where the bug was FOUND, and folding them in would credit a fix with
    // a test file that was merely open when the bug was reported.
    const closerFiles = (closer?.files || []).slice(0, 8);
    out.push({
      num: typeof t.num === "number" ? t.num : undefined,
      kind: t.tag, text: t.content, openedAt: t.timestamp,
      closedBy: closer?.tag, closedAt: closer?.timestamp, closerText: closer?.content,
      ...(closer?.id ? { closerId: closer.id } : {}),
      ...(files.length ? { files } : {}),
      ...(closerFiles.length ? { closerFiles } : {}),
      ...(typeof t.relatedTo === "number" ? { relatedTo: t.relatedTo } : {}),
      ...(t.model ? { model: t.model } : {}),
      ...(closer?.model ? { closerModel: closer.model } : {}),
      ...(t.context ? { context: t.context } : {}),
      ...(closer?.context ? { closerContext: closer.context } : {}),
      ...(closer?.cause ? { cause: closer.cause } : {}),
      ...(closer?.failureClass ? { failureClass: closer.failureClass } : {}),
      ...(closer?.failureClassBackfilled ? { failureClassBackfilled: true as const } : {}),
    });
  }

  // Plan steps: closed via `-(done)/-(dropped) #N` (a timestamped closer) or via a
  // completed checkbox in the plan file (no closer tag → no timestamp). Same group
  // as todos (done/dropped). resolveClosureNumber rewrites `#N` to the step's TEXT,
  // so a #N-closed step's stored closer carries no leading #N and is found by text
  // — the gap that hid dropped steps from ask:closed (#399); the index covers both.
  const planGroup = openerGroup("todo");
  const closedByDone = closedNums(tags, ["done", "dropped"]);
  const openStepNums = new Set(
    openPlanSteps(data, project).filter(s => typeof s.num === "number").map(s => s.num),
  );
  for (const plan of data.plans) {
    if (plan.project !== project) continue;
    for (const s of plan.steps) {
      if (typeof s.num !== "number") continue;
      if (openStepNums.has(s.num)) continue;                       // still open
      if (!isStepClosed(s) && !closedByDone.has(s.num)) continue;  // neither closed nor #N-closed
      const closer = findCloser(closerIdx, planGroup, { content: s.text, num: s.num, timestamp: plan.timestamp }, used,
        s.dropped ? "dropped" : s.completed ? "done" : undefined);   // a ticked box was never «dropped»
      out.push({
        num: s.num, kind: "plan-step", text: s.text, planTitle: plan.title, openedAt: plan.timestamp,
        closedBy: closer?.tag ?? "plan-complete", closedAt: closer?.timestamp, closerText: closer?.content,
        ...(closer?.model ? { closerModel: closer.model } : {}),
      });
    }
  }

  out.sort((a, b) => (b.closedAt ? +new Date(b.closedAt) : 0) - (a.closedAt ? +new Date(a.closedAt) : 0));
  return out;
}
