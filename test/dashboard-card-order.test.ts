// The arrangement of the project view's cards (assets/dashboard-cards.js): what is
// read back from the browser is always usable. The page itself is ui-smoke's G.
import { describe, expect, test } from "bun:test";
// @ts-expect-error — browser module, no types
import { normalize, swapped } from "../assets/dashboard-cards.js";

const all: string[] = normalize(null).order;

describe("card arrangement", () => {
  test("nothing stored, or nonsense: the original order with every card shown", () => {
    for (const raw of [null, undefined, 5, "x", {}, { order: "x", hidden: 3 }]) expect(normalize(raw)).toEqual({ order: all, hidden: [] });
    expect(all).toHaveLength(8);
  });
  test("unknown and repeated cards are dropped, a missing one goes last", () => {
    const st = normalize({ order: ["cardTags", "gone", "cardTags", ...all.filter(c => c !== "cardTags" && c !== "cardTree")], hidden: ["gone", "cardDocs", "cardDocs"] });
    expect(st.order[0]).toBe("cardTags");
    expect(st.order.at(-1)).toBe("cardTree");
    expect([...st.order].sort()).toEqual([...all].sort());
    expect(st.hidden).toEqual(["cardDocs"]);
  });
  test("never an empty page", () => {
    expect(normalize({ order: all, hidden: all }).hidden).toEqual([]);
  });
  test("a swap moves two cards and nothing else", () => {
    const st = swapped({ order: all, hidden: ["cardDocs"] }, all[0], all[7]);
    expect(st.order).toEqual([all[7], ...all.slice(1, 7), all[0]]);
    expect(st.hidden).toEqual(["cardDocs"]);
  });
});
