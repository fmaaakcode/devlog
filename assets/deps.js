// The deps explainer page (#663): every manifest library annotated with its
// recorded purpose line (-(lib) name — purpose), the registry's official
// one-liner, and its vuln/outdated status — all from GET /api/deps. Standalone
// on purpose: no dashboard-core import, so the page carries zero dashboard
// state and stays a plain read-only viewer. UI strings come from the shared
// dictionary (#708); esc() from the stateless dom-safe.js (audit C2) — the
// no-dashboard-state rule holds.
import { t as tr, applyI18n } from "./dashboard-i18n.js";
import { esc } from "./dom-safe.js";

// Registry page per ecosystem — navigation links only (CSP connect-src stays 'self').
const REGISTRY_URL = {
  npm: (n) => `https://www.npmjs.com/package/${encodeURIComponent(n)}`,
  "crates.io": (n) => `https://crates.io/crates/${encodeURIComponent(n)}`,
  pypi: (n) => `https://pypi.org/project/${encodeURIComponent(n)}/`,
  go: (n) => `https://pkg.go.dev/${n.split("/").map(encodeURIComponent).join("/")}`,
  packagist: (n) => `https://packagist.org/packages/${n.split("/").map(encodeURIComponent).join("/")}`,
  github: (n) => `https://github.com/${n.split("/").map(encodeURIComponent).join("/")}`,
};

const sevColor = { critical: "#ff1744", high: "#ff5252", moderate: "#ff9800", low: "#ffd93d" };

function card(l) {
  const url = REGISTRY_URL[l.eco]?.(l.name);
  const name = url
    ? `<a href="${esc(url)}" target="_blank" rel="noopener" title="${tr("lib.openPage")}">${esc(l.name)}</a>`
    : esc(l.name);
  // Every interpolation below passes esc(); numbers are coerced explicitly so a
  // malformed payload can't smuggle markup through a "number" field. Colors come
  // from the fixed sevColor map only — the raw severity string never reaches HTML.
  const vuln = l.vulns
    ? `<span class="badge vuln" style="color:${sevColor[(l.severity || "").toLowerCase()] || "var(--pink)"}">⚠ ${tr("lib.vulnCount", { n: Number(l.vulns) || 0 })}</span>`
    : "";
  const outdated = l.isLatest === false && l.latestVersion
    ? `<span class="latest" title="${tr("depsPage.latestTitle")}">&#8635; ${esc(l.latestVersion)}</span>`
    : "";
  const purpose = l.purpose
    ? `<div class="purpose">${esc(l.purpose)}</div>`
    : `<div class="purpose missing">${tr("depsPage.noPurpose")}</div>`;
  const desc = l.description ? `<div class="desc">${esc(l.description)}</div>` : "";
  const cls = l.vulns ? "card danger" : (l.isLatest === false ? "card stale" : "card");
  return `<div class="${cls}" data-search="${esc(`${l.name} ${l.purpose || ""} ${l.description || ""}`.toLowerCase())}">
    <div class="row1">
      ${outdated}${vuln}${l.dev ? '<span class="badge">dev</span>' : ""}
      <span class="ver">${esc(l.version)}</span>
      <span class="name">${name}</span>
    </div>
    ${purpose}${desc}
  </div>`;
}

async function load() {
  applyI18n();
  const project = new URLSearchParams(location.search).get("project") || "";
  const status = document.getElementById("status");
  const list = document.getElementById("list");
  document.getElementById("projName").textContent = project;
  document.title = tr("depsPage.title", { project });
  if (!project) { status.textContent = tr("depsPage.noProject"); return; }
  let payload;
  try {
    const r = await fetch(`/api/deps?project=${encodeURIComponent(project)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    payload = await r.json();
  } catch (e) {
    status.textContent = tr("depsPage.loadFail", { msg: e.message });
    return;
  }
  if (!payload.project) { status.textContent = tr("depsPage.unknownProject"); return; }
  if (!payload.libraries.length && !(Array.isArray(payload.forced) && payload.forced.length) && !(Array.isArray(payload.orphans) && payload.orphans.length)) { status.textContent = tr("depsPage.noLibs"); return; }

  const cov = document.getElementById("coverage");
  const total = Number(payload.total) || 0;
  const withPurpose = Number(payload.withPurpose) || 0;
  cov.innerHTML = withPurpose === total
    ? tr("depsPage.coverageFull", { n: total })
    : tr("depsPage.coverageMissing", { missing: total - withPurpose, total });

  // Purposes recorded for names outside the manifest (#1115): shown as their
  // own rows so a typo or a CDN library is visible instead of vanishing.
  const orphans = Array.isArray(payload.orphans) ? payload.orphans : [];
  const orphanCards = orphans.map(o => `<div class="card orphan" data-search="${esc(`${o.name} ${o.purpose || ""}`.toLowerCase())}">
    <div class="row1"><span class="badge">${tr("depsPage.orphanBadge")}</span><span class="name">${esc(o.name)}</span></div>
    <div class="purpose">${esc(o.purpose || "")}</div>
  </div>`);
  const orphanHead = orphans.length ? `<h2 class="orphans-head">${tr("depsPage.orphansHead", { n: orphans.length })}</h2>` : "";
  // Indirect libraries the manifest forces a version on (overrides) — real
  // manifest entries, not orphans, but not direct dependencies either.
  const forced = Array.isArray(payload.forced) ? payload.forced : [];
  const forcedHead = forced.length ? `<h2 class="orphans-head">${tr("depsPage.forcedHead", { n: forced.length })}</h2>` : "";
  list.innerHTML = payload.libraries.map(card).join("") + forcedHead + forced.map(card).join("") + orphanHead + orphanCards.join("");
  status.hidden = true;
  list.hidden = false;

  const search = document.getElementById("search");
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    // Section titles sit between the cards and carry no text to match: a title
    // shows while a card under it does (#1529).
    let title = null;
    for (const el of list.children) {
      if (el.dataset.search === undefined) { title = el; el.hidden = q !== ""; continue; }
      el.hidden = q !== "" && !el.dataset.search.includes(q);
      if (title && !el.hidden) title.hidden = false;
    }
  });
}

load();
