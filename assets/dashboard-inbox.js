// The slot in front of a project's name (language abbreviation, or «specialist»),
// the inbox pill, and the panel behind them: the reports other projects sent this
// one — accept / reject — what became of those it sent, and the folder's role.
// Dashboard face of src/inbox.ts + src/project-role.ts. Reading here never marks
// anything as read: that belongs to the session (`-(ask:inbox)`).
// Styles are inline: dashboard.css sits on its size cap.

import { API, esc, langColors, destructiveHeaders, httpErrorText, uiAlert, uiPrompt } from "./dashboard-core.js";
import { refreshActiveView, summaryInbox } from "./dashboard-data.js";
import { data, activeProject } from "./dashboard-state.js";
import { t as tr } from "./dashboard-i18n.js";

// The usual short names; a language missing here shows its first two letters.
const ABBR = {
    TypeScript: "TS", JavaScript: "JS", Python: "PY", Rust: "RS", Go: "GO", "C++": "C++", C: "C", "C#": "C#",
    Java: "JV", Kotlin: "KT", PHP: "PHP", Ruby: "RB", Swift: "SW", Dart: "DT", Vue: "VUE", Svelte: "SV", HTML: "WEB",
};
const SLOT = "display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:30px;height:15px;border-radius:4px;font-size:8px;font-weight:700";
const abbr = (lang) => !lang || /^unknown$/i.test(lang) ? "—" : ABBR[lang] || lang.slice(0, 2).toUpperCase();

/** What the folder IS, before its name. The full name is on hover. */
export function kindBadge(p) {
    if (p.role?.kind === "specialist") {
        return `<span style="${SLOT};background:#eee;color:#161718" title="${esc(p.role.desc || tr("inbox.specialist"))}">${tr("inbox.specialist")}</span>`;
    }
    const short = abbr(p.language);
    const c = short === "—" ? "#888888" : langColors[p.language] || langColors.default;
    return `<span dir="ltr" style="${SLOT};background:color-mix(in srgb,${c} 24%,transparent);color:color-mix(in srgb,${c} 55%,white)" title="${esc(short === "—" ? tr("inbox.noLang") : p.language)}">${esc(short)}</span>`;
}

/** Reports awaiting an answer. Empty when none, so a quiet project looks as before. */
export function inboxPill(name) {
    const n = Number(summaryInbox[name]) || 0;
    return n ? `<span data-action="open-inbox" data-project="${esc(name)}" style="flex-shrink:0;font-size:0.68em;font-weight:700;padding:2px 7px;border-radius:9px;background:var(--gold);color:#161718;cursor:pointer" title="${tr("inbox.pillTitle")}">${tr("inbox.pill", { n })}</span>` : "";
}

/** The bar's own pill (only while something waits) and the menu entry, which says
 *  what kind of folder this is and opens the panel either way. */
export function patchInboxButton() {
    const p = data.projects[activeProject];
    const el = document.getElementById("hdr-inbox");
    if (!el || !p) return;
    const n = Number(summaryInbox[activeProject]) || 0;
    el.textContent = n ? tr("inbox.pill", { n }) : "";
    el.style.display = n ? "" : "none";
    const item = document.getElementById("menuInbox");
    item.dataset.project = p.name;
    item.textContent = `${tr("inbox.menu")}: ${tr(p.role?.kind === "specialist" ? "inbox.specialist" : "inbox.project")}`;
}

let open = null;   // { project, view } while the panel is up
const BTN = 'class="inj-clear-override" style="margin-inline-end:6px;padding:3px 10px;white-space:nowrap"';
const ROW = 'style="padding:10px 0;border-bottom:1px solid var(--border,#333)"';

function modal() {
    let bg = document.getElementById("inboxModal");
    if (!bg) {
        bg = document.createElement("div");
        bg.id = "inboxModal";
        bg.className = "inj-modal-bg";
        bg.dataset.action = "close-inbox";
        bg.innerHTML = `<div class="inj-modal" data-action="noop"><div class="inj-header"><span class="inj-title" id="inboxTitle"></span>
            <button type="button" class="inj-close" data-action="close-inbox">&times;</button></div><div class="inj-body" id="inboxBody" style="display:block"></div></div>`;
        document.body.append(bg);
    }
    return bg;
}

function outcomeText(o) {
    if (o.state === "fixed") return o.version ? tr("inbox.st.fixedIn", { v: o.version }) : tr("inbox.st.fixed");
    return tr(`inbox.st.${o.state}`);
}

