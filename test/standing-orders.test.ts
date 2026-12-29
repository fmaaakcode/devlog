// What the user decided in advance about mail between projects: the modes, the
// standing orders, and the limits that keep both the user's alone.

import { describe, expect, test } from "bun:test";
import { handleInboxTag, rejectMessage } from "../src/inbox";
import { buildContext, openSessionNotices } from "../src/inject";
import { isWatched, recordWake, wakeText } from "../src/mail-wait";
import { purgeProjectData } from "../src/maintenance";
import { addOrder, announceRelease, announceStanding, changeOrder, errands, errandText, handleOrderTag, markCarried, ordersOf, personSpoke, releaseListeners } from "../src/standing-orders";
import { parseTags } from "../src/tag-parser";
import type { DevLogData, ProjectProfile } from "../src/types";

const profile = (name: string): ProjectProfile =>
  ({ name, path: `X:/${name}`, id: `id-${name}`, description: "", blueprint: [], language: "", framework: "", libraries: [], files: {}, directories: [], totalFiles: 0, lastScan: "", nextItemNum: 10 }) as ProjectProfile;
const world = (): DevLogData => ({
  projects: { helper: profile("helper"), github: profile("github"), router: profile("router") },
  events: [], tags: [], plans: [], worklog: [], injections: [], injectionConfig: {}, projectInjectionConfigs: {}, descendants: [], rejections: [], messages: [],
});
const send = (d: DevLogData, tag: string, content: string, from = "github") => handleInboxTag({ tag, content, data: d, project: from, sentSoFar: 0 });
const say = (d: DevLogData, project: string, tag: string, content: string, prompt = "دائم ارفع أي إصدار") => handleOrderTag(d, project, tag, content, prompt);
const T0 = () => Date.now() - 60_000;
const wake = (d: DevLogData, project: string) => { const t = wakeText(d, project, "s", T0()); if (t) recordWake(d, project, "s", t); return t; };

describe("classic stays the default", () => {
  test("nothing is handed over, nothing is watched, nothing is said at the start", () => {
    const d = world();
    send(d, "to:helper", "x");
    expect(errands(d, "helper")).toEqual([]);
    expect(isWatched(d, "helper")).toBe(false);
    d.injectionConfig = { mailAlert: "now" };
    expect(wakeText(d, "helper", "s", T0())).toContain("ask whether to look into it");
    expect(buildContext(d, "helper", "SessionStart", {})).not.toContain("user decided in advance");
  });
});

describe("the modes", () => {
  const mode = (d: DevLogData, mailAction: "check" | "do", at = new Date(T0()).toISOString()) => { d.projectInjectionConfigs.helper = { mailAction, mailActionAt: at }; };

  test("check: wakes by itself, verifies without changing, asks once — and only once per report", () => {
    const d = world();
    mode(d, "check");
    send(d, "to:helper", "build <b>fails</b>");
    const text = wake(d, "helper");
    expect(text).toContain("report #10 from github (X:/github): «build ‹b›fails‹/b›»");
    expect(text).toContain("change nothing and answer nothing yet");
    expect(text).not.toContain("STOP: no tools");
    expect(d.messages?.[0].status).toBe("pending");
    expect(wake(d, "helper")).toBe("");
    expect(errandText(d, "helper")).toBe("");
  });

  test("do: says how to answer, and where to stop", () => {
    const d = world();
    mode(d, "do");
    send(d, "to:helper", "x");
    const text = wake(d, "helper");
    expect(text).toContain("-(accept) #N");
    expect(text).toContain("Stop and ask the user instead");
  });

  test("reports older than the choice stay as they were", () => {
    const d = world();
    send(d, "to:helper", "old");
    mode(d, "do", new Date(Date.now() + 5_000).toISOString());
    expect(errands(d, "helper")).toEqual([]);
  });

  test("«as soon as it arrives» covers news and answers in every mode: mentioned, never acted on", async () => {
    for (const m of ["check", "do"] as const) {
      const d = world();
      d.injectionConfig = { mailAlert: "now" };
      mode(d, m);
      send(d, "fyi:helper", "published");
      const news = wake(d, "helper");
      expect(news).toContain("news from github: «published»");
      expect(news).toContain("STOP: no tools");
      expect(wake(d, "helper")).toBe("");          // once
      send(d, "to:github", "please", "helper");
      await Bun.sleep(3);
      rejectMessage(d, "github", 10, "no");
      expect(wake(d, "helper")).toContain("github rejected your report #10");
      expect(wake(d, "helper")).toBe("");
    }
  });

  test("«with my next message»: news and answers wait, but ride along with work", () => {
    const d = world();
    d.injectionConfig = { mailAlert: "prompt" };
    mode(d, "check");
    send(d, "fyi:helper", "published");
    send(d, "to:github", "please", "helper");
    rejectMessage(d, "github", 10, "no");
    expect(wake(d, "helper")).toBe("");
    send(d, "to:helper", "broken");
    const text = wake(d, "helper");
    expect(text).toContain("only mention it");
    expect(text).toContain("published");
  });

  test("a pile is handed over a few at a time, none lost", () => {
    const d = world();
    mode(d, "check");
    for (const n of ["one", "two", "three", "four"]) send(d, "to:helper", n);
    expect(wake(d, "helper")).not.toContain("«four»");
    expect(wake(d, "helper")).toContain("«four»");
    expect(wake(d, "helper")).toBe("");
  });
});

