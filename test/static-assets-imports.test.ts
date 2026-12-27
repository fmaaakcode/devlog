// Every relative ES-module import between dashboard assets must be served.
// The server embeds assets into STATIC_ASSETS (src/static-assets.ts) — a new
// assets/*.js that another module imports but nobody registered 404s, and one
// 404 in the module graph kills the WHOLE dashboard silently (the phone-
// notifications panel shipped exactly that way until a headless check caught it).

import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STATIC_ASSETS, STATIC_HTML } from "../src/static-assets";

const ASSETS = join(import.meta.dir, "..", "assets");

test("every asset imported by another asset is registered in STATIC_ASSETS", () => {
  const missing: string[] = [];
  for (const f of readdirSync(ASSETS).filter(n => n.endsWith(".js"))) {
    const src = readFileSync(join(ASSETS, f), "utf8");
    for (const m of src.matchAll(/\bfrom\s+["']\.\/([\w.-]+\.js)["']|\bimport\(\s*["']\.\/([\w.-]+\.js)["']/g)) {
      const dep = m[1] || m[2];
      if (!STATIC_ASSETS[dep]) missing.push(`${f} → ${dep}`);
    }
  }
  expect(missing).toEqual([]);
});

test("every /assets/ file an HTML page references is registered in STATIC_ASSETS", () => {
  const ROOT = join(import.meta.dir, "..");
  const missing: string[] = [];
  for (const f of readdirSync(ROOT).filter(n => n.endsWith(".html"))) {
    const src = readFileSync(join(ROOT, f), "utf8");
    for (const m of src.matchAll(/(?:src|href)="\/assets\/([\w.-]+)"/g)) if (!STATIC_ASSETS[m[1]]) missing.push(`${f} → ${m[1]}`);
  }
  expect(missing).toEqual([]);
});

test("every page the server serves shows the DevLog tab icon", () => {
  for (const [name, html] of Object.entries(STATIC_HTML)) {
    expect(`${name}: ${html.includes('<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">')}`).toBe(`${name}: true`);
  }
  expect(STATIC_ASSETS["favicon.svg"].mime).toBe("image/svg+xml");
});
