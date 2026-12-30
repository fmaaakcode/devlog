// Doc templates: render markdown content into a standalone HTML page that
// follows the dl-* convention from DEVLOG_HTML_SPEC v1.0. Same theme as
// release pages so the host site can apply one stylesheet for both.

import { renderMarkdown, escapeHtml } from "./md-render";
import { currentLang } from "./i18n";
import { DL_THEME_ROOT } from "./dl-theme";
import { clipUnits } from "./text-clip";

const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);

export const SPEC_VERSION = "1.0";
// UTF-8 bytes. It used to be 50,000 compared against the CHARACTER count, so an
// Arabic document passed at twice that; 150,000 (3 bytes per unit, the worst case)
// keeps every document that was ever accepted editable.
export const MAX_DOC_BYTES = 150_000;

export type DocType = "report" | "analysis" | "plan" | "comparison" | "readme";
export const DOC_TYPES: readonly DocType[] = ["report", "analysis", "plan", "comparison", "readme"] as const;

const TYPE_LABEL: Record<DocType, [en: string, ar: string]> = {
  report: ["Report", "تقرير"],
  analysis: ["Analysis", "تحليل"],
  plan: ["Plan", "خطة"],
  comparison: ["Comparison", "مقارنة"],
  readme: ["Guide", "دليل"],
};

function fmtDate(iso: string): string {
  if (Number.isNaN(Date.parse(iso))) return "—";
  try {
    return new Date(iso).toLocaleString(currentLang() === "ar" ? "ar" : "en", { year: "numeric", month: "long", day: "numeric" });
  } catch { return iso; }
}

function docCss(): string {
  // Logical (inline-start/end) properties so one sheet serves both directions
  // (#895) — the page dir comes from renderDocHtml's <html> attributes.
  return `
  ${DL_THEME_ROOT}
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Tahoma,Arial,sans-serif; line-height:1.7; }
  #dl-root { max-width:880px; margin:0 auto; padding:40px 24px 80px; }

  .dl-doc-header { border-bottom:1px solid var(--border); padding-bottom:18px; margin-bottom:28px; }
  .dl-doc-type { display:inline-block; color:var(--c-update); font-family:"Cascadia Code",Consolas,monospace; font-size:0.75em; padding:2px 10px; border:1px solid var(--c-update); border-radius:6px; margin-bottom:8px; }
  .dl-doc-title { margin:0 0 6px; font-size:1.7em; }
  .dl-doc-meta { color:var(--text2); font-size:0.85em; }

  .dl-doc-body { font-size:0.96em; }
  .dl-doc-body > * { margin-top:0; margin-bottom:14px; }
  .dl-doc-body > h1,.dl-doc-body > h2,.dl-doc-body > h3,
  .dl-doc-body > h4,.dl-doc-body > h5,.dl-doc-body > h6 { margin-top:28px; }

  .dl-h1 { font-size:1.5em; padding-inline-start:10px; border-inline-start:3px solid var(--c-update); }
  .dl-h2 { font-size:1.25em; padding-inline-start:10px; border-inline-start:3px solid var(--c-decision); }
  .dl-h3 { font-size:1.08em; color:var(--text2); }
  .dl-h4,.dl-h5,.dl-h6 { font-size:0.95em; color:var(--text2); }

  .dl-list { padding-inline-start:22px; }
  .dl-list li { margin-bottom:5px; }
  .dl-task-list { list-style:none; padding-inline-start:8px; }
  .dl-task { display:flex; align-items:flex-start; gap:8px; padding:4px 8px; border-inline-start:2px solid var(--border); margin-bottom:4px; border-radius:4px; }
  .dl-task[data-checked="true"] { border-inline-start-color:var(--c-built); }
  .dl-task[data-checked="true"] span { color:var(--text2); text-decoration:line-through; }
  .dl-task input[type="checkbox"] { margin-top:5px; accent-color:var(--c-built); }

  .dl-code-inline { background:var(--bg3); padding:1px 6px; border-radius:4px; font-family:"Cascadia Code",Consolas,monospace; font-size:0.88em; color:var(--c-update); }
  .dl-code { background:var(--bg3); border:1px solid var(--border); border-radius:8px; padding:14px 16px; overflow-x:auto; font-size:0.85em; line-height:1.55; direction:ltr; text-align:left; }
  .dl-code code { font-family:"Cascadia Code",Consolas,monospace; color:var(--text); }

  .dl-table { border-collapse:collapse; width:100%; font-size:0.9em; }
  .dl-table th,.dl-table td { border:1px solid var(--border); padding:8px 12px; text-align:start; }
  .dl-table thead th { background:var(--bg3); color:var(--text); font-weight:600; }
  .dl-table tbody tr:nth-child(odd) td { background:var(--bg3); }

  .dl-callout { border-inline-start:3px solid var(--text2); background:var(--bg3); padding:10px 14px; border-radius:6px; }
  .dl-callout p { margin:0; }
  .dl-callout-note      { border-inline-start-color:var(--c-decision); }
  .dl-callout-info      { border-inline-start-color:var(--c-decision); }
  .dl-callout-tip       { border-inline-start-color:var(--c-built); }
  .dl-callout-warning   { border-inline-start-color:var(--c-security); }
  .dl-callout-important { border-inline-start-color:var(--c-update); }

  .dl-hr { border:0; border-top:1px solid var(--border); margin:24px 0; }

  a { color:var(--c-update); }
  a:hover { color:var(--c-built); }

  footer { color:var(--text2); font-size:0.75em; text-align:center; margin-top:40px; padding-top:18px; border-top:1px solid var(--border); }
  footer code { font-family:"Cascadia Code",Consolas,monospace; color:var(--c-built); }
  `.trim();
}

