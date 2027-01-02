// Unit test for the closed-item resolver (src/closed-items.ts) — the inverse of
// the open-item resolver that powers `-(ask:closed)`. Pins: (1) closed openers
// surface with the correct closer tag + timestamp, (2) still-open items never
// appear, (3) type-matched closure (a `-(done) #N` doesn't "close" a bug), (4)
// plan steps closed by `-(done) #N` carry the closer timestamp, (5) sort is
// most-recently-closed first. Sourced from existing tags — no new storage.

import { describe, test, expect } from "bun:test";
import { closedItems } from "../src/closed-items";
import { openTodos } from "../src/data";
import type { DevLogData, TagEntry, PlanEntry, PlanStep, ProjectProfile } from "../src/types";

const PROJ = "fixture-proj";
let _id = 0;
function tag(tagName: string, content: string, extra: Partial<TagEntry> = {}): TagEntry {
  return { id: `t${_id++}`, project: PROJ, tag: tagName, content, timestamp: "2026-06-01T00:00:00Z", ...extra };
}

function fixtureTags(): TagEntry[] {
  return [
    tag("todo", "open todo alpha", { num: 1 }),                        // open
    tag("todo", "closed by text beta", { num: 2 }),
    tag("done", "closed by text beta", { timestamp: "2026-06-02T10:00:00Z" }), // text closure of #2
    tag("todo", "closed by number gamma", { num: 3 }),
    tag("done", "#3 shipped in abc123", { timestamp: "2026-06-05T08:30:00Z" }), // #N closure of #3
    tag("bug found", "closed bug delta", { num: 4 }),
    tag("bug fix", "#4", { timestamp: "2026-06-03T12:00:00Z" }),        // closes bug #4
    tag("security:own", "open own-sec epsilon", { num: 5 }),           // open
    tag("security:dep", "closed dep-sec zeta", { num: 6 }),
    tag("security fix", "#6", { timestamp: "2026-06-04T09:00:00Z" }),   // closes sec #6
    tag("done", "#4"),                                                  // type-mismatch: done can't close a bug
  ];
}

function minimalProfile(): ProjectProfile {
  return {
    name: PROJ, path: "", description: "", blueprint: [], language: "TypeScript",
    framework: "", libraries: [], files: {}, directories: [], totalFiles: 0,
    lastScan: "2026-06-01T00:00:00Z",
  } as ProjectProfile;
}

function baseData(tags: TagEntry[], plans: PlanEntry[] = []): DevLogData {
  return {
    projects: { [PROJ]: minimalProfile() },
    events: [], tags, plans, worklog: [], injections: [],
    projectInjectionConfigs: {}, descendants: [], migrations: {},
  } as unknown as DevLogData;
}

