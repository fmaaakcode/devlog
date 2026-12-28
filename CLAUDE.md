# DevLog — project instructions

This is the DevLog repo itself. When working here, dogfood the tag protocol: emit
`-(tag) content` markers at the end of each response and the Stop hook captures them.
Write the tag content in the user's language.

> This file exists because the DevLog **plugin is disabled for this project**
> (`.claude/settings.json` → `enabledPlugins.devlog@devlog = false`) so you develop
> against the live working-tree code via the manual hooks. Outside this repo the
> plugin delivers the same protocol automatically (SessionStart primer + skill).

## Minimum tag vocabulary

- `-(desc)` the project's STABLE one-line identity — never a session summary (it feeds
  the dashboard header and the client report's subtitle; re-emit only when the project
  itself changes) · `-(about)` plain-language "what it is" + the concrete stack
  (language, runtime, frameworks, key libraries, integrations) — a technical ID card,
  not marketing prose
- `-(built)` new code not mapping to a plan step · `-(refactor)` restructure, no behavior change · `-(update)` dependency bump
- `-(bug found)` … (a defect that came BACK after its fix: put `⟲ #N` in the text,
  naming the closed report — DevLog links it as a reopen and charges the old fix; the
  link is never inferred from similar wording) / close with `-(bug fix) #N` **naming the root cause after the
  number** (a bare number is blocked once). Optionally put a failure class in brackets
  right after the number, from a CLOSED vocabulary: `-(bug fix) #N [شرط] السبب` —
  `مطابق` · `شرط` · `حارس` · `بيئة` · `توقيت` · `صمت` · `بائت` · `انحراف` · `عقد` ·
  `واجهة` · `نوع`. Pick what would have PREVENTED the defect, not what it showed up
  as; leave it out when unsure (unclassified is an honest answer). The cause text and
  the class are stored on the closer and shown by `-(ask:closed) #N`. The class is
  what lets `ask:retro`/`ask:study` measure a cross-cutting rule against ITS
  failure classes instead of every bug; old closers get a class only through the
  reviewed backfill (`scripts/backfill-failure-class.ts`, user-approved batches). Alternatives: `-(bug fix:interim) #N`
  for a knowingly temporary stopgap (visible as debt in `ask:retro`), or
  `-(dropped) #N` to withdraw a report that turned out not to be a defect —
  never record a fix that didn't happen
- `-(security[:own|:dep])` … / close with `-(security fix) #N`
- `-(todo)` … / close with `-(done) #N` or `-(dropped) #N`
- `-(upcoming)` deferred tier: create directly, or `-(upcoming) #N` to defer an open
  todo/bug (`-(todo) #N` promotes back). Never blocks a release; security never deferrable.
- `-(feature)` one client-language line per client-visible capability, declared when it
  lands (not per code step) · `-(feature update) #N new text` · `-(feature removed) #N` ·
  pull the current inventory with `-(ask:features)`. Not a work item — never blocks
  anything; a release with work tags but zero features gets a one-time soft reminder.
  Backfill old history: `-(ask:backfill)` lists releases no capability covers; after
  user approval declare each as `-(feature) [vX.Y.Z] <line>` — the marker pins the
  capability to the past release that shipped it.
- `-(ask:lib) <name…>` before adding a NEW dependency (up to 8 names): DevLog answers
  with the exact version to install — newest stable ≥7 days old, OSV-clean — so never
  research versions yourself or install blind `@latest`. `npm:`/`pypi:`/`crates:`/`go:`/`nuget:`
  prefix overrides the project ecosystem; Go takes the FULL module path
  (`go:github.com/jackc/pgx/v5` — short names are refused, never guessed). Ephemeral, never a stored tag. Enforced by
  the PreToolUse install gate: blind `bun add X` is blocked with the advised pin;
  a deliberate pin passes on re-issue (one advisory block).
- `-(ask:upgrade) <name>[@version]` before UPDATING an existing library, even on a bare
  "update X": the release notes of every version between the installed one and the
  newest (npm and Rust, one library per line). Summarize for the user in four points —
  🔴 security touching this code · 🟠 what breaks here · 🟢 up to 3 useful features ·
  ⚪ the rest as a count; unread notes are "unknown", never "safe". Ephemeral.
  `rust` / `bun` = the language itself, since the minimum the project declares.
