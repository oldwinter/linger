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
const FORBIDDEN_SHELL_CMD_RE =
  /\bexec\.Command(?:Context)?\s*\([^;\n]*["`](?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash|cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe)["`]/i;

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

  // Package-wide scan of clitools/*.go: ban os.Environ() and shell command execution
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
    for (const entry of cliToolsFiles) {
      const raw = fs.readFileSync(entry.absPath, "utf8");
      const stripped = stripGoComments(raw);
      const masked = maskGoLiterals(raw);
      if (/\bos\.Environ\s*\(/.test(masked)) {
        pushViolation(
          violations,
          "clitools-no-environ-or-shell",
          entry.relPath,
          "clitools must never inherit the full host environment via os.Environ(); construct cmd.Env from an explicit allowlist.",
        );
      }
      const shellMatches = [
        ...stripped.matchAll(new RegExp(FORBIDDEN_SHELL_CMD_RE.source, "gi")),
      ];
      if (shellMatches.some((m) => masked[m.index] === stripped[m.index])) {
        pushViolation(
          violations,
          "clitools-no-environ-or-shell",
          entry.relPath,
          "clitools must execute resolved package-manager/tool binaries directly without invoking a shell interpreter.",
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