describe("closedItems resolver (src/closed-items.ts)", () => {
  test("closed openers surface with their closer tag + timestamp; open ones don't", () => {
    const items = closedItems(baseData(fixtureTags()), PROJ);
    const byNum = new Map(items.map(it => [it.num, it]));

    // Open items are absent.
    expect(byNum.has(1)).toBe(false); // open todo
    expect(byNum.has(5)).toBe(false); // open security:own

    // #2 closed by text → done, timestamp preserved.
    expect(byNum.get(2)?.closedBy).toBe("done");
    expect(byNum.get(2)?.closedAt).toBe("2026-06-02T10:00:00Z");

    // #3 closed by #N → done, with the trailing-text closer's timestamp.
    expect(byNum.get(3)?.closedBy).toBe("done");
    expect(byNum.get(3)?.closedAt).toBe("2026-06-05T08:30:00Z");

    // #6 security closed by security fix.
    expect(byNum.get(6)?.closedBy).toBe("security fix");
    expect(byNum.get(6)?.closedAt).toBe("2026-06-04T09:00:00Z");
  });

  test("closure is type-matched: bug #4 is closed by bug fix, not by the stray done #4", () => {
    const items = closedItems(baseData(fixtureTags()), PROJ);
    const bug = items.find(it => it.num === 4);
    expect(bug?.kind).toBe("bug found");
    expect(bug?.closedBy).toBe("bug fix");             // NOT "done"
    expect(bug?.closedAt).toBe("2026-06-03T12:00:00Z");
    // And the todo resolver agrees the todo set is unaffected by the stray done #4.
    expect(openTodos(fixtureTags()).map(t => t.num).sort()).toEqual([1]);
  });

  test("a bug withdrawn by -(dropped) #N carries its closer + timestamp (#1002)", () => {
    // `dropped` closes BOTH todos and bugs. The closer index used to file it
    // under the first opener it can close (todo) only, so a dropped bug showed
    // up closed (the open resolver agreed) but with no closer and no date.
    const tags = [
      tag("bug found", "not a defect after all", { num: 9 }),
      tag("dropped", "#9 collapsed premise", { timestamp: "2026-06-08T11:00:00Z" }),
    ];
    const it = closedItems(baseData(tags), PROJ).find(x => x.num === 9);
    expect(it?.kind).toBe("bug found");
    expect(it?.closedBy).toBe("dropped");
    expect(it?.closedAt).toBe("2026-06-08T11:00:00Z");
    expect(it?.closerText).toBe("#9 collapsed premise");
  });

  test("sorted most-recently-closed first", () => {
    const items = closedItems(baseData(fixtureTags()), PROJ).filter(it => it.closedAt);
    const times = items.map(it => it.closedAt);
    const sorted = [...times].sort().reverse();
    expect(times).toEqual(sorted);
  });

  test("plan steps: closed by -(done) #N carry the closer timestamp; open steps are absent", () => {
    const steps: PlanStep[] = [
      { text: "step one done", completed: false, num: 10 },
      { text: "step two open", completed: false, num: 11 },
      { text: "step three checkbox-complete", completed: true, num: 12 },
    ];
    const plan: PlanEntry = {
      id: "p1", project: PROJ, title: "my plan", steps, file_path: "/plans/my.md",
      timestamp: "2026-06-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z",
    };
    const tags = [tag("done", "#10", { timestamp: "2026-06-06T07:00:00Z" })];
    const items = closedItems(baseData(tags, [plan]), PROJ);
    const byNum = new Map(items.map(it => [it.num, it]));

    expect(byNum.get(10)?.kind).toBe("plan-step");
    expect(byNum.get(10)?.closedBy).toBe("done");
    expect(byNum.get(10)?.closedAt).toBe("2026-06-06T07:00:00Z");
    expect(byNum.get(10)?.planTitle).toBe("my plan");

    expect(byNum.has(11)).toBe(false); // still open

    // Checkbox-completed step: closed, but no closer tag → no timestamp.
    expect(byNum.get(12)?.closedBy).toBe("plan-complete");
    expect(byNum.get(12)?.closedAt).toBeUndefined();
  });

  test("dropped plan step surfaces via the text its closer was rewritten to (#410/#399)", () => {
    // resolveClosureNumber rewrites `-(dropped) #20` to the step's TEXT, so the
    // stored closer carries no leading #N — it must be matched by text, and the
    // step must be archived (dropped:true) not spliced away, or ask:closed never
    // sees it at all (the pre-#410 gap).
    const steps: PlanStep[] = [{ text: "archived step", completed: false, dropped: true, num: 20 }];
    const plan: PlanEntry = {
      id: "p2", project: PROJ, title: "drop plan", steps, file_path: "/plans/d.md",
      timestamp: "2026-06-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z",
    };
    const tags = [tag("dropped", "archived step", { timestamp: "2026-06-07T09:00:00Z" })];
    const it = closedItems(baseData(tags, [plan]), PROJ).find(i => i.num === 20);
    expect(it?.kind).toBe("plan-step");
    expect(it?.closedBy).toBe("dropped");
    expect(it?.closedAt).toBe("2026-06-07T09:00:00Z");
    expect(it?.planTitle).toBe("drop plan");
  });

  // #1303: closers are stored with their item's TEXT, so two items sharing a
  // text shared one key, and both reported the NEWEST closure.
  test("two items with the same text each keep their own closure", () => {
    const text = "open the port on the local network";
    const tags = [
      tag("todo", text, { num: 309, timestamp: "2026-10-02T01:48:00Z" }),
      tag("done", text, { id: "c1", timestamp: "2026-10-02T03:33:00Z" }),
      tag("todo", text, { num: 316, timestamp: "2026-10-02T03:34:00Z" }),
      tag("done", text, { id: "c2", timestamp: "2026-10-02T03:36:00Z" }),
    ];
    const byNum = new Map(closedItems(baseData(tags), PROJ).map(i => [i.num, i]));
    expect(byNum.get(309)?.closerId).toBe("c1");
    expect(byNum.get(316)?.closerId).toBe("c2");
  });

  test("both open, then closed one after the other: paired in order", () => {
    const text = "same text twice";
    const tags = [
      tag("todo", text, { num: 1, timestamp: "2026-10-01T00:00:00Z" }),
      tag("todo", text, { num: 2, timestamp: "2026-10-01T01:00:00Z" }),
      tag("done", text, { id: "c1", timestamp: "2026-10-02T00:00:00Z" }),
      tag("done", text, { id: "c2", timestamp: "2026-10-03T00:00:00Z" }),
    ];
    const byNum = new Map(closedItems(baseData(tags), PROJ).map(i => [i.num, i]));
    expect(byNum.get(1)?.closerId).toBe("c1");
    expect(byNum.get(2)?.closerId).toBe("c2");
  });

  test("one closer that text-closed both items serves both", () => {
    const text = "closed once for two";
    const tags = [
      tag("todo", text, { num: 1, timestamp: "2026-10-01T00:00:00Z" }),
      tag("todo", text, { num: 2, timestamp: "2026-10-01T01:00:00Z" }),
      tag("done", text, { id: "c1", timestamp: "2026-10-02T00:00:00Z" }),
    ];
    const items = closedItems(baseData(tags), PROJ);
    expect(items.map(i => i.closerId)).toEqual(["c1", "c1"]);
  });

  test("empty when nothing is closed", () => {
    const tags = [tag("todo", "just open", { num: 1 })];
    expect(closedItems(baseData(tags), PROJ)).toEqual([]);
  });
});

