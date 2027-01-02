// The inbox between tracked projects. A specialist folder (project-role.ts) finds
// things that concern ANOTHER project — a CI failure, a leaked path — and used to
// write them in its own log, where that project never looked. `-(to:<project>)`
// sends a REPORT the receiver accepts or rejects; `-(fyi:<project>)` sends news
// that needs no answer.
//
// The rules everything here serves:
//   • A message is a claim, never a record. It lives outside `tags`, so it opens
//     nothing, closes nothing and blocks no release — not even a security one —
//     until the RECEIVER accepts it. (Writing straight into another project's log
//     was rejected on 2026-11-24 and again on 2026-12-22 for exactly that.)
//   • Never guess the receiver. A name shared by two live folders, or known to no
//     one, sends nothing and hands the sender the choices back.
//   • Never distract. The receiver's session gets ONE line with a count; the text
//     is served by `-(ask:inbox)`, which the user asks for.
//   • Both ends are project identities (project-identity.ts), not names.
//
// Pure over DevLogData except ensureProjectIdentity (writes the folder marker).
// Ingest calls handleInboxTag from the stage table; routes-inbox.ts serves reads.

import { clip } from "./clip";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { closedItems } from "./closed-items";
import { assignNum, leadingNums, normalizeTagContent, openBugs, openSecurity, openTodos } from "./data";
import { docsDirFor, findDocByName, readIndex } from "./doc-store";
import { currentLang } from "./i18n";
import { normalizeSlashes, pathsEqual } from "./path-utils";
import { isSpecialist } from "./project-role";
import { redactSecrets } from "./secret-redact";
import { pushRejection } from "./tags-service";
import { editDistance } from "./tag-parser";
import { clipUnits } from "./text-clip";
import type { DevLogData, InboxMessage, ProjectProfile, TagEntry } from "./types";

const L = (en: string, ar: string): string => (currentLang() === "ar" ? ar : en);

export const MESSAGE_MAX = 1500;
export const MESSAGES_PER_BATCH = 20;
/** Settled messages kept. Never evicted, however many: a report still waiting or
 *  still open, and an answer its sender has not read. */
const MAX_SETTLED = 1000;

/** What the Stop hook confirms back to the session that wrote the tag. */
export interface InboxEvent { kind: "report" | "fyi" | "accepted" | "rejected"; project: string; path?: string; num?: number; item?: string }

// ── Who is the receiver? ─────────────────────────────────────────────────────

export type TargetVerdict =
  | { ok: true; name: string }
  | { ok: false; why: "ambiguous" | "unknown"; options: Array<{ name: string; path: string }> };

const lastSegment = (p: string): string => normalizeSlashes(p).split("/").filter(Boolean).pop()?.toLowerCase() || "";

/** Resolve what was written after `to:` — a project name or a folder path. */
export function resolveTarget(projects: Record<string, ProjectProfile>, raw: string): TargetVerdict {
  const target = raw.trim();
  const all = Object.entries(projects).filter(([, p]) => p?.path);
  const option = ([name, p]: [string, ProjectProfile]) => ({ name, path: p.path });
  if (/[\\/]/.test(target)) {
    const hit = all.find(([, p]) => pathsEqual(p.path, target));
    if (hit) return { ok: true, name: hit[0] };
    return { ok: false, why: "unknown", options: all.filter(([, p]) => lastSegment(p.path) === lastSegment(target)).slice(0, 5).map(option) };
  }
  const t = target.toLowerCase();
  // A second live folder called `helper` is registered as `helper-2`, so the bare
  // name still matches exactly one KEY while two folders answer to it. Match on
  // the folder's own name too — that is the ambiguity the sender cannot see.
  const matches = all.filter(([n, p]) => n.toLowerCase() === t || lastSegment(p.path) === t);
  const live = matches.filter(([, p]) => !p.disconnectedSince);
  const pool = live.length ? live : matches;
  if (pool.length === 1) return { ok: true, name: pool[0][0] };
  if (pool.length > 1) return { ok: false, why: "ambiguous", options: pool.map(option) };
  const near = all
    .map(e => ({ e, d: e[0].toLowerCase().includes(t) || t.includes(e[0].toLowerCase()) ? 1 : editDistance(e[0].toLowerCase(), t, 2) }))
    .filter(x => x.d <= 2).sort((a, b) => a.d - b.d).slice(0, 5).map(x => option(x.e));
  return { ok: false, why: "unknown", options: near };
}

