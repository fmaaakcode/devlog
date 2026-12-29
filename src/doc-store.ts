// Disk persistence for -(doc) tag bodies. Writes both .md (source of truth)
// and .html (rendered copy via doc-templates). Files live under
//   <projectPath>/.devlog/docs/<slug>.{md,html}
// alongside a small index.json tracking metadata.

import { mkdir, readFile, readdir, stat, access } from "node:fs/promises";
import { atomicWriteText } from "./atomic-write";
import { join } from "node:path";
import { renderDocHtml, docSlug, DOC_TYPES, MAX_DOC_BYTES, type DocType } from "./doc-templates";
import type { PlanStep } from "./types";

interface DocIndexEntry {
  slug: string;
  name: string;
  type: DocType;
  createdAt: string;
  updatedAt: string;
}

export interface DocWriteResult {
  slug: string;
  type: DocType;
  mdPath: string;
  htmlPath: string;
  /** GFM-style checkboxes parsed from the body. Empty for non-plan docs. */
  steps: ReturnType<typeof extractCheckboxes>;
  /** Set when the document list was damaged and rebuilt: documents found again. */
  recovered?: number;
}

export function docsDirFor(projectPath: string): string {
  return join(projectPath, ".devlog", "docs");
}

// The only shape docSlug ever produces. index.json lives in the repo, so a
// cloned project's index is foreign input: a slug like `../../../.claude/CLAUDE`
// made writeDoc overwrite any .md/.html the user can write. An entry whose
// slug isn't ours is dropped — the doc is then treated as new and gets a fresh slug.
const SAFE_SLUG_RE = /^[\p{L}\p{N}-]+$/u;

/** The document list for READERS: a lost or damaged list is rebuilt in memory
 *  from the documents themselves, never reported as "no documents". */
export async function readIndex(dir: string): Promise<DocIndexEntry[]> {
  try { return (await loadIndex(dir)).entries; } catch { return []; }
}

/** The document list, plus the damaged text when it had to be rebuilt. Damaged
 *  used to read as empty, and the next document written then replaced the whole
 *  list with one entry. Throws when the file exists but cannot be READ (locked,
 *  no permission): that says nothing about its content, so a writer must stop. */
async function loadIndex(dir: string): Promise<{ entries: DocIndexEntry[]; damaged: string | null }> {
  let raw: string;
  try { raw = await readFile(join(dir, "index.json"), "utf-8"); }
  catch (e) {
    if ((e as { code?: string })?.code !== "ENOENT") throw e;
    return { entries: await rebuildIndex(dir), damaged: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (Array.isArray(parsed)) {
      return { entries: parsed.filter(e => e && typeof e.slug === "string" && SAFE_SLUG_RE.test(e.slug)), damaged: null };
    }
  } catch { /* not JSON — rebuilt below */ }
  return { entries: await rebuildIndex(dir), damaged: raw };
}

/** For WRITERS: the damaged file is kept beside the new one before the caller
 *  replaces it. `recovered` counts the documents found again. */
async function openIndex(dir: string): Promise<{ index: DocIndexEntry[]; recovered?: number }> {
  const { entries, damaged } = await loadIndex(dir);
  if (damaged === null) return { index: entries };
  await atomicWriteText(join(dir, `index.json.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`), damaged);
  console.error(`[doc-store] damaged index.json in ${dir}: kept a copy, rebuilt ${entries.length} entries from the documents`);
  return { index: entries, recovered: entries.length };
}

const unescapeHtml = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? "");

/** Every document's rendered page states its name, type and creation day
 *  (doc-templates.ts), so the list can be read back from them. An .md without a
 *  DevLog page beside it is the user's own file and is not listed. */
async function rebuildIndex(dir: string): Promise<DocIndexEntry[]> {
  const files = new Set(await readdir(dir).catch(() => [] as string[]));
  const out: DocIndexEntry[] = [];
  for (const f of files) {
    const slug = f.replace(/\.html$/, "");
    if (slug === f || !SAFE_SLUG_RE.test(slug) || !files.has(`${slug}.md`)) continue;
    try {
      const html = await readFile(join(dir, f), "utf-8");
      const type = html.match(/ data-doc-type="(\w+)"/)?.[1] ?? "";
      const title = html.match(/<h1 class="dl-doc-title">([\s\S]*?)<\/h1>/)?.[1];
      if (!isValidType(type) || title === undefined) continue;
      const updatedAt = (await stat(join(dir, `${slug}.md`))).mtime.toISOString();
      const day = html.match(/<time datetime="(\d{4}-\d{2}-\d{2})"/)?.[1];
      out.push({ slug, name: unescapeHtml(title), type, createdAt: day ? `${day}T00:00:00.000Z` : updatedAt, updatedAt });
    } catch { /* unreadable page: the others still count */ }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.slug.localeCompare(b.slug));
}

