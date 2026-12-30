// The slot in front of a project's name (language abbreviation, or «specialist»),
// the new-mail signal, the bar's «mail» button, and the panel behind them: every message
// that passed through this project, both ways, and the folder's role.
// Dashboard face of src/inbox.ts + src/project-role.ts. Reading here never marks
// anything as read: that belongs to the session (`-(ask:inbox)`).
// Styles are inline: dashboard.css sits on its size cap.

import { API, esc, langColors, destructiveHeaders, httpErrorText, localStamp, uiAlert, uiConfirm, uiPrompt } from "./dashboard-core.js";
import { refreshActiveView, summaryInbox, summaryMail, summaryNewsAt } from "./dashboard-data.js";
import { renderSidebar } from "./dashboard-project.js";
import { data, activeProject } from "./dashboard-state.js";
import { t as tr, uiDir } from "./dashboard-i18n.js";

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

// When the user last opened each project's list. Kept in the browser on purpose:
// marking a message read on the server belongs to the session that must read it.
const seenKey = (name) => `devlog.mailSeen.${name}`;
const lastSeen = (name) => { try { return localStorage.getItem(seenKey(name)) || ""; } catch { return ""; } };
const markSeen = (name) => { try { localStorage.setItem(seenKey(name), new Date().toISOString()); } catch { /* private mode: the dot just stays */ } };

/** How many messages wait in this project since the user last opened its list; 0
 *  = the bracket beside its name stays as it is. The name keeps its full width. */
export function newMail(name) {
    const m = summaryMail[name];
    return m?.at && m.at > lastSeen(name) ? Number(m.n) || 0 : 0;
}

/** The bar's «mail» button, speaking its neighbours' language: a gold dot and a
 *  number while a report waits for an answer, a grey dot for unread news, neither
 *  otherwise. The menu entry says what kind of folder this is. */
export function patchInboxButton() {
    const p = data.projects[activeProject];
    const el = document.getElementById("hdr-inbox");
    if (!el || !p) return;
    const n = Number(summaryInbox[activeProject]) || 0;
    const news = (summaryNewsAt[activeProject] || "") > lastSeen(activeProject);
    el.classList.toggle("has-mail", newMail(activeProject) > 0);
    const dot = document.getElementById("hdr-inbox-dot");
    dot.style.display = n || news ? "" : "none";
    dot.style.background = n ? "var(--gold)" : "var(--text2)";
    document.getElementById("hdr-inbox-count").textContent = n || "";
    el.title = tr(n ? "inbox.pillTitle" : news ? "inbox.newsTitle" : "inbox.btnTitle");
    const item = document.getElementById("menuInbox");
    item.dataset.project = p.name;
    item.textContent = `${tr("inbox.menu")}: ${tr(p.role?.kind === "specialist" ? "inbox.specialist" : "inbox.project")}`;
}

let open = null;   // { project, view } while the panel is up
const BTN = 'class="inj-clear-override" style="margin-inline-end:6px;padding:3px 10px;white-space:nowrap"';