// ── Tag heads ────────────────────────────────────────────────────────────────

const HEAD = /^(to|fyi):(.+)$/;
export const isInboxTag = (tag: unknown): tag is string =>
  typeof tag === "string" && (tag === "accept" || tag === "reject" || HEAD.test(tag));

const ACCEPT_AS: Record<string, string> = {
  bug: "bug found", "خطأ": "bug found", todo: "todo", "مهمة": "todo", security: "security", "ثغرة": "security",
};

/** `[report: name] text` — the message points at a document the sender stored. */
function splitDoc(content: string): { doc?: string; text: string } {
  const m = content.match(/^\[(?:report|تقرير)\s*[:：]\s*([^\]\n]{1,120})\]\s*/iu);
  return m ? { doc: m[1].trim(), text: content.slice(m[0].length).trim() } : { text: content };
}

export const profileById = (data: DevLogData, id: string): [string, ProjectProfile] | undefined =>
  Object.entries(data.projects).find(([, p]) => p.id === id);

/** An id for a project that has not run a hook since identities exist; the folder
 *  marker follows on its next hook (ensureProjectIdentity adopts the stored id). */
export function idOf(p: ProjectProfile): string {
  p.id ||= crypto.randomUUID();
  return p.id;
}

// ── Ingest ───────────────────────────────────────────────────────────────────

export interface InboxTagInput { tag: string; content: string; data: DevLogData; project: string; sessionId?: string; sentSoFar: number }

/** Apply one inbox tag. Returns what to confirm; a refusal is a pushed rejection
 *  (it rides the same response, and SessionStart when nobody saw that response). */
