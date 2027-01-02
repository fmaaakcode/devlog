// R3 #3: ES module. Shared mutable state lives in dashboard-state.js;
// cross-file functions are explicit imports — a renamed or missing one
// now fails at load with a visible import error instead of a swallowed
// TypeError at click time.
import { data, activeProject, showCompletedPlans, setShowCompletedPlans, setTodosTab, showDoneTodos, setShowDoneTodos, setPlansTab, setHeaderBuilt } from "./dashboard-state.js";
import { rescanProject, vulnScan, flashCard, expandHistory, refreshActiveView } from "./dashboard-data.js";
import { verdictOf } from "./lib-verdict.js";
import { toggleVulnOnly, selectProject, deleteProject, renameProject, importProjectBundle, vulnCache } from "./dashboard-project.js";
import { openSessionsPanel, openModelStatsPanel, killPid, killServer, refreshProcesses, renderActivePlanCard, renderTodosCard, hidePlan, togglePlanUpcoming, renderProject, planExpanded } from "./dashboard-panels.js";
import { setLogFilter, clearInjectionOverride, toggleInjection, showInjectionContent, switchInjScope, openInjectionPanel, openStandardsPanel, closeInjectionPanel, closeStandardsPanel, openUpdatesPopup, openTargetFile, ignoreTarget } from "./dashboard-tree-ws.js";
// i18n (#700): UI strings come from the shared dictionary. Imported as
// `tr` because `t` is the conventional loop/param name for tags here.
import { t as tr, toggleLang, applyI18n, locale } from "./dashboard-i18n.js";
import { NOTIFY_ACTIONS } from "./dashboard-notify.js";
import { MAIL_ALERT_ACTIONS } from "./dashboard-mail-alert.js";
import { CARDS_ACTIONS, revealHidden } from "./dashboard-cards.js";
import { CLEANUP_ACTIONS } from "./dashboard-cleanup.js";
import { INBOX_ACTIONS } from "./dashboard-inbox.js";
import { PROJECT_MENU_ACTIONS } from "./dashboard-project-menu.js";
// Token resolution for the spots var() can't reach (audit C1).
import { cssVar } from "./theme.js";
// esc()/safeHref() live in dom-safe.js since audit C2 — one barrier,
// one file, shared with the standalone pages. Imported for local use
// and re-exported so the other dashboard modules keep their existing
// dashboard-core import.
import { esc, safeHref, httpErrorDetail } from "./dom-safe.js";
export { esc, safeHref };

// Derive from where the dashboard is served, so it follows DEVLOG_PORT
// instead of hardcoding 7777 (R3 P5).
export const API = location.origin;

// Foreground colors for tool badges — single source (was duplicated in
// updateCards + renderFiles with a drifted Agent shade) (R3 P7). The
// dark background tints near the file tree are a separate concept.
export const TOOL_FG_COLORS = { Create: 'var(--emerald)', Edit: 'var(--gold)', Read: 'var(--blue)', Bash: 'var(--pink)', PowerShell: 'var(--pink)', Agent: '#bb86fc', Plan: 'var(--gold)' };

