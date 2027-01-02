#!/usr/bin/env bun
// Codex CLI hook entry, wired by hooks/codex-hooks.json: `bun scripts/codex-hook.ts inject|gate|tool|stop`.
//   inject — SessionStart / UserPromptSubmit: starts the server when it is down,
//            then relays DevLog's context (plus codex-context.ts at the start).
//   gate   — PreToolUse: the release, install and write gates.
//   tool   — PostToolUse: records commands and file edits. Without the commands
//            the claims-evidence guard blocks a true "tests pass".
//   stop   — Stop: translates the rollout, then runs the normal parse-tags.ts.
// Deliberately absent: mail-wait.sh. It waits up to 24h and relies on Claude
// Code's asyncRewake, which Codex does not have.
// Fail-open: whatever breaks here, Codex carries on (exit 0, silent stdout).

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendContext, codexSessionNote, isStaleCodexDaemon } from "../src/codex-context.ts";
import { type ToolCall, toToolCalls } from "../src/codex-patch.ts";
import { codexToClaudeTranscript, toCodexStopOutput } from "../src/codex-transcript.ts";

const ROOT = join(import.meta.dir, "..");
// Sent instead of Codex's session file on inject. The server reads that path only
// for its Claude transcript-shape check: Codex's file would fail the shape, and an
// empty path raises "payload arrived without transcript_path". A path that does
// not exist is the one answer that check takes as "nothing to judge".
const NO_TRANSCRIPT = join(ROOT, "no-codex-transcript", "none.jsonl");
const SERVER = `http://127.0.0.1:${process.env.DEVLOG_PORT || "7777"}`;

const AR = /^ar(?:$|[-_.])/i.test((process.env.DEVLOG_LANG || "").trim());

async function ping(): Promise<"ours" | "foreign" | "down"> {
  try { return (await (await fetch(`${SERVER}/api/ping`, { signal: AbortSignal.timeout(1000) })).text()) === "ok" ? "ours" : "foreign"; }
  catch { return "down"; }
}

/** Is a DevLog server answering — starting one if the port is free? The rules are
 *  ensure-server.sh's, in TypeScript because Codex on Windows may have no bash. */
async function ensureServer(): Promise<boolean> {
  let state = await ping();
  if (state === "ours") {
    try {
      const id = await (await fetch(`${SERVER}/api/daemon-id`, { signal: AbortSignal.timeout(2000) })).json() as { root?: string; pid?: number };
      if (!id.pid || !isStaleCodexDaemon(ROOT, id.root || "")) return true;
      process.kill(id.pid);
      for (let i = 0; i < 10 && state !== "down"; i++) { await Bun.sleep(200); state = await ping(); }
    } catch { return true; }
  }
  if (state !== "down") return state === "ours";
  if (process.env.DEVLOG_AUTOSTART_OFF === "1") return false;
  mkdirSync(join(ROOT, ".devlog"), { recursive: true });
  const log = openSync(join(ROOT, ".devlog", "server.log"), "a");
  spawn(process.execPath, ["src/server.ts"], { cwd: ROOT, detached: true, windowsHide: true, stdio: ["ignore", log, log] }).unref();
  closeSync(log);
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await Bun.sleep(250);
    if (await ping() === "ours") return true;
  }
  return false;
}

async function sessionNote(cwd: string): Promise<string> {
  // An error reply, one without the list and «this folder is not the project's» all mean
  // «not known»: read as an empty list they told Codex that nothing is open.
  const list = await fetch(`${SERVER}/api/open-items?cwd=${encodeURIComponent(cwd)}`, { signal: AbortSignal.timeout(3000) })
    .then(async r => (r.ok ? await r.json() as { items?: Parameters<typeof codexSessionNote>[0]; reason?: string } : null))
    .catch(() => null);
  return codexSessionNote(list && !list.reason && Array.isArray(list.items) ? list.items : null, join(ROOT, "skills", "devlog-protocol", "SKILL.md"), AR);
}

