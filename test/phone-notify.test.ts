// Phone notifications (ntfy): target resolution, message shape, the send
// contract (JSON to the server root, bearer token, fail-open), settings
// sanitizing, and the dashboard patch rules.

import { test, expect, describe } from "bun:test";
import {
  generateTopic, normalizeServer, validTopic, sanitizeSettings, resolveTarget, isActive,
  sendTo, securityMessage, releaseMessage, digestMessage, digestDue, DEFAULT_SETTINGS,
} from "../src/phone-notify";
import { applyPatch } from "../src/routes-notify";

const base = () => sanitizeSettings({});

describe("topic + server validation", () => {
  test("generated topics are unguessable and valid", () => {
    const a = generateTopic(), b = generateTopic();
    expect(a).toMatch(/^devlog-[a-z2-7]{20}$/);
    expect(a).not.toBe(b);
    expect(validTopic(a)).toBe(true);
  });
  test("topic rejects separators and empties", () => {
    for (const t of ["", "a/b", "a b", "x".repeat(65), 5]) expect(validTopic(t)).toBe(false);
  });
  test("server keeps http(s) only, strips the trailing slash, refuses credentials/query", () => {
    expect(normalizeServer("https://ntfy.sh/")).toBe("https://ntfy.sh");
    expect(normalizeServer("http://192.168.1.5:8080/ntfy/")).toBe("http://192.168.1.5:8080/ntfy");
    for (const s of ["ftp://x", "javascript:alert(1)", "https://u:p@x", "https://x/?a=1", "", 3]) expect(normalizeServer(s)).toBeNull();
  });
});

describe("settings", () => {
  test("defaults: off, ntfy.sh, security+release on, digest off, terse", () => {
    const s = base();
    expect(s).toMatchObject({ enabled: false, server: "https://ntfy.sh", topic: "", detailed: false });
    expect(s.events).toEqual({ security: true, release: true, outdatedDigest: false });
    expect(DEFAULT_SETTINGS.enabled).toBe(false);
  });
  test("garbage on disk is coerced, never trusted", () => {
    const s = sanitizeSettings({ enabled: "yes", server: "ftp://x", topic: "a/b", events: { security: 1 } });
    expect(s.enabled).toBe(false);
    expect(s.server).toBe("https://ntfy.sh");
    expect(s.topic).toBe("");
    expect(s.events.security).toBe(true);
  });
  test("active needs enabled + topic, or the env URL alone", () => {
    expect(isActive({ ...base(), enabled: true }, {})).toBe(false);
    expect(isActive({ ...base(), enabled: true, topic: "t1" }, {})).toBe(true);
    expect(isActive({ ...base(), topic: "t1" }, {})).toBe(false);
    expect(isActive(base(), { DEVLOG_NTFY_URL: "https://ntfy.sh/t1" })).toBe(true);
  });
});

describe("resolveTarget", () => {
  test("the env URL wins and splits server/topic", () => {
    const t = resolveTarget({ ...base(), topic: "stored" }, { DEVLOG_NTFY_URL: "https://my.host/ntfy/abc_1", DEVLOG_NTFY_TOKEN: "tk_x" });
    expect(t).toEqual({ server: "https://my.host/ntfy", topic: "abc_1", token: "tk_x", fromEnv: true });
  });
  test("a malformed env URL resolves to nothing instead of falling back silently", () => {
    expect(resolveTarget({ ...base(), topic: "stored" }, { DEVLOG_NTFY_URL: "https://ntfy.sh" })).toBeNull();
  });
  test("stored settings otherwise; none without a topic", () => {
    expect(resolveTarget({ ...base(), topic: "t1", token: "k" }, {})).toEqual({ server: "https://ntfy.sh", topic: "t1", token: "k", fromEnv: false });
    expect(resolveTarget(base(), {})).toBeNull();
  });
});