// Destructive endpoints may demand X-DevLog-Token (DEVLOG_REQUIRE_TOKEN=1).
// Every mutating button goes through this — the server was enforcing the
// gate while the dashboard's own buttons never attached the header, so
// enabling the feature silently broke them (401). One cached /api/token
// fetch serves the session; with the feature off it adds nothing.
// A transient failure (server restarting at the first destructive click)
// must NOT pin the cache to {} for the rest of the session — that made every
// later mutation 401 «فشل الحذف» until a page reload (#1142). Only a real
// answer is cached; a failed probe is retried on the next call.
let tokenHeaderCache = null;
export async function destructiveHeaders(extra) {
    if (tokenHeaderCache === null) {
        try {
            const res = await fetch(`${API}/api/token`);
            if (res.ok) {
                const t = await res.json();
                tokenHeaderCache = (t.required && t.token) ? { 'X-DevLog-Token': t.token } : {};
            }
        } catch {
            // Probe failed — leave the cache unset so the next call retries.
        }
    }
    return { ...(extra || {}), ...(tokenHeaderCache || {}) };
}
// One failure message for every mutating button (#1142/#1148/#1151/#1154):
// the server's JSON {error} when it sent one, else the HTTP status — never a
// bare «فشل» that hides a 401 (token) behind a 500 (disk).
export async function httpErrorText(res) {
    return tr("err.http", await httpErrorDetail(res));
}
// R3 #7: native alert/confirm/prompt block the event loop — WebSocket
// updates freeze behind them — and can't be styled. Same .inj-modal
// shell as the other dialogs, resolving a Promise instead of blocking.
// Message and title go in via textContent, never innerHTML, so callers
// can pass server-derived text without an XSS path.
// Teardown hook for the dialog currently on screen. Replacing a pending
// dialog used to `old.remove()` the DOM only — its Promise never
// settled (the awaiting flow hung forever) and its document keydown
// listener leaked, so a later Enter could fire BOTH dialogs' actions
// (R3 review #1). Now a replacement runs the same teardown as a normal
// cancel: resolve, unlisten, remove.
let closeActiveDialog = null;
function uiDialog(message, { title = tr("core.alertTitle"), okText = tr("core.ok"), cancelText = null, danger = false, input = null } = {}) {
    return new Promise((resolve) => {
        if (closeActiveDialog) closeActiveDialog();
        const wrap = document.createElement("div");
        wrap.id = "confirmModal";
        wrap.className = "inj-modal-bg open";
        const box = document.createElement("div");
        box.className = "inj-modal confirm-modal";
        box.dataset.action = "noop";
        box.innerHTML = `<div class="inj-header"><span class="inj-title"></span><button class="inj-close" title="${tr("core.close")}">✕</button></div><div class="confirm-msg"></div><div class="confirm-actions"></div>`;
        box.querySelector(".inj-title").textContent = title;
        box.querySelector(".confirm-msg").textContent = message;
        let inputEl = null;
        if (input !== null) {
            inputEl = document.createElement("input");
            inputEl.className = "confirm-input";
            inputEl.value = input;
            box.querySelector(".confirm-msg").after(inputEl);
        }
        // cancel value: false for confirm, null for prompt, true for plain alert
        const cancelValue = input !== null ? null : !cancelText;
        const okValue = () => inputEl ? inputEl.value.trim() : true;
        const done = (v) => { closeActiveDialog = null; document.removeEventListener("keydown", onKey); wrap.remove(); resolve(v); };
        const onKey = (e) => {
            if (e.key === "Escape") done(cancelValue);
            else if (e.key === "Enter") {
                // The document listener sees Enter BEFORE the focused button's
                // activation click, so Enter on a focused «إلغاء» used to confirm
                // the destructive dialog (#1141). A focused button inside the
                // dialog decides for itself through its own onclick; Enter is
                // the OK shortcut only when focus sits elsewhere (the input).
                const a = document.activeElement;
                if (a && a.tagName === "BUTTON" && box.contains(a)) return;
                done(okValue());
            }
        };
        const actions = box.querySelector(".confirm-actions");
        const mk = (label, val, cls) => {
            const b = document.createElement("button");
            b.className = cls;
            b.textContent = label;
            b.onclick = () => done(typeof val === "function" ? val() : val);
            actions.appendChild(b);
            return b;
        };
        if (cancelText) mk(cancelText, cancelValue, "confirm-btn");
        const okBtn = mk(okText, okValue, `confirm-btn ${danger ? "danger" : "primary"}`);
        box.querySelector(".inj-close").onclick = () => done(cancelValue);
        wrap.addEventListener("click", (e) => { if (e.target === wrap) done(cancelValue); });
        document.addEventListener("keydown", onKey);
        closeActiveDialog = () => done(cancelValue);
        wrap.appendChild(box);
        document.body.appendChild(wrap);
        (inputEl || okBtn).focus();
        if (inputEl) inputEl.select();
    });
}
export const uiAlert = (message, title = tr("core.alertTitle")) => uiDialog(message, { title });
export const uiConfirm = (message, opts = {}) => uiDialog(message, { title: opts.title || tr("core.confirmTitle"), okText: opts.okText || tr("core.confirmOk"), cancelText: opts.cancelText || tr("core.cancel"), danger: opts.danger !== false });
// prompt() replacement: resolves the trimmed string, or null on cancel.
export const uiPrompt = (message, initial, opts = {}) => uiDialog(message, { title: opts.title || tr("core.promptTitle"), okText: opts.okText || tr("core.promptOk"), cancelText: tr("core.cancel"), danger: false, input: initial ?? "" });