function render() {
    if (!open) return;
    const { project, view } = open;
    document.getElementById("inboxTitle").textContent = `${tr("inbox.title")} — ${project}`;
    const role = data.projects[project]?.role;
    const reports = view.incoming.filter(m => m.kind === "report");
    const news = view.incoming.filter(m => m.kind === "fyi");
    const meta = (m, who) => `<div style="font-size:0.8em;color:var(--text2);margin-bottom:4px">${typeof m.num === "number" ? `<span dir="ltr">#${m.num}</span> · ` : ""}${esc(who)} · ${esc(String(m.at || "").slice(0, 10))}</div>`;
    const text = (m) => `<div dir="auto" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(m.text)}</div>${m.doc ? `<div style="font-size:0.8em;color:var(--text2)">📄 ${esc(m.doc)}</div>` : ""}`;
    const act = (m, action, as) => `<button ${BTN} data-action="${action}" data-num="${m.num}" data-as="${as || ""}">${tr(as ? `inbox.as.${as}` : "inbox.reject")}</button>`;
    const section = (key, rows) => rows.length ? `<h4 style="margin:14px 0 0">${tr(key)}</h4>${rows.join("")}` : "";
    document.getElementById("inboxBody").innerHTML =
        `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span style="flex:1">${role ? `<b>${tr("inbox.specialist")}</b>${role.desc ? ` — ${esc(role.desc)}` : ""}` : tr("inbox.isProject")}</span>
            <button ${BTN} data-action="set-role" data-kind="specialist">${tr(role ? "inbox.editDesc" : "inbox.makeSpecialist")}</button>${role ? `<button ${BTN} data-action="set-role" data-kind="project">${tr("inbox.makeProject")}</button>` : ""}</div>`
        + (view.incoming.length || view.outgoing.length ? "" : `<div class="inj-empty">${tr("inbox.empty")}</div>`)
        + section("inbox.waiting", reports.map(m => `<div ${ROW}>${meta(m, m.from)}${text(m)}<div style="margin-top:8px">${act(m, "inbox-accept", "bug")}${act(m, "inbox-accept", "todo")}${act(m, "inbox-accept", "security")}${act(m, "inbox-reject")}</div></div>`))
        + section("inbox.news", news.map(m => `<div ${ROW}>${meta(m, m.from)}${text(m)}</div>`))
        + section("inbox.sent", view.outgoing.map(m => `<div ${ROW}>${meta(m, m.to)}${text(m)}<div style="margin-top:4px;font-weight:600">${outcomeText(m.outcome)}${m.outcome.detail ? ` — <span dir="auto" style="font-weight:400">${esc(m.outcome.detail)}</span>` : ""}</div></div>`));
}

async function openInbox(project) {
    modal().classList.add("open");
    document.getElementById("inboxTitle").textContent = tr("inbox.title");
    const body = document.getElementById("inboxBody");
    body.innerHTML = `<div class="inj-empty">${tr("misc.loading")}</div>`;
    try {
        const r = await fetch(`${API}/api/inbox?project=${encodeURIComponent(project)}`);
        if (!r.ok) throw new Error(await httpErrorText(r));
        open = { project, view: await r.json() };
        render();
    } catch (e) { body.innerHTML = `<div class="inj-empty">${esc(String(e?.message || e))}</div>`; }
}

// The token header matters for the role route: it sits under /api/project/, which
// token.ts protects when DEVLOG_REQUIRE_TOKEN=1.
async function send(path, body) {
    const project = open.project;
    try {
        const r = await fetch(`${API}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(await destructiveHeaders()) }, body: JSON.stringify(body) });
        if (!r.ok) { await uiAlert(await httpErrorText(r)); return; }
    } catch (e) { await uiAlert(String(e?.message || e)); return; }
    await refreshActiveView();
    await openInbox(project);
}
const answer = (num, body) => send(`/api/inbox/${encodeURIComponent(open.project)}/${num}`, body);

export const INBOX_ACTIONS = {
    "open-inbox": (el, e) => { e.stopPropagation(); return openInbox(el.dataset.project); },
    "close-inbox": () => { open = null; modal().classList.remove("open"); },
    "inbox-accept": (el) => answer(el.dataset.num, { action: "accept", as: el.dataset.as }),
    "inbox-reject": async (el) => {
        const reason = await uiPrompt(tr("inbox.whyReject"), "", { title: tr("inbox.reject") });
        if (reason) await answer(el.dataset.num, { action: "reject", reason });
    },
    "set-role": async (el) => {
        const kind = el.dataset.kind;
        const desc = kind === "specialist" ? await uiPrompt(tr("inbox.whatJob"), data.projects[open.project]?.role?.desc || "", { title: tr("inbox.specialist") }) : "";
        if (desc !== null) await send(`/api/project/${encodeURIComponent(open.project)}/role`, { kind, desc });
    },
};
