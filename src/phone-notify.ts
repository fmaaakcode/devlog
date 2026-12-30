// Phone notifications through ntfy (https://ntfy.sh) — the same outcomes the
// desktop toast covers, plus the ones that happen while nobody has a session
// open: a NEW vulnerability found by the daily scan, the background release,
// and an optional weekly digest of libraries that fell behind.
//
// OFF by default. The user turns it on from the dashboard, which mints a random
// topic name — on the public ntfy.sh server the topic IS the password (anyone
// who knows it can read and post), so a guessable name is never offered. A user
// with a reserved topic or a self-hosted server types their own server, topic
// and access token instead. DEVLOG_NTFY_URL (+ DEVLOG_NTFY_TOKEN) overrides the
// stored target for advanced setups.
//
// The settings live in the data dir (notify.json), NEVER under the project:
// project files get pushed to GitHub, and the topic is a secret.
//
// Messages are terse by default — "new HIGH vulnerability in <project>" — with
// no library name: the text transits a third-party server, and "<lib>@<ver> is
// vulnerable in <project>" is a map for an attacker. `detailed` opts in.
//
// Fire-and-forget and fail-open like desktop-notify: a notification that cannot
// be sent must never fail or delay the scan or release it reports. Published as
// JSON to the server root so Arabic titles travel in the body (HTTP headers are
// Latin-1). Kill switches: DEVLOG_NOTIFY=0, and NODE_ENV=test unless set to 1.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./data";
import { atomicWriteText } from "./atomic-write";
import { notifyDisabled } from "./desktop-notify";
import { currentLang } from "./i18n";
import { softFail } from "./soft-fail";

export type NotifyEvent = "security" | "release" | "outdatedDigest";

export interface NotifySettings {
  enabled: boolean;
  server: string;   // e.g. https://ntfy.sh (no trailing slash)
  topic: string;
  token: string;    // access token for a protected topic; "" = none
  detailed: boolean;
  events: Record<NotifyEvent, boolean>;
  lastDigestAt?: string;
}

export const DEFAULT_SERVER = "https://ntfy.sh";
const DIGEST_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_SETTINGS: NotifySettings = {
  enabled: false,
  server: DEFAULT_SERVER,
  topic: "",
  token: "",
  detailed: false,
  events: { security: true, release: true, outdatedDigest: false },
};

const settingsFile = (): string => join(DATA_DIR, "notify.json");

/** A random topic: "devlog-" + 20 chars of base32 (100 bits) — unguessable. */
export function generateTopic(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return `devlog-${Array.from(bytes, b => abc[b & 31]).join("")}`;
}

/** http(s) origin + optional path, no trailing slash; null when unusable. */
export function normalizeServer(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch { return null; }
}

export const validTopic = (t: unknown): t is string => typeof t === "string" && TOPIC_RE.test(t);

/** Coerce whatever is on disk into a well-formed settings object. */
export function sanitizeSettings(raw: unknown): NotifySettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const ev = (r.events && typeof r.events === "object" ? r.events : {}) as Record<string, unknown>;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    enabled: bool(r.enabled, false),
    server: normalizeServer(r.server) ?? DEFAULT_SERVER,
    topic: validTopic(r.topic) ? r.topic : "",
    token: typeof r.token === "string" ? r.token.trim().slice(0, 200) : "",
    detailed: bool(r.detailed, false),
    events: {
      security: bool(ev.security, true),
      release: bool(ev.release, true),
      outdatedDigest: bool(ev.outdatedDigest, false),
    },
    ...(typeof r.lastDigestAt === "string" ? { lastDigestAt: r.lastDigestAt } : {}),
  };
}

export function loadSettings(): NotifySettings {
  try { return sanitizeSettings(JSON.parse(readFileSync(settingsFile(), "utf8"))); } catch { return { ...DEFAULT_SETTINGS, events: { ...DEFAULT_SETTINGS.events } }; }
}

export async function saveSettings(s: NotifySettings): Promise<void> {
  await atomicWriteText(settingsFile(), `${JSON.stringify(sanitizeSettings(s), null, 2)}\n`);
}