async function inject(payload: Record<string, unknown>): Promise<string> {
  if (!await ensureServer()) return "";
  const r = await fetch(`${SERVER}/api/inject?plugin=1`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DevLog-Project-Dir": String(payload.cwd || "") },
    body: JSON.stringify({ ...payload, transcript_path: NO_TRANSCRIPT }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return "";
  const body = await r.text();
  if (payload.hook_event_name !== "SessionStart") return body;
  try { return appendContext(body, await sessionNote(String(payload.cwd || ""))); } catch { return body; }
}

async function tool(payload: Record<string, unknown>): Promise<string> {
  const calls = toToolCalls(payload);
  // A patch becomes several events: only a plain command keeps its own id/response.
  const own = payload.tool_name === "Bash" ? {} : { tool_response: undefined, tool_use_id: undefined };
  for (const call of calls) {   // in order — the log reads as the patch does
    await fetch(`${SERVER}/api/hook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DevLog-Project-Dir": String(payload.cwd || "") },
      body: JSON.stringify({ ...payload, ...own, ...call, transcript_path: "" }),
      signal: AbortSignal.timeout(5_000),
    });
  }
  return "";
}

const SHELL_GATES = ["pre-release-hook.js", "pre-install-hook.js", "pre-standards.js"];
const WRITE_GATES = ["pre-standards.js"];
const MAX_GATED = 8;   // same cap as pre-standards.js puts on one shell command

/** A patch is always LF; on a CRLF file its text would match nothing, and the
 *  gate that compares a manifest before/after would see no change. */
async function matchLineEndings(call: ToolCall): Promise<ToolCall> {
  if (call.tool_name !== "Edit") return call;
  const { file_path = "", old_string = "", new_string = "" } = call.tool_input;
  try { if (!(await readFile(file_path, "utf-8")).includes("\r\n")) return call; } catch { return call; }
  const crlf = (t: string) => t.replace(/\n/g, "\r\n");
  return { ...call, tool_input: { file_path, old_string: crlf(old_string), new_string: crlf(new_string) } };
}

/** Run the same gates a Claude Code session has. Every one that blocks is quoted:
 *  each writes its "seen once" ack before blocking, so an unquoted one is lost. */
async function gate(payload: Record<string, unknown>): Promise<string> {
  const cwd = String(payload.cwd || "");
  const calls = await Promise.all(toToolCalls(payload).slice(0, MAX_GATED).map(matchLineEndings));
  const jobs = calls.flatMap(call => (call.tool_name === "Bash" ? SHELL_GATES : WRITE_GATES).map(script => ({ call, script })));
  const reasons = await Promise.all(jobs.map(async ({ call, script }) => {
    const p = Bun.spawn({
      cmd: [process.execPath, join(ROOT, script)], env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
      stdin: new Blob([JSON.stringify({ ...payload, ...call, transcript_path: "" })]), stdout: "ignore", stderr: "pipe",
    });
    const text = await new Response(p.stderr).text();
    return (await p.exited) === 2 ? text.trim() : "";
  }));
  const reason = [...new Set(reasons.filter(Boolean))].join("\n\n");
  return reason ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) : "";
}

async function stop(payload: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "devlog-codex-"));
  try {
    let transcript = "";
    try { transcript = codexToClaudeTranscript(await readFile(String(payload.transcript_path || ""), "utf-8")); }
    catch { /* no session file → parse-tags uses last_assistant_message */ }
    const path = join(dir, "transcript.jsonl");
    if (transcript) await writeFile(path, transcript);
    const proc = Bun.spawn({
      cmd: [process.execPath, join(ROOT, "parse-tags.ts")],
      // CLAUDE_CONFIG_DIR → empty dir: ~/.claude/plans belong to Claude Code
      // sessions and must not be filed under a Codex one.
      env: { ...process.env, CLAUDE_PROJECT_DIR: String(payload.cwd || ""), CLAUDE_CONFIG_DIR: dir },
      stdin: new Blob([JSON.stringify({ ...payload, transcript_path: transcript ? path : "" })]),
      stdout: "pipe", stderr: "ignore",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return toCodexStopOutput(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

try {
  const payload = JSON.parse(await Bun.stdin.text());
  const modes: Record<string, (p: Record<string, unknown>) => Promise<string>> = { inject, gate, tool, stop };
  const out = await modes[process.argv[2] || ""]?.(payload);
  if (out) process.stdout.write(out);
} catch (e) {
  if (process.env.DEVLOG_DEBUG === "1") console.error(`[devlog codex-hook] ${(e as Error).message}`);
}
