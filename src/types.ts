// The shape of everything DevLog persists — the contract shared by the store
// (data.ts), the routes, the exporters and the dashboard. Types only: this file
// deliberately contains no logic and imports nothing, so any module can depend
// on it without pulling in the store or creating a cycle.
//
// DevLogData is the whole on-disk state; the split store files (tags.json,
// events.json, plans.json, projects.json, meta.json) are slices of it, so a
// field added here must be given a home in data.ts's write phases or it will be
// dropped on the next save.
//
// Optional fields are almost always BACKWARD COMPATIBILITY, not "sometimes
// interesting": stores written by older versions simply lack them, and readers
// must handle the absent case rather than assume a default. Anything marked as
// such stays optional forever.

export interface MemoryFile {
  file: string;
  name: string;
  description: string;
  type: string;
  body?: string;  // Markdown content after frontmatter, capped at ~3 KB for tooltips
}

export interface ProjectProfile {
  name: string;
  path: string;
  description: string;
  about?: string;
  blueprint: string[];
  language: string;
  framework: string;
  // `eco` is the internal registry-ecosystem key (ecoMap values: "npm",
  // "crates.io", "pypi", …) stamped by the manifest parser that found the
  // library. Absent on profiles stored before the multi-ecosystem fix —
  // consumers fall back to ecoMap[language] then.
  /** `dir`: the subfolder whose manifest declared it (absent = project root). */
  libraries: { name: string; version: string; dev?: boolean; eco?: string; dir?: string }[];
  /** Indirect libraries whose version the manifest forces (npm/bun overrides,
   *  yarn resolutions, pnpm.overrides) — apart from `libraries`, which every
   *  consumer reads as "direct dependencies" (manifest-overrides.ts). */
  forced?: { name: string; version: string; eco?: string }[];
  files: Record<string, number>;
  directories: string[];
  totalFiles: number;
  lastScan: string;
  /** The dependency files that scan read, with their modification times: what a
   *  later check compares to see one deleted, restored or added (manifest-freshness.ts). */
  manifestStamps?: Record<string, number>;
  runtime?: RuntimeInfo;
  /** Tool versions the project's CI workflows pin (ci-toolchain.ts) — shown
   *  beside the declared runtime, never read as the project's own runtime. */
  ciToolchain?: CiTool[];
  vulnResults?: Record<string, VulnResult>;
  /** When the last COMPLETE OSV pass finished (every queried group answered).
   *  Absent = never security-scanned; a freshness-only round (vcpkg, OSV
   *  disabled, outage) does not stamp it — the client report reads this as
   *  "last security scan", so a freshness date here was a false claim (#1104). */
  vulnScanDate?: string;
  /** When the last library scan (freshness and/or OSV) ran at all — the
   *  staleness sweep's clock, separate from the security claim above. */
  libScanDate?: string;
  memoryFiles?: MemoryFile[];
  docFiles?: MemoryFile[];
  // Git/GitHub link (L1). Populated when the project root is a git repo
  // with a remote. `gitRemote` is the raw URL from `git config`; the
  // `gitRepoSlug` is normalised to "owner/repo" for the cases we can
  // recognise (github.com / gitlab.com / bitbucket); falsy otherwise.
  gitRemote?: string;
  gitRepoSlug?: string;
  // Per-project monotonic counter for numbered items (todos, bugs, security,
  // plan steps). Never reused — closed items keep their number for history.
  nextItemNum?: number;
  // ISO timestamp of when the project path was first observed missing.
  // Marked instead of deleted (P1.1 / code-quality#1) so disconnected
  // external drives / WSL mounts don't lose all tags + plans on a stat
  // failure. Cleared when the path becomes accessible again.
  disconnectedSince?: string;
  /** Random identity mirrored in `<path>/.devlog/project.json` (project-identity.ts):
   *  how a moved, copied or same-named folder is told apart from this project
   *  without trusting its name or path. Absent until the project's first hook. */
  id?: string;
  /** Set by the user only (project-role.ts). Absent = an ordinary project. */
  role?: ProjectRole;
}

export interface ProjectRole { kind: "specialist"; desc?: string }

/** One message between two tracked folders (inbox.ts). Both ends are held by
 *  project identity (`id`), so a rename or a move never loses the message;
 *  `name`/`path` are what they were at send time, shown if that end is deleted. */