// Delegated listener for [data-action] elements. Replaces the old
// onclick="fn('${esc(x)}')" pattern, which was XSS-prone because
// HTML entity decoding inside JS-in-attribute context lets `&#39;`
// close the string and inject code. Reading via dataset hands the
// raw value to the handler — never evaluated as JS.
//
// Dispatch table, not an if/else ladder (audit C7) — the same shape
// that won server-side in parse-tags' ASK_ROWS/RESPONSE_ROWS: adding
// an action is a row here, not another branch in a 90-line chain.
// Every handler gets (el, e); unknown actions fall through silently,
// exactly like the old chain's missing else.
const ACTIONS = {
    ...NOTIFY_ACTIONS,   // phone notifications panel (dashboard-notify.js)
    ...MAIL_ALERT_ACTIONS,
    ...CARDS_ACTIONS,
    ...CLEANUP_ACTIONS,  // logs of projects gone from disk (dashboard-cleanup.js)
    ...INBOX_ACTIONS,    // messages between projects + the folder's role (dashboard-inbox.js)
    ...PROJECT_MENU_ACTIONS,   // right-click or ⋯ on a project in the list
    "toggle-vuln-only": () => toggleVulnOnly(),
    "retry-summary": () => refreshActiveView(),
    "select-project": (el) => selectProject(el.dataset.project),
    "delete-project": (el, e) => { e.stopPropagation(); deleteProject(el.dataset.project); },
    "rename-project": (el, e) => { e.stopPropagation(); renameProject(el.dataset.project); },
    "open-sessions": (el) => openSessionsPanel(el.dataset.project),
    // Portable project bundle: ⤓ downloads (Content-Disposition does the
    // rest), ⤒ picks a bundle file and merge-imports it.
    "export-project": (el, e) => { e.stopPropagation(); window.location.assign(`${API}/api/project-export/${encodeURIComponent(el.dataset.project)}`); },
    "import-project": () => importProjectBundle(),
    "kill-pid": (el) => killPid(parseInt(el.dataset.pid, 10), el.dataset.project),
    "refresh-processes": (el) => refreshProcesses(el.dataset.project),
    "toggle-plan": (el) => {
        const id = el.dataset.planId;
        planExpanded[id] = !planExpanded[id];
        renderActivePlanCard(activeProject);
    },
    "hide-plan": (el, e) => {
        e.stopPropagation();
        hidePlan(el.dataset.planId, el.dataset.planTitle);
    },
    "toggle-completed-plans": () => {
        setShowCompletedPlans(!showCompletedPlans);
        renderActivePlanCard(activeProject);
    },
    // الحالية/القادمة tabs (tasks + plans cards) + plan defer/promote.
    // Each tab switch redraws ITS card only, without the live-update
    // flash — cards are independent; switching one must not reload the rest.
    "toggle-done-todos": () => { setShowDoneTodos(!showDoneTodos); renderTodosCard(false); },
    "set-todos-tab": (el) => { setTodosTab(el.dataset.key); renderTodosCard(false); },
    "set-plans-tab": (el) => { setPlansTab(el.dataset.key); renderActivePlanCard(activeProject, false); },
    "toggle-plan-upcoming": (el, e) => {
        e.stopPropagation();
        togglePlanUpcoming(el.dataset.planId, el.dataset.upcoming === 'true');
    },
    "delete-tag": (el, e) => {
        e.stopPropagation();
        deleteTag(el.dataset.tagId, el.dataset.tagKind);
    },
    // × on an open task (tasks card): withdraw it as `-(dropped) #N`, not erase it.
    "drop-item": (el, e) => {
        e.stopPropagation();
        dropItem(el.dataset.tagId, el.dataset.num, el.dataset.text);
    },
    // Converted from inline onclick (R3 P7) — keeps CSP free of the
    // remaining unsafe-inline handlers.
    "flash-card": (el) => { if (!revealHidden(el.dataset.card)) flashCard(el.dataset.card); },
    "set-log-filter": (el) => setLogFilter(el.dataset.key),
    // History window (R8 perf): refetch this project's view unwindowed.
    "expand-history": () => { expandHistory(activeProject); refreshActiveView(true); },
    "close-sessions-modal": () => { const m = document.getElementById('sessionsModal'); if (m) m.remove(); },
    "clear-injection-override": () => clearInjectionOverride(),
    "toggle-injection": (el) => toggleInjection(el.dataset.key, el.dataset.value === 'true'),
    "show-injection-content": (el) => showInjectionContent(el.dataset.id),
    "switch-inj-scope": (el) => switchInjScope(el.dataset.scope),
    "show-vulns": (el) => showVulnsModal(el.dataset.project, el.dataset.lib),
    "show-vulns-tag": (el) => showVulnsFromTag(el.dataset.project, el.dataset.content, el.dataset.eco),
    "close-vulns-modal": () => { const m = document.getElementById('vulnsModal'); if (m) m.remove(); },
    "noop": () => { /* swallow clicks inside a modal so the backdrop doesn't close it */ },
    // Converted from the last inline onclick handlers in dashboard.html
    // (report #5) so CSP can drop script-src 'unsafe-inline'. `el` replaces
    // the old `this`; activeProject is the shared global.
    "rescan-project": (el) => rescanProject(activeProject, el),
    "vuln-scan": (el) => vulnScan(activeProject, el),
    "open-injection-panel": () => openInjectionPanel(activeProject),
    "open-standards-panel": () => openStandardsPanel(activeProject),
    "kill-server": (el) => killServer(el),
    "open-updates-popup": () => openUpdatesPopup(),
    // #448: the version chip's click-through to the full releases page
    // (the hover popover shows the latest summary inline).
    "open-releases": () => window.open(`${API}/releases/${encodeURIComponent(activeProject)}`, "_blank", "noopener"),
    // #490: live preview of the NEXT release — served under the same
    // base as the baked pages so its relative links resolve.
    "open-release-preview": () => window.open(`${API}/releases/${encodeURIComponent(activeProject)}/preview.html`, "_blank", "noopener"),
    // Client-facing status report — rendered live server-side; the
    // browser tab is the review/print/save surface.
    "open-client-report": () => window.open(`${API}/api/client-report?project=${encodeURIComponent(activeProject)}`, "_blank", "noopener"),
    // بطاقة أداء النماذج — نافذة عند الطلب من شريحة الرأس (فكرة 1، 2026-07-27).
    "open-model-stats": () => openModelStatsPanel(activeProject),
    "close-model-stats-modal": () => { const m = document.getElementById('modelStatsModal'); if (m) m.remove(); },
    // تبديل لغة الداشبورد (#702): يقلب اللغة ويعيد رسم كل شيء فورًا —
    // النصوص الثابتة عبر applyI18n والبطاقات عبر إعادة الجلب الكاملة.
    "toggle-lang": () => {
        toggleLang();
        applyI18n();
        setHeaderBuilt(false);
        // The cards layout bakes direction:<dir> inline and is built only
        // once — blank it so renderFiles rebuilds it in the new direction.
        const pf = document.getElementById("panel-files");
        if (pf) pf.innerHTML = "";
        refreshActiveView(true);
    },
    "open-target-file": () => openTargetFile(),
    "ignore-target": () => ignoreTarget(),
    "close-injection-panel": () => closeInjectionPanel(),
    "close-standards-panel": () => closeStandardsPanel(),
};
document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    ACTIONS[el.dataset.action]?.(el, e);
});

