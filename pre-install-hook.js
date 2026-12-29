#!/usr/bin/env bun
/**
 * DevLog PreToolUse hook — the install gate: intercepts package-add commands
 * (`bun add` / `npm i` / `pnpm|yarn add` / `cargo add` / `pip|uv install`)
 * and npm-family scaffolds (`bun|npm|pnpm|yarn create` / `npm init` /
 * `npx|bunx|dlx create-*` — they install a framework version without saying
 * `add`, #606) BEFORE they run and holds them to the `-(ask:lib)` advisor's
 * standard.
 *
 * Wired next to pre-release-hook under hooks.PreToolUse matcher="Bash|PowerShell".
 *
 * Behavior:
 *   - Blind install (no pinned version, or a floating @latest-style tag):
 *     BLOCK (stderr + exit 2) with the advisor's exact pick in the message, so
 *     Claude re-issues the command pinned — enforcement, not discipline. Never
 *     acked: a verbatim re-issue is blocked again (#1047 — the old command-hash
 *     ack let the reflexive re-issue install blind within seconds).
 *   - Pinned install that disagrees with the advisor: advisory block ONCE
 *     (ack keyed by the package+pin set, 10 min) — re-issuing the same packages
 *     and pins passes, because a pin is a deliberate choice (possibly the
 *     user's explicit order) and must stay possible.
 *   - Server down / network failure / unknown names: exit 0 (fail-open) — the
 *     backstops (vuln scan + next-prompt security alert) catch what slips.
 *   - DEVLOG_INSTALL_GATE=strict flips that last rule: verification failure
 *     (daemon down, network error, HTTP error, unknown name, OSV silent) BLOCKS
 *     instead, with the same verbatim-re-issue conscious-override path.
 *   - DEVLOG_INSTALL_GATE=0 disables the gate entirely.
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseInstallCommands, decideGate } from "./src/install-gate.ts";
import { resolvePort } from "./src/port.ts";

const PORT = resolvePort(process.env.DEVLOG_PORT);
const LANG = (process.env.DEVLOG_LANG || "").trim().toLowerCase().startsWith("ar") ? "ar" : "en";
const L = (en, ar) => (LANG === "ar" ? ar : en);
const LOG_DIR = join(import.meta.dir, ".devlog");
const ACK_DIR = join(LOG_DIR, "install-ack");
const ACK_TTL_MS = 10 * 60 * 1000;

// appendFileSync, not Bun.write: Bun.write has no append option and silently
// truncated the log to its last line (#604).
const log = (s) => {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, "pre-install.debug.log"), `${new Date().toISOString()} ${s}\n`);
  } catch { /* logging is best-effort */ }
};

if (process.env.DEVLOG_INSTALL_GATE === "0") process.exit(0);
const STRICT = (process.env.DEVLOG_INSTALL_GATE || "").trim().toLowerCase() === "strict";

// #767: stream-decode stdin in one shot — the old per-chunk `new TextDecoder()
// .decode(chunk)` corrupted a multi-byte (Arabic) char split across chunks into U+FFFD.
const raw = await new Response(Bun.stdin.stream()).text();
let body;
try { body = JSON.parse(raw); } catch { process.exit(0); }

const tool = body.tool_name || body.tool || "";
if (tool !== "Bash" && tool !== "PowerShell") process.exit(0);

const cmd = body.tool_input?.command || "";
const pkgs = parseInstallCommands(cmd);
if (!pkgs.length) process.exit(0);

// Attribution anchor (see attributionCwd in src/hooks.ts): the session's
// project dir outranks the payload cwd, which follows the shell's `cd` drift.
const cwd = process.env.CLAUDE_PROJECT_DIR || body.cwd || process.cwd();
const sessionId = body.session_id || "";

// Rule telemetry (#787): report this gate's decision — never changes the outcome.
const sendTelemetry = async (action, detail) => {
  try {
    const { postRuleTelemetry } = await import("./src/telemetry-client.ts");
    await postRuleTelemetry(`http://127.0.0.1:${PORT}`, cwd,
      pkgs.map(p => ({ gate: "install", action, rule: `${p.eco}:${p.name}`, ...(detail ? { detail } : {}) })));
  } catch { /* best-effort */ }
};