export function handleInboxTag(input: InboxTagInput): { events: InboxEvent[]; opened: TagEntry[] } {
  const { tag, content, data, project } = input;
  const refuse = (reason: string, en: string, ar: string) => { pushRejection(data, project, reason, L(en, ar)); return { events: [], opened: [] }; };
  if (!data.projects[project]) return { events: [], opened: [] };
  if (tag === "accept" || tag === "reject") return answer(input, refuse);

  const [, kindRaw, target] = tag.match(HEAD) as RegExpMatchArray;
  const kind = kindRaw === "to" ? "report" as const : "fyi" as const;
  const verdict = resolveTarget(data.projects, target);
  if (!verdict.ok) {
    const list = verdict.options.map(o => `${o.name} ← ${o.path}`).join(" ؛ ");
    return verdict.why === "ambiguous"
      ? refuse("inbox-ambiguous",
          `\`-(${tag})\` was NOT sent: more than one project answers to «${target}»: ${list}. Re-send with the folder path: \`-(${kindRaw}:<path>)\`. Not sure which? Ask the user.`,
          `\`-(${tag})\` لم يُرسل: أكثر من مشروع اسمه «${target}»: ${list}. أعد الإرسال بمسار المجلد: \`-(${kindRaw}:<المسار>)\`. لست متأكدًا؟ اسأل المستخدم.`)
      : refuse("inbox-unknown",
          `\`-(${tag})\` was NOT sent: no tracked project is «${target}».${list ? ` Close names: ${list}.` : ""}`,
          `\`-(${tag})\` لم يُرسل: لا مشروع مسجَّل باسم «${target}».${list ? ` أسماء قريبة: ${list}.` : ""}`);
  }
  if (verdict.name === project) {
    return refuse("inbox-self",
      `\`-(${tag})\` was NOT sent: that is this very project. Record it here with an ordinary tag.`,
      `\`-(${tag})\` لم يُرسل: هذا هو المشروع نفسه. سجّله هنا بتاق عادي.`);
  }
  if (input.sentSoFar >= MESSAGES_PER_BATCH) {
    return refuse("inbox-flood",
      `\`-(${tag})\` was NOT sent: more than ${MESSAGES_PER_BATCH} messages in one response. Put the detail in a -(doc:report) and send what needs work.`,
      `\`-(${tag})\` لم يُرسل: أكثر من ${MESSAGES_PER_BATCH} رسالة في رد واحد. ضع التفصيل في -(doc:report) وأرسل ما يحتاج عملًا فقط.`);
  }
  const { doc, text: body } = splitDoc(content.trim());
  if (!body) {
    return refuse("inbox-empty",
      `\`-(${tag})\` was NOT sent: the message has no text. It must be understandable without opening the document.`,
      `\`-(${tag})\` لم يُرسل: الرسالة بلا نص. يجب أن تُفهم وحدها بلا فتح التقرير.`);
  }
  const safe = redactSecrets(body);
  const text = safe.length > MESSAGE_MAX ? `${clipUnits(safe, MESSAGE_MAX).trimEnd()}…` : safe;
  const me = data.projects[project];
  const receiver = data.projects[verdict.name];
  const fromId = idOf(me), toId = idOf(receiver);
  data.messages ||= [];

  // What was cut or blanked still counts: two reports alike up to the limit are two.
  const mark = text === body ? undefined : new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 8);

  // The same words again: an echo of a waiting message, or a rejected claim the
  // sender forgot. Only a report whose item was since CLOSED is news (it came back).
  const twin = data.messages.findLast(m =>
    m.from.id === fromId && m.to.id === toId && m.kind === kind
    && (m.doc ?? "") === (doc ?? "") && m.mark === mark && normalizeTagContent(m.text) === normalizeTagContent(text));
  if (twin?.status === "rejected") {
    return refuse("inbox-rejected-before",
      `\`-(${tag})\` was NOT sent again: ${verdict.name} already rejected this exact report — ${twin.reason}. New evidence? Say it in the text.`,
      `\`-(${tag})\` لم يُرسل ثانية: ${verdict.name} رفض هذا البلاغ نفسه — ${twin.reason}. عندك دليل جديد؟ اذكره في النص.`);
  }
  if (twin && (kind === "fyi" || twin.status === "pending" || !outcomeOf(data, twin).settled)) {
    // The same session's own echo needs no word. Another one believes it has just sent this.
    if (twin.session_id === input.sessionId) return { events: [], opened: [] };
    const day = twin.timestamp.slice(0, 10);
    return refuse("inbox-already-sent",
      `\`-(${tag})\` was NOT sent again: ${verdict.name} already has this exact message from ${day}. Something new since? Say it in the text.`,
      `\`-(${tag})\` لم يُرسل ثانية: هذه الرسالة نفسها وصلت ${verdict.name} بتاريخ ${day}. فيه جديد بعدها؟ اذكره في النص.`);
  }

  const msg: InboxMessage = {
    id: crypto.randomUUID(), kind,
    from: { id: fromId, name: project, path: me.path }, to: { id: toId, name: verdict.name },
    text, ...(doc ? { doc } : {}), ...(mark ? { mark } : {}),
    ...(kind === "report" ? { num: assignNum(data, verdict.name) } : {}),
    status: "pending", timestamp: new Date().toISOString(),
    ...(input.sessionId ? { session_id: input.sessionId } : {}),
  };
  data.messages.push(msg);
  trimMessages(data);
  return { events: [{ kind, project: verdict.name, path: receiver.path }], opened: [] };
}

type Refuse = (reason: string, en: string, ar: string) => { events: InboxEvent[]; opened: TagEntry[] };