// One change at a time: each request used to read the file, edit its copy and write
// it whole, so of two at once both answered 200 and one was lost. The daemon is the
// only writer, so a queue in memory is enough.
let settingsQueue: Promise<unknown> = Promise.resolve();

/** Read → change → write as one step. `change` returns the new settings, or
 *  anything else to leave the file alone; its answer is handed back. */
export function updateSettings<T>(change: (cur: NotifySettings) => NotifySettings | T): Promise<NotifySettings | T> {
  const run = settingsQueue.then(async () => {
    const next = change(loadSettings());
    if (next && typeof next === "object" && "events" in next) await saveSettings(next as NotifySettings);
    return next;
  });
  settingsQueue = run.catch(() => undefined);
  return run;
}

export interface Target { server: string; topic: string; token: string; fromEnv: boolean }

/** Where a message goes: DEVLOG_NTFY_URL (server/topic) wins over the stored
 *  settings; null when nothing usable is configured. */
export function resolveTarget(s: NotifySettings, env: NodeJS.ProcessEnv = process.env): Target | null {
  const url = env.DEVLOG_NTFY_URL?.trim();
  if (url) {
    const full = normalizeServer(url);
    const cut = full ? full.lastIndexOf("/") : -1;
    if (!full || cut < 0) return null;
    const server = full.slice(0, cut), topic = full.slice(cut + 1);
    if (!/^https?:\/\/[^/]/.test(server) || !validTopic(topic)) return null;
    return { server, topic, token: env.DEVLOG_NTFY_TOKEN?.trim() || "", fromEnv: true };
  }
  if (!s.topic) return null;
  return { server: s.server, topic: s.topic, token: s.token, fromEnv: false };
}

/** The env var is an explicit opt-in on its own; stored settings need `enabled`. */
export const isActive = (s: NotifySettings, env: NodeJS.ProcessEnv = process.env): boolean =>
  !!env.DEVLOG_NTFY_URL?.trim() || (s.enabled && !!s.topic);

export interface PhoneMessage { title: string; message: string; priority?: 1 | 2 | 3 | 4 | 5; tags?: string[] }

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** POST one message. Resolves true on a 2xx; never throws. */
export async function sendTo(target: Target, msg: PhoneMessage, fetchFn: Fetch = fetch): Promise<{ ok: boolean; status?: number; error?: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SEND_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (target.token) headers.Authorization = `Bearer ${target.token}`;
    const res = await fetchFn(`${target.server}/`, {
      method: "POST", headers, signal: ctl.signal,
      body: JSON.stringify({ topic: target.topic, title: msg.title, message: msg.message, priority: msg.priority ?? 3, ...(msg.tags?.length ? { tags: msg.tags } : {}) }),
    });
    return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally { clearTimeout(timer); }
}

/** Send `msg` when phone notifications are on and `event` is selected. */
export async function notifyPhone(event: NotifyEvent, msg: PhoneMessage | null, fetchFn: Fetch = fetch): Promise<boolean> {
  if (!msg || notifyDisabled()) return false;
  const s = loadSettings();
  if (!isActive(s) || !s.events[event]) return false;
  const target = resolveTarget(s);
  if (!target) return false;
  const r = await sendTo(target, msg, fetchFn);
  if (!r.ok) softFail("notifyPhone", new Error(r.error || "send failed"));
  return r.ok;
}

// ── Messages ─────────────────────────────────────────────────────────────────

const SEV_ORDER = ["none", "low", "moderate", "high", "critical"];
const SEV_AR: Record<string, string> = { critical: "حرجة", high: "عالية", moderate: "متوسطة", low: "منخفضة", none: "غير مصنّفة" };
const SEV_EN: Record<string, string> = { critical: "critical", high: "high", moderate: "moderate", low: "low", none: "unrated" };

export interface NewVuln { pkg: string; version: string; severity: string; num?: number }

