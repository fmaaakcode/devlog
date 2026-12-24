import { currentLang, type Lang } from "./i18n";

// Compact, always-on protocol primer.
//
// In the old clone-based install, DevLog's tag vocabulary had to be copied into
// the user's global ~/.claude/CLAUDE.md so Claude knew to emit tags. As a plugin
// we DON'T touch the user's global file: instead this compact primer is injected
// once per session at SessionStart (via /api/inject) so Claude knows the minimum
// vocabulary + closure rule. The FULL reference (plans, doc tags, standards,
// audit) lives in the `devlog-protocol` skill, loaded on demand — keeping the
// always-on token cost small.
//
// The decision is PER-REQUEST, not per-server-process: the inject hook signals
// whether the calling session is a plugin session (`?plugin=1`). A plugin's
// bundled hooks always send it; a manual/dev project's hook (which has its own
// CLAUDE.md) does not. This keeps the primer independent of which session
// happened to start the single shared server. Override with
// DEVLOG_INJECT_PRIMER=0 (force off) or =1 (force on regardless). Language
// follows DEVLOG_LANG (English by default).

// What being a specialist asks of the session: part of its primer, and the answer
// to `-(role)` — a session that has just become one must not wait for the next.
const DUTY_EN = `This folder is a SPECIALIST: it does one job for other projects, described in its own files. Whatever you find that concerns another project — a defect, a failed check, a leaked path — SEND it with \`-(to:<project>)\`, one message per point, understandable on its own; writing it only in this log means that project never learns of it. Finished work the project should know about (a published version) goes as \`-(fyi:<project>)\`. A folder path works in place of the name, and \`[report: <doc name>]\` at the start points at a -(doc:report) you stored. Never fix another project's code from here unless the user asks.`;
const DUTY_AR = `هذا المجلد مختص: يؤدي عملًا واحدًا لمشاريع أخرى، ووصف عمله في ملفاته. كل ما تجده ويخص مشروعًا آخر — خلل، فحص فاشل، مسار متسرّب — أرسله بـ\`-(to:<المشروع>)\`، رسالة لكل نقطة، مفهومة وحدها؛ كتابته في هذا السجل وحده تعني أن المشروع لن يعلم به. والعمل المنجز الذي يهم المشروع (نسخة نُشرت) أرسله بـ\`-(fyi:<المشروع>)\`. يصلح مسار المجلد بدل الاسم، و\`[تقرير: <اسم المستند>]\` في أول النص يشير إلى -(doc:report) خزّنته. لا تصلح كود مشروع آخر من هنا إلا إذا طلب المستخدم.`;
export const specialistDuty = (ar: boolean): string => (ar ? DUTY_AR : DUTY_EN);

