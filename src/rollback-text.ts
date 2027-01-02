// What undoing a release did to the version files, in words: one text for the session
// and for the project's changelog, so the two cannot tell different stories.

export interface RollbackFiles {
  restoredTo?: string | null;
  manifestsRestored?: string[];
  /** Name and version of each file put back (releases that recorded their files). */
  versions?: Array<{ file: string; to: string }>;
  manifestsKept?: string[];
  manifestsFailed?: Array<{ file: string; missing: boolean; error: string }>;
  leftAsIs?: boolean;
}

export function rollbackText(rb: RollbackFiles, L: (en: string, ar: string) => string): string {
  const many = rb.manifestsRestored?.length ?? 0, kept = rb.manifestsKept?.length ?? 0, failed = rb.manifestsFailed ?? [];
  const each = rb.versions?.map(v => `${v.file} → ${v.to}`).join(L(", ", "، "));
  const out: string[] = [];
  if (rb.restoredTo) {
    out.push((many > 1
      ? L(`${many} version files restored, each to what it held before`, `استُرجِعت ${many} ملفات نسخة، كلٌّ إلى ما كان عليه`) + (each ? ` (${each})` : "")
      : L(`manifest restored to ${rb.restoredTo}`, `استُرجِع المانيفست إلى ${rb.restoredTo}`))
      + (kept ? L(` (${kept} left as is — changed since)`, ` (${kept} بقي كما هو — تغيّر بعد الإصدار)`) : ""));
  } else if (rb.leftAsIs) {
    out.push(L("manifest left as is — its version changed after that release", "المانيفست بقي كما هو — نسخته تغيّرت بعد ذلك الإصدار"));
  }
  if (failed.length) {
    const why = failed.map(f => `${f.file} (${f.missing ? L("the file is missing", "الملف غير موجود") : L(`could not be written: ${f.error}`, `تعذّرت الكتابة: ${f.error}`)})`).join(L(", ", "، "));
    out.push(L(`NOT restored: ${why}`, `لم يُستعَد: ${why}`));
  }
  return out.join(L("; ", "؛ ")) || L("manifest not restored (no prior reference) — check manually if needed", "لم يُسترجَع المانيفست (لا مرجع سابق) — تحقّق يدوياً إن لزم");
}
