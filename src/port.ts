// The daemon's port, read the same way by the daemon and by every hook: if one of
// them falls back on a garbled value and the other does not, they never meet.

/** R3 #6: a garbled DEVLOG_PORT used to flow NaN into Bun.serve (opaque boot
 *  failure) and into every list derived from the port. Fall back to the default
 *  with a loud line instead: a wrong-but-running port is diagnosable. Leading
 *  digits win (`8080abc` → 8080) on purpose: never break a working setup. */
export function resolvePort(raw: string | undefined, fallback = 7777): number {
  const p = parseInt(raw ?? "", 10);
  if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  if (raw !== undefined) console.error(`[config] DEVLOG_PORT=${JSON.stringify(raw)} is not a valid TCP port — using ${fallback}`);
  return fallback;
}
