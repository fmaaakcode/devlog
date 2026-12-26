import { describe, expect, test } from "bun:test";
import { codexToClaudeTranscript, toCodexStopOutput } from "../src/codex-transcript.ts";

const msg = (role: string, text: string, turn: string, kinds?: string[]) => JSON.stringify({
  timestamp: "2026-12-26T09:47:04Z", type: "response_item",
  payload: {
    type: "message", id: `m-${text}`, role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
    internal_chat_message_metadata_passthrough: { turn_id: turn, ...(kinds ? { content_item_kinds: kinds } : {}) },
  },
});
const rows = (s: string) => s.split("\n").filter(Boolean).map(l => JSON.parse(l));

describe("codexToClaudeTranscript", () => {
  test("keeps every assistant message with its model, and the turn id as the user uuid", () => {
    const out = rows(codexToClaudeTranscript([
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-x" } }),
      msg("user", "سؤال", "t1", ["user.text"]),
      msg("assistant", "-(note) أول", "t1"),
      msg("assistant", "-(note) ثاني", "t1"),
    ].join("\n")));
    expect(out.map(r => r.message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(out[0].uuid).toBe("t1");
    expect(out[1].message).toEqual({ role: "assistant", model: "gpt-x", content: [{ type: "text", text: "-(note) أول" }] });
  });

  test("harness text filed under role user never opens a turn", () => {
    const src = [
      msg("user", "<environment_context>", "t1", ["environments.environment_context"]),
      msg("user", "hook says continue", "t1", ["hooks.stop"]),
      msg("user", "<environment_context> old shape", "t1"),
      msg("developer", "rules", "t1"),
    ].join("\n");
    expect(codexToClaudeTranscript(src)).toBe("");
  });

  test("a message typed mid-turn does not cut off the tags before it", () => {
    const out = rows(codexToClaudeTranscript([
      msg("user", "a", "t1", ["user.text"]), msg("assistant", "-(note) x", "t1"),
      msg("user", "b", "t1", ["user.text"]), msg("assistant", "-(note) y", "t1"),
      msg("user", "c", "t2", ["user.text"]),
    ].join("\n")));
    expect(out.map(r => r.message.role)).toEqual(["user", "assistant", "assistant", "user"]);
  });

  test("an unknown shape or a torn line yields nothing instead of throwing", () => {
    expect(codexToClaudeTranscript('{"new":"format"}\nnull\n{"type":"response_i')).toBe("");
  });
});

describe("toCodexStopOutput", () => {
  test("a block passes through; context becomes systemMessage; junk is dropped", () => {
    expect(JSON.parse(toCodexStopOutput('{"decision":"block","reason":"x"}'))).toEqual({ decision: "block", reason: "x" });
    expect(JSON.parse(toCodexStopOutput('{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"✓"}}'))).toEqual({ systemMessage: "✓" });
    expect(toCodexStopOutput("plain")).toBe("");
    expect(toCodexStopOutput("")).toBe("");
  });
});
