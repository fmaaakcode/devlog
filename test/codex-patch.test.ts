import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { patchToToolCalls } from "../src/codex-patch.ts";
import { asJson, hookEnv, startServer, stopServer, waitForServer } from "./_helpers.ts";

const PATCH = `*** Begin Patch
*** Add File: new.ts
+a
+
+b
*** Update File: old.ts
@@ fn one
 keep
-x
+y
@@
-p
+q
*** Update File: from.ts
*** Move to: to.ts
@@
-m
+n
*** Delete File: gone.ts
*** End Patch`;

describe("patchToToolCalls", () => {
  const cwd = resolve(tmpdir(), "proj");
  test("one call per file change, absolute paths, in patch order", () => {
    const calls = patchToToolCalls(PATCH, cwd);
    expect(calls.map(c => c.tool_name)).toEqual(["Write", "Edit", "Edit", "Edit", "Bash"]);
    expect(calls[0]?.tool_input).toEqual({ file_path: join(cwd, "new.ts"), content: "a\n\nb\n" });
    expect(calls[1]?.tool_input).toEqual({ file_path: join(cwd, "old.ts"), old_string: "keep\nx", new_string: "keep\ny" });
    expect(calls[3]?.tool_input.file_path).toBe(join(cwd, "to.ts"));
    expect(calls[4]?.tool_input.command).toBe(`rm "${join(cwd, "gone.ts").replaceAll("\\", "/")}"`);
  });
  test("CRLF patches parse the same; text that is no patch yields nothing", () => {
    expect(patchToToolCalls(PATCH.replaceAll("\n", "\r\n"), cwd)).toEqual(patchToToolCalls(PATCH, cwd));
    expect(patchToToolCalls("hello", cwd)).toEqual([]);
  });
});

describe("codex-hook gate + tool against a real server", () => {
  const PORT = 17994;
  const tmp = mkdtempSync(join(tmpdir(), "codex-gate-"));
  const project = join(tmp, "proj");
  let server: Subprocess;
  beforeAll(async () => {
    mkdirSync(project);
    server = startServer(join(tmp, "data"), PORT);
    await waitForServer(`http://127.0.0.1:${PORT}`);
  });
  afterAll(async () => { await stopServer(server); rmSync(tmp, { recursive: true, force: true }); });

  const run = async (mode: string, event: string, tool_name: string, command: string, session_id = crypto.randomUUID()) => {
    const p = Bun.spawn({
      cmd: ["bun", join(import.meta.dir, "..", "scripts", "codex-hook.ts"), mode], env: hookEnv(PORT), stdout: "pipe",
      stdin: new Blob([JSON.stringify({ hook_event_name: event, session_id, cwd: project, tool_name, tool_input: { command } })]),
    });
    return await new Response(p.stdout).text();
  };

  test("a patch is logged as the files it changed", async () => {
    await run("tool", "PostToolUse", "apply_patch", PATCH);
    const { events } = await asJson(await fetch(`http://127.0.0.1:${PORT}/api/data`));
    const files = events.filter((e: { file_path?: string }) => e.file_path).map((e: { tool: string; file_path: string }) => [e.tool, e.file_path.split(/[\\/]/).pop()]);
    expect(files.sort()).toEqual([["Create", "new.ts"], ["Edit", "old.ts"], ["Edit", "old.ts"], ["Edit", "to.ts"]].sort());
  }, 30_000);

  test("a hand-written tracking file is denied once, then passes", async () => {
    const patch = "*** Begin Patch\n*** Add File: TODO.md\n+- x\n*** End Patch";
    const sid = crypto.randomUUID();
    const first = JSON.parse(await run("gate", "PreToolUse", "apply_patch", patch, sid));
    expect(first.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(first.hookSpecificOutput.permissionDecisionReason).toContain("TODO.md");
    expect(await run("gate", "PreToolUse", "apply_patch", patch, sid)).toBe("");
  }, 30_000);

  test("a release command is denied; an ordinary one is silent", async () => {
    const out = JSON.parse(await run("gate", "PreToolUse", "Bash", "npm publish"));
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("Release Guard");
    expect(await run("gate", "PreToolUse", "Bash", "git status")).toBe("");
  }, 30_000);
});
