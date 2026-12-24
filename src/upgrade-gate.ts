// The upgrade reminder: before a library's version is RAISED, was
// `-(ask:upgrade)` pulled? The primer says so at session start, but a session
// that began before the plugin was updated never read it — the downloader
// project raised two libraries that way (2026-12-24), and the user missed a
// feature its own code said it was waiting for.
//
// This is the pure half: which libraries would this tool call raise? The daemon
// (/api/upgrade-reminder) knows what is installed and what was already asked;
// pre-standards.js owns stdin, the ack files and the message. Import-light on
// purpose: it loads on every shell command and edit.
//
// Direction of doubt: silence. A reminder that fires on a trial copy, a
// downgrade or a transitive package teaches people to ignore it.

import { parseInstallCommands } from "./install-gate";
import { isBlankTok, msysToDrive, shellSegments, shellWriteTargets, withoutRedirects, type ShellTok } from "./shell-write";

export type UpgradeEco = "npm" | "crates.io";
/** `to` = the version asked for; "" when the command does not name one. */
export interface Raise { eco: UpgradeEco; name: string; to: string }
export interface UpgradeIntent {
  raises: Raise[];
  /** Update-everything commands (`cargo update`, `bun update`). */
  all: UpgradeEco[];
}

const MANIFEST_ECO: Record<string, UpgradeEco> = { "package.json": "npm", "cargo.toml": "crates.io" };
export const manifestEco = (path: string): UpgradeEco | null => MANIFEST_ECO[(path.split(/[\\/]/).pop() || "").toLowerCase()] ?? null;

const nums = (v: string): number[] => (v.match(/\d+(?:\.\d+)*/)?.[0] ?? "").split(".").filter(Boolean).map(Number);
/** Numerically higher; a spec without a number (`*`, `workspace:`) never is. */
export function isHigher(from: string, to: string): boolean {
  const a = nums(from), b = nums(to);
  if (!a.length || !b.length) return false;
  for (let i = 0; i < 3; i++) if ((b[i] ?? 0) !== (a[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0);
  return false;
}

/** Library → declared version, from a manifest's text. */
export function manifestVersions(eco: UpgradeEco, text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (eco === "npm") {
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const [n, v] of Object.entries((j[k] ?? {}) as Record<string, unknown>)) if (typeof v === "string" && !out.has(n)) out.set(n, v);
      }
    } catch { /* mid-edit JSON: nothing to compare */ }
    return out;
  }
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^\s*\[([^\]]+)\]/);
    if (head) { section = head[1].trim(); continue; }
    if (/(?:^|\.)(?:dev-|build-)?dependencies$/.test(section)) {
      const m = line.match(/^\s*"?([\w-]+)"?\s*=\s*(?:"([^"]+)"|\{[^}]*?\bversion\s*=\s*"([^"]+)")/);
      if (m) out.set(m[1], m[2] ?? m[3]);
    } else {
      const table = section.match(/(?:^|\.)(?:dev-|build-)?dependencies\.([\w-]+)$/);
      const v = table && line.match(/^\s*version\s*=\s*"([^"]+)"/);
      if (table && v) out.set(table[1], v[1]);
    }
  }
  return out;
}

/** What a manifest edit raises: declared before AND after, and higher now. */
export function manifestRaises(eco: UpgradeEco, before: string, after: string): Raise[] {
  const old = manifestVersions(eco, before);
  return [...manifestVersions(eco, after)].filter(([n, v]) => old.has(n) && isHigher(old.get(n) as string, v)).map(([name, to]) => ({ eco, name, to }));
}