export interface InboxMessage {
  id: string;
  /** "report" waits for accept/reject; "fyi" is news and needs no answer; "direct"
   *  is a copy of what one session told another itself (direct-messages.ts). */
  kind: "report" | "fyi" | "direct";
  from: { id: string; name: string; path: string };
  to: { id: string; name: string };
  text: string;
  /** Name of the sender's stored document this message points at. */
  doc?: string;
  /** Only when `text` was cut or a value blanked: tells two such messages apart. */
  mark?: string;
  /** Number in the RECEIVER's sequence; the accepted item keeps it. Reports only. */
  num?: number;
  status: "pending" | "accepted" | "rejected";
  reason?: string;
  timestamp: string;
  resolvedAt?: string;
  session_id?: string;
  /** fyi: when the receiver read it. */
  readAt?: string;
  /** A release announced by DevLog itself (standing-orders.ts), not by a session. */
  release?: string;
  /** Handed to a session together with what the user ordered for it: never twice. */
  carriedAt?: string;
  /** Last outcome the SENDER was shown — a newer one counts as news again. */
  outcomeSeen?: string;
}

export interface VulnResult {
  status: string;     // "safe" | "update" | "danger"
  icon: string;       // "check" | "x" | "warning"
  eco?: string;       // registry it was judged in; absent on rows stored before 2026-12-30
  message: string;
  vulns: number;
  notices?: number;   // informational advisories (unmaintained/unsound) — warnings, not CVEs
  severity?: string;  // "none" | "low" | "moderate" | "high" | "critical"
  topVuln?: { id: string; score: number; severity: string } | null;
  fixVersion?: string;
  latestVersion?: string;
  isLatest?: boolean;
  detailsUrl?: string;
  latestReleaseDate?: string;  // ISO publish date of latestVersion (native registry)
  fixReleaseDate?: string;     // ISO publish date of fixVersion (external API)
  daysSinceLatest?: number | null;
  daysSinceFix?: number | null;
  /** From the full version history (dep-check.ts behindInfo), only when behind:
   *  how many stable releases are newer than installed, the oldest of them (how
   *  long you've been behind), and the newest one already ≥7 days old. */
  behind?: number;
  firstNewerDate?: string;
  daysSinceFirstNewer?: number | null;
  maturedVersion?: string;
  advisories?: Array<{ id: string; severity: string; summary: string; fix: string; url: string; kind?: string }>;
  transitive?: boolean;  // vuln came from an indirect (transitive) dependency, not a direct one
  /** For a transitive one: the chain that drags it in, direct library first and
   *  the immediate parent last (lockfile-tree.ts chainTo). Absent when unknown. */
  via?: string[];
  // Official one-liner from the registry (npm description / crates description /
  // pypi summary) — captured from the SAME response the freshness lookup already
  // fetches, so it costs no extra request. Feeds the deps explainer page (#663).
  description?: string;
}

export interface RuntimeInfo {
  name: string;       // "Bun", "Node", "rustc", "Go", "GCC", "Python", "PHP"
  version: string;    // "1.3.11", "1.78.0", "1.22", etc.
  edition?: string;   // Rust: "2021", C/C++: "C++20", TS: "ESNext"
}

export interface CiTool {
  tool: string;      // "Bun", "Node", "Go", "Python", "Rust"
  version: string;   // as written in the workflow, quotes stripped
  file: string;      // workflow file name, e.g. "test.yml"
}

export interface EventEntry {
  id: string;
  project: string;
  event: string;
  tool?: string;
  type: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
  content?: string;
  command?: string;
  /** Command events only: numeric exit code when the harness's tool_response
   *  carried one. Absent = unknown (older hooks, tools without a code). */
  exit_code?: number;
  /** Command events only: outcome verdict — from the exit code, an interruption,
   *  or a test-runner summary line. Absent = unknown; consumers fail OPEN on it
   *  (unknown must never be treated as failure). */
  ok?: boolean;
  /** Command events only: the transcript tool_use id the hook payload carried
   *  (absent on older hooks). The Stop-time outcome backfill matches on it. */
  tool_use_id?: string;
  description?: string;
  agent_type?: string;
  agent_id?: string;
  session_id?: string;
  /** SessionStart only: the project's absolute path at event time. The registry
   *  (projects.json) is otherwise the sole name→path record — this makes the
   *  event log a recovery source if the registry is ever lost. */
  cwd?: string;
  note?: string;
  timestamp: string;
  lines_added?: number;
  lines_removed?: number;
  retention?: "hot" | "warm";
  /** Warm change/create rows only: the FULL row (with its diff) was appended
   *  to the monthly archive when it left the hot tier, so the cold eviction
   *  later must not archive this stripped copy a second time. */
  archived?: true;
}

