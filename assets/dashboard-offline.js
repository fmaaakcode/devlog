// Says so when the server is gone (#1588). The page used to keep its last numbers at
// full strength, «0 bugs» included, with nothing to tell they had stopped updating.
// A short drop (a restart) stays silent; whatever was missed is fetched on return.

import { localStamp } from "./dashboard-core.js";
import { setCachedTree, setFullRenderNeeded } from "./dashboard-state.js";
import { refreshActiveView } from "./dashboard-data.js";
import { t as tr } from "./dashboard-i18n.js";

const GRACE_MS = 3000;
let timer = null;
let lostAt = 0;         // 0 = connected
let everOpen = false;

function showBar(retry) {
    if (document.getElementById("offlineBar")) return;
    const bar = document.createElement("div");
    bar.id = "offlineBar";
    bar.setAttribute("role", "status");
    const msg = document.createElement("span");
    // Isolated left-to-right: Arabic text around it reversed the date.
    msg.textContent = everOpen ? tr("offline.lost", { time: `\u2066${localStamp(lostAt)}\u2069` }) : tr("offline.never");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "confirm-btn";
    btn.textContent = tr("offline.retry");
    btn.onclick = retry;
    bar.append(msg, btn);
    document.body.append(bar);
    document.body.classList.add("is-offline");
}

export function connectionLost(retry) {
    if (!lostAt) lostAt = Date.now();
    timer ??= setTimeout(() => showBar(retry), GRACE_MS);
}

export function connectionBack() {
    const missed = lostAt > 0;
    const bar = document.getElementById("offlineBar");
    clearTimeout(timer);
    timer = null;
    lostAt = 0;
    everOpen = true;
    bar?.remove();
    document.body.classList.remove("is-offline");
    if (!missed) return;
    // Files may have changed unseen too, so a real outage redraws the tree as well.
    if (bar) { setFullRenderNeeded(true); setCachedTree(null); }
    refreshActiveView();
}
