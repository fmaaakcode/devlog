import { hiddenLines } from "./md-lines";
import type { PlanStep } from "./types";

// Parser for Claude Code's *Exit Plan Mode* output saved at
// `~/.claude/plans/*.md`. These plans use a different convention than
// `-(doc:plan)` — they're written by the Claude harness with `### N.`
// numbered headings, no GFM checkboxes. Ingested by the Stop hook
// (parse-tags.js → /api/plan).
//
// For trackable user-defined plans emitted as `-(doc:plan)`, see
// `extractCheckboxes()` in `doc-store.ts` (GFM `- [ ]` style). The two
// formats co-exist intentionally because they come from different
// sources — don't merge them into one parser.
export function parsePlanMarkdown(content: string): { title: string; steps: Array<PlanStep & { sample?: true }> } {
  const lines = content.split("\n"), hidden = hiddenLines(lines);
  let title = "";
  const steps: Array<PlanStep & { sample?: true }> = [];

  for (const [i, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!title && !hidden.has(i) && /^#{1,2}\s+/.test(trimmed)) {
      title = trimmed.replace(/^#{1,2}\s+/, "");
      continue;
    }
    if (/^###\s+\d/.test(trimmed)) {
      const text = trimmed.replace(/^###\s+/, "").replace(/^\d+\.\s*/, "");
      const completed = /✅|☑|~~/.test(trimmed);
      // In a code block or a comment it is an example: `sample` keeps it out of new
      // plans and in the ones that already track it (registerPlan).
      steps.push({ text, completed, ...(hidden.has(i) ? { sample: true as const } : {}) });
    }
  }

  // English fallback on purpose (audit C4): this title is STORED on the plan
  // record, so a hardcoded Arabic default leaked past the i18n policy and no
  // later language switch could fix it.
  return { title: title || "Untitled plan", steps };
}
