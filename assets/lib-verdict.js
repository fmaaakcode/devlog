// Which scan result belongs to which library when npm and crates.io both have one
// of that name. The browser's copy of src/lib-verdict.ts, where the rule is
// explained; test/lib-verdict.test.ts holds the two together. Pure (no DOM).

const SEVERITY = ["none", "low", "moderate", "high", "critical"];
const badness = (v) =>
    v.icon === "warning" || v.icon === "x" || v.vulns > 0 ? 10 + SEVERITY.indexOf(v.severity || "none") : v.isLatest === false ? 1 : 0;

export function addVerdict(map, name, v) {
    const cur = map[name];
    if (!cur?.eco || !v.eco || cur.eco === v.eco) {
        map[name] = v;
        return;
    }
    map[`${cur.eco}:${name}`] ??= cur;
    map[`${v.eco}:${name}`] = v;
    if (badness(v) > badness(cur)) map[name] = v;
}

export function verdictOf(map, name, eco) {
    const own = eco ? map?.[`${eco}:${name}`] : undefined;
    if (own) return own;
    const plain = map?.[name];
    return plain && eco && plain.eco && plain.eco !== eco ? undefined : plain;
}
