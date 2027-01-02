// Dashboard i18n (#700): the ONLY place UI strings live. Every dashboard asset
// pulls its text from DICT via t(); the guard test (dashboard-i18n-guard) fails
// the build if an Arabic literal appears anywhere else in the dashboard assets.
// Language resolution: localStorage "devlog-lang" wins; otherwise the server's
// default (DEVLOG_LANG) stamped on <html data-default-lang> at serve time
// (routes-static #701); "ar" as the last-resort default (historic behavior).
// Import-safe under bun test: no DOM/localStorage access at module load.

import { FEATURES_DICT } from "./features-i18n.js";
import { INBOX_DICT } from "./inbox-i18n.js";

export const DICT = {
  // ===== dialogs / shared =====
  "core.alertTitle": { en: "Notice", ar: "تنبيه" },
  "core.confirmTitle": { en: "Confirm", ar: "تأكيد" },
  "core.confirmOk": { en: "Yes, do it", ar: "نعم، نفّذ" },
  "core.cancel": { en: "Cancel", ar: "إلغاء" },
  "core.promptTitle": { en: "Input", ar: "إدخال" },
  "core.promptOk": { en: "OK", ar: "موافق" },
  "core.ok": { en: "OK", ar: "حسنًا" },
  "core.close": { en: "Close", ar: "إغلاق" },
  "core.errorMsg": { en: "Error: {msg}", ar: "خطأ: {msg}" },
  "core.deleteForever": { en: "Delete permanently", ar: "احذف نهائيًا" },
  "core.deleteFailed": { en: "Delete failed", ar: "فشل الحذف" },
  "core.deleteTagConfirm": {
    en: "Delete this {label} permanently?\nUse this only for a false positive or a mistaken entry. For a real fix use -(security fix) #N or -(bug fix) #N.",
    ar: "حذف هذه الـ{label} نهائياً؟\nاستخدم هذا فقط للـfalse positive أو الإدخال الخاطئ. للإصلاح الفعلي استخدم -(security fix) #N أو -(bug fix) #N.",
  },
  "tag.security": { en: "vulnerability", ar: "ثغرة" },
  "tag.bug": { en: "bug", ar: "خلل" },
  "tag.generic": { en: "tag", ar: "تاق" },
  "core.stepsInPlan": { en: "{code} — {n} steps in \"{title}\"", ar: "{code} — {n} خطوة في \"{title}\"" },
  "core.openedAt": { en: "Opened: {ts}", ar: "فُتحت: {ts}" },
  "misc.loading": { en: "Loading…", ar: "جاري التحميل…" },
  // ===== phone notifications (ntfy) — dashboard-notify.js =====
  "ntf.btn": { en: "Phone alerts", ar: "تنبيهات الجوال" },
  "ntf.btnTitle": { en: "Send new vulnerabilities and release results to your phone (ntfy)", ar: "أرسل الثغرات الجديدة ونتائج الإصدار لجوالك (ntfy)" },
  "ntf.title": { en: "Phone notifications (ntfy)", ar: "تنبيهات الجوال (ntfy)" },
  "ntf.loadFail": { en: "Failed to load notification settings", ar: "فشل تحميل إعدادات التنبيهات" },
  "ntf.enable": { en: "Phone notifications", ar: "تنبيهات الجوال" },
  "ntf.enableSub": { en: "Off by default. For all projects on this machine.", ar: "مقفلة افتراضيًا. لكل المشاريع على هذا الجهاز." },
  "ntf.envActive": { en: "DEVLOG_NTFY_URL is set — it overrides the channel below.", ar: "المتغير DEVLOG_NTFY_URL موجود — يتقدّم على القناة أدناه." },
  "ntf.envInvalid": { en: "DEVLOG_NTFY_URL is set but is not a valid server/topic URL — nothing will be sent.", ar: "المتغير DEVLOG_NTFY_URL موجود لكنه ليس رابط خادم/قناة صالحًا — لن يُرسل شيء." },
  "ntf.topicTitle": { en: "Your channel", ar: "قناتك" },
  "ntf.copy": { en: "Copy", ar: "نسخ" },
  "ntf.copied": { en: "Copied.", ar: "نُسخ." },
  "ntf.copyFail": { en: "Copy failed — select the name and copy it by hand.", ar: "فشل النسخ — حدّد الاسم وانسخه يدويًا." },
  "ntf.steps": {
    en: "1. Install the free <b>ntfy</b> app on your phone.<br>2. Tap <b>+</b> and paste the channel name (server: {server}).<br>3. Press <b>Send test</b> below.",
    ar: "١. نزّل تطبيق <b>ntfy</b> المجاني على جوالك.<br>٢. اضغط <b>+</b> والصق اسم القناة (الخادم: {server}).<br>٣. اضغط <b>أرسل تجربة</b> أدناه.",
  },
  "ntf.test": { en: "Send test", ar: "أرسل تجربة" },
  "ntf.sending": { en: "Sending…", ar: "جارٍ الإرسال…" },
  "ntf.testOk": { en: "Sent — check your phone.", ar: "أُرسلت — شيّك جوالك." },
  "ntf.testFail": { en: "Not sent", ar: "لم تُرسل" },
  "ntf.regen": { en: "New channel", ar: "قناة جديدة" },
  "ntf.secret": { en: "The channel name is a password: anyone who knows it can read your alerts. Don't share it.", ar: "اسم القناة كلمة سر: من يعرفه يقرأ تنبيهاتك. لا تشاركه." },
  "ntf.eventsTitle": { en: "What to send", ar: "وش يوصلك" },
  "ntf.ev.security": { en: "New vulnerabilities", ar: "الثغرات الجديدة" },
  "ntf.ev.securitySub": { en: "Once per new vulnerability, from the daily scan.", ar: "مرة واحدة لكل ثغرة جديدة، من الفحص اليومي." },
  "ntf.ev.release": { en: "Release result", ar: "نتيجة الإصدار" },
  "ntf.ev.releaseSub": { en: "When a background release finishes or fails.", ar: "عند نجاح أو فشل إصدار يكمل في الخلفية." },
  "ntf.ev.outdatedDigest": { en: "Weekly update digest", ar: "ملخص التحديثات الأسبوعي" },
  "ntf.ev.outdatedDigestSub": { en: "How many libraries have updates, per project — once a week.", ar: "كم مكتبة لها تحديث في كل مشروع — مرة في الأسبوع." },
  "ntf.ev.detailed": { en: "Include library names", ar: "اذكر أسماء المكتبات" },
  "ntf.ev.detailedSub": { en: "Off: only severity and project. On: library and version too — they pass through the ntfy server.", ar: "مقفل: الخطورة والمشروع فقط. مفعّل: المكتبة ونسختها أيضًا — وتمر على خادم ntfy." },
  "ntf.advTitle": { en: "Advanced: your own channel or server", ar: "متقدم: قناتك أو خادمك الخاص" },
  "ntf.advSub": { en: "For a reserved ntfy.sh topic or a self-hosted server. Leave the token empty to keep the stored one.", ar: "لقناة محجوزة على ntfy.sh أو خادم خاص. اترك المفتاح فارغًا لإبقاء المحفوظ." },
  "ntf.server": { en: "Server", ar: "الخادم" },
  "ntf.topic": { en: "Channel name", ar: "اسم القناة" },
  "ntf.token": { en: "Access token (optional)", ar: "مفتاح الدخول (اختياري)" },
  "ntf.tokenStored": { en: "one is stored", ar: "يوجد مفتاح محفوظ" },
  "ntf.save": { en: "Save", ar: "حفظ" },
  "ntf.clearToken": { en: "Remove token", ar: "احذف المفتاح" },
  "ntf.autoTitle": { en: "Start DevLog with the computer", ar: "تشغيل DevLog مع الجهاز" },
  "ntf.autoLabel": { en: "Keep DevLog running after a restart", ar: "خلّ DevLog يشتغل بعد إعادة التشغيل" },
  "ntf.autoOn": { en: "On — Windows checks every minute and starts DevLog if it stopped.", ar: "مفعّل — الويندوز يتأكد كل دقيقة ويشغّل DevLog لو كان متوقفًا." },
  "ntf.autoOff": { en: "Off — after a restart, scans and alerts wait until you open a Claude session.", ar: "مقفل — بعد إعادة تشغيل الجهاز، الفحص والتنبيهات تنتظر لين تفتح جلسة Claude." },
  "ntf.autoStale": { en: "Registered from another DevLog copy (likely before an update).", ar: "مسجّل من نسخة DevLog ثانية (غالبًا قبل تحديث)." },
  "ntf.autoRepoint": { en: "Point it at this copy", ar: "وجّهه لهذي النسخة" },
  "ntf.autoUnsupported": { en: "Available on Windows only for now. On macOS and Linux, DevLog starts with your first Claude session after a restart.", ar: "متاح للويندوز فقط حاليًا. على ماك ولينكس، DevLog يشتغل مع أول جلسة Claude بعد إعادة التشغيل." },
  "lang.toggle": { en: "🌐 عربي", ar: "🌐 EN" },
  "lang.toggleTitle": { en: "التبديل إلى العربية", ar: "Switch to English" },

  // ===== tag / filter labels =====
  "tagLabel.plan": { en: "Plan", ar: "خطة" },
  "tagLabel.built": { en: "Built", ar: "بناء" },
  "tagLabel.todo": { en: "Task", ar: "مهمة" },
  "tagLabel.done": { en: "Done", ar: "منجز" },
  "tagLabel.dropped": { en: "Dropped", ar: "ملغي" },
  "tagLabel.bug found": { en: "Bug", ar: "خلل" },
  "tagLabel.bug fix": { en: "Fix", ar: "إصلاح" },
  "tagLabel.security": { en: "Security", ar: "أمني" },
  "tagLabel.security fix": { en: "Security fix", ar: "إصلاح أمني" },
  "tagLabel.release": { en: "Release", ar: "إصدار" },
  "tagLabel.note": { en: "Note", ar: "ملاحظة" },
  "tagLabel.update": { en: "Update", ar: "تحديث" },
  "tagLabel.refactor": { en: "Refactor", ar: "إعادة هيكلة" },
  "tagLabel.outdated": { en: "Outdated", ar: "قديم" },
  "tagLabel.decision": { en: "Decision", ar: "قرار" },
  "tagLabel.insight": { en: "Insight", ar: "استبصار" },
  // Stored types that had no label (#1145) — rendered raw in an Arabic UI.
  "tagLabel.story": { en: "Story", ar: "قصة" },
  "tagLabel.about": { en: "About", ar: "تعريف" },
  "tagLabel.desc": { en: "Identity", ar: "هوية" },
  "tagLabel.doc:report": { en: "Report", ar: "تقرير" },
  "tagLabel.doc:analysis": { en: "Analysis", ar: "تحليل" },
  "tagLabel.doc:plan": { en: "Plan doc", ar: "وثيقة خطة" },
  "tagLabel.doc:comparison": { en: "Comparison", ar: "مقارنة" },
  "tagLabel.doc:readme": { en: "README", ar: "README" },
  "tagLabel.security:dep": { en: "Security (dep)", ar: "أمني (تبعية)" },
  "tagLabel.security:own": { en: "Security (code)", ar: "أمني (كود)" },
  "tagLabel.feature": { en: "Feature", ar: "ميزة" },
  "tagLabel.feature update": { en: "Feature update", ar: "تحديث ميزة" },
  "tagLabel.feature removed": { en: "Feature removed", ar: "ميزة أُزيلت" },
  "tagLabel.lib": { en: "Library", ar: "مكتبة" },
  "filter.all": { en: "All", ar: "الكل" },
  "filter.build": { en: "Build", ar: "البناء" },
  "filter.bugs": { en: "Bugs", ar: "الأخطاء" },
  "filter.security": { en: "Security", ar: "الأمان" },
  "filter.tasks": { en: "Tasks", ar: "المهام" },
  "filter.knowledge": { en: "Knowledge", ar: "معرفة" },
  "filter.other": { en: "Other", ar: "أخرى" },

  // ===== hover popovers =====
  "pop.empty": { en: "(empty)", ar: "(فارغ)" },
  "pop.emptyRescan": { en: "(empty — a rescan may be needed)", ar: "(فارغ — قد تحتاج إعادة مسح)" },
  "pop.noAbout": {
    en: "No about content for this project. Send `-(about) ...` to add it.",
    ar: "لا يوجد محتوى about لهذا المشروع. أرسل `-(about) ...` لإضافته.",
  },
  "pop.lastRelease": { en: "Latest release", ar: "آخر إصدار" },
  "pop.releasedAt": { en: "Released {when} — click to open the releases page", ar: "صدر {when} — اضغط لفتح صفحة الريليزات" },

  // ===== vulnerability modal / scan =====
  "vuln.fixLine": { en: "Upgrade to <b>{ver}</b> {rest}", ar: "رقِّ لـ <b>{ver}</b> {rest}" },
  "vuln.someNoFix": { en: "(some remain unfixed)", ar: "(يبقى بعضها بلا إصلاح)" },
  "vuln.closesAll": { en: "to close them all", ar: "لإغلاقها كلها" },
  "vuln.unmaintained": { en: "unmaintained", ar: "غير مُصان" },
  "vuln.unsound": { en: "unsound", ar: "غير سليم (unsound)" },
  "vuln.notice": { en: "notice", ar: "إشعار" },
  "vuln.noFix": { en: "no fix", ar: "لا إصلاح" },
  "vuln.indirect": { en: "Indirect library — not in your manifest", ar: "مكتبة فرعية — ليست في ملف مكتباتك" },
  "vuln.via": { en: "pulled in by: {chain}", ar: "جاية عن طريق: {chain}" },
  "vuln.chainSep": { en: " → ", ar: " ← " },
  "vuln.fixIndirect": { en: "Force <b>{ver}</b> in overrides, or update <b>{top}</b> to a release that already carries it", ar: "افرض <b>{ver}</b> في overrides، أو حدّث <b>{top}</b> لإصدار يحملها" },
  "vuln.noDetails": { en: "details unavailable", ar: "تفاصيل غير متوفّرة" },
  "vuln.scanHint": { en: "Run a security scan for per-CVE details.", ar: "اضغط «افحص الآن» لتفاصيل كل ثغرة." },
  "vuln.modalTitle": { en: "Vulnerabilities — {lib}", ar: "ثغرات {lib}" },
  "vuln.clickDetails": { en: "{text} — click for vulnerability details", ar: "{text} — اضغط لتفاصيل الثغرات" },
  "vuln.scanBtn": { en: "Security scan", ar: "فحص أمني" },
  "vuln.scanning": { en: "Scanning...", ar: "جاري الفحص..." },
  "vuln.connecting": { en: "Contacting the scan server...", ar: "جاري الاتصال بسيرفر الفحص..." },
  "vuln.badStatus": { en: "Unexpected server response (HTTP {status})", ar: "استجابة غير متوقعة من السيرفر (HTTP {status})" },
  "vuln.analyzing": { en: "Results received, analyzing...", ar: "تم استلام النتائج، جاري التحليل..." },
  "vuln.badJson": { en: "Failed to read the server response (invalid JSON)", ar: "فشل قراءة استجابة السيرفر (JSON غير صالح)" },
  "vuln.safeCount": { en: "{n} safe", ar: "{n} آمنة" },
  "vuln.updateCount": { en: "{n} need updates", ar: "{n} تحتاج تحديث" },
  "vuln.dangerCount": { en: "{n} dangerous", ar: "{n} خطيرة" },
  "vuln.otherVersion": { en: "This record is about {tagged}. The details below are the latest scan, of {now}:", ar: "هذا السجل عن النسخة {tagged}. التفاصيل أدناه من آخر فحص، للنسخة {now}:" },
  "vuln.unknownCount": { en: "{n} indeterminate", ar: "{n} غير محسومة" },
  "vuln.nothing": { en: "No libraries to scan", ar: "لا توجد مكتبات لفحصها" },
  "vuln.connFailMsg": { en: "Scan server connection failed — {msg}", ar: "فشل الاتصال بسيرفر الفحص — {msg}" },
  "vuln.connFail": { en: "Scan server connection failed (make sure the scan service is running)", ar: "فشل الاتصال بسيرفر الفحص (تأكد من تشغيل خدمة الفحص)" },
  "scan.rescan": { en: "Rescan", ar: "إعادة مسح" },
  "scan.scanning": { en: "Scanning...", ar: "جاري المسح..." },

  // ===== cards =====
  "card.tags": { en: "TAGS", ar: "التاقات" },
  "card.noTags": { en: "No tags", ar: "لا توجد تاقات" },
  "card.fullHistory": { en: "Show full history ({n} tags)", ar: "عرض كامل التاريخ ({n} تاق)" },
  "card.todos": { en: "TASKS", ar: "المهام" },
  "card.plans": { en: "ACTIVE PLANS", ar: "الخطط النشطة" },
  "card.changes": { en: "CODE CHANGES", ar: "التغييرات في الكود" },
  "card.files": { en: "FILES", ar: "الملفات" },
  "card.noFiles": { en: "No files", ar: "لا توجد ملفات" },
  "card.treeFail": { en: "Failed to load the file tree", ar: "تعذّر تحميل شجرة الملفات" },
  "card.events": { en: "EVENTS", ar: "الأحداث" },
  "card.noEvents": { en: "No events", ar: "لا توجد أحداث" },
  "card.docs": { en: "MEMORY & DOCS", ar: "الذاكرة والتوثيق" },
  "card.addedAt": { en: "Added: {ts}", ar: "أُضيف: {ts}" },

  // ===== errors =====
  "err.fetchProject": { en: "Couldn't fetch project \"{name}\" from the server", ar: "تعذّر جلب بيانات المشروع \"{name}\" من الخادم" },
  "err.retry": { en: "Retry", ar: "أعد المحاولة" },
  "offline.lost": { en: "Lost the connection to DevLog. What you see is from {time}. Retrying…", ar: "انقطع الاتصال بـDevLog. المعروض من {time}، ونعيد المحاولة…" },
  "offline.never": { en: "No live connection to DevLog. Retrying…", ar: "لا يوجد اتصال مباشر بـDevLog، ونعيد المحاولة…" },
  "offline.retry": { en: "Try now", ar: "حاول الآن" },
  "side.loadFail": { en: "Couldn't load the projects", ar: "تعذّر تحميل المشاريع" },
  "err.unknown": { en: "unknown", ar: "غير معروف" },
  "err.failedMsg": { en: "Failed: {msg}", ar: "فشل: {msg}" },
  "err.connServer": { en: "Server connection failed: {msg}", ar: "فشل الاتصال بالخادم: {msg}" },
  "err.connGeneric": { en: "Couldn't reach the server", ar: "تعذّر الاتصال بالخادم" },
  "err.http": { en: "The server refused the request (HTTP {status}) {msg}", ar: "رفض الخادم الطلب (HTTP {status}) {msg}" },
  "err.renderProject": { en: "The server answered, but rendering \"{name}\" failed: {msg}", ar: "أجاب الخادم لكن تعذّر عرض \"{name}\": {msg}" },
  "err.badHash": { en: "The #project= link in the address bar is malformed and was ignored", ar: "رابط #project= في شريط العنوان مشوَّه وتم تجاهله" },
  "sess.loadFail": { en: "Failed to load sessions & processes: {msg}", ar: "فشل تحميل الجلسات والعمليات: {msg}" },
  "models.loadFail": { en: "Failed to load work quality: {msg}", ar: "فشل تحميل جودة العمل: {msg}" },
  "inj.saveFail": { en: "Saving the injection setting failed: {msg}", ar: "فشل حفظ إعداد الحقن: {msg}" },
  "scan.failed": { en: "Rescan failed: {msg}", ar: "فشلت إعادة المسح: {msg}" },
  "stack.layoutUnread": { en: "The saved layout could not be read, so this move was not saved. Reload the page.", ar: "تعذّرت قراءة الترتيب المحفوظ، فلم يُحفظ هذا التحريك. أعد تحميل الصفحة." },
  "stack.saveFail": { en: "Layout not saved: {msg}", ar: "لم يُحفظ الترتيب: {msg}" },
  "stack.resetFail": { en: "Saved layout not cleared on the server: {msg}", ar: "لم يُمسح الترتيب المحفوظ على الخادم: {msg}" },

  // ===== daemon freshness =====
  "fresh.stale": {
    en: "The server is running code older than what's on disk — restart to pick up the update",
    ar: "الخادم يشغّل نسخة أقدم من الكود الموجود على القرص — أعد التشغيل لاستلام التحديث",
  },
  "fresh.restart": { en: "Restart server", ar: "إعادة تشغيل الخادم" },
  "fresh.restarting": { en: "Restarting…", ar: "يعيد التشغيل…" },
  "fresh.failed": { en: "Restart failed — restart the server manually", ar: "تعذّرت الإعادة — أعد تشغيل الخادم يدويًا" },

  // ===== tabs / relative days =====
  "tabs.current": { en: "Current", ar: "الحالية" },
  "tabs.upcoming": { en: "Upcoming", ar: "القادمة" },
  "days.today": { en: "today", ar: "اليوم" },
  "days.yesterday": { en: "yesterday", ar: "أمس" },
  "days.one": { en: "1 day ago", ar: "منذ يوم" },
  "days.two": { en: "2 days ago", ar: "منذ يومين" },
  "days.n": { en: "{d} days ago", ar: "منذ {d} يوم" },
  "days.before": { en: "{d} days ago", ar: "قبل {d} يوم" },

  // ===== security card =====
  "sec.fragile": { en: "MOST FRAGILE", ar: "الأكثر كسرًا" },
  "sec.fragileTitle": { en: "Appeared in {n} bug/security reports", ar: "ظهر في {n} بلاغ خلل/أمان" },
  "sec.fragileOpen": { en: " — {n} of them still open", ar: " — منها {n} ما زال مفتوحًا" },
  "sec.none": { en: "No security issues", ar: "لا توجد مشاكل أمنية" },
  "card.security": { en: "SECURITY & BUGS", ar: "الأمان والأخطاء" },
  "sec.latestReleased": { en: "newest version released", ar: "صدر أحدث إصدار" },
  "sec.behindPart": { en: "{n} releases behind · first newer {d} days ago · ", ar: "متأخر {n} إصدارات · أول إصدار أحدث منذ {d} يوم · " },
  "sec.daysAgoPart": { en: " {d} days ago", ar: " منذ {d} يوم" },
  "sec.reopenTitle": {
    en: "Possible reopen of closed report #{n} — check the old fix for regression",
    ar: "إعادة فتح محتملة للبلاغ المغلق #{n} — افحص انتكاس الإصلاح القديم",
  },
  "sec.delTitle": { en: "Permanent delete (for a false positive or mistaken entry)", ar: "حذف نهائي (لـfalse positive أو إدخال خاطئ)" },
  "sec.openVulns": { en: "Open vulnerabilities", ar: "ثغرات مفتوحة" },
  "sec.openBugs": { en: "Open bugs", ar: "أخطاء مفتوحة" },
  "sec.outdatedLibs": { en: "Outdated libraries", ar: "مكتبات قديمة" },

  // ===== tasks card =====
  "todos.emptyUpcoming": {
    en: "No upcoming items — create one with <code style=\"color:var(--gold)\">-(upcoming)</code> or defer a task with <code style=\"color:var(--gold)\">-(upcoming) #N</code>",
    ar: "لا توجد عناصر قادمة — أنشئ واحدًا بـ<code style=\"color:var(--gold)\">-(upcoming)</code> أو حوّل مهمة بـ<code style=\"color:var(--gold)\">-(upcoming) #N</code>",
  },
  "todos.noneOpen": { en: "No open tasks", ar: "لا توجد مهام مفتوحة" },
  "todos.showDone": { en: "▾ Show finished tasks ({n})", ar: "▾ إظهار المهام المنجزة ({n})" },
  "todos.hideDone": { en: "◂ Hide finished tasks ({n})", ar: "◂ إخفاء المهام المنجزة ({n})" },
  "todos.empty": { en: "No tasks", ar: "لا توجد مهام" },
  // × on an open row — a withdrawal (`-(dropped) #N`), never a delete.
  "todos.dropTitle": {
    en: "Drop this task (recorded as -(dropped) #N — the number and text stay in the history)",
    ar: "إسقاط المهمة (تُسجَّل كـ-(dropped) #N — الرقم والنص يبقيان في السجل)",
  },
  "todos.dropConfirm": {
    en: "Drop {label}?\nIt leaves the open list and is recorded as dropped; the number and text stay in the history (-(ask:closed) #N).",
    ar: "إسقاط {label}؟\nتخرج من قائمة المفتوح وتُسجَّل كمُسقَطة؛ الرقم والنص يبقيان في السجل (-(ask:closed) #N).",
  },
  "todos.dropOk": { en: "Drop", ar: "أسقِط" },
  "todos.dropFailed": { en: "Drop failed", ar: "فشل الإسقاط" },

  // ===== sessions / processes =====
  "sess.bgCount": { en: "{n} background processes", ar: "{n} عملية خلفية" },
  "sess.orphanCount": { en: "{n} orphaned", ar: "{n} معلّقة" },
  "sess.startedAt": { en: "started: {date}", ar: "بدأت: {date}" },
  "sess.none": { en: "No active sessions", ar: "لا توجد جلسات نشطة" },
  "sess.kill": { en: "Kill", ar: "قتل" },
  "sess.title": { en: "Sessions & processes: {name}", ar: "جلسات وعمليات: {name}" },
  "sess.claudeActive": { en: "🟢 Active Claude sessions ({n})", ar: "🟢 جلسات Claude نشطة ({n})" },
  "sess.bgActive": { en: "⚙️ Active background processes ({n})", ar: "⚙️ عمليات خلفية نشطة ({n})" },
  "sess.noneShort": { en: "None", ar: "لا توجد" },
  "sess.orphaned": { en: "⚠️ Orphaned processes from closed sessions ({n})", ar: "⚠️ عمليات معلّقة من جلسات مغلقة ({n})" },
  "sess.refresh": { en: "Refresh", ar: "تحديث" },
  "sess.killConfirm": { en: "Kill process {pid}?", ar: "قتل العملية {pid}؟" },
  "sess.killOk": { en: "Kill process", ar: "اقتل العملية" },
  "sess.refreshFail": { en: "Failed to refresh processes: {msg}", ar: "فشل تحديث العمليات: {msg}" },

  // ===== model stats =====
  "models.title": { en: "Work quality: {name} 📊", ar: "جودة العمل: {name} 📊" },
  "models.explainer": {
    en: "From the project's actual log: every tag is attributed to the model that wrote it (since v3.30.0). \"Regressed\" = its fix was later reopened ⟲ · \"No test\" = fixes that touched no test file, out of those judgeable.",
    ar: "من سجل المشروع الفعلي: كل تاق منسوب للنموذج الذي كتبه (منذ v3.30.0). «انتكس» = إصلاحه عاد وانفتح ⟲ · «بلا اختبار» = إصلاحات لم تلمس ملف اختبار من أصل القابل للحكم.",
  },
  "models.thModel": { en: "Model", ar: "النموذج" },
  "models.thTags": { en: "Tags", ar: "التاقات" },
  "models.thOpened": { en: "Reports opened", ar: "فتح بلاغات" },
  "models.thClosures": { en: "Closures", ar: "إغلاقات" },
  "models.thFixes": { en: "Fixes", ar: "إصلاحات" },
  "models.thReopened": { en: "Regressed ⟲", ar: "انتكس ⟲" },
  "models.thNoTest": { en: "No test", ar: "بلا اختبار" },
  "models.thAvgDays": { en: "Avg close (days)", ar: "متوسط الإغلاق (يوم)" },
  "models.empty": {
    en: "No attributed tags yet — attribution works from v3.30.0 onward; the board fills up with upcoming work.",
    ar: "لا تاقات منسوبة بعد — النسب يعمل من v3.30.0 وصاعدًا، واللوحة تمتلئ مع الشغل القادم.",
  },
  "models.unattributed": {
    en: "{n} historic tags without attribution (pre-dating this feature) — not counted in the table.",
    ar: "{n} تاق تاريخي بلا نسب (سابق لميزة النسب) — غير محسوب في الجدول.",
  },

  // ===== stat numbers / progress =====
  "stats.todos": { en: "tasks", ar: "مهام" },
  "stats.bugs": { en: "bugs", ar: "خلل" },
  "stats.sec": { en: "security", ar: "أمني" },
  "stats.outdated": { en: "outdated", ar: "قديمة" },
  "stats.staleKept": {
    en: "Stale verdicts — /api/verdicts refresh failed; showing the last good snapshot",
    ar: "أحكام قديمة — تعذّر تحديث /api/verdicts؛ تُعرض آخر لقطة سليمة",
  },
  "stats.staleOpen": {
    en: "Couldn't fetch /api/verdicts — items shown as open by default",
    ar: "تعذّر جلب /api/verdicts — تُعرض العناصر كمفتوحة افتراضًا",
  },
  "stats.fixed": { en: "fixed", ar: "مُصلحة" },
  "stats.releases": { en: "releases", ar: "إصدار" },

  // ===== plans card =====
  "plans.emptyUpcoming": {
    en: "No upcoming plans — defer one with the ☾ button or with <code style=\"color:var(--gold);font-family:'Cascadia Code',monospace\">-(upcoming) #N</code> on one of its steps.",
    ar: "لا خطط قادمة — أجّل خطة بزر ☾ أو بـ<code style=\"color:var(--gold);font-family:'Cascadia Code',monospace\">-(upcoming) #N</code> على إحدى خطواتها.",
  },
  "plans.empty": {
    en: "No active plans. Send <code style=\"color:var(--gold);font-family:'Cascadia Code',monospace\">-(doc:plan) name</code> to start one.",
    ar: "لا توجد خطط نشطة. أرسل <code style=\"color:var(--gold);font-family:'Cascadia Code',monospace\">-(doc:plan) name</code> لبدء واحدة.",
  },
  "plans.promote": { en: "Promote to current plans", ar: "ترقية إلى الخطط الحالية" },
  "plans.completeNoDefer": { en: "Plan complete — only incomplete plans can be deferred", ar: "الخطة مكتملة — التأجيل للخطط غير المكتملة فقط" },
  "plans.stepUpcoming": { en: "Upcoming step — deferred with -(upcoming) #N; promote with -(todo) #N", ar: "خطوة قادمة — مؤجَّلة بـ-(upcoming) #N؛ رقِّها بـ-(todo) #N" },
  "plans.defer": { en: "Defer to upcoming (doesn't block releases)", ar: "تأجيل إلى القادمة (لا توقف الإصدار)" },
  "plans.hideTitle": { en: "Hide from the dashboard (files remain)", ar: "إخفاء من الداشبورد (الملفات تبقى)" },
  "plans.hideCompleted": { en: "◂ Hide {n} completed plans", ar: "◂ إخفاء {n} خطة مكتملة" },
  "plans.showCompleted": { en: "▾ Show {n} completed plans", ar: "▾ إظهار {n} خطة مكتملة" },
  "plans.toggleFail": { en: "Failed to toggle the plan's state", ar: "فشل تبديل حالة الخطة" },
  "plans.hideConfirm": {
    en: "Hide plan \"{title}\" from the dashboard?\nThe files (.md/.html) remain — restore it by re-sending -(doc:plan) with the same name.",
    ar: "إخفاء الخطة \"{title}\" من الداشبورد؟\nالملفات (.md/.html) تبقى — يمكن استعادتها بإعادة إرسال -(doc:plan) بنفس الاسم.",
  },
  "plans.hideOk": { en: "Hide plan", ar: "أخفِ الخطة" },
  "plans.hideFail": { en: "Hide failed", ar: "فشل الإخفاء" },

  // ===== server control =====
  "srv.stop": { en: "Stop server", ar: "إيقاف السيرفر" },
  "srv.stopTitle": { en: "Stop the server (auto-restarts under bun --watch)", ar: "إيقاف السيرفر (يعود تلقائياً مع bun --watch)" },
  "srv.stopConfirm": {
    en: "Stop the server?\nIf it runs under `bun --watch` it restarts automatically; otherwise you'll need to start it manually.",
    ar: "إيقاف السيرفر؟\nإذا كان مُشغَّلاً بـ`bun --watch` فسيعود تلقائياً، وإلا ستحتاج تشغيله يدوياً.",
  },
  "srv.stopOk": { en: "Stop it", ar: "أوقف السيرفر" },
  "srv.stopping": { en: "Stopping...", ar: "...جاري الإيقاف" },

  // ===== changes / file story / diff =====
  "changes.empty": { en: "No edits yet", ar: "لا توجد تعديلات بعد" },
  "changes.archivedTitle": { en: "Content stripped by retention", ar: "المحتوى مُجرَّد بعد retention" },
  "changes.storyTitle": { en: "File story", ar: "قصة الملف" },
  "changes.loadFail": { en: "Failed to load changes: {msg}", ar: "فشل تحميل التغييرات: {msg}" },
  "story.noTags": { en: "No tags linked to this file yet", ar: "لا تاقات مرتبطة بهذا الملف بعد" },
  "story.noEvents": { en: "No recorded edits", ar: "لا تعديلات مسجلة" },
  "story.tags": { en: "Tags ({n})", ar: "التاقات ({n})" },
  "story.events": { en: "Edits ({n})", ar: "التعديلات ({n})" },
  "story.loadFail": { en: "Failed to load the file story: {msg}", ar: "فشل تحميل قصة الملف: {msg}" },
  "diff.none": { en: "No difference", ar: "لا فرق" },

  // ===== sidebar =====
  "side.vulnDanger": { en: "Has libraries with known vulnerabilities", ar: "يحتوي مكتبات ذات ثغرات أمنية" },
  "side.vulnWarn": { en: "Has outdated libraries", ar: "يحتوي مكتبات غير محدثة" },
  "side.vulnSafe": { en: "All libraries clean and up to date", ar: "كل المكتبات سليمة ومحدثة" },
  "side.liveTitle": { en: "Claude Code session running · PID {pids}", ar: "جلسة Claude Code شغّالة · PID {pids}" },
  "side.liveShort": { en: "Session running · PID {pids}", ar: "جلسة شغّالة · PID {pids}" },
  "side.deleteTitle": { en: "Delete project", ar: "حذف المشروع" },
  "side.empty": {
    en: "No projects yet<br>Start working in any project and it appears here automatically",
    ar: "لا توجد مشاريع بعد<br>ابدأ العمل في أي مشروع وسيظهر هنا تلقائياً",
  },
  "side.search": { en: "Find a project", ar: "ابحث عن مشروع" },
  "side.vulnOnly": { en: "Only projects with vulnerable libraries", ar: "المشاريع التي في مكتباتها ثغرات فقط" },
  "side.noMatch": { en: "No match", ar: "لا يوجد مطابق" },
  "side.active": { en: "Active (last 7 days)", ar: "نشطة (آخر 7 أيام)" },
  "side.activeEmpty": { en: "No active projects", ar: "لا توجد مشاريع نشطة" },
  "side.other": { en: "Other projects", ar: "باقي المشاريع" },
  "side.otherEmpty": { en: "None", ar: "لا يوجد" },

  // ===== maintenance / import =====
  "maint.import": { en: "Import a project log", ar: "استيراد سجل مشروع" },
  "maint.importTitle": { en: "Adds a project's log exported from another computer (JSON file)", ar: "يضيف سجل مشروع صدّرته من جهاز آخر (ملف JSON)" },
  "clean.menu": { en: "Clean up deleted projects ({n})", ar: "تنظيف المشاريع المحذوفة ({n})" },
  "clean.title": { en: "Clean up deleted projects", ar: "تنظيف المشاريع المحذوفة" },
  "clean.warn": { en: "What you tick has its DevLog record deleted for good.", ar: "ما تحدده ينحذف سجله من DevLog نهائيًا، ولا يمكن استرجاعه." },
  "clean.warnSub": {
    en: "Its tags, events and plans go. No file on your computer is touched: these projects' folders have been gone for 30+ days. If you only moved a folder, leave it unticked.",
    ar: "تنحذف تاقاته وأحداثه وخططه. ملفاتك على الجهاز لا تُمَس، فمجلدات هذه المشاريع مختفية منذ أكثر من 30 يومًا. إذا كنت نقلت مجلدًا لمكان آخر فقط، فلا تحدده.",
  },
  "clean.withLog": { en: "Has a record", ar: "فيها سجل" },
  "clean.empty": { en: "Empty", ar: "فاضية" },
  "clean.holds": { en: "{tags} tags · {plans} plans", ar: "{tags} تاق · {plans} خطة" },
  "clean.nothing": { en: "empty", ar: "فاضي" },
  "clean.go": { en: "Delete the ticked records ({n})", ar: "حذف سجل المحدد ({n})" },
  "clean.none": { en: "Nothing to clean up.", ar: "لا يوجد شيء للتنظيف." },
  "clean.more": { en: "• and {n} more", ar: "• و{n} غيرها" },
  "clean.confirm": { en: "⚠️ The DevLog record of {n} project(s) will be deleted for good and cannot be brought back. Files on your computer are not touched. Go ahead?", ar: "⚠️ سينحذف سجل {n} مشروع من DevLog نهائيًا، ولا يمكن استرجاعه. ملفاتك على الجهاز لا تُمَس. متأكد؟" },
  "clean.done": { en: "Deleted the record of {n} project(s).", ar: "انحذف سجل {n} مشروع." },
  "clean.skipped": { en: "Left alone, their folders are back: {list}", ar: "لم تُحذف لأن مجلداتها رجعت: {list}" },
  "imp.badJson": { en: "The file is not valid JSON", ar: "الملف ليس JSON صالحًا" },
  "imp.wrongKind": {
    en: "This is not a DevLog export file — export it with the ⤓ button next to the project name on the other machine.",
    ar: "هذا ليس ملف تصدير DevLog — صدّره من زر ⤓ بجانب اسم المشروع على الجهاز الآخر.",
  },
  "imp.counts": { en: "{tags} tags · {events} events · {plans} plans", ar: "{tags} تاق · {events} حدث · {plans} خطة" },
  "imp.modeMerge": {
    en: "The project exists here: it will merge into its log (duplicates skipped, imported #N numbers shifted above your current ones)",
    ar: "المشروع موجود هنا: سيُدمج في سجله (تخطّي المكرر، وإزاحة أرقام #N المستوردة فوق أرقامك الحالية)",
  },
  "imp.modeNew": { en: "The project doesn't exist here: it will be registered fresh with its numbers as-is", ar: "المشروع غير موجود هنا: سيُسجَّل جديدًا بأرقامه كما هي" },
  "imp.confirm": {
    en: "Import the log of «{project}» ({counts})?\n{mode}.\nA backup of the data files is taken before writing.",
    ar: "استيراد سجل «{project}» ({counts})؟\n{mode}.\nتُؤخذ نسخة احتياطية من ملفات البيانات قبل الكتابة.",
  },
  "imp.ok": { en: "Import", ar: "استورد" },
  "imp.fail": { en: "Import failed", ar: "فشل الاستيراد" },
  "imp.detached": {
    en: "\nThe other machine’s folder ({path}) does not exist here, so the project was registered without a path. Open the local clone in Claude Code once and DevLog will link it.",
    ar: "\nمجلد الجهاز الآخر ({path}) غير موجود هنا، فسُجِّل المشروع بلا مسار. افتح النسخة المحلية في Claude Code مرة واحدة وسيربطها DevLog.",
  },
  "imp.done": {
    en: "Import complete: +{tags} tags, +{events} events, +{plans} plans (+{steps} steps), archive +{archive} lines.\nSkipped (already present): {skipped} · renumbered: {renumbered}.",
    ar: "اكتمل الاستيراد: +{tags} تاق، +{events} حدث، +{plans} خطة (+{steps} خطوة)، أرشيف +{archive} سطر.\nمتخطّى (موجود مسبقًا): {skipped} · معاد ترقيمه: {renumbered}.",
  },
  "imp.archiveFailed": {
    en: "\n\n⚠ These archive months were not merged: {list}. Their file here is busy or damaged. Keep the export file, and import it again once that is fixed.",
    ar: "\n\n⚠ أشهر من الأرشيف لم تُدمج: {list}. ملفها هنا مشغول أو تالف. احتفظ بملف التصدير، وأعد استيراده بعد إصلاح ذلك.",
  },
  "imp.title": { en: "Project import", ar: "استيراد المشروع" },

  // ===== rename / delete project =====
  "ren.prompt": {
    en: "Rename project \"{name}\"\nIts on-disk folder is renamed too (if present), and tags + memory move with it.",
    ar: "إعادة تسمية المشروع \"{name}\"\nسيُعاد تسمية مجلده على القرص أيضاً (إن وُجد)، وتنتقل التاقات والميموري.",
  },
  "ren.title": { en: "Rename", ar: "إعادة تسمية" },
  "ren.ok": { en: "Rename", ar: "أعد التسمية" },
  "ren.fail": { en: "Rename failed", ar: "تعذّرت إعادة التسمية" },
  "ren.movedFolder": { en: "folder → {path}", ar: "المجلد → {path}" },
  "ren.movedMem": { en: "moved {n} memory cards", ar: "نُقل {n} بطاقة ميموري" },
  "ren.skippedMem": { en: "skipped {n} pre-existing cards", ar: "تُخطّي {n} بطاقة موجودة مسبقاً" },
  "ren.doneSkipped": {
    en: "Renamed.\nSkipped {n} memory cards because a counterpart exists at the destination (nothing overwritten).",
    ar: "تمّت إعادة التسمية.\nتُخطّي {n} بطاقة ميموري لوجود نظيرة لها في الوجهة (لم تُطمَس).",
  },
  "del.confirm": { en: "Delete project \"{name}\"?\nAll its tags and events will be deleted.", ar: "حذف المشروع \"{name}\"؟\nسيتم حذف جميع التاقات والأحداث المرتبطة به." },
  "del.ok": { en: "Delete project", ar: "احذف المشروع" },

  // ===== header =====
  "about.hover": { en: "Hover to view details", ar: "مرر الماوس لعرض التفاصيل" },
  "about.missing": { en: "No about — send -(about) to add it", ar: "لا يوجد about — أرسل -(about) لإضافته" },
  "git.noRemote": { en: "No git remote configured", ar: "لا يوجد git remote مضبوط" },
  "hdr.next": { en: "Next release", ar: "الإصدار القادم" },
  "hdr.nextTitle": { en: "Preview the next release before shipping it — generated live, writes nothing", ar: "معاينة الإصدار القادم قبل إصداره — تُولَّد حيًّا ولا تكتب شيئًا" },
  "hdr.clientReport": { en: "Client report", ar: "تقرير العميل" },
  "hdr.clientReportTitle": {
    en: "Client-facing status report: capabilities, latest release and reliability — counts only, no internals or security details",
    ar: "تقرير حالة موجّه للعميل: قدرات النظام وآخر إصدار والاعتمادية — أعداد فقط بلا تفاصيل داخلية أو أمنية",
  },
  "hdr.modelStats": { en: "Work quality", ar: "جودة العمل" },
  "hdr.modelStatsTitle": {
    en: "From your actual log: which model fixed what, whose fixes regressed, who shipped a fix without a test, and which files break most",
    ar: "من سجلك الفعلي: أي نموذج أصلح ماذا، إصلاحات من انتكست، من شحن إصلاحًا بلا اختبار، وأي الملفات أكثر كسرًا",
  },
  "hdr.sessionsTitle": { en: "Active Claude sessions", ar: "جلسات Claude النشطة" },
  "rtPop.engine": { en: "Engine", ar: "المحرك" },
  "rtPop.declared": { en: "declared", ar: "المُعلن" },
  "rtPop.machine": { en: "this machine", ar: "جهازك" },
  "rtPop.ci": { en: "CI", ar: "الـCI" },
  "rtPop.noCi": { en: "No CI workflow found", ar: "لا يوجد ملف CI" },
  "rtPop.latest": { en: "recommended", ar: "الموصى به" },
  "rtPop.fresh": { en: "Just released: {v} ({ago}). We recommend it {when}.", ar: "نزل حديثًا: {v} ({ago})، ننصح به {when}." },
  "rtPop.inDays": { en: "in {d} days", ar: "بعد {d} أيام" },
  "rtPop.freshWhy": { en: "Problems in a new release usually show up in its first week", ar: "مشاكل أي إصدار جديد تظهر غالبًا في أسبوعه الأول" },
  "rtPop.daysAgo": { en: "{d} days ago", ar: "منذ {d} يوم" },
  "rtPop.behind": { en: "Behind the recommended release ({v}), out for over a week", ar: "نسختك أقدم من الموصى به ({v})، وهو متاح منذ أكثر من أسبوع" },
  "rtPop.ciNoPin": { en: "CI workflows exist but pin no version", ar: "ملف CI موجود لكن بلا نسخة مثبّتة" },
  "rtPop.mismatch": { en: "Versions differ — the CI may test something other than what you run", ar: "النسخ مختلفة — قد يختبر الـCI غير ما تشغّله أنت" },
  "statsPop.title": { en: "Stats", ar: "إحصائيات" },
  "statsPop.files": { en: "files", ar: "ملف" },
  "statsPop.libs": { en: "libraries", ar: "مكتبة" },
  "statsPop.dirs": { en: "folders", ar: "مجلد" },
  "statsPop.tags": { en: "tags", ar: "تاق" },
  "statsPop.exts": { en: "File types", ar: "أنواع الملفات" },
  "statsPop.open": { en: "Click to open the project map", ar: "اضغط لفتح خريطة المشروع" },
  "trend.done": { en: "done", ar: "أُنجز" },
  "trend.opened": { en: "opened", ar: "فُتح" },
  "trend.released": { en: "releases", ar: "إصدار" },
  "trend.own": { en: "vulnerabilities in the code", ar: "ثغرة في الكود" },
  "trend.libs": { en: "in libraries", ar: "ثغرة في المكتبات" },

  // ===== libraries =====
  "lib.openPage": { en: "Open the library's page", ar: "فتح صفحة المكتبة" },
  "lib.openVerify": { en: "Open the library's page to verify manually", ar: "فتح صفحة المكتبة للتأكد يدوياً" },
  "lib.vulnCount": { en: "{n} vulnerabilities", ar: "{n} ثغرة" },
  "deps.openTitle": { en: "Click to open the libraries page — purpose, description and status", ar: "اضغط لفتح صفحة المكتبات — الغرض والوصف والحالة" },
  "deps.empty": { en: "No libraries", ar: "لا توجد مكتبات" },
  "deps.freshTitle": { en: "The fix was released {d} days ago — wait before upgrading", ar: "الفيكس صدر قبل {d} يوم — انتظر قبل الترقية" },
  "deps.freshLabel": { en: "⏳ {d} days ago", ar: "⏳ منذ {d} يوم" },

  // ===== context menu / tree =====
  "ctx.openFile": { en: "Open in a new window", ar: "فتح في نافذة جديدة" },
  "ctx.ignoreDir": { en: "Ignore this folder", ar: "تجاهل هذا المجلد" },
  "ctx.ignoreFile": { en: "Ignore this file", ar: "تجاهل هذا الملف" },

  // ===== injection panel =====
  "inj.modalTitle": { en: "Injection", ar: "الحقن" },
  "top.project": { en: "Project ▾", ar: "المشروع ▾" },
  "top.settings": { en: "Settings", ar: "الإعدادات" },
  "topbar.standards": { en: "Standards", ar: "المعايير" },
  "inj.subSessionStart": { en: "Inject the project summary at session start", ar: "حقن ملخص المشروع عند بدء الجلسة" },
  "inj.subUserPrompt": { en: "Automatic reminder of remaining tasks for Claude Code", ar: "تذكير تلقائي بالمهام المتبقية لكلود كود" },
  "inj.subPreRead": { en: "Inject the file's memory before it is read", ar: "حقن ذاكرة الملف قبل قراءته" },
  "inj.outdatedLabel": { en: "Outdated libraries", ar: "مكتبات منتهية" },
  "inj.outdatedSub": { en: "Alert Claude to every outdated library at session start", ar: "تنبيه كلود بكل المكتبات القديمة عند بدء الجلسة" },
  "inj.descLabel": { en: "Description nudge", ar: "تذكير الوصف" },
  "inj.descSub": {
    en: "Nudge Claude to add a missing desc/about. Works even with session-start injection off",
    ar: "تنبيه كلود لإضافة desc/about الناقصَين. يعمل حتى مع إطفاء «حقن البداية»",
  },
  "inj.toolchainLabel": { en: "New Rust / Bun release", ar: "إصدار جديد من Rust أو Bun" },
  "inj.toolchainSub": {
    en: "Tell Claude once per release, so it compares the release notes with this project",
    ar: "إخبار كلود مرة واحدة لكل إصدار، ليقارن ملاحظاته بهذا المشروع",
  },
  "inj.upcomingLabel": { en: "Upcoming line", ar: "سطر القادمة" },
  "inj.upcomingSub": {
    en: "Show deferred (upcoming) items in the session-start summary — informational only, blocks nothing",
    ar: "عرض العناصر المؤجلة (قادمة) في ملخص بداية الجلسة — للعلم فقط، لا توقف شيئًا",
  },
  "inj.claudeMdSub": { en: "Write the project summary into CLAUDE.md (under development)", ar: "كتابة ملخص المشروع في ملف CLAUDE.md (قيد التطوير)" },
  "inj.contextMdSub": { en: "Write extra context into a file (under development)", ar: "كتابة سياق إضافي في ملف (قيد التطوير)" },
  "inj.enforceLabel": { en: "Standards enforcement", ar: "إجبار المعايير" },
  "inj.enforceSub": {
    en: "Checks files as they're written against the project's standards (toolchain versions and similar) and stops a write that breaks one; when a dependency manifest changed, also flags outdated library versions at the end of the turn. Turn it off for projects these checks don't fit — pulling the rules on request stays available.",
    ar: "يفحص الملفات وقت كتابتها مقابل معايير المشروع (نسخ أدوات اللغة وما شابه) ويوقف الكتابة التي تخالف واحدًا منها، وإذا تغيّر ملف المكتبات نبّه في آخر الرد إلى النسخ القديمة. أوقفه للمشاريع التي لا تناسبها هذه الفحوص — سحب القواعد بطلبك يبقى متاحًا.",
  },
  "inj.overrideNote": { en: "⚙️ This project has overrides that take precedence over global", ar: "⚙️ هذا المشروع له إعدادات خاصة تطغى على العام" },
  "inj.clearOverride": { en: "Remove override", ar: "إزالة التخصيص" },
  "inj.wip": { en: "Under development", ar: "قيد التطوير" },
  "inj.histEmpty": { en: "No recorded injections for this project", ar: "لا توجد حقنات مسجلة لهذا المشروع" },
  "inj.chars": { en: "{n}ch", ar: "{n}ح" },
  "inj.view": { en: "View", ar: "عرض" },
  "inj.tabGlobal": { en: "Global settings", ar: "الإعدادات العامة" },
  "inj.tabProject": { en: "Project-specific", ar: "خاص بالمشروع" },
  "inj.groupDynamic": { en: "Dynamic injection (for Claude)", ar: "حقن ديناميكي (لـ Claude)" },
  "inj.groupEnforce": { en: "Enforcement", ar: "الإجبار" },
  "inj.enforceNote": {
    en: "Standards enforcement is set per project — open the «Project-specific» tab.",
    ar: "إجبار المعايير يُضبط لكل مشروع — افتح تبويب «خاص بالمشروع».",
  },
  "inj.groupStatic": { en: "Static injection (project files)", ar: "حقن ثابت (ملفات المشروع)" },
  "inj.preview": { en: "Live preview ({n} chars)", ar: "معاينة حية ({n} حرف)" },
  "inj.previewEmpty": { en: "— nothing would be injected right now —", ar: "— لا يوجد محتوى يُحقن حالياً —" },
  "inj.previewMeta": {
    en: "This is what would be injected right now if a new session started in this project.",
    ar: "هذا ما سيُحقن الآن لو بدأت جلسة جديدة في هذا المشروع.",
  },
  "inj.history": { en: "History ({n})", ar: "السجل التاريخي ({n})" },
  "inj.docTitle": { en: "Injection {type}", ar: "حقنة {type}" },

  // ===== standards viewer =====
  "std.loadFail": { en: "Failed to load standards", ar: "فشل تحميل المعايير" },
  "std.emptyCatalog": { en: "Catalog is empty — add .md files under ~/.claude/standards/", ar: "الكتالوج فارغ — أضف ملفات .md في ~/.claude/standards/" },
  "std.check": { en: "check", ar: "فحص" },
  "std.guide": { en: "guide", ar: "نصيحة" },
  "std.summary": { en: "{cats} categories · {rules} rules · {enforced} blocking checkers", ar: "{cats} تصنيف · {rules} قاعدة · {enforced} فاحص يحجب" },
  "std.scopeProject": { en: "project", ar: "خاص بالمشروع" },
  "std.scopeGlobal": { en: "global", ar: "عام" },
  "std.enforcedTitle": { en: "actively blocks", ar: "يحجب فعلاً" },
  "std.rich": { en: "📄 Extended reference standard — open the file for its details", ar: "📄 معيار مرجعي موسّع — افتح الملف لعرض تفاصيله" },
  "std.noRules": { en: "No rules yet", ar: "لا قواعد بعد" },
  "std.acks": { en: "This project's acks", ar: "مؤكَّدات هذا المشروع (ack)" },

  // ===== updates badge =====
  "upd.badgeTitle": { en: "Tool updates available", ar: "تحديثات الأدوات متاحة" },
  "upd.one": { en: "update", ar: "تحديث" },
  "upd.many": { en: "{n} updates", ar: "{n} تحديثات" },
  "upd.badge": { en: "🔄 {what} available", ar: "🔄 {what} متاحة" },
  "upd.clickDetails": { en: "(click for details)", ar: "(انقر للتفاصيل)" },
  "upd.howPlugin": { en: "\n\nTo update inside Claude Code:\n/plugin marketplace update", ar: "\n\nللتحديث داخل Claude Code:\n/plugin marketplace update" },
  "upd.howGit": { en: "\n\nTo update:\ngit pull then restart the server", ar: "\n\nللتحديث:\ngit pull ثم أعد تشغيل الخادم" },
  "upd.title": { en: "Updates available", ar: "تحديثات متاحة" },
  "upd.body": { en: "Updates available:\n\n{lines}{how}", ar: "تحديثات متاحة:\n\n{lines}{how}" },

  // ===== memory & docs card =====
  "mem.user": { en: "user", ar: "مستخدم" },
  "mem.feedback": { en: "feedback", ar: "ملاحظة" },
  "mem.project": { en: "project", ar: "مشروع" },
  "mem.reference": { en: "reference", ar: "مرجع" },
  "doc.report": { en: "report", ar: "تقرير" },
  "doc.analysis": { en: "analysis", ar: "تحليل" },
  "doc.plan": { en: "plan", ar: "خطة" },
  "doc.comparison": { en: "comparison", ar: "مقارنة" },
  "doc.readme": { en: "readme", ar: "readme" },
  "doc.study": { en: "study", ar: "دراسة" },
  "doc.updatedAt": { en: " — updated {date}", ar: " — آخر تحديث {date}" },
  "doc.noPreview": { en: "Preview unavailable — click the row to open the full page", ar: "المعاينة غير متاحة — اضغط سطر الوثيقة لفتح صفحتها الكاملة" },
  "doc.openFull": { en: "Click to open the full page", ar: "اضغط لفتح الصفحة الكاملة" },
  "doc.memSection": { en: "Memory", ar: "ذاكرة" },
  "doc.docSection": { en: "Docs", ar: "توثيق" },

  // ===== dashboard.html static =====
  "welcome.text": {
    en: "An automatic dev log for all your projects<br>Tracks changes, libraries and security issues<br>Pick a project from the list or just start working",
    ar: "سجل تطوير تلقائي لكل مشاريعك<br>يتتبع التغييرات والمكتبات والمشاكل الأمنية<br>اختر مشروع من القائمة أو ابدأ العمل",
  },

  // ===== deps explainer page =====
  "depsPage.back": { en: "← Dashboard", ar: "→ الداشبورد" },
  "depsPage.h1": { en: "Libraries of", ar: "مكتبات" },
  "depsPage.searchPh": { en: "Search by library name or purpose…", ar: "ابحث باسم المكتبة أو الغرض…" },
  "depsPage.docTitle": { en: "Project libraries", ar: "مكتبات المشروع" },
  "depsPage.title": { en: "Libraries of {project}", ar: "مكتبات {project}" },
  "depsPage.noProject": {
    en: "No project specified — open this page from the dependencies button in the dashboard.",
    ar: "لا مشروع محدد — افتح الصفحة من زر dependencies في الداشبورد.",
  },
  "depsPage.loadFail": { en: "Failed to load libraries: {msg}", ar: "تعذّر تحميل المكتبات: {msg}" },
  "depsPage.unknownProject": { en: "Unknown project.", ar: "مشروع غير معروف." },
  "depsPage.noLibs": { en: "No known libraries for the project yet (they appear after the first scan).", ar: "لا مكتبات معروفة للمشروع بعد (تظهر بعد أول فحص)." },
  "depsPage.coverageFull": { en: "Full coverage — <b>{n}</b> libraries with a recorded purpose", ar: "التغطية كاملة — <b>{n}</b> مكتبة بغرض مسجَّل" },
  "depsPage.coverageMissing": { en: "<b>{missing}</b> of {total} without a recorded purpose", ar: "<b>{missing}</b> من {total} بلا غرض مسجَّل" },
  "depsPage.noPurpose": {
    en: "No recorded purpose — ask Claude: <span dir=\"ltr\">-(ask:deps)</span>",
    ar: "بلا غرض مسجَّل — اطلب من كلود: <span dir=\"ltr\">-(ask:deps)</span>",
  },
  "depsPage.latestTitle": { en: "Latest version", ar: "النسخة الأحدث" },
  "depsPage.orphansHead": { en: "Recorded purposes with no matching manifest library ({n})", ar: "أغراض مسجَّلة بلا مكتبة مطابقة في المانيفست ({n})" },
  "depsPage.forcedHead": { en: "Indirect libraries with a forced version — overrides ({n})", ar: "مكتبات فرعية مفروضة النسخة في overrides ({n})" },
  "depsPage.orphanBadge": { en: "not in manifest", ar: "ليست في المانيفست" },

  // ===== stack map page =====
  "stack.back": { en: "← Home", ar: "← الرئيسية" },
  "stack.searchPh": { en: "Search by name…", ar: "بحث بالاسم…" },
  "stack.searchTitle": { en: "Highlights matches and jumps to them — Enter focuses the best one", ar: "يوهج المطابقات ويقفز إليها — Enter يركّز على الأفضل" },
  "stack.regen": { en: "Regenerate map", ar: "تحديث الخريطة" },
  "stack.regenTitle": { en: "Regenerate DEVLOG_STACK.md from the current code", ar: "إعادة توليد DEVLOG_STACK.md من الكود الحالي" },
  "stack.layoutTitle": { en: "Layout mode", ar: "نوع الترتيب" },
  "stack.layoutRadial": { en: "Radial (default)", ar: "شعاعي (افتراضي)" },
  "stack.layoutForce": { en: "Force (clusters)", ar: "قوى (عناقيد)" },
  "stack.layoutLayered": { en: "Layered (call graph)", ar: "طبقي (call graph)" },
  "stack.activityTitle": { en: "Highlight recently active files", ar: "إبراز الملفات النشطة مؤخراً" },
  "stack.activity": { en: "Activity: {state}", ar: "نشاط: {state}" },
  "stack.activityOn": { en: "Activity: ON", ar: "نشاط: ON" },
  "stack.relayout": { en: "Auto re-layout", ar: "إعادة ترتيب تلقائي" },
  "stack.railLabel": { en: "Tools & isolated", ar: "أدوات ومعزولات" },
  "stack.lines": { en: "{n} lines", ar: "{n} سطر" },
  "stack.tipMeta": { en: "{lines} lines · importance {imp}/3 · {group}", ar: "{lines} سطر · أهمية {imp}/3 · {group}" },
  "stack.unreached": { en: "Not reachable from the entry points", ar: "غير موصول من نقاط الدخول" },
  "stack.hint": {
    en: "Click: isolate neighbors · double-click: open in VS Code · drag: pin position",
    ar: "اضغط: عزل الجوار · اضغط مرتين: فتح في VS Code · اسحب: تثبيت المكان",
  },
  "stack.keys": { en: "Arrows move between files, Enter opens, + and − zoom, Esc clears", ar: "الأسهم تنقلك بين الملفات، وEnter يفتح، و+ و− للتكبير، وEsc للإلغاء" },
  "stack.lastScan": { en: "Last scan: {when}", ar: "آخر مسح: {when}" },
  "stack.generating": { en: "Generating…", ar: "يولّد…" },
  "stack.regenFail": { en: "Regeneration failed", ar: "فشل التحديث" },
  "stack.noProject": { en: "No project specified in ?project=", ar: "لا يوجد مشروع محدد في ?project=" },
  "stack.noStack": { en: "STACK.md not found — run a project scan first", ar: "STACK.md غير موجود — شغّل مسح المشروع أولاً" },

  // ===== features tour page (assets/features-i18n.js) =====
  ...FEATURES_DICT,
  ...INBOX_DICT,
};

