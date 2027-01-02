/**
 * Closure check — given the tags emitted in a single response + the project's
 * still-open items (todos, bugs, security, plan steps), detect `-(built)` /
 * `-(refactor)` content that fuzzy-matches an open item without a matching
 * `-(done) #N` / `-(bug fix) #N` / `-(security fix) #N` closure.
 *
 * Pure: no I/O, no globals. parse-tags.js wraps this around the live data.
 */

import { clip } from "./clip";
import { currentLang, type Lang } from "./i18n";
import { CLOSURE_TAGS, closerRefs } from "./open-items";

const STOPWORDS = new Set([
  // ar
  "في", "من", "إلى", "على", "عن", "مع", "بعد", "قبل", "هذا", "هذه", "ذلك", "كل",
  "ما", "لا", "لم", "بدون", "بين", "عند", "حسب", "كان", "صار", "يصير", "أن", "إن",
  // en
  "the", "a", "an", "of", "in", "on", "for", "to", "and", "or", "with", "without",
  "is", "be", "was", "are", "by", "as", "at", "from", "this", "that", "into",
]);

function tokenize(s: string): Set<string> {
  if (!s) return new Set();
  // Strip code spans, version numbers, file paths, common noise.
  const cleaned = s
    .replace(/`[^`]*`/g, " ")
    .replace(/\bv?\d+(\.\d+){1,3}\b/g, " ")
    .replace(/[/\\]/g, " ")
    .replace(/[#`*_<>(){}[\],.;:!?"'—–-]/g, " ")
    .toLowerCase();
  const toks = cleaned.split(/\s+/).filter(t =>
    t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t)
  );
  return new Set(toks);
}

// «Not done», as opposed to «does not misbehave any more»: «لم يعد» and a present-tense
// "does not" describe a fix, so neither counts.
const NOT_DONE = new RegExp([
  String.raw`(?<!\p{L})[وف]?(?:لم|لن)(?!\p{L})(?!\s+[يتنأ]عد(?!\p{L}))`,
  String.raw`\b(?:is|are)\s+not\s+(?:yet\s+)?(?:done|implemented|finished|complete|ready|started)\b`,
  String.raw`(?<!\b(?:is|are|do|does|can|could|will|would|must|should)\s+)\b(?:not|never)\b`,
  String.raw`\b(?:did|have|has|was|were)n['’]?t\b`,
].join("|"), "iu");
// One capture group around it all: split() then keeps the separators, and text that
// negates nothing is matched exactly as written.
const CLAUSE_END = /([،؛;:,\n()—–]|[.!?](?=\s|$)|\s(?=[وف](?:لم|لن)\s)|\b(?:and|but|then)\b|(?<!\p{L})و?(?:لكن|ثم|بل)(?!\p{L}))/iu;

/** The work text without what it says was NOT done. The negated part is what follows
 *  the marker («لم أنفذ تصدير الفواتير»), or the whole clause when little follows it
 *  («تصدير الفواتير لم يُنفَّذ»). Shared words there are no sign of finished work. */
