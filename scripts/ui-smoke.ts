// UI smoke test (#433): the one BEHAVIORAL browser proof for the dashboard.
// The test suite pins dashboard invariants at the source level (regex over the
// JS — "exactly one builder definition") because browser JS has no DOM harness;
// this script closes the gap by driving the real page in a real headless
// browser over raw CDP (Bun WebSocket, zero deps) and asserting the two
// invariants that matter most:
//
//   A. Happy path: a seeded project deep-linked via #project= renders the six
//      stat numbers, live (opacity 1 — server verdicts arrived).
//   B. Degraded path (#394/#414): with /api/verdicts blocked at the network
//      layer, the numbers still render but DIMMED (opacity 0.5) with the
//      fallback tooltip — never a confident green zero.
//
// Usage: bun scripts/ui-smoke.ts   (finds Chrome/Edge/Chromium; override with
// DEVLOG_SMOKE_BROWSER=<path>). Exit 0 = both scenarios proved; 1 = failure.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { startServer, stopServer, waitForServer } from "../test/_helpers";

const PORT = 17877;
const BASE = `http://127.0.0.1:${PORT}`;
const DEADLINE_MS = 120_000;

// ── Browser discovery ────────────────────────────────────────────────────────
function findBrowser(): string {
  const env = process.env.DEVLOG_SMOKE_BROWSER;
  if (env && (existsSync(env) || Bun.which(env))) return env;
  for (const name of ["google-chrome", "chromium-browser", "chromium", "msedge", "chrome"]) {
    const p = Bun.which(name);
    if (p) return p;
  }
  for (const p of [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]) if (existsSync(p)) return p;
  throw new Error("no Chrome/Edge/Chromium found — set DEVLOG_SMOKE_BROWSER");
}

// ── Minimal raw-CDP client ───────────────────────────────────────────────────
type CdpMsg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };

class Cdp {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  onEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void = () => { /* default: events ignored until a scenario subscribes */ };

  async connect(url: string): Promise<void> {
    this.ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("CDP websocket failed"));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMsg;
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          msg.error ? p.reject(new Error(`${msg.error.message}`)) : p.resolve(msg.result);
        }
      } else if (msg.method) {
        this.onEvent(msg.method, msg.params || {}, msg.sessionId);
      }
    };
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timed out`));
      }, 15_000);
    });
  }

  close(): void { try { this.ws.close(); } catch { /* gone */ } }
}

// Evaluate an expression in the page, JSON round-tripped.
async function evalJson<T>(cdp: Cdp, sessionId: string, expr: string): Promise<T> {
  const r = await cdp.send<{ result: { value?: string } }>("Runtime.evaluate",
    { expression: `JSON.stringify(${expr})`, returnByValue: true }, sessionId);
  return JSON.parse(r.result.value ?? "null") as T;
}

/** Poll `expr` in the page until `ok(value)` or the deadline. Returns last value. */
async function pollPage<T>(cdp: Cdp, sessionId: string, expr: string, ok: (v: T) => boolean, label: string, maxMs = 15_000): Promise<T> {
  const deadline = Date.now() + maxMs;
  let last: T = null as T;
  while (Date.now() < deadline) {
    try {
      last = await evalJson<T>(cdp, sessionId, expr);
      if (ok(last)) return last;
    } catch { /* page mid-navigation */ }
    await Bun.sleep(250);
  }
  throw new Error(`${label}: condition not met within ${maxMs}ms — last: ${JSON.stringify(last)}`);
}

const STATS_EXPR = `({
  vals: document.querySelectorAll('#statsNumbers .ss-val').length,
  text: [...document.querySelectorAll('#statsNumbers .ss-val')].map(e => e.textContent).join(','),
  opacity: document.getElementById('statsNumbers')?.style.opacity ?? '',
  title: document.getElementById('statsNumbers')?.title ?? '',
})`;
type Stats = { vals: number; text: string; opacity: string; title: string };

// ── Scenario driver ──────────────────────────────────────────────────────────
async function openDashboard(cdp: Cdp, blockPatterns: string[] = []): Promise<string> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  if (blockPatterns.length) {
    await cdp.send("Fetch.enable", { patterns: blockPatterns.map(urlPattern => ({ urlPattern })) }, sessionId);
  }
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Page.navigate", { url: `${BASE}/#project=real` }, sessionId);
  return sessionId;
}

