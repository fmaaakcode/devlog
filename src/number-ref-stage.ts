// The entry stage that refuses a closer (or a deferral) aimed at a number that is
// not whole — one row of ENTRY_STAGES, in its own file for the file-size budget.
// It runs before pairing and storing: `-(done) #1abc` must neither close #1, nor be
// paired with an item opened in the same reply, nor be stored as a text closure.

import { currentLang } from "./i18n";
import { brokenNumRef, CLOSURE_TAGS } from "./open-items";
import type { EntryStage } from "./tags-entry-stages";
import { pushRejection } from "./tags-service";

export const NUMBER_REF_STAGE: EntryStage = {
  key: "number-ref",
  applies: ({ tag }) => CLOSURE_TAGS.has(tag) || tag === "upcoming",
  run({ tag, content, data, project }) {
    const ref = brokenNumRef(content);
    if (!ref) return;
    pushRejection(data, project, "broken-number", currentLang() === "ar"
      ? `\`-(${tag}) ${content.slice(0, 80)}\` لم يُطبَّق: «${ref}» ليس رقمًا كاملًا، فلم يُغلق شيء ولم يُؤجَّل. اكتب الرقم وحده وبعده مسافة: \`#N السبب\`. لأكثر من عنصر: \`#N #M\`.`
      : `\`-(${tag}) ${content.slice(0, 80)}\` was NOT applied: «${ref}» is not a whole number, so nothing was closed or deferred. Write the number alone, then a space: \`#N reason\`. Several items: \`#N #M\`.`);
    return "stop";
  },
};
