// The newest MATURE release of a project's runtime tool (#1256) — the same
// 7-day rule the dependency advisor applies (dep-check.ts maturedVersion), so
// the header's runtime dropdown never suggests a release younger than a week.
//
// A newer one still inside that week comes along as `fresh`, with the days left:
// saying nothing made the page look as if it had missed the release.
//
// Only real toolchains with a dated release history are covered: Bun (its npm
// package mirrors every release) and rustc (rust-lang/rust GitHub releases).
// Node and Go are left out: Node's CI pins name an LTS major on purpose, and
// go.dev publishes no dates — a "behind" there would be noise or a guess.
//
// What the dropdown JUDGES against this is decided client-side: exact pins only
// (the CI version, this machine). A declared minimum — `engines`, Cargo's
// `rust-version` — is never pushed to the newest release (#1112).

import { maturedVersion, ageDays, RULE_MIN_AGE_DAYS } from "./dep-check";
import { isVersionBehind } from "./registry";
import { versionHistory } from "./registry";
import { registryCheckDisabled } from "./check-flags";

const SOURCES: Record<string, [eco: string, name: string]> = {
  Bun: ["npm", "bun"],
  rustc: ["rust-toolchain", "rustc"],
};

export interface MatureToolchain {
  version: string | null; date: string | null; days: number | null;
  fresh?: { version: string; days: number; wait: number };
}

export async function matureToolchain(tool: string): Promise<MatureToolchain> {
  const src = SOURCES[tool];
  if (!src || registryCheckDisabled()) return { version: null, date: null, days: null };
  const history = await versionHistory(src[0], src[1]);
  const hit = maturedVersion(history);
  const top = history[0], age = top ? ageDays(top.date) : null;
  const isFresh = age != null && age < RULE_MIN_AGE_DAYS && (!hit || isVersionBehind(hit.version, top.version));
  return {
    version: hit?.version ?? null, date: hit?.date ?? null, days: hit ? ageDays(hit.date) : null,
    ...(isFresh ? { fresh: { version: top.version, days: Math.max(0, age), wait: RULE_MIN_AGE_DAYS - Math.max(0, age) } } : {}),
  };
}