async function main(): Promise<void> {
  const killAtExit: Array<() => void> = [];
  const hardDeadline = setTimeout(() => {
    console.error(`✗ ui-smoke: global deadline (${DEADLINE_MS}ms) exceeded`);
    for (const k of killAtExit) k();
    process.exit(1);
  }, DEADLINE_MS);

  // 1. Seeded server: one project, enough tags for non-zero cards.
  const dataDir = mkdtempSync(join(tmpdir(), "devlog-smoke-"));
  const userDataDir = mkdtempSync(join(tmpdir(), "devlog-smoke-udd-"));
  const now = new Date().toISOString();
  const older = new Date(Date.now() - 3 * 86_400_000);   // inside the 7 days events stay in the hot store
  const olderDay = `${older.getFullYear()}-${String(older.getMonth() + 1).padStart(2, "0")}-${String(older.getDate()).padStart(2, "0")}`;
  // The project folder must EXIST: since #1199 (wave 1) POST /api/tags rejects a
  // cwd that is not a real directory with 400, so scenario E's tag post needs a
  // real path — it used to point at a folder that was never created.
  mkdirSync(join(dataDir, "nowhere", "src"), { recursive: true });
  mkdirSync(join(dataDir, "other"));
  writeFileSync(join(dataDir, "projects.json"), JSON.stringify({
    real: { name: "real", path: join(dataDir, "nowhere"), description: "smoke", blueprint: [], language: "TypeScript", framework: "", libraries: [], files: { ts: 1 }, directories: [], totalFiles: 1, lastScan: now },
    // Only a sender for scenario F: a project cannot write to itself.
    other: { name: "other", path: join(dataDir, "other"), description: "", blueprint: [], language: "", framework: "", libraries: [{ name: "bad", version: "1.0.0" }], vulnResults: { bad: { icon: "x", status: "vulnerable" } }, files: {}, directories: [], totalFiles: 0, lastScan: now },
  }));
  // Position memory (#486) seed: a change event + a tag stamped with the same
  // file, so scenario D can click the 📍 button and see a non-empty story.
  const smokeFile = join(dataDir, "nowhere", "src", "main.ts").replace(/\\/g, "/");
  writeFileSync(join(dataDir, "tags.json"), JSON.stringify([
    { id: crypto.randomUUID(), project: "real", tag: "done", content: "قديم", timestamp: new Date(Date.now() - 20 * 864e5).toISOString() },
    { id: crypto.randomUUID(), project: "real", tag: "built", content: "بناء أول", timestamp: now, files: [smokeFile] },
    { id: crypto.randomUUID(), project: "real", tag: "todo", content: "مهمة مفتوحة", num: 1, timestamp: now },
    { id: crypto.randomUUID(), project: "real", tag: "bug found", content: "خلل مفتوح", num: 2, timestamp: now },
  ]));
  writeFileSync(join(dataDir, "events.json"), JSON.stringify([
    { id: crypto.randomUUID(), project: "real", event: "PostToolUse", tool: "Edit", type: "change",
      file_path: smokeFile, old_string: "z", new_string: "a", session_id: "smoke", timestamp: older.toISOString() },
    { id: crypto.randomUUID(), project: "real", event: "PostToolUse", tool: "Edit", type: "change",
      file_path: smokeFile, old_string: "a", new_string: "b", session_id: "smoke", timestamp: now },
  ]));
  const server: Subprocess = startServer(dataDir, PORT);
  killAtExit.push(() => { try { server.kill(); } catch { /* dead */ } });
  await waitForServer(BASE);

  // 2. Headless browser with an ephemeral CDP port (read from DevToolsActivePort).
  const browser = Bun.spawn({
    cmd: [findBrowser(), "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`,
      "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "about:blank"],
    stdout: "ignore", stderr: "ignore",
  });
  killAtExit.push(() => { try { browser.kill(); } catch { /* dead */ } });
  const portFile = join(userDataDir, "DevToolsActivePort");
  const bootDeadline = Date.now() + 20_000;
  while (!existsSync(portFile) && Date.now() < bootDeadline) await Bun.sleep(200);
  if (!existsSync(portFile)) throw new Error("browser did not write DevToolsActivePort");
  const cdpPort = parseInt(readFileSync(portFile, "utf8").split("\n")[0], 10);
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json() as { webSocketDebuggerUrl: string };

  const cdp = new Cdp();
  await cdp.connect(webSocketDebuggerUrl);
  killAtExit.push(() => cdp.close());
  // Fail every intercepted request — only /api/verdicts/* is ever patterned.
  cdp.onEvent = (method, params, sessionId) => {
    if (method === "Fetch.requestPaused" && sessionId) {
      cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionRefused" }, sessionId)
        .catch(() => { /* request already gone */ });
    }
  };

  // 3A. Happy path: six live stat numbers, not dimmed.
  const happy = await openDashboard(cdp, []);
  const a = await pollPage<Stats>(cdp, happy, STATS_EXPR,
    v => v.vals === 6 && v.opacity === "1", "scenario A (live verdicts)");
  console.log(`✓ A: six stat numbers live [${a.text}], opacity=${a.opacity}`);

  // 3A3. Live git-badge swap (#492): the badge starts as 📁 (seeded
  //      project has no remote). Mutate the shared state module in-page, call
  //      patchHeader(), and the badge must swap to the linked 🔗 form without a
  //      project switch or reload — the exact behavior the bug said was missing.
  const GIT_EXPR = `({
    tag: document.getElementById('hdr-git')?.tagName ?? '',
    text: document.getElementById('hdr-git')?.title ?? '',
  })`;
  const beforeGit = await evalJson<{ tag: string; text: string }>(cdp, happy, GIT_EXPR);
  if (beforeGit.tag !== "SPAN") throw new Error(`scenario A3 precondition: expected the local badge, got ${JSON.stringify(beforeGit)}`);
  await evalJson<string>(cdp, happy, `(import('/assets/dashboard-state.js').then(s => {
    s.data.projects['real'].gitRemote = 'https://github.com/acme/shop.git';
    s.data.projects['real'].gitRepoSlug = 'acme/shop';
    return import('/assets/dashboard-project.js');
  }).then(m => m.patchHeader()), 'fired')`);
  const a3 = await pollPage<{ tag: string; text: string }>(cdp, happy, GIT_EXPR,
    v => v.tag === "A" && v.text.includes("acme/shop"), "scenario A3 (live git badge)");
  console.log(`✓ A3: git badge swapped live [${a3.tag}: ${a3.text.trim()}]`);

  // 3A4. The history chart draws once two weeks exist and names a week on hover,
  //      and the scan card never survives a project switch.
  await pollPage<boolean>(cdp, happy, `!!document.querySelector('#trendChart svg')`, v => v, "scenario A4 (history chart)");
  const tip = await evalJson<string>(cdp, happy, `(() => { const c = document.getElementById('trendChart'), b = c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: b.right - 1, clientY: b.top + 5, bubbles: true }));
    return getComputedStyle(c.querySelector('.trend-tip')).display === 'block' ? c.querySelector('.trend-tip').textContent : ''; })()`);
  if (!/\d/.test(tip)) throw new Error("scenario A4: hovering the chart showed no numbers");
  await evalJson<string>(cdp, happy, `(document.getElementById('vuln-panel').style.display = 'flex',
    document.querySelector('[data-action="select-project"]').click(), 'clicked')`);
  await pollPage<string>(cdp, happy, `document.getElementById('vuln-panel').style.display`,
    v => v === "none", "scenario A4 (scan card cleared on switch)");
  console.log(`✓ A4: history chart + hover [${tip.replace(/\s+/g, " ").trim()}], scan card cleared on switch`);

  // 3B. Degraded path: verdicts blocked at the network layer → numbers render
  //     dimmed with the fallback tooltip, never a confident zero.
  const degraded = await openDashboard(cdp, ["*/api/verdicts/*"]);
  const b = await pollPage<Stats>(cdp, degraded, STATS_EXPR,
    v => v.vals === 6 && v.opacity === "0.5" && v.title.length > 0, "scenario B (blocked verdicts)");
  console.log(`✓ B: degraded render dimmed [${b.text}], tooltip="${b.title.slice(0, 40)}…"`);

  // 3C. R7 order-guard (#460): the project switch must NOT wait on /api/sessions
  //     (a ~400ms process snapshot) or /api/projects-summary — both moved off
  //     the render gate into a background refresh (fetchProjectView). Block BOTH
  //     at the network layer; the project must still render its six LIVE stat
  //     numbers (verdicts unblocked → opacity 1). Before the R7 fix these sat in
  //     the render's Promise.all, so failing them rejected it → the error bar
  //     showed and the numbers never rendered: this scenario would time out.
  const noWait = await openDashboard(cdp, ["*/api/sessions*", "*/api/projects-summary*"]);
  const c = await pollPage<Stats>(cdp, noWait, STATS_EXPR,
    v => v.vals === 6 && v.opacity === "1", "scenario C (sessions+summary blocked)");
  console.log(`✓ C: switch rendered without waiting on sessions/summary [${c.text}], opacity=${c.opacity}`);

  // 3D. Position memory (#486): the changes card carries a 📍 button per row;
  //     clicking it opens the file-story modal showing the tags stamped with
  //     that file — proved end-to-end (seeded event → row → click → modal).
  await pollPage<number>(cdp, happy, `document.querySelectorAll('#changesList .ch-story').length`,
    v => v > 0, "scenario D precondition (story button rendered)");
  await evalJson<string>(cdp, happy, `(document.querySelector('#changesList .ch-story').click(), 'clicked')`);
  const D_EXPR = `({
    open: !!document.getElementById('fileStoryOverlay'),
    text: document.getElementById('fileStoryOverlay')?.textContent ?? '',
  })`;
  const d = await pollPage<{ open: boolean; text: string }>(cdp, happy, D_EXPR,
    v => v.open && v.text.includes("بناء أول") && v.text.includes("main.ts"), "scenario D (file-story modal)");
  console.log(`✓ D: file-story modal opened [tags shown, file=main.ts, chars=${d.text.length}]`);

  // 3E. Card isolation (flicker guard): a live data update that changes the
  //     TAGS card must not touch the CHANGES card at all — no teardown, no
  //     "جاري التحميل…" placeholder blink, no scroll reset. Arm a real DOM
  //     MutationObserver on the changes card, fire a real tag through
  //     POST /api/tags (server broadcasts → WS pulse → surgical updateCards),
  //     wait until the tags card shows the new content, then read the counters.
  await evalJson<string>(cdp, happy, `(() => {
    const W = window; W.__iso = { changesMuts: 0, changesLoading: 0 };
    const changes = document.getElementById('cardChanges');
    new MutationObserver(muts => {
      W.__iso.changesMuts += muts.length;
      if ((changes.textContent || '').includes('جاري التحميل')) W.__iso.changesLoading++;
    }).observe(changes, { childList: true, subtree: true, characterData: true });
    return 'armed';
  })()`);
  const tagContent = `وسم عزل البطاقات ${Date.now()}`;
  const postRes = await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: join(dataDir, "nowhere"), entries: [{ tag: "note", content: tagContent, breaking: false }] }),
  });
  if (!postRes.ok) throw new Error(`scenario E: POST /api/tags failed (${postRes.status})`);
  await pollPage<boolean>(cdp, happy,
    `(document.getElementById('cardTags')?.textContent || '').includes(${JSON.stringify(tagContent)})`,
    v => v === true, "scenario E precondition (tags card updated live)");
  // One extra settle window: the debounced refresh is 500ms + the async
  // /api/changes fetch — give a straggler rewrite time to land before judging.
  await Bun.sleep(1200);
  const iso = await evalJson<{ changesMuts: number; changesLoading: number }>(cdp, happy, `window.__iso`);
  if (iso.changesMuts > 0 || iso.changesLoading > 0) {
    throw new Error(`scenario E (card isolation): changes card was touched by an unrelated update — mutations=${iso.changesMuts}, loading-blinks=${iso.changesLoading}`);
  }
  console.log(`✓ E: changes card untouched by a tags update [mutations=0, loading-blinks=0]`);

  // 3F. New mail signals on the project's bracket and on the mail button, and leaves its name whole;
  //     opening the list stops it.
  await fetch(`${BASE}/api/tags`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: join(dataDir, "other"), entries: [{ tag: "fyi:real", content: "خبر تجريبي" }] }),
  });
  const F_EXPR = `(() => { const i = document.querySelector('.project-item[data-project="real"]'), n = i.querySelector('.project-item-name');
    const on = (el) => getComputedStyle(el).animationName === 'mail-signal';
    return { on: on(i), btn: on(document.getElementById('hdr-inbox')), whole: n.scrollWidth <= n.clientWidth, title: i.title }; })()`;
  type Signal = { on: boolean; btn: boolean; whole: boolean; title: string };
  const f = await pollPage<Signal>(cdp, happy, F_EXPR, v => v.on && v.btn, "scenario F (mail signal)");
  if (!f.whole || !f.title.includes("1")) throw new Error(`scenario F: ${JSON.stringify(f)}`);
  await evalJson<string>(cdp, happy, `(document.getElementById('hdr-inbox').click(), 'clicked')`);
  await pollPage<Signal>(cdp, happy, F_EXPR, v => !v.on && !v.btn, "scenario F (signal stops once opened)");
  console.log(`✓ F: mail signals on the bracket and the mail button, stops when opened [${f.title}]`);

  // 3G. Arranging the cards: swap, hide (the neighbour takes the room), live
  //     updates still land, a reload keeps it, a stat of a hidden card offers it
  //     back, and reset restores the original places exactly.
  type Boxes = Record<string, string>;
  const BOXES = `Object.fromEntries([...document.querySelectorAll('.card-box')].map(c => { const b = c.getBoundingClientRect();
    return [c.id, [b.x, b.y, b.width, b.height].map(Math.round).join()]; }))`;
  const act = (js: string) => evalJson<string>(cdp, happy, `(${js}, 'ok')`);
  const press = (action: string, card = "") => act(`document.querySelector('[data-action="${action}"]${card && `[data-card="${card}"]`}').click()`);
  const need = (ok: boolean, what: string, got: unknown) => { if (!ok) throw new Error(`scenario G: ${what} — ${JSON.stringify(got)}`); };
  await act(`document.getElementById('fileStoryOverlay')?.remove(), document.querySelector('[data-action="close-inbox"]')?.click()`);
  const g0 = await evalJson<Boxes>(cdp, happy, BOXES);
  await press("arrange-cards");
  await act(`(() => { const dt = new DataTransfer(), ev = (t, id) => document.querySelector('.card-cover[data-card="' + id + '"]')
    ?.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
    ev('dragstart', 'cardDocs'); ev('dragover', 'cardChanges'); ev('drop', 'cardChanges'); ev('dragend', 'cardDocs'); })()`);
  await press("card-hide", "cardTodos");
  await press("cards-done");
  const g1 = await evalJson<Boxes>(cdp, happy, BOXES);
  need(g1.cardDocs === g0.cardChanges && g1.cardChanges === g0.cardDocs, "swap", [g0, g1]);
  need(g1.cardTodos === "0,0,0,0" && Number(g1.cardSecurity.split(",")[3]) > 1.9 * Number(g0.cardSecurity.split(",")[3]), "hide", [g0, g1]);
  await act("location.reload()");
  await pollPage<Boxes>(cdp, happy, BOXES, v => v.cardDocs === g1.cardDocs && v.cardTodos === "0,0,0,0", "scenario G (kept after a reload)");
  const live = `بعد الترتيب ${Date.now()}`;
  await fetch(`${BASE}/api/tags`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: join(dataDir, "nowhere"), entries: [{ tag: "todo", content: live }] }) });
  await pollPage<boolean>(cdp, happy, `(document.getElementById('cardTodos')?.textContent || '').includes(${JSON.stringify(live)})`, v => v, "scenario G (a hidden card stays current)");
  await act(`document.querySelector('.stats-strip [data-card="cardTodos"]').click()`);
  await press("card-show", "cardTodos");
  await press("cards-reset");
  await press("cards-done");
  const g2 = await evalJson<Boxes>(cdp, happy, BOXES);
  need(JSON.stringify(Object.entries(g2).sort()) === JSON.stringify(Object.entries(g0).sort()), "reset", [g0, g2]);
  console.log("✓ G: cards swap, hide, survive a reload, and go back to the original layout");

  // 3H. The project menu: right-click or ⋯, on a project that is NOT the open one.
  //     Make it a specialist, then back (which asks before erasing its line).
  const has = (js: string, what: string) => pollPage<boolean>(cdp, happy, `!!(${js})`, v => v, `scenario H (${what})`);
  const ROW = `document.querySelector('.project-item[data-project="other"]')`;
  const rightClick = () => act(`(() => { const r = ${ROW}, b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 40, clientY: b.top + 10 })); })()`);
  const pick = (sel: string) => act(`document.querySelector('#projMenu ${sel}').click()`);
  const SHUT = `document.getElementById('projMenu').style.display === 'none' && !document.querySelector('.ctx-on')`;
  const serverRole = async () => ((await (await fetch(`${BASE}/api/projects-summary`)).text()).includes("يرفع التجارب"));
  await rightClick();
  await has(`${ROW}.classList.contains('ctx-on') && document.querySelectorAll('#projMenu button').length === 5`, "opens with five rows");
  await has(`(() => { const m = document.getElementById('projMenu').getBoundingClientRect(); const r = ${ROW}.getBoundingClientRect(); return (m.top >= r.bottom || m.bottom <= r.top) && m.top >= 0 && m.left >= 0 && m.right <= innerWidth && m.bottom <= innerHeight; })()`, "does not cover the row, inside the window");
  await act(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await has(SHUT, "Escape closes it");
  await act(`${ROW}.querySelector('.project-more').click()`);
  await has(`${ROW}.classList.contains('ctx-on') && location.hash === '#project=real'`, "the ⋯ button opens it without opening the project");
  await pick('[data-action="set-role"][data-kind="specialist"]');
  await has(`document.querySelector('.confirm-input') && ${SHUT}`, "asks what it does");
  await act(`document.querySelector('.confirm-input').value = 'يرفع التجارب', document.querySelector('.confirm-btn.primary').click()`);
  await has(`${ROW}.innerHTML.includes('يرفع التجارب')`, "the badge changes in the list");
  if (!(await serverRole())) throw new Error("scenario H: the role was not saved");
  await has(`!document.querySelector('#inboxModal.open')`, "no messages panel pops up");
  await rightClick();
  await has(`document.querySelectorAll('#projMenu button').length === 6`, "a specialist gets the edit row");
  await pick('[data-action="set-role"][data-kind="project"]');
  await has(`document.querySelector('.confirm-msg')?.textContent.includes('يرفع التجارب')`, "asks before erasing the line");
  await act(`document.querySelector('.confirm-btn:not(.primary)').click()`);
  await Bun.sleep(400);
  if (!(await serverRole())) throw new Error("scenario H: cancel erased the role anyway");
  await rightClick();
  await pick('[data-action="set-role"][data-kind="project"]');
  await act(`document.querySelector('.confirm-btn.primary').click()`);
  await has(`!${ROW}.innerHTML.includes('يرفع التجارب')`, "back to an ordinary project");
  await rightClick();
  await pick('[data-action="delete-project"]');
  await has(`document.querySelector('.confirm-btn.danger')`, "delete asks first");
  await act(`document.querySelector('.confirm-btn:not(.danger)').click()`);
  await rightClick();
  await pick('[data-action="rename-project"]');
  await has(`document.querySelector('.confirm-input')?.value === 'other'`, "rename asks for the name");
  if (process.env.DEVLOG_SMOKE_SHOT) {
    await act(`document.querySelector('#confirmModal .confirm-btn:not(.primary)').click()`);
    await rightClick();
    const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, happy);
    writeFileSync(process.env.DEVLOG_SMOKE_SHOT, Buffer.from(shot.data, "base64"));
  }
  console.log("✓ H: the project menu opens both ways, changes the role, and asks before erasing or deleting");

  // 3I. The stack map: it draws although the tags request fails, a slow drag is
  //     saved, and nothing is saved over a layout that could not be read.
  const proj = join(dataDir, "nowhere"), layoutFile = join(proj, ".devlog", "stack-map-layout.json");
  writeFileSync(join(proj, "src", "main.ts"), 'import { a } from "./util";\nexport const m = a;\n');
  writeFileSync(join(proj, "src", "util.ts"), "export const a = 1;\n");
  const regen = await fetch(`${BASE}/api/stack/real/regenerate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  if (!regen.ok) throw new Error(`scenario I: regenerate ${regen.status}`);
  const saved = JSON.stringify({ positions: { "src/main.ts": { x: 0, y: 0 }, "src/util.ts": { x: 600, y: 0 } } });
  const dragOnMap = async (blocked: string): Promise<string> => {
    mkdirSync(join(proj, ".devlog"), { recursive: true });
    writeFileSync(layoutFile, saved);
    const s = await openDashboard(cdp, [blocked]);
    await cdp.send("Page.navigate", { url: `${BASE}/stack-map.html?project=real` }, s);
    await pollPage<string>(cdp, s, "document.getElementById('status')?.style.display", v => v === "none", `scenario I (draws without ${blocked})`);
    await cdp.send("Runtime.evaluate", { expression: `(() => {
      const box = document.getElementById('searchBox'), c = document.getElementById('map'), r = c.getBoundingClientRect();
      box.value = 'main'; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      const at = (t, i) => c.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: r.left + r.width / 2 + i, clientY: r.top + r.height / 2 }));
      at('mousedown', 0); for (let i = 1; i <= 24; i++) at('mousemove', i); at('mouseup', 24); })()` }, s);
    await Bun.sleep(1200);   // the save waits 500ms
    return readFileSync(layoutFile, "utf8");
  };
  if (await dragOnMap("*/api/tags/*") === saved) throw new Error("scenario I: a slow drag was not saved");
  if (await dragOnMap("*/layout") !== saved) throw new Error("scenario I: saved over a layout it could not read");
  console.log("✓ I: the map draws without its side requests, saves a slow drag, and never overwrites a layout it could not read");

  // 3J. Keyboard and narrow screens, on every page a user meets.
  const j = await openDashboard(cdp);
  const inJ = (js: string, what: string) => pollPage<boolean>(cdp, j, `!!(${js})`, v => v, `scenario J (${what})`);
  const goJ = async (url: string, width: number, height = 810) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, j);
    await cdp.send("Page.navigate", { url }, j);
  };
  await inJ("document.getElementById('hdr-version')", "the top bar");
  const unreachable = await evalJson<string[]>(cdp, j, `['hdr-version', 'hdr-runtime', 'hdr-deps', 'hdr-stats', 'hdr-sessions', 'hdr-inbox'].filter(id => {
    const e = document.getElementById(id), was = e.style.display; e.style.display = 'inline-flex'; e.focus(); const ok = document.activeElement === e; e.style.display = was; return !ok; })`);
  if (unreachable.length) throw new Error(`scenario J: no keyboard focus on ${unreachable}`);
  await goJ(`${BASE}/stack-map.html?project=real`, 390);
  await inJ("document.getElementById('status')?.style.display === 'none'", "the map on a phone");
  await inJ("[...document.querySelectorAll('header button, header select, header input')].every(e => { const b = e.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth + 1; })", "map tools inside the window");
  await inJ("(() => { const c = document.getElementById('map'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return document.activeElement === c && document.getElementById('mapSaid').textContent.includes('.ts'); })()", "arrows on the map");
  await goJ(`${BASE}/features.html`, 320);
  await inJ("document.querySelector('.table-scroll') && document.documentElement.scrollWidth <= innerWidth", "features page fits 320px");
  await goJ(`${BASE}/features.html#advanced`, 1360);
  await inJ("document.querySelector('.nav .links a[href^=\"#\"]')", "features links");
  const hidden = await evalJson<string[]>(cdp, j, `(() => { document.documentElement.style.scrollBehavior = 'auto';
    return [...document.querySelectorAll('.nav .links a[href^="#"]')].map(a => a.getAttribute('href')).filter(h => { const e = document.querySelector(h); e.scrollIntoView();
      return e.getBoundingClientRect().top < document.querySelector('.nav').getBoundingClientRect().bottom - 1; }); })()`);
  if (hidden.length) throw new Error(`scenario J: the sticky bar covers ${hidden}`);
  for (const page of ["landing.html", "landing-en.html"]) {
    await goJ(new URL(`../${page}`, import.meta.url).href, 320, 568);
    await inJ("document.querySelector('.copy-btn') && [...document.querySelectorAll('.cmdline')].every(e => e.scrollWidth <= e.clientWidth)", `${page}: commands fit`);
    await inJ("(() => { const e = document.querySelector('.reveal.pre'); e?.scrollIntoView({ behavior: 'instant' }); return !e; })()", `${page}: every section appears`);
    await inJ("(() => { navigator.clipboard && (navigator.clipboard.writeText = () => Promise.reject(new Error('no'))); const b = document.querySelector('.copy-btn'); b.click(); return b.textContent.includes('Ctrl') && getSelection().toString() === b.dataset.cmd; })()", `${page}: a refused copy says so`);
  }
  console.log("✓ J: top bar and map work from the keyboard, pages fit a phone, a refused copy is told");

  // 3K. Days are named, the list and the dialogs work with real key presses, and a
  //     dead server is announced (#1587, #1588, #1590). Last: it stops the server.
  const k = await openDashboard(cdp);
  const inK = (js: string, what: string) => pollPage<boolean>(cdp, k, `!!(${js})`, v => v, `scenario K (${what})`);
  const key = async (name: string, code: number, modifiers = 0) => {
    const text = name === "Enter" ? "\r" : undefined;
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, modifiers, text }, k);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code, modifiers }, k);
  };
  const run = (js: string) => evalJson<string>(cdp, k, `(${js}, 'ok')`);
  await cdp.send("Page.bringToFront", {}, k);
  await inK(`['#changesList', '#eventsCard'].every(c => { const d = [...document.querySelectorAll(c + ' .log-day')].map(e => e.textContent); return d.length === 2 && d[1] === '${olderDay}' && !/\\d/.test(d[0]); }) && document.querySelector('#cardTags .log-day')`, "day headings");

  // Finished tasks fold under one line, and «none open» is said out loud (#1591).
  const todoIs = (none: boolean, struck: boolean, what: string) => inK(`(() => { const c = document.getElementById('cardTodos'), b = c.querySelector('[data-action="toggle-done-todos"]');
    return !!c.querySelector('.todos-none') === ${none} && !!b && c.innerHTML.includes('line-through') === ${struck}; })()`, what);
  const open = ((await (await fetch(`${BASE}/api/verdicts/real`)).json()) as { todos: { num: number; state: string }[] }).todos.filter(t => t.state === "open").map(t => t.num);
  const finish = (nums: number[]) => fetch(`${BASE}/api/tags`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: join(dataDir, "nowhere"), entries: nums.map(n => ({ tag: "done", content: `#${n}` })) }) });
  await finish(open.slice(0, 1));
  await todoIs(false, false, "one finished task is folded, the open one stays");
  await finish(open.slice(1));
  await todoIs(true, false, "no open tasks is said");
  await run(`document.querySelector('[data-action="toggle-done-todos"]').click()`);
  await todoIs(true, true, "finished tasks unfold");
  await run(`document.querySelector('[data-action="toggle-done-todos"]').click()`);
  await todoIs(true, false, "and fold again");

  // A redrawn card hands the focus to the same button in the new markup (#1597).
  for (const [name, box] of [["open plan", " "], ["finished plan", "x"]]) await fetch(`${BASE}/api/tags`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: join(dataDir, "nowhere"), entries: [{ tag: "doc:plan", content: `${name}\n# ${name}\n\n## P1: first\n- [${box}] step one\n- [${box}] step two` }] }) });
  await inK("document.querySelector('#cardActivePlan [data-action=\"toggle-plan\"]') && document.querySelector('[data-action=\"toggle-completed-plans\"]')", "both plans listed");
  for (const [card, sel] of [["cardTodos", '[data-action="toggle-done-todos"]'], ["cardTodos", '[data-action="set-todos-tab"][data-key="upcoming"]'], ["cardTodos", '[data-action="set-todos-tab"][data-key="current"]'],
    ["cardTags", '[data-action="set-log-filter"][data-key="tasks"]'], ["cardTags", '[data-action="set-log-filter"][data-key="all"]'],
    ["cardActivePlan", '[data-action="toggle-completed-plans"]'], ["cardActivePlan", '[data-action="toggle-plan"] [role="button"]']]) {
    await run(`(() => { window.__old = document.querySelector('#${card} ${sel}'); window.__old.focus(); })()`);
    await key("Enter", 13);
    await inK(`!window.__old.isConnected && document.activeElement.matches('#${card} ${sel}')`, `${sel}: focus survives the redraw`);
  }

  // One project out of many: by name, or by having vulnerable libraries (#1589).
  const listed = (names: string, what: string) => inK(`[...document.querySelectorAll('.project-item')].map(e => e.dataset.project).sort().join() === '${names}'`, what);
  const type = (text: string) => run(`(() => { const i = document.getElementById('sideSearch'); i.value = '${text}'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await listed("other,real", "both projects listed");
  await type("REA");
  await listed("real", "search by part of a name, any case");
  await type("");
  await inK("document.getElementById('sideVuln').textContent.includes('1')", "vulnerable projects counted");
  await run("document.getElementById('sideVuln').click()");
  await listed("other", "only the vulnerable one");
  await type("zzz");
  await listed("", "no match");
  await type("");
  await run("document.getElementById('sideVuln').click()");
  await listed("other,real", "everything back");

  await inK("document.querySelector('.project-item[data-project=\"other\"] .project-item-name')", "the list");
  await run("document.querySelector('.project-item[data-project=\"other\"] .project-item-name').focus()");
  await key("Enter", 13);
  await inK("location.hash.includes('other') && document.activeElement.closest('.project-item')?.dataset.project === 'other' && document.activeElement.getAttribute('aria-current') === 'true'", "Enter opens a project and keeps the row");

  const inside = "document.activeElement.closest('[role=\"dialog\"][aria-modal=\"true\"][aria-label]')";
  for (const [action, shell] of [["open-injection-panel", "#injModal.open"], ["open-standards-panel", "#stdModal.open"], ["open-notify-panel", "#notifyModal.open"], ["open-mail-alert", ".inj-modal-bg.open"], ["open-model-stats", "#modelStatsModal"], ["open-inbox", ".inj-modal-bg.open"], ["open-sessions", "#sessionsModal"]]) {
    const opener = action === "open-model-stats" ? "[data-menu=\"menuProject\"]" : action === "open-inbox" ? "#hdr-inbox" : action === "open-sessions" ? "#hdr-sessions" : "[data-menu=\"menuSettings\"]";
    await run(`(() => { const b = document.querySelector('${opener}'); b.style.display = 'inline-flex'; b.focus(); document.querySelector('[data-action="${action}"]').click(); })()`);
    await inK(`document.querySelector('${shell}') && ${inside}`, `${action}: focus goes in`);
    await key("Tab", 9, 8);
    await key("Tab", 9);
    await key("Tab", 9);
    await inK(inside, `${action}: Tab stays in`);
    await key("Escape", 27);
    await inK(`!document.querySelector('${shell}') && document.activeElement === document.querySelector('${opener}')`, `${action}: Escape closes, focus returns`);
  }

  // A closed <details> is no place for Tab to end (#1594).
  await run(`(document.querySelector('[data-menu="menuSettings"]').focus(), document.querySelector('[data-action="open-notify-panel"]').click())`);
  await inK("document.querySelector('#notifyModal.open #notifyBody')?.children.length", "alerts loaded");
  // «Advanced» is drawn only once a channel is set up: a stand-in of the same shape.
  await run("document.getElementById('notifyBody').insertAdjacentHTML('beforeend', '<details><summary>advanced</summary><button>hidden</button></details>')");
  await run("document.querySelector('#notifyModal .inj-close').focus()");
  await key("Tab", 9, 8);
  await inK("document.activeElement.matches('#notifyModal summary')", "Shift+Tab reaches the last item");
  await key("Tab", 9);
  await inK("document.activeElement.matches('#notifyModal .inj-close')", "Tab wraps to the first");
  await key("Escape", 27);

  // Escape inside a top menu goes back to its button (#1595).
  await run(`(() => { const b = document.querySelector('[data-menu="menuSettings"]'); b.focus(); b.click(); document.querySelector('#menuSettings button').focus(); })()`);
  await key("Escape", 27);
  await inK("document.activeElement.dataset.menu === 'menuSettings' && !document.querySelector('.tb-menu.open')", "Escape in a menu returns to its button");

  // Files are reached with the arrows and show their preview (#1596).
  await run("document.querySelector('.project-item[data-project=\"real\"]').click()");
  await inK("location.hash.includes('real') && document.querySelector('#cardTree .tree-dir') && document.querySelector('#cardTree .tree-file')", "the tree");
  await run("[...document.querySelectorAll('#cardTree .tree-dir')].at(-1).focus()");
  await key("ArrowDown", 40);
  await inK("document.activeElement.matches('.tree-file') && document.getElementById('filePopup').style.display === 'block'", "arrow to a file, preview shown");
  await key("Escape", 27);
  await inK("document.getElementById('filePopup').style.display === 'none'", "Escape hides the preview");

  // A slow file story shows at once, and never lands on another project (#1593).
  await run("(() => { const f = window.fetch; window.fetch = async (u, o) => { if (String(u).includes('/api/file-story')) { await new Promise(r => setTimeout(r, 1200)); window.__late = (window.__late || 0) + 1; } return f(u, o); }; })()");
  const story = "document.querySelector('#changesList .ch-story').click()";
  await inK("document.querySelector('#changesList .ch-story')", "changes listed");
  await run(story);
  await inK("document.querySelector('#fileStoryOverlay [role=\"status\"]') && !window.__late", "loading is shown before the answer");
  await key("Escape", 27);
  await inK("window.__late === 1", "the answer arrived after closing");
  await run(story);
  await run("document.querySelector('.project-item[data-project=\"other\"]').click()");
  await inK("window.__late === 2", "the answer arrived after switching");
  await Bun.sleep(400);
  await inK("!document.getElementById('fileStoryOverlay')", "a late story is dropped");

  const failed = await openDashboard(cdp, ["*/api/projects-summary"]);
  await pollPage<boolean>(cdp, failed, "!!document.querySelector('#projectListActive [data-action=\"retry-summary\"]')", v => v, "scenario K (a list that did not load says so)");

  await inK("!document.getElementById('offlineBar')", "no notice while connected");
  await stopServer(server);
  await inK("document.getElementById('offlineBar')?.getAttribute('role') === 'status' && getComputedStyle(document.getElementById('statsNumbers')).opacity === '0.5'", "outage announced, numbers dimmed");
  const revived = startServer(dataDir, PORT);
  killAtExit.push(() => { try { revived.kill(); } catch { /* dead */ } });
  await waitForServer(BASE);
  await run("document.querySelector('#offlineBar button')?.click()");
  await inK("!document.getElementById('offlineBar') && !document.getElementById('viewErrorBar') && getComputedStyle(document.getElementById('statsNumbers')).opacity === '1'", "back to live");
  console.log("✓ K: days named, list and dialogs work by keyboard, a dead server is announced and recovered from");

  // 4. Teardown.
  clearTimeout(hardDeadline);
  cdp.close();
  try { browser.kill(); } catch { /* dead */ }
  try { revived.kill(); } catch { /* dead */ }
  await Promise.race([Promise.allSettled([browser.exited, revived.exited]), Bun.sleep(3000)]);
  rmSync(dataDir, { recursive: true, force: true });
  try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* browser may still hold files on Windows */ }
  console.log("✓ ui-smoke: all scenarios proved");
  process.exit(0);
}

main().catch(e => {
  console.error(`✗ ui-smoke: ${(e as Error).message}`);
  process.exit(1);
});