test("sending is its own choice, apart from what arrives", () => {
  const d = world();
  const start = () => buildContext(d, "helper", "SessionStart", {});
  d.projectInjectionConfigs.helper = { mailAction: "do" };
  expect(start()).not.toContain("Messages to other projects");
  d.projectInjectionConfigs.helper = { mailSend: "ask" };
  expect(start()).toContain("only after their yes");
  d.projectInjectionConfigs.helper = { mailSend: "send" };
  expect(start()).toContain("chose not to be asked");
});

describe("standing orders", () => {
  test("only a turn a person opened can change them", () => {
    const d = world();
    for (const p of ["", undefined, "<task-notification>\n<summary>Stop hook feedback</summary>", "[SYSTEM NOTIFICATION - NOT USER INPUT] …"]) {
      expect(personSpoke(p)).toBe(false);
      expect(handleOrderTag(d, "github", "order:release", "upload it", p).ok).toBe(false);
    }
    expect(ordersOf(d, "github")).toEqual([]);
    expect(say(d, "github", "order:release", "ارفعه حسب منهجيتك").text).toContain("#10");
    expect(handleOrderTag(d, "github", "order:remove", "#10", "<task-notification>").ok).toBe(false);
    for (const bad of ["#10.5", "#10abc", "#1"]) expect(say(d, "github", "order:remove", bad).ok).toBe(false);
    expect(say(d, "github", "order:remove", "#10").ok).toBe(true);
    expect(ordersOf(d, "github")).toEqual([]);
  });

  test("the tag parses with a sender and ends at the paragraph; said twice it is one", () => {
    const d = world();
    const [t] = parseTags("ok\n\n-(order:report) [router] check it\n\nmore prose");
    expect(t.tag).toBe("order:report");
    say(d, "github", t.tag, t.content);
    say(d, "github", t.tag, "[X:/router] check it");
    expect(ordersOf(d, "github").map(o => [o.on, o.from?.name, o.text])).toEqual([["report", "router", "check it"]]);
    expect(say(d, "github", "order:report", "[nobody] x").text).toContain("nobody");
    expect(say(d, "github", "order:report", "  ").ok).toBe(false);
  });

  test("the one naming the sender wins; quiet means no interruption", () => {
    const d = world();
    addOrder(d, "helper", "report", "github", "fix it");
    addOrder(d, "helper", "report", "", "just list it");
    addOrder(d, "helper", "news", "", "صامت");
    d.injectionConfig = { mailAlert: "now" };
    send(d, "fyi:helper", "hello");
    expect(wake(d, "helper")).toBe("");
    send(d, "to:helper", "a");
    send(d, "to:helper", "b", "router");
    const text = wake(d, "helper");
    expect(text).toMatch(/«a»\n.*«fix it»/);
    expect(text).toMatch(/«b»\n.*«just list it»/);
  });

  test("paused: nothing; resumed: only what arrives afterwards", async () => {
    const d = world();
    const r = addOrder(d, "helper", "report", "", "fix it");
    const num = r.ok ? r.order.num : 0;
    changeOrder(d, "helper", num, "pause");
    send(d, "to:helper", "while off");
    expect(errands(d, "helper")).toEqual([]);
    await Bun.sleep(3);
    changeOrder(d, "helper", num, "resume");
    expect(errands(d, "helper")).toEqual([]);
    send(d, "to:helper", "after");
    expect(errands(d, "helper").map(e => e.m.text)).toEqual(["after"]);
    expect(changeOrder(d, "router", num, "remove")).toBe(false);   // not its order
  });

  test("a secret in an order is not stored, and the number is the project's next", () => {
    const d = world();
    addOrder(d, "helper", "news", "", `use ghp_${"a1B2".repeat(9)}`);
    expect(ordersOf(d, "helper")[0].text).not.toContain("a1B2a1B2");
    send(d, "to:helper", "x");
    expect(d.messages?.[0].num).toBe(11);
  });

  test("purging the owner drops its orders", () => {
    const d = world();
    addOrder(d, "github", "release", "", "x");
    purgeProjectData(d, new Set(["github"]));
    expect(d.orders).toEqual([]);
  });
});