function modal() {
    let bg = document.getElementById("inboxModal");
    if (!bg) {
        bg = document.createElement("div");
        bg.id = "inboxModal";
        bg.className = "inj-modal-bg";
        bg.dataset.action = "close-inbox";
        bg.innerHTML = `<div class="inj-modal" data-action="noop" style="width:min(900px,94vw);max-width:none"><div class="inj-header"><span class="inj-title" id="inboxTitle"></span>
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
    const act = (m, action, as) => `<button ${BTN} data-action="${action}" data-num="${m.num}" data-as="${as || ""}">${tr(as ? `inbox.as.${as}` : "inbox.reject")}</button>`;
    // The sender comes first and the arrow follows the reading direction. <bdi>: two
    // Latin names in an Arabic line would otherwise swap and reverse the arrow.
    const who = (name) => `<bdi><b>${esc(name)}</b></bdi>${data.projects[name]?.role?.kind === "specialist" ? ` <span style="font-size:0.7em;border:1px solid var(--gold);color:var(--gold);border-radius:4px;padding:0 4px">${tr("inbox.specialist")}</span>` : ""}`;
    const arrow = uiDir() === "rtl" ? "←" : "→";
    const status = (m) => {
        const s = m.outcome?.state;
        if (!s) return [tr(m.kind === "direct" ? "inbox.st.direct" : "inbox.st.news"), "--text2"];
        if (s === "pending") return [tr(m.incoming ? "inbox.st.yours" : "inbox.st.pending"), "--gold"];
        return [`${outcomeText(m.outcome)}${s === "accepted" ? ` <span dir="ltr">#${m.num}</span>` : ""}`, s === "accepted" || s === "fixed" ? "--emerald" : "--text2"];
    };
    const row = (m) => {
        const [label, color] = status(m);
        const yours = m.incoming && m.outcome?.state === "pending";
        // Native <details>: one click opens the text, and it works from the keyboard.
        return `<details data-id="${esc(m.id)}" ${yours || opened.has(m.id) ? "open" : ""} style="border-bottom:1px solid var(--border)">
            <summary style="display:grid;grid-template-columns:auto 4em 1fr auto auto;gap:12px;align-items:center;padding:10px 0;cursor:pointer;list-style:none">
                <span style="white-space:nowrap">${who(m.from)} <span style="color:var(--text2)">${arrow}</span> ${who(m.to)}</span>
                <span style="font-size:0.85em;color:var(${m.kind === "report" ? "--gold" : "--text2"})">${tr(`inbox.${m.kind}`)}</span>
                <span dir="auto" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text2);min-width:0">${esc(m.text)}</span>
                <span style="font-size:0.85em;font-weight:600;white-space:nowrap;color:var(${color})">${label}</span>
                <span dir="ltr" style="font-size:0.8em;color:var(--text2);white-space:nowrap">${esc(localStamp(m.at).slice(5))}</span>
            </summary>
            <div style="padding:0 0 12px"><div dir="auto" style="white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7">${esc(m.text)}</div>
                ${m.doc ? `<div style="font-size:0.85em;color:var(--text2)">📄 ${esc(m.doc)}</div>` : ""}
                ${m.outcome?.detail ? `<div style="margin-top:6px"><b>${outcomeText(m.outcome)}:</b> <span dir="auto">${esc(m.outcome.detail)}</span></div>` : ""}
                ${yours ? `<div style="margin-top:8px">${act(m, "inbox-accept", "bug")}${act(m, "inbox-accept", "todo")}${act(m, "inbox-accept", "security")}${act(m, "inbox-reject")}</div>` : ""}</div>
        </details>`;
    };
    // What the user expanded stays expanded when an answer redraws the list.
    const body = document.getElementById("inboxBody");
    const opened = new Set([...body.querySelectorAll("details[open]")].map(d => d.dataset.id));
    body.innerHTML = (view.mail.length ? view.mail.map(row).join("") : `<div class="inj-empty">${tr("inbox.empty")}</div>`)
        + `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:16px;color:var(--text2)"><span style="flex:1">${role ? `<b>${tr("inbox.specialist")}</b>${role.desc ? ` — ${esc(role.desc)}` : ""}` : tr("inbox.isProject")}</span>
            <button ${BTN} data-action="set-role" data-kind="specialist">${tr(role ? "inbox.editDesc" : "inbox.makeSpecialist")}</button>${role ? `<button ${BTN} data-action="set-role" data-kind="project">${tr("inbox.makeProject")}</button>` : ""}</div>`;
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
        markSeen(project);
        patchInboxButton();
        renderSidebar();
    } catch (e) { body.innerHTML = `<div class="inj-empty">${esc(String(e?.message || e))}</div>`; }
}

// The token header matters for the role route: it sits under /api/project/, which
// token.ts protects when DEVLOG_REQUIRE_TOKEN=1.
async function send(project, path, body) {
    try {
        const r = await fetch(`${API}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(await destructiveHeaders()) }, body: JSON.stringify(body) });
        if (!r.ok) { await uiAlert(await httpErrorText(r)); return; }
    } catch (e) { await uiAlert(String(e?.message || e)); return; }
    await refreshActiveView();
    if (open) await openInbox(project);   // the role can also change from the list's menu, with no panel up
}
const answer = (num, body) => send(open.project, `/api/inbox/${encodeURIComponent(open.project)}/${num}`, body);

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
        const project = el.dataset.project || open.project;
        const old = data.projects[project]?.role?.desc || "";
        const title = `${tr(kind === "specialist" ? "pm.specialist" : "pm.project")} — ${project}`;
        // Going back to an ordinary project erases the line the user wrote: ask first.
        if (kind === "project" && old && !(await uiConfirm(tr("pm.wipe", { desc: old }), { title, okText: tr("inbox.makeProject"), danger: false }))) return;
        const desc = kind === "specialist" ? await uiPrompt(tr("inbox.whatJob"), old, { title }) : "";
        if (desc !== null) await send(project, `/api/project/${encodeURIComponent(project)}/role`, { kind, desc });
    },
};