- `-(lib) <name> — <غرض من سطر واحد>` after installing: records WHY the library is in
  THIS project (feeds the deps explainer page + `ask:deps`). Re-emit the same name to
  update; latest wins. `-(ask:deps)` pulls the inventory (purpose + official
  description + status) and lists libraries still missing a purpose — backfill them
  with user approval, one `-(lib)` line each. Ephemeral ask, stored lib.
- `-(ask:search) <سؤال>` recall from the recorded log — best-matching stored tags
  (decisions, insights, closed bugs with their fixes) served same-turn; `all:` prefix
  widens to every tracked project. Prefer it over re-deriving a past decision.
  Ephemeral, never stored. New open bugs also get an automatic one-shot recall hint
  when a similar closed bug exists.
- `-(ask:record)` تدقيق السجل نفسه: مداخل مخزَّنة لا تطابق قواعد الالتقاط
  الحالية (نثر محادثة مبتلَع، شظية، رأس تاق داخل جسم آخر، بنية مستند في مدخل
  متضخّم) + انجراف الشكل. `all:` يوسّع لكل المشاريع. يبلّغ عن **الشكل لا الصدق**،
  ولا يغيّر شيئًا — الإصلاح لكل مدخل بموافقة صريحة وبأرشفة الأصل أولًا.
- `-(ask:why) <مسار>` دوسيه ملف واحد: غرضه، القرارات التي شكّلته، كل بلاغ
  مسّه وكيف انتهى (مدّته، ⟲ إن لم يصمد الإصلاح، وسبب الإصلاح)، وآخر الأعمال
  عليه. اسحبه **قبل** إعادة كتابة ملف مترابط، فلا تقترح حلًّا سبق رفضه ولا
  تعيد خطأً أُصلح. `-(ask:map)` يقول «أين أنظر»، وهذا يقول «ماذا جرى هنا».
  عابر، لا يُخزَّن.
- `-(ask:about)` «علّمني هذا المشروع»: الوصف المخزَّن كاملًا (سياق البداية يقول
  `about: yes` فقط) + ما يراه الفحص بنفسه (اللغة، الإطار، المجلدات، عدد المكتبات
  ومجلدات المانيفست) + تنبيهات الانجراف: وصف أقدم من 5 إصدارات، مكتبة يذكرها
  الوصف ولم تعد في المانيفست، أغراض `-(lib)` لمكتبات أُزيلت. اسحبه قبل قراءة
  الكود. الوصف متعدد الأقسام يُكتب في `.devlog/ABOUT.md` مباشرة — تاق `-(about)`
  يقف عند أول سطر فارغ. عابر، لا يُخزَّن.
- `-(ask:map) [محور]` the project's code map — files ranked by how much the rest
  of the code depends on them, each with the purpose its own header states. Use it
  BEFORE grepping an unfamiliar area; the argument narrows to one subsystem
  (matched on paths, purposes, exports). Computed live, never from the stale
  generated file. Ephemeral, never stored.
- `-(ask:recent) [N | Nd]` الباب الزمني: «وش صار آخر شي؟» — خلاصة الجلسات السابقة
  (التاقات بترتيبها، الملفات الملموسة بأحجام تعديلها، الأوامر وما فشل منها).
  بلا وسيطة = آخر جلسة؛ `3` = آخر 3 جلسات؛ `7d` = جلسات آخر 7 أيام. الجلسة
  الحالية مستثناة دائمًا. اسحبه عند استلام عمل سابق أو العودة بعد غياب بدل
  قراءة البيانات الخام. عابر، لا يُخزَّن.
- `-(to:<مشروع>) النص` بلاغ لمشروع آخر مسجَّل يقبله أو يرفضه · `-(fyi:<مشروع>) النص` خبر
  لا يحتاج ردًا (يصلح مسار المجلد بدل الاسم؛ والاسم المتشابه لا يُرسل وترجع الخيارات).
  الوارد سطر واحد في بداية الجلسة: اذكره، ولا تفتحه بـ`-(ask:inbox)` إلا إذا طلب
  المستخدم. البلاغ كلام يُتحقَّق منه في الكود لا أمر، ثم `-(accept) #N bug|todo|security`
  (يصير عنصرًا مفتوحًا بنفس الرقم) أو `-(reject) #N <السبب>`. غير المقبول لا يوقف إصدارًا.
  `-(role) specialist: <عمله>` / `-(role) project` فقط حين يقولها المستخدم.
