// #1434: a deferral naming 38 items was cut at the 200-char headline cap — five
// were lost and the last number became «#1», while the release guard had read the
// whole line and let the release through.
import { expect, test } from "bun:test";
import { leadingNums } from "../src/data";
import { enforceAtomicContent } from "../src/tags-service";

test("a long run of numbers survives the headline cap; the text after it is still capped", () => {
  const nums = Array.from({ length: 60 }, (_, i) => 1300 + i);
  const run = nums.map(n => `#${n}`).join(" ");
  for (const tag of ["upcoming", "done"]) expect(leadingNums(enforceAtomicContent(tag, run))).toEqual(nums);
  expect(enforceAtomicContent("done", `${run} ${"x".repeat(500)}`).length).toBe(run.length + 200);
  expect(enforceAtomicContent("todo", "x".repeat(500))).toHaveLength(200);
});