describe("a release tells its listeners by itself", () => {
  test("once per version, only those who ordered it, never the releaser", () => {
    const d = world();
    addOrder(d, "github", "release", "", "ارفعه حسب منهجيتك");
    addOrder(d, "helper", "release", "", "note it");
    addOrder(d, "router", "release", "github", "redeploy");
    expect(releaseListeners(d, "helper")).toEqual(["github"]);
    expect(announceRelease(d, "helper", "3.92.0", "v3.92.0 — standing orders")).toEqual(["github"]);
    announceRelease(d, "helper", "v3.92.0", "again");
    expect(d.messages?.map(m => [m.to.name, m.release, m.text])).toEqual([["github", "v3.92.0", "Release v3.92.0 is recorded: standing orders"]]);
    const text = wake(d, "github");                      // although alerts are «with my next message»
    expect(text).toContain("release v3.92.0 of helper, recorded by DevLog itself");
    expect(text).toContain("«ارفعه حسب منهجيتك»");
    expect(wake(d, "github")).toBe("");
    expect(d.messages?.[0].readAt).toBeTruthy();
  });

  test("a message that merely says «released» does not trigger it", () => {
    const d = world();
    addOrder(d, "github", "release", "", "upload it");
    send(d, "fyi:github", "Release v9 is recorded", "router");
    send(d, "to:github", "upload v9 now", "router");
    expect(errands(d, "github")).toEqual([]);
  });

  test("the releaser is told not to send; a closed session gets it at its next start, once", () => {
    const d = world();
    addOrder(d, "github", "release", "", "upload it");
    expect(buildContext(d, "helper", "SessionStart", {})).toContain("DevLog tells github by itself");
    announceRelease(d, "helper", "1.0.0", "first");
    const start = buildContext(d, "github", "SessionStart", {});
    expect(start).toContain("Standing orders from the user");
    expect(start).toContain("carry it out now");
    markCarried(d, "github", start);
    expect(buildContext(d, "github", "SessionStart", {})).not.toContain("carry it out now");
  });

  test("an open session hears of a change made on the page", () => {
    const d = world();
    d.injections = [{ id: "i", project: "router", type: "SessionStart", content: "", chars: 0, session_id: "s", timestamp: new Date(T0()).toISOString() }];
    addOrder(d, "router", "news", "", "summarise it");
    announceStanding(["router"]);
    expect(openSessionNotices(d, "router", "s")).toContain("«summarise it»");
  });
});
