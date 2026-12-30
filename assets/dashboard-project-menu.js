// The menu of one project in the list: what kind of folder it is, rename, export,
// delete. Right-click opens it; so does the «⋯» button beside the name, for whoever
// never tries a right-click and for touch screens. The rows are ordinary
// [data-action] buttons, so each action stays where it already lives.

import { esc } from "./dashboard-core.js";
import { data } from "./dashboard-state.js";
import { t as tr, uiDir } from "./dashboard-i18n.js";

let openFor = "";   // the project whose menu is up

/** The list is redrawn by live updates: its markup asks here which row is marked. */
export const menuClass = (name) => (name === openFor ? "ctx-on" : "");

const rowOf = (name) => [...document.querySelectorAll(".project-item")].find(el => el.dataset.project === name);

function menuHtml(name) {
    const role = data.projects[name]?.role;
    const spec = role?.kind === "specialist";
    const row = (action, label, { sub = "", on = null, kind = "", cls = "" } = {}) =>
        `<button type="button" class="ctx-menu-item ${cls}" role="${on === null ? "menuitem" : "menuitemradio"}" ${on === null ? "" : `aria-checked="${on}"`} data-action="${action}" data-kind="${kind}" data-project="${esc(name)}">
            <span class="tick">${on ? "✓" : ""}</span><span>${label}${sub ? `<small dir="auto">${esc(sub)}</small>` : ""}</span></button>`;
    // The kind it already has does nothing: "noop" only closes the menu.
    return `<div class="head"><bdi>${esc(name)}</bdi></div>`
        + row(spec ? "set-role" : "noop", tr("pm.project"), { on: !spec, kind: "project" })
        + row(spec ? "noop" : "set-role", tr("pm.specialist"), { on: spec, kind: "specialist", sub: spec ? role.desc : tr("pm.specialistSub") })
        + (spec ? row("set-role", `${tr("inbox.editDesc")}…`, { kind: "specialist" }) : "")
        + `<hr>${row("rename-project", `${tr("ren.title")}…`)}${row("export-project", tr("pm.export"), { sub: tr("pm.exportSub") })}`
        + `<hr>${row("delete-project", `${tr("side.deleteTitle")}…`, { cls: "danger" })}`;
}

function closeMenu() {
    if (!openFor) return;
    rowOf(openFor)?.classList.remove("ctx-on");
    openFor = "";
    document.getElementById("projMenu").style.display = "none";
}

function openMenu(name, x) {
    closeMenu();
    const item = rowOf(name);
    if (!item || !data.projects[name]) return;
    openFor = name;
    item.classList.add("ctx-on");
    let menu = document.getElementById("projMenu");
    if (!menu) {
        menu = document.createElement("div");
        menu.id = "projMenu";
        menu.className = "ctx-menu proj-menu";
        menu.setAttribute("role", "menu");
        document.body.append(menu);
    }
    menu.innerHTML = menuHtml(name);
    menu.style.display = "block";
    // Below the row (above it when there is no room), so the name it acts on stays
    // readable, opening away from the screen edge the list sits on; never past the window.
    const left = uiDir() === "rtl" ? x - menu.offsetWidth : x;
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8))}px`;
    const row = item.getBoundingClientRect();
    const lowest = innerHeight - menu.offsetHeight - 8;
    const above = row.top - menu.offsetHeight - 4;
    menu.style.top = `${Math.max(8, row.bottom + 4 <= lowest ? row.bottom + 4 : above >= 8 ? above : lowest)}px`;
    menu.querySelector("button").focus({ preventScroll: true });
}

document.addEventListener("contextmenu", (e) => {
    const item = e.target.closest(".project-item");
    if (!item) { closeMenu(); return; }
    e.preventDefault();
    document.getElementById("ctxMenu").style.display = "none";   // the file tree's own menu
    openMenu(item.dataset.project, e.clientX);
});
// Any click ends it, a chosen row included: the row's own action still runs.
document.addEventListener("click", (e) => { if (!e.target.closest('[data-action="project-menu"], #projMenu .head')) closeMenu(); });
document.addEventListener("keydown", (e) => {
    if (!openFor) return;
    if (e.key === "Escape") { closeMenu(); return; }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const rows = [...document.querySelectorAll("#projMenu button")];
    rows[(rows.indexOf(document.activeElement) + step + rows.length) % rows.length].focus();
});
document.addEventListener("scroll", (e) => { if (e.target.classList?.contains("project-list")) closeMenu(); }, true);
window.addEventListener("resize", closeMenu);

export const PROJECT_MENU_ACTIONS = {
    "project-menu": (el) => {
        const name = el.dataset.project;
        if (openFor === name) closeMenu();
        else openMenu(name, el.getBoundingClientRect().left + el.offsetWidth / 2);
    },
};
