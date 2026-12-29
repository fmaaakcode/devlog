// Messages between projects (src/inbox.ts) and the specialist role — pure logic.
// The invariant under test throughout: a message is a CLAIM. It touches nothing in
// the receiver's record until the receiver accepts it, and it never goes to a
// folder the sender did not unambiguously name.

import { describe, test, expect } from "bun:test";
import {
  acceptMessage, handleInboxTag, inboxCounts, inboxView, lastNewsAt, mailLog, markInboxSeen, outcomeOf, rejectMessage, resolveTarget, untoldWork, waitingMail, MESSAGES_PER_BATCH,
} from "../src/inbox";
import { parseRole, setRole } from "../src/project-role";
import { openBugs, openSecurity, openTodos, assignNum } from "../src/data";
import { detectReleaseOpenItems } from "../src/tags-service";
import { purgeProjectData } from "../src/maintenance";
import { renameProjectData } from "../src/project-rename";
import { applyPreservedScan } from "../src/scanner";
import { claimWatch, holdsWatch, recordWake, WAKES_PER_HOUR, wakeText } from "../src/mail-wait";
import { buildContext, inboxLine, newMailLine } from "../src/inject";
import { parseTags, nearMissTags } from "../src/tag-parser";
import { primerFor } from "../src/primer";
import { redactSecrets } from "../src/secret-redact";
import type { DevLogData, ProjectProfile } from "../src/types";

const profile = (name: string, path: string, extra: Partial<ProjectProfile> = {}): ProjectProfile =>
  ({ name, path, id: `id-${name}`, description: "", blueprint: [], language: "", framework: "", libraries: [], files: {}, directories: [], totalFiles: 0, lastScan: "", ...extra }) as ProjectProfile;

function world(): DevLogData {
  return {
    projects: {
      helper: profile("helper", "X:/helper", { nextItemNum: 10 }),
      github: profile("github", "X:/github"),
      router: profile("router", "X:/router"),
    },
    events: [], tags: [], plans: [], worklog: [], injections: [], injectionConfig: {},
    projectInjectionConfigs: {}, descendants: [], rejections: [], messages: [],
  };
}
const send = (d: DevLogData, tag: string, content: string, from = "github", sentSoFar = 0) =>
  handleInboxTag({ tag, content, data: d, project: from, sentSoFar });
const reasons = (d: DevLogData) => (d.rejections || []).map(r => r.reason);

describe("parsing", () => {
  test("a head carries its receiver: name, path, spaces, balanced parentheses", () => {
    const tags = parseTags("-(to:helper) a\n-(fyi:D:\\work\\New folder (2)) b\n-(to:msa3d al moder) c\n-(accept) #3 bug\n-(reject) #4 why");
    expect(tags.map(t => [t.tag, t.content])).toEqual([
      ["to:helper", "a"], ["fyi:D:\\work\\New folder (2)", "b"], ["to:msa3d al moder", "c"], ["accept", "#3 bug"], ["reject", "#4 why"],
    ]);
  });
  test("a message ends the previous body, and a quoted one is not a message", () => {
    expect(parseTags("-(note) n\n-(to:helper) m").map(t => t.content)).toEqual(["n", "m"]);
    expect(parseTags("`-(to:helper) example`")).toEqual([]);
  });
  test("a valid head is never reported as a typo", () => {
    expect(nearMissTags("-(to:do) x\n-(fyi:tod) y")).toEqual([]);
  });
  test.each([
    ["specialist: رفع المشاريع", { kind: "specialist", desc: "رفع المشاريع" }],
    ["مختص: رفع المشاريع", { kind: "specialist", desc: "رفع المشاريع" }],
    ["specialist", { kind: "specialist" }],
    ["project", null], ["مشروع", null],
    ["specialists of all kinds", "invalid"], ["boss", "invalid"],
  ])("role %p", (input, want) => { expect(parseRole(input as string)).toEqual(want as never); });
});

