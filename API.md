# DevLog HTTP API

> Localhost-only (`127.0.0.1`). Every route is wrapped by `guard()` (Host allowlist,
> `Sec-Fetch-Site`/`Origin` checks, `application/json` on mutating methods).
>
> **This file is guarded** by `test/api-routes-documented.test.ts`: it fails if a
> route is added/removed in code without updating this list. Keep it in sync.

## Static / viewer (`routes-static.ts` + server bootstrap)
- `/` — dashboard HTML
- `/stack-map.html` — stack-map viewer
- `/features.html` — features page
- `/deps.html` — the deps explainer page: every manifest library with its recorded purpose line, official registry description and vuln/outdated status (opened from the dashboard's dependencies button; `?project=`)
- `/assets/:file` — whitelisted static assets
- `/api/file` — read a project file (symlink-safe, text/plain + nosniff)
- `/releases/:project` — 301 redirect to the project's slashed index page, so the pages' relative links resolve
- `/releases/:project/:version` — one rendered release page (the index included, as version "index.html")
- `/ws` — WebSocket (live dashboard updates)

## Core data
- `/api/data` — full DevLogData snapshot (GET)
- `/api/ping` — liveness (GET)
- `/api/daemon-id` — daemon identity `{pid, dataDir, port}` for the data-dir single-writer lock probe (GET)
- `/api/boot` — daemon boot timestamp / freshness (GET)
- `/api/token` — destructive-endpoint token for the dashboard (GET; `{required:false}` unless `DEVLOG_REQUIRE_TOKEN=1`)
- `/api/server/stop` — stop the daemon (POST, audited, token-gated when enabled)
- `/api/server/restart` — self-restart: close both loopback listeners → spawn replacement → exit (POST, audited, token-gated when enabled; `DEVLOG_NO_RESPAWN=1` degrades to stop). A freshness watchdog also triggers this hand-over automatically when the code on disk is newer than the running process and the system is idle (source quiet ≥20s, no mutating request ≥30s, one attempt per source state); disable with `DEVLOG_AUTO_RESTART=0`

## Tag protocol (`routes-tags.ts`)
- `/api/tags` — the tag-processing pipeline (POST). Body may carry `user_prompt` (narrative layer P1): the turn-opening user words, stored ONCE per batch in the `prompts` meta store (continuations with the same text merge their `tagIds`), head-capped at 700 chars, only for batches that stored entries
- `/api/tags/:project` — one project's tags, newest-first, `?limit=` (GET)
- `/api/recall` — recall search behind `-(ask:search)` (GET, `?q=..&cwd=..&all=1&limit=8`): BM25 with Arabic/English normalization over the stored tags (`recall.ts`), scoped to the cwd's project unless `all=1` widens it to every project. Read-only
- `/api/tag/:id` — delete a tag (DELETE, token-gated when enabled)
- `/api/tag/:id/drop` — withdraw an OPEN todo / bug report from the dashboard (POST, token-gated with the same prefix): stores a `dropped` closer exactly as `-(dropped) #N` would (`#N text`, `cause` = dropped from the dashboard), so the item leaves the open set but stays in the history. 404 unknown id, 400 not a todo/bug, 409 already closed
- `/api/undone` — tags/plan-steps removed by `-(undo)`, read on demand: no params → available months; `?month=YYYY-MM` → that month's undone rows newest-first, `?project=` filters. `-(undo)` archives the row to `archive/undone-YYYY-MM.jsonl` before removing it (and refuses to remove it if that write fails), so each record carries the original entry verbatim — restoring is a re-POST to `/api/tags` (GET)
- `/api/classify` — classify recent change events (POST)

## Event / session capture (`routes-events.ts`)
- `/api/hook` — hook write hot-path: record an event (POST)
- `/api/session-summary` — roll a session's events into a summary (POST); shell writes (`sed -i`, heredoc, `>`) count as files
- `/api/command-outcomes` — backfill `ok`/`exit_code` on a session's verdict-less command events from the transcript's `Exit code N` / `is_error` tool results, which the Stop hook collects (the PostToolUse payload carries no exit code for Bash/PowerShell). Body `{ session_id, outcomes: [{ tool_use_id, command, ok, exit_code? }] }`; matches by `tool_use_id`, then by stored command text in order; never overwrites a capture-time verdict (POST)
- `/api/events/archive` — cold event archive, read on demand only: no params → available months; `?month=YYYY-MM` → that month's archived events, `?project=` filters. Events leaving the hot store (per-project cap eviction, retention cold-prune) are appended to monthly `archive/events-YYYY-MM.jsonl` files (closed months gzipped) instead of being deleted; a change row's full diff is also appended when the warm tier strips it (7 days), so the archive keeps what the hot store drops — the stripped copy is stamped `archived` and skipped at cold-prune (GET)

## Recall / history (`routes-changes.ts`)
- `/api/file-story` — position memory (#486): one file's timeline — tags whose capture window touched it (`TagEntry.files`, stamped at Stop time) + its change events; `?project=&path=` required (path may be project-relative), `&deep=1` also sweeps the cold event archive (GET)
- `/api/file-why` — the `ask:why` dossier for one file: its stated purpose (read from the file's own header) plus the decisions that shaped it, every report it caused with span/⟲/fix-reasoning, the newest work on it, and its last change; each section capped with a `…More` remainder. `?file=` plus either `?project=` or `?cwd=` required (file may be project-relative; a path outside the project root is refused for the header read) (GET)
- `/api/recent` — the `ask:recent` time door (plan narrative-layer P3): the previous session(s)' digest — the captured user prompts (P1), tags in order, files touched (project-relative) with edit sizes, commands run and which failed — newest session first. `?cwd=` or `?project=` required; window via `&sessions=N` (≤10, default 1) or `&days=N` (≤90); `&exclude=<session_id>` drops the asking session so a mid-session ask never gets its own work back (GET)
- `/api/changes` — recent code-edit events (GET)
- `/api/changes/last` — last-N edits (GET)
- `/api/changes/by-id/:id` — one event's full diff (GET)
- `/api/changes/session` — a session's edits + its stored-tag count (`tagCount`, feeds the Stop hook's untagged-session guard) (GET)

## Projects (`routes-projects.ts`)
- `/api/project-view/:name` — one project's full profile + its tags/events/plans slices, plus `tagsTotal`/`tagCounts` over the full log even when `?limit=` windows the rows; the dashboard's lazy alternative to `/api/data` (GET)
- `/api/project/:name` — delete a project (DELETE)
- `/api/project/:name/rename` — rename project + folder + memory (POST)
- `/api/project/:name/role` — mark the folder a specialist or an ordinary project, body `{ kind: "specialist"|"project", desc? }` (POST; `routes-inbox.ts`)
- `/api/inbox` — messages between projects: `incoming` (reports awaiting an answer, unread news) and `outgoing` (reports sent, each with its derived `outcome`), plus `mail`, the last 40 messages both ways for the page; `&seen=1` marks news read and answers known — sent by the Stop hook only (GET; `?project=` or `?cwd=`; `routes-inbox.ts`) — powers `-(ask:inbox)`
- `/api/inbox/wait` — one hold of `mail-wait.sh` (`session_id`, `watch`, `again`; project from `X-DevLog-Project-Dir`): 200 = wake the session with this text, 202 = ask again, 204 = stop waiting; carries mail and the outcome of a release the session asked for (GET; `routes-inbox.ts`, rules in `mail-wait.ts` and `release-wake.ts`)
- `/api/inbox/:project/:num` — answer a waiting report, body `{ action: "accept", as: "bug"|"todo"|"security" }` or `{ action: "reject", reason }`; 409 when already answered (POST; `routes-inbox.ts`)
- `/api/orders/:project` — the user's standing orders for mail that reaches this project: list (GET), add with `{ on: "release"|"report"|"news", from?, text }`, `from` a project name or path, absent = any (POST; `routes-orders.ts`)
- `/api/orders/:project/:num` — `{ action: "pause"|"resume"|"remove" }` (POST; `routes-orders.ts`)
- `/api/tombstones` — projects whose folder has been missing 30+ days, with how many tags/plans each log holds (GET)
- `/api/cleanup-tombstones` — deletes the logs of the named ones (POST `{ names: [...] }`, required; audited, token-gated when enabled)
- `/api/orphan-projects` — store names with no registry entry + their tag/event/plan counts (GET)
- `/api/cleanup-orphans` — purge store data for an explicit list of orphan names; registered names are refused (POST, audited, token-gated when enabled)

## Plans (`routes-plan.ts`)
- `/api/plan` — register/upsert a doc:plan, body `{ cwd, file_path, content }`; a missing or blank `file_path`/`content` is refused with 400 (POST)
- `/api/plan/:id` — hide a plan (DELETE, token-gated when enabled)
- `/api/plan/:id/upcoming` — defer a plan to «قادمة» or promote it back, body `{ upcoming: boolean }` (empty = defer; anything else is refused with 400) (POST, token-gated when enabled)
- `/api/changelog/since-last-release` — changelog JSON/markdown (GET)

## Standards / reports (`routes-standards.ts`)
- `/api/projects-summary` — lightweight per-project metadata + counts (GET; avoids full `/api/data`)
- `/api/open-items` — still-open numbered items, the release guard (GET)
- `/api/verdicts/:project` — per-item open/closed verdicts (todos/bugs/security) the dashboard cards render from; same resolvers as open-items (GET)
- `/api/closed-items` — closed items with when/how (GET; `?num=N` for one, else the 10 most recent, `&limit=N` up to 100) — powers `-(ask:closed)`
- `/api/standards` — the standards catalog (GET)
- `/api/rule-telemetry` — rule-effectiveness telemetry sink: gate hooks POST fire/ack/pass/adopt decisions, server stamps + appends JSONL (POST)
- `/api/dep-freshness` — dependency-freshness verdicts (GET)
- `/api/audit` — on-demand OSV audit report, plain text (GET)

## Features / client report (`routes-features.ts`)
- `/api/features` — the current capability inventory (feature tags resolved: updates applied, removed dropped, each attributed to its shipping release) + since-last-release counters for the release nudge (GET; `?project=` or `?cwd=`) — powers `-(ask:features)`
- `/api/features-backfill` — releases not covered by any declared capability, each with its summary + built/update material lines (GET; `?project=` or `?cwd=`) — powers `-(ask:backfill)`
- `/api/about` — the `-(ask:about)` payload: stored description + `aboutAt` (ABOUT.md mtime, else the last `about` tag), the scanner's facts (language, framework, runtime, file count, top folders, library counts, manifest `dirs`) and `drift` (`releasesSince`, `missingLibs`, `stalePurposes`) (GET; `?project=` or `?cwd=`)
- `/api/deps` — the deps-explainer payload (libraries carry `dir` when declared in a subfolder; `dirs` lists the folders when more than one): every manifest library annotated with its recorded purpose (`lib` tags, latest per name wins), cached registry description and vuln/outdated status, uncovered-first (GET; `?project=` or `?cwd=`) — powers `-(ask:deps)` and `/deps.html`
- `/api/record-audit` — the record's own audit: stored tags checked against TODAY's capture rules (swallowed reply prose, fragments cut mid-sentence, a tag head eaten by another body, document structure inside an oversized entry) plus `drift` (median content length per tag kind over time-ordered quarters). Reports FORM, never truth, and never repairs anything. `?project=` or `?cwd=`, `&all=1` widens to every project (GET) — powers `-(ask:record)`
- `/api/record-repair` — trim ONE audited entry to what today's rules would keep. `{id}` alone returns a before/after preview and writes nothing; `{id, confirm:true}` applies it. Refuses without an `id` (there is no bulk repair), refuses an unknown id, and refuses the write when the archive fails — the original is written to the `undone` archive stream BEFORE the entry is modified (POST, audited)
- `/api/failure-class-backfill` — failure-class backfill (#998). GET `?project=|?cwd=[&limit=30&offset=0]`: the closed bug/security reports whose closer carries no class, oldest closure first, each with its material (report text, prose around report and fix, the closer’s `cause`, fix files) plus coverage counts (`total`, `byCloser`, `backfilled`, `more`). POST `{assignments:[{closerId, class}], confirm?}`: without `confirm:true` a validated preview (`rows` from→to), nothing written; the whole batch is refused (422, `refused[]` with reasons) on an unknown id, a non-report closer, a word outside `src/failure-class.ts`, or a class the closer wrote itself — a previously backfilled class may be replaced. Confirmed writes archive every touched row to the `undone` stream FIRST (503 and nothing written if the archive fails), then set `failureClass` + `failureClassBackfilled:true` (audited). Driver: `bun scripts/backfill-failure-class.ts list|apply`
- `/api/retro` — the full problem corpus: every bug/security report, open and closed, with open/close dates, age in days and project-relative touched files, oldest first, plus `fragile` (files recurring across reports), `testGap` (fixes closed without their session touching a test — #585) and `modelStats` (the per-model scorecard) (GET; `?project=` or `?cwd=`) — powers `-(ask:retro)`
- `/api/model-stats` — the model scorecard (#695 follow-up): per-model aggregates from attributed tags — reports opened, closures/fixes, reopened fixes (⟲ charged to the closer), test-gap ratio and mean close age — plus the unattributed pre-#695 count (GET; `?project=` or `?cwd=`) — powers the dashboard's «أداء النماذج» modal
- `/api/trends` (`?project=` or `?cwd=`) — the project's whole history in time buckets: `weekly` (opened / done / released / vulnerabilities in own code / in libraries, rolling weeks from the first tag to now) draws the dashboard chart; `monthly` is the table the study aggregates embed (GET)
- `/api/study` — the deep-study corpus: whole-history aggregates (monthly trend, time-to-close medians, release hygiene, fragile files, the regression-test gap, capability coverage, work-rhythm behavior profile from tag timestamps) + narrative delta since the previous stored study + that study's conclusions digest (GET; `?project=` or `?cwd=`) — powers `-(ask:study)`
- `/api/docs` — the project's stored-docs index (doc:report/analysis/…; plans excluded) from `.devlog/docs/index.json` (GET; `?project=` or `?cwd=`) — powers the dashboard's «دراسات» chip
- `/api/doc-page` — one rendered doc page as HTML from `<project>/.devlog/docs/<slug>.html`; slug validated and path-checked against the docs dir (GET; `?project=`/`?cwd=` + `&slug=`)
- `/api/client-report` — the client-facing status page as HTML (GET; `?save=1` also persists `<project>/.devlog/client-report.html` and returns the path as JSON)

## Scan / vuln (`routes-scan.ts`)
- `/api/vuln/:project` — run a vuln scan (GET)
- `/api/upgrade-reminder` — behind the pre-update reminder (POST `{cwd, raises:[{eco,name,to}], all:[eco]}`): which of these raise a direct library that `-(ask:upgrade)` was not asked about. Local data only
- `/api/upgrade-notes` — behind `-(ask:upgrade)` (GET, `?cwd=..&name=lib[@version]`; `name=rust` or `bun` = the language itself, answered with `kind:"toolchain"`): the stable releases between the project's installed version and the newest, with their notes from GitHub releases (the API, then each release's own page when the hourly quota is out) / CHANGELOG.md (`upgrade-notes.ts`), plus `holes`: OSV advisories of the installed version (`holesStatus: "unknown"` when OSV did not answer). Notes are kept in the per-machine store beside the data dir (`cache/releases/`); long ones are also written to `.devlog/upgrades/` in the project. npm and crates.io; unread releases come back as `unfetched`, never as empty
- `/api/lib-advice` — version advisor behind `-(ask:lib)` (GET, `?cwd=..&names=a,b,c`): per name, the newest stable release ≥7 days old that OSV certifies clean (`lib-advisor.ts`); vulnerable matured candidates are stepped past (bounded), unknown names refused exactly (no near-miss guesses), `npm:`/`pypi:`/`crates:`/`go:`/`nuget:` prefix overrides the cwd project's ecosystem (Go: full module path required, short names refused). Read-only — no tags, no profile writes
- `/api/install-override` — conscious override of a KNOWN-vulnerable pinned install (#630) (POST, `{cwd, pins:[{eco,name,version,text}]}`): the install gate's ack pass-through posts here so the accepted risk lands as an open numbered `security` tag immediately (scanner-format text → the sweep dedupes/supersedes/auto-closes it like its own). Unknown cwd → `ok:false` (fail-open)
- `/api/check-stale/:project` — manifest-mtime staleness check (POST)
- `/api/scan/:project` — full manual rescan (POST)

## Injection (`routes-inject.ts`)
- `/api/inject` — run context injection (GET/POST). Types: SessionStart (primer + project profile), UserPromptSubmit (conditional open-items reminder + mid-session security alert: a vuln-scan `security` tag opened after the session's last injection and rated high/critical or `danger` is delivered at the next prompt, once per tag, bypassing the `userPromptSubmit` toggle), PreToolUse (position memory #486: compact file story on the session's first Read of a file with tag history; gated by `preToolUseRead`, no event recorded, no status.md export). The response may carry a top-level `systemMessage` — the ONE channel Claude Code shows the user for an exit-0 hook (stderr is discarded), so every "your tooling is broken" alert merges into it (`inject-warnings.ts`): a stale daemon (code on disk newer than boot, SessionStart), transcript-shape drift against parse-tags' assumptions (#582, SessionStart + UserPromptSubmit, once per session), and fresh log-integrity damage (#583, SessionStart, last 7 days, pointing at `doctor`)
- `/api/inject/preview` — preview injection without logging (GET)
- `/api/injections` — injection history (GET)
- `/api/injection/:id` — delete one history entry (DELETE)
- `/api/injection/config` — global + per-project config; `mailAlert` is `"now"|"prompt"|"off"`, `mailAction` is `"ask"|"check"|"do"` (`"do"` per project only), `mailSend` is `"usual"|"ask"|"send"`, `null` with a project = follow the global choice (GET/POST/DELETE)

## Processes (`routes-processes.ts`)
- `/api/sessions` — active Claude sessions (GET)
- `/api/processes` — a project's tracked processes/orphans (GET)
- `/api/processes/refresh` — force a descendant refresh (POST)
- `/api/kill-pid/:pid` — kill a tracked PID (POST, audited)

## Stack-map / tree (`routes-stack.ts`)
- `/api/stack/:project` — parsed DEVLOG_STACK.md + its mtime (GET)
- `/api/stack/:project/regenerate` — explicit regeneration; the only path that overwrites an existing stack file (POST, audited)
- `/api/stack/:project/layout` — saved node positions (GET/POST/DELETE)
- `/api/file-weight` — how load-bearing one file is: `dependents` (files importing it, from the same cached import-graph walk `/api/map` uses) plus `reports`/`openReports` (bug/security tags whose capture window touched it). `unknown:true` when the file is absent from the analysis — new, unanalyzed, or not source — so a caller gating on the number can fail open. `?file=` plus either `?project=` or `?cwd=` (GET)
- `/api/tree/:project` — project file tree (GET)
- `/api/map` — the code map behind `-(ask:map)`: files ranked by PageRank over the import graph, each with the purpose stated in its own header (heuristic only for files that document nothing), size, weight and top exports. `?q=` filters to one subsystem (matched on path, purpose and exports; multi-word = AND; no match → unfiltered top with `fellBack: true`). Computed from a LIVE analysis — never the possibly-stale DEVLOG_STACK.md — and cached per project for 5 minutes (GET; `?project=` or `?cwd=`)

## Workspace (`routes-workspace.ts`)
- `/api/worklog` — append a worklog note (POST)
- `/api/ignore` — toggle a `.devignore` entry (POST)

## Misc / utility (`routes-misc.ts`)
- `/api/config` — dashboard feature flags + this machine's Bun version (GET)
- `/api/toolchain-latest/:tool` — newest mature (≥7 days) release of a runtime tool, `Bun` or `rustc`, plus `fresh` when a newer one is still inside its first week (GET)
- `/api/updates` — upstream tool-update info (GET/POST)
- `/api/event/:id` — delete an event (DELETE)
- `/api/data/clear` — wipe all data (DELETE, X-Confirm)
- `/api/export/:project` — export one project's DEVLOG_STATUS.md (POST)
- `/api/export-all` — export every project's status (POST)

## Phone notifications (`routes-notify.ts`, spread into the misc group)
- `/api/notify` — ntfy settings for this machine (GET: settings with the topic, token redacted to `hasToken`; POST: patch `enabled` / `events` / `detailed` / `server` / `topic` / `token` / `regenerate` — turning it on with no topic mints a random one)
- `/api/notify/autostart` — "start DevLog with the computer": GET reports `{ supported, registered, current, scriptPath? }` for the `DevLogGuard` scheduled task (Windows only; `current: false` = registered from another DevLog copy); POST `{ enable: boolean }` registers or removes it
- `/api/notify/test` — send one test message to the configured channel, even while the feature is off (POST; 502 when the server refuses)
- `/api/project-export/:project` — portable bundle of ONE project's full history (profile + tags + plans + events + worklog + monthly archive) as a JSON download; how a log follows its code to another machine (GET)
- `/api/project-import` — merge a bundle from another machine: unknown project registers as-is; an existing one merges with id-dedup (idempotent re-import), `#N` renumbered past the local high-water mark, `relatedTo` remapped, profile fill-empty, pre-import `.bak` backups (POST)
