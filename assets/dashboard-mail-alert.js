// ⚙ → "Messages between projects": the general choices first, then the project on
// screen, which follows them until it gets its own. What happens when something ARRIVES (`mailAlert` when it is told, `mailAction` what is done with
// a report, and the user's standing orders, src/standing-orders.ts), and when it
// SENDS (`mailSend`).

import { API, destructiveHeaders, esc, httpErrorText, uiAlert, uiConfirm } from "./dashboard-core.js";
import { activeProject, data } from "./dashboard-state.js";
import { t as tr } from "./dashboard-i18n.js";

// "do" lets a report change the project's code: chosen per project, never for all.
const EVENTS = ["release", "report", "news"];
let state = null;   // { project, all, own, orders } while the panel is up

function modal() {
    let bg = document.getElementById("mailAlertModal");
    if (!bg) {
        bg = document.createElement("div");
        bg.id = "mailAlertModal";
        bg.className = "inj-modal-bg";
        bg.dataset.action = "close-mail-alert";
        bg.innerHTML = `<div class="inj-modal" data-action="noop" style="width:min(980px,94vw);max-width:none"><div class="inj-header"><span class="inj-title" id="mailAlertTitle"></span>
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

const FIELD = "background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:7px 9px;font:inherit;font-size:13px";

// In the order they are read: what arrives (told when, done what), then what is sent.
// `forAll` = the values offered for every project at once.
const SETTINGS = [
    { key: "mailAlert", title: "mal.sub", prefix: "mal", values: ["now", "prompt", "off"] },
    { key: "mailAction", title: "mac.title", prefix: "mac", values: ["ask", "check", "do"], forAll: ["ask", "check"], note: "mac.doNote" },
    { key: "mailSend", title: "mse.title", prefix: "mse", values: ["usual", "ask", "send"] },
];

/** One setting in one scope: "" = every project, otherwise the project on screen,
 *  which follows the general choice until it gets its own. */
function setting({ key, title, prefix, values, forAll = values, note }, scope) {
    const { all, own } = state;
    const mine = scope ? own[key] || "" : all[key];
    const chip = (value, label) => `<button type="button" class="inj-scope-tab ${mine === value ? "active" : ""}" aria-pressed="${mine === value}" data-action="set-mail" data-key="${key}" data-project="${esc(scope)}" data-value="${value}">${label}</button>`;
    const name = (v) => tr(`${prefix}.${v}`);
    const now = mine || all[key];
    return `<div class="inj-group" style="margin:0"><div class="inj-group-title">${tr(title)}</div>
        <div class="inj-scope-tabs" style="margin:0;flex-wrap:wrap">${scope ? chip("", tr("mal.same")) : ""}${(scope ? values : forAll).map((v) => chip(v, name(v))).join("")}</div>
        <div class="inj-toggle-sub" style="margin-top:8px"><b>${name(now)}:</b> ${tr(`${prefix}.${now}Sub`)}${!scope && note ? ` ${tr(note)}` : ""}</div></div>`;
}

function ordersPanel() {
    const { project, orders } = state;
    const others = Object.keys(data.projects).filter((p) => p !== project).sort((a, b) => a.localeCompare(b));
    if (!others.length) return `<div class="inj-group"><div class="inj-group-title">${tr("mor.title")}</div><div class="inj-toggle-sub">${tr("mor.needTwo")}</div></div>`;
    const btn = (o, value) => `<button type="button" class="inj-clear-override" data-action="change-order" data-num="${o.num}" data-value="${value}">${tr(`mor.${value}`)}</button>`;
    const line = (o) => `<div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);${o.off ? "opacity:.5" : ""}">
        <div style="flex:1;min-width:0"><div class="inj-toggle-sub">${tr(`mor.${o.on}`)} · ${o.from ? esc(o.from) : tr("mor.any")}${o.off ? ` · ${tr("mor.paused")}` : ""}</div><div dir="auto" style="overflow-wrap:anywhere">${esc(o.text)}</div></div>${btn(o, o.off ? "resume" : "pause")}${btn(o, "remove")}</div>`;
    return `<div class="inj-group"><div class="inj-group-title">${tr("mor.title")}</div>
        <div class="inj-toggle-sub">${tr("mor.sub", { p: `<b>${esc(project)}</b>` })}</div>
        <div style="max-height:170px;overflow:auto">${orders.map(line).join("")}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
            <select id="orderOn" aria-label="${esc(tr("mor.when"))}" style="${FIELD}">${EVENTS.map((e) => `<option value="${e}">${tr(`mor.${e}`)}</option>`).join("")}</select>
            <select id="orderFrom" aria-label="${esc(tr("mor.from"))}" style="${FIELD};max-width:160px"><option value="">${tr("mor.from")} ${tr("mor.any")}</option>${others.map((p) => `<option value="${esc(data.projects[p].path || p)}">${tr("mor.from")} ${esc(p)}</option>`).join("")}</select>
            <input id="orderText" dir="auto" maxlength="500" aria-label="${esc(tr("mor.what"))}" placeholder="${esc(tr("mor.what"))}" style="${FIELD};flex:1 1 180px;min-width:0">
            <button type="button" class="inj-scope-tab active" data-action="add-order">${tr("mor.add")}</button></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px"><span class="inj-toggle-sub">${tr("mor.examples")}</span>${EVENTS.map((e) => `<button type="button" class="inj-clear-override" data-action="order-example" data-value="${e}">${tr(`mor.ex.${e}`)}</button>`).join("")}</div></div>`;
}

