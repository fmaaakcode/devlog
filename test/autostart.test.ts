// "Start DevLog with the computer" (src/autostart.ts): the schtasks calls, the
// status read back from the task XML, and the stale-copy detection — all with
// a fake runner, so no test touches the real Task Scheduler.

import { test, expect, describe } from "bun:test";
import { autostartStatus, enableAutostart, disableAutostart, scriptFromXml, supervisorPath, taskCommand, type Runner } from "../src/autostart";

const xmlFor = (script: string) => `<?xml version="1.0" encoding="UTF-16"?><Task><Actions><Exec><Command>conhost.exe</Command><Arguments>--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File &quot;${script}&quot;</Arguments></Exec></Actions></Task>`;

function fake(reply: (args: string[]) => { code: number; out: string }) {
  const calls: string[][] = [];
  const run: Runner = async (args) => { calls.push(args); return reply(args); };
  return { run, calls };
}

describe("taskCommand", () => {
  test("hidden console, process-scoped bypass, quoted script path", () => {
    const c = taskCommand("C:\\Users\\a b\\devlog-supervisor.ps1");
    expect(c.startsWith("conhost.exe --headless powershell.exe")).toBe(true);
    expect(c).toContain("-ExecutionPolicy Bypass");
    expect(c.endsWith('-File "C:\\Users\\a b\\devlog-supervisor.ps1"')).toBe(true);
  });
});

describe("scriptFromXml", () => {
  test("reads the quoted path out of <Arguments>", () => {
    expect(scriptFromXml(xmlFor("D:\\x y\\devlog-supervisor.ps1"))).toBe("D:\\x y\\devlog-supervisor.ps1");
  });
  test("the README's hand-made pwsh task (unquoted) is understood too", () => {
    expect(scriptFromXml("<Command>pwsh</Command><Arguments>-NoProfile -WindowStyle Hidden -File C:\\p\\devlog-supervisor.ps1</Arguments>")).toBe("C:\\p\\devlog-supervisor.ps1");
  });
  test("no script → null", () => { expect(scriptFromXml("<Task/>")).toBeNull(); });
});

describe("autostartStatus", () => {
  test("not Windows → unsupported, schtasks never called", async () => {
    const f = fake(() => ({ code: 0, out: "" }));
    expect(await autostartStatus(f.run, "darwin")).toEqual({ supported: false, registered: false, current: false });
    expect(f.calls).toHaveLength(0);
  });
  test("missing task → not registered", async () => {
    const f = fake(() => ({ code: 1, out: "ERROR: The system cannot find the file specified." }));
    expect(await autostartStatus(f.run, "win32")).toEqual({ supported: true, registered: false, current: false });
    expect(f.calls[0]).toEqual(["/query", "/tn", "DevLogGuard", "/xml"]);
  });
  test("task pointing at THIS copy → current (case/slash-insensitive)", async () => {
    const f = fake(() => ({ code: 0, out: xmlFor(supervisorPath().replace(/\\/g, "/").toUpperCase()) }));
    const s = await autostartStatus(f.run, "win32");
    expect(s.registered).toBe(true);
    expect(s.current).toBe(true);
  });
  test("task from an older plugin copy → registered but not current", async () => {
    const f = fake(() => ({ code: 0, out: xmlFor("C:\\Users\\u\\.claude\\plugins\\cache\\devlog\\3.70.0\\devlog-supervisor.ps1") }));
    const s = await autostartStatus(f.run, "win32");
    expect(s).toMatchObject({ registered: true, current: false });
    expect(s.scriptPath).toContain("3.70.0");
  });
});

describe("enable / disable", () => {
  test("enable creates an every-minute task at this copy and overwrites (/f)", async () => {
    const f = fake(() => ({ code: 0, out: "SUCCESS" }));
    expect(await enableAutostart(f.run, "win32")).toEqual({ ok: true });
    expect(f.calls[0]).toEqual(["/create", "/tn", "DevLogGuard", "/sc", "minute", "/mo", "1", "/tr", taskCommand(supervisorPath()), "/f"]);
  });
  test("disable deletes the task", async () => {
    const f = fake(() => ({ code: 0, out: "SUCCESS" }));
    expect(await disableAutostart(f.run, "win32")).toEqual({ ok: true });
    expect(f.calls[0]).toEqual(["/delete", "/tn", "DevLogGuard", "/f"]);
  });
  test("a schtasks failure comes back as an error, never a throw", async () => {
    const f = fake(() => ({ code: 1, out: "ERROR: Access is denied.\r\n" }));
    expect(await enableAutostart(f.run, "win32")).toEqual({ ok: false, error: "ERROR: Access is denied." });
  });
  test("other platforms refuse without calling anything", async () => {
    const f = fake(() => ({ code: 0, out: "" }));
    expect((await enableAutostart(f.run, "linux")).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
});
