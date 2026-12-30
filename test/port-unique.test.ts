// Test files run in parallel parts, so two files on one port answer each other:
// security-alert-e2e once read a page served by ensure-server-hook. Every port a
// file listens on belongs to that file alone.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("no two test files listen on the same port", () => {
  const owners = new Map<string, Set<string>>();
  for (const f of readdirSync(import.meta.dir).filter(n => n.endsWith(".ts"))) {
    const code = readFileSync(join(import.meta.dir, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
    for (const m of code.matchAll(/(?:\bport\w*\s*[=:]\s*|_PORT\w*\s*[=:]\s*"?|startServer\([^,\n]+,\s*)(1\d{4})\b/gi)) {
      if (/dead_port\s*=\s*$/i.test(m[0].slice(0, -5))) continue;   // nothing listens there on purpose
      owners.set(m[1], (owners.get(m[1]) ?? new Set()).add(f));
    }
  }
  expect(owners.size).toBeGreaterThan(50);   // the pattern still finds them
  expect([...owners].filter(([, files]) => files.size > 1).map(([p, files]) => `${p}: ${[...files].join(", ")}`)).toEqual([]);
});