describe("sendTo", () => {
  const target = { server: "https://ntfy.sh", topic: "t1", token: "tk_1", fromEnv: false };
  test("POSTs JSON to the server root with a bearer token", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const r = await sendTo(target, { title: "عنوان", message: "نص", priority: 4, tags: ["x"] }, async (url, init) => { seen = { url, init }; return new Response("{}", { status: 200 }); });
    expect(r.ok).toBe(true);
    expect(seen!.url).toBe("https://ntfy.sh/");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer tk_1");
    expect(JSON.parse(seen!.init.body as string)).toEqual({ topic: "t1", title: "عنوان", message: "نص", priority: 4, tags: ["x"] });
  });
  test("no token → no Authorization header", async () => {
    let headers: Record<string, string> = {};
    await sendTo({ ...target, token: "" }, { title: "a", message: "b" }, async (_u, init) => { headers = init.headers as Record<string, string>; return new Response("", { status: 200 }); });
    expect(headers.Authorization).toBeUndefined();
  });
  test("HTTP errors and network failures resolve false, never throw", async () => {
    expect(await sendTo(target, { title: "a", message: "b" }, async () => new Response("", { status: 403 }))).toEqual({ ok: false, status: 403, error: "HTTP 403" });
    const r = await sendTo(target, { title: "a", message: "b" }, async () => { throw new Error("offline"); });
    expect(r).toEqual({ ok: false, error: "offline" });
  });
});

describe("messages", () => {
  const vulns = [
    { pkg: "lodash", version: "4.17.0", severity: "moderate", num: 7 },
    { pkg: "tar", version: "6.0.0", severity: "critical", num: 8 },
  ];
  test("terse by default: severity + project, no library names", () => {
    const m = securityMessage("shop", vulns, false, true)!;
    expect(m.title).toBe("2 ثغرات جديدة (أعلاها حرجة) — shop");
    expect(m.message).not.toContain("lodash");
    expect(m.message).not.toContain("tar@");
    expect(m.priority).toBe(5);
  });
  test("detailed opt-in lists the claims", () => {
    const m = securityMessage("shop", [vulns[0]], true, false)!;
    expect(m.title).toBe("New moderate vulnerability — shop");
    expect(m.message).toBe("#7 lodash@4.17.0 (moderate)");
    expect(m.priority).toBe(3);
  });
  test("nothing new → no message", () => {
    expect(securityMessage("shop", [], false)).toBeNull();
  });
  test("release message drops the check-mark and carries no reason text", () => {
    const m = releaseMessage("✓ DevLog — released v1.2.0", "shop", true);
    expect(m).toEqual({ title: "DevLog — released v1.2.0", message: "shop", priority: 3, tags: ["white_check_mark"] });
  });
  test("digest: worst first, null when nothing is behind", () => {
    const m = digestMessage([{ project: "a", outdated: 1 }, { project: "b", outdated: 4 }, { project: "c", outdated: 0 }], true)!;
    expect(m.title).toBe("ملخص أسبوعي: 5 مكتبة لها تحديث");
    expect(m.message).toBe("b: 4\na: 1");
    expect(digestMessage([{ project: "a", outdated: 0 }])).toBeNull();
  });
  test("digest is due when never sent or a week has passed", () => {
    const now = Date.parse("2026-12-14T00:00:00Z");
    expect(digestDue(base(), now)).toBe(true);
    expect(digestDue({ ...base(), lastDigestAt: "2026-12-10T00:00:00Z" }, now)).toBe(false);
    expect(digestDue({ ...base(), lastDigestAt: "2026-12-07T00:00:00Z" }, now)).toBe(true);
  });
});

describe("applyPatch (dashboard)", () => {
  test("enabling with no topic mints one", () => {
    const s = applyPatch(base(), { enabled: true });
    expect(typeof s).not.toBe("string");
    expect((s as ReturnType<typeof base>).topic).toMatch(/^devlog-/);
  });
  test("a user's own server/topic/token are accepted; regenerate replaces the topic", () => {
    const s = applyPatch(base(), { server: "https://push.example.com/", topic: "mine", token: " tk_1 " }) as ReturnType<typeof base>;
    expect(s).toMatchObject({ server: "https://push.example.com", topic: "mine", token: "tk_1" });
    const r = applyPatch(s, { regenerate: true }) as ReturnType<typeof base>;
    expect(r.topic).not.toBe("mine");
  });
  test("events are toggled individually; unknown keys ignored", () => {
    const s = applyPatch(base(), { events: { outdatedDigest: true, bogus: true, security: "no" } }) as ReturnType<typeof base>;
    expect(s.events).toEqual({ security: true, release: true, outdatedDigest: true });
  });
  test("invalid input is refused with a reason", () => {
    expect(applyPatch(base(), { server: "ftp://x" })).toBe("server must be an http(s) URL");
    expect(typeof applyPatch(base(), { topic: "a b" })).toBe("string");
  });
});
