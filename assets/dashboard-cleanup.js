// ⚙ → "Clean up deleted projects": the projects whose folder has been gone from
// disk for 30+ days, by name and with what each one's log holds, and the user
// ticks what goes. It used to be one button that deleted them all, unnamed.
// Only names ticked here are sent; the server checks the disk again for each.

import { API, destructiveHeaders, esc, httpErrorText, uiAlert, uiConfirm } from "./dashboard-core.js";
import { refreshActiveView, summaryTombstones } from "./dashboard-data.js";
import { t as tr } from "./dashboard-i18n.js";

const $ = (id) => document.getElementById(id);
let list = [];
let picked = new Set();

/** The menu item carries the count and is there only when there is something. */
export function patchCleanupItem() {
    const el = $("menuCleanup");
    if (!el) return;
    el.style.display = summaryTombstones > 0 ? "" : "none";
    el.textContent = tr("clean.menu", { n: summaryTombstones });
}

function modal() {
    let bg = $("cleanupModal");
    if (!bg) {
        bg = document.createElement("div");
        bg.id = "cleanupModal";
        bg.className = "inj-modal-bg";
        bg.dataset.action = "close-cleanup";
        bg.innerHTML = `<div class="inj-modal" data-action="noop" style="width:min(980px,94vw);max-width:none"><div class="inj-header"><span class="inj-title" id="cleanupTitle"></span>
            <button type="button" class="inj-close" data-action="close-cleanup">&times;</button></div><div class="inj-body" id="cleanupBody" style="display:block"></div></div>`;
        bg.addEventListener("change", (e) => {
            const name = e.target.dataset?.cleanup;
            if (name === undefined) return;
            if (e.target.checked) picked.add(name); else picked.delete(name);
            patchButton();
        });
        document.body.append(bg);
    }
    return bg;
}

function patchButton() {
    const b = $("cleanupGo");
    b.disabled = !picked.size;
    b.style.opacity = picked.size ? "" : "0.4";
    b.textContent = tr("clean.go", { n: picked.size });
}

const isEmpty = (p) => !p.tags && !p.plans && !p.prompts;
const holds = (p) => (isEmpty(p) ? tr("clean.nothing") : tr("clean.holds", { tags: p.tags, plans: p.plans }));

function render() {
    const row = (p) => `<label style="display:flex;gap:9px;align-items:center;padding:6px 8px;background:var(--bg);border-radius:6px;cursor:pointer;min-width:0" title="${esc(p.path)}">
        <input type="checkbox" data-cleanup="${esc(p.name)}" ${picked.has(p.name) ? "checked" : ""}>
        <span dir="auto" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:0.85em">${esc(p.name)}</span>
        <span style="font-size:0.7em;color:var(--text2);white-space:nowrap">${holds(p)}</span></label>`;
    const group = (title, rows) => (rows.length ? `<div class="inj-group"><div class="inj-group-title">${title} (${rows.length})</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(min(250px,100%),1fr));gap:6px">${rows.map(row).join("")}</div></div>` : "");
    $("cleanupBody").innerHTML = !list.length ? `<div class="inj-empty">${tr("clean.none")}</div>` : `
        <div style="border:1px solid var(--pink);border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:0.85em;line-height:1.7">⚠️ <b>${tr("clean.warn")}</b><br>${tr("clean.warnSub")}</div>
        ${group(tr("clean.withLog"), list.filter((p) => !isEmpty(p)))}${group(tr("clean.empty"), list.filter(isEmpty))}
        <button type="button" id="cleanupGo" class="confirm-btn danger" data-action="run-cleanup"></button>`;
    if (list.length) patchButton();
}

async function load() {
    const r = await fetch(`${API}/api/tombstones`);
    if (!r.ok) throw new Error(await httpErrorText(r));
    list = (await r.json()).projects;
    picked = new Set(list.filter(isEmpty).map((p) => p.name));
    render();
}

async function run() {
    const chosen = list.filter((p) => picked.has(p.name));
    if (!chosen.length) return;
    const lines = chosen.slice(0, 12).map((p) => `• ${p.name} — ${holds(p)}`);
    if (chosen.length > 12) lines.push(tr("clean.more", { n: chosen.length - 12 }));
    if (!(await uiConfirm(`${tr("clean.confirm", { n: chosen.length })}\n\n${lines.join("\n")}`, { okText: tr("core.deleteForever") }))) return;
    try {
        const r = await fetch(`${API}/api/cleanup-tombstones`, {
            method: "POST", headers: await destructiveHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ names: chosen.map((p) => p.name) }),
        });
        if (!r.ok) { await uiAlert(await httpErrorText(r)); return; }
        const { removed, skipped } = await r.json();
        await uiAlert(tr("clean.done", { n: removed.length }) + (skipped.length ? `\n${tr("clean.skipped", { list: skipped.join("، ") })}` : ""));
        await load();
        refreshActiveView(true);
    } catch (e) { await uiAlert(String(e?.message || e)); }
}

export const CLEANUP_ACTIONS = {
    "open-cleanup": async () => {
        modal().classList.add("open");
        $("cleanupTitle").textContent = tr("clean.title");
        $("cleanupBody").innerHTML = "";
        try { await load(); }
        catch (e) { $("cleanupBody").innerHTML = `<div class="inj-empty">${esc(String(e?.message || e))}</div>`; }
    },
    "close-cleanup": () => modal().classList.remove("open"),
    "run-cleanup": run,
};
