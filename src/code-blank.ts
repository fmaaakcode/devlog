// Blanks the code in an assistant message, so a tag or command that is only
// SHOWN as an example never executes. One rule for every scanner (tag-parser,
// rule commands, asks, `?open`): each used to carry its own copy, and all of
// them knew ``` but not ~~~, so an example inside a ~~~ block closed items,
// removed rules and could even cut a release.
//
// Blanking preserves length: offsets in the result map 1:1 onto the original,
// and callers slice the content from the original.

// One alternation, not two passes: whichever fence opens first owns the text up
// to its closer. ~~~ counts only at line start (`~~~` mid-prose is not a fence);
// an unclosed one is a typo and blanks nothing, like an unclosed ```.
const FENCE_RE = /```[\s\S]*?```|^[ \t]*(~{3,})(?!~)[^\n]*\n(?:[^\n]*\n)*?[ \t]*\1~*[ \t]*\r?$/gm;
const INLINE_RE = /`[^`\n]*`/g;

const spaces = (m: string): string => " ".repeat(m.length);

/** Fenced blocks → spaces; inline code is left alone. */
export const blankFences = (text: string): string => text.replace(FENCE_RE, spaces);

/** Fenced blocks and inline code → spaces. */
export const blankCode = (text: string): string => blankFences(text).replace(INLINE_RE, spaces);

/** Fenced blocks removed outright (NOT length-preserving): for stored text. */
export const dropFences = (text: string): string => text.replace(FENCE_RE, "");