describe("the receiver is never guessed", () => {
  test("a unique name, any case, or an exact path", () => {
    const { projects } = world();
    expect(resolveTarget(projects, "Helper")).toEqual({ ok: true, name: "helper" });
    expect(resolveTarget(projects, "x:\\helper\\")).toEqual({ ok: true, name: "helper" });
  });
  test("two live folders with one name: nothing sent, both paths offered; the path then works", () => {
    const d = world();
    d.projects["helper-2"] = profile("helper-2", "X:/work/helper");
    expect(send(d, "to:helper", "x").events).toEqual([]);
    expect(d.messages).toEqual([]);
    expect(reasons(d)).toEqual(["inbox-ambiguous"]);
    expect(d.rejections?.[0].detail).toContain("X:/work/helper");
    expect(send(d, "to:X:/work/helper", "x").events[0].project).toBe("helper-2");
    expect(send(d, "to:helper-2", "y").events[0].project).toBe("helper-2");
  });
  test("a namesake whose folder is gone does not make the live one ambiguous", () => {
    const d = world();
    d.projects["helper-2"] = profile("helper-2", "X:/old/helper", { disconnectedSince: "2026-01-01T00:00:00Z" });
    expect(resolveTarget(d.projects, "helper")).toEqual({ ok: true, name: "helper" });
  });
  test("an unknown name is refused with near names; so is the project itself", () => {
    const d = world();
    send(d, "to:helpr", "x");
    send(d, "to:github", "x");
    expect(reasons(d)).toEqual(["inbox-unknown", "inbox-self"]);
    expect(d.rejections?.[0].detail).toContain("X:/helper");
    expect(d.messages).toEqual([]);
  });
});

describe("sending", () => {
  test("a waiting report opens nothing and blocks no release", () => {
    const d = world();
    send(d, "to:helper", "ثغرة خطيرة");
    expect(d.messages?.[0]).toMatchObject({ kind: "report", status: "pending", num: 10, from: { name: "github" }, to: { name: "helper" } });
    expect(d.tags).toEqual([]);
    expect(detectReleaseOpenItems(d, "helper", [])).toBeNull();
  });
  test("its number is reserved in the receiver's sequence even if the counter rewinds", () => {
    const d = world();
    send(d, "to:helper", "x");
    d.projects.helper.nextItemNum = 0;
    expect(assignNum(d, "helper")).toBe(11);
  });
  test("the same text twice is one message", () => {
    const d = world();
    for (const _ of [1, 2]) { send(d, "to:helper", "x"); send(d, "fyi:helper", "news"); }
    expect(d.messages?.length).toBe(2);
    expect(reasons(d)).toEqual([]);
  });
  test("a report the receiver rejected is not sent again — its reason comes back", () => {
    const d = world();
    send(d, "to:helper", "ملف ناقص");
    rejectMessage(d, "helper", 10, "مستثنى عمدًا");
    send(d, "to:helper", "ملف ناقص");
    expect(d.messages?.length).toBe(1);
    expect(d.rejections?.at(-1)?.detail).toContain("مستثنى عمدًا");
  });
  test("a fixed defect that came back IS a new report", () => {
    const d = world();
    send(d, "to:helper", "x");
    acceptMessage(d, "helper", 10, "bug");
    send(d, "to:helper", "x");
    expect(d.messages?.length).toBe(1);          // still open: an echo
    d.tags.push({ id: "c", project: "helper", tag: "bug fix", content: "#10", timestamp: "2099-01-01T00:00:00Z" });
    send(d, "to:helper", "x");
    expect(d.messages?.length).toBe(2);
  });
  test("secrets are redacted, long text is cut, a flood and an empty text are refused", () => {
    const d = world();
    send(d, "to:helper", `API_TOKEN=abcdef1234567890abcdef ${"a ".repeat(2000)}`);
    expect(d.messages?.[0].text).not.toContain("abcdef1234567890");
    expect(d.messages?.[0].text.length).toBeLessThanOrEqual(1501);
    send(d, "to:helper", "y", "github", MESSAGES_PER_BATCH);
    send(d, "to:helper", "[report: only a doc]");
    expect(reasons(d)).toEqual(["inbox-flood", "inbox-empty"]);
  });
});

