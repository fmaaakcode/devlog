import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendContext, codexSessionNote, isStaleCodexDaemon } from "../src/codex-context.ts";
import { hookEnv, startServer, stopServer, waitForServer } from "./_helpers.ts";
import { bumpManifests, readManifestVersion } from "../src/version-writer.ts";

const ROOT = join(import.meta.dir, "..");
const json = (p: string) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "codex-plugin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("Codex packaging", () => {
  test("the manifest names its own hooks file and matches the release version", () => {
    const m = json(".codex-plugin/plugin.json");
    expect(m.hooks).toBe("./hooks/codex-hooks.json");
    expect(m.version).toBe(json("package.json").version);
    expect(json(".agents/plugins/marketplace.json").plugins[0].name).toBe(m.name);
  });

  test("no 24h mail wait and no asyncRewake reach Codex", () => {
    const text = readFileSync(join(ROOT, "hooks/codex-hooks.json"), "utf8");
    expect(text).not.toMatch(/mail-wait|asyncRewake|86400/);
  });

  test("a release bumps the Codex manifest too", async () => {
    mkdirSync(join(tmp, ".codex-plugin"));
    writeFileSync(join(tmp, ".codex-plugin", "plugin.json"), `{ "name": "x", "version": "1.0.0" }`);
    await bumpManifests(tmp, "1.1.0");
    expect(await readManifestVersion(tmp)).toBe("1.1.0");
  });
});

describe("codexSessionNote", () => {
  test("lists active items in full and only counts the deferred", () => {
    const note = codexSessionNote([
      { num: 2, tag: "todo", content: "دالة\nالقسمة" }, { num: 3, tag: "todo", content: "لاحقًا", upcoming: true },
    ], "SKILL", true);
    expect(note).toContain("- #2 [todo] دالة القسمة");
    expect(note).not.toContain("#3");
    expect(note).toContain("(و1 مؤجلة)");
  });
  test("caps a long list and says how many are left", () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ num: i + 1, tag: "todo", content: "x".repeat(900) }));
    const note = codexSessionNote(items, "SKILL", false);
    expect(note).toContain("…and 5 more");
    expect(note.length).toBeLessThan(8000);
  });
  test("appendContext keeps systemMessage and survives a non-JSON body", () => {
    const out = JSON.parse(appendContext('{"hookSpecificOutput":{"additionalContext":"a"},"systemMessage":"s"}', "b"));
    expect(out).toEqual({ hookSpecificOutput: { additionalContext: "a\nb" }, systemMessage: "s" });
    expect(appendContext("oops", "b")).toBe("oops");
  });
});

test("only an OLDER Codex-cache daemon is replaced", () => {
  const c = (v: string) => `C:\\Users\\u\\.codex\\plugins\\cache\\devlog\\devlog\\${v}`;
  expect(isStaleCodexDaemon(c("3.10.0"), c("3.9.0"))).toBe(true);
  expect(isStaleCodexDaemon(c("3.9.0"), c("3.10.0"))).toBe(false);
  expect(isStaleCodexDaemon(c("3.9.0"), "c:/users/u/.codex/plugins/cache/devlog/devlog/3.9.0/")).toBe(false);
  expect(isStaleCodexDaemon(c("3.9.0"), "C:/Users/u/.claude/plugins/cache/devlog/devlog/3.8.0")).toBe(false);
  expect(isStaleCodexDaemon(c("3.9.0"), "D:/helper")).toBe(false);
});

test("a Codex prompt raises no Claude-transcript warning", async () => {
  const PORT = 17991;
  const server = startServer(join(tmp, "data"), PORT);
  try {
    await waitForServer(`http://127.0.0.1:${PORT}`);
    for (const event of ["SessionStart", "UserPromptSubmit"]) {
      const p = Bun.spawn({
        cmd: ["bun", join(ROOT, "scripts", "codex-hook.ts"), "inject"], env: hookEnv(PORT),
        stdin: new Blob([JSON.stringify({ hook_event_name: event, session_id: "codex-1", cwd: tmp, prompt: "hi", transcript_path: join(tmp, "rollout.jsonl") })]),
        stdout: "pipe",
      });
      const out = JSON.parse(await new Response(p.stdout).text());
      expect(out.hookSpecificOutput.hookEventName).toBe(event);
      expect(out.systemMessage ?? "").not.toContain("transcript");
    }
  } finally { await stopServer(server); }
}, 30_000);