export interface WorklogEntry {
  id: string;
  project: string;
  text: string;
  timestamp: string;
}

/** What one manifest held before a release wrote it. `parts` when a file holds
 *  several versions: TOML section, Cargo.lock crate, or .rc spot → its own. */
export interface BumpRecord { file: string; from: string; to: string; parts?: Record<string, string> }

export interface TagEntry {
  id: string;
  project: string;
  tag: string;
  content: string;
  session_id?: string;
  timestamp: string;
  /** Model id that emitted this tag (#695) — captured from `message.model` on the
   *  transcript's assistant entry by the Stop hook, per segment (so a mid-session
   *  /model switch attributes each tag to its actual author). Permanent "who did
   *  it" record; absent on pre-#695 history and on the transcript-less fallback path. */
  model?: string;
  /** Contextual memory: capped prose excerpt from the response segment that
   *  emitted this tag — the reasoning at capture time, preserved before the
   *  transcript auto-deletes. Problem/fix/decision tags only; absent elsewhere. */
  context?: string;
  /** Optional `!` modifier on the tag — marks a breaking change. */
  breaking?: boolean;
  /** Per-project numeric ID for openable tags (todo, bug found, security*).
   *  Lets Claude close items by `-(done) #5` instead of verbatim text. */
  num?: number;
  /** Closers only: the item numbers this row closes. `content` holds the item's
   *  words for the reader; THIS is the identity, so two items with the same text
   *  never close each other. An empty list closes nothing (an imported reference
   *  whose target is unknown). Absent on a text closer and on older history,
   *  which keep matching by text. Read it through closerNums(). */
  closes?: number[];
  /** Release tags only: the manifest version that was in effect BEFORE this
   *  release bumped it. Lets a rollback restore the previous version even when
   *  no earlier release tag exists (QA #2). */
  prevVersion?: string;
  /** Release tags only: every manifest this release wrote (paths relative to the
   *  project), so an undo restores exactly those. Absent on older releases,
   *  which fall back to `prevVersion`. */
  bumped?: BumpRecord[];
  /** Story tags only (narrative layer P2): the item numbers the SAME batch
   *  closed — the work this story narrates. */
  relatedNums?: number[];
  /** Problem reports only (#556): the CLOSED report this one likely reopens —
   *  a fix that didn't hold, detected at ingest (reopen.ts) and stored so
   *  recurrence is queryable data (retro ⟲, dashboard badge). Advisory. */
  relatedTo?: number;
  /** Closers only: the Stop hook echoed this closure back to Claude in the
   *  same turn («✓ أُغلق #N — text», live POST). The UserPromptSubmit sibling
   *  reminder must NOT announce it a second time — one closure was reaching
   *  the session viewer three times (tag → Stop confirm → prompt reminder).
   *  Absent on queue-drained batches (their confirmation never reached
   *  Claude, so the reminder is the only report) and on all older history. */
  confirmed?: true;
  /** #855 — claim-vs-trace verdict, stamped at capture and never recomputed:
   *  "supported" (the window recorded edits), "unsupported" (none, and no command
   *  channel that could hide them), "unverifiable" (commands ran, so absence
   *  proves nothing). Absent on knowledge tags, and on every tag stored before
   *  this shipped — absence is NOT a failed check. See src/claim-evidence.ts. */
  evidence?: "supported" | "unsupported" | "unverifiable";
  /** «قادمة» (upcoming): a deferred open item. Still numbered, still closable
   *  by `#N`, but excluded from the release guard, the built-without-closure
   *  warnings and the "Open now" counts — recorded ambition, not tracked debt.
   *  Set by `-(upcoming)` (create or convert), cleared by `-(todo) #N`. */
  upcoming?: boolean;
  /** Scanner-authored security tags (#1101): the claim's identity,
   *  `eco:name@version`. Wording drift (language flip, severity re-rating,
   *  a new fix version) updates the open tag's text in place instead of
   *  opening a new numbered item and closing the old one with a "security fix"
   *  that never happened. Absent on tags stored before this shipped — those
   *  keep text identity and are never merged (decision 2026-09-06, §5.4). */
  secKey?: string;
  /** Closers only (#998): the text written after the leading `#N` run — the
   *  cause of a bug fix, the note of a done. Kept HERE because `content` is
   *  rewritten to the opener's text at ingest (#482) and the tail was being
   *  discarded with it — every root cause the Stop guard asked for since it
   *  shipped was thrown away at the door. Absent when nothing was written. */
  cause?: string;
  /** Closers only (#998): failure class from the closed vocabulary
   *  (src/failure-class.ts), written as `[word]` right after `#N`. Absent =
   *  unclassified (an honest answer, counted as such). */
  failureClass?: string;
  /** Set when the class was assigned after the fact (a backfill session), not
   *  by the closer at closure time — so the two are never counted as one. */
  failureClassBackfilled?: true;
  /** Position memory (#486): files the capturing session touched since its
   *  previous tag batch (normalized absolute paths, capped). Feeds the
   *  dashboard file story and the PreToolUse "file history" injection. */
  files?: string[];
}

