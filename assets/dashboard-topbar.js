// The top bar of an open project, three groups in one fixed order for every
// language: identity (name, version, tech line, git) · state (dependencies, stats,
// sessions, waiting reports) · two menus, «project» and ⚙ settings (static markup in
// dashboard.html). A colour here means something needs attention, nothing else.

import { esc, safeHref } from "./dashboard-core.js";
import { t as tr } from "./dashboard-i18n.js";

/** Built as <a> or <span> depending on the remote (#492): a live change swaps the element. */
export function gitBadgeHtml(p) {
    const remote = p.gitRemote || "";
    if (!remote) return `<span class="tb-item" id="hdr-git" data-remote="" title="${tr("git.noRemote")}">📁</span>`;
    const href = p.gitRepoSlug ? `https://github.com/${p.gitRepoSlug}` : safeHref(p.gitRemote);
    return `<a class="tb-item" href="${esc(href)}" target="_blank" rel="noopener" id="hdr-git" data-remote="${esc(remote)}" title="${esc(p.gitRepoSlug || remote)}">🔗</a>`;
}

/** Left side of the bar. The patch* functions fill the numbers in afterwards. */
export function topbarLeftHtml(p, version) {
    return `
        <span class="brand-name" id="hdr-name">${esc(p.name)}</span>
        <span class="brand-version" id="hdr-version" role="button" tabindex="0" data-release-pop="1" data-action="open-releases" style="${version ? "" : "display:none"}" title="">${esc(version)}</span>
        <span class="stats-btn tb-tech" id="hdr-runtime" role="button" tabindex="0" style="display:none">
            <span id="hdr-runtime-text"></span>
            <span id="hdr-runtime-warn" style="color:var(--gold);display:none">●</span>
            <div class="stats-popup" id="hdr-runtime-popup"></div>
        </span>
        ${gitBadgeHtml(p)}
        <span class="tb-sep"></span>
        <span class="deps-btn unknown" id="hdr-deps" role="button" tabindex="0">
            <span class="deps-dot"></span>
            <span>dependencies</span>
            <span class="deps-count" id="hdr-deps-count">0</span>
            <div class="deps-popup" id="hdr-deps-popup"></div>
        </span>
        <span class="stats-btn" id="hdr-stats" role="button" tabindex="0">
            <span>stats</span>
            <span class="stats-count" id="hdr-stats-count">0</span>
            <div class="stats-popup" id="hdr-stats-popup"></div>
        </span>
        <span class="tb-item" id="hdr-sessions" role="button" tabindex="0" data-action="open-sessions" data-project="${esc(p.name)}" style="display:none"></span>
        <span class="stats-btn" id="hdr-inbox" role="button" tabindex="0" data-action="open-inbox" data-project="${esc(p.name)}">
            <span id="hdr-inbox-dot" style="width:6px;height:6px;border-radius:50%;display:none"></span>
            <span>mail</span>
            <span class="stats-count" id="hdr-inbox-count"></span>
        </span>`;
}

/** Live Claude sessions as a count; the PIDs and background processes are on hover. */
export function patchSessionsChip(el, sessions, active, orphans) {
    const n = sessions.length;
    const tip = [
        n ? `claude.exe — PID ${sessions.map(s => s.pid).join(", ")}` : "",
        active ? tr("sess.bgCount", { n: active }) : "",
        orphans ? `⚠️ ${tr("sess.orphanCount", { n: orphans })}` : "",
    ].filter(Boolean).join("\n");
    const text = `● ${n}${orphans ? ` ⚠️ ${orphans}` : ""}`;
    el.style.display = tip ? "" : "none";
    el.style.color = orphans ? "var(--pink)" : n ? "var(--emerald)" : "var(--text2)";
    if (el.title !== tip) el.title = tip;
    if (el.textContent !== text) el.textContent = text;
}

// A <span> or <div> that acts as a button: Enter and Space press it, as they do a
// real one. (Not real buttons: these hold a popup with links of its own.)
document.addEventListener("keydown", (e) => {
    if ((e.key !== "Enter" && e.key !== " ") || !e.target.matches?.('[role="button"], [role="switch"]')) return;
    e.preventDefault();
    e.target.click();
});

// The two menus. An item marked data-keep stays on screen after the click: it
// reports its own progress in its label («scanning…»).
function closeMenus(except) {
    for (const btn of document.querySelectorAll("[data-menu]")) {
        if (btn === except) continue;
        btn.setAttribute("aria-expanded", "false");
        document.getElementById(btn.dataset.menu)?.classList.remove("open");
    }
}
document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-menu]");
    if (!btn && e.target.closest(".tb-menu [data-keep]")) return;
    closeMenus(btn);
    if (!btn) return;
    const open = document.getElementById(btn.dataset.menu).classList.toggle("open");
    btn.setAttribute("aria-expanded", String(open));
});
document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // From inside a menu the focus returns to its button, not to the top of the page (#1595).
    const menu = document.activeElement?.closest(".tb-menu.open");
    closeMenus();
    if (menu) document.querySelector(`[data-menu="${menu.id}"]`)?.focus();
});
