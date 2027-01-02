// doc:* routing for the /api/tags pipeline — extracted from tags-service.ts
// (file-size budget) when the silent-failure fix landed (F-2.46).
//
// A doc tag is never stored in tags.json: its whole record is the .md/.html it
// writes. So a failed write used to leave NO trace anywhere — console.error on
// the server, nothing on the hook, and the model carried on believing the
// document existed. Every failure here now pushes a rejection, which rides both
// the /api/tags response (same turn) and the next SessionStart.

import type { DevLogData } from "./types";
import { appendDoc, HalfSavedError, writeDoc } from "./doc-store";
import { pathsEqual } from "./path-utils";
import { pushRejection } from "./tags-service";
import { registerPlan } from "./plan-sync";
import { isStepClosed } from "./open-items";
import { currentLang } from "./i18n";

const L = <T>(en: T, ar: T): T => (currentLang() === "ar" ? ar : en);

/**
 * Render a doc:* tag to .md + .html under the project's .devlog/docs/, and (for
 * doc:plan with checkboxes) register/update the matching PlanEntry. Rejects when
 * body.cwd doesn't match the server-recorded project path (never trust the
 * client to pick an arbitrary writable doc root).
 */
export async function handleDocTag(
  entry: { tag: string },
  rawContent: string,
  data: DevLogData,
  project: string,
  effectiveCwd: string,
): Promise<void> {
  const projectPath = data.projects[project]?.path;
  if (!projectPath || !effectiveCwd || !pathsEqual(projectPath, effectiveCwd)) {
    pushRejection(data, project, "cwd-mismatch",
      `\`-(${entry.tag})\` rejected — registered='${projectPath ?? "(none)"}' vs effectiveCwd='${effectiveCwd || ""}'`);
    return;
  }
  const docType = entry.tag.slice(4); // "report"|"analysis"|...|"update"
  try {
    const result = (docType === "update")
      ? await appendDoc(projectPath, project, rawContent)
      : await writeDoc(projectPath, project, docType, rawContent);
    // doc:plan with checkboxes → register/update a PlanEntry so the dashboard's
    // plan tracker and -(done)/-(dropped) wiring work against the same source of
    // truth as the rendered .md/.html.
    // A plan already tracked is updated even when the new body has no checkboxes:
    // skipping it left the removed steps open forever, with no line to tick.
    if (result.type === "plan" && (result.steps.some(s => !s.sample) || data.plans.some(p => pathsEqual(p.file_path, result.mdPath)))) {
      registerPlan(data, project, result.slug, result.steps, result.mdPath);
    }
    // The same name written as another type is no plan any more: its open steps
    // had no line left to tick and stayed open for good. Closed ones are history.
    const former = result.type === "plan" ? undefined : data.plans.find(p => p.project === project && pathsEqual(p.file_path, result.mdPath));
    const left = former?.steps.filter(s => !isStepClosed(s)) ?? [];
    if (former && left.length) {
      former.steps = former.steps.filter(isStepClosed);
      former.updatedAt = new Date().toISOString();
      const names = left.map(s => (s.num ? `#${s.num}` : s.text)).join(", ");
      pushRejection(data, project, "plan-replaced", L(
        `The document WAS written. It replaced a plan, so the plan's open steps are gone from the open list: ${names}. If any is still to do, open it with -(todo).`,
        `المستند كُتب. حلّ محل خطة، فخرجت خطواتها المفتوحة من قائمة المفتوح: ${names}. إن بقي منها شيء مطلوب فافتحه بـ-(todo).`));
    }
    if (result.recovered !== undefined) {
      pushRejection(data, project, "doc-index-recovered", L(
        `The document WAS written. The project's document list (.devlog/docs/index.json) was damaged: DevLog kept a copy beside it and rebuilt the list from the documents (${result.recovered} found). Tell the user.`,
        `المستند كُتب. قائمة مستندات المشروع (‎.devlog/docs/index.json) كانت تالفة: احتفظ DevLog بنسخة منها بجانبها وأعاد بناءها من المستندات نفسها (وُجد ${result.recovered}). أخبر المستخدم.`));
    }
  } catch (e) {
    // Body over MAX_DOC_BYTES, `doc:update` on a name that does not exist, a
    // project without a docs folder, a disk error — all used to end here in
    // silence (F-2.46). The document the model believes it wrote does not exist;
    // say so where the model can hear it.
    const why = (e as Error)?.message || String(e);
    console.error(`[/api/tags doc] error:`, why);
    const name = rawContent.split(/\r?\n/)[0].trim().slice(0, 60);
    if (e instanceof HalfSavedError) {
      pushRejection(data, project, "doc-half-saved", L(
        `\`-(${entry.tag}) ${name}\`: the text WAS saved, its page or the document list was not (${why}). Do NOT re-emit it: DevLog completes it with the next document written here. Tell the user.`,
        `\`-(${entry.tag}) ${name}\`: النص حُفظ، ولم تُحفظ صفحته أو قائمة المستندات (${why}). لا تعد إرساله: يكمله DevLog مع أول مستند يُكتب هنا. أخبر المستخدم.`));
      return;
    }
    pushRejection(data, project, "doc-failed", L(
      `\`-(${entry.tag}) ${name}\` was NOT written: ${why}. Nothing changed on disk — fix the cause and re-emit it.`,
      `\`-(${entry.tag}) ${name}\` لم يُكتَب: ${why}. لم يتغيّر شيء على القرص — عالج السبب وأعد إصداره.`));
  }
}