export interface PlanStep {
  text: string;
  completed: boolean;
  // Phase code captured from the nearest preceding "### Pn …" heading
  // (e.g. "P0", "P4", "P11"). Enables -(done) Pn to close a whole phase.
  phase?: string;
  /** Per-project numeric ID, assigned when the step is first registered. */
  num?: number;
  /** Closed by `-(dropped)` — ARCHIVED in place (not spliced out) so
   *  already-closed detection and `-(ask:closed)` can still find it (#410).
   *  A dropped step is closed-but-not-completed: excluded from the open set and
   *  from status/release rendering, distinct from `completed` (a `[x]`). */
  dropped?: boolean;
  /** «قادمة» for THIS step only (#806): `-(upcoming) #N` on a step defers the
   *  step, not its siblings — the release guard, closure nags and open counts
   *  skip it while the rest of the plan stays committed. Cleared by
   *  `-(todo) #N`. Complements the plan-level flag (dashboard ☾ button), which
   *  still defers every step at once. */
  upcoming?: boolean;
}

/**
 * A tag (or plan step) removed by `-(undo)`, as written to the `undone` archive
 * stream (#584). `-(undo)` used to splice the row out and lose it forever — the
 * last hard delete in a codebase whose retention explicitly archives instead. The
 * row keeps its full original shape under `entry`, so restoring it is a re-POST,
 * not a reconstruction.
 */
export interface UndoneRecord {
  undoneAt: string;
  project: string;
  kind: "tag" | "plan-step";
  /** plan-step only: which plan it was cut from, and the .md it round-trips to. */
  planTitle?: string;
  planFile?: string;
  entry: TagEntry | PlanStep;
}

export interface PlanEntry {
  id: string;
  project: string;
  title: string;
  steps: PlanStep[];
  file_path: string;
  timestamp: string;
  updatedAt: string;
  /** Upcoming plan: ALL its open steps don't block a release or trigger closure
   *  nags. Toggled from the dashboard ☾ button (whole plan). A single step is
   *  deferred by `-(upcoming) #N` → `PlanStep.upcoming` instead (#806);
   *  `-(todo) #N` on a step of a plan-level-deferred plan promotes the plan. */
  upcoming?: boolean;
}

export interface InjectionEntry {
  id: string;
  project: string;
  type: string; // "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "MailWake"
  content: string;
  chars: number;
  session_id?: string;
  timestamp: string;
  /** PreToolUse file-story injections only: the opened file (normalized), so
   *  the same file injects at most once per session. */
  file_path?: string;
}

export type MailAlert = "now" | "prompt" | "off";
/** What Claude does with a report: ask at each step (classic), verify then ask
 *  once, or carry it out and tell (standing-orders.ts). */
export type MailAction = "ask" | "check" | "do";
/** Does Claude ask before sending to another project? "usual" = nothing is said. */
export type MailSend = "usual" | "ask" | "send";
export type OrderEvent = "release" | "report" | "news";

/** The user's own words for what to do when something arrives (standing-orders.ts). */
export interface StandingOrder {
  num: number;
  /** Identity of the project that carries it out. */
  owner: string;
  on: OrderEvent;
  /** Absent = from any project. */
  from?: { id: string; name: string };
  text: string;
  /** Only when a value was blanked in `text`: tells two such orders apart. */
  mark?: string;
  at: string;
  off?: boolean;
}

