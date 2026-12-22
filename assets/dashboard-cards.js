// The project view's eight cards: which one sits in which place, and which are
// hidden. The places never change; ⚙ → "Arrange cards" swaps two cards or hides
// one, and its neighbour takes the room. One arrangement for every project, kept
// in this browser. Display only: a hidden card's data is still recorded.
//
// Arranging happens on a cover laid over each place, never inside a card: the
// cards' own markup is rewritten by every live update.

import { t as tr, uiDir } from "./dashboard-i18n.js";

const CARDS = {
    cardTree: "card.files", cardDocs: "card.docs", eventsCard: "card.events", cardSecurity: "card.security",
    cardTodos: "card.todos", cardTags: "card.tags", cardActivePlan: "card.plans", cardChanges: "card.changes",
};
const IDS = Object.keys(CARDS);
const KEY = "devlog.cards";
const $ = (id) => document.getElementById(id);

/** Whatever was stored, as a usable arrangement: every card exactly once (one
 *  added by a later version goes last), and never all of them hidden. */
export function normalize(raw) {
    const known = (list) => [...new Set(Array.isArray(list) ? list : [])].filter(id => IDS.includes(id));
    const order = known(raw?.order);
    const hidden = known(raw?.hidden);
    return { order: [...order, ...IDS.filter(id => !order.includes(id))], hidden: hidden.length < IDS.length ? hidden : [] };
}

export function swapped(st, a, b) {
    return { ...st, order: st.order.map(id => (id === a ? b : id === b ? a : id)) };
}

let state = null;     // read once per page
let editing = false;
let picked = null;    // first of two clicks
let dragged = null;

function current() {
    if (!state) {
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(KEY)); } catch { /* unreadable: the original order */ }
        state = normalize(raw);
    }
    return state;
}

function change(next) {
    state = next;
    picked = null;
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode: lasts until reload */ }
    apply();
}

/** Build the empty layout, then put every card in its place. */
export function mountCards(panel) {
    const dir = uiDir();
    const slot = '<div class="card-slot"></div>';
    const col = (inner, wide = "") => `<div class="card-col${wide}">${inner}</div>`;
    panel.innerHTML = `<div id="cardsRoot"><div id="cardsBar"></div><div class="card-row" style="direction:ltr">
        ${col(slot)}${col(slot + slot)}${col(slot + slot)}${col(`${slot}<div class="card-row">${slot}${slot}</div>`, " wide")}</div></div>`;
    for (const [i, el] of panel.querySelectorAll(".card-slot").entries()) {
        el.innerHTML = `<div id="${IDS[i]}" class="card-box" style="direction:${IDS[i] === "eventsCard" || IDS[i] === "cardTree" ? "ltr" : dir}"></div>`;
    }
    const root = $("cardsRoot");
    const over = (e) => e.target.closest?.(".card-cover")?.dataset.card;
    const mark = (id) => { for (const c of root.querySelectorAll(".card-cover")) c.classList.toggle("on", c.dataset.card === id); };
    root.addEventListener("dragstart", (e) => {
        dragged = over(e) || null;
        if (dragged) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragged); }
    });
    root.addEventListener("dragover", (e) => { if (dragged) { e.preventDefault(); const id = over(e); mark(id === dragged ? "" : id); } });
    root.addEventListener("drop", (e) => { if (dragged) { e.preventDefault(); const id = over(e); if (id && id !== dragged) change(swapped(current(), dragged, id)); } });
    root.addEventListener("dragend", () => { dragged = null; mark(picked); });
    root.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.classList.contains("card-cover")) e.target.click(); });
    apply();
}

function apply() {
    const root = $("cardsRoot");
    if (!root) return;
    const { order, hidden } = current();
    const cards = Object.fromEntries(IDS.map(id => [id, $(id)]));
    const last = hidden.length === IDS.length - 1;   // the only one left cannot be hidden
    for (const [i, slot] of root.querySelectorAll(".card-slot").entries()) {
        const id = order[i];
        slot.querySelector(".card-cover")?.remove();
        // Moving a node resets its scroll, so touch only what really changed place.
        if (cards[id].parentElement !== slot) slot.append(cards[id]);
        slot.hidden = hidden.includes(id);
        if (editing && !slot.hidden) {
            slot.insertAdjacentHTML("beforeend", `<div class="card-cover${picked === id ? " on" : ""}" draggable="true" tabindex="0" role="button" dir="auto" data-action="card-pick" data-card="${id}">
                <b>${tr(CARDS[id])}</b>${last ? "" : `<button type="button" data-action="card-hide" data-card="${id}">${tr("cards.hide")}</button>`}</div>`);
        }
    }
    // Inner first: a column is empty once its nested row is.
    for (const box of [...root.querySelectorAll(".card-row .card-row, .card-col")].sort((a, b) => (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))) {
        box.hidden = [...box.querySelectorAll(".card-slot")].every(s => s.hidden);
    }
    const bar = $("cardsBar");
    bar.hidden = !editing;
    bar.dir = uiDir();
    bar.innerHTML = !editing ? "" : `<span style="flex:1">${tr("cards.how")}</span>
        ${hidden.map(id => `<button type="button" data-action="card-show" data-card="${id}">+ ${tr(CARDS[id])}</button>`).join("")}
        <button type="button" data-action="cards-reset">${tr("cards.reset")}</button><button type="button" class="done" data-action="cards-done">${tr("cards.done")}</button>`;
}

const arrange = (on) => { editing = on; picked = null; apply(); };

/** A number above that points at a hidden card shows where to bring it back. */
export function revealHidden(id) {
    if (!current().hidden.includes(id)) return false;
    arrange(true);
    return true;
}

export const CARDS_ACTIONS = {
    "arrange-cards": () => arrange(true),
    "cards-done": () => arrange(false),
    "cards-reset": () => change(normalize(null)),
    "card-hide": (el, e) => { e.stopPropagation(); change({ ...current(), hidden: [...current().hidden, el.dataset.card] }); },
    "card-show": (el) => change({ ...current(), hidden: current().hidden.filter(id => id !== el.dataset.card) }),
    "card-pick": (el) => {
        const id = el.dataset.card;
        if (picked && picked !== id) { change(swapped(current(), picked, id)); return; }
        picked = picked ? null : id;
        apply();
    },
};