// External review, batch 58 #2: a later text closer with the same words took over an
// item that had been closed by its own number.
describe("a closure recorded by number is never re-told by a later text", () => {
  const WORDS = "prepare quarterly invoice export";
  const day = (d: number) => `2026-06-0${d}T00:00:00Z`;
  const planOf = (step: Partial<PlanStep>): PlanEntry => ({
    id: "p", project: PROJ, title: "pp", file_path: "x.md", timestamp: day(3), updatedAt: day(3),
    steps: [{ text: WORDS, completed: false, num: 2, ...step }],
  });
  const how = (tags: TagEntry[], plans: PlanEntry[]) =>
    closedItems({ tags, plans, projects: { [PROJ]: minimalProfile() } } as unknown as DevLogData, PROJ)
      .map(c => [c.num, c.closedBy, c.closedAt]).sort((a, b) => Number(a[0]) - Number(b[0]));

  for (const [name, closer] of [
    ["recorded numbers", tag("done", WORDS, { closes: [1], timestamp: day(2) })],
    ["an older row with #N in its text", tag("done", "#1 shipped", { timestamp: day(2) })],
  ] as const) {
    test(`${name}: the task keeps its verb and date when a plan step is dropped by text`, () => {
      expect(how([tag("todo", WORDS, { num: 1 }), closer, tag("dropped", WORDS, { timestamp: day(4) })], [planOf({ dropped: true })]))
        .toEqual([[1, "done", day(2)], [2, "dropped", day(4)]]);
    });
  }

  test("a step ticked in its file is not called dropped because a task with its words was", () => {
    expect(how([tag("todo", WORDS, { num: 1, timestamp: day(4) }), tag("dropped", WORDS, { timestamp: day(5) })], [planOf({ completed: true })]))
      .toEqual([[1, "dropped", day(5)], [2, "plan-complete", undefined]]);
  });

  test("a number written before the item existed does not date its closure", () => {
    expect(how([tag("bug fix", "#1 another thing", { timestamp: day(1) }), tag("bug found", WORDS, { num: 1, timestamp: day(2) }), tag("bug fix", WORDS, { timestamp: day(4) })], []))
      .toEqual([[1, "bug fix", day(4)]]);
  });

  test("text closers still serve items nobody closed by number", () => {
    expect(how([tag("todo", WORDS, { num: 1 }), tag("done", WORDS, { timestamp: day(4) })], [planOf({ completed: true })]))
      .toEqual([[1, "done", day(4)], [2, "done", day(4)]]);
  });
});