describe("answering", () => {
  test.each([["bug", openBugs], ["todo", openTodos], ["security", openSecurity]] as const)("accept as %s opens an item under the SAME number", (as, open) => {
    const d = world();
    send(d, "to:helper", "سطر\nوتفصيل");
    const r = acceptMessage(d, "helper", 10, as);
    expect("event" in r).toBe(true);
    expect(open(d.tags)).toMatchObject([{ num: 10, project: "helper", context: "سطر\nوتفصيل" }]);
    expect(open(d.tags)[0].content).toMatch(/^سطر وتفصيل \(.+ github\)$/);
  });
  test("accept needs a kind, reject a reason; a refusal changes nothing", () => {
    const d = world();
    send(d, "to:helper", "x");
    handleInboxTag({ tag: "accept", content: "#10", data: d, project: "helper", sentSoFar: 0 });
    handleInboxTag({ tag: "reject", content: "#10", data: d, project: "helper", sentSoFar: 0 });
    handleInboxTag({ tag: "accept", content: "bug", data: d, project: "helper", sentSoFar: 0 });
    handleInboxTag({ tag: "accept", content: "#99 bug", data: d, project: "helper", sentSoFar: 0 });
    expect(reasons(d)).toEqual(["inbox-form", "inbox-form", "inbox-form", "inbox-no-match"]);
    expect(d.messages?.[0].status).toBe("pending");
    expect(d.tags).toEqual([]);
  });
  test("only the receiver may answer, and only once", () => {
    const d = world();
    send(d, "to:helper", "x");
    expect(acceptMessage(d, "github", 10, "bug")).toMatchObject({ error: "inbox-no-match" });
    acceptMessage(d, "helper", 10, "bug");
    expect(rejectMessage(d, "helper", 10, "no")).toMatchObject({ error: "inbox-answered" });
    expect(d.tags.length).toBe(1);
  });
});

