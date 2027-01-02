// Mail between projects and standing orders: seven ways a message was lost, acted on
// wrongly or told wrongly (external review, batch 53 #1–#7).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { codexSessionNote } from "../src/codex-context";
import { acceptMessage, handleInboxTag, inboxCounts, inboxView, outcomeOf } from "../src/inbox";
import { trimInjectionsLog } from "../src/inject";
import { recordWake, WAKES_PER_HOUR, wakeText } from "../src/mail-wait";
import { addOrder, changeOrder, errands, handleOrderTag, ORDER_MAX, ordersOf } from "../src/standing-orders";
import type { DevLogData, ProjectProfile } from "../src/types";

const profile = (name: string): ProjectProfile =>
  ({ name, path: `X:/${name}`, id: `id-${name}`, description: "", blueprint: [], language: "", framework: "", libraries: [], files: {}, directories: [], totalFiles: 0, lastScan: "", nextItemNum: 10 }) as ProjectProfile;
const world = (): DevLogData => ({
  projects: { helper: profile("helper"), github: profile("github"), router: profile("router") },
  events: [], tags: [], plans: [], worklog: [], injections: [], injectionConfig: {}, projectInjectionConfigs: {}, descendants: [], rejections: [], messages: [],
});
const send = (d: DevLogData, tag: string, content: string, from = "github", sessionId?: string) =>
  handleInboxTag({ tag, content, data: d, project: from, sentSoFar: 0, ...(sessionId ? { sessionId } : {}) });
const reasons = (d: DevLogData) => (d.rejections || []).map(r => r.reason);

describe("standing orders", () => {
  test("a paused order said again starts afresh: what came meanwhile stays out (#1)", async () => {
    const d = world();
    const first = addOrder(d, "helper", "news", "github", "summarise it");
    if (!first.ok) throw new Error(first.error);
    first.order.at = "2026-01-01T00:00:00.000Z";
    changeOrder(d, "helper", first.order.num, "pause");
    send(d, "fyi:helper", "while paused");
    await Bun.sleep(5);
    addOrder(d, "helper", "news", "github", "summarise it");
    expect(ordersOf(d, "helper")).toHaveLength(1);
    expect(errands(d, "helper")).toEqual([]);
    await Bun.sleep(5);
    send(d, "fyi:helper", "after");
    expect(errands(d, "helper").map(e => e.m.text)).toEqual(["after"]);
  });

  test("an active order said again keeps covering what already waits", async () => {
    const d = world();
    addOrder(d, "helper", "news", "github", "summarise it");
    send(d, "fyi:helper", "waiting");
    await Bun.sleep(5);
    addOrder(d, "helper", "news", "github", "summarise it");
    expect(errands(d, "helper")).toHaveLength(1);
  });

  test("no part of an order is dropped in silence (#2)", () => {
    const d = world(), condition = "only after I say yes";
    const r = addOrder(d, "helper", "news", "github", `summarise it\n\n${condition}`);
    expect(r.ok && r.order.text).toBe(`summarise it ${condition}`);
    const long = addOrder(d, "helper", "news", "github", `${"x".repeat(ORDER_MAX)} ${condition}`);
    expect(long.ok).toBe(false);
    expect(!long.ok && long.error).toContain(String(ORDER_MAX));
    expect(addOrder(d, "helper", "news", "router", "x".repeat(ORDER_MAX)).ok).toBe(true);
    expect(ordersOf(d, "helper")).toHaveLength(2);
    expect(handleOrderTag(d, "helper", "order:news", "y".repeat(ORDER_MAX + 1), "always do it").ok).toBe(false);
  });
});

describe("reports", () => {
  test("accepted, then undone by the receiver: the sender hears it and may send again (#3)", async () => {
    const d = world();
    send(d, "to:helper", "x");
    acceptMessage(d, "helper", 10, "todo");
    const m = d.messages?.[0];
    if (!m) throw new Error("no message");
    expect(outcomeOf(d, m)).toMatchObject({ state: "accepted", settled: false });
    d.tags = [];   // what -(undo) #10 leaves
    expect(outcomeOf(d, m)).toMatchObject({ state: "undone", settled: true });
    expect(inboxCounts(d, "github").answers).toBe(1);
    expect((await inboxView(d, "github")).outgoing[0].outcome.state).toBe("undone");
    send(d, "to:helper", "x", "github", "later");
    expect(d.messages).toHaveLength(2);
    expect(reasons(d)).toEqual([]);
  });

  test("two reports that differ in the document, or past the size limit, are two (#4)", () => {
    const d = world(), long = "x".repeat(1600);
    for (const t of ["[report: DocOne] see it", "[report: DocTwo] see it", `${long} one`, `${long} two`]) send(d, "to:helper", t);
    expect(d.messages?.map(m => m.doc ?? "")).toEqual(["DocOne", "DocTwo", "", ""]);
    for (const t of ["[report: DocOne] see it", `${long} two`]) send(d, "to:helper", t);   // an echo is still one message
    expect(d.messages).toHaveLength(4);
  });

  test("a repeat from another session is refused aloud; an echo in the same one is not (#4)", () => {
    const d = world();
    send(d, "fyi:helper", "published", "github", "one");
    send(d, "fyi:helper", "published", "github", "one");
    expect(reasons(d)).toEqual([]);
    send(d, "fyi:helper", "published", "github", "two");
    expect(reasons(d)).toEqual(["inbox-already-sent"]);
    expect(d.messages).toHaveLength(1);
  });
});

