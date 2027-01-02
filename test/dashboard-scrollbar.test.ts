// Chromium 121+ ignores every ::-webkit-scrollbar rule on an element that has
// scrollbar-width or scrollbar-color, so the standard properties must reach
// Firefox only (#1585). Measured in Edge: 10px unguarded, 4px guarded.
import { expect, test } from "bun:test";
import { join } from "node:path";

test("standard scrollbar properties stay inside the Firefox-only @supports block", async () => {
  const css = (await Bun.file(join(import.meta.dir, "..", "assets", "dashboard.css")).text())
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const guard = /@supports not selector\(::-webkit-scrollbar\)\s*\{(?:[^{}]*\{[^{}]*\})*\s*\}/;
  expect(css.match(guard)?.[0]).toContain("scrollbar-width: thin");
  expect(css.replace(guard, "")).not.toMatch(/scrollbar-(?:width|color)\s*:/);
  expect(css).toMatch(/::-webkit-scrollbar\s*\{\s*width: 4px; height: 4px;/);
});
