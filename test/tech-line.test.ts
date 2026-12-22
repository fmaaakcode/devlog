// The top bar's one tech line: every real shape the scanner produces, and the rule
// behind it — the language is never said twice.
import { describe, test, expect } from "bun:test";
// @ts-expect-error — plain browser module, no type declarations
import { techLine } from "../assets/tech-line.js";

describe("techLine", () => {
  test.each([
    ["TypeScript", "", { name: "Bun", version: ">=1.4.5", edition: "TS 7.0.2" }, "TypeScript 7.0.2 · Bun 1.4.5+"],
    ["TypeScript", "Hono 4.13.27", { name: "Bun", version: "", edition: "TS 7" }, "TypeScript 7 · Hono 4.13.27 · Bun"],
    ["TypeScript", "", undefined, "TypeScript"],
    ["JavaScript", "", { name: "Bun", version: "1.3.14" }, "JavaScript · Bun 1.3.14"],
    ["Rust", "Wry (WebView) 0.58.2", { name: "rustc", version: "1.99", edition: "2024" }, "Rust 1.99 · Wry 0.58.2"],
    ["Rust", "", { name: "rustc", version: "", edition: "2024" }, "Rust"],
    ["C++", "Qt 6.8.2", { name: "C++", version: "", edition: "C++23" }, "C++23 · Qt 6.8.2"],
    ["C++", "", { name: "C++", version: "", edition: "c++23" }, "C++23"],
    ["Python", "", { name: "Python", version: "3.14.6" }, "Python 3.14.6"],
    ["Go", "", { name: "Go", version: "1.26.4" }, "Go 1.26.4"],
    ["Unknown", "", undefined, ""],
  ])("%s / %s", (language, framework, runtime, want) => {
    expect(techLine({ language, framework, runtime })).toBe(want);
  });
});
