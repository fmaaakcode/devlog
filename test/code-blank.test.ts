import { describe, expect, test } from "bun:test";
import { blankCode, dropFences } from "../src/code-blank";
import { nearMissTags, parseTags } from "../src/tag-parser";
import { parseRuleCommands } from "../src/standards";

describe("code-blank: an example never executes", () => {
  for (const f of ["```", "~~~", "~~~~"]) for (const eol of ["\n", "\r\n"]) {
    const msg = ["قبل", `${f}md`, "-(done) #7", "-(release) x", "-(rule:rm) rust #1", "-(bulit) y", f, "-(note) بعد"].join(eol);
    test(`${f} ${JSON.stringify(eol)}: tags and commands inside are not seen, the one after is`, () => {
      expect(parseTags(msg).map(t => t.tag)).toEqual(["note"]);
      expect(parseRuleCommands(msg)).toEqual([]);
      expect(nearMissTags(msg)).toEqual([]);
      expect(blankCode(msg).length).toBe(msg.length);
    });
  }

  test("an unclosed ~~~ and a mid-prose ~~~ swallow nothing", () => {
    expect(parseTags("~~~\n-(done) #7").map(t => t.tag)).toEqual(["done"]);
    expect(parseTags("نص ~~~ هنا\n-(done) #7\nو ~~~ هناك").map(t => t.tag)).toEqual(["done"]);
  });

  test("a longer fence is not closed by a shorter one, and the first opener wins", () => {
    expect(parseTags("~~~~\n~~~\n-(done) #7\n~~~~").length).toBe(0);
    expect(parseTags("~~~\n```\n~~~\n-(done) #7\n```").map(t => t.tag)).toEqual(["done"]);
    expect(parseTags("```\n~~~\n```\n-(done) #7\n~~~").map(t => t.tag)).toEqual(["done"]);
  });

  test("two ~~~ blocks: the text between them stays live", () => {
    expect(parseTags("~~~\na\n~~~\n-(done) #7\n~~~\nb\n~~~").map(t => t.tag)).toEqual(["done"]);
    expect(dropFences("x\n~~~\na\n~~~\ny")).toBe("x\n\ny");
  });
});