async function writeIndex(dir: string, entries: DocIndexEntry[]): Promise<void> {
  // Atomic temp+fsync+rename (atomic-write.ts) so a crash mid-write can't
  // truncate index.json. The .md/.html twins below go through the SAME writer
  // (F-2.49): they used to be written straight over the target, so a crash or
  // an AV lock mid-write left the plan's source file — the one the user opens
  // and the checkbox scanner reads — cut off, while its index entry said fine.
  await atomicWriteText(join(dir, "index.json"), JSON.stringify(entries, null, 2));
}

/** The entry re-emitting `name` would update: same name, whitespace-trimmed
 *  (the slug is NOT the identity — see #1031 in writeDoc). */
export function findDocByName(index: DocIndexEntry[], name: string): DocIndexEntry | undefined {
  const want = name.trim();
  return index.find(e => (e.name || "").trim() === want);
}

/** `base`, or the first `base-2`, `base-3`, … that neither the index nor the
 *  DISK holds. The disk is asked too (sweep after #1129, same pattern): the list
 *  does not know every .md in the folder (the user's own files, a rebuilt list),
 *  and a brand-new doc must never land on top of one. */
async function freeSlug(index: DocIndexEntry[], base: string, dir: string): Promise<string> {
  const taken = new Set(index.map(e => e.slug));
  const held = async (slug: string) => taken.has(slug) || await Bun.file(join(dir, `${slug}.md`)).exists();
  if (!(await held(base))) return base;
  for (let n = 2; ; n++) if (!(await held(`${base}-${n}`))) return `${base}-${n}`;
}

// Split the doc payload: first non-empty line is the doc name (slug source),
// everything after is the markdown body. The user writes:
//   -(doc:report) my-review-name
//   # heading
//   body...
function splitNameAndBody(raw: string): { name: string; body: string } {
  const idx = raw.indexOf("\n");
  if (idx < 0) return { name: raw.trim() || "untitled", body: "" };
  const name = raw.slice(0, idx).trim() || "untitled";
  const body = raw.slice(idx + 1);
  return { name, body };
}

function isValidType(t: string): t is DocType {
  return (DOC_TYPES as readonly string[]).includes(t);
}

// GFM checkbox extractor:  "- [ ] step"  or  "- [x] done step"  (or * + as bullet,
// case-insensitive on x). Returns empty list if no checkboxes — caller treats
// the doc as a free-form static page.
//
// Each step also carries the phase code from its nearest preceding heading
// like "### P0 — Bootloader" → phase "P0". Sub-codes like "### P4.1 …" are
// captured as "P4.1". Enables phase-level -(done) Pn closure server-side.
const CHECKBOX_LINE_RE = /^[ \t]*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const PHASE_HEADING_RE = /^(P\d+(?:\.\d+)?)\b/;

interface CheckboxLine { line: number; text: string; completed: boolean; phase?: string; sample?: true }

/** Line numbers inside closed ``` / ~~~ blocks. An unclosed fence is a typo, not
 *  a reason to lose every step after it. */
function fencedLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  let open: { mark: string; at: number } | null = null;
  lines.forEach((l, i) => {
    const m = l.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!m) return;
    if (!open) open = { mark: m[1], at: i };
    else if (m[1][0] === open.mark[0] && m[1].length >= open.mark.length && !m[2].trim()) {
      for (let k = open.at; k <= i; k++) inside.add(k);
      open = null;
    }
  });
  return inside;
}

function checkboxLines(md: string): CheckboxLine[] {
  const out: CheckboxLine[] = [];
  let currentPhase: string | undefined;
  const all = md.split("\n"), fenced = fencedLines(all);
  all.forEach((raw, line) => {
    const h = raw.match(HEADING_RE);
    if (h) {
      // Any heading at the section level (### or shallower) resets the
      // active phase. Non-phase headings clear it so unrelated checkboxes
      // (e.g. "الخطوات الفورية") aren't tagged with the previous phase.
      // Deeper headings (#### …) inside a phase are left alone.
      if (h[1].length <= 3) currentPhase = h[2].match(PHASE_HEADING_RE)?.[1];
      return;
    }
    const c = raw.match(CHECKBOX_LINE_RE);
    if (c) out.push({ line, text: c[2].trim(), completed: c[1].toLowerCase() === "x", ...(currentPhase ? { phase: currentPhase } : {}), ...(fenced.has(line) ? { sample: true as const } : {}) });
  });
  // A plan written wholly inside one block is a plan, not an example.
  if (out.every(b => b.sample)) for (const b of out) delete b.sample;
  return out;
}

/** Every checkbox. One that only illustrates the format, inside a code block,
 *  carries `sample`: registerPlan keeps it out of new plans. */
export function extractCheckboxes(md: string): Array<PlanStep & { sample?: true }> {
  return checkboxLines(md).map(({ line: _line, ...step }) => step);
}

