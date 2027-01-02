        import { data, setData, activeProject, setActiveProject, setHeaderBuilt, setCachedTree, logFilter, fullRenderNeeded, setFullRenderNeeded, lastDataHash, setLastDataHash } from "./dashboard-state.js";
        import { API, esc, timeStr, localStamp, dayRows, tagClass, tagLabel, tagSummary, filterGroups, filterLabel, resolveTagDisplay, refreshActiveSessions, uiAlert, httpErrorText } from "./dashboard-core.js";
        import { t as tr } from "./dashboard-i18n.js";
        import { addVerdict } from "./lib-verdict.js";
        import { renderSidebar, getProjectTags, patchHeader, patchLibraries, vulnCache } from "./dashboard-project.js";
        import { renderChangesCard, renderActivePlanCard, updateSidebarStats, renderProject, buildTodosHtml } from "./dashboard-panels.js";
        import { buildEventsHtml, securityCardHtml } from "./dashboard-tree-ws.js";
        import { buildDocsHtml, refreshDocsCard } from "./dashboard-docs-card.js";

        // Landing mode (#373): until a project is opened, the dashboard lives
        // off /api/projects-summary (a few KB); opening one fetches only that
        // project's slices (R3 #4). The old full-/api/data mode and its
        // dataIsFull flag were removed by the R3 review — the flag could never
        // become true, so the whole full-store path was dead code.
        // The sidebar's single source in BOTH modes (#379): counts, recency and
        // the vuln verdict all come from /api/projects-summary — the client no
        // longer re-derives any of them from raw tags.
        // #777: the orphan/untagged/partial mirror maps were exported here but
        // read by NOTHING since their dashboard surface was pulled (2026-07-12);
        // the server summary still carries the fields, so a redesigned surface
        // re-adds its mirrors then.
        export let summaryLastActivity = {};     // { project → epoch ms }
        export let summaryTagCounts = {};        // { project → tag count }
        export let summaryInbox = {};            // { project → reports awaiting an answer }
        export let summaryNewsAt = {};           // { project → ISO time of its last news/answer, or null }
        export let summaryMail = {};             // { project → { n, at } of mail nobody dealt with }
        export let summaryVulnClass = {};        // { project → '' | vuln-safe | vuln-warn | vuln-danger }
        export let summaryTombstones = 0;        // projects gone from disk 30+ days (#380)

        // The list never loaded: an empty sidebar would read as «no projects» (#1588).
        export let summaryFailed = false;
        let summaryLoaded = false;
        async function readSummary(res) {
            if (!res.ok) throw new Error(`summary ${res.status}`);
            const projects = applySummary(await res.json());
            summaryLoaded = true;
            summaryFailed = false;
            return projects;
        }
        function summaryDown() {
            if (summaryLoaded) return;   // keep the last rendered sidebar
            summaryFailed = true;
            renderSidebar();
        }

        function applySummary(j) {
            summaryLastActivity = {};
            summaryTagCounts = {};
            summaryVulnClass = {};
            summaryInbox = {};
            summaryNewsAt = {};
            summaryMail = {};
            const projects = {};
            for (const p of (j.projects || [])) {
                projects[p.name] = {
                    name: p.name, path: p.path, language: p.language,
                    framework: p.framework, libraries: [], role: p.role || null,
                };
                summaryLastActivity[p.name] = p.lastActivity || 0;
                summaryTagCounts[p.name] = p.tags || 0;
                summaryVulnClass[p.name] = p.vulnClass || '';
                summaryInbox[p.name] = p.inbox || 0;
                summaryNewsAt[p.name] = p.newsAt || null;
                summaryMail[p.name] = p.mail || { n: 0, at: null };
            }
            summaryTombstones = Number(j.tombstones) || 0;
            return projects;
        }

        export async function fetchSummary() {
            try {
                const [res] = await Promise.all([
                    fetch(`${API}/api/projects-summary`),
                    refreshActiveSessions(),
                ]);
                const projects = await readSummary(res);
                // Order guard (#397, extended for R3 #4): a project may have been
                // OPENED (lazy view) while this landing-mode fetch was in flight.
                // Overwriting `data` with these empty arrays would blank the open
                // project's cards. Only take over `data` while truly on the landing
                // screen; the summary maps + sidebar refresh either way.
                if (!activeProject) {
                    setData({ projects, events: [], tags: [], plans: [], worklog: [] });
                }
                renderSidebar();
            } catch {
                summaryDown();
            }
        }

        // Per-item open/closed judgments for the active project — the server's
        // verdict (#379), same resolvers as ask:open and the release guard.
        // Cards render from this instead of re-judging tags client-side.
        let verdicts = null;         // last SUCCESSFUL verdicts payload (carries its own .project)
        let verdictsStale = false;   // true when the latest refresh failed but we kept the old snapshot
        let verdictsAsk = 0;
        export async function refreshVerdicts() {
            const ask = ++verdictsAsk;   // a slow answer never replaces a later one
            if (!activeProject) { verdicts = null; verdictsStale = false; return; }
            try {
                // Timeout so a stalled-but-connected server can't wedge the render
                // path (#402); on abort/failure we fall through to the stale/last-good
                // snapshot handling below (#414).
                const r = await fetch(`${API}/api/verdicts/${encodeURIComponent(activeProject)}`, { signal: AbortSignal.timeout(5000) });
                if (!r.ok) throw new Error(`verdicts ${r.status}`);
                const fresh = await r.json();
                if (ask !== verdictsAsk) return;
                verdicts = fresh;
                verdictsStale = false;
            } catch {
                if (ask !== verdictsAsk) return;
                // Transient failure: KEEP the last good snapshot (its own .project
                // gates reuse in currentVerdicts) and just mark it stale. Nulling it
                // made the stats/tasks cards flash green zeros — a false all-clear —
                // while the security card defaulted the same gap to "open" (#394).
                verdictsStale = true;
            }
        }

        // Single source for "what verdicts should this render use, and are they stale?"
        // `v` is null ONLY when we've never successfully fetched verdicts for the active
        // project — callers must then default items to OPEN, never to a green zero (#414).
        // `stale` is true whenever the latest refresh failed, whether we're showing a
        // kept snapshot (v set) or the assumed-open fallback (v null) — both are degraded.
        export function currentVerdicts() {
            const v = verdicts && verdicts.project === activeProject ? verdicts : null;
            return { v, stale: verdictsStale };
        }

        // Render-relevant fingerprint of a store snapshot for the active project —
        // fetchProjectView skips no-op re-renders when it matches lastDataHash.
        function computeRenderHash(newData) {
            const proj = newData.projects?.[activeProject];
            const lastEv = newData.events?.length ? newData.events[newData.events.length - 1] : null;
            const lastTag = newData.tags?.length ? newData.tags[newData.tags.length - 1] : null;
            const projectPlans = (newData.plans || []).filter(p => p.project === activeProject);
            return JSON.stringify({
                day: localStamp(Date.now()).slice(0, 10),   // «today» headings go stale at midnight
                tags: newData.tags?.length, lastTagId: lastTag?.id,
                events: newData.events?.length, lastEventId: lastEv?.id,
                projects: Object.keys(newData.projects || {}).length,
                // name@version per lib (not just the count): updating a dep changes the
                // version but not the count, and the deps button/badges must re-patch.
                libs: proj?.libraries?.map(l => `${l.name}@${l.version}`).join(","),
                vulnScan: proj?.vulnScanDate,
                lang: proj?.language, role: proj?.role, framework: proj?.framework, runtime: proj?.runtime,
                files: proj?.totalFiles, fileExts: proj?.files, desc: proj?.description,
                plans: projectPlans.length,
                planSteps: projectPlans.map(p => { const vs = (p.steps || []).filter(s => !s.dropped); return `${p.title}|${vs.filter(s => s.completed).length}/${vs.length}`; }).join(";"),
            });
        }

        // R3 review: with the store no longer cached client-side, a failed
        // FIRST fetch used to leave a silently blank project pane (welcome is
        // already hidden by selectProject, and the catch kept "the last
        // rendered view" — which didn't exist). Surface the failure instead,
        // with a retry that doesn't depend on a WS pulse coming back.
        // `renderMsg` set ⇒ the server DID answer and a render step threw: say
        // that instead of blaming the network (#1146) — the two failures have
        // different remedies (reload vs. a data bug worth reporting).
        function showViewError(name, renderMsg) {
            const host = document.getElementById("projectView");
            if (!host || document.getElementById("viewErrorBar")) return;
            const bar = document.createElement("div");
            bar.id = "viewErrorBar";
            bar.style.cssText = "margin:8px 12px;padding:9px 14px;border:1px solid var(--pink);border-radius:8px;color:var(--pink);font-size:0.85em;display:flex;gap:12px;align-items:center;flex:0 0 auto";
            const msg = document.createElement("span");
            msg.textContent = renderMsg ? tr("err.renderProject", { name, msg: renderMsg }) : tr("err.fetchProject", { name });
            const btn = document.createElement("button");
            btn.textContent = tr("err.retry");
            btn.className = "confirm-btn";
            btn.onclick = () => { btn.disabled = true; refreshActiveView(true).finally(() => { btn.disabled = false; }); };
            bar.append(msg, btn);
            host.prepend(bar);
        }

        // History window (R8 perf): the switch render is O(rendered DOM), and
        // rendering a project's ENTIRE history froze the main thread ~300ms at
        // 1474 tags (measured over CDP; an empty project renders in 14ms) —
        // and got worse with every session. Fetch only the latest window; the
        // server always keeps security/bug/outdated rows so the security card
        // stays complete, and the todos card renders from verdicts (full
        // history, server-side) either way. "عرض كامل التاريخ" in the tags
        // card lifts the window for that project until reload.
        const HISTORY_LIMIT = 150;
        const fullHistory = new Set();   // projects the user expanded
        export function expandHistory(name) { fullHistory.add(name); }

        // R3 #4: open one project WITHOUT pulling the whole store. Fetches the
        // project's profile + its tags/events/plans slices and overlays them on
        // the summary-level projects map. `data` then holds exactly one
        // project's history — every card already filters by activeProject, so
        // the renders are byte-identical to full mode.
        export async function fetchProjectView(name, forceRender) {
            // Flipped once the server has answered — anything thrown after it
            // is a render bug, not a network failure (#1146).
            let answered = false;
            try {
                // R7 perf: the switch render is gated ONLY on the two fast,
                // project-sized calls it actually consumes — project-view (~6ms)
                // and verdicts (~6ms). The whole-registry summary (grows with
                // project count) and the active-sessions probe (a ~420ms
                // PowerShell/WMI process snapshot on Windows) used to sit in this
                // same Promise.all, so EVERY project switch blocked ~440ms on
                // work the project cards never read. They moved to a background
                // refresh (refreshSidebarAsync) that patches the sidebar a beat
                // later without making the switch wait. Measured on the live
                // daemon: sessions 421ms vs project-view/verdicts 6ms each.
                const limit = fullHistory.has(name) ? 0 : HISTORY_LIMIT;
                const [viewRes] = await Promise.all([
                    fetch(`${API}/api/project-view/${encodeURIComponent(name)}?limit=${limit}`),
                    refreshVerdicts(),
                ]);
                answered = true;
                // The user may have clicked another project while this was in
                // flight — applying a stale view would render the wrong project.
                if (activeProject !== name) return;
                if (viewRes.status === 404) {
                    // Deleted project or a dead #project= deep-link: back to landing.
                    setActiveProject(null);
                    history.replaceState(null, '', location.pathname);
                    document.getElementById("projectView").style.display = "none";
                    document.getElementById("welcome").style.display = "flex";
                    await fetchSummary();
                    return;
                }
                const view = await viewRes.json();
                // Reuse the in-memory summary-level projects map (from the last
                // summary fetch / WS pulse) and overlay just THIS project's full
                // profile; the background refresh below reconciles the rest.
                const projects = { ...(data.projects || {}) };
                projects[name] = view.profile;
                // Server-stored scan results are at least as fresh as any manual-scan
                // snapshot (runVulnScan persists BEFORE broadcasting/responding), so
                // overwrite the in-memory cache. A stale vulnCache entry used to keep
                // winning over the fresh profile in patchLibraries and pin the deps
                // button on "outdated" after a library update until a full page reload.
                if (view.profile?.vulnResults) vulnCache[name] = view.profile.vulnResults;
                // tagsTotal rides along for the "عرض كامل التاريخ" affordance —
                // absent (older payloads) it degrades to the loaded count.
                const newData = {
                    projects, events: view.events || [], tags: view.tags || [], plans: view.plans || [], worklog: [],
                    tagsTotal: view.tagsTotal ?? (view.tags || []).length,
                    tagCounts: view.tagCounts || {},
                };
                const newHash = computeRenderHash(newData);
                const changed = newHash !== lastDataHash;
                setData(newData);
                setLastDataHash(newHash);
                document.getElementById("viewErrorBar")?.remove();
                renderSidebar();
                if (fullRenderNeeded || forceRender) {
                    setFullRenderNeeded(false);
                    renderProject();
                } else if (changed) {
                    patchHeader();
                    updateCards();
                }
                // Off the critical path: refresh the other-project sidebar counts
                // + active-session indicators without making the switch wait.
                refreshSidebarAsync();
            } catch (e) {
                // Server unreachable — or (answered) a render step threw. Keep
                // whatever is rendered, but SAY which one it was — on a first
                // selection there is nothing rendered to keep.
                if (answered) console.error("project view render failed", e);
                if (activeProject === name) showViewError(name, answered ? String(e?.message || e) : null);
            }
        }

        // Background sidebar refresh (R7 perf): the whole-registry summary and
        // the expensive active-sessions probe, pulled OFF the switch's critical
        // path. Fired after the project already rendered; updates the sidebar in
        // place when it lands. A sequence guard drops a slow response that
        // arrives after a newer switch/pulse started, so it can't clobber the
        // fresher summary map.
        let sidebarRefreshSeq = 0;
        async function refreshSidebarAsync() {
            const seq = ++sidebarRefreshSeq;
            try {
                const [sumRes] = await Promise.all([
                    fetch(`${API}/api/projects-summary`),
                    refreshActiveSessions(),
                ]);
                if (seq !== sidebarRefreshSeq) return; // a newer refresh won
                const projects = await readSummary(sumRes);
                // applySummary yields summary-level entries (libraries: []); keep
                // the active project's FULL profile so its cards don't downgrade
                // to the lightweight shape (#397).
                if (activeProject && data.projects?.[activeProject]) {
                    projects[activeProject] = data.projects[activeProject];
                }
                setData({ ...data, projects });
                renderSidebar();
            } catch {
                if (seq === sidebarRefreshSeq) summaryDown();
            }
        }

        // The one "refresh whatever is on screen" decision (R3 review): an open
        // project refreshes its own lazy view, the landing screen refreshes the
        // summary. Every caller (WS pulse, cleanups, rename, ignore, delete)
        // routes through here — the per-site conditionals had already drifted
        // apart (some forgot the open-project arm and blanked its cards).
        export function refreshActiveView(forceRender) {
            return activeProject ? fetchProjectView(activeProject, forceRender) : fetchSummary();
        }

        export function flashCard(id) {
            const el = document.getElementById(id);
            if (el) {
                el.classList.remove('card-updated');
                void el.offsetWidth;
                el.classList.add('card-updated');
            }
        }

        // Rewrites a card without losing the keyboard's place (#1597): the focused button
        // is destroyed with the old markup, so its twin — same data-* — takes the focus.
        export function redrawCard(el, html) {
            const held = el.contains(document.activeElement) ? document.activeElement : null;
            const owner = held?.closest("[data-action]");   // a plan's title sits inside the row that acts
            el.innerHTML = html;
            if (!owner) return;
            const id = (e) => JSON.stringify(e.dataset);
            const twin = [...el.querySelectorAll("[data-action]")].find(e => id(e) === id(owner));
            (held === owner ? twin : twin?.querySelector('[role="button"]'))?.focus();
        }

        // Track previous content hash per card — only flash on actual change.
        // `flash:false` is for USER-driven re-renders (tab switches): the same
        // card changing under the user's own click must not glow like a live
        // data update. Returns true when the DOM was actually rewritten, so
        // callers that bind listeners into the fresh HTML know whether to
        // rebind (renderChangesCard) — a skipped write keeps the old nodes
        // and their listeners intact.
        const cardHashes = {};
        export function updateCard(id, html, flash = true) {
            const el = document.getElementById(id);
            if (!el) return false;
            const prev = cardHashes[id];
            cardHashes[id] = html;
            if (prev === html) return false; // no change — skip
            redrawCard(el, html);
            if (flash && prev !== undefined) flashCard(id); // don't flash on first render
            return true;
        }

        // Shared tags-card builder — ONE definition for both the full render and
        // the surgical updateCards/WS path, like buildEventsHtml/buildTodosHtml
        // (#229). The two inline copies had already drifted: resolveTagDisplay
        // (#N → the closed item's text) ran on the full render only, while the
        // item-new highlight ran on the surgical path only. Returns the complete
        // card (header + filter row + scroll container + rows).
        export function buildTagsHtml(tags) {
            const head = `<div style="font-size:0.6em;color:var(--text2);margin-bottom:4px;text-transform:uppercase;letter-spacing:0.5px">${tr("card.tags")}</div>`;
            if (!tags || tags.length === 0) {
                return `${head}<div style="color:var(--text2);font-size:0.7em">${tr("card.noTags")}</div>`;
            }
            const filtered = logFilter === "all" ? tags : tags.filter(t => filterGroups[logFilter]?.includes(t.tag));
            const projectPlans = (data.plans || []).filter(p => p.project === activeProject);
            let h = `${head}<div class="log-filters">`;
            for (const key of Object.keys(filterGroups)) {
                // Full-log counts from the server: the loaded rows are only a window.
                const count = key === "all" ? data.tagsTotal : filterGroups[key].reduce((n, tag) => n + (data.tagCounts?.[tag] || 0), 0);
                if (key !== "all" && count === 0) continue;
                h += `<button class="log-filter${logFilter === key ? ' active' : ''}" data-action="set-log-filter" data-key="${esc(key)}">${esc(filterLabel(key))} <span class="tab-badge tab-badge-default">${count}</span></button>`;
            }
            h += '</div><div style="overflow-y:auto;flex:1;min-height:0">';
            const dayRow = dayRows();
            for (const t of filtered) {
                h += dayRow(t.timestamp);
                const tc = tagClass(t.tag);
                const display = resolveTagDisplay(t, tags, projectPlans);
                // Dependency vulnerabilities open the per-library modal whether
                // the scanner wrote them (`security`) or the agent did
                // (`security:dep`, same «name@ver — …» headline) (#1147);
                // `security:own` is about the project's own code — no library.
                const depSec = t.tag === 'security' || t.tag === 'security:dep';
                const sec = depSec
                    ? ` data-action="show-vulns-tag" data-project="${esc(activeProject)}" data-eco="${esc((t.secKey || "").split(":")[0])}" data-content="${esc(t.content)}" style="cursor:pointer;text-decoration:underline dotted"`
                    : '';
                const ttl = depSec ? tr("vuln.clickDetails", { text: display }) : display;
                // نسب النموذج (#695): شارة صغيرة بمن كتب التاق — تغيب عن التاريخ القديم بلا حقل.
                const who = t.model ? `<span class="log-model" title="${esc(t.model)}">${esc(String(t.model).replace(/^claude-/, ''))}</span>` : '';
                h += `<div class="log-item item-new${t.breaking ? ' is-breaking' : ''}">
                    <div class="log-bar bar-${tc}"></div>
                    <span class="log-tag tag-${tc}">${esc(tagLabel(t.tag))}</span>
                    <span class="log-content" dir="auto"${sec} title="${esc(ttl)}">${esc(tagSummary(display))}</span>
                    ${who}<span class="log-time" title="${esc(localStamp(t.timestamp))}">${timeStr(t.timestamp)}</span>
                </div>`;
            }
            // History window (R8 perf): older rows exist server-side only —
            // the button lifts the window for this project (expand-history).
            if ((data.tagsTotal || 0) > tags.length) {
                h += `<button class="log-filter" data-action="expand-history" style="width:100%;margin-top:4px">${tr("card.fullHistory", { n: data.tagsTotal })}</button>`;
            }
            return `${h}</div>`;
        }

        function updateCards() {
            const tags = getProjectTags();
            const plans = (data.plans || []).filter(p => p.project === activeProject);
            const p = data.projects[activeProject];

            // Update events card — shared builder, identical to the full render.
            updateCard('eventsCard', buildEventsHtml(data.events, activeProject));

            // Update tags card — shared builder, identical to the full render.
            updateCard('cardTags', buildTagsHtml(tags));

            // Update docs/memory — instant re-render from the mirrored list,
            // then an async live refetch (a doc:* tag in this very update may
            // have just written a new document).
            if (p) { updateCard('cardDocs', buildDocsHtml(p)); refreshDocsCard(activeProject); }

            // Update security
            updateCard('cardSecurity', securityCardHtml(tags, p));

            // Update todos — shared builder, identical to the full render.
            updateCard('cardTodos', buildTodosHtml(tags));

            // Refresh changes card (async, fetches from /api/changes)
            renderChangesCard(activeProject);
            // Refresh active-plan card (data.plans live-updated by tags WS event)
            renderActivePlanCard(activeProject);

            // Surgical header update
            patchHeader();
            updateSidebarStats();
        }

        export async function rescanProject(name, btn) {
            btn.classList.add("loading");
            btn.textContent = tr("scan.scanning");
            try {
                const res = await fetch(`${API}/api/scan/${encodeURIComponent(name)}`, { method: "POST" });
                // fetch resolves on 4xx/5xx (scan lock, unknown project, disk
                // failure): re-fetching the OLD view and re-arming the button
                // read as «the scan ran» (#1148). Say what the server said.
                if (!res.ok) uiAlert(tr("scan.failed", { msg: await httpErrorText(res) }));
                setHeaderBuilt(false);
                setCachedTree(null);
                await fetchProjectView(name, true);
            } catch (e) {
                uiAlert(tr("scan.failed", { msg: String(e?.message || e) }));
            }
            btn.classList.remove("loading");
            btn.textContent = tr("scan.rescan");
        }

        // The scan card is news, not a record (the security card keeps the result):
        // it leaves by itself, and a project switch clears it at once.
        const SCAN_CARD_MS = 8000;
        let scanCardTimer = 0;
        export function hideScanCard() {
            clearTimeout(scanCardTimer);
            const panel = document.getElementById("vuln-panel");
            if (panel) panel.style.display = "none";
        }

        function setVulnStatus(panel, msg, color = 'var(--text2)', spinner = false) {
            const spin = spinner ? '<span class="vuln-spinner"></span>' : '';
            // esc(msg): msg can carry err.message (see vulnScan catch) — never raw into innerHTML (R3 P5)
            panel.innerHTML = `<div style="display:flex;align-items:center;gap:8px;font-size:0.78em;color:${color};min-width:0" title="${esc(msg)}">${spin}<span style="overflow:hidden;max-height:3em">${esc(msg)}</span></div>`;
            panel.style.display = "flex";
        }

        export async function vulnScan(name, btn) {
            btn.classList.add("loading");
            btn.textContent = tr("vuln.scanning");
            const panel = document.getElementById("vuln-panel");
            // A scan that outlives its project must not report over another one.
            const show = (...args) => { if (activeProject === name) setVulnStatus(panel, ...args); };
            clearTimeout(scanCardTimer);
            show(tr("vuln.connecting"), 'var(--text2)', true);
            try {
                const res = await fetch(`${API}/api/vuln/${encodeURIComponent(name)}`);
                if (!res.ok) {
                    show(tr("vuln.badStatus", { status: res.status }), 'var(--pink)');
                    return;
                }
                show(tr("vuln.analyzing"), 'var(--text2)', true);
                let d;
                try { d = await res.json(); }
                catch {
                    show(tr("vuln.badJson"), 'var(--pink)');
                    return;
                }

                // Save results to cache and re-render libraries
                if (d.libraries?.results) {
                    vulnCache[name] = {};
                    for (const pkg of d.libraries.results) {
                        addVerdict(vulnCache[name], pkg.name, pkg);
                    }
                }

                // Re-render libraries with vuln colors
                const p = data.projects[name];
                if (p) patchLibraries(p);

                // Summary is computed CLIENT-side from the results array (#766):
                // the server sends { libraries: { results } } only — the old block
                // read runtime + summary fields from a retired response shape, so
                // every successful scan blanked the panel. Severity mapping fixed
                // with it: danger (vulnerable) = ❌/pink, update (outdated) = ⚠️/gold.
                const results = d.libraries?.results || [];
                if (results.length) {
                    const count = (s) => results.filter(p => p.status === s).length;
                    const safe = count("safe"), danger = count("danger"), update = count("update") + count("outdated");
                    const unknown = results.length - safe - danger - update;
                    const h = `<div class="scan-counts">
                        <span style="color:var(--emerald)">✅ ${tr("vuln.safeCount", { n: safe })}</span>
                        ${danger > 0 ? `<span style="color:var(--pink)">❌ ${tr("vuln.dangerCount", { n: danger })}</span>` : ''}
                        ${update > 0 ? `<span style="color:var(--gold)">⚠️ ${tr("vuln.updateCount", { n: update })}</span>` : ''}
                        ${unknown > 0 ? `<span style="color:var(--text2)">${tr("vuln.unknownCount", { n: unknown })}</span>` : ''}
                    </div>`;
                    if (activeProject === name) { panel.innerHTML = h; panel.style.display = "flex"; }
                } else {
                    show(tr("vuln.nothing"));
                }
            } catch (err) {
                const msg = err?.message ? tr("vuln.connFailMsg", { msg: err.message }) : tr("vuln.connFail");
                show(msg, 'var(--pink)');
            } finally {
                btn.classList.remove("loading");
                btn.textContent = tr("vuln.scanBtn");
                if (activeProject === name) { clearTimeout(scanCardTimer); scanCardTimer = setTimeout(hideScanCard, SCAN_CARD_MS); }
            }
        }

        // ===== Sidebar =====

        // Threshold beyond which a project is considered "inactive" — kept low
        // (7 days) because a sidebar split that stays full of stale projects
        // defeats the point.
        export const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

