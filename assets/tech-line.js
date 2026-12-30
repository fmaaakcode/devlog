// The one line that says what a project is built with: «TypeScript 7.0.2 · Bun 1.4.5+»,
// «Rust 1.99 · Wry 0.58.2», «C++23 · Qt 6.8.2». The top bar used to carry language,
// framework and runtime as three chips, and the language showed twice in every one
// of them. Pure (no DOM, no imports) so the unit test runs it as is.

// Runtime names that ARE the language: their version belongs to it.
const COMPILER_OF = { rustc: "Rust", MSVC: "C++", GCC: "C++", Clang: "C++" };

/** ">=1.4.5" → "1.4.5+", "^6.0.3" → "6.0.3": a minimum is not an exact pin. */
const ver = (v) => {
    const s = String(v || "").trim().replace(/([<>=~^])\s+/g, "$1");
    // "<20", ">20", ">=18 <22", "^18 || ^20": shortened they would all read alike.
    if (/<|^>(?!=)|\s|\|/.test(s)) return s;
    const bare = s.replace(/^[\s^~>=<v]+/, "").trim();
    return bare && s.startsWith(">=") ? `${bare}+` : bare;
};

export function techLine(p) {
    const rt = p.runtime || {};
    const lang = /^unknown$/i.test(p.language || "") ? "" : p.language || "";
    const edition = String(rt.edition || "").trim();
    let head = lang, runtime = rt.name || "";
    if (/^TS\s/i.test(edition) && lang === "TypeScript") {
        head = `${lang} ${edition.slice(2).trim()}`;
    } else if (lang && edition.length > lang.length && edition.toLowerCase().startsWith(lang.toLowerCase())) {
        head = lang + edition.slice(lang.length);          // "c++23" → "C++23"
    } else if (lang && (runtime === lang || COMPILER_OF[runtime] === lang)) {
        head = `${lang} ${ver(rt.version)}`.trim();
    }
    if (runtime && (runtime === lang || COMPILER_OF[runtime] === lang)) runtime = "";
    if (runtime) runtime = `${runtime} ${ver(rt.version)}`.trim();
    // "Wry (WebView) 0.58.2" → "Wry 0.58.2"; the full name stays in the popup.
    const framework = String(p.framework || "").replace(/\s*\([^)]*\)/g, "").trim();
    return [head, framework, runtime].filter(Boolean).join(" · ");
}