/** One message for every vulnerability a scan of `project` opened. */
export function securityMessage(project: string, vulns: NewVuln[], detailed: boolean, ar: boolean = currentLang() === "ar"): PhoneMessage | null {
  if (!vulns.length) return null;
  // Worst first: the list is cut at eight, and the one in the title was cut away.
  const sorted = [...vulns].sort((a, b) => SEV_ORDER.indexOf(b.severity) - SEV_ORDER.indexOf(a.severity));
  const top = sorted[0].severity || "none";
  const sev = (ar ? SEV_AR : SEV_EN)[top] ?? top;
  const n = vulns.length;
  const title = ar
    ? (n === 1 ? `ثغرة جديدة (${sev}) — ${project}` : `${n} ثغرات جديدة (أعلاها ${sev}) — ${project}`)
    : (n === 1 ? `New ${sev} vulnerability — ${project}` : `${n} new vulnerabilities (top: ${sev}) — ${project}`);
  const lines = detailed
    ? [...sorted.slice(0, 8).map(v => `${v.num ? `#${v.num} ` : ""}${v.pkg}@${v.version} (${(ar ? SEV_AR : SEV_EN)[v.severity] ?? v.severity})`),
      ...(n > 8 ? [ar ? `و${n - 8} غيرها` : `and ${n - 8} more`] : [])]
    : [ar ? "افتح لوحة DevLog أو جلسة Claude في المشروع لرؤية التفاصيل." : "Open the DevLog dashboard or a Claude session in the project for details."];
  return {
    title, message: lines.join("\n"),
    priority: top === "critical" ? 5 : top === "high" ? 4 : 3,
    tags: ["rotating_light"],
  };
}

/** The release outcome, reusing the desktop toast's title (no reason text). */
export function releaseMessage(toastTitle: string, project: string, ok: boolean): PhoneMessage {
  return { title: toastTitle.replace(/^[✓✗]\s*/, ""), message: project, priority: ok ? 3 : 4, tags: [ok ? "white_check_mark" : "x"] };
}

/** Weekly digest of projects with libraries behind; null when nothing is. */
export function digestMessage(counts: { project: string; outdated: number }[], ar: boolean = currentLang() === "ar"): PhoneMessage | null {
  const rows = counts.filter(c => c.outdated > 0).sort((a, b) => b.outdated - a.outdated);
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + r.outdated, 0);
  return {
    title: ar ? `ملخص أسبوعي: ${total} مكتبة لها تحديث` : `Weekly digest: ${total} libraries have updates`,
    message: rows.slice(0, 10).map(r => `${r.project}: ${r.outdated}`).join("\n"),
    priority: 2, tags: ["package"],
  };
}

/** True when the weekly digest is due (never sent, or ≥7 days ago). */
export const digestDue = (s: NotifySettings, now = Date.now()): boolean =>
  !(now - Date.parse(s.lastDigestAt || "") < DIGEST_EVERY_MS);   // an unreadable stamp counts as never sent

/** Send the weekly digest if it is on and due; `countOutdated` reads the store.
 *  Called after each vuln scan (they run daily per project), so the digest needs
 *  no timer of its own. Stamps lastDigestAt only on a successful send. */
// Scans run concurrently (vuln-scan's SCAN_GATE); without this two that finish
// together would both see the digest due and send it twice.
let digestInFlight = false;

export async function maybeSendDigest(countOutdated: () => Promise<{ project: string; outdated: number }[]>, fetchFn: Fetch = fetch): Promise<boolean> {
  if (notifyDisabled() || digestInFlight) return false;
  const wanted = (s: NotifySettings) => isActive(s) && s.events.outdatedDigest && digestDue(s);
  if (!wanted(loadSettings())) return false;
  digestInFlight = true;
  try {
    const msg = digestMessage(await countOutdated());
    // Read again: counting takes a while, and the user may have switched the digest
    // off or moved to another channel meanwhile.
    const s = loadSettings();
    const target = resolveTarget(s);
    if (!wanted(s) || !target || !msg) return false;
    const r = await sendTo(target, msg, fetchFn);
    // The stamp belongs to the channel that got it; a new one is still owed its first.
    const same = (t: Target | null) => t?.server === target.server && t.topic === target.topic;
    if (r.ok) await updateSettings(cur => (same(resolveTarget(cur)) ? { ...cur, lastDigestAt: new Date().toISOString() } : null));
    return r.ok;
  } finally { digestInFlight = false; }
}