await mkdir(ACK_DIR, { recursive: true });
log(`fire: cmd=${cmd.slice(0, 120)} pkgs=${pkgs.map(p => p.name).join(",")}`);

// Ack: this OUTCOME was already gated for this session recently — a re-issue
// is the sanctioned conscious-override path, let it through. Keyed by the set
// of packages and their pins (#1047 / F-3.82), not by the command's text: the
// old command-hash key acked a blind `bun add lodash` too, so the model's
// reflexive re-issue after the block installed it with no version and no OSV
// verdict — and a stray space defeated the ack for a deliberate pin. An ack is
// only ever WRITTEN for overridable outcomes (see hardBlocks below), so a blind
// set never has one to find here. If the gated command carried KNOWN-
// vulnerable pins (#630), passing it is the moment the risk becomes real: open
// the security item(s) NOW (fire-and-forget, fail-open) instead of waiting for
// the next scan sweep to notice.
const ackKey = pkgs.map(p => `${p.eco}:${p.name}@${p.version}`).sort().join(",");
const ackFile = join(ACK_DIR, `${encodeURIComponent(sessionId || "no-session")}-${Bun.hash(ackKey).toString(36)}.txt`);
if (existsSync(ackFile)) {
  try {
    const rawAck = await readFile(ackFile, "utf8");
    let ack;
    try { ack = JSON.parse(rawAck); } catch { ack = { ts: parseInt(rawAck, 10) }; } // pre-#630 acks were a bare timestamp
    if (Date.now() - ack.ts < ACK_TTL_MS) {
      if (Array.isArray(ack.vulnPins) && ack.vulnPins.length) {
        try {
          await fetch(`http://127.0.0.1:${PORT}/api/install-override`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwd, pins: ack.vulnPins }),
            signal: AbortSignal.timeout(5000),
          });
          log(`ack-pass + override recorded (${ack.vulnPins.length} vulnerable pin(s))`);
        } catch (e) { log(`ack-pass, override record failed: ${e.message}`); }
      } else {
        log("ack-pass");
      }
      await sendTelemetry("ack");
      process.exit(0);
    }
  } catch { /* unreadable ack — treat as no ack */ }
}

// Strict fail-closed exit (#strict): verification is unreachable, so block —
// but write the ack first, so the sanctioned verbatim re-issue still overrides.
async function strictBlock(reason) {
  await writeFile(ackFile, JSON.stringify({ ts: Date.now(), vulnPins: [] })).catch(() => { /* ack is best-effort */ });
  const out = [
    "════════ DevLog Install Gate ════════",
    `⛔ ${L(
      `strict mode — verification unavailable (${reason}): the daemon/network did not answer, so nothing was checked.`,
      `الوضع الصارم — تعذّر التحقق (${reason}): الخادم/الشبكة لم يُجب فلم يُفحص شيء.`)}`,
    "",
    L("Retry when the check is reachable — or re-issue the SAME command verbatim for a conscious override (passes for 10 min).",
      "أعد المحاولة حين يتاح الفحص — أو أعد الأمر نفسه حرفياً لتجاوز واعٍ (يمرّ لمدة 10 دقائق)."),
    L("Back to fail-open: unset DEVLOG_INSTALL_GATE · disable the gate: DEVLOG_INSTALL_GATE=0",
      "العودة للوضع المتسامح: احذف DEVLOG_INSTALL_GATE · تعطيل البوابة: DEVLOG_INSTALL_GATE=0"),
    "══════════════════════════════════════",
  ];
  log(`strict block: ${reason}`);
  console.error(out.join("\n"));
  process.exit(2);
}

