// Where a project's plans live, after the project moved.
//
// A plan is stored with the ABSOLUTE path of its .md, and that path is what a
// closure ticks and what a re-emitted plan is matched on. A rename or a move
// updated the project's own path and left its plans pointing at the old folder:
// from then on no checkbox was ticked, and re-emitting the plan registered a
// second copy with fresh numbers. The movers call rehomePlans; healProjects
// repairs data written before they did, on any machine, with no user step.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { withData } from "./data";
import { docsDirFor } from "./doc-store";
import { ensureProjectIdentity } from "./project-identity";
import { migrateMemoryDir } from "./project-rename";
import { softFail } from "./soft-fail";
import { pathsEqual } from "./path-utils";
import type { DevLogData, PlanEntry } from "./types";

type Exists = (path: string) => boolean;
export interface MovedPlan { project: string; title: string; from: string; to: string }

// The file name only: whatever stood before `.devlog/docs/` is the old folder,
// possibly another machine's (`/Users/…` in a store now read on Windows).
const DOC_FILE_RE = /[\\/]\.devlog[\\/]docs[\\/]([^\\/]+\.md)$/;

/** Where `plan` should point: its file inside the project's CURRENT folder.
 *  Null unless that file is really there and no other plan is registered on it. */
function homeOf(data: DevLogData, plan: PlanEntry, exists: Exists): string | null {
  const root = data.projects[plan.project]?.path;
  const file = plan.file_path?.match(DOC_FILE_RE)?.[1];
  if (!root || !file) return null;
  const home = join(docsDirFor(root), file);
  if (pathsEqual(home, plan.file_path) || !exists(home)) return null;
  return data.plans.some(p => p !== plan && pathsEqual(p.file_path, home)) ? null : home;
}

/** Point `project`'s plans at its current folder. */
export function rehomePlans(data: DevLogData, project: string, exists: Exists = existsSync): MovedPlan[] {
  const moved: MovedPlan[] = [];
  for (const plan of data.plans ?? []) {
    if (plan.project !== project) continue;
    const to = homeOf(data, plan, exists);
    if (!to) continue;
    moved.push({ project, title: plan.title, from: plan.file_path, to });
    plan.file_path = to;
  }
  return moved;
}

/** After a folder move recognised by its git remote (scanner.ts): Claude's memory
 *  cards and the plans follow the project's new path. */
export async function carryRelocated(data: DevLogData, project: string, from: string): Promise<void> {
  try { await migrateMemoryDir(from, data.projects[project].path); } catch (e) { softFail("doInject.migrateMemoryDir", e); }
  rehomePlans(data, project);
}

/** Projects that cannot be recognised after a move yet: a live folder DevLog
 *  already writes in (`.devlog/` exists) with no id. Others get theirs on their
 *  next session, and a folder DevLog never wrote in is left alone. */
const lacksId = (data: DevLogData, exists: Exists) => Object.keys(data.projects).filter(n => {
  const p = data.projects[n];
  return !p.id && !!p.path && exists(join(p.path, ".devlog"));
});

/** Read-only: is there anything for healProjects to do? */
export function needsHealing(data: DevLogData, exists: Exists = existsSync): boolean {
  return data.plans.some(p => homeOf(data, p, exists) !== null) || lacksId(data, exists).length > 0;
}

/** The daemon's periodic pass. The check runs on the snapshot, so the lock and a
 *  save happen only when something is really stale. */
export async function healStore(snapshot: DevLogData): Promise<void> {
  if (!needsHealing(snapshot)) return;
  const done = await withData(async d => healProjects(d), { touches: ["projects", "plans"] });
  for (const m of done.plans) console.warn(`[heal] plan '${m.title}' of '${m.project}': ${m.from} → ${m.to}`);
  if (done.ids.length) console.warn(`[heal] ids given to: ${done.ids.join(", ")}`);
}

export function healProjects(data: DevLogData, exists: Exists = existsSync): { plans: MovedPlan[]; ids: string[] } {
  const ids = lacksId(data, exists);
  for (const name of ids) ensureProjectIdentity(data, name);
  return { plans: Object.keys(data.projects).flatMap(n => rehomePlans(data, n, exists)), ids };
}
