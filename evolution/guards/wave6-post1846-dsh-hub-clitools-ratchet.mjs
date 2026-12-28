#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 70
// (Wave 6 post-#1846 high-privilege surfaces):
//   1. platform/netguard + localmodels custom Hub SSRF & Air-Gap hardening
//      (netguard.go, hub_search_dial.go, hub_search.go, airgap_http.go)
//   2. DeepSeek Harness (dsh) ACP / Bridge / Extensions Air-Gap, symlink
//      containment, env allowlisting, and TeamHub handler auth
//      (dsh_acp.go, byor_acp.go, dsh_bridge.go, dsh_home.go,
//       handlers_dsh_extensions_lingerx.go, dshplugins/{manager,market_index,env_sanitize,discover_surface}.go)
//   3. Curated Shared CLI Tools isolation across TeamHub handlers and
//      local-daemon clitools (handlers_cli_tools_lingerx.go,
//       clitools/{installer,auth,probe,allcli_bridge,manager,catalog,process_unix,process_windows}.go)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveGoIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

export const GUARD_ID = "wave6-post1846-dsh-hub-clitools-ratchet";

const TARGET_FILES = {
  netguard: "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
  hubSearchDial:
    "apps/computer/local-daemon/internal/localmodels/hub_search_dial.go",
  hubSearch: "apps/computer/local-daemon/internal/localmodels/hub_search.go",
  airgapHttp: "apps/computer/local-daemon/internal/localmodels/airgap_http.go",
  dshAcp: "apps/computer/local-daemon/internal/provider/native/dsh_acp.go",
  byorAcp: "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
  dshBridge: "apps/computer/local-daemon/internal/workspace/dsh_bridge.go",
  dshHome: "apps/computer/local-daemon/internal/workspace/dsh_home.go",
  dshExtHandlers:
    "apps/teamhub/internal/app/handlers_dsh_extensions_lingerx.go",
  dshPluginsManager:
    "apps/computer/local-daemon/internal/linger/dshplugins/manager.go",
  dshPluginsMarket:
    "apps/computer/local-daemon/internal/linger/dshplugins/market_index.go",
  dshPluginsEnv:
    "apps/computer/local-daemon/internal/linger/dshplugins/env_sanitize.go",
  dshPluginsDiscover:
    "apps/computer/local-daemon/internal/linger/dshplugins/discover_surface.go",
  cliToolsHandlers: "apps/teamhub/internal/app/handlers_cli_tools_lingerx.go",
  cliToolsInstaller:
    "apps/computer/local-daemon/internal/linger/clitools/installer.go",
  cliToolsAuth: "apps/computer/local-daemon/internal/linger/clitools/auth.go",
  cliToolsProbe: "apps/computer/local-daemon/internal/linger/clitools/probe.go",
  cliToolsBridge:
    "apps/computer/local-daemon/internal/linger/clitools/allcli_bridge.go",
  cliToolsManager:
    "apps/computer/local-daemon/internal/linger/clitools/manager.go",
  cliToolsCatalog:
    "apps/computer/local-daemon/internal/linger/clitools/catalog.go",
  cliToolsProcessUnix:
    "apps/computer/local-daemon/internal/linger/clitools/process_unix.go",
  cliToolsProcessWindows:
    "apps/computer/local-daemon/internal/linger/clitools/process_windows.go",
};

const SCANNED_DIRS = {
  netguardDir: "apps/computer/local-daemon/internal/platform/netguard",
  cliToolsDir: "apps/computer/local-daemon/internal/linger/clitools",
};

const MAX_CLI_LIFECYCLE_SCRIPT_RECIPES = 3;
const MIN_DSH_EXTENSION_HANDLERS = 6;
const MIN_CLI_TOOLS_HANDLERS = 4;

const BARE_HTTP_CALL_RE = /\bhttp\.(?:DefaultClient|Get|Post|Head)\b/;

