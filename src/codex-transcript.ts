// Codex CLI → DevLog translation (trial, 2026-12-26). Pure functions, no I/O.
//
// Codex hooks speak almost the same JSON as Claude Code's, but its session file
// (`~/.codex/sessions/**/rollout-*.jsonl`) has another shape. Instead of teaching
// parse-tags.ts a second format — code every Claude Code session depends on —
// the rollout is rewritten as the Claude-style transcript that hook already reads.
// Codex documents the rollout format as unstable: an unknown shape must yield
// nothing here, so parse-tags falls back to `last_assistant_message`.

interface CodexPart { type?: string; text?: string }
interface CodexRow {
  type?: string; timestamp?: string;
  payload?: {
    type?: string; id?: string; role?: string; model?: string; content?: unknown;
    internal_chat_message_metadata_passthrough?: Record<string, unknown>;
  };
}

/** Joined text of the parts of one type; "" for any other shape. */
function textOf(content: unknown, type: string): string {
  if (!Array.isArray(content)) return "";
  return (content as (CodexPart | null)[])
    .filter(p => p?.type === type && typeof p.text === "string")
    .map(p => p?.text).join("\n");
}

/** Did a person type this? Codex also files its own context blocks and Stop-hook
 *  continuations under role "user"; counting one as a prompt would start a new
 *  turn and reset the per-turn ledger (the loop readTurnFromTranscript guards). */
function isTypedByUser(meta: Record<string, unknown>, text: string): boolean {
  const kinds = meta.content_item_kinds;
  if (Array.isArray(kinds)) return kinds.includes("user.text");
  return !/^\s*<(?:environment_context|user_instructions|hook_prompt)\b/.test(text);
}

/** Rewrite a Codex rollout as Claude-style transcript JSONL. The Codex turn id
 *  becomes the user entry's uuid, which parse-tags uses as its turn key. */
export function codexToClaudeTranscript(rollout: string): string {
  const out: string[] = [];
  let model = "";
  let openTurn = "";
  for (const line of rollout.split("\n")) {
    if (!line.trim()) continue;
    let row: CodexRow | null;
    try { row = JSON.parse(line); } catch { continue; }   // a half-written last line
    const p = row?.payload;
    if (!row || !p || typeof p !== "object") continue;
    if (row.type === "turn_context") { model = String(p.model || model); continue; }
    if (row.type !== "response_item" || p.type !== "message") continue;
    if (p.role === "user") {
      const text = textOf(p.content, "input_text");
      const meta = p.internal_chat_message_metadata_passthrough || {};
      if (!text.trim() || !isTypedByUser(meta, text)) continue;
      // Typing while Codex works adds a message to the SAME turn. Passing it on
      // would open a new turn and lose the tags written before it.
      const turn = String(meta.turn_id || p.id || "");
      if (turn && turn === openTurn) continue;
      openTurn = turn;
      out.push(JSON.stringify({ type: "user", uuid: turn, timestamp: row.timestamp, message: { role: "user", content: text } }));
    } else if (p.role === "assistant") {
      const text = textOf(p.content, "output_text");
      if (!text.trim()) continue;
      out.push(JSON.stringify({ type: "assistant", uuid: p.id, timestamp: row.timestamp, message: { role: "assistant", model, content: [{ type: "text", text }] } }));
    }
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/** Codex's Stop accepts a block or a `systemMessage`, not Claude Code's
 *  `additionalContext`: a confirmation (`✓ closed #N`) is shown to the user. */
export function toCodexStopOutput(stdout: string): string {
  if (!stdout.trim()) return "";
  try {
    const o = JSON.parse(stdout);
    if (o.decision) return JSON.stringify({ decision: o.decision, reason: o.reason });
    const note = o.hookSpecificOutput?.additionalContext || o.systemMessage;
    return note ? JSON.stringify({ systemMessage: String(note) }) : "";
  } catch { return ""; }   // plain text is invalid for Codex's Stop
}