// Ask the advisor (explicit eco prefix per package — no project guessing).
// Cached server-side (6h), so only the first ask per package pays the network.
const items = [];
try {
  // A pinned package travels as `eco:name@version` so the advisor also
  // OSV-checks that exact version (#630) — the block message can then name
  // the pin's own vulnerabilities, not just the advisor's preference.
  // The advisor answers 8 names per call; a longer command is asked in
  // parallel batches (#1037 / F-3.36) so the ninth package is gated like the
  // first instead of installing blind behind a silent parser cap.
  const names = pkgs.map(p => `${p.eco}:${p.name}${p.version && /^[0-9]/.test(p.version) ? `@${p.version}` : ""}`);
  const batches = [];
  for (let i = 0; i < names.length; i += 8) batches.push(names.slice(i, i + 8));
  const replies = await Promise.all(batches.map(b => fetch(
    `http://127.0.0.1:${PORT}/api/lib-advice?cwd=${encodeURIComponent(cwd)}&names=${encodeURIComponent(b.join(","))}`,
    { signal: AbortSignal.timeout(20000) },
  )));
  const bad = replies.find(r => !r.ok);
  if (bad) {
    if (STRICT) await strictBlock(`HTTP ${bad.status}`);
    log(`advice ${bad.status} — fail open`);
    process.exit(0);
  }
  for (const r of replies) items.push(...((await r.json()).items || []));
} catch (e) {
  if (STRICT) await strictBlock(e.name === "TimeoutError" ? "timeout" : e.message);
  log(`advice fetch error: ${e.message} — fail open`);
  process.exit(0);
}

const { blocks, warns, vulnPins, hardBlocks } = decideGate(pkgs, items, LANG, STRICT);
if (!blocks.length && !warns.length) { log("clean — pass"); await sendTelemetry("pass"); process.exit(0); }

// The ack is written AS PART OF the block (a crash between the two can only
// lose the override, never repeat a block) — and ONLY for overridable outcomes.
// A hard block (blind / no-clean / no-mature) gets no ack: re-issuing the same
// blind command is blocked again, every time; the way through is a pinned
// version, which is a different set and a different key. The ack carries the
// vulnerable pins so the pass-through above can record the accepted risk.
const overridable = hardBlocks === 0;
if (overridable) await writeFile(ackFile, JSON.stringify({ ts: Date.now(), vulnPins })).catch(() => { /* ack is best-effort */ });

const out = [];
out.push("════════ DevLog Install Gate ════════");
out.push(...blocks, ...warns);
out.push("");
if (!overridable) {
  out.push(L(
    "Re-run with the advised pin. A blind install is never passed on re-issue — pinning the version is the only way through.",
    "أعد التنفيذ بالنسخة الموصى بها. التركيب الأعمى لا يمرّ بإعادة الأمر أبداً — تثبيت النسخة هو المخرج الوحيد."));
} else if (blocks.length) {
  out.push(L(
    "Re-run with the advised pin — or re-issue the SAME packages and pins verbatim for a conscious override (passes for 10 min).",
    "أعد التنفيذ بالنسخة الموصى بها — أو أعد نفس الحزم والنسخ حرفياً لتجاوز واعٍ (يمرّ لمدة 10 دقائق)."));
} else {
  out.push(L(
    "One-time advisory — the same command passes on re-issue.",
    "تنبيه لمرة واحدة — الأمر نفسه يمرّ عند إعادته."));
}
out.push(L(
  STRICT ? "Strict mode is on (fail-closed) — back to fail-open: unset DEVLOG_INSTALL_GATE · disable: =0" : "Disable the gate: DEVLOG_INSTALL_GATE=0 · fail-closed verification: =strict",
  STRICT ? "الوضع الصارم مفعّل — العودة للمتسامح: احذف DEVLOG_INSTALL_GATE · التعطيل: =0" : "تعطيل البوابة: DEVLOG_INSTALL_GATE=0 · فشل الفحص = حجب: =strict"));
out.push("══════════════════════════════════════");

log(`gate: ${blocks.length} block(s), ${warns.length} warn(s)`);
// Command-level classification (decideGate returns rendered lines, not per-pkg
// verdicts): every package in a gated command records one fire; the detail
// carries the block/warn split.
await sendTelemetry("fire", `${blocks.length} block(s), ${warns.length} warn(s)`);
console.error(out.join("\n"));
process.exit(2);