async function deleteTag(tagId, kind) {
    const label = kind === "security" ? tr("tag.security") : kind === "bug" ? tr("tag.bug") : tr("tag.generic");
    if (!(await uiConfirm(tr("core.deleteTagConfirm", { label }), { okText: tr("core.deleteForever") }))) return;
    try {
        const res = await fetch(`${API}/api/tag/${encodeURIComponent(tagId)}`, { method: "DELETE", headers: await destructiveHeaders() });
        if (res.ok) {
            data.tags = (data.tags || []).filter(t => t.id !== tagId);
            renderProject();
        } else {
            uiAlert(`${tr("core.deleteFailed")} — ${await httpErrorText(res)}`);
        }
    } catch (e) {
        uiAlert(tr("core.errorMsg", { msg: e.message }));
    }
}

// Withdraw an open task from the tasks card. The server stores a `dropped`
// closer (same record `-(dropped) #N` leaves), so the item vanishes from the
// open list while its number and text stay in the history — the permanent
// DELETE above is for mistaken entries only. After success the whole view is
// refetched: verdicts decide the card, and the new closer belongs in the log.
async function dropItem(tagId, num, text) {
    const label = num ? `#${num}` : `«${String(text || "").slice(0, 60)}»`;
    if (!(await uiConfirm(tr("todos.dropConfirm", { label }), { okText: tr("todos.dropOk") }))) return;
    try {
        const res = await fetch(`${API}/api/tag/${encodeURIComponent(tagId)}/drop`, { method: "POST", headers: await destructiveHeaders() });
        if (res.ok) {
            await refreshActiveView(true);
        } else {
            uiAlert(`${tr("todos.dropFailed")} — ${await httpErrorText(res)}`);
        }
    } catch (e) {
        uiAlert(tr("core.errorMsg", { msg: e.message }));
    }
}

