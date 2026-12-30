// Phone notifications panel (ntfy) — the dashboard face of src/phone-notify.ts.
// Machine-wide, not per project: one topic for this DevLog install. The topic
// is minted by the server when the user first turns the feature on; the access
// token is write-only (the server reports only whether one is stored).
// Styles are inline: dashboard.css sits on its size cap.

import { API, esc } from "./dashboard-core.js";
import { t as tr } from "./dashboard-i18n.js";

let state = null;      // last GET /api/notify view
let auto = null;       // last GET /api/notify/autostart status
let testLine = "";     // result of the last test send
let autoLine = "";     // result of the last autostart change
let saveLine = "";     // why the last save failed, shown whatever the panel holds
let saving = Promise.resolve();   // one save at a time: a late answer undid a newer one
const red = (msg) => `<span style="color:var(--pink)">${esc(msg)}</span>`;

const post = (path, body) => fetch(`${API}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
});

async function load() {
    const r = await fetch(`${API}/api/notify`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    state = await r.json();
    auto = await fetch(`${API}/api/notify/autostart`).then(x => x.ok ? x.json() : null).catch(() => null);
}

function patch(body) {
    saving = saving.then(async () => {
        const topic = state?.topic;
        try {
            const r = await post("/api/notify", body);
            const j = await r.json().catch(() => null);
            if (!r.ok || !j?.events) { saveLine = red(j?.error || `HTTP ${r.status}`); render(); return; }
            state = j;
            saveLine = "";
            if (j.topic !== topic) testLine = "";   // it was about the old channel
            render(j.topic !== topic || "server" in body || "token" in body);
        } catch (e) { saveLine = red(String(e?.message || e)); render(); }
    });
    return saving;
}

export async function openNotifyPanel() {
    testLine = saveLine = "";
    document.getElementById("notifyModal").classList.add("open");
    const body = document.getElementById("notifyBody");
    body.innerHTML = `<div class="inj-empty">${tr("misc.loading")}</div>`;
    try { await load(); render(); }
    catch (e) { body.innerHTML = `<div class="inj-empty">${tr("ntf.loadFail")} — ${esc(String(e?.message || e))}</div>`; }
}

export function closeNotifyPanel() {
    document.getElementById("notifyModal").classList.remove("open");
}

const sw = (key, on, sub) => `<div class="inj-toggle-row">
    <div><div class="inj-toggle-label">${tr(`ntf.ev.${key}`)}</div><span class="inj-toggle-sub">${sub}</span></div>
    <div class="inj-switch ${on ? "on" : ""}" role="switch" tabindex="0" aria-checked="${!!on}" aria-label="${esc(tr(`ntf.ev.${key}`))}" data-action="notify-toggle" data-key="${key}" data-value="${on ? "false" : "true"}"></div>
</div>`;

const INPUT = 'style="width:100%;box-sizing:border-box;padding:6px 8px;margin:4px 0 8px;background:var(--bg2,#111);color:inherit;border:1px solid var(--border,#333);border-radius:5px;font-family:monospace" dir="ltr"';
const BTN = 'class="inj-clear-override" style="margin-inline-end:6px;flex-shrink:0;white-space:nowrap;padding:3px 10px"';

/** Values typed but not saved yet stay in their boxes, unless `saved` says the
 *  server has just taken them (or minted a new channel). */
function render(saved = false) {
    const s = state;
    const body = document.getElementById("notifyBody");
    if (!s) return;
    const envNote = s.envOverride
        ? `<div class="inj-override-note">${s.envTargetValid ? tr("ntf.envActive") : tr("ntf.envInvalid")}</div>` : "";

    const master = `<div class="inj-group"><div class="inj-toggle-row">
        <div><div class="inj-toggle-label">${tr("ntf.enable")}</div><span class="inj-toggle-sub">${tr("ntf.enableSub")}</span></div>
        <div class="inj-switch ${s.enabled ? "on" : ""}" role="switch" tabindex="0" aria-checked="${!!s.enabled}" aria-label="${esc(tr("ntf.enable"))}" data-action="notify-toggle" data-key="enabled" data-value="${s.enabled ? "false" : "true"}"></div>
    </div></div>`;

    const topicBlock = s.topic ? `<div class="inj-group">
        <div class="inj-group-title">${tr("ntf.topicTitle")}</div>
        <div style="display:flex;gap:6px;align-items:center;margin:6px 0">
            <code dir="ltr" style="flex:1;padding:6px 8px;border:1px solid var(--border,#333);border-radius:5px;user-select:all">${esc(s.topic)}</code>
            <button type="button" ${BTN} data-action="notify-copy">${tr("ntf.copy")}</button>
        </div>
        <div class="inj-toggle-sub" style="line-height:1.8">${tr("ntf.steps", { server: esc(s.server) })}</div>
        <div style="margin-top:8px">
            <button type="button" ${BTN} data-action="notify-test">${tr("ntf.test")}</button>
            <button type="button" ${BTN} data-action="notify-regen">${tr("ntf.regen")}</button>
        </div>
        <div class="inj-toggle-sub" style="margin-top:6px">${testLine}</div>
        <div class="inj-toggle-sub" style="margin-top:6px">${tr("ntf.secret")}</div>
    </div>` : "";

    const events = `<div class="inj-group">
        <div class="inj-group-title">${tr("ntf.eventsTitle")}</div>
        ${sw("security", s.events.security, tr("ntf.ev.securitySub"))}
        ${sw("release", s.events.release, tr("ntf.ev.releaseSub"))}
        ${sw("outdatedDigest", s.events.outdatedDigest, tr("ntf.ev.outdatedDigestSub"))}
        ${sw("detailed", s.detailed, tr("ntf.ev.detailedSub"))}
    </div>`;

    const advanced = `<div class="inj-group"><details>
        <summary class="inj-group-title" style="cursor:pointer">${tr("ntf.advTitle")}</summary>
        <div class="inj-toggle-sub" style="margin:6px 0">${tr("ntf.advSub")}</div>
        <label class="inj-toggle-sub">${tr("ntf.server")}</label>
        <input id="ntfServer" ${INPUT} value="${esc(s.server)}" placeholder="${esc(s.defaultServer)}">
        <label class="inj-toggle-sub">${tr("ntf.topic")}</label>
        <input id="ntfTopic" ${INPUT} value="${esc(s.topic)}">
        <label class="inj-toggle-sub">${tr("ntf.token")} ${s.hasToken ? `— ${tr("ntf.tokenStored")}` : ""}</label>
        <input id="ntfToken" type="password" autocomplete="off" ${INPUT} placeholder="${s.hasToken ? "••••••" : "tk_…"}">
        <button type="button" ${BTN} data-action="notify-save-adv">${tr("ntf.save")}</button>
        ${s.hasToken ? `<button type="button" ${BTN} data-action="notify-clear-token">${tr("ntf.clearToken")}</button>` : ""}
    </details></div>`;

    const ids = ["ntfServer", "ntfTopic", "ntfToken"];
    const draft = saved ? [] : ids.map(id => document.getElementById(id)?.value);
    const open = !!body.querySelector("details")?.open;
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset : null;
    const status = saveLine ? `<div class="inj-toggle-sub" role="alert" style="margin:6px 0">${saveLine}</div>` : "";
    body.innerHTML = envNote + status + master + (s.enabled || s.topic || s.envTargetValid ? topicBlock + events + autostartBlock() + advanced : "");
    const details = body.querySelector("details");
    if (details) details.open = open;
    ids.forEach((id, i) => { const el = document.getElementById(id); if (el && draft[i] !== undefined) el.value = draft[i]; });
    // The rebuild drops the focus: put it back on the switch just pressed.
    if (focused?.action) body.querySelector(`[data-action="${focused.action}"]${focused.key ? `[data-key="${focused.key}"]` : ""}`)?.focus();
}

// "Start DevLog with the computer" — the DevLogGuard scheduled task (autostart.ts).
function autostartBlock() {
    const a = auto;
    if (!a) return "";
    let row;
    if (!a.supported) row = `<div class="inj-toggle-sub">${tr("ntf.autoUnsupported")}</div>`;
    else if (a.registered && !a.current) row = `<div class="inj-override-note">${tr("ntf.autoStale")}
        <button type="button" ${BTN} data-action="notify-autostart" data-value="true">${tr("ntf.autoRepoint")}</button></div>`;
    else row = `<div class="inj-toggle-row">
        <div><div class="inj-toggle-label">${tr("ntf.autoLabel")}</div><span class="inj-toggle-sub">${tr(a.registered ? "ntf.autoOn" : "ntf.autoOff")}</span></div>
        <div class="inj-switch ${a.registered ? "on" : ""}" role="switch" tabindex="0" aria-checked="${!!a.registered}" aria-label="${esc(tr("ntf.autoLabel"))}" data-action="notify-autostart" data-value="${a.registered ? "false" : "true"}"></div>
    </div>`;
    return `<div class="inj-group"><div class="inj-group-title">${tr("ntf.autoTitle")}</div>${row}<div class="inj-toggle-sub" style="margin-top:6px">${autoLine}</div></div>`;
}

export const NOTIFY_ACTIONS = {
    "open-notify-panel": () => openNotifyPanel(),
    "close-notify-panel": () => closeNotifyPanel(),
    "notify-toggle": (el) => {
        const on = el.dataset.value === "true";
        const k = el.dataset.key;
        if (k === "enabled" || k === "detailed") return patch({ [k]: on });
        return patch({ events: { [k]: on } });
    },
    "notify-copy": async () => {
        try { await navigator.clipboard.writeText(state?.topic || ""); testLine = tr("ntf.copied"); }
        catch { testLine = tr("ntf.copyFail"); }
        render();
    },
    "notify-regen": () => patch({ regenerate: true }),
    "notify-autostart": async (el) => {
        autoLine = tr("ntf.sending"); render();
        try {
            const r = await post("/api/notify/autostart", { enable: el.dataset.value === "true" });
            const j = await r.json().catch(() => ({}));
            if (j.status) auto = j.status;
            autoLine = r.ok ? "" : `<span style="color:var(--pink)">${esc(j.error || `HTTP ${r.status}`)}</span>`;
        } catch (e) { autoLine = `<span style="color:var(--pink)">${esc(String(e?.message || e))}</span>`; }
        render();
    },
    "notify-test": async () => {
        testLine = tr("ntf.sending"); render();
        try {
            const r = await post("/api/notify/test");
            const j = await r.json().catch(() => ({}));
            testLine = r.ok
                ? `<span style="color:var(--emerald)">${tr("ntf.testOk")}</span>`
                : `<span style="color:var(--pink)">${tr("ntf.testFail")} — ${esc(j.error || `HTTP ${r.status}`)}</span>`;
        } catch (e) { testLine = `<span style="color:var(--pink)">${esc(String(e?.message || e))}</span>`; }
        render();
    },
    "notify-save-adv": () => {
        const body = {
            server: document.getElementById("ntfServer").value.trim() || state.defaultServer,
            topic: document.getElementById("ntfTopic").value.trim(),
        };
        const tok = document.getElementById("ntfToken").value;
        if (tok) body.token = tok;
        return patch(body);
    },
    "notify-clear-token": () => patch({ token: "" }),
};
