// Which stored scan result belongs to which library. A Tauri project can depend on
// npm's `demo` and the crate `demo`; results were stored under the bare name, so
// the one scanned last stood for both and a vulnerable library could read as safe.
//
// A name found in ONE registry keeps its plain key, so stored projects need no
// migration. When a second registry brings the same name, each gets its own
// `eco:name` key and the plain key holds the WORSE of them, for the callers that
// only know a name (the text of an old tag).
//
// assets/lib-verdict.js is the browser's copy of addVerdict and verdictOf (that
// folder is served as is); test/lib-verdict.test.ts holds the two together.

import type { VulnResult } from "./types";

type Verdicts = Record<string, VulnResult>;

const SEVERITY = ["none", "low", "moderate", "high", "critical"];
const badness = (v: VulnResult): number =>
  v.icon === "warning" || v.icon === "x" || v.vulns > 0 ? 10 + SEVERITY.indexOf(v.severity || "none") : v.isLatest === false ? 1 : 0;

/** Store one result without covering a same-named library of another registry. */
export function addVerdict(map: Verdicts, name: string, v: VulnResult): void {
  const cur = map[name];
  if (!cur?.eco || !v.eco || cur.eco === v.eco) {
    map[name] = v;
    return;
  }
  map[`${cur.eco}:${name}`] ??= cur;
  map[`${v.eco}:${name}`] = v;
  if (badness(v) > badness(cur)) map[name] = v;
}

/** The result for `name` in registry `eco`; undefined when the only one stored is
 *  another registry's. Without an `eco`, the worst one under that name. */
export function verdictOf(map: Verdicts | undefined, name: string, eco?: string): VulnResult | undefined {
  const own = eco ? map?.[`${eco}:${name}`] : undefined;
  if (own) return own;
  const plain = map?.[name];
  return plain && eco && plain.eco && plain.eco !== eco ? undefined : plain;
}

/** Every stored result once, with its library's own name. */
export function verdictList(map: Verdicts): [string, VulnResult][] {
  const out: [string, VulnResult][] = [];
  for (const [key, v] of Object.entries(map)) {
    if (v.eco && map[`${v.eco}:${key}`]) continue;   // the plain copy of a split name
    const name = v.eco && key.startsWith(`${v.eco}:`) ? key.slice(v.eco.length + 1) : key;
    out.push([map[name] ? name : key, v]);
  }
  return out;
}

/** The declared version of that library, preferring the same registry. */
export function versionOf(libs: { name: string; version: string; eco?: string }[], name: string, eco?: string): string {
  const named = libs.filter(l => l.name === name);
  return (named.find(l => l.eco && l.eco === eco) ?? named.at(-1))?.version || "";
}