const FORBIDDEN_SHELL_BASENAMES = new Set([
  "sh",
  "sh.exe",
  "bash",
  "bash.exe",
  "zsh",
  "zsh.exe",
  "dash",
  "fish",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
const FORBIDDEN_ENV_SHELL_KEYS = new Set(["shell", "comspec"]);
const ENV_SHELL_MARKER = "<env:SHELL>";
const UNKNOWN_EXPR_PLACEHOLDER = "<unknown>";
const MAX_RESOLVED_CANDIDATES = 16;

// POSIX shell command flags (case-sensitive lowercase so -C chdir flags on
// direct CLIs are not misclassified, while -c, -lc, -cl, -ic, -ec, -xc, -lic
// are caught) + Windows cmd.exe (/c, /C, /k, /K) + PowerShell (-Command,
// -EncodedCommand, -enc, -ec and /-prefixed variants, case-insensitive).
const POSIX_SHELL_EVAL_FLAG_RE = /^-[eilux]*c[eilux]*$/;
const WINDOWS_CMD_EVAL_FLAG_RE = /^\/[ck]$/i;
const POWERSHELL_EVAL_FLAG_RE = /^[-/](?:command|encodedcommand|enc|ec)$/i;

const GO_KEYWORDS = new Set([
  "if",
  "for",
  "switch",
  "select",
  "return",
  "func",
  "go",
  "defer",
  "make",
  "new",
  "len",
  "cap",
  "append",
  "copy",
  "delete",
  "close",
  "clear",
  "min",
  "max",
  "panic",
  "recover",
  "string",
  "bool",
  "int",
  "int64",
  "uint",
  "uint64",
  "byte",
  "rune",
  "any",
  "error",
]);

/**
 * Strips Go line (`//`) and block (`/* ... *\/`) comments in O(N) while
 * preserving raw strings (`` `...` ``), double-quoted strings (`"..."` with
 * backslash escapes), rune literals (`'...'` with backslash escapes), and exact
 * newline positions.
 */
export function stripGoComments(source) {
  let out = "";
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (ch === "`") {
      const end = source.indexOf("`", i + 1);
      if (end < 0) {
        out += source.slice(i);
        break;
      }
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < n) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Masks Go comments AND the interior of double-quoted strings, raw strings, and
 * rune literals with spaces (preserving delimiters and newlines, keeping exact
 * string length) in O(N). Identifiers, keywords, and braces matched on the
 * returned view can never be spoofed by comments, log strings, or runes.
 */
export function maskGoLiterals(source) {
  let out = "";
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (ch === "`") {
      out += "`";
      i += 1;
      while (i < n) {
        const cur = source[i];
        if (cur === "`") {
          out += "`";
          i += 1;
          break;
        }
        out += cur === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < n) {
        const cur = source[i];
        if (cur === "\\" && i + 1 < n) {
          out += " ";
          out += source[i + 1] === "\n" ? "\n" : " ";
          i += 2;
          continue;
        }
        if (cur === quote) {
          out += quote;
          i += 1;
          break;
        }
        out += cur === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function skipBalanced(masked, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isIdentChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function skipSpaces(text, idx) {
  let i = idx;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

function readIdent(text, idx) {
  let i = idx;
  if (i >= text.length || !/[A-Za-z_]/.test(text[i])) return null;
  while (i < text.length && isIdentChar(text[i])) i += 1;
  return { name: text.slice(idx, i), end: i };
}

/**
 * Extracts all top-level Go functions and methods in O(N) from a Go source
 * file, ignoring anything inside comments, strings, raw strings, or runes, and
 * handling inline `struct{}` / `interface{}` types inside signatures.
 */
export function extractGoFunctions(source) {
  const stripped = stripGoComments(source);
  const masked = maskGoLiterals(source);
  const functions = [];
  const n = masked.length;
  let braceDepth = 0;
  let i = 0;

  while (i < n) {
    const ch = masked[i];
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
      i += 1;
      continue;
    }

    const atLineStart = i === 0 || masked[i - 1] === "\n";
    if (
      braceDepth === 0 &&
      atLineStart &&
      masked.startsWith("func", i) &&
      i + 4 < n &&
      /\s/.test(masked[i + 4])
    ) {
      let cursor = skipSpaces(masked, i + 4);
      let receiver = "";
      if (masked[cursor] === "(") {
        const recvEnd = skipBalanced(masked, cursor, "(", ")");
        if (recvEnd < 0) {
          i += 4;
          continue;
        }
        receiver = stripped.slice(cursor + 1, recvEnd).trim();
        cursor = skipSpaces(masked, recvEnd + 1);
      }

      const ident = readIdent(masked, cursor);
      if (!ident) {
        i += 4;
        continue;
      }
      const name = ident.name;
      cursor = skipSpaces(masked, ident.end);

      // Skip optional Go generic type parameter list `[T any]`.
      if (masked[cursor] === "[") {
        const typeParamEnd = skipBalanced(masked, cursor, "[", "]");
        if (typeParamEnd < 0) {
          i = ident.end;
          continue;
        }
        cursor = skipSpaces(masked, typeParamEnd + 1);
      }

      if (masked[cursor] !== "(") {
        i = ident.end;
        continue;
      }
      const paramsEnd = skipBalanced(masked, cursor, "(", ")");
      if (paramsEnd < 0) {
        i = ident.end;
        continue;
      }
      const params = stripped.slice(cursor + 1, paramsEnd).trim();
      const returnStart = paramsEnd + 1;

      // Scan forward from paramsEnd+1 to locate the function body `{`, skipping
      // inline `struct{...}` / `interface{...}` blocks and parenthesized return
      // lists (e.g. `([]netip.Addr, map[netip.Addr]struct{}, error)`).
      let sigPos = returnStart;
      let parenDepth = 0;
      let bracketDepth = 0;
      let bodyOpen = -1;
      while (sigPos < n) {
        const sc = masked[sigPos];
        if (sc === "(") parenDepth += 1;
        else if (sc === ")" && parenDepth > 0) parenDepth -= 1;
        else if (sc === "[") bracketDepth += 1;
        else if (sc === "]" && bracketDepth > 0) bracketDepth -= 1;
        else if (sc === "{" && parenDepth === 0 && bracketDepth === 0) {
          const beforeBrace = masked.slice(returnStart, sigPos).trimEnd();
          if (/\b(?:struct|interface)$/.test(beforeBrace)) {
            const inlineEnd = skipBalanced(masked, sigPos, "{", "}");
            if (inlineEnd < 0) break;
            sigPos = inlineEnd + 1;
            continue;
          }
          bodyOpen = sigPos;
          break;
        } else if (sc === "\n" && parenDepth === 0 && bracketDepth === 0) {
          const restLine = masked.slice(sigPos + 1).trimStart();
          if (
            restLine.startsWith("func ") ||
            restLine.startsWith("type ") ||
            restLine.startsWith("var ") ||
            restLine.startsWith("const ")
          ) {
            break;
          }
        }
        sigPos += 1;
      }

      if (bodyOpen < 0) {
        i = paramsEnd + 1;
        continue;
      }
      const bodyClose = skipBalanced(masked, bodyOpen, "{", "}");
      if (bodyClose < 0) {
        i = bodyOpen + 1;
        continue;
      }

      const returnSig = stripped.slice(returnStart, bodyOpen).trim();
      const rawBody = stripped.slice(bodyOpen, bodyClose + 1);
      const liveRawBody = stripDeadFalseBranches(rawBody);
      const liveCodeBody = maskGoLiterals(liveRawBody);

      functions.push({
        name,
        receiver,
        params,
        returnSig,
        headerStart: i,
        bodyOpen,
        bodyClose,
        rawBody,
        liveRawBody,
        liveCodeBody,
      });

      i = bodyClose + 1;
      continue;
    }

    i += 1;
  }

  return functions;
}

function findGoFn(fns, name, receiverRe = null) {
  return (
    fns.find(
      (fn) =>
        fn.name === name && (!receiverRe || receiverRe.test(fn.receiver ?? "")),
    ) ?? null
  );
}

function collectReachableGoFns(fns, entryFn, maxDepth = 4) {
  if (!entryFn) return [];
  const byName = new Map();
  for (const fn of fns) {
    if (!byName.has(fn.name)) byName.set(fn.name, []);
    byName.get(fn.name).push(fn);
  }
  const visited = new Set([entryFn]);
  const queue = [{ fn: entryFn, depth: 0 }];
  const ordered = [entryFn];
  while (queue.length > 0) {
    const { fn, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
    for (const match of fn.liveCodeBody.matchAll(callRe)) {
      const calleeName = match[1];
      if (GO_KEYWORDS.has(calleeName)) continue;
      const candidates = byName.get(calleeName);
      if (!candidates) continue;
      for (const candidate of candidates) {
        if (visited.has(candidate)) continue;
        visited.add(candidate);
        ordered.push(candidate);
        queue.push({ fn: candidate, depth: depth + 1 });
      }
    }
  }
  return ordered;
}

/**
 * Matches `rawPattern` against `fn.liveRawBody` while verifying via 1:1 aligned
 * `fn.liveCodeBody` that the match starts and ends on unmasked code/delimiters
 * (never inside a surrounding raw/quoted string literal or comment).
 */
function findLiveRawMatches(fn, rawPattern) {
  const flags = rawPattern.flags.includes("g")
    ? rawPattern.flags
    : `${rawPattern.flags}g`;
  const re = new RegExp(rawPattern.source, flags);
  const matches = [];
  for (const match of fn.liveRawBody.matchAll(re)) {
    const start = match.index;
    const end = start + match[0].length;
    if (
      fn.liveCodeBody[start] === fn.liveRawBody[start] &&
      fn.liveCodeBody[end - 1] === fn.liveRawBody[end - 1]
    ) {
      matches.push(match);
    }
  }
  return matches;
}

function hasLiveRawMatch(fn, rawPattern) {
  return findLiveRawMatches(fn, rawPattern).length > 0;
}

function isGinAppHandler(fn) {
  if (!/\*App\b/.test(fn.receiver)) return false;
  if (fn.returnSig !== "") return false;
  return /^[A-Za-z_]\w*\s+\*gin\.Context$/.test(fn.params.trim());
}

function standaloneGoDisjunct(condExpr, atomRe) {
  return hasTopLevelDisjunct(
    condExpr,
    (disjunct) => !/&&/.test(disjunct) && atomRe.test(disjunct),
  );
}

function extractAssignedVar(initStmt, callPattern, position = "last") {
  const re = new RegExp(
    `([A-Za-z_][A-Za-z0-9_,\\s]*)\\s*:?=\\s*[^;\\n]*${callPattern.source}`,
  );
  const m = re.exec(initStmt);
  if (!m) return null;
  const names = m[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  const picked = position === "first" ? names[0] : names[names.length - 1];
  if (!picked || picked === "_") return null;
  return picked;
}

function checkGuardedOkCall(liveCodeBody, callPattern, position = "last") {
  const inlineGuarded = hasLiveGoIf(
    liveCodeBody,
    (cond) => {
      const parts = splitTopLevelOp(cond, ";");
      if (parts.length < 2) return false;
      const okVar = extractAssignedVar(parts[0], callPattern, position);
      if (!okVar) return false;
      const testExpr = parts[parts.length - 1];
      return standaloneGoDisjunct(
        testExpr,
        new RegExp(`^!\\s*${escapeRegex(okVar)}$`),
      );
    },
    (body) => /\breturn\b/.test(body),
  );
  if (inlineGuarded) return true;

  const lines = liveCodeBody.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const okVar = extractAssignedVar(lines[i], callPattern, position);
    if (!okVar) continue;
    const tail = lines.slice(i + 1, Math.min(lines.length, i + 15)).join("\n");
    if (
      hasLiveGoIf(
        tail,
        (cond) => {
          const testExpr = splitTopLevelOp(cond, ";").at(-1) ?? cond;
          return standaloneGoDisjunct(
            testExpr,
            new RegExp(`^!\\s*${escapeRegex(okVar)}$`),
          );
        },
        (body) => /\breturn\b/.test(body),
      )
    ) {
      return true;
    }
  }
  return false;
}

function checkGuardedErrCall(
  liveCodeBody,
  callPattern,
  returnBodyRe = /\breturn\b/,
) {
  const inlineGuarded = hasLiveGoIf(
    liveCodeBody,
    (cond) => {
      const parts = splitTopLevelOp(cond, ";");
      if (parts.length < 2) return false;
      const errVar = extractAssignedVar(parts[0], callPattern, "last");
      if (!errVar) return false;
      const testExpr = parts[parts.length - 1];
      return standaloneGoDisjunct(
        testExpr,
        new RegExp(`^${escapeRegex(errVar)}\\s*!=\\s*nil$`),
      );
    },
    (body) => returnBodyRe.test(body),
  );
  if (inlineGuarded) return true;

  const lines = liveCodeBody.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const errVar = extractAssignedVar(lines[i], callPattern, "last");
    if (!errVar) continue;
    const tail = lines.slice(i + 1, Math.min(lines.length, i + 15)).join("\n");
    if (
      hasLiveGoIf(
        tail,
        (cond) => {
          const testExpr = splitTopLevelOp(cond, ";").at(-1) ?? cond;
          return standaloneGoDisjunct(
            testExpr,
            new RegExp(`^${escapeRegex(errVar)}\\s*!=\\s*nil$`),
          );
        },
        (body) => returnBodyRe.test(body),
      )
    ) {
      return true;
    }
  }
  return false;
}

function checkCacheControlCoversJsonOK(fn) {
  const headerMatches = findLiveRawMatches(
    fn,
    /\b[A-Za-z_]\w*\.Header\s*\(\s*"Cache-Control"\s*,\s*"no-store"\s*\)/g,
  );
  const jsonMatches = findLiveRawMatches(
    fn,
    /\b[A-Za-z_]\w*\.JSON\s*\(\s*http\.StatusOK\b/g,
  );
  if (jsonMatches.length === 0) {
    return headerMatches.length > 0;
  }
  if (headerMatches.length === 0) return false;

  // Case 1: Unconditional Cache-Control: no-store set at top level before the
  // first control branch or JSON response (dominates every response path).
  const firstIfIdx = fn.liveCodeBody.search(/\bif\b|\bswitch\b|\bfor\b/);
  if (
    headerMatches[0].index < jsonMatches[0].index &&
    (firstIfIdx < 0 || headerMatches[0].index < firstIfIdx)
  ) {
    return true;
  }

  // Case 2: Every c.JSON(http.StatusOK, ...) is preceded in its own branch
  // (after any previous return/c.JSON) by a real c.Header("Cache-Control", "no-store").
  const headerIndices = headerMatches.map((m) => m.index);
  for (let idx = 0; idx < jsonMatches.length; idx += 1) {
    const jsonPos = jsonMatches[idx].index;
    const prevBoundary = idx === 0 ? 0 : jsonMatches[idx - 1].index;
    const windowStart = Math.max(
      prevBoundary,
      fn.liveCodeBody.lastIndexOf("return", jsonPos),
    );
    const covered = headerIndices.some(
      (hPos) => hPos >= windowStart && hPos < jsonPos,
    );
    if (!covered) return false;
  }
  return true;
}

function listNonTestGoFiles(repoRoot, relDir) {
  const absDir = path.join(repoRoot, relDir);
  if (!fs.existsSync(absDir)) return null;
  const out = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (
        entry.name.endsWith(".go") &&
        !entry.name.endsWith("_test.go")
      ) {
        out.push({
          absPath: abs,
          relPath: path.relative(repoRoot, abs).split(path.sep).join("/"),
        });
      }
    }
  };
  walk(absDir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function loadGoFile(repoRoot, relPath, violations) {
  const absPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(absPath)) {
    violations.push(
      `[${GUARD_ID}][missing-file] Missing required Go source file: ${relPath}. Guard 70 fails closed when monitored security files are absent.`,
    );
    return null;
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const stripped = stripGoComments(raw);
  const masked = maskGoLiterals(raw);
  const fns = extractGoFunctions(raw);
  return { relPath, raw, stripped, masked, fns };
}

function pushViolation(violations, ruleId, relPath, detail) {
  violations.push(`[${GUARD_ID}][${ruleId}] ${relPath}: ${detail}`);
}

// ---------------------------------------------------------------------------
// Hardened Go shell-invocation analyzer for clitools (direct, flag-based,
// and intra-file / intra-package indirect bindings)
// ---------------------------------------------------------------------------

function unquoteGoStringLiteral(expr) {
  const s = expr.trim();
  if (s.length < 2) return null;
  if (s[0] === "`" && s[s.length - 1] === "`") {
    if (s.indexOf("`", 1) !== s.length - 1) return null;
    return s.slice(1, -1);
  }
  if (s[0] === '"' && s[s.length - 1] === '"') {
    let out = "";
    for (let i = 1; i < s.length - 1; i += 1) {
      const ch = s[i];
      if (ch === '"') return null;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      if (i + 1 >= s.length - 1) return null;
      const esc = s[i + 1];
      i += 1;
      switch (esc) {
        case "\\":
          out += "\\";
          break;
        case '"':
          out += '"';
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "a":
          out += "\x07";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "v":
          out += "\v";
          break;
        case "x": {
          const hex = s.slice(i + 1, i + 3);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
          break;
        }
        case "u": {
          const hex = s.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 4;
          break;
        }
        case "U": {
          const hex = s.slice(i + 1, i + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 8;
          break;
        }
        default: {
          if (/[0-7]/.test(esc)) {
            const oct = s.slice(i, i + 3);
            if (!/^[0-7]{3}$/.test(oct)) return null;
            out += String.fromCharCode(parseInt(oct, 8));
            i += 2;
          } else {
            out += esc;
          }
        }
      }
    }
    return out;
  }
  return null;
}

function normalizeGoPath(p) {
  const unified = p.replaceAll("\\", "/");
  const isAbs = unified.startsWith("/");
  const parts = [];
  for (const seg of unified.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!isAbs) {
        parts.push("..");
      }
    } else {
      parts.push(seg);
    }
  }
  if (parts.length === 0) return isAbs ? "/" : ".";
  return (isAbs ? "/" : "") + parts.join("/");
}

function shellExecutableBasename(value) {
  if (!value) return "";
  if (value === ENV_SHELL_MARKER) return ENV_SHELL_MARKER;
  const trimmed = value.trim();
  if (!trimmed || trimmed.endsWith("/") || trimmed.endsWith("\\")) return "";
  const cleaned = normalizeGoPath(trimmed);
  const segs = cleaned.split("/");
  return (segs[segs.length - 1] ?? "").toLowerCase();
}

function isForbiddenShellExecutable(value) {
  if (value === ENV_SHELL_MARKER) return true;
  return FORBIDDEN_SHELL_BASENAMES.has(shellExecutableBasename(value));
}

function isForbiddenShellEvalFlag(value) {
  if (!value || value === ENV_SHELL_MARKER) return false;
  const trimmed = value.trim();
  return (
    POSIX_SHELL_EVAL_FLAG_RE.test(trimmed) ||
    WINDOWS_CMD_EVAL_FLAG_RE.test(trimmed) ||
    POWERSHELL_EVAL_FLAG_RE.test(trimmed)
  );
}

function blankSpansPreservingNewlines(text, spans) {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const { start, end } of sorted) {
    if (start > cursor) out += text.slice(cursor, start);
    const slice = text.slice(Math.max(cursor, start), end);
    out += slice.replace(/[^\n]/g, " ");
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function addToMapSet(map, key, value, cap = MAX_RESOLVED_CANDIDATES) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  if (set.size < cap) set.add(value);
}

function addToMapList(map, key, value, cap = 64) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  if (list.length < cap) list.push(value);
}

function createBindingScope() {
  return {
    exprs: new Map(),
    values: new Map(),
    slices: new Map(),
    cmdAliases: new Set(),
    cmdCtxAliases: new Set(),
    fnReturns: new Map(),
    fnSliceReturns: new Map(),
  };
}

function cloneBindingScope(base, shadowedNames = null) {
  const cloneMapSet = (src) => {
    const out = new Map();
    for (const [k, v] of src.entries()) {
      if (shadowedNames?.has(k)) continue;
      out.set(k, new Set(v));
    }
    return out;
  };
  const cloneMapList = (src) => {
    const out = new Map();
    for (const [k, v] of src.entries()) {
      if (shadowedNames?.has(k)) continue;
      out.set(k, [...v]);
    }
    return out;
  };
  const cmdAliases = new Set();
  for (const name of base.cmdAliases) {
    if (!shadowedNames?.has(name)) cmdAliases.add(name);
  }
  const cmdCtxAliases = new Set();
  for (const name of base.cmdCtxAliases) {
    if (!shadowedNames?.has(name)) cmdCtxAliases.add(name);
  }
  return {
    exprs: cloneMapSet(base.exprs),
    values: cloneMapSet(base.values),
    slices: cloneMapList(base.slices),
    cmdAliases,
    cmdCtxAliases,
    fnReturns: cloneMapSet(base.fnReturns),
    fnSliceReturns: cloneMapSet(base.fnSliceReturns),
  };
}

function extractGoParamNames(receiver, params) {
  const names = new Set();
  const addFromList = (listText) => {
    if (!listText || !listText.trim()) return;
    const parts = splitTopLevelOp(listText, ",")
      .map((p) => p.trim())
      .filter(Boolean);
    let sawTypedParam = false;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const m = /^([A-Za-z_]\w*)(?:\s+([\s\S]+))?$/.exec(parts[i]);
      if (!m) {
        sawTypedParam = false;
        continue;
      }
      const ident = m[1];
      const rest = (m[2] ?? "").trim();
      if (rest) {
        if (ident !== "_") names.add(ident);
        sawTypedParam = true;
      } else if (sawTypedParam) {
        if (ident !== "_") names.add(ident);
      }
    }
  };
  addFromList(receiver);
  addFromList(params);
  return names;
}

function extractExecImportInfo(stripped, masked) {
  const pkgNames = new Set(["exec"]);
  let hasDotImport = false;
  for (const m of stripped.matchAll(/\b([A-Za-z_]\w*)\s+"os\/exec"/g)) {
    if (masked[m.index] === stripped[m.index] && m[1] !== "_") {
      pkgNames.add(m[1]);
    }
  }
  for (const m of stripped.matchAll(/(?:^|[\s;(])(\.)\s+"os\/exec"/g)) {
    const dotPos = m.index + m[0].indexOf(".");
    if (masked[dotPos] === ".") {
      hasDotImport = true;
    }
  }
  return { pkgNames, hasDotImport };
}

function parseDirectSliceLiteralElements(expr) {
  const trimmed = unwrapOuterParens(expr);
  const m = /^(?:\[[^\]]*\])string\s*\{/.exec(trimmed);
  if (!m) return null;
  const openBrace = m[0].length - 1;
  const masked = maskGoLiterals(trimmed);
  const closeBrace = skipBalanced(masked, openBrace, "{", "}");
  if (closeBrace !== trimmed.length - 1) return null;
  const inner = trimmed.slice(openBrace + 1, closeBrace);
  return splitTopLevelOp(inner, ",")
    .map((item) =>
      item
        .trim()
        .replace(/^\d+\s*:/, "")
        .trim(),
    )
    .filter(Boolean);
}

function parseCallExpr(expr) {
  const trimmed = unwrapOuterParens(expr);
  const m = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?|\[\]byte)\s*\(/.exec(trimmed);
  if (!m) return null;
  const openParen = m[0].length - 1;
  const masked = maskGoLiterals(trimmed);
  const closeParen = skipBalanced(masked, openParen, "(", ")");
  if (closeParen !== trimmed.length - 1) return null;
  const argsText = trimmed.slice(openParen + 1, closeParen);
  const args = splitTopLevelOp(argsText, ",")
    .map((a) => a.trim())
    .filter(Boolean);
  return { callee: m[1], args };
}

function combineStringCandidates(groups, joiner = "") {
  let acc = [""];
  for (let idx = 0; idx < groups.length; idx += 1) {
    const group = groups[idx];
    const next = [];
    for (const prefix of acc) {
      for (const piece of group) {
        next.push(idx === 0 ? piece : `${prefix}${joiner}${piece}`);
        if (next.length >= MAX_RESOLVED_CANDIDATES) break;
      }
      if (next.length >= MAX_RESOLVED_CANDIDATES) break;
    }
    acc = next;
  }
  return [...new Set(acc)];
}

function evaluateGoSprintf(fmtStr, argGroups) {
  const segments = [];
  let literal = "";
  let argIdx = 0;
  let i = 0;
  while (i < fmtStr.length) {
    if (fmtStr[i] !== "%") {
      literal += fmtStr[i];
      i += 1;
      continue;
    }
    if (fmtStr[i + 1] === "%") {
      literal += "%";
      i += 2;
      continue;
    }
    const verbMatch =
      /^%(?:[-+# 0]*)(?:\d+|\*)?(?:\.(?:\d+|\*))?([svqTbcdoOqxXeEfFgGpU])/.exec(
        fmtStr.slice(i),
      );
    if (!verbMatch) {
      literal += fmtStr[i];
      i += 1;
      continue;
    }
    if (literal) {
      segments.push([literal]);
      literal = "";
    }
    const verb = verbMatch[1];
    const group = argGroups[argIdx] ?? [];
    argIdx += 1;
    if ((verb === "s" || verb === "v") && group.length > 0) {
      segments.push(group);
    } else {
      segments.push([UNKNOWN_EXPR_PLACEHOLDER]);
    }
    i += verbMatch[0].length;
  }
  if (literal) segments.push([literal]);
  if (segments.length === 0) return [""];
  return combineStringCandidates(segments);
}

function resolveGoStringExpr(
  expr,
  scope,
  execImportInfo,
  depth = 0,
  visited = new Set(),
) {
  if (depth > 8 || !expr) return [];
  const trimmed = unwrapOuterParens(expr);
  if (!trimmed) return [];

  const lit = unquoteGoStringLiteral(trimmed);
  if (lit !== null) return [lit];

  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(trimmed)) {
    if (visited.has(trimmed)) return [];
    const nextVisited = new Set(visited);
    nextVisited.add(trimmed);
    const out = new Set();
    const preResolved = scope.values.get(trimmed);
    if (preResolved) {
      for (const v of preResolved) out.add(v);
    }
    const boundExprs = scope.exprs.get(trimmed);
    if (boundExprs) {
      for (const e of boundExprs) {
        for (const v of resolveGoStringExpr(
          e,
          scope,
          execImportInfo,
          depth + 1,
          nextVisited,
        )) {
          out.add(v);
          if (out.size >= MAX_RESOLVED_CANDIDATES) break;
        }
        if (out.size >= MAX_RESOLVED_CANDIDATES) break;
      }
    }
    return [...out];
  }

  const plusParts = splitTopLevelOp(trimmed, "+");
  if (plusParts.length > 1 && plusParts.every((p) => p.trim().length > 0)) {
    const resolvedParts = plusParts.map((p) =>
      resolveGoStringExpr(p, scope, execImportInfo, depth + 1, visited),
    );
    if (resolvedParts.every((vals) => vals.length === 0)) return [];
    const groups = resolvedParts.map((vals) =>
      vals.length > 0 ? vals : [UNKNOWN_EXPR_PLACEHOLDER],
    );
    return combineStringCandidates(groups);
  }

  const indexMatch = /^([\s\S]+?)\[\s*(\d+)\s*\]$/.exec(trimmed);
  if (indexMatch) {
    const baseExpr = indexMatch[1].trim();
    const idx = Number.parseInt(indexMatch[2], 10);
    const directElems = parseDirectSliceLiteralElements(baseExpr);
    if (directElems && idx < directElems.length) {
      return resolveGoStringExpr(
        directElems[idx],
        scope,
        execImportInfo,
        depth + 1,
        visited,
      );
    }
    if (
      /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(baseExpr) &&
      scope.slices.has(baseExpr)
    ) {
      const elems = scope.slices.get(baseExpr);
      if (idx < elems.length) {
        return resolveGoStringExpr(
          elems[idx],
          scope,
          execImportInfo,
          depth + 1,
          visited,
        );
      }
    }
  }

  const call = parseCallExpr(trimmed);
  if (!call) return [];
  const { callee, args } = call;

  if ((callee === "string" || callee === "[]byte") && args.length === 1) {
    return resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
  }

  if (
    (callee === "filepath.Base" || callee === "path.Base") &&
    args.length === 1
  ) {
    const inner = resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
    return [
      ...new Set(
        inner
          .map((s) => {
            if (s === ENV_SHELL_MARKER) return s;
            const strippedSlash = s.replace(/[\\/]+$/, "");
            if (!strippedSlash) return "";
            const cleaned = normalizeGoPath(strippedSlash);
            return cleaned.split("/").at(-1) ?? "";
          })
          .filter(Boolean),
      ),
    ];
  }

  if (
    (callee === "filepath.Clean" || callee === "path.Clean") &&
    args.length === 1
  ) {
    const inner = resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
    return [
      ...new Set(
        inner.map((s) => (s === ENV_SHELL_MARKER ? s : normalizeGoPath(s))),
      ),
    ];
  }

  if (
    (callee === "filepath.Join" || callee === "path.Join") &&
    args.length >= 1
  ) {
    const resolvedArgs = args.map((a) =>
      resolveGoStringExpr(a, scope, execImportInfo, depth + 1, visited),
    );
    if (resolvedArgs.every((vals) => vals.length === 0)) return [];
    const groups = resolvedArgs.map((vals) =>
      vals.length > 0 ? vals : [UNKNOWN_EXPR_PLACEHOLDER],
    );
    return [
      ...new Set(
        combineStringCandidates(groups, "/").map((p) => normalizeGoPath(p)),
      ),
    ];
  }

  if (callee === "strings.TrimSpace" && args.length === 1) {
    return resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    ).map((s) => (s === ENV_SHELL_MARKER ? s : s.trim()));
  }

  if (callee === "strings.ToLower" && args.length === 1) {
    return resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    ).map((s) => (s === ENV_SHELL_MARKER ? s : s.toLowerCase()));
  }

  if (callee === "strings.ToUpper" && args.length === 1) {
    return resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    ).map((s) => (s === ENV_SHELL_MARKER ? s : s.toUpperCase()));
  }

  if (callee === "strings.Join" && args.length === 2) {
    const elems = parseDirectSliceLiteralElements(args[0]);
    const seps = resolveGoStringExpr(
      args[1],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
    if (!elems || elems.length === 0 || seps.length === 0) return [];
    const resolvedElems = elems.map((el) =>
      resolveGoStringExpr(el, scope, execImportInfo, depth + 1, visited),
    );
    if (resolvedElems.every((vals) => vals.length === 0)) return [];
    const groups = resolvedElems.map((vals) =>
      vals.length > 0 ? vals : [UNKNOWN_EXPR_PLACEHOLDER],
    );
    const out = new Set();
    for (const sep of seps) {
      for (const joined of combineStringCandidates(groups, sep)) {
        out.add(joined);
        if (out.size >= MAX_RESOLVED_CANDIDATES) break;
      }
      if (out.size >= MAX_RESOLVED_CANDIDATES) break;
    }
    return [...out];
  }

  if (callee === "fmt.Sprintf" && args.length >= 1) {
    const fmts = resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
    if (fmts.length === 0) return [];
    const argGroups = args
      .slice(1)
      .map((a) =>
        resolveGoStringExpr(a, scope, execImportInfo, depth + 1, visited),
      );
    const out = new Set();
    for (const f of fmts) {
      for (const rendered of evaluateGoSprintf(f, argGroups)) {
        out.add(rendered);
        if (out.size >= MAX_RESOLVED_CANDIDATES) break;
      }
      if (out.size >= MAX_RESOLVED_CANDIDATES) break;
    }
    return [...out];
  }

  const isLookPath =
    (execImportInfo.hasDotImport && callee === "LookPath") ||
    [...execImportInfo.pkgNames].some((pkg) => callee === `${pkg}.LookPath`);
  if (isLookPath && args.length === 1) {
    return resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
  }

  if (callee === "find" && args.length === 2) {
    return resolveGoStringExpr(
      args[1],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
  }

  if (
    (callee === "os.Getenv" || callee === "os.LookupEnv") &&
    args.length === 1
  ) {
    const keys = resolveGoStringExpr(
      args[0],
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
    if (
      keys.some((k) => FORBIDDEN_ENV_SHELL_KEYS.has(k.trim().toLowerCase()))
    ) {
      return [ENV_SHELL_MARKER];
    }
    return [];
  }

  if (scope.fnReturns.has(callee)) {
    return [...scope.fnReturns.get(callee)];
  }

  return [];
}

function resolveGoStringSliceExpr(
  expr,
  scope,
  execImportInfo,
  depth = 0,
  visited = new Set(),
) {
  if (depth > 8 || !expr) return [];
  const trimmed = unwrapOuterParens(expr);
  if (!trimmed) return [];

  const directElems = parseDirectSliceLiteralElements(trimmed);
  if (directElems) {
    const out = new Set();
    for (const el of directElems) {
      for (const v of resolveGoStringExpr(
        el,
        scope,
        execImportInfo,
        depth + 1,
        visited,
      )) {
        out.add(v);
      }
    }
    return [...out];
  }

  const subSliceMatch =
    /^([\s\S]+?)\[\s*(\d*)\s*:\s*(\d*)\s*(?::\s*\d+\s*)?\]$/.exec(trimmed);
  if (subSliceMatch) {
    const baseExpr = subSliceMatch[1].trim();
    const lo = subSliceMatch[2] ? Number.parseInt(subSliceMatch[2], 10) : 0;
    const hi = subSliceMatch[3]
      ? Number.parseInt(subSliceMatch[3], 10)
      : Infinity;
    const directSlice = parseDirectSliceLiteralElements(baseExpr);
    if (directSlice) {
      const out = new Set();
      for (const el of directSlice.slice(lo, hi)) {
        for (const v of resolveGoStringExpr(
          el,
          scope,
          execImportInfo,
          depth + 1,
          visited,
        )) {
          out.add(v);
        }
      }
      return [...out];
    }
    if (
      /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(baseExpr) &&
      scope.slices.has(baseExpr)
    ) {
      const out = new Set();
      for (const el of scope.slices.get(baseExpr).slice(lo, hi)) {
        const t = el.trim();
        const vals = t.endsWith("...")
          ? resolveGoStringSliceExpr(
              t.slice(0, -3),
              scope,
              execImportInfo,
              depth + 1,
              visited,
            )
          : resolveGoStringExpr(t, scope, execImportInfo, depth + 1, visited);
        for (const v of vals) out.add(v);
      }
      return [...out];
    }
    return resolveGoStringSliceExpr(
      baseExpr,
      scope,
      execImportInfo,
      depth + 1,
      visited,
    );
  }

  const call = parseCallExpr(trimmed);
  if (call) {
    const { callee, args } = call;
    if (callee === "append" && args.length >= 1) {
      const out = new Set();
      for (const v of resolveGoStringSliceExpr(
        args[0],
        scope,
        execImportInfo,
        depth + 1,
        visited,
      )) {
        out.add(v);
      }
      for (const arg of args.slice(1)) {
        const t = arg.trim();
        const vals = t.endsWith("...")
          ? resolveGoStringSliceExpr(
              t.slice(0, -3),
              scope,
              execImportInfo,
              depth + 1,
              visited,
            )
          : resolveGoStringExpr(t, scope, execImportInfo, depth + 1, visited);
        for (const v of vals) out.add(v);
      }
      return [...out];
    }
    if (callee === "slices.Clone" && args.length === 1) {
      return resolveGoStringSliceExpr(
        args[0],
        scope,
        execImportInfo,
        depth + 1,
        visited,
      );
    }
    if (scope.fnSliceReturns.has(callee)) {
      return [...scope.fnSliceReturns.get(callee)];
    }
    return [];
  }

  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(trimmed)) {
    const visitKey = `slice:${trimmed}`;
    if (visited.has(visitKey)) return [];
    const nextVisited = new Set(visited);
    nextVisited.add(visitKey);
    const out = new Set();
    const elemExprs = scope.slices.get(trimmed);
    if (elemExprs) {
      for (const el of elemExprs) {
        const t = el.trim();
        const vals = t.endsWith("...")
          ? resolveGoStringSliceExpr(
              t.slice(0, -3),
              scope,
              execImportInfo,
              depth + 1,
              nextVisited,
            )
          : resolveGoStringExpr(
              t,
              scope,
              execImportInfo,
              depth + 1,
              nextVisited,
            );
        for (const v of vals) out.add(v);
      }
    }
    const boundExprs = scope.exprs.get(trimmed);
    if (boundExprs) {
      for (const e of boundExprs) {
        for (const v of resolveGoStringSliceExpr(
          e,
          scope,
          execImportInfo,
          depth + 1,
          nextVisited,
        )) {
          out.add(v);
        }
      }
    }
    return [...out];
  }

  return [];
}

function recordScopeBinding(scope, lhsNames, op, rhsRaw, execImportInfo) {
  if (!rhsRaw) return;
  if (op === "+=") {
    if (lhsNames.length !== 1 || lhsNames[0] === "_") return;
    const name = lhsNames[0];
    const prevVals = resolveGoStringExpr(name, scope, execImportInfo);
    const addVals = resolveGoStringExpr(rhsRaw, scope, execImportInfo);
    if (addVals.length === 0) return;
    if (prevVals.length === 0) {
      for (const a of addVals) {
        if (a.startsWith("/") || a.startsWith("\\")) {
          addToMapSet(scope.values, name, `${UNKNOWN_EXPR_PLACEHOLDER}${a}`);
        }
      }
      return;
    }
    for (const p of prevVals) {
      for (const a of addVals) {
        addToMapSet(scope.values, name, `${p}${a}`);
      }
    }
    return;
  }

  const rhsParts = splitTopLevelOp(rhsRaw, ",").map((p) => p.trim());
  const pairs = [];
  if (rhsParts.length === lhsNames.length) {
    for (let k = 0; k < lhsNames.length; k += 1) {
      pairs.push([lhsNames[k], rhsParts[k]]);
    }
  } else if (rhsParts.length === 1 && lhsNames.length === 2) {
    pairs.push([lhsNames[0], rhsParts[0]]);
  } else {
    return;
  }

  for (const [name, exprRaw] of pairs) {
    if (!name || name === "_") continue;
    const expr = unwrapOuterParens(exprRaw);
    if (!expr) continue;

    const isCmdAlias =
      scope.cmdAliases.has(expr) ||
      (execImportInfo.hasDotImport && expr === "Command") ||
      [...execImportInfo.pkgNames].some((pkg) => expr === `${pkg}.Command`);
    if (isCmdAlias) {
      scope.cmdAliases.add(name);
      continue;
    }

    const isCmdCtxAlias =
      scope.cmdCtxAliases.has(expr) ||
      (execImportInfo.hasDotImport && expr === "CommandContext") ||
      [...execImportInfo.pkgNames].some(
        (pkg) => expr === `${pkg}.CommandContext`,
      );
    if (isCmdCtxAlias) {
      scope.cmdCtxAliases.add(name);
      continue;
    }

    const sliceElems = parseDirectSliceLiteralElements(expr);
    if (sliceElems) {
      for (const el of sliceElems) addToMapList(scope.slices, name, el);
      continue;
    }

    const call = parseCallExpr(expr);
    if (call && call.callee === "append" && call.args.length >= 1) {
      const baseArg = unwrapOuterParens(call.args[0]);
      if (baseArg && baseArg !== name) {
        const baseSlice = parseDirectSliceLiteralElements(baseArg);
        if (baseSlice) {
          for (const el of baseSlice) addToMapList(scope.slices, name, el);
        } else if (scope.slices.has(baseArg)) {
          for (const el of scope.slices.get(baseArg)) {
            addToMapList(scope.slices, name, el);
          }
        }
      }
      for (const arg of call.args.slice(1)) {
        addToMapList(scope.slices, name, arg.trim());
      }
      continue;
    }

    if (scope.slices.has(expr) && expr !== name) {
      for (const el of scope.slices.get(expr)) {
        addToMapList(scope.slices, name, el);
      }
    }

    if (expr !== name) {
      addToMapSet(scope.exprs, name, expr);
    }
  }
}

function extractGoScopeBindings(
  strippedScope,
  maskedScope,
  scope,
  execImportInfo,
) {
  const n = maskedScope.length;
  const parenStack = [];
  let i = 0;

  while (i < n) {
    const ch = maskedScope[i];
    if (ch === "(") {
      const before = maskedScope.slice(Math.max(0, i - 32), i).trimEnd();
      const isDeclBlock = /(?:^|[\s;{}])(?:const|var)$/.test(before);
      parenStack.push(isDeclBlock ? "decl" : "other");
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenStack.length > 0) parenStack.pop();
      i += 1;
      continue;
    }

    const prev = i > 0 ? maskedScope[i - 1] : "";
    const next = i + 1 < n ? maskedScope[i + 1] : "";
    let op = null;
    let opLen = 0;
    if (ch === ":" && next === "=") {
      op = ":=";
      opLen = 2;
    } else if (ch === "+" && next === "=") {
      op = "+=";
      opLen = 2;
    } else if (ch === "=" && next !== "=" && !/[=!<>:+\-*/%&|^]/.test(prev)) {
      op = "=";
      opLen = 1;
    }

    if (!op) {
      i += 1;
      continue;
    }

    let lhsStart = i - 1;
    while (lhsStart >= 0 && !/[\n;{}()]/.test(maskedScope[lhsStart])) {
      lhsStart -= 1;
    }
    lhsStart += 1;

    let lhsText = maskedScope.slice(lhsStart, i).trim();
    const insideDeclBlock =
      parenStack.length > 0 && parenStack[parenStack.length - 1] === "decl";
    const isForStmt = /^for\b/.test(lhsText);
    const isDecl = insideDeclBlock || /^(?:const|var)\b/.test(lhsText);
    lhsText = lhsText
      .replace(/^(?:const|var|else\s+if|if|for|switch)\s+/, "")
      .trim();

    if (!lhsText) {
      i += opLen;
      continue;
    }

    const lhsNames = lhsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (lhsNames.length === 0) {
      i += opLen;
      continue;
    }

    let lhsValid = true;
    if (isDecl) {
      const last = lhsNames[lhsNames.length - 1];
      const m = /^([A-Za-z_]\w*)(?:\s+[\s\S]+)?$/.exec(last);
      if (!m) {
        lhsValid = false;
      } else {
        lhsNames[lhsNames.length - 1] = m[1];
      }
    }
    if (
      !lhsValid ||
      !lhsNames.every((name) =>
        /^(?:_|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)$/.test(name),
      )
    ) {
      i += opLen;
      continue;
    }

    const rhsStart = i + opLen;
    if (isForStmt && /^\s*range\b/.test(maskedScope.slice(rhsStart))) {
      const rangeMatch = /^\s*range\b\s*/.exec(maskedScope.slice(rhsStart));
      const rangeExprStart = rhsStart + rangeMatch[0].length;
      let pos = rangeExprStart;
      let pD = 0;
      let bD = 0;
      let cD = 0;
      let rangeEnd = n;
      while (pos < n) {
        const c = maskedScope[pos];
        if (c === "(") pD += 1;
        else if (c === ")" && pD > 0) pD -= 1;
        else if (c === "[") bD += 1;
        else if (c === "]" && bD > 0) bD -= 1;
        else if (c === "{") {
          if (pD === 0 && bD === 0 && cD === 0) {
            const beforeBrace = maskedScope.slice(rangeExprStart, pos).trim();
            const isCompositeType =
              /^(?:\[[^\]]*\]|map\[)/.test(beforeBrace) ||
              /\b(?:struct|interface)$/.test(beforeBrace);
            if (!isCompositeType) {
              rangeEnd = pos;
              break;
            }
          }
          cD += 1;
        } else if (c === "}" && cD > 0) cD -= 1;
        pos += 1;
      }
      const rangeExpr = strippedScope.slice(rangeExprStart, rangeEnd).trim();
      if (lhsNames.length >= 2 && lhsNames[1] !== "_") {
        const directElems = parseDirectSliceLiteralElements(rangeExpr);
        if (directElems) {
          for (const el of directElems) {
            addToMapSet(scope.exprs, lhsNames[1], el);
          }
        } else if (scope.slices.has(rangeExpr)) {
          for (const el of scope.slices.get(rangeExpr)) {
            addToMapSet(scope.exprs, lhsNames[1], el);
          }
        }
      }
      i += opLen;
      continue;
    }

    let pos = rhsStart;
    let pD = 0;
    let bD = 0;
    let cD = 0;
    let rhsEnd = n;
    while (pos < n) {
      const c = maskedScope[pos];
      if (pD === 0 && bD === 0 && cD === 0) {
        if (c === ";" || c === "}" || c === ")") {
          rhsEnd = pos;
          break;
        }
        if (c === "\n") {
          const beforeNl = maskedScope.slice(rhsStart, pos).trimEnd();
          if (beforeNl.length > 0 && !/[+,]$/.test(beforeNl)) {
            rhsEnd = pos;
            break;
          }
        }
      }
      if (c === "(") pD += 1;
      else if (c === ")" && pD > 0) pD -= 1;
      else if (c === "[") bD += 1;
      else if (c === "]" && bD > 0) bD -= 1;
      else if (c === "{") cD += 1;
      else if (c === "}" && cD > 0) cD -= 1;
      pos += 1;
    }

    const rhsRaw = strippedScope.slice(rhsStart, rhsEnd).trim();
    recordScopeBinding(scope, lhsNames, op, rhsRaw, execImportInfo);
    i += opLen;
  }
}

function extractDirectReturnExprs(rawBody) {
  const masked = maskGoLiterals(rawBody);
  const exprs = [];
  const n = masked.length;
  let i = 0;
  while (i < n) {
    // Skip nested func literal bodies so inner returns do not pollute outer fn.
    if (
      masked.startsWith("func", i) &&
      (i === 0 || !isIdentChar(masked[i - 1])) &&
      i + 4 < n &&
      /[\s(]/.test(masked[i + 4])
    ) {
      const braceIdx = masked.indexOf("{", i + 4);
      if (braceIdx >= 0) {
        const closeIdx = skipBalanced(masked, braceIdx, "{", "}");
        if (closeIdx >= 0) {
          i = closeIdx + 1;
          continue;
        }
      }
    }
    if (
      masked.startsWith("return", i) &&
      (i === 0 || !isIdentChar(masked[i - 1])) &&
      i + 6 < n &&
      /\s/.test(masked[i + 6])
    ) {
      const exprStart = i + 6;
      let pos = exprStart;
      let pD = 0;
      let bD = 0;
      let cD = 0;
      let exprEnd = n;
      while (pos < n) {
        const c = masked[pos];
        if (pD === 0 && bD === 0 && cD === 0) {
          if (c === ";" || c === "}") {
            exprEnd = pos;
            break;
          }
          if (c === "\n") {
            const beforeNl = masked.slice(exprStart, pos).trimEnd();
            if (beforeNl.length > 0 && !/[+,]$/.test(beforeNl)) {
              exprEnd = pos;
              break;
            }
          }
        }
        if (c === "(") pD += 1;
        else if (c === ")" && pD > 0) pD -= 1;
        else if (c === "[") bD += 1;
        else if (c === "]" && bD > 0) bD -= 1;
        else if (c === "{") cD += 1;
        else if (c === "}" && cD > 0) cD -= 1;
        pos += 1;
      }
      const expr = rawBody.slice(exprStart, exprEnd).trim();
      if (expr) exprs.push(expr);
      i = exprEnd;
      continue;
    }
    i += 1;
  }
  return exprs;
}

function parseStructLiteralFields(bodyText) {
  const fields = [];
  for (const rawPart of splitTopLevelOp(bodyText, ",")) {
    const part = rawPart.trim();
    if (!part) continue;
    let depth = 0;
    let quote = null;
    let colonIdx = -1;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (quote) {
        if (quote !== "`" && ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) {
        depth -= 1;
      } else if (depth === 0 && ch === ":" && part[i + 1] !== "=") {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx >= 0) {
      fields.push({
        key: part.slice(0, colonIdx).trim(),
        value: part.slice(colonIdx + 1).trim(),
      });
    } else {
      fields.push({ key: null, value: part });
    }
  }
  return fields;
}

function checkExecInvocation(
  exeExpr,
  cmdArgExprs,
  scope,
  execImportInfo,
  findings,
  label,
) {
  let isEnvTrampoline = false;
  if (exeExpr) {
    const exeVals = resolveGoStringExpr(exeExpr, scope, execImportInfo);
    for (const val of exeVals) {
      if (isForbiddenShellExecutable(val)) {
        const display =
          val === ENV_SHELL_MARKER
            ? ENV_SHELL_MARKER
            : shellExecutableBasename(val);
        findings.add(`${label} invokes forbidden shell "${display}"`);
      } else {
        const base = shellExecutableBasename(val);
        if (base === "env" || base === "env.exe") {
          isEnvTrampoline = true;
        }
      }
    }
  }

  let envCheckedFirstCmd = false;
  for (const rawArg of cmdArgExprs) {
    const trimmed = rawArg.trim();
    if (!trimmed) continue;
    const isVariadic = trimmed.endsWith("...");
    const vals = isVariadic
      ? resolveGoStringSliceExpr(trimmed.slice(0, -3), scope, execImportInfo)
      : resolveGoStringExpr(trimmed, scope, execImportInfo);
    let sawEnvCmdCandidate = false;
    for (const val of vals) {
      if (isForbiddenShellEvalFlag(val)) {
        findings.add(
          `${label} passes forbidden shell-eval flag "${val.trim()}"`,
        );
      }
      if (isEnvTrampoline && !envCheckedFirstCmd) {
        const t = val.trim();
        if (t && !t.startsWith("-") && !t.includes("=")) {
          sawEnvCmdCandidate = true;
          if (isForbiddenShellExecutable(t)) {
            findings.add(
              `${label} invokes forbidden shell "${shellExecutableBasename(t)}" via env`,
            );
          }
        }
      }
    }
    if (sawEnvCmdCandidate) envCheckedFirstCmd = true;
  }
}

function scanScopeForForbiddenShellCalls(
  strippedScope,
  maskedScope,
  scope,
  execImportInfo,
  findings,
) {
  const pkgAlt = [...execImportInfo.pkgNames].map(escapeRegex).join("|");
  const callSpecs = [
    {
      re: new RegExp(`\\b(?:${pkgAlt})\\.Command(Context)?\\s*\\(`, "g"),
      isCtx: (m) => Boolean(m[1]),
      label: (m) => (m[1] ? "exec.CommandContext" : "exec.Command"),
      requireNotMember: true,
    },
  ];
  if (execImportInfo.hasDotImport) {
    callSpecs.push({
      re: /(?<![.\w])Command(Context)?\s*\(/g,
      isCtx: (m) => Boolean(m[1]),
      label: (m) => (m[1] ? "exec.CommandContext" : "exec.Command"),
      requireNotMember: false,
    });
  }
  for (const alias of scope.cmdAliases) {
    callSpecs.push({
      re: new RegExp(`(?<![.\\w])${escapeRegex(alias)}\\s*\\(`, "g"),
      isCtx: () => false,
      label: () => "exec.Command",
      requireNotMember: false,
    });
  }
  for (const alias of scope.cmdCtxAliases) {
    callSpecs.push({
      re: new RegExp(`(?<![.\\w])${escapeRegex(alias)}\\s*\\(`, "g"),
      isCtx: () => true,
      label: () => "exec.CommandContext",
      requireNotMember: false,
    });
  }

  for (const spec of callSpecs) {
    for (const m of maskedScope.matchAll(spec.re)) {
      if (
        spec.requireNotMember &&
        m.index > 0 &&
        maskedScope[m.index - 1] === "."
      ) {
        continue;
      }
      const openParen = m.index + m[0].length - 1;
      const closeParen = skipBalanced(maskedScope, openParen, "(", ")");
      if (closeParen < 0) continue;
      const argsText = strippedScope.slice(openParen + 1, closeParen);
      const args = splitTopLevelOp(argsText, ",")
        .map((a) => a.trim())
        .filter(Boolean);
      const ctxVariant = spec.isCtx(m);
      const exeExpr = ctxVariant ? args[1] : args[0];
      const cmdArgExprs = ctxVariant ? args.slice(2) : args.slice(1);
      checkExecInvocation(
        exeExpr,
        cmdArgExprs,
        scope,
        execImportInfo,
        findings,
        spec.label(m),
      );
    }
  }

  // Also detect direct exec.Cmd{Path: ..., Args: ...} struct literals.
  const cmdStructPatterns = [new RegExp(`\\b(?:${pkgAlt})\\.Cmd\\s*\\{`, "g")];
  if (execImportInfo.hasDotImport) {
    cmdStructPatterns.push(/(?<![.\w])Cmd\s*\{/g);
  }
  for (const re of cmdStructPatterns) {
    for (const m of maskedScope.matchAll(re)) {
      if (m.index > 0 && maskedScope[m.index - 1] === ".") continue;
      const openBrace = m.index + m[0].length - 1;
      const closeBrace = skipBalanced(maskedScope, openBrace, "{", "}");
      if (closeBrace < 0) continue;
      const fields = parseStructLiteralFields(
        strippedScope.slice(openBrace + 1, closeBrace),
      );
      const pathField = fields.find((f) => f.key === "Path");
      const argsField = fields.find((f) => f.key === "Args");
      let exeExpr = pathField?.value ?? null;
      let argExprs = [];
      if (argsField) {
        const directElems = parseDirectSliceLiteralElements(argsField.value);
        if (directElems && directElems.length > 0) {
          if (!exeExpr) exeExpr = directElems[0];
          else {
            for (const v of resolveGoStringExpr(
              directElems[0],
              scope,
              execImportInfo,
            )) {
              if (isForbiddenShellExecutable(v)) {
                findings.add(
                  `exec.Cmd invokes forbidden shell "${shellExecutableBasename(v)}"`,
                );
              }
            }
          }
          argExprs = directElems.slice(1);
        } else {
          argExprs = [`${argsField.value}...`];
        }
      }
      checkExecInvocation(
        exeExpr,
        argExprs,
        scope,
        execImportInfo,
        findings,
        "exec.Cmd",
      );
    }
  }

  // Also detect clitools internal command{path: ..., args: ...} struct literals.
  for (const m of maskedScope.matchAll(/(?<![.\w])command\s*\{/g)) {
    const openBrace = m.index + m[0].length - 1;
    const closeBrace = skipBalanced(maskedScope, openBrace, "{", "}");
    if (closeBrace < 0) continue;
    const fields = parseStructLiteralFields(
      strippedScope.slice(openBrace + 1, closeBrace),
    );
    const hasKeys = fields.some((f) => f.key !== null);
    const pathExpr = hasKeys
      ? (fields.find((f) => f.key === "path")?.value ?? null)
      : (fields[0]?.value ?? null);
    const argsExpr = hasKeys
      ? (fields.find((f) => f.key === "args")?.value ?? null)
      : (fields[2]?.value ?? null);
    if (pathExpr || argsExpr) {
      checkExecInvocation(
        pathExpr,
        argsExpr ? [`${argsExpr}...`] : [],
        scope,
        execImportInfo,
        findings,
        "clitools.command",
      );
    }
  }

  // Also detect direct syscall.Exec / os.StartProcess shell invocations.
  for (const m of maskedScope.matchAll(
    /\b(?:syscall\.Exec|os\.StartProcess)\s*\(/g,
  )) {
    if (m.index > 0 && maskedScope[m.index - 1] === ".") continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = skipBalanced(maskedScope, openParen, "(", ")");
    if (closeParen < 0) continue;
    const argsText = strippedScope.slice(openParen + 1, closeParen);
    const args = splitTopLevelOp(argsText, ",")
      .map((a) => a.trim())
      .filter(Boolean);
    const label = m[0].slice(0, m[0].indexOf("(")).trim();
    checkExecInvocation(
      args[0] ?? null,
      args[1] ? [`${args[1]}...`] : [],
      scope,
      execImportInfo,
      findings,
      label,
    );
  }

  // Also detect post-construction cmd.Path / cmd.Args (or clitools command)
  // mutations when the receiver is used as an exec.Cmd or clitools command.
  for (const key of new Set([
    ...scope.exprs.keys(),
    ...scope.values.keys(),
    ...scope.slices.keys(),
  ])) {
    const dotIdx = key.lastIndexOf(".");
    if (dotIdx <= 0) continue;
    const recv = key.slice(0, dotIdx);
    const field = key.slice(dotIdx + 1);
    if (
      field !== "Path" &&
      field !== "path" &&
      field !== "Args" &&
      field !== "args"
    ) {
      continue;
    }
    const recvEsc = escapeRegex(recv);
    const recvUsedAsCmd = new RegExp(
      `\\b${recvEsc}\\.(?:Run|Start|Output|CombinedOutput|run)\\s*\\(|\\b(?:runCommand|probe|probeCommand|execute|install)\\s*\\([^;\\n]*\\b${recvEsc}\\b|\\b${recvEsc}\\s+(?:\\*?\\w+\\.Cmd|\\*?command)\\b|\\b${recvEsc}\\s*:=\\s*(?:&?\\s*\\w+\\.Cmd|&?\\s*command|[^;\\n]*Command(?:Context)?\\s*\\()`,
    ).test(maskedScope);
    if (!recvUsedAsCmd) continue;
    if (field === "Path" || field === "path") {
      for (const val of resolveGoStringExpr(key, scope, execImportInfo)) {
        if (isForbiddenShellExecutable(val)) {
          const display =
            val === ENV_SHELL_MARKER
              ? ENV_SHELL_MARKER
              : shellExecutableBasename(val);
          findings.add(`${key} assigns forbidden shell "${display}"`);
        }
      }
    } else {
      for (const val of resolveGoStringSliceExpr(key, scope, execImportInfo)) {
        if (isForbiddenShellEvalFlag(val)) {
          findings.add(
            `${key} includes forbidden shell-eval flag "${val.trim()}"`,
          );
        }
      }
    }
  }
}

export function scanCliToolsPackageForForbiddenShells(parsedFiles) {
  // Pass 1: collect package-level const/var bindings across all clitools files
  // and simple helper return values so cross-file or helper-indirected shell
  // invocations cannot evade Guard 70.
  const packageScope = createBindingScope();
  const fileMeta = parsedFiles.map((entry) => {
    const fnSpans = entry.fns.map((fn) => ({
      start: fn.headerStart,
      end: fn.bodyClose + 1,
    }));
    const topLevelStripped = blankSpansPreservingNewlines(
      entry.stripped,
      fnSpans,
    );
    const topLevelMasked = blankSpansPreservingNewlines(entry.masked, fnSpans);
    const execImportInfo = extractExecImportInfo(entry.stripped, entry.masked);
    extractGoScopeBindings(
      topLevelStripped,
      topLevelMasked,
      packageScope,
      execImportInfo,
    );
    return { ...entry, topLevelStripped, topLevelMasked, execImportInfo };
  });

  for (const meta of fileMeta) {
    for (const fn of meta.fns) {
      if (fn.receiver !== "") continue;
      if (fn.returnSig !== "string" && fn.returnSig !== "[]string") continue;
      const shadowed = extractGoParamNames(fn.receiver, fn.params);
      const fnScope = cloneBindingScope(packageScope, shadowed);
      const bodyStripped = meta.stripped.slice(fn.bodyOpen + 1, fn.bodyClose);
      const bodyMasked = meta.masked.slice(fn.bodyOpen + 1, fn.bodyClose);
      extractGoScopeBindings(
        bodyStripped,
        bodyMasked,
        fnScope,
        meta.execImportInfo,
      );
      const returnExprs = extractDirectReturnExprs(bodyStripped);
      for (const expr of returnExprs) {
        if (fn.returnSig === "string") {
          for (const val of resolveGoStringExpr(
            expr,
            fnScope,
            meta.execImportInfo,
          )) {
            addToMapSet(packageScope.fnReturns, fn.name, val);
          }
        } else {
          for (const val of resolveGoStringSliceExpr(
            expr,
            fnScope,
            meta.execImportInfo,
          )) {
            addToMapSet(packageScope.fnSliceReturns, fn.name, val);
          }
        }
      }
    }
  }

  // Pass 2: scan every file's top-level code and each function's scoped body.
  const findingsByRelPath = new Map();
  for (const meta of fileMeta) {
    const findings = new Set();
    scanScopeForForbiddenShellCalls(
      meta.topLevelStripped,
      meta.topLevelMasked,
      packageScope,
      meta.execImportInfo,
      findings,
    );
    for (const fn of meta.fns) {
      const shadowed = extractGoParamNames(fn.receiver, fn.params);
      const fnScope = cloneBindingScope(packageScope, shadowed);
      const bodyStripped = meta.stripped.slice(fn.bodyOpen + 1, fn.bodyClose);
      const bodyMasked = meta.masked.slice(fn.bodyOpen + 1, fn.bodyClose);
      extractGoScopeBindings(
        bodyStripped,
        bodyMasked,
        fnScope,
        meta.execImportInfo,
      );
      scanScopeForForbiddenShellCalls(
        bodyStripped,
        bodyMasked,
        fnScope,
        meta.execImportInfo,
        findings,
      );
    }
    if (findings.size > 0) {
      findingsByRelPath.set(meta.relPath, [...findings]);
    }
  }

  return findingsByRelPath;
}

// ---------------------------------------------------------------------------
// Surface 1: platform/netguard + localmodels custom Hub SSRF & Air-Gap
// ---------------------------------------------------------------------------

function checkSurface1NetguardAndHub(repoRoot, files, violations, metrics) {
  const ng = files.netguard;
  const hubDial = files.hubSearchDial;
  const hubSearch = files.hubSearch;
  const airgapHttp = files.airgapHttp;

  // Rule 1: netguard IP/host classification invariants
  if (ng) {
    const isDisallowed = findGoFn(ng.fns, "IsDisallowedIP");
    const isPrivate = findGoFn(ng.fns, "IsPrivateIP");
    const isPublic = findGoFn(ng.fns, "IsPublicIP");
    const isAltV4 = findGoFn(ng.fns, "IsAlternativeIPv4Host");
    const classifyHost = findGoFn(ng.fns, "ClassifyHost");
    const validateDial = findGoFn(ng.fns, "ValidateDialAddr");

    const delegationOk =
      Boolean(isDisallowed) &&
      /\bnetaddr\.IsDisallowedMetadataOrSpecial\s*\(/.test(
        isDisallowed.liveCodeBody,
      ) &&
      Boolean(isPrivate) &&
      /\bnetaddr\.IsPrivateIP\s*\(/.test(isPrivate.liveCodeBody) &&
      Boolean(isPublic) &&
      /\bnetaddr\.IsPublicIP\s*\(/.test(isPublic.liveCodeBody) &&
      Boolean(isAltV4) &&
      /\bnetaddr\.IsNonCanonicalNumericHost\s*\(/.test(isAltV4.liveCodeBody);

    const classifyOk =
      Boolean(classifyHost) &&
      /\bnetaddr\.NormalizeHost\s*\(/.test(classifyHost.liveCodeBody) &&
      hasLiveRawMatch(
        classifyHost,
        /strings\.Contains\s*\([^,\n]+,\s*"%"\s*\)/,
      ) &&
      /\bIsDisallowedIP\s*\(/.test(classifyHost.liveCodeBody) &&
      /\bIsAlternativeIPv4Host\s*\(/.test(classifyHost.liveCodeBody) &&
      /\bnetaddr\.IsMetadataHostname\s*\(/.test(classifyHost.liveCodeBody) &&
      /\bErrMetadataHost\b/.test(classifyHost.liveCodeBody);

    const validateOk =
      Boolean(validateDial) &&
      hasLiveGoIf(
        validateDial.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /\bIsDisallowedIP\s*\(/),
        (b) => /\breturn\s+ErrDisallowedIP\b/.test(b),
      ) &&
      hasLiveGoIf(
        validateDial.liveCodeBody,
        (c) => /\brequirePrivate\b/.test(c) && /!\s*IsPrivateIP\s*\(/.test(c),
        (b) => /\breturn\s+ErrPlainHTTPPublic\b/.test(b),
      );

    if (!delegationOk || !classifyOk || !validateOk) {
      pushViolation(
        violations,
        "netguard-ip-and-host-policy",
        ng.relPath,
        "netguard IP/host classification (IsDisallowedIP, IsPrivateIP, IsPublicIP, IsAlternativeIPv4Host, ClassifyHost, ValidateDialAddr) must preserve netaddr delegation, IPv6 zone rejection, metadata blocking, and requirePrivate enforcement.",
      );
    }

    // Rule 2: netguard DialContext DNS rebinding Control + Air-Gap wrap
    const dialCtx = findGoFn(ng.fns, "DialContext");
    const dialWithDeps = findGoFn(ng.fns, "dialContextWithDeps");
    const dialControl = findGoFn(ng.fns, "dialControlForNetguard");
    const filterFake = findGoFn(ng.fns, "filterDialAddrsWithFakeIP");

    const dialCtxDelegates =
      Boolean(dialCtx) &&
      /\bdialContextWithDeps\s*\(/.test(dialCtx.liveCodeBody);

    const dialControlOk =
      Boolean(dialControl) &&
      /\bnetip\.ParseAddrPort\s*\(/.test(dialControl.liveCodeBody) &&
      /\bValidateDialAddr\s*\(/.test(dialControl.liveCodeBody) &&
      /!\s*requirePrivate\b/.test(dialControl.liveCodeBody) &&
      /!\s*airgapEnabled\s*\(\s*\)/.test(dialControl.liveCodeBody) &&
      /\bIsTUNFakeIP\s*\(/.test(dialControl.liveCodeBody);

    const filterFakeOk =
      Boolean(filterFake) &&
      /\bValidateDialAddr\s*\(/.test(filterFake.liveCodeBody) &&
      /\ballowTUNFakeIP\b/.test(filterFake.liveCodeBody) &&
      /\bIsTUNFakeIP\s*\(/.test(filterFake.liveCodeBody) &&
      /\btunOK\s*\(\s*\)/.test(filterFake.liveCodeBody);

    const dialWithDepsOk = (() => {
      if (!dialWithDeps) return false;
      const code = dialWithDeps.liveCodeBody;
      const controlMatches =
        code.match(/\bControl\s*:\s*dialControlForNetguard\s*\(/g) ?? [];
      const parseAddrIdx = code.search(/\bnetip\.ParseAddr\s*\(/);
      const lookupIdx = code.search(/\blookup\s*\(/);
      const filterIdx = code.search(/\bfilterDialAddrsWithFakeIP\s*\(/);
      const wrapIdx = code.search(/\bairgap\.WrapDialContext\s*\(/);
      return (
        controlMatches.length >= 2 &&
        /\bnetaddr\.NormalizeHost\s*\(/.test(code) &&
        hasLiveRawMatch(
          dialWithDeps,
          /strings\.Contains\s*\([^,\n]+,\s*"%"\s*\)/,
        ) &&
        /\bIsAlternativeIPv4Host\s*\(/.test(code) &&
        /\bnetaddr\.IsMetadataHostname\s*\(/.test(code) &&
        parseAddrIdx >= 0 &&
        lookupIdx > parseAddrIdx &&
        filterIdx > lookupIdx &&
        wrapIdx > filterIdx &&
        /!\s*requirePrivate\b[^;\n]*!\s*airgapActive\s*\(\s*\)[^;\n]*\bIsPublicHostname\s*\(/.test(
          code,
        )
      );
    })();

    if (
      !dialCtxDelegates ||
      !dialControlOk ||
      !filterFakeOk ||
      !dialWithDepsOk
    ) {
      pushViolation(
        violations,
        "netguard-dial-dns-rebinding-and-airgap",
        ng.relPath,
        "DialContext/dialContextWithDeps must bind net.Dialer.Control via dialControlForNetguard (blocking DNS rebinding), validate literal IPs before DNS lookup, gate TUN Fake-IP on !requirePrivate && !airgapActive() && IsPublicHostname, and wrap dialing with airgap.WrapDialContext.",
      );
    }

    // Rule 3: netguard NewHTTPClient hardening
    const newHttpClient = findGoFn(ng.fns, "NewHTTPClient");
    const newHttpOk =
      Boolean(newHttpClient) &&
      /\btransport\.Proxy\s*=\s*nil\b/.test(newHttpClient.liveCodeBody) &&
      /\btransport\.DialContext\s*=\s*DialContext\s*\(/.test(
        newHttpClient.liveCodeBody,
      ) &&
      /\bairgap\.RegisterTransport\s*\(\s*transport\s*\)/.test(
        newHttpClient.liveCodeBody,
      ) &&
      /\bCheckRedirect\s*:/.test(newHttpClient.liveCodeBody) &&
      /\breturn\s+http\.ErrUseLastResponse\b/.test(newHttpClient.liveCodeBody);

    if (!newHttpOk) {
      pushViolation(
        violations,
        "netguard-http-client-hardening",
        ng.relPath,
        "NewHTTPClient must disable env proxy (transport.Proxy = nil), bind transport.DialContext = DialContext(...), register transport with airgap.RegisterTransport, and block redirects via http.ErrUseLastResponse.",
      );
    }
  }

  const netguardFiles = listNonTestGoFiles(repoRoot, SCANNED_DIRS.netguardDir);
  if (!netguardFiles || netguardFiles.length === 0) {
    pushViolation(
      violations,
      "netguard-http-client-hardening",
      SCANNED_DIRS.netguardDir,
      "Missing platform/netguard Go package directory.",
    );
  } else {
    metrics.netguardPackageFiles = netguardFiles.length;
    for (const entry of netguardFiles) {
      const masked = maskGoLiterals(fs.readFileSync(entry.absPath, "utf8"));
      if (BARE_HTTP_CALL_RE.test(masked)) {
        pushViolation(
          violations,
          "netguard-no-bare-http-client",
          entry.relPath,
          "platform/netguard must never call http.DefaultClient or package-level http.Get/Post/Head.",
        );
      }
    }
  }

  // Rule 4: localmodels/hub_search_dial.go SSRF & Air-Gap dial enforcement
  if (hubDial) {
    const dialControl = findGoFn(hubDial.fns, "publicHubDialControl");
    const dialCtx = findGoFn(hubDial.fns, "publicHubDialContext");
    const dialWithDeps = findGoFn(hubDial.fns, "publicHubDialContextWithDeps");
    const resolveAddrs = findGoFn(hubDial.fns, "resolvePublicHubAddrs");
    const validateEndpoint = findGoFn(hubDial.fns, "validateHubEndpoint");
    const validateRedirect = findGoFn(hubDial.fns, "validateHubRedirect");

    const controlOk =
      Boolean(dialControl) &&
      hasLiveGoIf(
        dialControl.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /\bairgapEnabled\s*\(\s*\)/),
        (b) => /\breturn\s+airgap\.ErrBlocked\b/.test(b),
      ) &&
      /\bnetip\.ParseAddrPort\s*\(/.test(dialControl.liveCodeBody) &&
      /\bhubnetguard\.IsPublicIP\s*\(/.test(dialControl.liveCodeBody) &&
      /\bhubnetguard\.IsTUNFakeIP\s*\(/.test(dialControl.liveCodeBody) &&
      /\breturn\s+errHubDialPrivateBlocked\b/.test(dialControl.liveCodeBody);

    const dialCtxOk =
      Boolean(dialCtx) &&
      /\bpublicHubDialContextWithDeps\s*\(/.test(dialCtx.liveCodeBody);

    const dialDepsOk = (() => {
      if (!dialWithDeps) return false;
      const code = dialWithDeps.liveCodeBody;
      const controlMatches =
        code.match(/\bControl\s*:\s*publicHubDialControl\s*\(/g) ?? [];
      const airgapIdx = code.search(/\bairgapActive\s*\(\s*\)/);
      const resolveIdx = code.search(/\bresolvePublicHubAddrs\s*\(/);
      return (
        controlMatches.length >= 2 &&
        airgapIdx >= 0 &&
        resolveIdx > airgapIdx &&
        hasLiveGoIf(
          code.slice(0, resolveIdx),
          (c) => standaloneGoDisjunct(c, /\bairgapActive\s*\(\s*\)/),
          (b) =>
            /\bairgap\.RecordBlocked\s*\(/.test(b) &&
            /\breturn\s+nil\s*,\s*airgap\.ErrBlocked\b/.test(b),
        )
      );
    })();

    const resolveOk = (() => {
      if (!resolveAddrs) return false;
      const code = resolveAddrs.liveCodeBody;
      const airgapIdx = code.search(/\bairgapActive\s*\(\s*\)/);
      const lookupIdx = code.search(/\blookup\s*\(/);
      return (
        airgapIdx >= 0 &&
        lookupIdx > airgapIdx &&
        hasLiveGoIf(
          code.slice(0, lookupIdx),
          (c) => standaloneGoDisjunct(c, /\bairgapActive\s*\(\s*\)/),
          (b) => /\breturn\s+nil\s*,\s*nil\s*,\s*airgap\.ErrBlocked\b/.test(b),
        ) &&
        /\bnetaddr\.NormalizeHost\s*\(/.test(code) &&
        hasLiveRawMatch(
          resolveAddrs,
          /strings\.Contains\s*\([^,\n]+,\s*"%"\s*\)/,
        ) &&
        /\bnetaddr\.ValidatePublicHostSyntax\s*\(/.test(code) &&
        /\bhubnetguard\.IsPublicIP\s*\(/.test(code) &&
        /!\s*airgapActive\s*\(\s*\)[^;\n]*\bhubnetguard\.IsPublicHostname\s*\(/.test(
          code,
        )
      );
    })();

    const validatorsOk =
      Boolean(validateEndpoint) &&
      /\bhubnetguard\.ClassifyHost\s*\(/.test(validateEndpoint.liveCodeBody) &&
      /\bparsed\.User\s*!=\s*nil\b/.test(validateEndpoint.liveCodeBody) &&
      hasLiveRawMatch(validateEndpoint, /"https"/) &&
      Boolean(validateRedirect) &&
      /\bhubnetguard\.ClassifyHost\s*\(/.test(validateRedirect.liveCodeBody) &&
      /\btarget\.User\s*!=\s*nil\b/.test(validateRedirect.liveCodeBody) &&
      hasLiveRawMatch(validateRedirect, /"https"/);

    if (
      !controlOk ||
      !dialCtxOk ||
      !dialDepsOk ||
      !resolveOk ||
      !validatorsOk
    ) {
      pushViolation(
        violations,
        "localmodels-hub-dial-ssrf-airgap",
        hubDial.relPath,
        "Custom Hub dialer (publicHubDialControl, publicHubDialContextWithDeps, resolvePublicHubAddrs, validateHubEndpoint, validateHubRedirect) must enforce netguard public-IP checks, DNS-rebinding Control, and fail-closed airgap.ErrBlocked before DNS/dial.",
      );
    }
  }

  // Rule 5: localmodels/hub_search.go client wiring, Air-Gap entry gate, redirect header scrub, no bare HTTP clients
  if (hubSearch) {
    const searchFn = findGoFn(hubSearch.fns, "SearchCustomHub");
    const newClientFn = findGoFn(hubSearch.fns, "newHubSearchClient");
    const redirectFn = findGoFn(hubSearch.fns, "hubCheckRedirect");
    const searchOneFn = findGoFn(hubSearch.fns, "searchOneHub");
    const scrubFn = findGoFn(hubSearch.fns, "scrubHubText");

    const searchEntryOk = (() => {
      if (!searchFn) return false;
      const code = searchFn.liveCodeBody;
      const airgapIdx = code.search(/\bairgap\.Enabled\s*\(\s*\)/);
      const clientIdx = code.search(/\bnewHubSearchClient\s*\(/);
      return (
        airgapIdx >= 0 &&
        clientIdx > airgapIdx &&
        hasLiveGoIf(
          code.slice(0, clientIdx),
          (c) => standaloneGoDisjunct(c, /\bairgap\.Enabled\s*\(\s*\)/),
          (b) => /\bairgap\.RecordBlocked\s*\(/.test(b) && /\breturn\b/.test(b),
        ) &&
        hasLiveRawMatch(searchFn, /"hub_airgap_blocked"/)
      );
    })();

    const clientWiringOk =
      Boolean(newClientFn) &&
      /\bhubBasesAreLoopback\s*\(/.test(newClientFn.liveCodeBody) &&
      /\btransport\.Proxy\s*=\s*nil\b/.test(newClientFn.liveCodeBody) &&
      /\btransport\.DialContext\s*=\s*publicHubDialContext\s*\(/.test(
        newClientFn.liveCodeBody,
      ) &&
      /\bCheckRedirect\s*:\s*hubCheckRedirect\b/.test(
        newClientFn.liveCodeBody,
      ) &&
      /\bguardLocalModelsPublicClient\s*\([\s\S]*!\s*loopbackOnly\b/.test(
        newClientFn.liveCodeBody,
      );

    const redirectScrubOk =
      Boolean(redirectFn) &&
      hasLiveRawMatch(redirectFn, /Header\.Del\s*\(\s*"Authorization"\s*\)/) &&
      hasLiveRawMatch(
        redirectFn,
        /Header\.Del\s*\(\s*"Proxy-Authorization"\s*\)/,
      ) &&
      hasLiveRawMatch(redirectFn, /Header\.Del\s*\(\s*"Cookie"\s*\)/) &&
      /\bvalidateHubRedirect\s*\(/.test(redirectFn.liveCodeBody);

    const endpointBeforeDoOk = (() => {
      if (!searchOneFn) return false;
      const valIdx = searchOneFn.liveCodeBody.search(
        /\bvalidateHubEndpoint\s*\(/,
      );
      const doIdx = searchOneFn.liveCodeBody.search(/\bhubDo\s*\(/);
      return valIdx >= 0 && doIdx > valIdx;
    })();

    const scrubOk =
      Boolean(scrubFn) && /\bredact\.Text\s*\(/.test(scrubFn.liveCodeBody);

    // Ensure no function outside newHubSearchClient constructs a raw &http.Client
    // and no bare http.DefaultClient/Get/Post/Head exists in hub_search*.go or airgap_http.go.
    const unguardedClients = hubSearch.fns.filter(
      (fn) =>
        fn.name !== "newHubSearchClient" &&
        /&?http\.Client\s*\{/.test(fn.liveCodeBody),
    );
    const bareHttpFiles = [hubSearch, hubDial, airgapHttp]
      .filter(Boolean)
      .filter((f) => BARE_HTTP_CALL_RE.test(f.masked));

    if (
      !searchEntryOk ||
      !clientWiringOk ||
      !redirectScrubOk ||
      !endpointBeforeDoOk ||
      !scrubOk ||
      unguardedClients.length > 0 ||
      bareHttpFiles.length > 0
    ) {
      pushViolation(
        violations,
        "localmodels-hub-search-client-guard",
        hubSearch.relPath,
        "SearchCustomHub must gate on airgap.Enabled() before network calls, construct clients solely through newHubSearchClient (Proxy=nil, publicHubDialContext, hubCheckRedirect, guardLocalModelsPublicClient), validate endpoints via validateHubEndpoint before hubDo, scrub tokens via redact.Text, and never use bare http.DefaultClient or unguarded http.Client.",
      );
    }
  }

  // Rule 6: localmodels/airgap_http.go public client Air-Gap wrapper
  if (airgapHttp) {
    const wrapDial = findGoFn(airgapHttp.fns, "wrapAirgapDial");
    const guardClient = findGoFn(
      airgapHttp.fns,
      "guardLocalModelsPublicClient",
    );

    const wrapDialOk = (() => {
      if (!wrapDial) return false;
      const code = wrapDial.liveCodeBody;
      const airgapIdx = code.search(/\bairgap\.Enabled\s*\(\s*\)/);
      const origIdx = code.search(/\borig\s*\(/);
      return (
        airgapIdx >= 0 &&
        origIdx > airgapIdx &&
        hasLiveGoIf(
          code.slice(0, origIdx),
          (c) => standaloneGoDisjunct(c, /\bairgap\.Enabled\s*\(\s*\)/),
          (b) =>
            /\bairgap\.RecordBlocked\s*\(/.test(b) &&
            /\breturn\s+nil\s*,\s*airgap\.ErrBlocked\b/.test(b),
        )
      );
    })();

    const guardClientOk =
      Boolean(guardClient) &&
      /\btransport\.DialContext\s*=\s*wrapAirgapDial\s*\(/.test(
        guardClient.liveCodeBody,
      ) &&
      /\bairgap\.RegisterTransport\s*\(\s*transport\s*\)/.test(
        guardClient.liveCodeBody,
      ) &&
      /\bclient\.CheckRedirect\s*=/.test(guardClient.liveCodeBody) &&
      hasLiveGoIf(
        guardClient.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /\bairgap\.Enabled\s*\(\s*\)/),
        (b) =>
          /\bairgap\.RecordBlocked\s*\(/.test(b) &&
          /\breturn\s+airgap\.ErrBlocked\b/.test(b),
      );

    if (!wrapDialOk || !guardClientOk) {
      pushViolation(
        violations,
        "localmodels-airgap-http-wrapper",
        airgapHttp.relPath,
        "airgap_http.go must fail closed in wrapAirgapDial and guardLocalModelsPublicClient (wrapping Proxy, DialContext, RegisterTransport, and CheckRedirect with airgap.Enabled() -> airgap.RecordBlocked + airgap.ErrBlocked).",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Surface 2: dsh ACP / Bridge / Extensions Air-Gap, Symlink & Auth
// ---------------------------------------------------------------------------

function checkSurface2DshSecurity(files, violations, metrics) {
  const dshAcp = files.dshAcp;
  const byorAcp = files.byorAcp;
  const dshBridge = files.dshBridge;
  const dshHome = files.dshHome;
  const dshExtHandlers = files.dshExtHandlers;
  const dshMgr = files.dshPluginsManager;
  const dshMarket = files.dshPluginsMarket;
  const dshEnv = files.dshPluginsEnv;
  const dshDiscover = files.dshPluginsDiscover;

  // Rule 7: verifyDSHAirgapActiveRoute definition AND live enforcement before session/prompt
  if (dshAcp && byorAcp) {
    const verifyRoute = findGoFn(dshAcp.fns, "verifyDSHAirgapActiveRoute");
    const exchangeFn = findGoFn(byorAcp.fns, "exchange", /\*byorACPTurn\b/);

    const verifyDefOk =
      Boolean(verifyRoute) &&
      hasLiveGoIf(
        verifyRoute.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^!\s*airgap\.Enabled\s*\(\s*\)$/),
        (b) => /\breturn\s+nil\b/.test(b),
      ) &&
      hasLiveGoIf(
        verifyRoute.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^switchFailed$/),
        (b) =>
          /\bairgap\.RecordBlocked\s*\(/.test(b) &&
          /\bairgap\.NewCloudModelBlockedError\s*\(/.test(b),
      ) &&
      /\bReadDSHCustomProvidersFromPatches\s*\(/.test(
        verifyRoute.liveCodeBody,
      ) &&
      /\bnetaddr\.ValidateLoopbackHostSyntax\s*\(/.test(
        verifyRoute.liveCodeBody,
      ) &&
      /\bairgap\.NewCloudModelBlockedError\s*\(/.test(verifyRoute.liveCodeBody);

    const promptCalls = exchangeFn
      ? findLiveRawMatches(
          exchangeFn,
          /\.call\s*\([^,\n]+,\s*"session\/prompt"\s*,/g,
        )
      : [];
    const promptIdx = promptCalls.length > 0 ? promptCalls[0].index : -1;

    const liveCallBeforePromptOk = (() => {
      if (!exchangeFn || promptIdx < 0) return false;
      const beforePromptCode = exchangeFn.liveCodeBody.slice(0, promptIdx);
      return (
        /\bairgap\.Enabled\s*\(\s*\)/.test(beforePromptCode) &&
        checkGuardedErrCall(
          beforePromptCode,
          /\bverifyDSHAirgapActiveRoute\s*\(/,
          /\bairgap\.FailureCodeCloudModelBlocked\b/,
        )
      );
    })();

    if (!verifyDefOk || !liveCallBeforePromptOk) {
      pushViolation(
        violations,
        "dsh-acp-airgap-active-route",
        `${dshAcp.relPath} -> ${byorAcp.relPath}`,
        "verifyDSHAirgapActiveRoute must validate loopback llm-pi-ai routes via ReadDSHCustomProvidersFromPatches + netaddr.ValidateLoopbackHostSyntax and be enforced with fail-closed return inside (*byorACPTurn).exchange BEFORE dispatching session/prompt.",
      );
    }

    // Rule 8: DSH env sanitization & live bridge handshake verification before session/prompt
    const sanitizeEnv = findGoFn(dshAcp.fns, "SanitizeDSHEnvironment");
    const probeOverlay = findGoFn(dshAcp.fns, "PrepareDSHProbeOverlay");
    const evalBridge = findGoFn(dshAcp.fns, "evaluateDSHBridgeReadyParams");
    const recBridge = findGoFn(dshAcp.fns, "recordDSHBridgeLiveVerification");
    const runtimeStart = findGoFn(byorAcp.fns, "Start", /\*byorACPRuntime\b/);

    const sanitizeOk =
      Boolean(sanitizeEnv) &&
      hasLiveRawMatch(sanitizeEnv, /"DSH_PERMISSION_MODE"/) &&
      hasLiveRawMatch(sanitizeEnv, /"DSH_TELEMETRY_DISABLED"/) &&
      /\bDSHBridgeNonceEnvKey\b/.test(sanitizeEnv.liveCodeBody) &&
      /\bisDSHBlockedSecretEnvKey\s*\(/.test(sanitizeEnv.liveCodeBody) &&
      Boolean(probeOverlay) &&
      /\bSanitizeDSHEnvironment\s*\(/.test(probeOverlay.liveCodeBody) &&
      Boolean(runtimeStart) &&
      /\bSanitizeDSHEnvironment\s*\(/.test(runtimeStart.liveCodeBody) &&
      /\bDSHBridgeNonceEnvKey\b/.test(runtimeStart.liveCodeBody);

    const bridgeEvalOk =
      Boolean(evalBridge) &&
      /\bDSHBridgePackageName\b/.test(evalBridge.liveCodeBody) &&
      /\bDSHBridgeProtocolVersion\b/.test(evalBridge.liveCodeBody) &&
      /\bobserved\.Nonce\s*!=\s*expectedNonce\b/.test(
        evalBridge.liveCodeBody,
      ) &&
      /!\s*observed\.PreExecuteRegistered\b/.test(evalBridge.liveCodeBody) &&
      /\brequireReadOnly\s*&&\s*!\s*observed\.ReadOnlySweep\b/.test(
        evalBridge.liveCodeBody,
      ) &&
      Boolean(recBridge) &&
      /\bevaluateDSHBridgeReadyParams\s*\(/.test(recBridge.liveCodeBody) &&
      /\blocalworkspace\.RecordDSHBridgeVerification\s*\(/.test(
        recBridge.liveCodeBody,
      );

    const bridgeCheckedBeforePromptOk = (() => {
      if (!exchangeFn || promptIdx < 0) return false;
      const beforePromptCode = exchangeFn.liveCodeBody.slice(0, promptIdx);
      const failureCodeMatches = findLiveRawMatches(
        exchangeFn,
        /"LOOK_AROUND_RUNTIME_UNSUPPORTED"/g,
      );
      return (
        checkGuardedOkCall(
          beforePromptCode,
          /\brecordDSHBridgeLiveVerification\s*\(/,
          "first",
        ) && failureCodeMatches.some((m) => m.index < promptIdx)
      );
    })();

    if (!sanitizeOk || !bridgeEvalOk || !bridgeCheckedBeforePromptOk) {
      pushViolation(
        violations,
        "dsh-acp-env-and-bridge-handshake",
        `${dshAcp.relPath} -> ${byorAcp.relPath}`,
        "DSH launch/probe paths must sanitize environments via SanitizeDSHEnvironment (stripping DSH_PERMISSION_MODE, bridge nonce, and blocked secrets) and enforce recordDSHBridgeLiveVerification before dispatching session/prompt in read-only sweep.",
      );
    }
  }

  // Rule 9: dsh_bridge.go EvalSymlinks binary key canonicalization & read-only readiness
  if (dshBridge) {
    const normKey = findGoFn(dshBridge.fns, "normalizeDSHBridgeBinaryKey");
    const recFn = findGoFn(dshBridge.fns, "RecordDSHBridgeVerification");
    const lookupFn = findGoFn(dshBridge.fns, "LookupDSHBridgeVerification");
    const lookupVerFn = findGoFn(
      dshBridge.fns,
      "LookupDSHBridgeVerificationForVersion",
    );
    const isReadyFn = findGoFn(dshBridge.fns, "IsReadOnlyReady");
    const verifiedVerFn = findGoFn(
      dshBridge.fns,
      "DSHBridgeReadOnlyVerifiedForVersion",
    );
    const writeModFn = findGoFn(dshBridge.fns, "WriteDSHBridgeModule");

    const normKeyOk =
      Boolean(normKey) &&
      /\bfilepath\.Clean\s*\(/.test(normKey.liveCodeBody) &&
      /\bfilepath\.EvalSymlinks\s*\(/.test(normKey.liveCodeBody);

    const keyWiredEverywhereOk =
      Boolean(recFn) &&
      /\bnormalizeDSHBridgeBinaryKey\s*\(/.test(recFn.liveCodeBody) &&
      hasLiveGoIf(
        recFn.liveCodeBody,
        (c) => /!\s*v\.IsReadOnlyReady\s*\(\s*\)/.test(c),
        (b) => /\bdelete\s*\(\s*dshBridgeVerifyByKey\b/.test(b),
      ) &&
      Boolean(lookupFn) &&
      /\bnormalizeDSHBridgeBinaryKey\s*\(/.test(lookupFn.liveCodeBody) &&
      Boolean(lookupVerFn) &&
      /\bnormalizeDSHBridgeBinaryKey\s*\(/.test(lookupVerFn.liveCodeBody) &&
      hasLiveGoIf(
        lookupVerFn.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^key\s*==\s*""$/),
        (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
      );

    const readyCheckOk =
      Boolean(isReadyFn) &&
      /\bv\.Verified\b/.test(isReadyFn.liveCodeBody) &&
      /\bv\.ReadOnlySweep\b/.test(isReadyFn.liveCodeBody) &&
      /\bv\.PreExecuteRegistered\b/.test(isReadyFn.liveCodeBody) &&
      /\bv\.ProtocolVersion\s*==\s*DSHBridgeProtocolVersion\b/.test(
        isReadyFn.liveCodeBody,
      ) &&
      Boolean(verifiedVerFn) &&
      /\bDSHBridgeAvailable\s*\(\s*\)/.test(verifiedVerFn.liveCodeBody) &&
      hasLiveGoIf(
        verifiedVerFn.liveCodeBody,
        (c) => /\bstrings\.TrimSpace\s*\(\s*binaryPath\s*\)\s*==\s*""/.test(c),
        (b) => /\breturn\s+false\b/.test(b),
      ) &&
      /\bLookupDSHBridgeVerificationForVersion\s*\(/.test(
        verifiedVerFn.liveCodeBody,
      ) &&
      /\bv\.IsReadOnlyReady\s*\(\s*\)/.test(verifiedVerFn.liveCodeBody) &&
      Boolean(writeModFn) &&
      /\bprivatefs\.EnsureDir\s*\(/.test(writeModFn.liveCodeBody) &&
      /\bprivatefs\.WriteFile\s*\(/.test(writeModFn.liveCodeBody);

    if (!normKeyOk || !keyWiredEverywhereOk || !readyCheckOk) {
      pushViolation(
        violations,
        "dsh-bridge-symlink-and-read-only-verification",
        dshBridge.relPath,
        "dsh_bridge.go must canonicalize binary paths with filepath.EvalSymlinks in normalizeDSHBridgeBinaryKey across Record/Lookup/LookupForVersion, revoke entries on non-ready records, fail closed on empty binaryPath in DSHBridgeReadOnlyVerifiedForVersion, and write bridge modules through privatefs.",
      );
    }
  }

  // Rule 10: DSH managed node_modules & bundle directory symlink containment
  if (dshHome && dshDiscover) {
    const valTree = findGoFn(dshHome.fns, "ValidateDSHManagedNodeModulesTree");
    const valRec = findGoFn(dshHome.fns, "validateNodeModulesDirRec");
    const syncLink = findGoFn(
      dshHome.fns,
      "syncManagedGenerationNodeModulesLink",
    );
    const resolveBundle = findGoFn(
      dshDiscover.fns,
      "resolveSafeBundleDirectoryWithErr",
    );
    const inspectBundle = findGoFn(dshDiscover.fns, "inspectBundlePackageDir");

    const treeCheckOk =
      Boolean(valTree) &&
      /\bos\.Lstat\s*\(/.test(valTree.liveCodeBody) &&
      /\bos\.ModeSymlink\b/.test(valTree.liveCodeBody) &&
      /\bvalidateNodeModulesDirRec\s*\(/.test(valTree.liveCodeBody) &&
      Boolean(valRec) &&
      /\bos\.Lstat\s*\(/.test(valRec.liveCodeBody) &&
      /\bos\.Readlink\s*\(/.test(valRec.liveCodeBody) &&
      /\bfilepath\.IsAbs\s*\(/.test(valRec.liveCodeBody) &&
      /\bfilepath\.Rel\s*\(/.test(valRec.liveCodeBody) &&
      hasLiveRawMatch(valRec, /"\.\."/);

    const syncCallsValidateBeforeLinkOk = (() => {
      if (!syncLink) return false;
      const valIdx = syncLink.liveCodeBody.search(
        /\bValidateDSHManagedNodeModulesTree\s*\(/,
      );
      const linkIdx = syncLink.liveCodeBody.search(/\bensureSymlink\s*\(/);
      return (
        valIdx >= 0 &&
        linkIdx > valIdx &&
        checkGuardedErrCall(
          syncLink.liveCodeBody.slice(0, linkIdx),
          /\bValidateDSHManagedNodeModulesTree\s*\(/,
        )
      );
    })();

    const discoverSymlinkOk =
      Boolean(resolveBundle) &&
      /\bfilepath\.EvalSymlinks\s*\(/.test(resolveBundle.liveCodeBody) &&
      Boolean(inspectBundle) &&
      /\bos\.OpenRoot\s*\(/.test(inspectBundle.liveCodeBody);

    if (!treeCheckOk || !syncCallsValidateBeforeLinkOk || !discoverSymlinkOk) {
      pushViolation(
        violations,
        "dsh-node-modules-symlink-containment",
        `${dshHome.relPath} + ${dshDiscover.relPath}`,
        "DSH managed extension trees must reject absolute/escaping symlinks via ValidateDSHManagedNodeModulesTree before ensureSymlink, resolve bundle directories with filepath.EvalSymlinks, and confine reads with os.OpenRoot.",
      );
    }
  }

  // Rule 11: Exhaustive fail-closed handler check on handlers_dsh_extensions_lingerx.go
  if (dshExtHandlers) {
    const handlers = dshExtHandlers.fns.filter(isGinAppHandler);
    metrics.dshExtensionHandlers = handlers.map((h) => h.name);

    if (handlers.length < MIN_DSH_EXTENSION_HANDLERS) {
      pushViolation(
        violations,
        "dsh-extensions-handlers-auth-and-cache",
        dshExtHandlers.relPath,
        `Expected at least ${MIN_DSH_EXTENSION_HANDLERS} Gin handlers in handlers_dsh_extensions_lingerx.go, found ${handlers.length}.`,
      );
    }

    for (const handler of handlers) {
      const reachable = collectReachableGoFns(dshExtHandlers.fns, handler);
      const combinedCode = reachable.map((f) => f.liveCodeBody).join("\n");
      const dispatchIdx = handler.liveCodeBody.search(
        /\bdispatchDaemonLocalAiControl\s*\(/,
      );
      const preDispatchCode =
        dispatchIdx >= 0
          ? handler.liveCodeBody.slice(0, dispatchIdx)
          : handler.liveCodeBody;

      const hasSpaceHuman =
        checkGuardedOkCall(
          preDispatchCode,
          /\b[A-Za-z_]\w*\.spaceHuman\s*\(/,
        ) ||
        (dispatchIdx < 0 &&
          checkGuardedOkCall(combinedCode, /\b[A-Za-z_]\w*\.spaceHuman\s*\(/));
      const hasOwnedComputer =
        checkGuardedOkCall(
          preDispatchCode,
          /\b[A-Za-z_]\w*\.authorizeOwnedLocalComputer\s*\(/,
        ) ||
        (dispatchIdx < 0 &&
          checkGuardedOkCall(
            combinedCode,
            /\b[A-Za-z_]\w*\.authorizeOwnedLocalComputer\s*\(/,
          ));
      const hasNoStore = checkCacheControlCoversJsonOK(handler);

      if (!hasSpaceHuman || !hasOwnedComputer || !hasNoStore) {
        const missing = [];
        if (!hasSpaceHuman) missing.push("spaceHuman guard before dispatch");
        if (!hasOwnedComputer) {
          missing.push("authorizeOwnedLocalComputer guard before dispatch");
        }
        if (!hasNoStore) {
          missing.push(
            'Cache-Control: "no-store" covering all 200 JSON responses',
          );
        }
        pushViolation(
          violations,
          "dsh-extensions-handlers-auth-and-cache",
          dshExtHandlers.relPath,
          `Handler ${handler.name} is missing: ${missing.join(", ")}.`,
        );
      }
    }
  }

  // Rule 12: dshplugins daemon-side Air-Gap, env allowlist, script blocking, and ref pinning
  if (dshMgr && dshMarket && dshEnv) {
    const installFn = findGoFn(dshMgr.fns, "Install", /\*Manager\b/);
    const seedProfileFn = findGoFn(dshMgr.fns, "seedEmptyProfileDir");
    const stageCandidateFn = findGoFn(
      dshMgr.fns,
      "stageCandidateFromLiveLocked",
      /\*Manager\b/,
    );
    const fetchMarket = findGoFn(dshMarket.fns, "FetchAndValidateMarketIndex");
    const marketTransport = findGoFn(dshMarket.fns, "newMarketIndexTransport");
    const buildExtEnv = findGoFn(dshEnv.fns, "BuildExtensionSubprocessEnv");
    const cmdRunner = findGoFn(dshEnv.fns, "defaultCommandRunner");

    const scriptDisableFilesOk =
      Boolean(seedProfileFn) &&
      hasLiveRawMatch(seedProfileFn, /"allowBuilds:\s*\{\}\\n"/) &&
      hasLiveRawMatch(seedProfileFn, /"ignore-scripts=true\\n"/) &&
      Boolean(stageCandidateFn) &&
      hasLiveRawMatch(stageCandidateFn, /"allowBuilds:\s*\{\}\\n"/) &&
      hasLiveRawMatch(stageCandidateFn, /"ignore-scripts=true\\n"/) &&
      /\bValidateDSHManagedNodeModulesTree\s*\(/.test(
        stageCandidateFn.liveCodeBody,
      );

    const installOk = (() => {
      if (!installFn) return false;
      const code = installFn.liveCodeBody;
      const airgapIdx = code.search(/\bairgap\.Enabled\s*\(\s*\)/);
      const stageIdx = code.search(/\bstageCandidateFromLiveLocked\s*\(/);
      const envIdx = code.search(/\bbuildPluginCommandEnv\s*\(/);
      const pinIdx = code.search(/\bverifyInstalledDependencyPinning\s*\(/);
      return (
        airgapIdx >= 0 &&
        stageIdx > airgapIdx &&
        envIdx > airgapIdx &&
        pinIdx > envIdx &&
        hasLiveGoIf(
          code.slice(0, envIdx),
          (c) => standaloneGoDisjunct(c, /\bairgap\.Enabled\s*\(\s*\)/),
          (b) =>
            /\bairgap\.RecordBlocked\s*\(/.test(b) &&
            /\bairgap\.ErrBlocked\b/.test(b),
        ) &&
        checkGuardedErrCall(code, /\bverifyInstalledDependencyPinning\s*\(/)
      );
    })();

    const envOk =
      Boolean(buildExtEnv) &&
      /\ballowedExtensionEnvKeys\b/.test(buildExtEnv.liveCodeBody) &&
      !/\bos\.Environ\s*\(/.test(dshEnv.masked) &&
      hasLiveRawMatch(buildExtEnv, /"npm_config_ignore_scripts"/) &&
      hasLiveRawMatch(buildExtEnv, /"DSH_TELEMETRY_DISABLED"/) &&
      hasLiveRawMatch(buildExtEnv, /"GIT_CONFIG_NOSYSTEM"/) &&
      Boolean(cmdRunner) &&
      /\bprocess\.Prepare\s*\(\s*cmd\s*\)/.test(cmdRunner.liveCodeBody) &&
      /\bredact\.Text\s*\(/.test(cmdRunner.liveCodeBody);

    const marketOk =
      Boolean(fetchMarket) &&
      hasLiveGoIf(
        fetchMarket.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /\bairgap\.Enabled\s*\(\s*\)/),
        (b) =>
          /\bairgap\.RecordBlocked\s*\(/.test(b) &&
          /\bairgap\.ErrBlocked\b/.test(b),
      ) &&
      /\bnewMarketIndexTransport\s*\(/.test(fetchMarket.liveCodeBody) &&
      Boolean(marketTransport) &&
      /\bProxy\s*:\s*nil\b/.test(marketTransport.liveCodeBody) &&
      /\bnetaddr\.DialContext\s*\(\s*netaddr\.PolicyPublicOnly\b/.test(
        marketTransport.liveCodeBody,
      ) &&
      /\bairgap\.GuardTransportInPlace\s*\(/.test(marketTransport.liveCodeBody);

    if (!scriptDisableFilesOk || !installOk || !envOk || !marketOk) {
      pushViolation(
        violations,
        "dsh-extensions-daemon-airgap-env-pinning",
        `${dshMgr.relPath} + ${dshMarket.relPath} + ${dshEnv.relPath}`,
        "dshplugins must enforce Air-Gap refusal before install/market fetch, write allowBuilds:{} and ignore-scripts=true in seed/stage profile builders, use BuildExtensionSubprocessEnv allowlist + verifyInstalledDependencyPinning, redact subprocess output, and guard market HTTP transport via netaddr.PolicyPublicOnly + airgap.GuardTransportInPlace.",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Surface 3: Curated Shared CLI Tools Isolation
// ---------------------------------------------------------------------------

function checkSurface3CliTools(repoRoot, files, violations, metrics) {
  const handlersFile = files.cliToolsHandlers;
  const installer = files.cliToolsInstaller;
  const auth = files.cliToolsAuth;
  const probe = files.cliToolsProbe;
  const bridge = files.cliToolsBridge;
  const manager = files.cliToolsManager;
  const catalog = files.cliToolsCatalog;
  const procUnix = files.cliToolsProcessUnix;
  const procWin = files.cliToolsProcessWindows;

  // Rule 13: Exhaustive fail-closed check on handlers_cli_tools_lingerx.go
  if (handlersFile) {
    const handlers = handlersFile.fns.filter(isGinAppHandler);
    metrics.cliToolsHandlers = handlers.map((h) => h.name);

    if (handlers.length < MIN_CLI_TOOLS_HANDLERS) {
      pushViolation(
        violations,
        "clitools-handlers-auth-validation-cache",
        handlersFile.relPath,
        `Expected at least ${MIN_CLI_TOOLS_HANDLERS} Gin handlers in handlers_cli_tools_lingerx.go, found ${handlers.length}.`,
      );
    }

    const reqHelper = findGoFn(handlersFile.fns, "cliToolsRequest");
    const reqHelperValid =
      Boolean(reqHelper) &&
      hasLiveRawMatch(
        reqHelper,
        /\b[A-Za-z_]\w*\.Header\s*\(\s*"Cache-Control"\s*,\s*"no-store"\s*\)/,
      ) &&
      checkGuardedOkCall(
        reqHelper.liveCodeBody,
        /\b[A-Za-z_]\w*\.spaceHuman\s*\(/,
      ) &&
      checkGuardedOkCall(
        reqHelper.liveCodeBody,
        /\b[A-Za-z_]\w*\.authorizeOwnedLocalComputer\s*\(/,
      ) &&
      checkGuardedOkCall(reqHelper.liveCodeBody, /\bcliToolsPayload\s*\(/);

    for (const handler of handlers) {
      const dispatchIdx = handler.liveCodeBody.search(
        /\bdispatchDaemonLocalAiControl\s*\(/,
      );
      const preDispatchCode =
        dispatchIdx >= 0
          ? handler.liveCodeBody.slice(0, dispatchIdx)
          : handler.liveCodeBody;

      const delegatesToValidReqHelper =
        reqHelperValid &&
        checkGuardedOkCall(
          preDispatchCode,
          /\b[A-Za-z_]\w*\.cliToolsRequest\s*\(/,
        );

      const inlineProtected =
        checkGuardedOkCall(
          preDispatchCode,
          /\b[A-Za-z_]\w*\.spaceHuman\s*\(/,
        ) &&
        checkGuardedOkCall(
          preDispatchCode,
          /\b[A-Za-z_]\w*\.authorizeOwnedLocalComputer\s*\(/,
        ) &&
        checkCacheControlCoversJsonOK(handler);

      if (!delegatesToValidReqHelper && !inlineProtected) {
        pushViolation(
          violations,
          "clitools-handlers-auth-validation-cache",
          handlersFile.relPath,
          `Handler ${handler.name} must enforce spaceHuman, authorizeOwnedLocalComputer, input validation, and Cache-Control: "no-store" before dispatchDaemonLocalAiControl.`,
        );
      }
    }

    const payloadFn = findGoFn(handlersFile.fns, "cliToolsPayload");
    const viewFn = findGoFn(handlersFile.fns, "cliToolsView");
    const payloadOk =
      Boolean(payloadFn) &&
      /\blen\s*\(\s*q\s*\)\s*>\s*1\b/.test(payloadFn.liveCodeBody) &&
      /\breq\.ToolId\.Valid\s*\(\s*\)/.test(payloadFn.liveCodeBody) &&
      /\breq\.Action\.Valid\s*\(\s*\)/.test(payloadFn.liveCodeBody) &&
      /\breq\.Installer\.Valid\s*\(\s*\)/.test(payloadFn.liveCodeBody) &&
      /\bisSafeLocalAiPathSegment\s*\(/.test(payloadFn.liveCodeBody);
    const viewOk =
      Boolean(viewFn) &&
      /\bhttpapi\.CliToolsStatus\b/.test(viewFn.liveCodeBody) &&
      /\bhttpapi\.CliToolJobStarted\b/.test(viewFn.liveCodeBody) &&
      /\bhttpapi\.CliToolJob\b/.test(viewFn.liveCodeBody);

    if (!payloadOk || !viewOk) {
      pushViolation(
        violations,
        "clitools-handlers-auth-validation-cache",
        handlersFile.relPath,
        "handlers_cli_tools_lingerx.go must validate ToolId/Action/Installer/jobId/query params in cliToolsPayload and project responses through httpapi types in cliToolsView.",
      );
    }
  }

  // Rule 14: clitools/installer.go + process_{unix,windows}.go + catalog.go
  if (installer && catalog && procUnix && procWin) {
    const mutationFn = findGoFn(installer.fns, "mutation");
    const findFn = findGoFn(installer.fns, "find");
    const runFn = findGoFn(installer.fns, "run", /\bcommand\b/);
    const writeFn = findGoFn(installer.fns, "Write", /\*lineWriter\b/);
    const flushFn = findGoFn(installer.fns, "flush", /\*lineWriter\b/);
    const blockedFn = findGoFn(installer.fns, "blocked");
    const unixRunFn = findGoFn(procUnix.fns, "runCommand");
    const winRunFn = findGoFn(procWin.fns, "runCommand");

    const mutationOk =
      Boolean(mutationFn) &&
      hasLiveRawMatch(mutationFn, /"--no-audit"/) &&
      hasLiveRawMatch(mutationFn, /"--no-fund"/) &&
      hasLiveGoIf(
        mutationFn.liveRawBody,
        (c) => standaloneGoDisjunct(c, /^!\s*r\.allowLifecycleScripts$/),
        (b) => /\bappend\s*\(\s*args\s*,\s*"--ignore-scripts"\s*\)/.test(b),
      ) &&
      hasLiveRawMatch(
        mutationFn,
        /\bappend\s*\(\s*args\s*,\s*"--ignore-scripts"\s*\)/,
      );

    const findOk =
      Boolean(findFn) &&
      hasLiveGoIf(
        findFn.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^!\s*filepath\.IsAbs\s*\(/),
        (b) => /\bcontinue\b/.test(b),
      );

    const runOk = (() => {
      if (!runFn) return false;
      const code = runFn.liveCodeBody;
      const envIdx = code.search(/\bcmd\.Env\s*=/);
      const prepareIdx = code.search(/\bprocess\.Prepare\s*\(\s*cmd\s*\)/);
      const execIdx = code.search(/\brunCommand\s*\(/);
      return (
        envIdx >= 0 &&
        prepareIdx > envIdx &&
        execIdx > prepareIdx &&
        /\bos\.LookupEnv\s*\(/.test(code) &&
        !/\bos\.Environ\s*\(/.test(code)
      );
    })();

    const lineRedactionOk =
      Boolean(writeFn) &&
      /\bw\.overflow\s*=\s*true\b/.test(writeFn.liveCodeBody) &&
      Boolean(flushFn) &&
      /\bredact\.Text\s*\(/.test(flushFn.liveCodeBody);

    const blockedOk =
      Boolean(blockedFn) &&
      hasLiveGoIf(
        blockedFn.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^!\s*airgap\.Enabled\s*\(\s*\)$/),
        (b) => /\breturn\s+false\b/.test(b),
      ) &&
      /\bRecordBlockedWithReason\s*\(/.test(blockedFn.liveCodeBody) &&
      /\bnetworkactivity\.ReasonBlockedByAirgap\b/.test(blockedFn.liveCodeBody);

    const processIsolationOk =
      Boolean(unixRunFn) &&
      /\bcmd\.SysProcAttr\.Setsid\s*=\s*true\b/.test(unixRunFn.liveCodeBody) &&
      /\bsyscall\.Kill\s*\(\s*-\s*cmd\.Process\.Pid\b/.test(
        unixRunFn.liveCodeBody,
      ) &&
      Boolean(winRunFn) &&
      /\bprocess\.Run\s*\(/.test(winRunFn.liveCodeBody);

    const lifecycleMatches =
      catalog.masked.match(/\ballowLifecycleScripts\s*:\s*true\b/g) ?? [];
    metrics.cliToolsAllowLifecycleScriptRecipes = lifecycleMatches.length;

    if (
      !mutationOk ||
      !findOk ||
      !runOk ||
      !lineRedactionOk ||
      !blockedOk ||
      !processIsolationOk ||
      lifecycleMatches.length > MAX_CLI_LIFECYCLE_SCRIPT_RECIPES
    ) {
      pushViolation(
        violations,
        "clitools-installer-env-scripts-process-redact-airgap",
        installer.relPath,
        `clitools installer must enforce --ignore-scripts (with <= ${MAX_CLI_LIFECYCLE_SCRIPT_RECIPES} audited catalog exceptions, observed ${lifecycleMatches.length}), absolute PATH lookup, allowlisted cmd.Env via os.LookupEnv, process.Prepare before runCommand, bounded lineWriter + redact.Text, airgap.Enabled() blocking, and Setsid/process.Run process-group teardown.`,
      );
    }
  }

  // Package-wide scan of clitools/*.go: ban os.Environ() and direct/indirect
  // shell command execution or shell-eval flags on exec.Command*.
  const cliToolsFiles = listNonTestGoFiles(repoRoot, SCANNED_DIRS.cliToolsDir);
  if (!cliToolsFiles || cliToolsFiles.length === 0) {
    pushViolation(
      violations,
      "clitools-no-environ-or-shell",
      SCANNED_DIRS.cliToolsDir,
      "Missing internal/linger/clitools Go package directory.",
    );
  } else {
    metrics.cliToolsPackageFiles = cliToolsFiles.length;
    const parsedCliToolsFiles = cliToolsFiles.map((entry) => {
      const raw = fs.readFileSync(entry.absPath, "utf8");
      const stripped = stripGoComments(raw);
      const masked = maskGoLiterals(raw);
      const fns = extractGoFunctions(raw);
      if (/\bos\.Environ\s*\(/.test(masked)) {
        pushViolation(
          violations,
          "clitools-no-environ-or-shell",
          entry.relPath,
          "clitools must never inherit the full host environment via os.Environ(); construct cmd.Env from an explicit allowlist.",
        );
      }
      return { relPath: entry.relPath, raw, stripped, masked, fns };
    });

    const shellFindingsByFile =
      scanCliToolsPackageForForbiddenShells(parsedCliToolsFiles);
    for (const entry of parsedCliToolsFiles) {
      const shellFindings = shellFindingsByFile.get(entry.relPath);
      if (shellFindings && shellFindings.length > 0) {
        pushViolation(
          violations,
          "clitools-no-environ-or-shell",
          entry.relPath,
          `clitools must execute resolved package-manager/tool binaries directly without invoking a shell interpreter or shell-eval flags (${shellFindings.join("; ")}).`,
        );
      }
    }
  }

  // Rule 15: clitools/manager.go closed catalog, double Air-Gap gate, log redaction
  if (manager) {
    const startFn = findGoFn(manager.fns, "Start", /\*Manager\b/);
    const installFn = findGoFn(manager.fns, "install", /\*Manager\b/);
    const appendLogFn = findGoFn(manager.fns, "appendLog", /\*runningJob\b/);

    const startOk = (() => {
      if (!startFn) return false;
      const code = startFn.liveCodeBody;
      const lookupIdx = code.search(/\blookup\s*\(\s*req\.ToolID\s*\)/);
      const blockedIdx = code.search(/\bblocked\s*\(/);
      const launchIdx = code.search(/\bgo\s+m\.execute\s*\(/);
      return (
        lookupIdx >= 0 &&
        blockedIdx > lookupIdx &&
        launchIdx > blockedIdx &&
        hasLiveGoIf(
          code.slice(0, launchIdx),
          (c) => standaloneGoDisjunct(c, /\bblocked\s*\(/),
          (b) => /\breturn\b[^;\n]*\bdenied\b/.test(b),
        )
      );
    })();

    const installOk = (() => {
      if (!installFn) return false;
      const code = installFn.liveCodeBody;
      const blockedIdx = code.search(/\bblocked\s*\(/);
      const runIdx = code.search(/\bcmd\.run\s*\(/);
      return (
        blockedIdx >= 0 &&
        runIdx > blockedIdx &&
        hasLiveGoIf(
          code.slice(0, runIdx),
          (c) => standaloneGoDisjunct(c, /\bblocked\s*\(/),
          (b) => /\breturn\b[^;\n]*\bdenied\b/.test(b),
        ) &&
        /\blineWriter\b/.test(code) &&
        /\bj\.appendLog\s*\(/.test(code)
      );
    })();

    const appendLogOk =
      Boolean(appendLogFn) &&
      /\bredact\.Text\s*\(/.test(appendLogFn.liveCodeBody) &&
      /\bmaxLines\b/.test(appendLogFn.liveCodeBody) &&
      /\bmaxBytes\b/.test(appendLogFn.liveCodeBody);

    if (!startOk || !installOk || !appendLogOk) {
      pushViolation(
        violations,
        "clitools-manager-catalog-airgap-redaction",
        manager.relPath,
        "clitools Manager must validate against closed lookup(req.ToolID), enforce blocked() before job start and again before cmd.run(), and redact/bound job log lines via redact.Text.",
      );
    }
  }

  // Rule 16: clitools/auth.go symlink-safe presence scan and Air-Gap auth probe gates
  if (auth) {
    const scanFn = findGoFn(auth.fns, "scanConfig");
    const authFn = findGoFn(auth.fns, "authenticate", /\*Manager\b/);
    const onlineFn = findGoFn(auth.fns, "online", /\*Manager\b/);

    const scanOk =
      Boolean(scanFn) &&
      hasLiveGoIf(
        scanFn.liveCodeBody,
        (c) => standaloneGoDisjunct(c, /^!\s*filepath\.IsAbs\s*\(/),
        (b) => /\breturn\s+false\b/.test(b),
      ) &&
      /\bos\.Lstat\s*\(/.test(scanFn.liveCodeBody) &&
      /!\s*info\.Mode\(\)\.IsRegular\s*\(\s*\)/.test(scanFn.liveCodeBody) &&
      /\bio\.LimitReader\s*\(/.test(scanFn.liveCodeBody);

    const authGateOk = (() => {
      if (!authFn) return false;
      const code = authFn.liveCodeBody;
      const blockedIdx = code.search(/\bblocked\s*\(/);
      const onlineIdx = code.search(/\bm\.online\s*\(/);
      return (
        blockedIdx >= 0 &&
        onlineIdx > blockedIdx &&
        hasLiveRawMatch(authFn, /"airgap_skipped"/)
      );
    })();

    const onlineGateOk = (() => {
      if (!onlineFn) return false;
      const code = onlineFn.liveCodeBody;
      const blockedIdx = code.search(/\bblocked\s*\(/);
      const probeIdx = code.search(/\bm\.probe\s*\(/);
      return (
        blockedIdx >= 0 &&
        probeIdx > blockedIdx &&
        hasLiveGoIf(
          code.slice(0, probeIdx),
          (c) => standaloneGoDisjunct(c, /\bblocked\s*\(/),
          (b) => /\breturn\b/.test(b),
        )
      );
    })();

    if (!scanOk || !authGateOk || !onlineGateOk) {
      pushViolation(
        violations,
        "clitools-auth-presence-only-and-airgap",
        auth.relPath,
        "clitools auth.go must reject non-absolute/non-regular/symlink files in scanConfig via os.Lstat + IsRegular + io.LimitReader and fail closed on blocked() before m.online()/m.probe() in Air-Gapped Mode.",
      );
    }
  }

  // Rule 17: clitools/probe.go Air-Gap cache invalidation & npmBin prefix validation
  if (probe) {
    const statusFn = findGoFn(probe.fns, "Status", /\*Manager\b/);
    const inspectFn = findGoFn(probe.fns, "inspect", /\*Manager\b/);
    const blockedReasonFn = findGoFn(
      probe.fns,
      "installBlockedReason",
      /\*Entry\b/,
    );
    const npmBinFn = findGoFn(probe.fns, "npmBin", /\*Manager\b/);

    const statusOk =
      Boolean(statusFn) &&
      /m\.cached\.AirgapEnabled\s*!=\s*airgap\.Enabled\s*\(\s*\)/.test(
        statusFn.liveCodeBody,
      ) &&
      /snapshot\.AirgapEnabled\s*==\s*airgap\.Enabled\s*\(\s*\)/.test(
        statusFn.liveCodeBody,
      );

    const inspectOk =
      Boolean(inspectFn) &&
      /\bAirgapEnabled\s*:\s*airgap\.Enabled\s*\(\s*\)/.test(
        inspectFn.liveCodeBody,
      ) &&
      /\binstallBlockedReason\s*\(\s*s\.AirgapEnabled\s*\)/.test(
        inspectFn.liveCodeBody,
      ) &&
      /\bm\.authenticate\s*\([^;\n]*s\.AirgapEnabled\s*\)/.test(
        inspectFn.liveCodeBody,
      ) &&
      /\bbridge\.Enrich\s*\([^;\n]*s\.AirgapEnabled\s*\)/.test(
        inspectFn.liveCodeBody,
      );

    const reasonOk =
      Boolean(blockedReasonFn) &&
      /\bcase\s+airgapEnabled\s*:/.test(blockedReasonFn.liveCodeBody) &&
      hasLiveRawMatch(blockedReasonFn, /"airgap"/);

    const npmBinOk =
      Boolean(npmBinFn) &&
      /!\s*filepath\.IsAbs\s*\(\s*prefix\s*\)/.test(npmBinFn.liveCodeBody) &&
      /\bstrings\.ContainsAny\s*\(\s*prefix\b/.test(npmBinFn.liveCodeBody);

    if (!statusOk || !inspectOk || !reasonOk || !npmBinOk) {
      pushViolation(
        violations,
        "clitools-probe-airgap-cache-and-npmbin",
        probe.relPath,
        "clitools probe.go must invalidate cached snapshots on airgap.Enabled() transitions, propagate AirgapEnabled to installBlockedReason/authenticate/Enrich, and validate absolute/control-free npm prefix paths.",
      );
    }
  }

  // Rule 18: clitools/allcli_bridge.go Air-Gap skip, key allowlist, and redact.Text enforcement
  if (bridge) {
    const putFn = findGoFn(bridge.fns, "put", /\*Entry\b/);
    const enrichFn = findGoFn(bridge.fns, "Enrich", /\ballCLIBridge\b/);

    const putOk =
      Boolean(putFn) &&
      /\bswitch\s+key\b/.test(putFn.liveCodeBody) &&
      /\bmetadataValue\.MatchString\s*\(\s*value\s*\)/.test(
        putFn.liveCodeBody,
      ) &&
      hasLiveRawMatch(
        putFn,
        /strings\.Contains\s*\(\s*value\s*,\s*":\/\/"\s*\)/,
      ) &&
      /\bredact\.Text\s*\(\s*value\s*\)\s*!=\s*value\b/.test(
        putFn.liveCodeBody,
      );

    const enrichOk = (() => {
      if (!enrichFn) return false;
      const code = enrichFn.liveCodeBody;
      const airgapIdx = code.search(/\bairgap\.Enabled\s*\(\s*\)/);
      const blockedIdx = code.search(/\bblocked\s*\(/);
      const probeIdx = code.search(/\bbridge\.probe\s*\(/);
      return (
        airgapIdx >= 0 &&
        blockedIdx >= 0 &&
        probeIdx > airgapIdx &&
        probeIdx > blockedIdx &&
        hasLiveGoIf(
          code.slice(0, probeIdx),
          (c) => standaloneGoDisjunct(c, /^skip$/),
          (b) => /\breturn\s+nil\b/.test(b),
        ) &&
        /\bslices\.Contains\s*\(\s*ids\s*,\s*tool\.ID\s*\)/.test(code) &&
        /\bentry\.put\s*\(/.test(code)
      );
    })();

    if (!putOk || !enrichOk) {
      pushViolation(
        violations,
        "clitools-allcli-bridge-airgap-allowlist-redact",
        bridge.relPath,
        "clitools allcli_bridge.go must allowlist metadata keys and enforce metadataValue + redact.Text(value) == value in Entry.put, and gate allCLIBridge.Enrich on offline || airgap.Enabled() and blocked() before probing.",
      );
    }
  }
}

export function checkWave6Post1846DshHubClitoolsRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const violations = [];
  const files = {};
  for (const [key, relPath] of Object.entries(TARGET_FILES)) {
    files[key] = loadGoFile(repoRoot, relPath, violations);
  }

  const metrics = {
    checkedFiles: Object.values(TARGET_FILES),
    checkedFileCount: Object.values(TARGET_FILES).length,
    netguardPackageFiles: 0,
    cliToolsPackageFiles: 0,
    dshExtensionHandlers: [],
    cliToolsHandlers: [],
    cliToolsAllowLifecycleScriptRecipes: 0,
  };

  checkSurface1NetguardAndHub(repoRoot, files, violations, metrics);
  checkSurface2DshSecurity(files, violations, metrics);
  checkSurface3CliTools(repoRoot, files, violations, metrics);

  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      ...metrics,
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

function main() {
  const args = process.argv.slice(2);
  const repoFlagIdx = args.indexOf("--repo");
  const repoRoot =
    repoFlagIdx >= 0 && args[repoFlagIdx + 1]
      ? path.resolve(args[repoFlagIdx + 1])
      : REPO_ROOT_DEFAULT;
  const result = checkWave6Post1846DshHubClitoolsRatchet(repoRoot);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
