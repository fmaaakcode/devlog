// Cutting text at a length limit. A character outside the basic plane (every emoji)
// takes two UTF-16 units; a plain slice can keep the first and drop the second,
// which is not valid text and turns into "\uFFFD" once written as UTF-8.

/** The first `max` units of `s`, never ending on half a character. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