describe("the sender learns what happened", () => {
  test("waiting → accepted → fixed → shipped in a version", () => {
    const d = world();
    send(d, "to:helper", "x");
    const m = d.messages![0];
    expect(outcomeOf(d, m).state).toBe("pending");
    acceptMessage(d, "helper", 10, "bug");
    expect(outcomeOf(d, m).state).toBe("accepted");
    d.tags.push({ id: "c", project: "helper", tag: "bug fix", content: "#10", cause: "مهلة قصيرة", timestamp: "2099-01-01T00:00:00Z" });
    expect(outcomeOf(d, m)).toEqual({ state: "fixed", settled: true, detail: "مهلة قصيرة", at: d.tags.at(-1)?.timestamp as string });
    d.tags.push({ id: "r", project: "helper", tag: "release", content: "v3.85.1 — إصلاح", timestamp: "2099-01-02T00:00:00Z" });
    expect(outcomeOf(d, m).version).toBe("v3.85.1");
  });
  test("answers count as new until read, and a later step is new again", async () => {
    const d = world();
    send(d, "to:helper", "x");
    expect(inboxCounts(d, "github").answers).toBe(0);
    acceptMessage(d, "helper", 10, "todo");
    expect(inboxCounts(d, "github").answers).toBe(1);
    markInboxSeen(d, "github", await inboxView(d, "github"));
    expect(inboxCounts(d, "github").answers).toBe(0);
    d.tags.push({ id: "c", project: "helper", tag: "done", content: "#10", timestamp: "2099-01-01T00:00:00Z" });
    expect(inboxCounts(d, "github").answers).toBe(1);
  });
  test("news is shown until read; a report outlives reading", async () => {
    const d = world();
    send(d, "to:helper", "x");
    send(d, "fyi:helper", "نُشرت v3.85.0");
    expect(inboxCounts(d, "helper")).toMatchObject({ reports: 1, news: 1, senders: ["github"] });
    markInboxSeen(d, "helper", await inboxView(d, "helper"));
    expect(inboxCounts(d, "helper")).toMatchObject({ reports: 1, news: 0 });
  });
  test("the page's list keeps what was read or answered, on both sides", async () => {
    const d = world();
    send(d, "to:helper", "x");
    send(d, "fyi:helper", "published");
    acceptMessage(d, "helper", 10, "todo");
    markInboxSeen(d, "helper", await inboxView(d, "helper"));
    expect(mailLog(d, "helper").map(m => [m.kind, m.from, m.to, m.incoming, m.outcome?.state])).toEqual([
      ["fyi", "github", "helper", true, undefined], ["report", "github", "helper", true, "accepted"],
    ]);
    expect(mailLog(d, "github").map(m => m.incoming)).toEqual([false, false]);
    expect(mailLog(d, "router")).toEqual([]);
  });
  test("the news dot: news for the receiver, an answer for the sender, never a waiting report", () => {
    const d = world();
    send(d, "to:helper", "x");
    expect([lastNewsAt(d, "helper"), lastNewsAt(d, "github")]).toEqual([null, null]);
    rejectMessage(d, "helper", 10, "intended");
    expect(lastNewsAt(d, "helper")).toBeNull();
    expect(lastNewsAt(d, "github")).toBe(d.messages?.[0].resolvedAt as string);
    send(d, "fyi:helper", "published");
    expect(lastNewsAt(d, "helper")).toBe(d.messages?.[1].timestamp as string);
  });
  test("the bracket's signal: any mail nobody dealt with, quiet once it is", async () => {
    const d = world();
    expect(waitingMail(d, "helper")).toEqual({ n: 0, at: null });
    send(d, "to:helper", "x");
    send(d, "fyi:helper", "published");
    expect(waitingMail(d, "helper")).toEqual({ n: 2, at: d.messages?.[1].timestamp as string });
    expect(waitingMail(d, "github").n).toBe(0);
    markInboxSeen(d, "helper", await inboxView(d, "helper"));
    rejectMessage(d, "helper", 10, "intended");
    expect(waitingMail(d, "helper").n).toBe(0);
    expect(waitingMail(d, "github")).toEqual({ n: 1, at: d.messages?.[0].resolvedAt as string });
  });
  test("waking a silent session: opt-in, once per message for the whole project, capped, and it says to stop", () => {
    const d = world();
    const t0 = Date.now() - 60_000;
    send(d, "to:helper", "build <b>failed</b>");
    expect(wakeText(d, "helper", "s", t0)).toBe("");       // default: with the next prompt
    d.injectionConfig = { mailAlert: "now" };
    expect(wakeText(d, "helper", "s", Date.now() + 5_000)).toBe("");   // older than the wait
    const text = wakeText(d, "helper", "s", t0);
    expect(text).toContain("report #10 from github: «build ‹b›failed‹/b›»");
    expect(text).toContain("STOP");
    recordWake(d, "helper", "s", text);
    expect(wakeText(d, "helper", "s", t0)).toBe("");
    expect(wakeText(d, "helper", "other-session", t0)).toBe("");
    expect(newMailLine(d, "helper", "s")).toBe("");        // nor again with the next prompt
    d.injections = Array.from({ length: WAKES_PER_HOUR }, (_, i) => ({ id: `${i}`, project: "helper", type: "MailWake", content: "", chars: 0, session_id: "s", timestamp: new Date(t0 - i * 1000).toISOString() }));
    expect(wakeText(d, "helper", "s", t0)).toBe("");
    d.injections.pop();
    expect(wakeText(d, "helper", "s", t0)).toContain("github");
  });
  test("the sender is woken by the answer, with its reason", () => {
    const d = world();
    send(d, "to:helper", "x");
    d.injectionConfig = { mailAlert: "now" };
    expect(wakeText(d, "github", "g", Date.now() - 60_000)).toBe("");
    rejectMessage(d, "helper", 10, "intended");
    expect(wakeText(d, "github", "g", Date.now() - 60_000)).toContain("helper rejected your report #10: «intended»");
  });
  test("off = the page only: no line at the start, none with a prompt, no wake", () => {
    const d = world();
    d.injections = [{ id: "i", project: "helper", type: "SessionStart", content: "", chars: 0, session_id: "s", timestamp: new Date(Date.now() - 60_000).toISOString() }];
    send(d, "to:helper", "x");
    expect(newMailLine(d, "helper", "s")).toContain("github");
    expect(buildContext(d, "helper", "SessionStart", {})).toContain("Inbox");
    d.projectInjectionConfigs = { helper: { mailAlert: "off" } };
    expect(newMailLine(d, "helper", "s")).toBe("");
    expect(buildContext(d, "helper", "SessionStart", {})).not.toContain("Inbox");
    expect(wakeText(d, "helper", "s", 1)).toBe("");
  });
  test("a later reply's watcher takes the session over; the old one cannot take it back", () => {
    expect(claimWatch("w1", "a", false, 100)).toBe(100);
    expect(claimWatch("w1", "a", true, 200)).toBe(100);
    expect(claimWatch("w1", "b", false, 300)).toBe(100);   // the baseline survives
    expect(holdsWatch("w1", "a")).toBe(false);
    expect(claimWatch("w1", "a", true, 400)).toBeNull();
    expect(claimWatch("w2", "a", true, 500)).toBe(500);    // the server restarted
  });
  test("a specialist that told nobody is reminded; an ordinary project never is", () => {
    const d = world();
    const work = [{ tag: "note" }];
    expect(untoldWork(d, "github", work, "s1")).toBe(false);
    setRole(d, "github", { kind: "specialist" });
    expect(untoldWork(d, "github", work, "s1")).toBe(true);
    expect(untoldWork(d, "github", [{ tag: "desc" }], "s1")).toBe(false);
    send(d, "fyi:helper", "published");
    for (const m of d.messages || []) m.session_id = "s1";
    expect(untoldWork(d, "github", work, "s1")).toBe(false);
    expect(untoldWork(d, "github", work, "s2")).toBe(true);
  });
  test("an open session hears only of mail newer than its last injection", () => {
    const d = world();
    const injected = (at: number) => { d.injections = [{ id: "i", project: "helper", type: "SessionStart", content: "", chars: 0, session_id: "s", timestamp: new Date(at).toISOString() }]; };
    send(d, "fyi:helper", "published");
    expect(newMailLine(d, "helper", "s")).toBe("");      // no baseline: SessionStart says it
    injected(Date.now() - 60_000);
    expect(newMailLine(d, "helper", "s")).toContain("github");
    injected(Date.now() + 60_000);
    expect(newMailLine(d, "helper", "s")).toBe("");      // already told
  });
});