export interface InjectionConfig {
  sessionStart: boolean;
  userPromptSubmit: boolean;
  preToolUseRead: boolean;
  // Surface outdated-library awareness on SessionStart (count + 3 oldest).
  // Independent per-project toggle; default on. Fires even when `sessionStart`
  // is off — in that case it injects a standalone outdated-libs block.
  outdatedLibs: boolean;
  // Nudge Claude to fill a missing `desc` / `about`. Independent per-project
  // toggle; default on. Fires even when `sessionStart` is off (mirrors
  // `outdatedLibs`) so a project with the summary disabled can never stay
  // description-less forever. Self-silencing: each nudge disappears once its
  // field is set; `about` waits for ≥3 builds before nagging.
  describeNudge: boolean;
  // One session-start line when a new Rust/Bun came out and was not yet compared
  // with this project (toolchain-news.ts). Off = no line and no lookup for it.
  toolchainNews: boolean;
  // Show the «قادمة» (upcoming) awareness line in the SessionStart /
  // UserPromptSubmit summaries. Off = upcoming items stay dashboard-only.
  upcomingItems: boolean;
  // How an open session learns of mail from another project (inbox.ts):
  // "now" wakes it even while the user is silent (mail-wait.ts), "prompt" says it
  // with the user's next message, "off" leaves it to the dashboard.
  mailAlert: MailAlert;
  mailAction: MailAction;
  /** When mailAction was chosen: older mail is not acted on. */
  mailActionAt?: string;
  mailSend: MailSend;
  claudeMd: boolean;
  contextMd: boolean;
  // Standards enforcement (PreToolUse gate + Stop check). Per-project, ON by
  // default. Setting it false for a project writes a `.devlog/standards-off`
  // marker the hooks read locally; manual -(ask:rules) still works either way.
  standardsEnforce?: boolean;
}

export interface ClaudeSession {
  pid: number;
  sessionId: string;
  cwd: string;
  startedAt: number;
  kind?: string;
  entrypoint?: string;
  alive: boolean;
}

export interface DescendantProcess {
  pid: number;
  name: string;
  command: string;
  parentPid: number;
  /** Process start (epoch ms) — the identity that survives pid reuse (#1062).
   *  Absent only on rows stored before it was tracked; those are dropped on
   *  the next refresh because they cannot be re-identified. */
  created?: number;
  claudePid: number;
  sessionId: string;
  project: string;
  firstSeen: string;
  lastSeen: string;
  orphaned: boolean;
}

// Narrative layer P1: the user's own words that opened a captured turn — the
// "why" the work tags never carry. One row per capture batch (never per tag);
// `tagIds` links it to the tags that batch stored. Verbatim but CAPPED at the
// hook (700 chars) and re-capped at storage; only type:"text" user blocks are
// ever extracted, so tool results and attachments can't ride in. Lives in the
// meta store like worklog, FIFO-capped — see routes-tags.ts MAX_PROMPTS.
export interface PromptEntry {
  id: string;
  project: string;
  session_id?: string;
  text: string;
  tagIds: string[];
  timestamp: string;
}

export interface DevLogData {
  projects: Record<string, ProjectProfile>;
  events: EventEntry[];
  tags: TagEntry[];
  plans: PlanEntry[];
  worklog: WorklogEntry[];
  prompts?: PromptEntry[];
  injections: InjectionEntry[];
  /** Global injection settings — stored as DELTAS from DEFAULT_INJECTION_CONFIG
   *  (#810), never the merged blob: an absent key follows the code default and
   *  so inherits future changes to it. Resolve with getEffectiveConfig, which
   *  layers DEFAULT < this < per-project override. */
  injectionConfig: Partial<InjectionConfig>;
  projectInjectionConfigs: Record<string, Partial<InjectionConfig>>;
  descendants: DescendantProcess[];
  // One-time migration flags. Each migration runs once on startup, then
  // sets its key to `true` here so subsequent restarts skip it.
  migrations?: Record<string, boolean>;
  // Ambiguous closures the server rejected (e.g. multiple `Pn` tokens in
  // one `-(done)`). Surfaced in next SessionStart and cleared after, so
  // Claude learns instead of repeating the pattern silently (P1.9).
  rejections?: Array<{ id: string; project: string; reason: string; detail: string; timestamp: string }>;
  // Idempotency fingerprints of processed /api/tags batches (#591). The Stop
  // hook computes each from the RAW entries BEFORE any release-version
  // derivation, so a disk-queue replay of a batch the server already applied
  // is recognized and dropped — the whole-history content dedup can't catch
  // it, because a bare -(release) is stored WITH its computed version while
  // the replay arrives without one, minting a fresh number each time. Capped
  // (newest last).
  processedBatches?: string[];
  /** Messages between projects — deliberately outside `tags`: nothing in here is
   *  an open item or blocks a release until the receiver accepts it. */
  messages?: InboxMessage[];
  orders?: StandingOrder[];
}
