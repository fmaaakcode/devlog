// The entry stage that refuses a TEXT closer fitting open items of two kinds — one
// row of ENTRY_STAGES, in its own file for the file-size budget. Each resolver
// (todos, bugs, plan steps) matches text on its own, so one `-(dropped) X` withdrew
// a todo and a bug together and said nothing about either.
//
// Items of ONE kind sharing a text are left to the text path: the vulnerability
// sweep closes its repeated reports that way, and they are the same thing said twice.

import { currentLang } from "./i18n";
import { CLOSER_KINDS, leadingNums, normalizeTagContent, openBugs, openPlanSteps, openTodos, singleHashNum } from "./open-items";
import type { EntryStage } from "./tags-entry-stages";
import { pushRejection } from "./tags-service";

const L = (en: string, ar: string) => (currentLang() === "ar" ? ar : en);

export const AMBIGUOUS_TEXT_STAGE: EntryStage = {
  key: "ambiguous-text",
  // Security shares no closer verb with the other kinds, so it can never be a side here.
  applies: ({ tag }) => !!CLOSER_KINDS[tag] && tag !== "security fix",
  run({ tag, content, data, project }) {
    const text = normalizeTagContent(content);
    if (!text || leadingNums(content).length || singleHashNum(content) !== null) return;
    const tags = data.tags.filter(t => t.project === project);
    const kinds = CLOSER_KINDS[tag];
    const fits = [
      { name: L("todo", "مهمة"), items: kinds.includes("todo") ? openTodos(tags).map(t => ({ num: t.num, text: t.content })) : [] },
      { name: L("bug", "بلاغ"), items: kinds.includes("bug found") ? openBugs(tags).map(t => ({ num: t.num, text: t.content })) : [] },
      { name: L("plan step", "خطوة خطة"), items: kinds.includes("todo") ? openPlanSteps(data, project) : [] },
    ].map(k => ({ ...k, items: k.items.filter(i => normalizeTagContent(i.text) === text) })).filter(k => k.items.length);
    if (fits.length < 2) return;
    const list = fits.flatMap(k => k.items.map(i => `${k.name} ${i.num === undefined ? L("(no number)", "(بلا رقم)") : `#${i.num}`}`)).join(L(", ", "، "));
    pushRejection(data, project, "ambiguous-text", L(
      `\`-(${tag}) ${content.slice(0, 80)}\` was NOT applied: this text fits more than one open item (${list}), so nothing was closed. Name the one you mean: \`-(${tag}) #N\`.`,
      `\`-(${tag}) ${content.slice(0, 80)}\` لم يُطبَّق: هذا النص يطابق أكثر من عنصر مفتوح (${list})، فلم يُغلق شيء. سمِّ المقصود برقمه: \`-(${tag}) #N\`.`));
    return "stop";
  },
};
