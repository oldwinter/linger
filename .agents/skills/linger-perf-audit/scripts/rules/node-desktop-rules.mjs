import {
  isIgnored,
  isTestPath,
  lineNumberAt,
  makeFinding,
  stripLineAndBlockComments,
} from "../lib/walk.mjs";

export const NODE_DESKTOP_RULES = [
  {
    id: "node-hot-sync-io",
    domain: "node-desktop",
    severity: "warn",
    description:
      "Flag synchronous fs/child_process calls inside async functions or IPC/HTTP/WS handlers.",
  },
  {
    id: "node-unbounded-base64-regex",
    domain: "node-desktop",
    severity: "error",
    description:
      "Flag unbounded data-URI base64 regexes vulnerable to V8 stack overflow on large payloads.",
  },
  {
    id: "node-fs-watch-no-error",
    domain: "node-desktop",
    severity: "error",
    description:
      "Flag fs.watch() calls that omit an .on('error', ...) handler in nearby scope.",
  },
];

const BY_ID = Object.fromEntries(
  NODE_DESKTOP_RULES.map((rule) => [rule.id, rule]),
);

const HOT_RUNTIME_PREFIXES = [
  "apps/node-services/src/",
  "apps/voice-runtime/src/",
  "apps/desktop/src/main/",
];

const WATCH_RUNTIME_PREFIXES = [
  ...HOT_RUNTIME_PREFIXES,
  "apps/teamhub-cli/src/",
  "packages/",
];

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/;
const SYNC_IO_RE =
  /\b(readFileSync|writeFileSync|readdirSync|statSync|lstatSync|mkdirSync|rmSync|copyFileSync|gunzipSync|execSync|execFileSync|spawnSync)\s*\(/g;
const HOT_SCOPE_RE =
  /\basync\s+(?:function\b|[A-Za-z_$#][\w$]*\s*\(|\([^)]*\)\s*(?::[^{=]+)?=>|[A-Za-z_$][\w$]*\s*=>)|\bipcMain\.(?:handle|on)\s*\(|\bcreateServer\s*\(|\.\s*(?:get|post|put|patch|delete)\s*\(\s*["'`/]/;
const BASE64_REGEX_RE =
  /data:[^\n]{1,40};base64,[^/\n'"]*\[[^\]]*(?:A-Za-z0-9|0-9A-Za-z|\\w)[^\]]*\][+*]/g;
const LENGTH_CAP_RE = /\.length\s*(?:>|>=|<|<=)|\bMAX_[A-Z0-9_]*BYTES\b/i;
const FS_WATCH_IMPORT_RE =
  /\bimport\s+\{[^}]*\bwatch\b[^}]*\}\s+from\s+["'](?:node:)?fs["']/;
const WATCH_ERROR_RE = /\.(?:on|once|addListener)\s*\(\s*["']error["']/;

function scanHotSyncIo(file, rawLines, clean, findings) {
  if (
    !HOT_RUNTIME_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    file.endsWith("-cli.ts") ||
    file.endsWith("-worker.ts")
  ) {
    return;
  }

  const lines = clean.split("\n");
  let depth = 0;
  let pendingHot = false;
  const hotDepths = [];

  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    if (HOT_SCOPE_RE.test(text)) pendingHot = true;

    if (hotDepths.length > 0) {
      for (const match of text.matchAll(SYNC_IO_RE)) {
        if (isIgnored(rawLines, i + 1, "node-hot-sync-io")) continue;
        findings.push(
          makeFinding(
            BY_ID["node-hot-sync-io"],
            file,
            i + 1,
            `Synchronous ${match[1]}() called inside an async or request/IPC handler path.`,
            "Use async node:fs/promises or async child_process APIs to avoid blocking the event loop.",
          ),
        );
      }
    }

    for (const ch of text) {
      if (ch === "{") {
        depth += 1;
        if (pendingHot) {
          hotDepths.push(depth);
          pendingHot = false;
        }
      } else if (ch === "}") {
        while (hotDepths.length > 0 && hotDepths.at(-1) >= depth) {
          hotDepths.pop();
        }
        depth = Math.max(0, depth - 1);
      }
    }
  }
}

function scanBase64Regex(file, rawLines, clean, findings) {
  if (file.startsWith(".agents/skills/linger-perf-audit/scripts/")) return;
  const lines = clean.split("\n");
  for (const match of clean.matchAll(BASE64_REGEX_RE)) {
    const line = lineNumberAt(clean, match.index);
    if (isIgnored(rawLines, line, "node-unbounded-base64-regex")) continue;
    const contextWindow = lines.slice(Math.max(0, line - 9), line).join("\n");
    if (LENGTH_CAP_RE.test(contextWindow)) continue;
    findings.push(
      makeFinding(
        BY_ID["node-unbounded-base64-regex"],
        file,
        line,
        "Unbounded base64 data-URI regex can trigger V8 stack overflow on multi-MB payloads.",
        "Scan linearly with indexOf(';base64,') and enforce an explicit payload length cap.",
      ),
    );
  }
}

function scanFsWatch(file, rawLines, clean, findings) {
  if (!WATCH_RUNTIME_PREFIXES.some((prefix) => file.startsWith(prefix))) return;
  const importsWatch = FS_WATCH_IMPORT_RE.test(clean);
  const pattern = importsWatch ? /\b(?:fs\.)?watch\s*\(/g : /\bfs\.watch\s*\(/g;
  const lines = clean.split("\n");

  for (const match of clean.matchAll(pattern)) {
    const line = lineNumberAt(clean, match.index);
    if (isIgnored(rawLines, line, "node-fs-watch-no-error")) continue;
    const lookahead = lines.slice(line - 1, line + 25).join("\n");
    if (WATCH_ERROR_RE.test(lookahead)) continue;
    findings.push(
      makeFinding(
        BY_ID["node-fs-watch-no-error"],
        file,
        line,
        "fs.watch() instance has no .on('error', ...) listener in nearby scope.",
        "Attach watcher.on('error', ...) immediately so removed or rotated paths cannot crash Node.",
      ),
    );
  }
}

const NODE_FAST_RE = /Sync\s*\(|;base64,|\bwatch\s*\(/;

export function runNodeDesktopRules(file, source, enabledRules) {
  if (
    !JS_TS_EXT_RE.test(file) ||
    isTestPath(file) ||
    !NODE_FAST_RE.test(source)
  ) {
    return [];
  }
  const enabled = new Set(enabledRules);
  const rawLines = source.split("\n");
  const clean = stripLineAndBlockComments(source);
  const findings = [];

  if (enabled.has("node-hot-sync-io")) {
    scanHotSyncIo(file, rawLines, clean, findings);
  }
  if (enabled.has("node-unbounded-base64-regex")) {
    scanBase64Regex(file, rawLines, clean, findings);
  }
  if (enabled.has("node-fs-watch-no-error")) {
    scanFsWatch(file, rawLines, clean, findings);
  }
  return findings;
}
