// ⚙ → "Message alerts": when an open Claude session tells the user that another
// project sent a message (`mailAlert` in the injection config). One choice for
// every project, and an exception for the one on screen.

import { API, esc, httpErrorText, uiAlert } from "./dashboard-core.js";
import { activeProject } from "./dashboard-state.js";
import { t as tr } from "./dashboard-i18n.js";

const MODES = ["now", "prompt", "off"];
let state = null;   // { global, project, own } while the panel is up

function modal() {
    let bg = document.getElementById("mailAlertModal");
    if (!bg) {
        bg = document.createElement("div");
        bg.id = "mailAlertModal";
        bg.className = "inj-modal-bg";
        bg.dataset.action = "close-mail-alert";
        bg.innerHTML = `<div class="inj-modal" data-action="noop" style="width:min(560px,94vw)"><div class="inj-header"><span class="inj-title" id="mailAlertTitle"></span>
            <button type="button" class="inj-close" data-action="close-mail-alert">&times;</button></div><div class="inj-body" id="mailAlertBody" style="display:block"></div></div>`;
        document.body.append(bg);
    }
    return bg;
}

const config = async (project) => {
    const r = await fetch(`${API}/api/injection/config${project ? `?project=${encodeURIComponent(project)}` : ""}`);
    if (!r.ok) throw new Error(await httpErrorText(r));
    return r.json();
};

function render() {
    const { global, project, own } = state;
    const row = (m) => `<label class="inj-toggle-row" style="cursor:pointer;justify-content:flex-start;gap:10px">
        <input type="radio" name="mailAlert" ${global === m ? "checked" : ""} data-action="set-mail-alert" data-value="${m}" style="accent-color:var(--gold)">
        <div><div class="inj-toggle-label">${tr(`mal.${m}`)}</div><span class="inj-toggle-sub">${tr(`mal.${m}Sub`)}</span></div></label>`;
    const chip = (value, label) => `<button type="button" class="inj-scope-tab ${(own || "") === value ? "active" : ""}" data-action="set-mail-alert" data-project="${esc(project)}" data-value="${value}">${label}</button>`;
    document.getElementById("mailAlertBody").innerHTML = `<div class="inj-toggle-sub" style="margin-bottom:10px">${tr("mal.sub")}</div>
        <div class="inj-group"><div class="inj-group-title">${tr("mal.all")}</div>${MODES.map(row).join("")}</div>
        ${project ? `<div class="inj-group"><div class="inj-group-title">${tr("mal.only", { p: esc(project) })}</div>
            <div class="inj-scope-tabs" style="margin:6px 0 0">${chip("", tr("mal.same"))}${MODES.map(m => chip(m, tr(`mal.${m}`))).join("")}</div></div>` : ""}
        <div class="inj-toggle-sub">${tr("mal.when")}</div>`;
}

async function load() {
    const project = activeProject || "";
    const [all, one] = await Promise.all([config(), project ? config(project) : null]);
    state = { global: all.global.mailAlert, project, own: one?.override.mailAlert };
    render();
}

export const MAIL_ALERT_ACTIONS = {
    "open-mail-alert": async () => {
        modal().classList.add("open");
        document.getElementById("mailAlertTitle").textContent = tr("mal.title");
        try { await load(); }
        catch (e) { document.getElementById("mailAlertBody").innerHTML = `<div class="inj-empty">${esc(String(e?.message || e))}</div>`; }
    },
    "close-mail-alert": () => modal().classList.remove("open"),
    "set-mail-alert": async (el) => {
        const { project, value } = el.dataset;
        try {
            const r = await fetch(`${API}/api/injection/config`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...(project ? { project } : {}), config: { mailAlert: value || null } }),
            });
            if (!r.ok) await uiAlert(await httpErrorText(r));
            await load();
        } catch (e) { await uiAlert(String(e?.message || e)); }
    },
};