// Strip the "@version" suffix off a security-tag headline ("name@version —
// …") to recover the library key. Handles scoped npm names (@scope/pkg)
// by removing only the LAST "@…" segment.
function libFromSecurityTag(content) {
    const before = String(content || "").split(" — ")[0];
    return before.replace(/@[^@]*$/, "").trim();
}
// Opening the modal from a security tag in the activity log (vs the deps
// badge) — same modal, with the tag text as a fallback when no scan detail.
function showVulnsFromTag(project, content, eco) {
    showVulnsModal(project, libFromSecurityTag(content), content, eco);
}

// Vuln-details modal: lists every advisory OSV reported for one library
// (the badge/tag shows only the count + top severity). All fields are
// rendered through esc()/safeHref() — OSV data is external/untrusted
// (matches the server-side sanitization at store time). fallbackText (the
// tag headline) is shown when there's no scanned detail for the library.
function showVulnsModal(project, lib, fallbackText, eco) {
    const vulns = (vulnCache?.[project]) || (data.projects[project]?.vulnResults) || {};
    const v = verdictOf(vulns, lib, eco);
    const sevColors = { critical: '#ff1744', high: '#ff5252', moderate: '#ff9800', low: '#ffd93d', none: 'var(--text2)' };
    let titleCount = '';
    let fixLine = '';
    let rows;
    if (v && (v.vulns > 0 || v.notices > 0)) {
        titleCount = v.vulns > 0 ? ` — ${v.vulns}` : '';
        const list = Array.isArray(v.advisories) ? v.advisories : [];
        // A transitive one can't be "upgraded" from the manifest: name the chain
        // that drags it in and the two real moves (force it, or update the top).
        const via = Array.isArray(v.via) ? v.via : [];
        const top = via[0] || '';
        fixLine = v.fixVersion
            ? (v.transitive && top
                ? `<div class="vuln-fix">${tr("vuln.fixIndirect", { ver: esc(v.fixVersion), top: esc(top) })}</div>`
                : `<div class="vuln-fix">${tr("vuln.fixLine", { ver: esc(v.fixVersion), rest: list.some(a => !a.fix) ? tr("vuln.someNoFix") : tr("vuln.closesAll") })}</div>`)
            : '';
        if (v.transitive) {
            const chain = via.length ? ` · ${tr("vuln.via", { chain: via.map(esc).join(tr("vuln.chainSep")) })}` : '';
            fixLine = `<div class="vuln-item-sum" style="margin-bottom:6px">${tr("vuln.indirect")}${chain}</div>${fixLine}`;
        }
        // Older cached results have no advisories[] — fall back to the headline.
        rows = list.length
            ? list.map(a => {
                const sev = (a.severity || 'none').toLowerCase();
                const col = sevColors[sev] || 'var(--text2)';
                const href = safeHref(a.url);
                const idHtml = href !== '#'
                    ? `<a href="${esc(href)}" target="_blank" rel="noopener" style="color:var(--blue);text-decoration:none">${esc(a.id || 'advisory')} ↗</a>`
                    : esc(a.id || 'advisory');
                // Informational RustSec notices (unmaintained/unsound) are
                // warnings, not CVEs — a gold label instead of the red
                // "لا إصلاح" chip that made archived crates read as danger.
                const kind = (a.kind && a.kind !== 'vuln') ? String(a.kind) : '';
                const kindLabel = kind === 'unmaintained' ? tr("vuln.unmaintained")
                    : kind === 'unsound' ? tr("vuln.unsound")
                    : kind ? tr("vuln.notice") : '';
                const fix = kindLabel
                    ? `<span class="vuln-row-fix" style="color:var(--gold)">${esc(kindLabel)}</span>`
                    : (a.fix
                        ? `<span class="vuln-row-fix">fix ${esc(a.fix)}</span>`
                        : `<span class="vuln-row-nofix">${tr("vuln.noFix")}</span>`);
                return `<div class="vuln-item"><span class="vuln-dot" style="background:${col}"></span><div class="vuln-item-main"><div class="vuln-item-top"><span class="vuln-sev" style="color:${col}">${esc(sev)}</span> ${idHtml}</div><div class="vuln-item-sum">${esc(a.summary || '')}</div></div>${fix}</div>`;
            }).join("")
            : `<div class="vuln-item"><div class="vuln-item-main">${esc(v.message || tr("vuln.noDetails"))}${safeHref(v.detailsUrl) !== '#' ? ` <a href="${esc(safeHref(v.detailsUrl))}" target="_blank" rel="noopener" style="color:var(--blue)">↗</a>` : ''}</div></div>`;
        // The record keeps the version it was written for; the scan moves on.
        const tagged = String(fallbackText || '').split(' — ')[0].match(/[^@]@([^@]+)$/)?.[1]?.trim();
        const now = v.vulnVersion || v.version;
        if (tagged && now && tagged !== now) {
            fixLine = `<div class="vuln-item-sum" style="margin-bottom:8px">${esc(fallbackText)}<br><b style="color:var(--gold)">${tr("vuln.otherVersion", { tagged: esc(tagged), now: esc(now) })}</b></div>${fixLine}`;
        }
    } else if (fallbackText) {
        // No scanned detail (data cleared, or a pre-advisories scan) — show
        // the tag headline + a hint to re-scan for the full per-CVE list.
        rows = `<div class="vuln-item"><div class="vuln-item-main">${esc(fallbackText)}<div class="vuln-item-sum" style="margin-top:6px;color:var(--gold)">${tr("vuln.scanHint")}</div></div></div>`;
    } else {
        return;
    }
    const old = document.getElementById('vulnsModal');
    if (old) old.remove();
    const wrap = document.createElement('div');
    wrap.id = 'vulnsModal';
    wrap.className = 'inj-modal-bg open';
    wrap.dataset.action = 'close-vulns-modal';
    wrap.innerHTML = `<div class="inj-modal" data-action="noop" style="width:min(680px,92vw)"><div class="inj-header"><span class="inj-title">${tr("vuln.modalTitle", { lib: esc(lib) })}${titleCount}</span><button class="inj-close" data-action="close-vulns-modal" title="${tr("core.close")}">✕</button></div><div class="vuln-modal-body">${fixLine}${rows}</div></div>`;
    document.body.appendChild(wrap);
}