/** `-(accept) #N bug|todo|security [text]` · `-(reject) #N <reason>` */
function answer({ tag, content, data, project, sessionId }: InboxTagInput, refuse: Refuse): ReturnType<Refuse> {
  const nums = leadingNums(content);
  const tail = content.replace(/^(?:\s*#\d+)+\s*/, "").trim();
  if (!nums.length) {
    return refuse("inbox-form",
      `\`-(${tag})\` needs the message number: \`-(accept) #N bug|todo|security\` or \`-(reject) #N <reason>\`.`,
      `\`-(${tag})\` يحتاج رقم البلاغ: \`-(accept) #N bug|todo|security\` أو \`-(reject) #N <السبب>\`.`);
  }
  const events: InboxEvent[] = [], opened: TagEntry[] = [];
  for (const num of nums) {
    const r = tag === "accept" ? acceptMessage(data, project, num, tail, sessionId) : rejectMessage(data, project, num, tail);
    if ("error" in r) refuse(r.error, r.en, r.ar);
    else { events.push(r.event); if (r.opened) opened.push(r.opened); }
  }
  return { events, opened };
}

type Answer = { event: InboxEvent; opened?: TagEntry } | { error: string; en: string; ar: string };

function waiting(data: DevLogData, project: string, num: number): InboxMessage | { error: string; en: string; ar: string } {
  const id = data.projects[project]?.id;
  const m = (data.messages || []).find(x => !!id && x.to.id === id && x.num === num);
  if (!m) return { error: "inbox-no-match", en: `#${num} is not an inbox message of this project — see \`-(ask:inbox)\`.`, ar: `#${num} ليس بلاغًا واردًا لهذا المشروع — راجع \`-(ask:inbox)\`.` };
  if (m.status !== "pending") return { error: "inbox-answered", en: `Message #${num} was already ${m.status} — nothing changed.`, ar: `البلاغ #${num} سبق الرد عليه (${m.status === "accepted" ? "مقبول" : "مرفوض"}) — لم يتغيّر شيء.` };
  return m;
}

/** Turn a waiting report into an ordinary open item that keeps its number. */
export function acceptMessage(data: DevLogData, project: string, num: number, tail: string, sessionId?: string): Answer {
  const m = waiting(data, project, num);
  if ("error" in m) return m;
  const [, word = "", rest = ""] = tail.match(/^(\S+)\s*([\s\S]*)$/) || [];
  const itemTag = ACCEPT_AS[word.toLowerCase()];
  if (!itemTag) return { error: "inbox-form", en: `#${num} was NOT accepted: say what it becomes — \`-(accept) #${num} bug\`, \`todo\` or \`security\`.`, ar: `#${num} لم يُقبل: حدّد ماذا يصير — \`-(accept) #${num} bug\` أو \`todo\` أو \`security\`.` };
  const sender = profileById(data, m.from.id)?.[0] || m.from.name;
  const line = (rest.trim() || m.text).replace(/\s*\r?\n\s*/g, " ");
  const now = new Date().toISOString();
  const opened: TagEntry = {
    id: crypto.randomUUID(), project, tag: itemTag, num,
    content: `${line.length > 400 ? `${clip(line, 400).trimEnd()}…` : line} (${L("from", "من")} ${sender})`,
    ...(sessionId ? { session_id: sessionId } : {}),
    context: m.text, timestamp: now,
  };
  data.tags.push(opened);
  m.status = "accepted";
  m.resolvedAt = now;
  return { event: { kind: "accepted", project: sender, num, item: itemTag }, opened };
}

/** Refuse a waiting report. The reason travels back, so it is mandatory. */
export function rejectMessage(data: DevLogData, project: string, num: number, reason: string): Answer {
  const m = waiting(data, project, num);
  if ("error" in m) return m;
  const why = clipUnits(redactSecrets(reason.replace(/\s+/g, " ").trim()), 500);
  if (!why) return { error: "inbox-form", en: `#${num} was NOT rejected: give the reason — \`-(reject) #${num} <why>\`. The sender learns from it.`, ar: `#${num} لم يُرفض: اذكر السبب — \`-(reject) #${num} <السبب>\`. المرسل يتعلّم منه.` };
  m.status = "rejected";
  m.reason = why;
  m.resolvedAt = new Date().toISOString();
  return { event: { kind: "rejected", project: profileById(data, m.from.id)?.[0] || m.from.name, num } };
}

export function trimMessages(data: DevLogData): void {
  const settled = (data.messages || []).filter(m => m.status !== "pending" || (m.kind === "fyi" && m.readAt));
  let over = settled.length - MAX_SETTLED;
  if (over <= 0) return;
  const drop = new Set<string>();
  for (const m of settled) {
    if (over === 0) break;
    // «accepted» is where the work starts, not where it ends: dropping it cut the
    // item from the sender who waits for it, and let the same report in twice (#1522).
    if (m.kind === "report") {
      const o = outcomeOf(data, m);
      if (!o.settled || (o.state !== "gone" && outcomeKey(o) !== m.outcomeSeen)) continue;
    }
    drop.add(m.id);
    over--;
  }
  data.messages = (data.messages || []).filter(m => !drop.has(m.id));
}

// ── What became of it (the sender's side) ────────────────────────────────────

export interface Outcome { state: "pending" | "accepted" | "rejected" | "fixed" | "withdrawn" | "undone" | "gone"; settled: boolean; detail?: string; version?: string;
  /** When it reached this state. */
  at?: string }

/** Derived at read time from the receiver's own log, so the answer the sender
 *  sees can never disagree with what the receiver actually did. */
export function outcomeOf(data: DevLogData, m: InboxMessage): Outcome {
  if (m.status === "rejected") return { state: "rejected", settled: true, detail: m.reason, at: m.resolvedAt };
  const receiver = profileById(data, m.to.id)?.[0];
  if (!receiver) return { state: "gone", settled: true };
  if (m.status === "pending") return { state: "pending", settled: false };
  const tags = data.tags.filter(t => t.project === receiver);
  if ([...openTodos(tags), ...openBugs(tags), ...openSecurity(tags)].some(t => t.num === m.num)) return { state: "accepted", settled: false, at: m.resolvedAt };
  const closed = closedItems(data, receiver).find(c => c.num === m.num);
  // Neither open nor closed: the receiver took its acceptance back (`-(undo)`), so nobody
  // is working on it. Shown as «accepted» it also blocked sending the report again.
  if (!closed) return { state: "undone", settled: true };
  if (closed.closedBy === "dropped") return { state: "withdrawn", settled: true, detail: closed.cause, at: closed.closedAt };
  // The first release after the fix by time, whatever order the log holds them in.
  const release = tags.filter(t => t.tag === "release" && !!closed.closedAt && Date.parse(t.timestamp) >= Date.parse(closed.closedAt))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0];
  const version = release?.content.match(/v?\d+(?:\.\d+)+/)?.[0];
  return { state: "fixed", settled: true, ...(closed.cause ? { detail: closed.cause } : {}), ...(version ? { version } : {}), at: version ? release?.timestamp : closed.closedAt };
}

const outcomeKey = (o: Outcome): string => `${o.state}${o.version ? `@${o.version}` : ""}`;

export type OutcomeReader = (m: InboxMessage) => Outcome;
/** Reads each outcome once, for a caller that asks several questions about the same
 *  unchanged data (the projects list asks three per project). */
export function outcomeReader(data: DevLogData): OutcomeReader {
  const known = new Map<string, Outcome>();
  return m => {
    const o = known.get(m.id) ?? outcomeOf(data, m);
    known.set(m.id, o);
    return o;
  };
}

/** What the sender of a report has not been told yet: accepted, rejected, fixed,
 *  released — each is news once, at the time IT happened (#1524). */
function unheard(m: InboxMessage, read: OutcomeReader): Outcome | null {
  if (m.kind !== "report" || m.status === "pending" || /^(?:rejected|withdrawn|undone|fixed@)/.test(m.outcomeSeen || "")) return null;   // told the last step
  const o = read(m);
  return outcomeKey(o) === m.outcomeSeen ? null : o;
}

// ── Reads ────────────────────────────────────────────────────────────────────

export interface InboxCounts { reports: number; news: number; answers: number; senders: string[] }

/** The numbers behind the one SessionStart line and the dashboard pill. With
 *  `since` (epoch ms), only what arrived or was answered after it — the line an
 *  already open session gets. */
export function inboxCounts(data: DevLogData, project: string, since = 0, read = outcomeReader(data)): InboxCounts {
  const id = data.projects[project]?.id;
  const out: InboxCounts = { reports: 0, news: 0, answers: 0, senders: [] };
  if (!id || !data.messages?.length) return out;
  const senders = new Set<string>();
  const after = (iso?: string) => !since || (!!iso && Date.parse(iso) > since);
  for (const m of data.messages) {
    if (m.to.id === id && after(m.timestamp) && (m.kind === "report" ? m.status === "pending" : !m.readAt)) {
      if (m.kind === "report") out.reports++; else out.news++;
      senders.add(profileById(data, m.from.id)?.[0] || m.from.name);
    }
    const step = m.from.id === id ? unheard(m, read) : null;
    if (step && after(step.at)) out.answers++;
  }
  out.senders = [...senders];
  return out;
}

export interface InboxView {
  incoming: Array<{ id: string; kind: InboxMessage["kind"]; num?: number; from: string; path: string; text: string; at: string; doc?: string; docPath?: string }>;
  outgoing: Array<{ id: string; num?: number; to: string; text: string; at: string; outcome: Outcome; isNew: boolean }>;
}

const OUTGOING_SHOWN = 15;

export async function inboxView(data: DevLogData, project: string): Promise<InboxView> {
  const id = data.projects[project]?.id;
  const mine = id ? data.messages || [] : [];
  const incoming: InboxView["incoming"] = [];
  for (const m of mine) {
    if (m.to.id !== id || (m.kind === "report" ? m.status !== "pending" : !!m.readAt)) continue;
    const sender = profileById(data, m.from.id);
    const path = sender?.[1].path || m.from.path;
    const docPath = m.doc ? await docPathOf(path, m.doc) : undefined;
    incoming.push({
      id: m.id, kind: m.kind, num: m.num, from: sender?.[0] || m.from.name, path, text: m.text, at: m.timestamp,
      ...(m.doc ? { doc: m.doc } : {}), ...(docPath ? { docPath } : {}),
    });
  }
  // Every answer the sender has not seen, everything still waiting, then recent history.
  const sent = mine.filter(m => m.from.id === id && m.kind === "report").map(m => {
    const outcome = outcomeOf(data, m);
    return {
      id: m.id, num: m.num, to: profileById(data, m.to.id)?.[0] || m.to.name, text: m.text, at: m.timestamp, outcome,
      isNew: m.status !== "pending" && outcomeKey(outcome) !== m.outcomeSeen,
    };
  }).reverse();
  const first = sent.filter(s => s.isNew || !s.outcome.settled);
  const rest = sent.filter(s => !s.isNew && s.outcome.settled).slice(0, Math.max(0, OUTGOING_SHOWN - first.length));
  return { incoming, outgoing: [...first, ...rest] };
}

/** One line of the dashboard's mail list. */
export interface MailRow {
  id: string; kind: InboxMessage["kind"]; num?: number; from: string; to: string;
  incoming: boolean; text: string; doc?: string; at: string; outcome?: Outcome;
}

const MAIL_SHOWN = 40;

/** Everything that passed through this project, both ways, newest first — read
 *  or not, answered or not: the page is where the user checks that a message
 *  went out, so nothing leaves the list the moment it is dealt with. */
export function mailLog(data: DevLogData, project: string): MailRow[] {
  const id = data.projects[project]?.id;
  if (!id) return [];
  return (data.messages || []).filter(m => m.to.id === id || m.from.id === id).slice(-MAIL_SHOWN).reverse().map(m => ({
    id: m.id, kind: m.kind, num: m.num, text: m.text, at: m.timestamp, incoming: m.to.id === id,
    from: profileById(data, m.from.id)?.[0] || m.from.name, to: profileById(data, m.to.id)?.[0] || m.to.name,
    ...(m.doc ? { doc: m.doc } : {}),
    ...(m.kind === "report" ? { outcome: outcomeOf(data, m) } : {}),
  }));
}

/** Mail that reached a project after `since` and nobody dealt with yet. */
export interface Arrival {
  id: string; kind: "report" | "fyi" | "accepted" | "rejected" | "fixed" | "withdrawn" | "undone";
  from: string; num?: number; text: string; at: string;
  /** fixed: the release that carries it, when it is out. */
  version?: string;
}

export function arrivals(data: DevLogData, project: string, since: number, read = outcomeReader(data)): Arrival[] {
  const id = data.projects[project]?.id;
  const out: Arrival[] = [];
  const nameOf = (end: InboxMessage["from"]) => profileById(data, end.id)?.[0] || end.name;
  for (const m of id ? data.messages || [] : []) {
    if (m.to.id === id && Date.parse(m.timestamp) > since && (m.kind === "report" ? m.status === "pending" : !m.readAt)) {
      out.push({ id: m.id, kind: m.kind === "report" ? "report" : "fyi", from: nameOf(m.from), num: m.num, text: m.text, at: m.timestamp });
    }
    const step = m.from.id === id ? unheard(m, read) : null;
    if (step && step.state !== "pending" && step.state !== "gone" && Date.parse(step.at || "") > since) {
      out.push({
        id: m.id, kind: step.state, from: profileById(data, m.to.id)?.[0] || m.to.name, num: m.num, text: m.reason || m.text, at: step.at || "",
        ...(step.version ? { version: step.version } : {}),
      });
    }
  }
  return out;
}

/** The specialist forgot to tell anyone: it recorded work in its own log and this
 *  session has sent no message. The receiving project would never learn of it. */
const TELLING = new Set(["built", "done", "release", "note", "todo", "bug found"]);
export function untoldWork(data: DevLogData, project: string, entries: ReadonlyArray<{ tag: string }>, sessionId: string): boolean {
  const p = data.projects[project];
  if (!isSpecialist(p) || !sessionId || !entries.some(e => TELLING.has(e.tag) || /^security(?::|$)/.test(e.tag))) return false;
  return !(data.messages || []).some(m => m.from.id === p.id && m.session_id === sessionId);
}

/** When this project last got news or an answer — nothing that waits for a reply.
 *  The page compares it with when the user last opened the list. */
export function lastNewsAt(data: DevLogData, project: string, read = outcomeReader(data)): string | null {
  const id = data.projects[project]?.id;
  let last = "";
  for (const m of id ? data.messages || [] : []) {
    const at = m.kind === "fyi" && m.to.id === id ? m.timestamp : m.kind === "report" && m.from.id === id && m.status !== "pending" ? read(m).at || "" : "";
    if (at > last) last = at;
  }
  return last || null;
}

/** Mail nobody has dealt with yet, and when the newest of it came: what makes a
 *  project's bracket in the page's list signal until the user opens its list. */
export function waitingMail(data: DevLogData, project: string, read = outcomeReader(data)): { n: number; at: string | null } {
  const all = arrivals(data, project, 0, read);
  return { n: all.length, at: all.map(m => m.at).sort().at(-1) || null };
}

async function docPathOf(projectPath: string, name: string): Promise<string | undefined> {
  if (!projectPath || !existsSync(docsDirFor(projectPath))) return undefined;
  const hit = findDocByName(await readIndex(docsDirFor(projectPath)), name);
  const file = hit && join(docsDirFor(projectPath), `${hit.slug}.md`);
  return file && existsSync(file) ? file : undefined;
}

/** The project's session has now READ its inbox: news is done, answers are known.
 *  Only what `upTo` showed: an outcome that moved on since, or a page older than
 *  one already read, stays as it was — the next look still has it as new (#1521). */
export function markInboxSeen(data: DevLogData, project: string, upTo: InboxView): void {
  const seen = new Set(upTo.incoming.map(x => x.id));
  const shown = new Map(upTo.outgoing.map(x => [x.id, outcomeKey(x.outcome)]));
  const now = new Date().toISOString();
  const id = data.projects[project]?.id;
  for (const m of data.messages || []) {
    if (seen.has(m.id) && m.to.id === id && m.kind === "fyi") m.readAt ||= now;
    if (!shown.has(m.id) || m.from.id !== id || m.status === "pending") continue;
    const key = outcomeKey(outcomeOf(data, m));
    if (shown.get(m.id) === key) m.outcomeSeen = key;
  }
}