function doneTokens(work: string): Set<string> {
  return tokenize(work.replace(/`[^`]*`/g, " ").split(CLAUSE_END).map(clause => {
    const m = NOT_DONE.exec(clause);
    if (!m) return clause;
    return tokenize(clause.slice(m.index + m[0].length)).size >= 3 ? clause.slice(0, m.index) : "";
  }).join(""));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface ResponseTag {
  tag: string;
  content: string;
}

export interface OpenItem {
  num: number;
  tag: string;        // "todo" | "bug found" | "security" | "security:own" | "security:dep" | "plan-step"
  content: string;
  planTitle?: string;
  openedAt?: string;
}

/** An item closed moments ago: the work may be ITS work, not an open twin's. */
export interface ClosedRef { num?: number; text: string; closedAt?: string }

export interface ClosureMatch {
  built: string;        // the built/refactor content
  item: OpenItem;
  confidence: number;
  strength: "strong" | "weak";
}

export interface ClosureCheckResult {
  unclosed: ClosureMatch[];   // strong matches without closure
  warnings: ClosureMatch[];   // weak matches without closure
  closuresEmitted: number[];  // #N references found in this response's closures
}

const STRONG_THRESHOLD = 0.5;
const WEAK_THRESHOLD = 0.25;
const MIN_SHARED_TOKENS = 3;

const WORK_TAGS = new Set(["built", "refactor"]);

function extractClosureNums(entries: ResponseTag[]): number[] {
  const nums: number[] = [];
  for (const e of entries) {
    if (!CLOSURE_TAGS.has(e.tag)) continue;
    // Only the leading run closes; «#1 related to #2» leaves #2 open.
    nums.push(...closerRefs(e.content));
  }
  return nums;
}

/** Names in backticks, which tokenize() drops as noise. Both sides naming something and
 *  nothing in common («worker `west`» / «worker `east`») is too doubtful to block on. */
const codeNames = (s: string) => new Set([...(s || "").matchAll(/`([^`\n]+)`/g)].map(m => m[1].trim().toLowerCase()));
const namesDiffer = (a: Set<string>, b: Set<string>) => a.size > 0 && b.size > 0 && ![...a].some(x => b.has(x));

function countSharedTokens(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
}

export function checkClosures(
  responseTags: ResponseTag[],
  openItems: OpenItem[],
  justClosed: ClosedRef[] = [],
): ClosureCheckResult {
  const closuresEmitted = extractClosureNums(responseTags);
  const closedSet = new Set(closuresEmitted);

  const works = responseTags.filter(t => WORK_TAGS.has(t.tag));
  const unclosed: ClosureMatch[] = [];
  const warnings: ClosureMatch[] = [];

  // Pre-tokenize items
  const itemTokens = openItems.map(it => ({
    it, toks: tokenize(it.content),
    // «الزر لم يظهر» is the item's own wording: repeating it is no statement about the work.
    negated: NOT_DONE.test(it.content),
  }));

  for (const w of works) {
    const all = tokenize(w.content), done = doneTokens(w.content);

    let best: { item: OpenItem; conf: number; shared: number } | null = null;
    for (const { it, toks, negated } of itemTokens) {
      if (closedSet.has(it.num)) continue;  // already closed in this response
      const wToks = negated ? all : done;
      const shared = countSharedTokens(wToks, toks);
      if (shared < MIN_SHARED_TOKENS) continue;
      const conf = jaccard(wToks, toks);
      if (!best || conf > best.conf) best = { item: it, conf, shared };
    }
    if (!best) continue;
    const { item, conf } = best;
    // The work describes a just-closed item at least as well: it is accounted for. An item
    // opened AFTER that closure (the same problem back again) is work of its own.
    if (justClosed.some(c => !(item.openedAt && c.closedAt && Date.parse(item.openedAt) > Date.parse(c.closedAt))
      && jaccard(NOT_DONE.test(c.text) ? all : done, tokenize(c.text)) >= conf)) continue;
    if (best.conf >= STRONG_THRESHOLD && !namesDiffer(codeNames(w.content), codeNames(item.content))) {
      unclosed.push({ built: w.content, item: best.item, confidence: best.conf, strength: "strong" });
    } else if (best.conf >= WEAK_THRESHOLD) {
      warnings.push({ built: w.content, item: best.item, confidence: best.conf, strength: "weak" });
    }
  }

  return { unclosed, warnings, closuresEmitted };
}

export function formatClosureMessage(r: ClosureCheckResult, lang: Lang = currentLang()): string {
  if (!r.unclosed.length && !r.warnings.length) return "";
  const ar = lang === "ar";
  const lines: string[] = [];
  const label = (tag: string) => tag === "plan-step" ? (ar ? "خطوة" : "plan-step") : tag;
  if (r.unclosed.length) {
    lines.push(ar
      ? `✗ ${r.unclosed.length} عمل بدون إقفال (تطابق قوي):`
      : `✗ ${r.unclosed.length} work item(s) done but not closed (strong match):`);
    for (const m of r.unclosed) {
      lines.push(`  • -(${label(m.item.tag)}) #${m.item.num}: ${clip(m.item.content, 80)}`);
      lines.push(ar
        ? `    يطابق: -(built) ${clip(m.built, 80)}`
        : `    matches: -(built) ${clip(m.built, 80)}`);
      lines.push(ar
        ? `    أضف: -(${closureTagFor(m.item.tag)}) #${m.item.num}`
        : `    add: -(${closureTagFor(m.item.tag)}) #${m.item.num}`);
    }
  }
  if (r.warnings.length) {
    lines.push(ar
      ? `⚠ ${r.warnings.length} عمل قد يحتاج إقفال (تطابق ضعيف — تجاهل لو غير ذي صلة):`
      : `⚠ ${r.warnings.length} work item(s) that may need closing (weak match — ignore if unrelated):`);
    for (const m of r.warnings) {
      lines.push(`  • #${m.item.num} ${clip(m.item.content, 60)} ↔ ${clip(m.built, 60)}`);
    }
  }
  return lines.join("\n");
}

function closureTagFor(itemTag: string): string {
  if (itemTag === "todo" || itemTag === "plan-step") return "done";
  if (itemTag === "bug found") return "bug fix";
  if (itemTag.startsWith("security")) return "security fix";
  return "done";
}
