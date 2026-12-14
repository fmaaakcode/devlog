// "Start DevLog with the computer" — registers devlog-supervisor.ps1 as the
// DevLogGuard scheduled task (every minute; it starts the daemon only when the
// port is dead). Without it a reboot stops every scan and phone notification
// until the next Claude session opens.
//
// Windows only; other platforms report unsupported and the dashboard says so.
// The task runs `conhost --headless powershell ...`: a plain powershell action
// flashes a console window every minute, and -WindowStyle Hidden still flashes.
// -ExecutionPolicy Bypass is process-scoped and needed because Windows' default
// policy refuses to run a local unsigned script.
//
// A plugin install moves to a new folder on every update, so a task registered
// from an older copy points at a script that may no longer exist: status()
// reports `current: false` and the dashboard offers to re-register.

import { join } from "node:path";
import { bunSpawn } from "./spawn";

export const TASK_NAME = "DevLogGuard";
export const supervisorPath = (): string => join(import.meta.dir, "..", "devlog-supervisor.ps1");

export const taskCommand = (script: string): string =>
  `conhost.exe --headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;

export interface AutostartStatus { supported: boolean; registered: boolean; current: boolean; scriptPath?: string }

export type Runner = (args: string[]) => Promise<{ code: number; out: string }>;

const runSchtasks: Runner = async (args) => {
  const proc = bunSpawn(["schtasks", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 15_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out: out || err };
};

const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();

/** The .ps1 path inside a task's XML <Arguments>, or null. */
export function scriptFromXml(xml: string): string | null {
  const args = xml.match(/<Arguments>([\s\S]*?)<\/Arguments>/)?.[1] ?? xml.match(/<Command>([\s\S]*?)<\/Command>/)?.[1] ?? "";
  const unesc = args.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return unesc.match(/-File\s+"([^"]+\.ps1)"/i)?.[1] ?? unesc.match(/-File\s+(\S+\.ps1)/i)?.[1] ?? null;
}

export async function autostartStatus(run: Runner = runSchtasks, platform = process.platform, task = TASK_NAME): Promise<AutostartStatus> {
  if (platform !== "win32") return { supported: false, registered: false, current: false };
  const r = await run(["/query", "/tn", task, "/xml"]).catch(() => ({ code: 1, out: "" }));
  if (r.code !== 0) return { supported: true, registered: false, current: false };
  const scriptPath = scriptFromXml(r.out) ?? undefined;
  return { supported: true, registered: true, current: !!scriptPath && norm(scriptPath) === norm(supervisorPath()), ...(scriptPath && { scriptPath }) };
}

/** Register (or re-point) the task at THIS copy's supervisor. /f overwrites. */
export async function enableAutostart(run: Runner = runSchtasks, platform = process.platform, task = TASK_NAME): Promise<{ ok: boolean; error?: string }> {
  if (platform !== "win32") return { ok: false, error: "unsupported platform" };
  const r = await run(["/create", "/tn", task, "/sc", "minute", "/mo", "1", "/tr", taskCommand(supervisorPath()), "/f"]).catch(e => ({ code: 1, out: String(e) }));
  return r.code === 0 ? { ok: true } : { ok: false, error: r.out.trim().slice(0, 300) || `schtasks exit ${r.code}` };
}

export async function disableAutostart(run: Runner = runSchtasks, platform = process.platform, task = TASK_NAME): Promise<{ ok: boolean; error?: string }> {
  if (platform !== "win32") return { ok: false, error: "unsupported platform" };
  const r = await run(["/delete", "/tn", task, "/f"]).catch(e => ({ code: 1, out: String(e) }));
  return r.code === 0 ? { ok: true } : { ok: false, error: r.out.trim().slice(0, 300) || `schtasks exit ${r.code}` };
}
