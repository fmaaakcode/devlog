// Dependency vulnerability + freshness scan for one project, extracted from the
// server's route layer (internal audit report #3) so this ~230-line pipeline is
// unit-testable in isolation instead of only reachable through an HTTP handler.
//
// Two phases, deliberately split around the mutation lock:
//   Phase 1 (no lock): snapshot the project, run all network fetches (native
//     registry latest-versions + OSV advisory tree). Holding `withData` through
//     60s+ of fetches would freeze every other writer.
//   Phase 2 (locked): re-load under `withData` and apply mutations — store vuln
//     results, then reconcile security/outdated/update tags.
//
// A process-wide SCAN_GATE bounds total concurrent scans so a startup sweep of
// many projects can't open a burst of HTTPS connections (rate-limit/ban risk).

import { loadData, withData, normalizeTagContent, assignNum, openSecurity, SECURITY_OPEN_TAGS } from "./data";
import { latestVersions, synthesizeStatus, versionHistories, isVersionBehind, type VersionInfo } from "./registry";
import { behindInfo, type BehindInfo } from "./dep-check";
import { settleGitFix, type PkgVuln } from "./osv";
import { buildScanInventory, scanInventory, pkgKey } from "./vuln-inventory";
import { addVerdict, verdictOf } from "./lib-verdict";
import { chainTo, dependentsGraph, enumerateDepTree } from "./lockfile-tree";
import { loadVulnIgnore } from "./vuln-ignore";
import { broadcast } from "./broadcast";
import { softFail } from "./soft-fail";
import { currentLang } from "./i18n";
import { ecoMap } from "./eco-map";
import type { TagEntry, VulnResult } from "./types";
import { REGISTRY_CHECK_DISABLED, VULN_CHECK_DISABLED } from "./check-flags";
import { loadSettings, maybeSendDigest, notifyPhone, securityMessage, type NewVuln } from "./phone-notify";

const L = <T>(en: T, ar: T): T => (currentLang() === "ar" ? ar : en);

// Global concurrency gate across ALL projects' scans. latestVersions already
// caps to 4 requests per scan, but the startup sweep fired runVulnScan for all
// scannable projects at once → up to ~112 concurrent HTTPS connections in a
// burst. This bounds total in-flight scans so the worst case is SCAN_GATE × 4
// connections (R4 devops F4).
const SCAN_GATE = 3;
let scansRunning = 0;
const scanQueue: Array<() => void> = [];
async function acquireScanSlot(): Promise<void> {
  if (scansRunning >= SCAN_GATE) await new Promise<void>(resolve => scanQueue.push(resolve));
  scansRunning++;
}
function releaseScanSlot(): void {
  scansRunning--;
  scanQueue.shift()?.();
}