// Memory/doc hover popover. Looks up the live entry from
// data.projects[active] each time (no stale cache after re-render).
// The popover itself is hoverable so the user can scroll its body —
// we only hide when the cursor leaves both the row AND the popover.
(function setupMemPopover() {
    const pop = () => document.getElementById("memPopover");
    let hideTimer = null;
    const cancelHide = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };
    const scheduleHide = () => {
        cancelHide();
        hideTimer = setTimeout(() => { const el = pop(); if (el) el.style.display = "none"; }, 120);
    };

    function lookup(kind, idx) {
        const proj = data.projects[activeProject];
        if (!proj) return null;
        const list = kind === "docs" ? proj.docFiles : proj.memoryFiles;
        return (list || [])[idx] || null;
    }

    function show(anchor, payload) {
        const el = pop();
        if (!el) return;
        el.innerHTML =
            `<div class="pop-name">${esc(payload.name)}</div>` +
            (payload.description ? `<div class="pop-desc">${esc(payload.description)}</div>` : "") +
            `<div class="pop-body">${esc(payload.body || tr("pop.empty"))}</div>`;
        el.style.display = "block";
        el.scrollTop = 0;
        positionPopover(anchor);
        cancelHide();
    }

    function showFromRow(row) {
        const item = lookup(row.dataset.memKind, parseInt(row.dataset.memIdx, 10));
        if (!item) return;
        show(row, {
            name: item.name || item.file,
            description: item.description,
            body: item.body || tr("pop.emptyRescan"),
        });
    }

    function showFromAbout(btn) {
        const proj = data.projects[activeProject];
        if (!proj) return;
        const has = proj.about?.trim();
        show(btn, {
            name: proj.name,
            description: proj.description || "",
            body: has ? proj.about : tr("pop.noAbout"),
        });
    }

    // #448: hovering the header version shows the latest release's
    // summary right here (the release tag already carries it) instead
    // of the user digging release .html files out of the folder;
    // clicking opens the full releases page (open-releases action).
    function showFromRelease(el) {
        const rel = (data.tags || [])
            .filter(t => t.project === activeProject && t.tag === "release")
            .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))[0];
        if (!rel) return;
        const when = new Date(rel.timestamp).toLocaleDateString(locale() === "ar" ? "ar" : "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });
        show(el, {
            name: rel.content.match(/v[\d.]+/)?.[0] || tr("pop.lastRelease"),
            description: tr("pop.releasedAt", { when }),
            body: rel.content,
        });
    }

    const isHoverable = (target) =>
        target?.closest && (target.closest(".mem-row") || target.closest("[data-about-btn]") || target.closest("[data-release-pop]") || target.closest("#memPopover"));

    document.addEventListener("mouseover", (e) => {
        const row = e.target.closest(".mem-row");
        if (row) { showFromRow(row); return; }
        const aboutBtn = e.target.closest("[data-about-btn]");
        if (aboutBtn) { showFromAbout(aboutBtn); return; }
        const relEl = e.target.closest("[data-release-pop]");
        if (relEl) { showFromRelease(relEl); return; }
        if (e.target.closest("#memPopover")) cancelHide();
    });
    document.addEventListener("mouseout", (e) => {
        if (!isHoverable(e.target)) return;
        if (isHoverable(e.relatedTarget)) return;
        scheduleHide();
    });

    function positionPopover(row) {
        const el = pop();
        if (!el) return;
        const r = row.getBoundingClientRect();
        const pw = el.offsetWidth;
        const ph = el.offsetHeight;
        let left = r.left - pw - 8;
        if (left < 8) left = r.right + 8;
        if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
        let top = r.top;
        if (top + ph > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ph - 8);
        el.style.left = `${Math.max(8, left)}px`;
        el.style.top = `${top}px`;
    }
})();