const word = (t: ShellTok): string => t.raw.replace(/^["']+|["']+$/g, "");

/** `cargo update` / `<npm family> update`, with the names it gives. */
function parseUpdate(seg: ShellTok[]): { eco: UpgradeEco; names: { name: string; to: string }[] } | null {
  const words = seg.filter(t => !isBlankTok(t));
  const m = words.map(t => t.stripped).join(" ").match(/^(?:\w+=\S*\s+)*(cargo|bun|npm|pnpm|yarn)(?:\.exe)?\s+(update|upgrade|up)(?=\s|$)/);
  // `bun upgrade` upgrades Bun itself.
  if (!m || (m[1] === "bun" && m[2] !== "update") || (m[1] === "cargo" && m[2] !== "update")) return null;
  const eco: UpgradeEco = m[1] === "cargo" ? "crates.io" : "npm";
  const args = words.slice(m[0].trim().split(/\s+/).length);
  if (args.some(t => /^(?:--dry-run|-n|-g|--global|--help|-h)$/.test(t.stripped))) return null;
  const names: { name: string; to: string }[] = [];
  let precise = "";
  for (let i = 0; i < args.length; i++) {
    const f = args[i].stripped;
    if (f === "--precise") { precise = args[++i] ? word(args[i]) : ""; continue; }
    if (f.startsWith("--precise=")) { precise = word(args[i]).slice(10); continue; }
    if (eco === "crates.io" && (f === "-p" || f === "--package")) continue;   // its value is the name
    if (/^(?:--manifest-path|--filter|-F|--prefix|--cwd|--color|--config|-Z)$/.test(f)) { i++; continue; }
    if (f.startsWith("-")) continue;
    const tok = word(args[i]), at = tok.indexOf("@", 1);
    // cargo's `name@1.0.1` names the version it has NOW; npm's names the target.
    names.push({ name: at > 0 ? tok.slice(0, at) : tok, to: at > 0 && eco === "npm" ? tok.slice(at + 1) : "" });
  }
  return { eco, names: names.map(n => ({ ...n, to: precise || n.to })).filter(n => /^[@\w][\w@./-]*$/.test(n.name)) };
}

export interface GateIo {
  /** Text of a file, "" when unreadable. */
  read: (path: string) => string;
  resolve: (base: string, path: string) => string;
  /** Windows paths? Default: this machine. Tests pass it to cover both. */
  win?: boolean;
}

const inside = (dir: string, path: string): boolean => {
  const n = (s: string): string => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return n(path) === n(dir) || n(path).startsWith(`${n(dir)}/`);
};

/** What a shell command would raise inside `project`, following its `cd`s: a
 *  trial copy elsewhere, or a folder we cannot read literally, is left alone. */
export function shellRaises(cmd: string, project: string, cwd: string, io: GateIo): UpgradeIntent {
  const raises = new Map<string, Raise>();
  const all = new Set<UpgradeEco>();
  const add = (r: Raise): void => { const k = `${r.eco}:${r.name}`; if (!raises.get(k)?.to) raises.set(k, r); };
  const segs = shellSegments(cmd);
  let dir: string | null = cwd;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (/^(?:cd|pushd|set-location|sl)$/i.test(seg[0].stripped)) {
      const to = seg.slice(1).map(word).find(w => !w.startsWith("-")) ?? "";
      const abs = /^(?:[A-Za-z]:[\\/]|\/)/.test(to);
      dir = !to || /[$%`~]/.test(to) || (dir === null && !abs) ? null
        : io.resolve(dir ?? cwd, msysToDrive(to, io.win));
      continue;
    }
    if (dir === null || !inside(project, dir)) continue;
    // A heredoc's body follows as blank segments: keep it with its command.
    let last = seg;
    while (segs[i + 1]?.every(isBlankTok)) last = segs[++i];
    const end = last[last.length - 1];
    const text = cmd.slice(seg[0].start, end.start + end.raw.length);

    const up = parseUpdate(withoutRedirects(seg));
    if (up) {
      if (!up.names.length) all.add(up.eco);
      for (const n of up.names) add({ eco: up.eco, ...n });
      continue;
    }
    const installs = parseInstallCommands(text).filter(p => !p.scaffoldCmd && (p.eco === "npm" || p.eco === "crates"));
    if (installs.length) {
      if (!seg.some(t => /^(?:-g|--global)$/.test(t.stripped))) for (const p of installs) add({ eco: p.eco === "crates" ? "crates.io" : "npm", name: p.name, to: p.version });
      continue;
    }
    // sed, a redirect or an inline script writing a manifest: the new text is
    // not known, so look for a declared library named beside a higher version.
    for (const target of shellWriteTargets(text).targets) {
      const eco = manifestEco(target);
      const path = io.resolve(dir, msysToDrive(target, io.win));
      if (!eco || !inside(project, path)) continue;
      const plain = text.replace(/\\n/g, "\n").replace(/\\([./])/g, "$1");
      for (const [name, spec] of manifestVersions(eco, io.read(path))) {
        const esc = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
        // The version written right after the name, in the same statement: one
        // sed often edits several libraries, and a neighbour's number is not ours.
        const near = [...plain.matchAll(new RegExp(`(?<![\\w@-])(?<!@[\\w.-]+/)${esc}(?![\\w-])([^;\\n]{0,90})`, "g"))].flatMap(m => m[1].match(/\d+\.\d+(?:\.\d+)?/g) ?? []);
        const to = near.find(v => isHigher(spec, v));
        if (to) add({ eco, name, to });
      }
    }
  }
  return { raises: [...raises.values()], all: [...all] };
}

/** The one-time message. `installed` is what the project runs now. */
export function reminderText(pending: { name: string; installed: string; ask?: string }[], all: { eco: string; names: string[] }[], L: (en: string, ar: string) => string): string {
  const out = ["════════ DevLog Upgrade Reminder ════════"];
  if (pending.length) {
    out.push(L("⏸ This raises a library nobody has read the release notes for:", "⏸ هذا يرفع مكتبة لم تُقرأ ملاحظات إصداراتها:"));
    for (const p of pending.slice(0, 8)) out.push(`   ${p.name} (${p.installed})`);
    out.push(L("Change nothing yet. End this reply with, as plain lines:", "لا تغيّر شيئًا بعد. أنهِ ردّك بهذه الأسطر كما هي:"));
    for (const p of pending.slice(0, 8)) out.push(`-(ask:upgrade) ${p.ask ?? p.name}`);
  }
  for (const a of all) {
    out.push(L(`⏸ This updates EVERY ${a.eco} library at once, unread.`, `⏸ هذا يحدّث كل مكتبات ${a.eco} دفعة واحدة دون قراءة ما تغيّر.`));
    out.push(L(`Ask first about the ones that matter, one line each: -(ask:upgrade) <name>${a.names.length ? ` — here: ${a.names.join(", ")}` : ""}`, `اسأل أولًا عن المهم منها، سطر لكل مكتبة: -(ask:upgrade) <الاسم>${a.names.length ? ` — هنا: ${a.names.join("، ")}` : ""}`));
  }
  out.push(L("The answer arrives in the same turn: what is unsafe, what breaks here, what is useful. Then tell the user BEFORE updating.", "الجواب يصل في الدور نفسه: الأمان، وما يكسر هنا، وما يفيد. ثم أخبر المستخدم قبل التحديث."));
  out.push(L("Already decided? Re-issue the same call — it passes for the rest of the session. (off: DEVLOG_UPGRADE_GATE=0)", "محسوم؟ أعد الأمر نفسه — يمرّ لبقية الجلسة. (الإيقاف: DEVLOG_UPGRADE_GATE=0)"));
  out.push("═════════════════════════════════════════");
  return out.join("\n");
}
