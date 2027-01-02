// The Stop hook's post-POST closure check, extracted from parse-tags.ts (file-size
// budget) when its per-turn dedup landed (#1041).
//
// After the batch is persisted, ask the server for items STILL open. Any
// `-(built)`/`-(refactor)` in this response that fuzzy-matches an open item
// without a closure → warn, and block once so Claude addresses it before the
// turn ends. Skip with DEVLOG_CLOSURE_CHECK=0.
//
// ONCE PER TURN (#1041): every other block in the hook is gated by the turn
// ledger, this one was not — and a continuation re-reads the same `built` lines,
// so a false positive (a build about the same topic as an open todo, without
// finishing it) blocked EVERY continuation until the model closed or dropped the
// item falsely, or disabled the check. A guard that pushes toward the forgery it
// exists to prevent is worse than none; it now speaks once, like its siblings.

export interface ClosureCheckCtx {
  server: string;
  cwd: string;
  entries: Array<{ tag: string; content: string }>;
  log: (line: string) => Promise<void> | void;
  L: (en: string, ar: string) => string;
  feedback: string[];
  flushBlock: (key: "closure-check") => Promise<never>;
  shouldServeAsk: (command: string) => Promise<boolean>;
  markAskServed: (command: string) => Promise<void>;
  /** Per-call cap under the hook's remaining wall-clock budget (#1042). */
  budget?: (wantMs: number) => number;
}

/** How far back a closure still counts as part of the work being reported. */
const JUST_CLOSED_MS = 60 * 60 * 1000;

/** Items closed within the last hour, read back from the record: a continuation re-reads
 *  the turn's `built` lines after the closers were already sent, so this reply's own
 *  answer cannot be the source. Unreadable = none, and the check judges as before. */
async function justClosed(ctx: ClosureCheckCtx): Promise<Array<{ num?: number; text: string; closedAt?: string }>> {
  try {
    const res = await fetch(`${ctx.server}/api/closed-items?cwd=${encodeURIComponent(ctx.cwd)}&limit=100`, {
      signal: AbortSignal.timeout(ctx.budget?.(3000) ?? 3000),
    });
    const { items } = await res.json() as { items?: Array<{ num?: number; text?: string; closedAt?: string }> };
    return (items ?? []).filter((it): it is { num?: number; text: string; closedAt: string } =>
      typeof it.text === "string" && Date.now() - Date.parse(it.closedAt || "") < JUST_CLOSED_MS);
  } catch (e) {
    await ctx.log(`closure-check: closed list unavailable (${(e as Error).message})`);
    return [];
  }
}

export async function runClosureCheck(ctx: ClosureCheckCtx): Promise<void> {
  if (!ctx.cwd || process.env.DEVLOG_CLOSURE_CHECK === "0") return;
  // A note that does not block is also said once per turn (#1306): the same words
  // came back after every reply of it. A different note still gets through.
  const note = async (text: string) => {
    const key = `closure-note:${Bun.hash(text).toString(36)}`;
    if (!(await ctx.shouldServeAsk(key))) return;
    await ctx.markAskServed(key);
    ctx.feedback.push(`\n[devlog closure-check]\n${text}\n`);
  };
  try {
    const openRes = await fetch(`${ctx.server}/api/open-items?cwd=${encodeURIComponent(ctx.cwd)}`, {
      signal: AbortSignal.timeout(ctx.budget?.(3000) ?? 3000),
    });
    if (!openRes.ok) { await ctx.log(`closure-check: open list unavailable (HTTP ${openRes.status}) — skipped, not judged`); return; }
    const { items = [], reason } = await openRes.json() as { items?: Array<{ upcoming?: boolean }>; reason?: string };
    // `cwd-mismatch` (#1065 / F-4.80): this folder is not the registered
    // project's path, so the empty list means "cannot see", not "nothing open".
    // Say so on the feedback channel instead of silently judging against zero.
    if (reason) {
      await ctx.log(`closure-check: open list unknown (${reason}) — skipped`);
      await note(ctx.L(
        `⚠ open items not checked: ${reason === "cwd-mismatch" ? "this folder is not the registered path of its project" : reason} — run from the project root so closures can be verified.`,
        `⚠ لم تُفحص المفتوحات: ${reason === "cwd-mismatch" ? "هذا المجلد ليس المسار المسجَّل لمشروعه" : reason} — نفّذ من جذر المشروع ليمكن التحقق من الإغلاقات.`));
      return;
    }
    const mod = await import("./closure-check");
    // «قادمة» items never trigger the built-without-closure block — they
    // can still be closed explicitly by #N whenever the work happens.
    const open = items.filter(it => !it.upcoming) as never;
    let result = mod.checkClosures(ctx.entries, open);
    if (result.unclosed.length || result.warnings.length) result = mod.checkClosures(ctx.entries, open, await justClosed(ctx));
    await ctx.log(`closure-check: unclosed=${result.unclosed.length} warnings=${result.warnings.length}`);
    if (!result.unclosed.length && !result.warnings.length) return;
    const msg = mod.formatClosureMessage(result);
    if (!result.unclosed.length) {
      await note(msg);
      return;
    }
    if (!(await ctx.shouldServeAsk("closure-check"))) {
      await ctx.log("closure-check: already blocked this turn — not blocking again");
      return;
    }
    await ctx.markAskServed("closure-check");
    ctx.feedback.push(`\n[devlog closure-check]\n${msg}\n`);
    // Block: Claude sees the feedback and must respond again.
    await ctx.flushBlock("closure-check");
  } catch (e) {
    await ctx.log(`closure-check error: ${(e as Error).message}`);
  }
}
