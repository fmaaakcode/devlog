// «أضفت توثيقًا ولم أنفذ تصدير الفواتير» was read as the export being done: shared words
// raise the match even when the sentence says the work did NOT happen, and the turn was
// blocked until Claude closed it falsely (external review, batch 58 #5).
import { describe, expect, test } from "bun:test";
import { checkClosures } from "../src/closure-check";

const verdict = (built: string, item: string) => {
  const r = checkClosures([{ tag: "built", content: built }], [{ num: 1, tag: "todo", content: item }]);
  return r.unclosed.length ? "blocks" : r.warnings.length ? "warns" : "silent";
};
const AR = "تصدير فواتير العملاء الشهرية", EN = "export monthly customer invoices";

describe("work the sentence says was not done", () => {
  for (const [built, item] of [
    [`أضفت توثيقًا ولم أنفذ ${AR}`, AR],
    [`أضفت توثيقًا، ${AR} لم يُنفَّذ بعد`, AR],
    [`أضفت توثيقًا لكن لم ننجز ${AR}`, AR],
    [`added docs but did not ${EN}`, EN],
    [`Added docs. I didn't ${EN}`, EN],
    [`added docs, ${EN} not done yet`, EN],
    [`added docs, ${EN} is not implemented`, EN],
    [`added docs; have not implemented ${EN}`, EN],
    [`added docs, haven’t implemented ${EN}`, EN],
  ]) test(built, () => expect(verdict(built, item)).toBe("silent"));
});

describe("work that was done still blocks", () => {
  for (const [built, item] of [
    [AR, AR],
    [`${AR} ولم أختبره على الجوال`, AR],                       // the export is done; the test is not
    [`${EN}, not tested on mobile`, EN],
    [`${EN} and did not touch the schema`, EN],
    [`لم أغيّر المخطط. ${AR}`, AR],
    ["زر الحفظ لم يعد يكرر إرسال الطلب", "زر الحفظ يكرر إرسال الطلب"],      // «no longer» is a fix
    ["retry button does not fire twice on slow network", "retry button does not fire twice on slow network"],   // the item's own wording
    ["retry button does not fire twice on slow network now", "retry button fire twice on slow network"],
    ["زر التصدير لم يظهر للعملاء الجدد", "زر التصدير لم يظهر للعملاء الجدد"],
    ["export `not` operator monthly customer invoices", EN],     // inside code it is a name
  ]) test(built, () => expect(verdict(built, item)).toBe("blocks"));
});
