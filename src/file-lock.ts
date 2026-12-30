// Serializes a read → edit → write cycle on one file ACROSS processes. The Stop
// hook runs as its own process per session, so an in-memory queue cannot see the
// other writer: two sessions adding a rule at once both read the old file, both
// reported success, and the second rename erased the first one's rule. The
// atomic writer (atomic-write.ts) keeps one write whole; it cannot do this.
//
// The lock is a `<path>.lock` sibling created with O_EXCL, naming its holder's
// pid. A process that dies holding it leaves the file behind, so one older than
// STALE_MS is taken over, unless its holder still runs: a suspended process
// finishes its write when it wakes, over whatever was saved in the meantime.

import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { withLockRetry } from "./fs-retry";

const STALE_MS = 5_000;
const PID_REUSED_MS = 10 * 60_000;   // past this, a live pid is likely another program
const WAIT_MS = 8_000;   // longer than STALE_MS: a crash orphan never fails a write
const POLL_MS = 15;

// Windows answers EPERM/EBUSY/EACCES, not EEXIST, while the holder's unlink is
// still settling. A folder that is truly unwritable ends at WAIT_MS.
const CONTENDED = new Set(["EEXIST", "EPERM", "EBUSY", "EACCES"]);

function holderRuns(owner: string): boolean {
  const pid = Number(owner.match(/^(\d+):/)?.[1]);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as { code?: string })?.code === "EPERM"; }
}

async function takeOverIfStale(lock: string): Promise<void> {
  try {
    const seen = await readFile(lock, "utf-8");
    const age = Date.now() - (await stat(lock)).mtimeMs;
    if (age < STALE_MS || (age < PID_REUSED_MS && holderRuns(seen))) return;
    // Another waiter may have taken it over meanwhile: remove only the owner we judged.
    if (await readFile(lock, "utf-8") === seen) await unlink(lock);
  } catch { /* released or replaced while we looked: just try again */ }
}

/** Run `fn` while holding the lock for `path`. The folder must exist. Throws
 *  when the lock cannot be had, and then `fn` has not run. */
export async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try { await writeFile(lock, owner, { flag: "wx" }); break; }
    catch (e) {
      if (!CONTENDED.has((e as { code?: string })?.code ?? "") || Date.now() >= deadline) throw e;
      await takeOverIfStale(lock);
      await Bun.sleep(POLL_MS + Math.random() * POLL_MS);
    }
  }
  try { return await fn(); }
  finally {
    try { await withLockRetry(async () => { if (await readFile(lock, "utf-8") === owner) await unlink(lock); }); }
    catch { /* gone already, or it ages out as stale */ }
  }
}