describe("waking a silent session", () => {
  const T0 = () => Date.now() - 60_000;
  test("another project's activity neither lifts the cap nor repeats a message (#5)", () => {
    const d = world();
    d.injectionConfig = { mailAlert: "now" };
    send(d, "to:helper", "sample");
    for (let i = 0; i < WAKES_PER_HOUR; i++) recordWake(d, "helper", "s", `wake ${i}`);
    for (let i = 0; i < 150; i++) {
      d.injections = trimInjectionsLog([...d.injections, { id: `c${i}`, project: "router", type: "SessionStart", content: "", chars: 0, session_id: `c${i}`, timestamp: new Date().toISOString() }], 100);
    }
    expect(d.injections).toHaveLength(100);
    expect(d.injections.filter(i => i.type === "MailWake")).toHaveLength(WAKES_PER_HOUR);
    expect(wakeText(d, "helper", "s", T0())).toBe("");
  });

  test("an old wake keeps only its project's latest, as the mark of what was told (#5)", () => {
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    const row = (id: string, type: string, h: number) => ({ id, project: "helper", type, content: "", chars: 0, session_id: id, timestamp: at(h) });
    const kept = trimInjectionsLog([row("w1", "MailWake", 9), row("w2", "MailWake", 8), ...Array.from({ length: 10 }, (_, i) => row(`p${i}`, "SessionStart", 1))], 5).map(i => i.id);
    expect(kept).toHaveLength(5);
    expect(kept).toContain("w2");
    expect(kept).not.toContain("w1");
  });

  test("quiet news neither hides nor is named beside the news that woke it (#6)", () => {
    const d = world();
    d.injectionConfig = { mailAlert: "now" };
    addOrder(d, "helper", "news", "github", "quiet");
    for (const t of ["hush one", "hush two", "hush three"]) send(d, "fyi:helper", t);
    expect(wakeText(d, "helper", "s", T0())).toBe("");
    send(d, "fyi:helper", "real news", "router");
    const text = wakeText(d, "helper", "s", T0());
    expect(text).toContain("real news");
    expect(text).not.toContain("hush");
    expect(text).not.toContain("more");
    addOrder(d, "helper", "report", "router", "look into it");   // beside an errand too
    send(d, "to:helper", "broken", "router");
    const work = wakeText(d, "helper", "s", T0());
    expect(work).toContain("look into it");
    expect(work).toContain("real news");
    expect(work).not.toContain("hush");
  });
});

describe("Codex and an open list that did not arrive (#7)", () => {
  test("the note says so instead of «None»", () => {
    for (const ar of [true, false]) {
      const note = codexSessionNote(null, "SKILL", ar);
      expect(note).not.toContain(ar ? "لا شيء." : "None.");
      expect(note).toContain("-(ask:open)");
      expect(note).toContain("SKILL");
      expect(codexSessionNote([], "SKILL", ar)).toContain(ar ? "لا شيء." : "None.");
    }
  });

  test("the real entry, against a server that answers badly", async () => {
    let reply = () => Response.json({ project: "p", items: [{ num: 32, tag: "todo", content: "real item" }] });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/ping") return new Response("ok");
      if (pathname === "/api/daemon-id") return Response.json({});
      if (pathname === "/api/inject") return Response.json({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "BASE" } });
      return reply();
    } });
    const run = async () => {
      const p = Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "..", "scripts", "codex-hook.ts"), "inject"],
        env: { ...process.env, DEVLOG_PORT: String(srv.port), DEVLOG_LANG: "en" }, stdout: "pipe",
        stdin: new Blob([JSON.stringify({ hook_event_name: "SessionStart", session_id: "c", cwd: import.meta.dir })]),
      });
      return JSON.parse(await new Response(p.stdout).text()).hookSpecificOutput.additionalContext as string;
    };
    try {
      expect(await run()).toContain("#32");
      for (const bad of [() => Response.json({ error: "busy" }, { status: 503 }), () => Response.json({}), () => Response.json({ items: [], reason: "cwd-mismatch" })]) {
        reply = bad;
        const text = await run();
        expect(text).toContain("BASE");
        expect(text).not.toContain("None.");
        expect(text).toContain("could not be read");
      }
    } finally { srv.stop(true); }
  }, 20_000);
});