const primerEn = (specialist: boolean): string => `<devlog-protocol>
DevLog is active. At the end of every response, emit \`-(tag) content\` markers (one tag per line) for the Stop hook to capture — don't hand-write tracking files. Write the content in the user's language.
Emit tags and commands as RAW lines at line start. Anything wrapped in backticks or a code fence — like the examples throughout this primer — is treated as an EXAMPLE and ignored.

Core tags:
- \`-(desc)\` the project's STABLE one-line identity ("what is this project?") — never a session summary; re-emit only when the project itself changes · \`-(about)\` the long description: plain-language "what it is / how it works" + the concrete stack (language, runtime, frameworks, key libraries, integration points)
- \`-(built)\` new code not mapping to a plan step · \`-(refactor)\` restructure without behavior change · \`-(update)\` dependency bump
- \`-(bug found)\` … / close with \`-(bug fix) #N <the root cause>\` — a bare number is blocked once, because a fix whose reason was never named comes back. Alternatives: \`-(bug fix:interim) #N\` for a knowingly temporary stopgap (tracked as visible debt), or \`-(dropped) #N\` to withdraw a report that turned out not to be a defect; never record a fix that didn't happen
- \`-(security)\` / \`-(security:own)\` / \`-(security:dep)\` … / close with \`-(security fix) #N\`
- \`-(todo)\` … / close with \`-(done) #N\` or cancel with \`-(dropped) #N\`
- \`-(upcoming)\` deferred tier: create directly, or \`-(upcoming) #N\` to defer an open todo/bug (\`-(todo) #N\` promotes back). Never blocks a release; security is never deferrable.
${specialist ? "" : `- \`-(feature)\` one client-language line per capability the client can see, declared when it lands (not per code step) · \`-(feature update) #N new text\` · \`-(feature removed) #N\` · inventory: \`-(ask:features)\` · old releases: \`-(ask:backfill)\`
`}- \`-(note)\` observation · \`-(decision)\` architectural decision — name the rejected alternative and why it lost; a wider trade-off study: \`-(doc:comparison)\` · \`-(insight)\` root cause · \`-(story)\` a closing batch's narrative: turning points only (a failed approach, a change of direction, a deliberate deferral), never a re-list of the tags — one per batch, whispered (never blocking) after closing a run of items: write it next response as -(story) #N #M text
- \`-(doc:report|analysis|plan|comparison|readme)\` name\\n<markdown>

Closure is mandatory: every open item (todo/bug/security/plan step) is closed by \`#N\` in the same response that finishes the work — never copy the text (it breaks matching). Opened AND finished in the SAME response (e.g. \`-(bug found)\` + its fix)? emit the closer with NO number — DevLog pairs them; NEVER guess the next \`#N\` (numbers are assigned only after your response ends). \`#N\` numbers arrive in the SessionStart context; type \`?open\` for the full text, or emit \`-(ask:open)\` yourself to pull the live open list mid-session before closing. To check whether an item is ALREADY closed (and when/how), emit \`-(ask:closed) #N\` — don't grep \`.devlog/\` files or re-investigate finished work; that trace is authoritative.

${specialist ? "" : `Before ADDING a new dependency, emit \`-(ask:lib) <name…>\` (up to 8) — DevLog answers with the exact version to install: newest stable ≥7 days old that OSV certifies clean. Never install blind \`@latest\`. After installing, record WHY it is here: \`-(lib) <name> — <one-line purpose>\` (\`-(ask:deps)\` lists what lacks one). Before UPDATING one, even on a bare "update X": \`-(ask:upgrade) <name>\` — the notes of every release in between.

`}Ask before you act (the answer arrives in the same turn, never logged): \`-(ask:search) <query>\` past decisions and fixes (\`all:\` = every project) · \`-(ask:recent)\` what happened last session · \`-(ask:about)\` what the project is, when asked to explain it · \`-(ask:map)\` where the code lives, before grepping · \`-(ask:why) <path>\` one file's history, before rewriting it · \`-(ask:rules) <category>\` a standards category, only when the user asks for it · \`-(ask:retro)\` / \`-(ask:study)\` / \`-(ask:record)\` whole-history analysis.

Atomic: one concept per tag; no questions or planning prose inside a tag; multiple items → multiple tags.

${specialist ? "" : `Releasing: ONLY when the user asks to ship. Then just emit \`-(release) <one-line reason>\` — **DevLog auto-detects the bump type (patch/minor/major) and computes the version number.** Never write the version number yourself, and don't pick the type unless the user names one (then use \`-(release:patch|minor|major)\`). git/GitHub is never your job.

`}Between projects: \`-(to:<project>) text\` a report, \`-(fyi:<project>) text\` news. Incoming: \`-(ask:inbox)\`, only when the user asks; it explains \`-(accept)\`/\`-(reject)\`. \`-(role)\` only on the user's word. «Always do X when…» → \`-(order:release|report|news) [sender] X\` (\`-(order:remove) #N\`).

${specialist ? `${DUTY_EN}

` : ""}Exact syntax (plans doc:plan, doc tags, standards \`-(rule:add)\`/\`-(rule:ack)\`, the vuln audit \`-(audit)\`, every ask above): the \`devlog:devlog-protocol\` skill — a short index; open only the topic file you need.
</devlog-protocol>`;