export const langColors = {
    TypeScript: "#3178c6", JavaScript: "#f7df1e", Python: "#3776ab",
    Rust: "#dea584", Go: "#00add8", Java: "#ed8b00", "C#": "#68217a",
    "C++": "#00599c", PHP: "#777bb4", Ruby: "#cc342d", Swift: "#fa7343", Dart: "#0175c2",
    // Brand colors stay literal; the non-brand default is the dashboard
    // --blue token, resolved (not var()) because callers concat an
    // alpha suffix onto it (`${color}18`).
    Vue: "#42b883", Svelte: "#ff3e00", default: cssVar("--blue", "#118ab2")
};

// Tag display label — dictionary-backed (#703); unknown tags fall back
// to the raw tag name, matching the old `tagLabels[t.tag] || t.tag`.
export function tagLabel(tag) {
    const key = `tagLabel.${tag}`;
    const s = tr(key);
    return s === key ? tag : s;
}

// Filter groups for log tab
// Every STORED tag type belongs to a group (#1145): story/about/desc/doc:*
// used to surface only under «الكل» and render with their raw English name.
// Stored names only — release:minor / bug fix:interim / upcoming are
// normalized to release / bug fix / todo(+flag) before storage.
export const filterGroups = {
    all: null,
    build: ["built", "refactor", "update"],
    bugs: ["bug found", "bug fix"],
    security: ["security", "security fix", "security:dep", "security:own", "outdated"],
    tasks: ["plan", "todo", "done", "dropped"],
    knowledge: ["decision", "insight", "note", "story", "doc:report", "doc:analysis", "doc:plan", "doc:comparison", "doc:readme"],
    other: ["release", "feature", "feature update", "feature removed", "lib", "about", "desc"]
};
// Filter labels resolve from the dictionary per render (filter.<key>)
// so a language toggle re-labels the row without a reload.
export const filterLabel = (key) => tr(`filter.${key}`);

// Mirror of SECURITY_OPEN_TAGS in src/data.ts — the opener tags that count
// as a security item. The dashboard used to filter `t.tag === "security"`
// alone, silently dropping `security:own`/`security:dep` from every count
// and list (e.g. project-x #103 showed open in ?open but vanished here).
export const SEC_OPEN_TAGS = new Set(["security", "security:own", "security:dep"]);

