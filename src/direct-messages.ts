// A record of the messages Claude Code sessions send each other with the built-in
// `SendMessage` tool. The model picks its own way to talk to another project; when
// it is not `-(to:…)`, nothing reached DevLog and the user had no list of what was
// said (2026-12-26: aljsr asked github for an upload that way).
//
// It is a RECORD, never mail: Claude Code already delivered the text. So the entry
// is stored as read and settled — it wakes nobody, waits for no answer, triggers no
// standing order and blocks no release. Only the messages page shows it.
//
// The tool names a SESSION (`github-62`). Claude Code's own session files
// (~/.claude/sessions/*.json) say which folder that session works in, and the
// folder says which project. No file = a helper inside the same session, a cloud
// session or another machine: not ours to log.

import { clipUnits } from "./text-clip";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { idOf, trimMessages } from "./inbox";
import { claudeConfigDir, normalizeSlashes, pathsEqual } from "./path-utils";
import { resolveProjectFor } from "./project-resolve";
import { redactSecrets } from "./secret-redact";
import type { DevLogData } from "./types";

const DIRECT_MAX = 4000;

export interface SessionAddress { name: string; sessionId: string; cwd: string; at: number }

export async function sessionAddresses(dir = join(claudeConfigDir(), "sessions")): Promise<SessionAddress[]> {
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir).catch(() => [] as string[])).filter(f => f.endsWith(".json"));
  const all = await Promise.all(files.map(async f => {
    try {
      const s = await Bun.file(join(dir, f)).json();
      return { name: String(s.name || ""), sessionId: String(s.sessionId || ""), cwd: normalizeSlashes(String(s.cwd || "")), at: Number(s.updatedAt) || 0 };
    } catch { return null; }   // being rewritten right now, or malformed
  }));
  return all.filter((s): s is SessionAddress => !!s?.cwd);
}

/** The folder a `to` points at. Files of dead sessions can stay behind, so of two
 *  holders of a name the one updated last is the live one. */
export function folderOf(sessions: SessionAddress[], to: string): string | null {
  const bare = to.trim().replace(/\s+\[[^\]]*\]$/, "");   // `name [ref]`, as ListAgents prints it
  if (!bare) return null;
  // An id names one session; another session may have been NAMED the same text.
  const byId = sessions.filter(s => s.sessionId === bare);
  return (byId.length ? byId : sessions.filter(s => s.name === bare)).sort((a, b) => b.at - a.at)[0]?.cwd ?? null;
}

export interface DirectMessage { to: string; text: string; id: string }

/** Read a PostToolUse payload; null when it is no delivered text message. */
export function parseDirect(body: Record<string, unknown>): DirectMessage | null {
  if (body.hook_event_name !== "PostToolUse" || body.tool_name !== "SendMessage") return null;
  const input = (body.tool_input || {}) as Record<string, unknown>;
  const text = typeof input.message === "string" ? input.message.trim() : "";   // an object = harness protocol
  const to = typeof input.to === "string" ? input.to : "";
  // The verdict may travel as JSON inside a text block, so its quotes may be escaped.
  if (!text || !to || /\\*"success\\*"\s*:\s*false/.test(JSON.stringify(body.tool_response ?? ""))) return null;
  return { to, text, id: `direct-${String(body.tool_use_id || crypto.randomUUID())}` };
}

/** The tracked project a folder belongs to. An untracked folder that merely shares
 *  a tracked one's name resolves by basename; that is not the same project. */
export function trackedAt(data: DevLogData, folder: string): string | null {
  const { name, cwd } = resolveProjectFor(data, folder);
  const p = data.projects[name];
  return p?.path && pathsEqual(p.path, cwd) ? name : null;
}

/** Store one message. False when an end is no tracked project, both ends are the
 *  same project, or the same call was already recorded (two hook installs). */
export function recordDirect(data: DevLogData, fromFolder: string, toFolder: string, msg: DirectMessage, sessionId?: string): boolean {
  const from = trackedAt(data, fromFolder), to = trackedAt(data, toFolder);
  if (!from || !to || from === to) return false;
  data.messages ||= [];
  if (data.messages.some(m => m.id === msg.id)) return false;
  const sender = data.projects[from];
  const safe = redactSecrets(msg.text);
  const now = new Date().toISOString();
  data.messages.push({
    id: msg.id, kind: "direct",
    from: { id: idOf(sender), name: from, path: sender.path }, to: { id: idOf(data.projects[to]), name: to },
    text: safe.length > DIRECT_MAX ? `${clipUnits(safe, DIRECT_MAX).trimEnd()}…` : safe,
    status: "accepted", timestamp: now, readAt: now,
    ...(sessionId ? { session_id: sessionId } : {}),
  });
  trimMessages(data);
  return true;
}
