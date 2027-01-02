// The entry stage that closes plan steps — one row of ENTRY_STAGES, extracted
// from tags-entry-stages.ts (file-size budget). The closing itself is plan-sync.

import type { EntryStage } from "./tags-entry-stages";
import type { TagEntry } from "./types";
import { closePlanStepByNum, syncPlanSteps } from "./plan-sync";
import { pushRejection } from "./tags-service";
import { currentLang } from "./i18n";

const L = <T>(en: T, ar: T): T => (currentLang() === "ar" ? ar : en);

// -(done)/-(dropped) → close matching plan step(s). Runs BEFORE the
// store: a bare `Pn` bulk-close is expanded into one closure per
// closed step — each stored as the step's resolved text and echoed
// with its #N — so the log never records an opaque phase literal
// («done P1» ×4 in the SNIP audit read as nothing; directive
// 2026-07-27: every stored closure reads by its item, like `#N`).
export const PLAN_STEP_STAGE: EntryStage = {
  key: "plan-step-closure",
  applies: ({ tag }) => tag === "done" || tag === "dropped",
  async run(ctx) {
    const { entry, tag, data, project } = ctx;
    // A number names ONE thing. An item leaves every plan alone, even when a
    // step carries the same words or the item's text mentions a phase.
    if (ctx.closureTarget) {
      if (ctx.closureTarget.kind === "step") await closePlanStepByNum(tag, ctx.closureTarget.num, data, project);
      return;
    }
    const expansion = await syncPlanSteps(tag, ctx.content, data, project);
    if (expansion === "refused") return "stop";
    if (!expansion) return;
    if (!expansion.steps.length) {
      // Bare phase with nothing open: storing the literal would be
      // pure junk — skip it and tell Claude instead of staying silent.
      pushRejection(data, project, "empty-phase", L(
        `\`-(${tag}) ${expansion.phase}\` — no open steps in that phase (wrong code, or already closed). Nothing stored.`,
        `\`-(${tag}) ${expansion.phase}\` — لا خطوات مفتوحة في هذا الطور (رمز خاطئ أو أُغلق سابقاً). لم يُخزَّن شيء.`));
      return "stop";
    }
    for (const s of expansion.steps) {
      const stepEntry: TagEntry = {
        id: crypto.randomUUID(),
        project,
        tag,
        content: s.text,
        session_id: ctx.sessionId,
        timestamp: new Date().toISOString(),
        ...(typeof s.num === "number" ? { closes: [s.num] } : {}),
      };
      if (typeof entry.model === "string" && entry.model.trim()) stepEntry.model = entry.model.trim().slice(0, 80);
      if (typeof entry.context === "string" && entry.context.trim()) stepEntry.context = entry.context.trim().slice(0, 2000);
      if (ctx.touchedFiles.length) stepEntry.files = ctx.touchedFiles;
      data.tags.push(stepEntry);
      ctx.storedEntries.push({ tag, content: s.text, id: stepEntry.id });
      if (typeof s.num === "number") {
        ctx.closed.push({ num: s.num, text: s.text.slice(0, 100) });
        ctx.closedInBatch.add(s.num);
      }
    }
    return "stop";
  },
};
