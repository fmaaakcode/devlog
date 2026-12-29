// A folder's git remote (origin), read from `.git/config` directly rather than by
// spawning git: the dashboard must work on machines without git on PATH, and a
// per-scan subprocess is not free. Shared by the scanner (the profile's remote)
// and project-resolve (is this folder the same repository as a project whose
// registered folder is gone?).
//
// Supports the common URL forms and folds them into a clean `owner/repo` slug:
//   - https://github.com/owner/repo(.git)?
//   - git@github.com:owner/repo(.git)?
//   - ssh://git@gitlab.com/group/repo(.git)?
// Anything we don't recognise falls back to slug=undefined while keeping the
// raw URL — the dashboard can still render "🔗 remote" without a clean label.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Empty when the folder isn't a git repo or has no `[remote "origin"]` block. */
export function readGitRemote(projectPath: string): { remote?: string; slug?: string } {
  let text: string;
  try { text = readFileSync(join(projectPath, ".git", "config"), "utf-8"); } catch { return {}; }
  // We intentionally don't pull other remotes — only "origin" is conventional.
  const section = text.match(/\[remote\s+"origin"\][\s\S]*?(?=\n\[|$)/);
  const remote = section?.[0].match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1].trim();
  if (!remote) return {};
  const slug = parseRepoSlug(remote);
  return slug ? { remote, slug } : { remote };
}

function parseRepoSlug(url: string): string | undefined {
  // Strip a trailing .git so "owner/repo.git" → "owner/repo".
  const trimGit = (s: string) => s.replace(/\.git$/i, "");

  // https://host/owner/repo[/...]
  const https = url.match(/^https?:\/\/[^/]+\/([^/]+\/[^/?#]+)/);
  if (https) return trimGit(https[1]);

  // ssh://git@host/owner/repo
  const ssh = url.match(/^ssh:\/\/[^@]+@[^/]+\/([^/]+\/[^/?#]+)/);
  if (ssh) return trimGit(ssh[1]);

  // git@host:owner/repo
  const scp = url.match(/^[^@]+@[^:]+:([^/]+\/[^/?#]+)/);
  if (scp) return trimGit(scp[1]);

  return undefined;
}