// ---------------------------------------------------------------------------
// Runtime. All DOM/localStorage access stays inside functions so the module
// can be imported by bun tests (no DOM) to validate DICT.

const hasDom = () => typeof document !== "undefined";

export function getLang() {
  try {
    const v = localStorage.getItem("devlog-lang");
    if (v === "en" || v === "ar") return v;
  } catch { /* storage unavailable (tests / privacy mode) */ }
  if (hasDom() && document.documentElement.dataset.defaultLang === "en") return "en";
  return "ar";
}

let lang = "ar";
let initialized = false;
function ensureLang() {
  if (!initialized) { lang = getLang(); initialized = true; }
  return lang;
}

export function currentLang() { return ensureLang(); }
export function locale() { return ensureLang() === "ar" ? "ar" : "en"; }
export function uiDir() { return ensureLang() === "ar" ? "rtl" : "ltr"; }

export function setLang(next) {
  ensureLang();
  lang = next === "en" ? "en" : "ar";
  try { localStorage.setItem("devlog-lang", lang); } catch { /* best-effort persistence */ }
}

export function toggleLang() { setLang(ensureLang() === "ar" ? "en" : "ar"); }

export function t(key, params) {
  const entry = DICT[key];
  let s = entry ? (entry[ensureLang()] ?? entry.ar ?? entry.en) : key;
  if (params) {
    // split/join, not replaceAll: a string replacement pattern interprets
    // `$&`, `$'`, `` $` `` and `$$` in the VALUE (GetSubstitution), so a plan
    // titled «Cost $& revenue» rendered as «Cost {title} revenue» (#1149).
    for (const [k, v] of Object.entries(params)) s = s.split(`{${k}}`).join(String(v));
  }
  return s;
}

// Apply the current language to static markup: data-i18n (textContent),
// data-i18n-html (innerHTML — dictionary values are first-party, never user
// data), data-i18n-title (title attr), data-i18n-ph (placeholder), data-i18n-alt (alt), and the
// document direction. Safe to call repeatedly (the language toggle does).
export function applyI18n(root) {
  if (!hasDom()) return;
  const scope = root || document;
  ensureLang();
  document.documentElement.lang = lang;
  document.documentElement.dir = uiDir();
  for (const el of scope.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of scope.querySelectorAll("[data-i18n-html]")) el.innerHTML = t(el.dataset.i18nHtml);
  for (const el of scope.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
  for (const el of scope.querySelectorAll("[data-i18n-ph]")) el.placeholder = t(el.dataset.i18nPh);
  for (const el of scope.querySelectorAll("[data-i18n-alt]")) el.alt = t(el.dataset.i18nAlt);
}
