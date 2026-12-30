        // The project's whole life as one small chart above the files card:
        // finished work per week (green), and the weeks vulnerabilities were
        // found (red, on its own scale, drawn only where there were any).
        // Hovering names the week and its numbers. Zero dependencies;
        // `trendSvg` is pure string → string so it is testable without a DOM.
        import { data, activeProject } from "./dashboard-state.js";
        import { t as tr, locale } from "./dashboard-i18n.js";

        const num = (v) => Math.max(0, Number(v) || 0);
        const vulns = (w) => num(w?.own) + num(w?.libs);
        const fx = (n) => n.toFixed(2);

        // Square root: one 231-item week would flatten the rest of the history.
        // The floor of 10 keeps a quiet project's single item from filling the box.
        const greenY = (v, max) => 94 - Math.sqrt(v / max) * 78;
        const greenMax = (weeks) => Math.max(10, ...weeks.map(w => num(w.done)));
        const weekX = (i, n) => (i * 100) / (n - 1);

        /** Weekly rows from /api/trends → inline SVG, '' under two weeks. */
        export function trendSvg(weeks) {
            const n = Array.isArray(weeks) ? weeks.length : 0;
            if (n < 2) return '';
            const max = greenMax(weeks), redMax = Math.max(4, ...weeks.map(vulns));
            const y = (i) => fx(greenY(num(weeks[i].done), max));
            let line = `M0,${y(0)}`;
            for (let i = 1; i < n; i++) {
                const mid = fx((weekX(i - 1, n) + weekX(i, n)) / 2);
                line += ` C${mid},${y(i - 1)} ${mid},${y(i)} ${fx(weekX(i, n))},${y(i)}`;
            }
            // One red path per run of affected weeks, rising from and returning
            // to the baseline — a clean stretch draws nothing at all.
            const redPt = (i) => `${fx(weekX(i, n))},${fx(97 - (vulns(weeks[i]) / redMax) * 70)}`;
            let red = '';
            for (let i = 0; i < n; i++) {
                if (!vulns(weeks[i])) continue;
                const pts = i > 0 ? [redPt(i - 1)] : [];
                while (i < n && vulns(weeks[i])) pts.push(redPt(i++));
                if (i < n) pts.push(redPt(i));
                red += `<polyline points="${pts.join(' ')}" fill="none" stroke="var(--pink)" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
            }
            return `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="trendFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--emerald)" stop-opacity="0.42"/><stop offset="1" stop-color="var(--emerald)" stop-opacity="0.02"/></linearGradient></defs><path d="${line} L100,100 L0,100 Z" fill="url(#trendFill)"/><path d="${line}" fill="none" stroke="var(--emerald)" stroke-width="1.8" vector-effect="non-scaling-stroke"/>${red}</svg>`;
        }

        let weeks = [];
        let drawnKey = '';   // project + log size: refetch only when the log grew

        function hideHover(el) { el.classList.remove('hovering'); }

        function hoverAt(el, clientX) {
            const n = weeks.length;
            if (n < 2) return;
            const box = el.getBoundingClientRect();
            const i = Math.min(n - 1, Math.max(0, Math.round(((clientX - box.left) / box.width) * (n - 1))));
            const w = weeks[i], px = (weekX(i, n) / 100) * box.width;
            const end = new Date(w.end), start = new Date(end.getTime() - 6 * 864e5);
            const day = (d, extra) => d.toLocaleDateString(locale() === 'ar' ? 'ar-u-nu-latn-ca-gregory' : 'en-GB', { day: 'numeric', month: 'long', ...extra });
            const cell = (v, color, key) => `<span><b style="color:${color}">${num(v)}</b> ${tr(key)}</span>`;
            const found = [w.own ? cell(w.own, 'var(--pink)', 'trend.own') : '', w.libs ? cell(w.libs, 'var(--pink)', 'trend.libs') : ''].join('');
            const tip = el.querySelector('.trend-tip');
            tip.dir = locale() === 'ar' ? 'rtl' : 'ltr';
            tip.innerHTML = `<strong>${day(start)} – ${day(end, { year: 'numeric' })}</strong>
                <div>${cell(w.done, 'var(--emerald)', 'trend.done')}${cell(w.opened, 'var(--gold)', 'trend.opened')}${cell(w.released, '#7c8cf5', 'trend.released')}</div>${found ? `<div>${found}</div>` : ''}`;
            el.classList.add('hovering');
            el.querySelector('.trend-cursor').style.left = `${px}px`;
            const dot = el.querySelector('.trend-dot');
            dot.style.left = `${px}px`;
            dot.style.top = `${greenY(num(w.done), greenMax(weeks))}%`;
            tip.style.left = `${Math.max(0, Math.min(px - tip.offsetWidth / 2, box.width - tip.offsetWidth))}px`;
        }

        export async function refreshTrend() {
            const el = document.getElementById('trendChart');
            if (!el || !activeProject) return;
            const project = activeProject, tags = data.tags || [];
            // The ids at both ends: one tag removed and one added leaves the count as it was.
            const key = `${project}|${data.tagsTotal}|${tags[0]?.id}|${tags.at(-1)?.id}|${new Date().toDateString()}`;   // the weeks slide with the day
            if (key === drawnKey) return;
            // Another project's curve must not sit under this one's name while loading.
            if (!drawnKey.startsWith(`${project}|`)) { weeks = []; el.innerHTML = ''; hideHover(el); }
            drawnKey = key;
            const res = await fetch(`/api/trends?project=${encodeURIComponent(project)}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
            if (drawnKey !== key) return;          // switched or grew meanwhile
            if (!res) { drawnKey = ''; return; }   // retried on the next refresh
            weeks = res.weekly || [];
            const svg = trendSvg(weeks);
            hideHover(el);   // the redraw empties the tip under the pointer
            el.innerHTML = svg ? `${svg}<div class="trend-cursor"></div><div class="trend-dot"></div><div class="trend-tip"></div>` : '';
            el.onmousemove = (e) => hoverAt(el, e.clientX);
            el.onmouseleave = () => hideHover(el);
        }