describe("one quiet line", () => {
  test("a count and the sender — never the text; nothing when empty", () => {
    const d = world();
    expect(inboxLine(d, "helper")).toBe("");
    send(d, "to:helper", "SECRET-BODY");
    const line = inboxLine(d, "helper");
    expect(line).toContain("github");
    expect(line).not.toContain("SECRET-BODY");
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(300);
  });
});

describe("it survives the life of a project", () => {
  test("renaming either end keeps the message", async () => {
    const d = world();
    send(d, "to:helper", "x");
    renameProjectData(d, "helper", "devlog");
    renameProjectData(d, "github", "uploader");
    expect((await inboxView(d, "devlog")).incoming).toMatchObject([{ from: "uploader", num: 10 }]);
    expect((await inboxView(d, "uploader")).outgoing).toMatchObject([{ to: "devlog" }]);
  });
  test("a rescan keeps the role", () => {
    const d = world();
    d.projects.github.role = { kind: "specialist", desc: "رفع" };
    applyPreservedScan(d, "github", profile("github", "X:/github", { id: undefined }));
    expect(d.projects.github).toMatchObject({ id: "id-github", role: { kind: "specialist", desc: "رفع" } });
  });
  test("purging the receiver drops its messages; purging the sender does not", () => {
    const d = world();
    send(d, "to:helper", "a");
    send(d, "to:router", "b");
    purgeProjectData(d, new Set(["router"]));
    delete d.projects.router;
    purgeProjectData(d, new Set(["github"]));
    delete d.projects.github;
    expect(d.messages?.map(m => m.text)).toEqual(["a"]);
    expect(inboxCounts(d, "helper").senders).toEqual(["github"]);
  });
});

describe("specialist instructions", () => {
  test.each(["en", "ar"] as const)("%s: no release, feature or library duty, no 'git is not yours', but the duty to send", lang => {
    const p = primerFor("SessionStart", { plugin: true, lang, specialist: true });
    const ordinary = primerFor("SessionStart", { plugin: true, lang });
    for (const gone of ["-(release)", "-(feature)", "-(ask:lib)"]) { expect(p).not.toContain(gone); expect(ordinary).toContain(gone); }
    expect(p).not.toMatch(/never your job|ليست مهمتك/);
    expect(p).toMatch(/SPECIALIST|مختص/);
    expect(ordinary).not.toMatch(/SPECIALIST|هذا المجلد مختص/);
    expect(p).toContain("-(bug found)");
  });
});

describe("redaction covers environment-style names", () => {
  test.each(["GITHUB_TOKEN=abcdef123456", "DB_PASSWORD: hunter22", "MY-APP_API_KEY=zzz111"])("%s", s => {
    expect(redactSecrets(s)).toMatch(/^[A-Z_-]+\s*[=:]\s*\[redacted\]$/);
  });
});

test("the page's inbox and role buttons carry the API token", async () => {
  const src = await Bun.file(new URL("../assets/dashboard-inbox.js", import.meta.url)).text();
  const posts = src.match(/method: "POST"[^\n]*/g) ?? [];
  expect(posts.length).toBeGreaterThan(0);
  for (const p of posts) expect(p).toContain("destructiveHeaders()");
});