const primerAr = (specialist: boolean): string => `<devlog-protocol>
DevLog مفعّل. في نهاية كل رد أصدر تاقات \`-(tag) content\` (كل تاق سطر مستقل) ليلتقطها الـStop hook — لا تكتب ملفات تتبّع يدوياً. اكتب المحتوى بلغة المستخدم.
أصدر التاقات والأوامر أسطراً خاماً في بداية السطر. ما يُوضع داخل باك-تيك أو سور كود — مثل الأمثلة في هذا الدليل نفسه — يُعامل كمثال ويُتجاهل.

التاقات الأساسية:
- \`-(desc)\` هوية المشروع الثابتة بسطر واحد («ما هذا المشروع؟») — ليس ملخص جلسة أبداً؛ يظهر تحت اسم المشروع وكعنوان فرعي في تقرير العميل، فلا تعِد إصداره إلا إذا تغيّر المشروع نفسه · \`-(about)\` الوصف المطوّل: «ما هو وكيف يعمل» بلغة بسيطة + الستاك الفعلي (اللغة، الـruntime، الأطر، المكتبات المهمة، نقاط التكامل) — بطاقة تعريف تقنية مضغوطة لا نصاً تسويقياً
- \`-(built)\` كود جديد لا يخص خطوة خطة · \`-(refactor)\` إعادة هيكلة بلا تغيير سلوك · \`-(update)\` رفع تبعية
- \`-(bug found)\` … / أغلِقه بـ \`-(bug fix) #N <السبب الجذري>\` — الرقم وحده يُحجب مرة، لأن إصلاحًا لم يُسمَّ سببه يعود. وبديلاه: \`-(bug fix:interim) #N\` لحلّ مؤقت معلَن (يُتتبَّع كدين مرئي)، أو \`-(dropped) #N\` لسحب بلاغ تبيّن أنه ليس خطأً؛ لا تسجّل إصلاحًا لم يحدث
- \`-(security)\` / \`-(security:own)\` / \`-(security:dep)\` … / أغلِقه بـ \`-(security fix) #N\`
- \`-(todo)\` … / أغلِقه بـ \`-(done) #N\` أو ألغِه بـ \`-(dropped) #N\`
- \`-(upcoming)\` طبقة المؤجَّل: أنشئ مباشرة، أو \`-(upcoming) #N\` لتأجيل todo/bug مفتوح (\`-(todo) #N\` يرقّيه). لا توقف الإصدار أبداً؛ الأمن لا يؤجَّل.
${specialist ? "" : `- \`-(feature)\` سطر واحد بلغة العميل لكل قدرة يلمسها العميل، يُعلَن عند اكتمالها (لا لكل خطوة كود) · \`-(feature update) #N نص جديد\` · \`-(feature removed) #N\` · الجرد: \`-(ask:features)\` · الإصدارات القديمة: \`-(ask:backfill)\`
`}- \`-(note)\` ملاحظة · \`-(decision)\` قرار معماري — سمِّ البديل المرفوض وسبب رفضه؛ والموازنة الأوسع من سطر بيتها \`-(doc:comparison)\` · \`-(insight)\` جذر مشكلة · \`-(story)\` قصة دفعة الإغلاق: المنعطفات فقط (نهج فشل، تغيير اتجاه، تأجيل متعمد) لا إعادة سرد للتاقات — واحدة للدفعة، تُطلب بهمسة: اكتبها في الرد التالي -(story) #N #M النص
- \`-(doc:report|analysis|plan|comparison|readme)\` اسم\\n<ماركداون>

الإغلاق إلزامي: كل عنصر مفتوح (todo/bug/security/خطوة خطة) يُغلَق بـ\`#N\` في نفس رد إنجاز العمل — لا تنسخ النص (يكسر المطابقة). فتحتَ وأنهيتَ في الرد نفسه (مثل \`-(bug found)\` مع إصلاحه)؟ أصدر الإغلاق بلا رقم — DevLog يقرنهما؛ لا تخمّن الرقم التالي أبداً (الأرقام تُسند بعد انتهاء ردك). أرقام \`#N\` تصلك في سياق SessionStart؛ اكتب \`?open\` لرؤية النصوص الكاملة، أو أصدر \`-(ask:open)\` بنفسك لسحب قائمة المفتوح الحيّة أثناء الجلسة قبل الإغلاق. وللتأكّد أنّ عنصراً أُغلق بالفعل (ومتى/كيف) أصدر \`-(ask:closed) #N\` — لا تـgrep ملفات \`.devlog/\` ولا تعيد التحقيق في عمل مُنجَز؛ هذا الأثر هو المرجع.

${specialist ? "" : `قبل إضافة تبعية جديدة أصدر \`-(ask:lib) <اسم…>\` (حتى 8) — يجيبك DevLog بالنسخة الدقيقة للتركيب: أحدث مستقرة عمرها ≥7 أيام يشهد OSV بنظافتها. لا تركّب \`@latest\`. بعد التركيب سجّل سبب وجودها: \`-(lib) <الاسم> — <غرض من سطر واحد>\` (\`-(ask:deps)\` يسرد ما بقي بلا غرض). وقبل تحديث مكتبة، ولو قيل «حدّث»: \`-(ask:upgrade) <اسم>\` — ملاحظات الإصدارات بينهما.

`}اسأل قبل أن تعمل (الجواب يصل في نفس الدور ولا يُخزَّن): \`-(ask:search) <سؤال>\` قرارات وإصلاحات سابقة (\`all:\` = كل المشاريع) · \`-(ask:recent)\` ما جرى في الجلسة السابقة · \`-(ask:about)\` ما هو المشروع، حين يُطلب شرحه · \`-(ask:map)\` أين يسكن الكود، قبل grep · \`-(ask:why) <مسار>\` تاريخ ملف واحد، قبل إعادة كتابته · \`-(ask:rules) <تصنيف>\` تصنيف معايير، فقط حين يطلبه المستخدم · \`-(ask:retro)\` / \`-(ask:study)\` / \`-(ask:record)\` تحليل التاريخ كله.

محتوى ذرّي: مفهوم واحد لكل تاق، بلا أسئلة أو تخطيط داخل التاق؛ عدّة عناصر → عدّة تاقات.

${specialist ? "" : `الإصدار: فقط حين يطلب المستخدم الإصدار. عندها أصدر \`-(release) <سبب سطر واحد>\` — **DevLog يكتشف نوع الترقية (patch/minor/major) ويحسب رقم النسخة تلقائيًا.** لا تكتب رقم النسخة بنفسك، ولا تحدّد النوع إلا لو سمّاه المستخدم (وقتها \`-(release:patch|minor|major)\`). git ليست مهمتك أبدًا.

`}بين المشاريع: \`-(to:<مشروع>)\` بلاغ، \`-(fyi:<مشروع>)\` خبر، والوارد \`-(ask:inbox)\` بطلب المستخدم فقط ويشرح \`-(accept)\`/\`-(reject)\`، وكذلك \`-(role)\`. «دائمًا افعل كذا عند…» ← \`-(order:release|report|news) [المرسل] كذا\` (\`-(order:remove) #N\`).

${specialist ? `${DUTY_AR}

