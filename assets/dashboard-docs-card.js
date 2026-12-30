        // The «الذاكرة والتوثيق» card — memory files (Claude's per-project
        // memory, scan-time) + the stored docs (.devlog/docs, live /api/docs).
        // Extracted from dashboard-tree-ws.js when the docs section absorbed
        // the retired «دراسات» header chip (anti-bloat ratchet).
        import { data, activeProject } from "./dashboard-state.js";
        import { API, esc } from "./dashboard-core.js";
        import { t as tr } from "./dashboard-i18n.js";

        const MEM_TYPES = new Set(['user', 'feedback', 'project', 'reference']);
        const typeLabel = (type) => MEM_TYPES.has(type) ? tr(`mem.${type}`) : type;
        const typeColors = { user: 'var(--blue)', feedback: 'var(--gold)', project: 'var(--emerald)', reference: '#bb86fc' };

        // Doc-type vocabulary of the docs section (inherited from the retired
        // studies header chip when it folded into this card). A study is a
        // doc:report whose name carries the study-/دراسة- watermark prefix.
        const DOC_TYPES = new Set(['report', 'analysis', 'plan', 'comparison', 'readme']);
        const isStudyDoc = (name) => /^\s*(study|دراسة)([\s\-_:.]|$)/i.test(name || '');
        // Fixed-set lookup only: a hand-edited index.json with type
        // "constructor" must fall through to esc(), never a prototype hit.
        const docTypeLabel = (name, type) => isStudyDoc(name) ? tr("doc.study")
            : DOC_TYPES.has(type) ? tr(`doc.${type}`) : String(type || '');

        // The docs section renders from /api/docs (live index), NOT from the
        // scanner's docFiles — writeDoc emits no frontmatter so readMdFiles
        // always skipped the docs dir and that path stayed permanently empty.
        // refreshDocsCard mirrors the fetched list into project.docFiles so the
        // shared hover-popover lookup (dashboard-core, kind "docs" → docFiles by
        // row index) keeps working with rows in fetch order (newest first).
        let docsAsk = 0;
        export async function refreshDocsCard(projectName) {
            if (!data.projects[projectName]) return;
            const ask = ++docsAsk;
            try {
                const r = await fetch(`${API}/api/docs?project=${encodeURIComponent(projectName)}`);
                // A JSON error body has no `docs` — it used to wipe the card to
                // «لا توجد ملفات» (F-7.26); keep the last good list instead.
                if (!r.ok) return;
                const { docs = [] } = await r.json();
                // A slower, older answer must not land on a newer one, and the
                // project object may have been replaced while this one travelled.
                const p = data.projects[projectName];
                if (ask !== docsAsk || !p) return;
                // Everything shown: a file edited by hand keeps its index date.
                const sig = JSON.stringify(docs);
                if (p.__docsSig === sig) return;
                p.__docsSig = sig;
                p.docFiles = [...docs]
                    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
                    .map(d => ({
                        file: `${d.slug}.md`,
                        slug: d.slug,
                        docType: d.type,
                        name: d.name,
                        description: `${docTypeLabel(d.name, d.type)}${d.updatedAt ? tr("doc.updatedAt", { date: String(d.updatedAt).slice(0, 10) }) : ''}`,
                        body: d.preview || tr("doc.noPreview"),
                    }));
                if (activeProject === projectName) {
                    const card = document.getElementById('cardDocs');
                    if (card) card.innerHTML = buildDocsHtml(p);
                }
            } catch { /* keep the last rendered card on a transient fetch failure */ }
        }

        export function buildDocsHtml(project) {
            const mem = project.memoryFiles || [];
            const docs = project.docFiles || [];
            const total = mem.length + docs.length;

            let h = `<div style="font-size:0.6em;color:var(--text2);margin-bottom:6px;text-transform:uppercase;letter-spacing:0.5px">${tr("card.docs")} <span style="opacity:0.6">${total}</span></div>`;
            h += '<div style="overflow-y:auto;flex:1;min-height:0">';

            if (mem.length > 0) {
                h += `<div style="font-size:0.7em;color:var(--text2);margin-bottom:4px">${tr("doc.memSection")}</div>`;
                mem.forEach((m, i) => {
                    const color = typeColors[m.type] || 'var(--text2)';
                    h += `<div class="mem-row" data-mem-kind="mem" data-mem-idx="${i}" style="display:flex;align-items:center;gap:6px;padding:3px 4px;font-size:0.7em">
                        <span style="width:6px;height:6px;border-radius:50%;background:${color};flex-shrink:0"></span>
                        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.name)}</span>
                        <span style="font-size:0.8em;color:${color};flex-shrink:0">${esc(typeLabel(m.type))}</span>
                    </div>`;
                });
            }

            if (docs.length > 0) {
                h += `<div style="font-size:0.7em;color:var(--text2);margin:${mem.length ? '8px' : '0'} 0 4px">${tr("doc.docSection")}</div>`;
                docs.forEach((d, i) => {
                    const color = isStudyDoc(d.name) ? 'var(--gold)' : 'var(--emerald)';
                    // A real link to the rendered page: Tab reaches it, Enter opens it.
                    h += `<a class="mem-row" data-mem-kind="docs" data-mem-idx="${i}" data-doc-slug="${esc(d.slug || '')}" href="${API}/api/doc-page?project=${encodeURIComponent(project.name)}&slug=${encodeURIComponent(d.slug || '')}" target="_blank" rel="noopener" title="${tr("doc.openFull")}" style="color:inherit;text-decoration:none;display:flex;align-items:center;gap:6px;padding:3px 4px;font-size:0.7em">
                        <span style="width:6px;height:6px;border-radius:50%;background:${color};flex-shrink:0"></span>
                        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(d.name || d.file)}</span>
                        <span style="font-size:0.8em;color:${color};flex-shrink:0">${esc(docTypeLabel(d.name, d.docType))}</span>
                    </a>`;
                });
            }

            if (total === 0) {
                h += `<div style="color:var(--text2);font-size:0.7em">${tr("card.noFiles")}</div>`;
            }

            h += '</div>';
            return h;
        }
