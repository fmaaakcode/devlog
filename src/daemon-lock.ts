// Data-dir single-writer lock (#435). The in-process write lock in data.ts
// serializes saves within ONE daemon; nothing stopped a second daemon on a
// different port from sharing the same DEVLOG_DATA_DIR — two in-memory caches,
// last write wins, silent clobber (same failure family as the 2026-07-04
// registry incident). A sentinel file + live HTTP probe closes that gap.
//
// Liveness is decided by the probe, not the pid: the recorded daemon must
// answer /api/daemon-id on its recorded port AND identify as the same pid and
// the same data dir. A pid check alone would false-positive during self-restart
// (the predecessor lingers ~250ms after freeing the port) and after pid reuse.
// Anything short of a full identity match — connection refused, timeout, other
// pid, other dir — means the lock is stale and the caller may take over.

import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export interface DaemonLockInfo {
  pid: number;
  port: number;
  dataDir: string;
  startedAt: string;
}

export function daemonLockPath(dataDir: string): string {
  return join(dataDir, "daemon.lock");
}

/** Path equality with Windows case-insensitivity — same rule the project
 *  resolver uses for cwd matching. */
function sameDir(a: unknown, b: string): boolean {
  const na = resolve(String(a ?? ""));
  const nb = resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

async function lockIsLive(holder: DaemonLockInfo, dataDir: string): Promise<boolean> {
  if (!Number.isFinite(holder?.port)) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${holder.port}/api/daemon-id`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
    const id = await r.json() as { pid?: number; dataDir?: string };
    return id.pid === holder.pid && sameDir(id.dataDir, dataDir);
  } catch {
    return false;   // refused / timeout / not a devlog — stale
  }
}

function readHolder(file: string): DaemonLockInfo | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as DaemonLockInfo; }
  catch { return null; }   // absent, unreadable or garbled → nobody to respect
}

/** A daemon takes the lock before it listens, so for its first moments it answers
 *  no probe. Its process running + a fresh lock = starting up, not abandoned. */
const STARTING_MS = 10_000;
function isStarting(holder: DaemonLockInfo): boolean {
  const age = Date.now() - Date.parse(holder.startedAt);
  if (!(age >= 0 && age < STARTING_MS)) return false;
  try { process.kill(holder.pid, 0); return true; }
  catch (e) { return (e as { code?: string })?.code === "EPERM"; }
}

/**
 * Take the single-writer lock for `dataDir`, or report the live holder.
 * Stale locks (dead process, freed port, foreign server) are overwritten; a
 * holder that is still starting is waited for. The folder is created first: on
 * a first run it did not exist, the write failed silently, and two daemons each
 * believed they were alone. Best-effort on write: a folder that cannot be
 * written must not block the daemon (it cannot save there either).
 */
export async function acquireDaemonLock(dataDir: string, port: number): Promise<{ ok: true } | { ok: false; holder: DaemonLockInfo }> {
  const file = daemonLockPath(dataDir);
  for (;;) {
    const holder = readHolder(file);
    if (holder && holder.pid !== process.pid) {
      if (await lockIsLive(holder, dataDir)) return { ok: false, holder };
      if (isStarting(holder)) { await Bun.sleep(150); continue; }
      if (readHolder(file)?.pid !== holder.pid) continue;   // someone took it during the probe
    }
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(file, JSON.stringify({ pid: process.pid, port, dataDir, startedAt: new Date().toISOString() } satisfies DaemonLockInfo));
    } catch (e) {
      console.error(`[lock] cannot write ${file} (${(e as Error)?.message}) — running without the single-daemon guard`);
      return { ok: true };
    }
    // Two daemons can reach the write together; the last one owns the file, the
    // other sees that here and goes back to waiting on it.
    await Bun.sleep(60);
    if (readHolder(file)?.pid === process.pid) return { ok: true };
  }
}

/** Delete the lock iff THIS process owns it — ordering-safe during restart,
 *  where the successor has usually already overwritten it with its own pid. */
export function releaseDaemonLock(dataDir: string): void {
  try {
    const holder = JSON.parse(readFileSync(daemonLockPath(dataDir), "utf8")) as DaemonLockInfo;
    if (holder.pid === process.pid) rmSync(daemonLockPath(dataDir), { force: true });
  } catch { /* absent or not ours — nothing to do */ }
}
