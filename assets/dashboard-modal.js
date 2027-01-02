// Keyboard behaviour shared by every dialog on the dashboard (#1590): focus moves in
// when one opens and back when it closes, Tab stays inside, Escape closes the top one,
// and a screen reader is told it is a dialog. The dialogs are built in many files and
// opened in two ways (added to <body>, or given the class «open»), so this watches the
// page instead of asking each opener to remember a call.

const SHELLS = ".inj-modal-bg.open, #sessionsModal, #modelStatsModal, #fileStoryOverlay, #diffOverlay";
const CLOSERS = '.inj-close, #fsClose, #diffClose, button[data-action^="close-"]';
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, summary, [tabindex="0"]';

const stack = [];         // open dialogs, oldest first: { el, opener }
let lastOutside = null;   // what had the focus before the newest dialog took it

// checkVisibility: what a closed <details> holds still has boxes, but no focus (#1594).
const visible = (el) => !!el?.isConnected && el.getClientRects().length > 0 && el.checkVisibility();

function describe(el) {
    const box = el.firstElementChild;
    if (!box || box.getAttribute("role") === "dialog") return;
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.tabIndex = -1;
    const title = box.querySelector(".inj-title, h3, [data-dialog-title]")?.textContent.trim();
    if (title) box.setAttribute("aria-label", title);
}

function giveBack(opener) {
    if (document.activeElement !== document.body && visible(document.activeElement)) return;
    // A menu row is hidden by now: its menu's own button stands in for it.
    const menu = opener?.closest?.(".tb-menu");
    const target = visible(opener) ? opener : menu && document.querySelector(`[data-menu="${menu.id}"]`);
    target?.focus({ preventScroll: true });
}

function sync() {
    const open = [...document.querySelectorAll(SHELLS)];
    let closed = null;
    for (let i = stack.length - 1; i >= 0; i--) {
        if (!open.includes(stack[i].el)) closed = stack.splice(i, 1)[0];
    }
    for (const el of open) {
        describe(el);
        if (!stack.some(d => d.el === el)) stack.push({ el, opener: lastOutside });
    }
    const top = stack.at(-1)?.el;
    if (closed && (!top || top.contains(closed.opener))) giveBack(closed.opener);
    // Only a lost focus is moved: a dialog that focused its own field keeps it there.
    if (top && !top.contains(document.activeElement)) top.firstElementChild?.focus({ preventScroll: true });
}

document.addEventListener("focusin", (e) => {
    const fresh = [...document.querySelectorAll(SHELLS)].find(el => !stack.some(d => d.el === el));
    if (!fresh?.contains(e.target)) lastOutside = e.target;
});

// Capture phase: the confirm dialog closes itself on Escape, and must still be here
// when we look, or one press would close it and the dialog under it.
document.addEventListener("keydown", (e) => {
    const top = stack.at(-1)?.el;
    if (!top || e.isComposing) return;
    if (e.key === "Escape") {
        if (top.id !== "confirmModal") top.querySelector(CLOSERS)?.click();
        return;
    }
    if (e.key !== "Tab") return;
    const stops = [...top.querySelectorAll(FOCUSABLE)].filter(visible);
    if (!stops.length) { e.preventDefault(); return; }
    const at = stops.indexOf(document.activeElement);
    const edge = e.shiftKey ? at <= 0 : at === stops.length - 1;
    if (!edge) return;
    e.preventDefault();
    stops.at(e.shiftKey ? -1 : 0).focus();
}, true);

new MutationObserver(sync).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