interface DocMeta {
  type: DocType;
  name: string;
  project: string;
  createdAt: string;
  updatedAt: string;
}

export function renderDocHtml(meta: DocMeta, markdownBody: string): string {
  const body = renderMarkdown(markdownBody);
  const typeLabel = L(...TYPE_LABEL[meta.type]);
  const ar = currentLang() === "ar";
  return `<!DOCTYPE html>
<html lang="${ar ? "ar" : "en"}" dir="${ar ? "rtl" : "ltr"}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(meta.project)} · ${escapeHtml(meta.name)}</title>
<style>${docCss()}</style>
</head>
<body>
<main id="dl-root" class="dl-doc dl-doc-${meta.type}" data-spec-version="${SPEC_VERSION}" data-doc-type="${meta.type}">

  <header class="dl-doc-header">
    <span class="dl-doc-type">${escapeHtml(typeLabel)}</span>
    <h1 class="dl-doc-title">${escapeHtml(meta.name)}</h1>
    <div class="dl-doc-meta">
      <span><b>${L("Project", "المشروع")}:</b> ${escapeHtml(meta.project)}</span>
      &middot;
      <time datetime="${escapeHtml(meta.createdAt)}">${escapeHtml(fmtDate(meta.createdAt))}</time>
      ${meta.updatedAt !== meta.createdAt ? `&middot; <span>${L("updated", "محدّث")} ${escapeHtml(fmtDate(meta.updatedAt))}</span>` : ""}
    </div>
  </header>

  <div class="dl-doc-body">
${body}
  </div>

  <footer>
    ${L("Generated by", "تم التوليد بواسطة")} <code>DevLog</code> · <code>doc:${meta.type}</code>
  </footer>

</main>
</body>
</html>`;
}

// Windows device names: a file called `con.md`/`nul.md` (any extension) is the
// DEVICE on Win32, so the write "succeeds" into nowhere and the doc is reported
// stored (#1203 / F-9.281). Reserved on every platform so a repo shared across
// OSes never carries a name one of them cannot check out.
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

// Slug generation: lowercase, alphanumeric + hyphens, max 80 UTF-16 units.
export function docSlug(name: string): string {
  const folded = name.trim().toLowerCase()
    .replace(/[^\p{L}\p{N}-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  // clipUnits, not slice: the 80-unit cut used to split an astral character,
  // writing `<slug>�.md` to disk while index.json kept the lone surrogate
  // (F-2.53). Trailing hyphens can reappear after the cut, so strip again.
  const slug = clipUnits(folded, 80).replace(/-+$/, "") || "doc";
  return WINDOWS_RESERVED_RE.test(slug) ? `${slug}-doc` : slug;
}