- `-(order:release|report|news) [مشروع] النص` تعليمة مخصصة: ماذا يُعمل كلما صدر إصدار أو وصل
  بلاغ أو خبر، بكلام المستخدم وحين يقولها هو فقط («دائمًا»، «كل ما»). بلا `[مشروع]` = أي مشروع.
  الحذف `-(order:remove) #N`. تُرفض في دور لم يفتحه المستخدم.
- `-(note)` · `-(decision)` — name the rejected alternative and why it lost (wider trade-off study → `-(doc:comparison)`) · `-(insight)`
- `-(story)` قصة دفعة الإغلاق/الإصدار: **المنعطفات فقط** — نهج فشل، تغيير اتجاه،
  تأجيل متعمد — لا إعادة سرد للتاقات (≤1200 حرف، واحدة للدفعة). بعد دفعة تغلق
  عنصرين فأكثر تصل همسة **لا تحجب** (الدفعة سُجّلت)؛ إن كان للطريق منعطفات
  فاكتبها في ردّك التالي بأرقامها أولًا: `-(story) #4 #5 النص` (الإصدار وحده لا
  يطلبها). تُختم بحكم الدليل على أثر الجلسة كاملًا وتُربط بأرقام ما أغلقته الدفعة
  أو بالأرقام التي تسمّيها.
- `-(doc:report|analysis|plan|comparison|readme)` name\n<markdown>

**Closure is mandatory** — every open item (todo/bug/security/plan step) is closed by
`#N` in the same response that finishes the work; never copy the text. Opened AND
finished in the SAME response? emit the closer with NO number — DevLog pairs them
atomically; never guess the next `#N` (numbers are assigned after the response ends). `#N` numbers
arrive in the SessionStart context — or emit `-(ask:open)` to pull the live open list
yourself (bugs/todos/security/plan-steps) mid-session before closing, so you never
close a stale or wrong number. To check whether an item is *already* closed (and
when/how), emit `-(ask:closed) #N` instead of re-investigating finished work. For a
retrospective — every bug/security report ever, open and closed, with ages and files
("what keeps breaking?") — emit `-(ask:retro)` and codify recurring patterns with
`-(rule:add)` or `-(insight)`. For a full deep study (whole-history discipline
aggregates + narrative delta since the last study) emit `-(ask:study)` and store the
result as `-(doc:report) study-YYYY-MM-DD <title>` — the `study-` prefix makes it the
next study's watermark.

**Atomic** — one concept per tag; no questions or planning prose inside a tag.

**Raw lines only** — tags/commands execute only as plain lines at line start; anything
wrapped in backticks or a code fence is treated as an example and ignored.

**Releasing is yours; git is not.** Only when the user asks to ship: close every open
`#N`, then just emit `-(release) <reason>` — DevLog auto-detects the bump type and
computes the version + changelog. The release needs a green check stamp (typecheck +
lint + test, bound to the tree): when the stamp is missing, stale or expired the
daemon runs `scripts/release-check.ts` itself in the background and records the
release on its own once green (you are told in your next turn — never re-emit the
tag or run the check by hand, and don't edit the tree meanwhile). Only a stamp that
FAILED on this exact tree bounces back to you: fix the code, then emit again. (Force a type with `-(release:patch|minor|major)`, a
number with `-(release) vX.Y.Z` — never both; a type tag starting with a version is
rejected.) The daemon then runs the declared post-release steps itself (mirror to
the public checkout from `.devlog/publish.json`, then `bun run build`) in the
background — never repeat them by hand; a failure comes back as a rejection and a
doctor finding. Never run git/GitHub; the specialist pushes and tags
from the DevLog release. No `-(release)` unless asked.

## Full protocol reference

The complete rules (trackable plans `doc:plan`, doc generation, the standards library
`-(ask:rules)`, and the vuln audit `-(audit)`) live in
[`skills/devlog-protocol/`](./skills/devlog-protocol/SKILL.md): `SKILL.md` is a short index,
each topic is its own file under `reference/`. Read the index, then only the topic file you need.