export async function runVulnScan(name: string) {
  if (REGISTRY_CHECK_DISABLED) return;
  await acquireScanSlot();
  try {
    // Phase 1 (no lock): snapshot project profile, run network fetches.
    // Lock-holding through 60s+30s fetches would freeze every other writer.
    const snapshot = await loadData();
    const projectSnap = snapshot.projects[name];
    if (!projectSnap || projectSnap.libraries.length === 0) return;

    // Ecosystem is PER LIBRARY, not per project: the scanner stamps each library
    // with its source manifest's ecosystem (Tauri merges package.json + Cargo.toml
    // into one list, so a single project-wide ecosystem cross-matched Rust crates
    // against same-named npm packages — reqwest/tar/openssl false positives, and
    // zero RustSec coverage). Profiles stored before that fix have no stamp and
    // fall back to the project-language mapping; a library with neither is skipped
    // rather than guessed.
    const defaultEco = ecoMap[projectSnap.language] || "";
    const packages = projectSnap.libraries.map(l => ({
      name: l.name,
      version: l.version.replace(/[\^~>=<\s]/g, "") || "latest",
      eco: l.eco || defaultEco,
    }));
    if (packages.every(p => !p.eco)) {
      // No registry mapping anywhere (e.g. Zig, "Unknown") — skip the scan
      // instead of guessing. Cross-ecosystem matches produce false positives.
      return;
    }
    const groupByEco = <T extends { eco: string }>(items: T[]): Map<string, T[]> => {
      const g = new Map<string, T[]>();
      for (const it of items) {
        if (!it.eco) continue;
        const arr = g.get(it.eco);
        if (arr) arr.push(it); else g.set(it.eco, [it]);
      }
      return g;
    };

    // Native latest-version lookup — the source of truth for "outdated". One
    // registry query batch per ecosystem group, keyed `eco:name` (the same
    // sweep as #1102: a name shared by an npm package and a crate in one Tauri
    // project used to take the first group's answer for both).
    const nativeLatest = new Map<string, VersionInfo>();
    for (const [eco, group] of groupByEco(packages)) {
      const m = await latestVersions(eco, group.map(p => p.name));
      for (const [n, v] of m) nativeLatest.set(pkgKey(eco, n), v);
    }
    // Whole days since an ISO date — feeds the dashboard's "released N days ago"
    // caption and its <7-day "fresh, wait before upgrading" warning.
    const daysSince = (iso: string | null): number | null => {
      if (!iso) return null;
      const t = Date.parse(iso);
      if (Number.isNaN(t)) return null;
      return Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
    };
    // Full history for the BEHIND direct deps only: the latest's own date hides
    // how many releases were missed and when the first of them landed (a lib
    // releasing every 3 days always read "0 days" and never crossed the 7-day
    // outdated gate). Same 6h cache as the latest lookup; up-to-date libs pay nothing.
    const behindByKey = new Map<string, BehindInfo>();
    const behindPkgs = packages.filter(p => {
      const v = nativeLatest.get(pkgKey(p.eco, p.name))?.version;
      return !!v && isVersionBehind(p.version, v);
    });
    for (const [eco, group] of groupByEco(behindPkgs)) {
      const hist = await versionHistories(eco, group.map(p => p.name));
      for (const p of group) {
        const b = behindInfo(hist.get(p.name) || [], p.version);
        if (b.behind > 0) behindByKey.set(pkgKey(eco, p.name), b);
      }
    }

    // CVE axis (OSV.dev) — the native scan above sees only freshness; OSV adds the
    // known-advisory data that lets the reconciliation loop create/close security
    // tags. Independent opt-out (air-gapped users who still want outdated tracking).
    // The inventory is the direct list PLUS the lockfile tree (direct + transitive
    // — most vulns live in transitive deps, ~half, verified vs bun/cargo audit),
    // keyed `eco:name` and scanned per ecosystem against ITS OWN OSV feed; a group
    // with no OSV mapping (vcpkg/C-C++) stays freshness-only. See vuln-inventory.ts
    // for the three defects the union + key fix (#1099, #1100, #1102).
    const tree = VULN_CHECK_DISABLED ? [] : await enumerateDepTree(projectSnap.path);
    const inventory = buildScanInventory(packages, tree);
    // No silent caps: say when the tree exceeds the scan bound (R9 note). Direct
    // packages sit first in the inventory, so the cap only ever drops transitive nodes.
    if (inventory.skipped > 0) console.error(`[vuln-scan] ${name}: dep tree has ${inventory.packages.length + inventory.skipped} packages — scanning the first ${inventory.packages.length}, ${inventory.skipped} skipped this cycle.`);
    const treePackages = inventory.packages;
    const osv = VULN_CHECK_DISABLED
      ? { verdicts: new Map<string, PkgVuln>(), osvEcos: new Set<string>(), unresolved: 0, complete: false }
      : await scanInventory(treePackages, fetch, await loadVulnIgnore(projectSnap.path));
    const vulnByPkg = osv.verdicts;
    // GIT-feed verdicts (libraries vendored from GitHub) name no fix version —
    // resolve it from the latest release when OSV finds that one clean.
    for (const p of packages) {
      if (p.eco !== "github") continue;
      const key = pkgKey(p.eco, p.name);
      const pv = vulnByPkg.get(key);
      if (pv) vulnByPkg.set(key, await settleGitFix(p.name, pv, nativeLatest.get(key)?.version));
    }
    // Ecosystems whose OSV scan actually ran — gates security-tag creation and
    // auto-close below PER PACKAGE, so a freshness-only group (or a disabled
    // vuln check) never touches that group's security tags.
    const osvEcos = osv.osvEcos;

    // Direct deps: native freshness + OSV vuln verdict (keyed by eco:name → exact
    // installed version). OSV "ok:false" (query failed / non-numeric version) →
    // indeterminate, so a transient OSV outage never auto-closes a tag — and so
    // does a MISSING verdict for a package whose ecosystem was scanned (#1099):
    // "we never asked" must never read as "no CVE".
    const directKeys = new Set(packages.map(p => pkgKey(p.eco, p.name)));
    const directResults = packages.map(p => {
      // synthesizeStatus distinguishes "indeterminate" (registry lookup failed →
      // latest UNKNOWN) from "safe" (R4 code-quality F1).
      const s = synthesizeStatus(p.version, nativeLatest.get(pkgKey(p.eco, p.name)));
      // description rides the freshness lookup's own response (registry.ts) —
      // attached here so every direct-dep result shape below carries it.
      const b = behindByKey.get(pkgKey(p.eco, p.name));
      const behindFields = b ? { behind: b.behind, firstNewerDate: b.firstNewer?.date || "", daysSinceFirstNewer: daysSince(b.firstNewer?.date ?? null), maturedVersion: b.matured?.version || "" } : {};
      const fresh = { isLatest: s.isLatest, latestVersion: s.latestVersion, latestReleaseDate: s.date || "", daysSinceLatest: daysSince(s.date), description: nativeLatest.get(pkgKey(p.eco, p.name))?.description || "", ...behindFields };
      const pv = vulnByPkg.get(pkgKey(p.eco, p.name));
      if (pv?.ok && pv.vulns > 0) {
        // vulnVersion: the resolved version the advisories actually hit. A lockfile
        // can hold the same name at two versions (reqwest 0.12 + 0.13); blaming the
        // direct version for a transitive-only hit sends the user at a clean target.
        return { name: p.name, version: p.version, eco: p.eco, vulnVersion: pv.version || p.version, status: pv.status, icon: pv.icon, message: pv.message, severity: pv.severity, topVuln: pv.topVuln, fixVersion: pv.fixVersion, vulns: pv.vulns, notices: pv.notices, detailsUrl: pv.detailsUrl, advisories: pv.advisories, direct: true, ...fresh };
      }
      if ((pv && !pv.ok) || (!pv && osvEcos.has(p.eco))) {
        return { name: p.name, version: p.version, eco: p.eco, status: "indeterminate", direct: true, ...fresh };
      }
      // Notice-only (unmaintained/unsound, zero CVEs): keep status "safe" — no
      // tag, and any open security tag auto-closes — but carry the notice count
      // + labeled advisories so the dashboard can say "غير مُصان" honestly.
      const noticeExtra = pv?.ok && pv.notices > 0
        ? { notices: pv.notices, advisories: pv.advisories, message: pv.message, detailsUrl: pv.detailsUrl }
        : {};
      // No comparable version, but OSV judged the resolved one: that answer stands,
      // and only the freshness stays unknown (isLatest undefined).
      const status = s.status === "indeterminate" && s.latestVersion && pv?.ok ? "safe" : s.status;
      return { name: p.name, version: p.version, eco: p.eco, status, direct: true, ...noticeExtra, ...fresh };
    });
    // Transitive deps: vuln verdict only (no freshness). Vulnerable ones create
    // security tags + get stored; clean ones pass through ONLY so a previously
    // opened security tag can auto-close (the storage loop skips them to stay bounded).
    const transitiveResults: Record<string, unknown>[] = [];
    for (const [key, pv] of vulnByPkg) {
      if (directKeys.has(key) || !pv.ok) continue;
      const node = treePackages.find(t => pkgKey(t.eco, t.name) === key);
      if (!node) continue;
      // Prefer the verdict's own version — with the same name resolved at two
      // versions, `find` returns an arbitrary one; pv.version is the scanned one.
      const base = { name: node.name, version: pv.version || node.version || "", eco: node.eco, direct: false, isLatest: undefined, latestVersion: "", latestReleaseDate: "", daysSinceLatest: null };
      if (pv.vulns > 0) {
        transitiveResults.push({ ...base, status: pv.status, icon: pv.icon, message: pv.message, severity: pv.severity, topVuln: pv.topVuln, fixVersion: pv.fixVersion, vulns: pv.vulns, detailsUrl: pv.detailsUrl, advisories: pv.advisories });
      } else {
        transitiveResults.push({ ...base, status: "safe" });
      }
    }
    // Who drags each vulnerable transitive in — read off-lock, and only when
    // one exists, so a clean project pays nothing.
    if (transitiveResults.some(r => (r.vulns as number) > 0)) {
      const graph = await dependentsGraph(projectSnap.path);
      const direct = new Set(packages.map(p => p.name));
      for (const r of transitiveResults) if ((r.vulns as number) > 0) r.via = chainTo(graph, r.name as string, direct);
    }
    // biome-ignore lint/suspicious/noExplicitAny: merged direct+transitive scan results flow loosely through the tag-reconciliation pipeline below; every field is sanitized at storage (sStr/sUrl) and re-validated at each render sink.
    const libResults: { results: any[] } = { results: [...directResults, ...transitiveResults] };

    // Security claims this scan OPENS — sent to the phone after the lock drops
    // (never a network call while holding withData). A reworded or adopted open
    // claim is not new, so each vulnerability is announced exactly once.
    const newVulns: NewVuln[] = [];

    // Phase 2 (with lock): apply mutations on a fresh snapshot.
    const result = await withData(async (data) => {
      const project = data.projects[name];
      if (!project) return; // project deleted between phases — drop results

      // Store vuln results
      if (libResults?.results) {
        const vulnMap: Record<string, VulnResult> = {};
        // Sanitize fields from the (external, possibly attacker-controlled) Vuln API
        // at the source — defense-in-depth beyond safeHref at the render sink (D4).
        const sStr = (v: unknown, max: number) => typeof v === "string" ? v.slice(0, max) : "";
        // Release dates are stored only when they parse: a registry sending
        // «unknown» used to reach the dashboard, where toISOString threw and
        // took the whole project view down (#1155).
        const sDate = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v.slice(0, 40) : "";
        const sUrl = (v: unknown) => (typeof v === "string" && /^https?:\/\//i.test(v)) ? v.slice(0, 500) : "";
        const priorVuln = project.vulnResults || {};
        for (const pkg of libResults.results) {
          // Indeterminate (registry lookup failed) — latest is unknown. Keep the
          // last known entry rather than overwriting it with a misleading
          // isLatest=true; if there's no prior entry, leave it out (R4 cq F1).
          if (pkg.status === "indeterminate") {
            // A known latest and still no verdict = the declared version cannot be
            // compared: an older "up to date" must not outlive that.
            const keep = verdictOf(priorVuln, pkg.name, pkg.eco);
            const incomparable = pkg.isLatest === undefined && !!pkg.latestVersion;
            if (keep) addVerdict(vulnMap, sStr(pkg.name, 100), { ...keep, ...(incomparable ? { isLatest: undefined } : {}), eco: sStr(pkg.eco, 20) });
            continue;
          }
          // Don't store CLEAN transitive deps — a project's tree is hundreds of nodes
          // and persisting every safe one would bloat the dataset. They still flow
          // through the tag-reconciliation loop below (to auto-close a fixed vuln);
          // here we keep only direct deps + any transitive dep that actually has a vuln.
          if (pkg.direct === false && !(pkg.vulns > 0)) continue;
          // Sanitize each advisory at the source too (external OSV data). Cap at 25
          // so a package with a huge advisory list can't bloat the stored dataset.
          const advisories = Array.isArray(pkg.advisories)
            ? pkg.advisories.slice(0, 25).map((a: Record<string, unknown>) => ({
                id: sStr(a?.id, 60), severity: sStr(a?.severity, 20) || "none",
                summary: sStr(a?.summary, 300), fix: sStr(a?.fix, 50), url: sUrl(a?.url),
                kind: sStr(a?.kind, 20) || "vuln",
              }))
            : [];
          const behind = typeof pkg.behind === "number" && pkg.behind > 0
            ? { behind: Math.min(pkg.behind, 9999), firstNewerDate: sDate(pkg.firstNewerDate), daysSinceFirstNewer: pkg.daysSinceFirstNewer ?? null, maturedVersion: sStr(pkg.maturedVersion, 50) }
            : {};
          addVerdict(vulnMap, sStr(pkg.name, 100), { ...behind, eco: sStr(pkg.eco, 20), status: sStr(pkg.status, 20), icon: sStr(pkg.icon, 20), message: sStr(pkg.message, 500), vulns: pkg.vulns ?? 0, notices: pkg.notices ?? 0, severity: sStr(pkg.severity, 20) || "none", topVuln: pkg.topVuln || null, fixVersion: sStr(pkg.fixVersion, 50), latestVersion: sStr(pkg.latestVersion, 50), ...(typeof pkg.isLatest === "boolean" ? { isLatest: pkg.isLatest } : {}), detailsUrl: sUrl(pkg.detailsUrl), daysSinceFix: pkg.daysSinceFix ?? null, daysSinceLatest: pkg.daysSinceLatest ?? null, fixReleaseDate: sDate(pkg.fixReleaseDate), latestReleaseDate: sDate(pkg.latestReleaseDate), description: sStr(pkg.description, 300), advisories, transitive: pkg.direct === false, ...(Array.isArray(pkg.via) && pkg.via.length ? { via: pkg.via.slice(0, 8).map((n: unknown) => sStr(n, 100)) } : {}) });
        }
        project.vulnResults = vulnMap;
        // Two clocks (#1104/#1139): libScanDate = "a scan ran" (the sweep's
        // staleness clock); vulnScanDate = "OSV judged every queried group" — the
        // client report prints it as "last security scan", so a freshness-only
        // round must not stamp it. A project OSV can't cover at all (vcpkg) has
        // its stale claim from the old stamping removed; an outage or a disabled
        // check keeps the last REAL date (it did happen).
        project.libScanDate = new Date().toISOString();
        if (osv.complete) project.vulnScanDate = project.libScanDate;
        else if (!VULN_CHECK_DISABLED && osvEcos.size === 0) delete project.vulnScanDate;
      }

      // Auto-create security tags + auto-close fixed + track outdated
      const now = new Date().toISOString();

      // The `outdated` deletions below (four sites) are EXEMPT from the
      // archive-before-delete contract — machine-derived rows the next scan
      // re-derives from scratch; see the contract-boundary note in undo.ts
      // (audit 2026-08-14 C3). Human-authored tags never go through here.
      // Cleanup: remove outdated tags for "latest" versions (meaningless)
      data.tags = data.tags.filter(t => !(t.project === name && t.tag === "outdated" && t.content.toLowerCase().includes("@latest")));

      // Cleanup: drop orphaned outdated tags — packages that no longer exist
      // in the project's library list. Happens when a dep is removed, or when
      // an older scanner version picked up libs the current one ignores
      // (e.g. Rust crates before the nested-manifest merge). Safe because the
      // function already early-returned if libraries is empty.
      const currentLibNames = new Set(projectSnap.libraries.map(l => l.name.toLowerCase()));
      data.tags = data.tags.filter(t => {
        if (t.project !== name || t.tag !== "outdated") return true;
        const m = t.content.match(/^(@?[^\s@]+)@/);
        if (!m) return true;
        return currentLibNames.has(m[1].toLowerCase());
      });

      // ALL security variants — a hand-authored `security:dep` for the same package
      // must be superseded/auto-closed like the scanner's own `security` tags, or
      // the same vuln shows twice and the manual claim dangles open forever
      // (third recurrence of the `=== "security"` blindness: #235, #159, test-temp
      // dup 2026-07-17). `security:own` tags are safe here structurally: every
      // close path below requires the content to start with `<pkg>@`.
      const existingSecTags = data.tags.filter(t => t.project === name && SECURITY_OPEN_TAGS.has(t.tag));
      // Order-aware closure state (#743): a fix only covers claims at or before
      // its own timestamp. The old any-timestamp text sets made a REINTRODUCED
      // vuln (same pkg@version pinned again after an upgrade closed it) both
      // undetectable at creation (deduped against the closed twin) and — worse —
      // unfixable forever (the ancient fix text starved the auto-close of ever
      // pushing a NEW fix for the reopened claim).
      // Asked of the shared resolver, so a claim closed by `#N` counts as closed.
      const openSec = new Set(openSecurity(data.tags.filter(t => t.project === name)));
      const secClosed = (t: TagEntry) => !openSec.has(t);
      const closeSec = (t: TagEntry) => {
        data.tags.push({ id: crypto.randomUUID(), project: name, tag: "security fix", content: t.content, timestamp: now });
        const low = normalizeTagContent(t.content);
        for (const o of [...openSec]) if (normalizeTagContent(o.content) === low) openSec.delete(o);
      };
      const openSecTexts = new Set(
        existingSecTags.filter(t => !secClosed(t)).map(t => normalizeTagContent(t.content)),
      );
      const existingOutdatedTexts = new Set(data.tags.filter(t => t.project === name && t.tag === "outdated").map(t => normalizeTagContent(t.content)));

      if (libResults?.results) {
        // `outdated` rows carry no ecosystem, so an up-to-date npm `demo` used to
        // delete the row of an outdated crate `demo` and log an update that never
        // happened. A row some package of THIS scan still earns is not stale.
        const outdatedText = (p: { name: string; version: string; latestVersion: string }) =>
          `${p.name}@${p.version} — ${L("latest", "احدث")}: ${p.latestVersion}`.slice(0, 100);
        const isBehind = (p: { status: string; isLatest?: boolean; latestVersion?: string; version: string }) =>
          !!p.latestVersion && (p.status === "outdated" || (p.status === "safe" && p.isLatest === false && p.version !== "latest"));
        const earned = new Set(libResults.results.filter(isBehind).map(p => normalizeTagContent(outdatedText(p))));
        const staleOutdated = (pkgName: string) => data.tags.findIndex(t => t.project === name && t.tag === "outdated"
          && t.content.toLowerCase().startsWith(`${pkgName.toLowerCase()}@`) && !earned.has(normalizeTagContent(t.content)));
        // Tags are closed by their text, so two registries' packages of one name,
        // version and advisory must not read the same: each then names its own.
        const claimOf = (p: { name: string; version: string; vulnVersion?: string }) => `${p.name}@${p.vulnVersion || p.version}`;
        const claimEcos = new Map<string, Set<string>>();
        for (const p of libResults.results) if (p.status === "update" || p.status === "danger") claimEcos.set(claimOf(p), (claimEcos.get(claimOf(p)) ?? new Set()).add(p.eco));
        for (const pkg of libResults.results) {
          // Indeterminate: native registry lookup failed (transient/404), latest
          // is UNKNOWN. Leave EVERY tag for this package untouched — never evict an
          // `outdated` tag and never forge an `update` tag off a guess (R4 cq F1).
          if (pkg.status === "indeterminate") continue;
          // Status semantics (per Vuln API v1):
          //   "danger"   — malware OR vuln with no fix    → security tag
          //   "update"   — vuln, fix available            → security tag
          //   "outdated" — no CVE, just behind on version → outdated tag (informational)
          //   "safe"     — no CVE AND on latest           → close any open tags
          const hasCve = pkg.status === "update" || pkg.status === "danger";

          // Security tags only when we actually have CVE data (external API) FOR
          // THIS PACKAGE'S ECOSYSTEM. A native version-only scan knows nothing
          // about vulnerabilities, so it must never create or auto-close security
          // tags — and an OSV run for npm says nothing about a vcpkg library.
          if (osvEcos.has(pkg.eco)) {
            // Does this stored tag speak about THIS package? Keyed tags (#1101)
            // match on `eco:name@`; legacy text-identity tags match on `name@`
            // (they carry no ecosystem — never merged, per §5.4).
            const aboutPkg = (secTag: TagEntry, low: string) => secTag.secKey
              ? secTag.secKey.startsWith(`${pkg.eco}:${pkg.name}@`)
              : low.startsWith(`${pkg.name.toLowerCase()}@`);
            if (hasCve) {
              const key = `${pkg.eco}:${pkg.name}@${pkg.vulnVersion || pkg.version}`;
              const shared = (claimEcos.get(claimOf(pkg))?.size ?? 0) > 1;
              const text = `${claimOf(pkg)}${shared ? ` (${pkg.eco})` : ""} — ${pkg.message}`.slice(0, 100);
              const norm = normalizeTagContent(text);
              // Identity is the claim (`eco:name@version`), not its wording: a
              // language flip, a re-rated severity or a newer fix version
              // REWORDS the open tag instead of opening #N+1 and closing #N with
              // a "security fix" that never happened (224 of 304 stored security
              // tags had been closed exactly that way).
              const openKeyed = existingSecTags.find(t => t.secKey === key && !secClosed(t));
              if (openKeyed) {
                if (normalizeTagContent(openKeyed.content) !== norm) { openKeyed.content = text; openSecTexts.add(norm); }
              } else if (!openSecTexts.has(norm)) {
                const num = assignNum(data, name);
                data.tags.push({ id: crypto.randomUUID(), project: name, tag: "security", content: text, timestamp: now, num, secKey: key });
                newVulns.push({ pkg: pkg.name, version: pkg.vulnVersion || pkg.version, severity: pkg.severity || "none", num });
                openSecTexts.add(norm);
              } else {
                // A legacy tag with this exact wording is the open claim — adopt it
                // under the key so the next drift rewords it instead of forking.
                const twin = existingSecTags.find(t => !t.secKey && normalizeTagContent(t.content) === norm);
                if (twin) twin.secKey = key;
              }
              // Supersede: one open claim per package. An older OPEN security tag
              // for the SAME package with a DIFFERENT claim (another pinned
              // version, or a stale pre-fix claim) is closed — the current tag
              // carries the truth, and two contradicting open entries for one
              // package is exactly what made the card read wrong.
              for (const secTag of existingSecTags) {
                const low = normalizeTagContent(secTag.content);
                if (secTag.secKey === key || low === norm || !aboutPkg(secTag, low)) continue;
                if (!secClosed(secTag)) closeSec(secTag);
              }
            } else {
              // No CVE on this lib — auto-close any open security tags for it
              for (const secTag of existingSecTags) {
                const low = normalizeTagContent(secTag.content);
                if (aboutPkg(secTag, low) && !secClosed(secTag)) closeSec(secTag);
              }
            }
          }

          // Track outdated: status === "outdated", or status === "safe" but version is behind.
          if (isBehind(pkg)) {
            const text = outdatedText(pkg);
            if (!existingOutdatedTexts.has(normalizeTagContent(text))) {
              const idx = staleOutdated(pkg.name);
              if (idx >= 0) data.tags.splice(idx, 1);
              data.tags.push({ id: crypto.randomUUID(), project: name, tag: "outdated", content: text, timestamp: now });
            }
          } else if (pkg.isLatest === true) {
            // Library is latest — remove outdated tag + create update tag if was outdated
            const outdatedIdx = staleOutdated(pkg.name);
            if (outdatedIdx >= 0) {
              data.tags.splice(outdatedIdx, 1);
              // Create update tag as proof it was updated
              const updateText = `${pkg.name} — ${L("updated to", "تم التحديث الى")} ${pkg.version}`.slice(0, 100);
              const hasUpdate = data.tags.some(t => t.project === name && t.tag === "update" && normalizeTagContent(t.content) === normalizeTagContent(updateText));
              if (!hasUpdate) {
                data.tags.push({ id: crypto.randomUUID(), project: name, tag: "update", content: updateText, timestamp: now });
              }
            }
          }
        }
      }
      broadcast("vuln", { project: name });
      return { libraries: libResults };
    });
    notifyPhone("security", securityMessage(name, newVulns, loadSettings().detailed)).catch(e => softFail("notifyPhone.security", e));
    maybeSendDigest(countOutdatedByProject).catch(e => softFail("notifyPhone.digest", e));
    return result;
  } catch (e) { softFail("runVulnScan", e); }
  finally { releaseScanSlot(); }
}

/** Open `outdated` rows per project, for the weekly phone digest. */
async function countOutdatedByProject(): Promise<{ project: string; outdated: number }[]> {
  const data = await loadData();
  const counts = new Map<string, number>();
  for (const t of data.tags) if (t.tag === "outdated" && data.projects[t.project]) counts.set(t.project, (counts.get(t.project) ?? 0) + 1);
  return [...counts].map(([project, outdated]) => ({ project, outdated }));
}