/** One checkbox in a plan file. `nth` (0-based) picks among lines sharing the
 *  text and phase, `of` is how many of them are tracked steps; a bare string
 *  means the first line with that text. */
export interface StepRef { text: string; phase?: string; nth?: number; of?: number }

// The tag parser blanks inline `…` spans, so a text closer reaches us without
// them: the fallback match drops the span on both sides.
const normalizeStepText = (s: string) =>
  s.replace(/`[^`\n]*`/g, " ").replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase();

// The ONE line `ref` names, or null. Never "every line with this text": two
// phases ending in «Run the tests» are two steps, and flipping both told the
// user work was finished that nobody had done. When the file no longer says
// which of several twins is meant (edited by hand), nothing is touched.
function findCheckbox(body: string, ref: StepRef | string): CheckboxLine | null {
  const { text, phase, nth = 0, of = 1 }: StepRef = typeof ref === "string" ? { text: ref } : ref;
  const boxes = checkboxLines(body);
  const target = normalizeStepText(text);
  let same = boxes.filter(b => b.text === text.trim());
  if (!same.length && target) same = boxes.filter(b => normalizeStepText(b.text) === target);
  const inPhase = same.filter(b => b.phase === phase);
  const found = inPhase.length ? inPhase : phase === undefined || same.length === 1 ? same : [];
  // Examples count only when the plan tracks them (registered before they were told apart).
  const real = found.filter(b => !b.sample);
  const pool = real.length >= of ? real : found;
  return pool[pool.length === 1 ? 0 : nth] ?? null;
}

// Mark a single step done/undone in the .md body. Returns the new body if the
// line changed, else null. Used when -(done) arrives and we need to flip the
// checkbox in a doc:plan file.
export function toggleCheckboxInBody(body: string, ref: StepRef | string, done: boolean): string | null {
  const box = findCheckbox(body, ref);
  if (!box || box.completed === done) return null;
  const lines = body.split("\n");
  lines[box.line] = lines[box.line].replace(/^([ \t]*[-*+]\s+\[)[ xX]/, `$1${done ? "x" : " "}`);
  return lines.join("\n");
}

// Remove a step's line from the body. Used when -(dropped) arrives — the step
// is cancelled, not just unchecked. Returns the new body, or null when the step
// has no line.
export function removeCheckboxFromBody(body: string, ref: StepRef | string): string | null {
  const box = findCheckbox(body, ref);
  if (!box) return null;
  const lines = body.split("\n");
  lines.splice(box.line, 1);
  return lines.join("\n");
}

// One writer per docs folder at a time: each call reads the list, edits it and
// writes it back, so two at once kept only the later one's entry.
const docLocks = new Map<string, Promise<unknown>>();
function oneAtATime<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const run = (docLocks.get(dir) ?? Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => { /* the caller gets the error from run */ });
  docLocks.set(dir, settled);
  settled.then(() => { if (docLocks.get(dir) === settled) docLocks.delete(dir); });
  return run;
}

// Create or replace a doc. Returns the absolute path of the .html file plus
// metadata the server uses to keep tag-side bookkeeping in sync.
export function writeDoc(projectPath: string, projectName: string, type: string, rawContent: string): Promise<DocWriteResult> {
  return oneAtATime(docsDirFor(projectPath), () => writeDocNow(projectPath, projectName, type, rawContent));
}

async function writeDocNow(
  projectPath: string,
  projectName: string,
  type: string,
  rawContent: string
): Promise<DocWriteResult> {
  if (!isValidType(type)) throw new Error(`unknown doc type: ${type}`);
  if (Buffer.byteLength(rawContent) > MAX_DOC_BYTES) {
    throw new Error(`doc body too large: ${Buffer.byteLength(rawContent)} bytes (max ${MAX_DOC_BYTES})`);
  }

  const { name, body } = splitNameAndBody(rawContent);
  const dir = docsDirFor(projectPath);
  await mkdir(dir, { recursive: true });

  const now = new Date().toISOString();
  const { index, recovered } = await openIndex(dir);
  // #1031: the slug folds case and punctuation («Plan!», «plan?», «PLAN» → plan),
  // so "create or replace" keyed on the slug alone let a NEW doc under a
  // different name silently overwrite an existing one — with no trace, because
  // the doc tag records only the new name. Replace is for re-emitting the SAME
  // name; a different name whose slug is taken gets the next free `-N` slug.
  const existing = findDocByName(index, name);
  const slug = existing ? existing.slug : await freeSlug(index, docSlug(name), dir);
  const meta = existing
    ? { ...existing, name, type, updatedAt: now }
    : { slug, name, type, createdAt: now, updatedAt: now };

  if (existing) Object.assign(existing, meta);
  else index.push(meta);

  const mdPath = join(dir, `${slug}.md`);
  await atomicWriteText(mdPath, body);
  const html = renderDocHtml({ ...meta, project: projectName }, body);
  const htmlPath = join(dir, `${slug}.html`);
  await atomicWriteText(htmlPath, html);
  await writeIndex(dir, index);

  return { slug, type, mdPath, htmlPath, steps: extractCheckboxes(body), ...(recovered === undefined ? {} : { recovered }) };
}

// Append additional content to an existing doc by slug match. Used by
// -(doc:update) name. The existing doc keeps its type; body grows by
// `\n\n` + new content. Re-renders HTML.
export function appendDoc(projectPath: string, projectName: string, rawContent: string): Promise<DocWriteResult> {
  return oneAtATime(docsDirFor(projectPath), () => appendDocNow(projectPath, projectName, rawContent));
}

async function appendDocNow(
  projectPath: string,
  projectName: string,
  rawContent: string
): Promise<DocWriteResult> {
  if (Buffer.byteLength(rawContent) > MAX_DOC_BYTES) {
    throw new Error(`update body too large: ${Buffer.byteLength(rawContent)} bytes (max ${MAX_DOC_BYTES})`);
  }

  const { name, body } = splitNameAndBody(rawContent);
  const dir = docsDirFor(projectPath);
  try { await access(dir); } catch { throw new Error(`no docs directory for ${projectName}`); }

  const { index, recovered } = await openIndex(dir);
  // Exact name first (a `-N` slug from #1031 is reachable only by its name),
  // then the slug — the pre-#1031 lookup, kept so old call sites still resolve.
  const meta = findDocByName(index, name) ?? index.find(e => e.slug === docSlug(name));
  if (!meta) throw new Error(`doc not found for update: ${docSlug(name)}`);
  const slug = meta.slug;

  const mdPath = join(dir, `${slug}.md`);
  const oldBody = await readFile(mdPath, "utf-8");
  const newBody = `${oldBody.trimEnd()}\n\n${body.trim()}\n`;
  if (Buffer.byteLength(newBody) > MAX_DOC_BYTES) {
    throw new Error(`merged doc would exceed max size (${Buffer.byteLength(newBody)} > ${MAX_DOC_BYTES})`);
  }

  meta.updatedAt = new Date().toISOString();
  await atomicWriteText(mdPath, newBody);
  const html = renderDocHtml({ ...meta, project: projectName }, newBody);
  const htmlPath = join(dir, `${slug}.html`);
  await atomicWriteText(htmlPath, html);
  await writeIndex(dir, index);

  return { slug, type: meta.type, mdPath, htmlPath, steps: extractCheckboxes(newBody), ...(recovered === undefined ? {} : { recovered }) };
}

// Apply a single step completion to an existing doc:plan file. Looks up the
// doc by mdPath, mutates the checkbox line, re-renders HTML, bumps updatedAt.
// Returns true if the file changed, false if no matching unticked step.
export async function applyTaskCompletion(
  projectPath: string,
  projectName: string,
  mdPath: string,
  step: StepRef | string,
  done: boolean
): Promise<boolean> {
  return applyDocMutation(projectPath, projectName, mdPath, body => toggleCheckboxInBody(body, step, done));
}

// Remove a step entirely (used by -(dropped)). Returns true if the line was
// removed, false if no matching step was found.
export async function applyTaskDrop(
  projectPath: string,
  projectName: string,
  mdPath: string,
  step: StepRef | string
): Promise<boolean> {
  return applyDocMutation(projectPath, projectName, mdPath, body => removeCheckboxFromBody(body, step));
}

// Shared helper: read .md, apply mutation, re-render .html, bump updatedAt.
function applyDocMutation(projectPath: string, projectName: string, mdPath: string, mutate: (body: string) => string | null): Promise<boolean> {
  return oneAtATime(docsDirFor(projectPath), () => applyDocMutationNow(projectPath, projectName, mdPath, mutate));
}

async function applyDocMutationNow(
  projectPath: string,
  projectName: string,
  mdPath: string,
  mutate: (body: string) => string | null,
): Promise<boolean> {
  const dir = docsDirFor(projectPath);
  try { await access(mdPath); } catch { return false; }
  const body = await readFile(mdPath, "utf-8");
  const next = mutate(body);
  if (next === null) return false;

  await atomicWriteText(mdPath, next);

  const { index } = await openIndex(dir);
  const slug = (mdPath.split(/[\\/]/).pop() ?? "").replace(/\.md$/, "");
  const meta = index.find(e => e.slug === slug);
  if (meta) {
    meta.updatedAt = new Date().toISOString();
    const html = renderDocHtml({ ...meta, project: projectName }, next);
    const htmlPath = join(dir, `${slug}.html`);
    await atomicWriteText(htmlPath, html);
    await writeIndex(dir, index);
  }
  return true;
}