function render() {
    const { project } = state;
    const scope = (name) => `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:12px">${SETTINGS.map((x) => setting(x, name)).join("")}</div>`;
    const head = (title, sub, top = 0) => `<div style="margin:${top}px 0 10px"><b style="color:var(--gold);font-size:15px">${title}</b> <span class="inj-toggle-sub">${sub}</span></div>`;
    document.getElementById("mailAlertBody").innerHTML = `${head(tr("mal.all"), tr("mal.allSub"))}${scope("")}
        ${project ? `<div style="border-top:1px solid var(--border);margin-top:18px"></div>${head(tr("mal.only", { p: esc(project) }), tr("mal.onlySub"), 16)}${scope(project)}<div style="margin-top:12px">${ordersPanel()}</div>` : ""}
        <div class="inj-toggle-sub">${tr("mal.when")}</div>`;
}

const orderUrl = (project, num) => `${API}/api/orders/${encodeURIComponent(project)}${num ? `/${num}` : ""}`;

async function send(url, body) {
    try {
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(await destructiveHeaders()) }, body: JSON.stringify(body) });
        if (!r.ok) { await uiAlert(await httpErrorText(r)); return; }
        await load();
    } catch (e) { await uiAlert(String(e?.message || e)); }
}

async function load() {
    const project = activeProject || "";
    const [all, one, list] = await Promise.all([config(), project ? config(project) : null, project ? fetch(orderUrl(project)).then((r) => (r.ok ? r.json() : null)) : null]);
    state = { project, all: all.global, own: one?.override || {}, orders: list?.orders || [] };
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
    "set-mail": ({ dataset: d }) => send(`${API}/api/injection/config`, { ...(d.project ? { project: d.project } : {}), config: { [d.key]: d.value || null } }),
    "order-example": ({ dataset: d }) => {
        document.getElementById("orderOn").value = d.value;
        const text = document.getElementById("orderText");
        text.value = tr(`mor.ex.${d.value}Text`);
        text.focus();
    },
    "add-order": () => {
        const value = (id) => document.getElementById(id).value.trim();
        if (!value("orderText")) { document.getElementById("orderText").focus(); return; }
        return send(orderUrl(state.project), { on: value("orderOn"), from: value("orderFrom"), text: value("orderText") });
    },
    "change-order": async (el) => {
        if (el.dataset.value === "remove" && !(await uiConfirm(tr("mor.removeAsk")))) return;
        await send(orderUrl(state.project, el.dataset.num), { action: el.dataset.value });
    },
};
