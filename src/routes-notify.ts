// Phone-notification settings routes (phone-notify.ts), spread into the misc
// group so server.ts needs no new line. Localhost-only like every route: the
// server's guard() already refuses other origins, which matters here because
// GET returns the topic — on ntfy.sh the topic is the secret. The access token
// is write-only: GET says whether one is stored, never what it is.

import {
  DEFAULT_SERVER, generateTopic, isActive, loadSettings, normalizeServer, resolveTarget,
  saveSettings, sendTo, validTopic, type NotifyEvent, type NotifySettings,
} from "./phone-notify";
import { currentLang } from "./i18n";
import { autostartStatus, disableAutostart, enableAutostart } from "./autostart";

type ApiReq = Bun.BunRequest;

const EVENTS: NotifyEvent[] = ["security", "release", "outdatedDigest"];

/** The settings as the dashboard sees them — token redacted. */
function view(s: NotifySettings) {
  const envUrl = !!process.env.DEVLOG_NTFY_URL?.trim();
  const target = resolveTarget(s);
  return {
    enabled: s.enabled, server: s.server, topic: s.topic, hasToken: !!s.token,
    detailed: s.detailed, events: s.events, lastDigestAt: s.lastDigestAt ?? null,
    active: isActive(s), envOverride: envUrl, envTargetValid: envUrl ? !!target : null,
    defaultServer: DEFAULT_SERVER,
  };
}

const bad = (error: string) => Response.json({ error }, { status: 400 });

/** Apply a dashboard patch; returns the new settings or an error string. */
export function applyPatch(cur: NotifySettings, body: Record<string, unknown>): NotifySettings | string {
  const next: NotifySettings = { ...cur, events: { ...cur.events } };
  if (body.server !== undefined) {
    const sv = normalizeServer(body.server);
    if (!sv) return "server must be an http(s) URL";
    next.server = sv;
  }
  if (body.topic !== undefined) {
    if (!validTopic(body.topic)) return "topic: 1–64 letters, digits, - or _";
    next.topic = body.topic;
  }
  if (body.regenerate === true) next.topic = generateTopic();
  if (body.token !== undefined) {
    if (typeof body.token !== "string" || body.token.length > 200) return "token must be a string";
    next.token = body.token.trim();
  }
  if (typeof body.detailed === "boolean") next.detailed = body.detailed;
  if (body.events && typeof body.events === "object") {
    for (const k of EVENTS) {
      const v = (body.events as Record<string, unknown>)[k];
      if (typeof v === "boolean") next.events[k] = v;
    }
  }
  if (typeof body.enabled === "boolean") {
    next.enabled = body.enabled;
    // Turning it on with no topic yet mints one — the user never has to invent
    // (and so never picks a guessable) name.
    if (next.enabled && !next.topic) next.topic = generateTopic();
  }
  return next;
}

export function makeNotifyRoutes(): Record<string, unknown> {
  return {
    "/api/notify": {
      GET() { return Response.json(view(loadSettings())); },
      async POST(req: ApiReq) {
        let body: Record<string, unknown>;
        try { body = (await req.json()) as Record<string, unknown>; } catch { return bad("invalid json"); }
        if (!body || typeof body !== "object") return bad("invalid json");
        const next = applyPatch(loadSettings(), body);
        if (typeof next === "string") return bad(next);
        await saveSettings(next);
        return Response.json(view(next));
      },
    },

    // "Start DevLog with the computer" (autostart.ts) — lives in this panel
    // because notifications are what stop after a reboot. GET = status
    // (supported / registered / points at this copy); POST {enable} registers
    // or removes the DevLogGuard task.
    "/api/notify/autostart": {
      async GET() { return Response.json(await autostartStatus()); },
      async POST(req: ApiReq) {
        let body: Record<string, unknown>;
        try { body = (await req.json()) as Record<string, unknown>; } catch { return bad("invalid json"); }
        if (typeof body?.enable !== "boolean") return bad("enable must be a boolean");
        const r = body.enable ? await enableAutostart() : await disableAutostart();
        const status = await autostartStatus();
        return Response.json({ ...r, status }, { status: r.ok ? 200 : 500 });
      },
    },

    // Sends one test message to the configured target even when the feature is
    // still off — the user checks the phone link BEFORE relying on it.
    "/api/notify/test": {
      async POST() {
        const target = resolveTarget(loadSettings());
        if (!target) return bad("no topic configured");
        const ar = currentLang() === "ar";
        const r = await sendTo(target, {
          title: ar ? "DevLog — تجربة" : "DevLog — test",
          message: ar ? "وصلت! تنبيهات DevLog ستصل هنا." : "It works! DevLog notifications will arrive here.",
          tags: ["bell"],
        });
        return Response.json(r, { status: r.ok ? 200 : 502 });
      },
    },
  };
}
