// Manifest toolchain check (P2) — verifies a language manifest pins the NEWEST
// toolchain EDITION. This is the LANGUAGE half of the freshness model: a
// language edition takes the absolute latest with NO cooldown (newest = best),
// unlike third-party libraries which get the 7-day maturity window (dep-check.ts).
//
// `rust-version` is deliberately NOT judged (#1112): it declares the MINIMUM
// rustc the crate supports (MSRV), not the toolchain the project builds with —
// that lives in rust-toolchain.toml. Pushing it to the newest stable turns the
// crate hostile to every older compiler, including the project's own pinned one.
//
// Pure decision logic (no FS/network) so it's unit-testable; the write-time gate
// (pre-standards.js) supplies the written manifest text + the live target
// (latestToolchain for version, latestKnownEdition for the network-free edition).
//
// Why a manifest needs its own check: `Cargo.toml` is classified "non-code" by the
// standards gate (isCodeWrite), so it slips through — yet the edition/version the
// rule governs lives EXACTLY there. This closes that gap with a targeted check,
// not a blanket gate.

import { parseToml, tomlTable } from "./toml";
import { normalizeSlashes } from "./path-utils";

/** Which manifest a path is, or null if it isn't one we check. Extensible:
 *  more build files slot in here by basename. */
export function manifestKind(filePath: string): "cargo" | "cmake" | "makefile" | null {
  const base = normalizeSlashes(filePath).split("/").pop()?.toLowerCase();
  if (base === "cargo.toml") return "cargo";
  if (base === "cmakelists.txt") return "cmake";
  if (base === "makefile") return "makefile";
  return null;
}

export interface ManifestState {
  edition: string | null; // edition pinned in the manifest (e.g. "2021"), null if absent
  version: string | null; // `rust-version` = MSRV (minimum supported rustc), null if absent — informational, never enforced
}

/** The edition + rust-version a Cargo.toml pins — read as TOML, so a comment or a
 *  field of another table never answers for them. An edit hands over a fragment
 *  (`edition = "2021"` with no table above it), and text that is not TOML yet is
 *  read by line. Absent fields → null (we only check what is actually written). */
export function parseCargoManifest(text: string): ManifestState {
  const toml = parseToml(text || "");
  const own = toml && ("package" in toml ? tomlTable(toml.package) : toml);
  const shared = toml && tomlTable(tomlTable(toml.workspace).package);
  const pin = (key: string): string | null => {
    if (!toml) return (text || "").match(new RegExp(`^[ \\t]*${key}\\s*=\\s*["']([^"']+)["']`, "m"))?.[1] ?? null;
    const v = [own?.[key], shared?.[key]].find(x => typeof x === "string");
    return (v as string | undefined) ?? null;
  };
  return { edition: pin("edition"), version: pin("rust-version") };
}

/** The two places a Cargo.toml sets its edition, in order: the package, the workspace. */
function cargoEditions(text: string): unknown[] | null {
  const toml = parseToml(text);
  return toml && [tomlTable(toml.package).edition, tomlTable(tomlTable(toml.workspace).package).edition];
}

/** The text to judge for a write to a build file. A whole write is judged as it is;
 *  an edit by what it writes — unless it moves the edition without spelling the
 *  field out (`2024` → `2021`), which only the resulting file shows. */
export function judgedManifestText(
  filePath: string, before: string | null,
  input: { content?: string; old_string?: string; new_string?: string; replace_all?: boolean; edits?: { old_string?: string; new_string?: string; replace_all?: boolean }[] },
): string {
  if (typeof input.content === "string") return input.content;
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  const written = edits.map(e => e.new_string ?? "").join("\n");
  if (before === null) return written;
  let after = before;
  for (const e of edits) {
    if (e.old_string) after = e.replace_all ? after.replaceAll(e.old_string, () => e.new_string ?? "") : after.replace(e.old_string, () => e.new_string ?? "");
  }
  if (manifestKind(filePath) === "cargo") {
    // The result says which table a line belongs to; the edit alone does not, and a field
    // called `edition` under [package.metadata.…] was taken for the package's.
    const now = cargoEditions(after), was = cargoEditions(before);
    if (now) {
      const moved = now.find((e, i) => typeof e === "string" && e !== was?.[i]);
      return moved !== undefined ? `edition = ${JSON.stringify(moved)}` : parseCargoManifest(written).edition ? "" : written;
    }
    return written;
  }
  return parseCppManifest(after).edition === parseCppManifest(before).edition ? written : after;
}

/** The C++ standard a build file pins, mirroring scanner.ts's detectRuntime:
 *  CMake `CMAKE_CXX_STANDARD 20` → "C++20", Makefile `-std=c++20`/`gnu++20` → as-is.
 *  C++ has no single toolchain-version pin like rust-version, so `version` stays null. */
export function parseCppManifest(text: string): ManifestState {
  const t = text || "";
  const cmake = t.match(/CMAKE_CXX_STANDARD\s+(\d+)/);
  if (cmake) return { edition: `C++${cmake[1]}`, version: null };
  const std = t.match(/-std=(c\+\+\d+|gnu\+\+\d+)/i);
  if (std) return { edition: std[1], version: null };
  return { edition: null, version: null };
}

/** Year embedded in an edition label: rust "2021" → 2021, C++ "C++20" → 20.
 *  Editions are never compared across languages, so the differing scale is fine. */
function editionYear(ed: string): number | null {
  const m = (ed || "").match(/(\d{2,4})/);
  return m ? parseInt(m[1], 10) : null;
}

/** Is `found` an OLDER edition than `target`? Unknown either side → false (never
 *  block on something we can't compare). */
export function editionBehind(found: string, target: string): boolean {
  const f = editionYear(found);
  const t = editionYear(target);
  if (f == null || t == null) return false;
  return f < t;
}

export interface ToolchainTarget {
  latestEdition: string | null; // from latestKnownEdition (network-free); null = no edition concept
}

export interface ToolchainViolation {
  field: "edition";
  found: string;
  target: string;
}

/**
 * Violations of the language-freshness rule for a manifest: the pinned edition
 * is older than the latest (network-free target). The MSRV field is never a
 * violation (see the header) — the gate needs no network and never fails open.
 */
export function checkToolchain(state: ManifestState, target: ToolchainTarget): ToolchainViolation[] {
  const out: ToolchainViolation[] = [];
  if (state.edition && target.latestEdition && editionBehind(state.edition, target.latestEdition)) {
    out.push({ field: "edition", found: state.edition, target: target.latestEdition });
  }
  return out;
}