` : ""}الصيغة الدقيقة (الخطط doc:plan، تاقات التوثيق، المعايير \`-(rule:add)\`/\`-(rule:ack)\`، فحص الثغرات \`-(audit)\`، وكل أوامر ask أعلاه): مهارة \`devlog:devlog-protocol\` — فهرس قصير، افتح منه ملف موضوعك فقط.
</devlog-protocol>`;

export const PRIMERS: Record<Lang, string> = { en: primerEn(false), ar: primerAr(false) };
/** For a folder the user marked as a specialist (project-role.ts): no releases,
 *  client features or libraries, no "git is never your job" — which contradicted
 *  the very job of a GitHub specialist — plus the duty to send what it finds. */
export const SPECIALIST_PRIMERS: Record<Lang, string> = { en: primerEn(true), ar: primerAr(true) };

/**
 * The protocol primer for a given hook event, or "" when it should not inject.
 * Only fires on SessionStart, and only when the request is a plugin session
 * (`opts.plugin`, set from the inject hook's `?plugin=1`). DEVLOG_INJECT_PRIMER
 * forces it on (=1) or off (=0) regardless. Language follows opts.lang, else
 * DEVLOG_LANG (English by default).
 */
export function primerFor(
  type: string,
  opts: { plugin?: boolean; lang?: Lang; specialist?: boolean } = {},
): string {
  const force = process.env.DEVLOG_INJECT_PRIMER;
  if (force === "0") return "";
  if (type !== "SessionStart") return "";
  const enabled = force === "1" ? true : !!opts.plugin;
  if (!enabled) return "";
  return (opts.specialist ? SPECIALIST_PRIMERS : PRIMERS)[opts.lang ?? currentLang()];
}