// Compact display: tags may now hold body up to 2000 chars; the dashboard
// shows only the first line + ~120 chars to keep rows scannable.
export function tagSummary(s, max = 120) {
    if (!s) return "";
    const firstLine = s.split("\n")[0];
    // Never half an emoji before the dots (server twin: src/clip.ts).
    return firstLine.length > max ? `${firstLine.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : firstLine;
}
// The client-side closure/fuzzy mirrors (sharedPrefixClose, isDoneFuzzy,
// normTag, fuzzy, closedNumSet) were removed in #379 — open/closed
// judgments now come from GET /api/verdicts/:project, the same
// resolvers behind ask:open and the release guard, so the dashboard
// can no longer drift from the server on the same data.
export function timeStr(ts) {
    return new Date(ts).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit", hour12: false });
}
// Opened-at line for hover tooltips (security card's open lists; mirrors
// the tasks card's addedTitle and ?open/ask:closed's «فُتح» line).
// Local wall-clock stamp `YYYY-MM-DD HH:MM`. Slicing the ISO string showed
// UTC while timeStr on the same row showed local time — one tag, two clocks
// (#1144). Falls back to the raw text for an unparsable stamp.
export function localStamp(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts ?? '');
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// Day separator for a list whose rows show the hour only (#1587): call the returned
// function with each row's time, and it answers with a heading when the day changes.
export function dayRows() {
    let last = "";
    const today = localStamp(Date.now()).slice(0, 10);
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const yesterday = localStamp(y).slice(0, 10);
    return (ts) => {
        const day = localStamp(ts).slice(0, 10);
        if (day === last) return "";
        last = day;
        const label = day === today ? tr("days.today") : day === yesterday ? tr("days.yesterday") : day;
        return `<div class="log-day">${esc(label)}</div>`;
    };
}
export const openedTitle = (ts) => ts ? tr("core.openedAt", { ts: localStamp(ts) }) : '';
export function tagClass(tag) { return tag.replace(/[\s:]+/g, ""); }
// For closure tags whose content is `#N` or `Pn(.m)`, show a richer
// label by looking up the original item. Falls back to raw content.
export function resolveTagDisplay(t, allTags, plans) {
    const c = (t.content || "").trim();
    const numM = c.match(/^#?\s*(\d+)\s*$/);
    if (numM) {
        const num = parseInt(numM[1], 10);
        const tFound = allTags.find(x => x.project === t.project && x.num === num && x.id !== t.id);
        if (tFound) return `#${num} — ${tFound.content}`;
        for (const p of plans) {
            const s = (p.steps || []).find(s => s.num === num);
            if (s) return `#${num} — ${s.text}`;
        }
    }
    const phaseM = c.match(/^(P\d+(?:\.\d+)?)$/);
    if (phaseM) {
        const code = phaseM[1];
        for (const p of plans) {
            const matched = (p.steps || []).filter(s => s.phase === code);
            if (matched.length) return tr("core.stepsInPlan", { code, n: matched.length, title: p.title });
        }
    }
    return c;
}
// ===== Data fetching =====

export let activeSessionsByProject = {};

export async function refreshActiveSessions() {
    try {
        const r = await fetch(`${API}/api/sessions`);
        if (!r.ok) return;   // an error body has no items: it emptied the map
        const j = await r.json();
        const map = {};
        for (const s of (j.items || [])) {
            // The server resolves each session's cwd against the registry
            // (s.project — exact path or a folded subfolder); the old client
            // basename mapping lit the same green dot on two projects sharing
            // a folder name and never lit a project whose registry name differs
            // from its folder (#1143). An unregistered cwd carries no project.
            const name = s.project;
            if (!name) continue;
            if (!map[name]) map[name] = [];
            map[name].push(s.pid);
        }
        activeSessionsByProject = map;
    } catch {
        // Keep the last known session map on transient fetch failures.
    }
}


// ===== Daemon freshness banner =====
// /api/boot (#326) answers "is the running process older than the code
// on disk?" — assets are import-baked, so a stale daemon serves a stale
// dashboard too. Checked at load + every 5 minutes; the button drives
// POST /api/server/restart (token-aware) and reloads once the
// replacement answers /api/ping.
async function checkDaemonFreshness() {
    try {
        const r = await fetch(`${API}/api/boot`);
        if (!r.ok) return;
        const { stale } = await r.json();
        const existing = document.getElementById('freshnessBar');
        if (!stale) { if (existing) existing.remove(); return; }
        if (existing) return;
        const bar = document.createElement('div');
        bar.id = 'freshnessBar';
        bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:1000;display:flex;gap:12px;align-items:center;justify-content:center;padding:7px 16px;font-size:13px;background:#2a2210;color:var(--gold);border-bottom:1px solid #c98500';
        const msg = document.createElement('span');
        msg.textContent = tr("fresh.stale");
        const btn = document.createElement('button');
        btn.textContent = tr("fresh.restart");
        btn.style.cssText = 'background:#c98500;color:var(--bg);border:0;border-radius:6px;padding:4px 12px;font-size:12px;cursor:pointer;font-family:inherit';
        btn.onclick = async () => {
            btn.disabled = true;
            btn.textContent = tr("fresh.restarting");
            try {
                await fetch(`${API}/api/server/restart`, { method: 'POST', headers: await destructiveHeaders() });
            } catch {
                // The dying server may drop the connection mid-response;
                // the ping loop below decides success or failure.
            }
            // Poll until the replacement answers, then hard-reload so
            // the fresh assets load. Give up after ~20s.
            for (let i = 0; i < 28; i++) {
                await new Promise(res => setTimeout(res, 700));
                try {
                    const p = await fetch(`${API}/api/ping`, { signal: AbortSignal.timeout(600) });
                    if (p.ok) { location.reload(); return; }
                } catch { /* still swapping */ }
            }
            btn.textContent = tr("fresh.failed");
        };
        bar.append(msg, btn);
        document.body.prepend(bar);
    } catch { /* daemon predates /api/boot or busy — try next beat */ }
}
checkDaemonFreshness();
setInterval(checkDaemonFreshness, 5 * 60 * 1000);
