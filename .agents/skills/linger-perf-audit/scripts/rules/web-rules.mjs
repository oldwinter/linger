import {
  isIgnored,
  isTestPath,
  lineNumberAt,
  makeFinding,
  stripLineAndBlockComments,
} from "../lib/walk.mjs";

export const WEB_RULES = [
  {
    id: "web-refetch-without-bg-discipline",
    domain: "web",
    severity: "warn",
    description:
      "Flag sub-10s refetchInterval pollers lacking refetchIntervalInBackground: false or visibility checks.",
  },
  {
    id: "web-heavy-static-import",
    domain: "web",
    severity: "error",
    description:
      "Flag static imports of heavy lazy-only libraries inside chat or app shell paths.",
  },
  {
    id: "web-body-subtree-mutation-observer",
    domain: "web",
    severity: "warn",
    description:
      "Flag MutationObserver.observe(document.body, { subtree: true }) watching the entire DOM.",
  },
];

const BY_ID = Object.fromEntries(WEB_RULES.map((rule) => [rule.id, rule]));
const WEB_EXT_RE = /\.[jt]sx?$/;
const HEAVY_PREFIXES = [
  "apps/web/src/features/rooms/chat/",
  "apps/web/src/app/",
];
const HEAVY_PKGS = [
  "mermaid",
  "xlsx",
  "@e965/xlsx",
  "pdfjs-dist",
  "@xterm/xterm",
  "@blocknote/core",
  "@open-file-viewer/core",
];

const STATIC_IMPORT_RE =
  /^\s*import\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
const BG_GUARD_RE =
  /\brefetchIntervalInBackground\s*:\s*false\b|\bvisibilityState\b|\bdocument\.hidden\b/;

function parseSmallIntervalMs(snippet) {
  const mult = /\b(\d[\d_]*)\s*\*\s*1[_]?000\b/.exec(snippet);
  if (mult) {
    const ms = Number(mult[1].replace(/_/g, "")) * 1000;
    if (ms > 0 && ms < 10_000) return ms;
  }
  for (const numMatch of snippet.matchAll(/\b(\d[\d_]*)\b/g)) {
    const ms = Number(numMatch[1].replace(/_/g, ""));
    if (ms >= 100 && ms < 10_000) return ms;
  }
  return null;
}

function enclosingObjectBlock(text, offset) {
  let depth = 0;
  let openIdx = -1;
  for (let i = offset; i >= 0; i -= 1) {
    if (text[i] === "}") depth += 1;
    else if (text[i] === "{") {
      if (depth === 0) {
        openIdx = i;
        break;
      }
      depth -= 1;
    }
  }
  if (openIdx === -1) return "";
  let fwd = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === "{") fwd += 1;
    else if (text[i] === "}" && --fwd === 0) {
      return text.slice(openIdx, i + 1);
    }
  }
  return text.slice(openIdx, Math.min(text.length, openIdx + 1200));
}

function scanRefetchInterval(file, rawLines, clean, findings) {
  const lines = clean.split("\n");
  for (const match of clean.matchAll(/\brefetchInterval\s*:/g)) {
    const line = lineNumberAt(clean, match.index);
    if (isIgnored(rawLines, line, "web-refetch-without-bg-discipline")) {
      continue;
    }
    const exprSnippet = lines.slice(line - 1, line + 5).join("\n");
    const afterColon = exprSnippet.slice(exprSnippet.indexOf(":") + 1);
    const ms = parseSmallIntervalMs(afterColon);
    if (ms === null) continue;
    const optionsBlock = enclosingObjectBlock(clean, match.index);
    if (BG_GUARD_RE.test(optionsBlock)) continue;
    findings.push(
      makeFinding(
        BY_ID["web-refetch-without-bg-discipline"],
        file,
        line,
        `Aggressive refetchInterval (${ms}ms) lacks refetchIntervalInBackground: false or visibility gating.`,
        "Set refetchIntervalInBackground: false or pause polling while document.hidden is true.",
      ),
    );
  }
}

function scanHeavyStaticImports(file, rawLines, clean, findings) {
  if (!HEAVY_PREFIXES.some((prefix) => file.startsWith(prefix))) return;
  for (const match of clean.matchAll(STATIC_IMPORT_RE)) {
    const specifier = match[1];
    const hit = HEAVY_PKGS.find(
      (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
    );
    if (!hit) continue;
    const line = lineNumberAt(clean, match.index);
    if (isIgnored(rawLines, line, "web-heavy-static-import")) continue;
    findings.push(
      makeFinding(
        BY_ID["web-heavy-static-import"],
        file,
        line,
        `Static import of heavy dependency "${specifier}" inside chat or shell closure.`,
        "Load this dependency behind a dynamic import() or guarded React.lazy boundary.",
      ),
    );
  }
}

function scanBodySubtreeObserver(file, rawLines, clean, findings) {
  const lines = clean.split("\n");
  for (const match of clean.matchAll(/\.observe\s*\(\s*document\.body\b/g)) {
    const line = lineNumberAt(clean, match.index);
    if (isIgnored(rawLines, line, "web-body-subtree-mutation-observer")) {
      continue;
    }
    const callChunk = lines.slice(line - 1, line + 8).join("\n");
    const closeIdx = callChunk.indexOf(")");
    const args = closeIdx >= 0 ? callChunk.slice(0, closeIdx + 1) : callChunk;
    if (!/\bsubtree\s*:\s*true\b/.test(args)) continue;
    findings.push(
      makeFinding(
        BY_ID["web-body-subtree-mutation-observer"],
        file,
        line,
        "MutationObserver observes document.body with subtree: true across the whole document.",
        "Attach the observer to a narrow container ref or disconnect immediately once mounted.",
      ),
    );
  }
}

const WEB_FAST_RE = /refetchInterval|\.observe\s*\(|^\s*import\s+/m;

export function runWebRules(file, source, enabledRules) {
  if (!file.startsWith("apps/web/src/") || !WEB_EXT_RE.test(file)) return [];
  if (isTestPath(file) || !WEB_FAST_RE.test(source)) return [];
  const enabled = new Set(enabledRules);
  const rawLines = source.split("\n");
  const clean = stripLineAndBlockComments(source);
  const findings = [];

  if (enabled.has("web-refetch-without-bg-discipline")) {
    scanRefetchInterval(file, rawLines, clean, findings);
  }
  if (enabled.has("web-heavy-static-import")) {
    scanHeavyStaticImports(file, rawLines, clean, findings);
  }
  if (enabled.has("web-body-subtree-mutation-observer")) {
    scanBodySubtreeObserver(file, rawLines, clean, findings);
  }
  return findings;
}
