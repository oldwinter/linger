#!/usr/bin/env node
// One-way synchronous I/O ratchet for runtime production JS/TS code.
// Freezes existing sync fs/zlib/process calls per file (monotonic downward-only)
// and strictly blocks new execFileSync/spawnSync/execSync usage in
// apps/desktop/src/main/ and apps/node-services/src/.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertWritableBaselineTarget,
  compareCodepoint,
  DEFAULT_REPO_ROOT,
  discoverCandidateFiles,
  EXEMPT_DIR_PREFIXES,
  EXEMPT_DIR_SEGMENTS,
  EXEMPT_FILE_PATTERN,
  hasGeneratedHeader,
  normalizeRepoPath,
  parseJsonStrict,
  partitionViolationsByTouched,
  resolveTouchedFiles,
  SCAN_ROOTS,
  writeBaselineAtomically,
} from "../file-size-ratchet.mjs";

export const BASELINE_VERSION = 1;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(
  SCRIPT_DIR,
  "sync-io-baseline.json",
);

export const JS_SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

export const EXTRA_EXEMPT_FILE_PATTERN =
  /(?:\.(?:test|spec|tear)\.[cm]?[jt]sx?|(?:\.test[.-]helpers?|-test-helpers?|-test-(?:support|fixtures?|data|runtime)|-fixtures?)\.[cm]?[jt]sx?|\.d\.[cm]?ts|\.min\.js)$/;

export const STRICT_PROCESS_SYNC_PREFIXES = Object.freeze([
  "apps/desktop/src/main/",
  "apps/node-services/src/",
]);

export const SYNC_IO_METHODS = Object.freeze([
  "readFileSync",
  "writeFileSync",
  "appendFileSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "fstatSync",
  "statfsSync",
  "mkdirSync",
  "rmSync",
  "rmdirSync",
  "unlinkSync",
  "renameSync",
  "copyFileSync",
  "cpSync",
  "chmodSync",
  "chownSync",
  "lchownSync",
  "fchmodSync",
  "fchownSync",
  "realpathSync",
  "existsSync",
  "accessSync",
  "openSync",
  "closeSync",
  "fsyncSync",
  "fdatasyncSync",
  "readSync",
  "writeSync",
  "truncateSync",
  "ftruncateSync",
  "symlinkSync",
  "linkSync",
  "readlinkSync",
  "mkdtempSync",
  "utimesSync",
  "futimesSync",
  "lutimesSync",
  "opendirSync",
  "gunzipSync",
  "gzipSync",
  "deflateSync",
  "deflateRawSync",
  "inflateSync",
  "inflateRawSync",
  "unzipSync",
  "brotliCompressSync",
  "brotliDecompressSync",
  "zstdCompressSync",
  "zstdDecompressSync",
  "execSync",
  "execFileSync",
  "spawnSync",
]);

export const STRICT_PROCESS_SYNC_METHODS = Object.freeze([
  "execSync",
  "execFileSync",
  "spawnSync",
]);

export const JSX_SOURCE_EXTENSIONS = new Set([".tsx", ".jsx"]);

export function isJsxFilePath(filePath) {
  return JSX_SOURCE_EXTENSIONS.has(
    path.posix.extname(normalizeRepoPath(filePath)),
  );
}

const SYNC_IO_CALL_RE = new RegExp(
  `(?<![\\w$])(?:${SYNC_IO_METHODS.join("|")})\\s*\\(`,
  "g",
);
const STRICT_PROC_CALL_RE = new RegExp(
  `(?<![\\w$])(?:${STRICT_PROCESS_SYNC_METHODS.join("|")})\\s*\\(`,
  "g",
);
const STRICT_PROC_IDENT_RE = new RegExp(
  `(?<![\\w$])(?:${STRICT_PROCESS_SYNC_METHODS.join("|")})(?![\\w$])`,
  "g",
);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const REGEX_PRE_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
  "new",
]);
const REGEX_PRE_CHARS = new Set([
  "",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);
const JSX_PRE_TOKENS = new Set([
  "",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "=>",
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
  "default",
]);

const SYNC_FAST_RE = /Sync\b/;

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

function blankPreservingNewlines(text) {
  return text.replace(/[^\r\n]/g, " ");
}

function isIdentStartCode(ch) {
  return (
    (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36
  );
}

function isIdentPartCode(ch) {
  return isIdentStartCode(ch) || (ch >= 48 && ch <= 57);
}

function isWhitespaceCode(ch) {
  return (
    ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11
  );
}

function tryScanRegexLiteral(source, start) {
  // Never misclassify adjacent JSX closing tags like `</div>`.
  if (start > 0 && source.charCodeAt(start - 1) === 60) return -1;
  let i = start + 1;
  let inClass = false;
  const len = source.length;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) return -1;
    if (ch === 92 && i + 1 < len) {
      const next = source.charCodeAt(i + 1);
      if (next === 10 || next === 13) return -1;
      i += 2;
      continue;
    }
    if (ch === 91) inClass = true;
    else if (ch === 93) inClass = false;
    else if (ch === 47 && !inClass) {
      i += 1;
      while (i < len) {
        const fc = source.charCodeAt(i);
        if ((fc >= 65 && fc <= 90) || (fc >= 97 && fc <= 122)) i += 1;
        else break;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

function isJsxTagNameChar(ch) {
  return isIdentPartCode(ch) || ch === 46 || ch === 45;
}

function looksLikeJsxOpenTag(source, ltIdx) {
  const len = source.length;
  if (ltIdx + 1 >= len) return null;
  const first = source.charCodeAt(ltIdx + 1);
  // JSX fragment `<>`
  if (first === 62) return { isFragment: true, nameEnd: ltIdx + 2 };
  if (!isIdentStartCode(first)) return null;
  let j = ltIdx + 2;
  while (j < len && isJsxTagNameChar(source.charCodeAt(j))) j += 1;
  const nameEnd = j;
  while (
    j < len &&
    (source.charCodeAt(j) === 32 || source.charCodeAt(j) === 9)
  ) {
    j += 1;
  }
  if (j >= len) return null;
  const ch = source.charCodeAt(j);
  // TS generic arrows/types: `<T,>`, `<T = U>`, `<T extends U>`
  if (ch === 44 || ch === 61) return null;
  if (
    source.startsWith("extends", j) &&
    j + 7 < len &&
    isWhitespaceCode(source.charCodeAt(j + 7))
  ) {
    return null;
  }
  if (ch === 62) {
    // Disambiguate `<T>(x: T) => ...` function types from JSX `<p>(text)</p>`.
    let k = j + 1;
    while (
      k < len &&
      (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)
    ) {
      k += 1;
    }
    if (k < len && source.charCodeAt(k) === 40) {
      const nl = source.indexOf("\n", k);
      const rest = source.slice(k, nl === -1 ? len : nl);
      if (rest.includes("=>") && !rest.includes("</")) return null;
    }
    return { isFragment: false, nameEnd };
  }
  if (
    ch === 60 ||
    ch === 10 ||
    ch === 13 ||
    ch === 123 ||
    isIdentStartCode(ch) ||
    (ch === 47 && j + 1 < len && source.charCodeAt(j + 1) === 62)
  ) {
    return { isFragment: false, nameEnd };
  }
  return null;
}

/**
 * Splits JS/TS/JSX/TSX source into same-length, newline-preserving `code`
 * (comments, string/template text, regex literals, and JSX text nodes blanked)
 * and `comments` (only comment bodies preserved). Expressions inside `${...}`
 * and JSX `{...}` stay in `code`.
 */
export function stripJsSource(source, { isJsx = false } = {}) {
  const len = source.length;
  const code = [];
  const comments = [];
  const stack = [{ mode: "js", braceDepth: 0 }];
  let prevToken = "";
  let i = 0;
  let segStart = 0;

  const flushCode = (end) => {
    if (end > segStart) {
      const chunk = source.slice(segStart, end);
      code.push(chunk);
      comments.push(blankPreservingNewlines(chunk));
    }
  };

  while (i < len) {
    const frame = stack[stack.length - 1];

    if (frame.mode === "template") {
      const staticStart = i;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === 96) {
          i += 1;
          stack.pop();
          prevToken = "`";
          break;
        }
        if (ch === 36 && source.charCodeAt(i + 1) === 123) {
          i += 2;
          stack.push({ mode: "js", braceDepth: 0 });
          prevToken = "{";
          break;
        }
        i += 1;
      }
      const blank = blankPreservingNewlines(source.slice(staticStart, i));
      code.push(blank);
      comments.push(blank);
      segStart = i;
      continue;
    }

    if (frame.mode === "jsx-text") {
      const textStart = i;
      let action = null;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 123) {
          action = "expr";
          break;
        }
        if (ch === 60) {
          const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
          if (next === 47) {
            action = "close";
            break;
          }
          const open = looksLikeJsxOpenTag(source, i);
          if (open) {
            action = open;
            break;
          }
        }
        i += 1;
      }
      if (i > textStart) {
        const blank = blankPreservingNewlines(source.slice(textStart, i));
        code.push(blank);
        comments.push(blank);
      }
      if (action === "expr") {
        code.push("{");
        comments.push(" ");
        stack.push({ mode: "js", braceDepth: 0 });
        prevToken = "{";
        i += 1;
      } else if (action === "close") {
        let end = i + 2;
        while (end < len && source.charCodeAt(end) !== 62) {
          if (source.charCodeAt(end) === 10) break;
          end += 1;
        }
        if (end < len && source.charCodeAt(end) === 62) end += 1;
        const blank = blankPreservingNewlines(source.slice(i, end));
        code.push(blank);
        comments.push(blank);
        stack.pop();
        prevToken = ">";
        i = end;
      } else if (action && action.isFragment) {
        const blank = blankPreservingNewlines(source.slice(i, action.nameEnd));
        code.push(blank);
        comments.push(blank);
        stack.push({ mode: "jsx-text" });
        i = action.nameEnd;
      } else if (action) {
        const openChunk = source.slice(i, action.nameEnd);
        code.push(openChunk);
        comments.push(blankPreservingNewlines(openChunk));
        stack.push({ mode: "jsx-tag", typeArgAngleDepth: 0 });
        prevToken = openChunk.slice(1);
        i = action.nameEnd;
      }
      segStart = i;
      continue;
    }

    const ch = source.charCodeAt(i);
    const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;

    // Line comment `//`
    if (ch === 47 && next === 47) {
      flushCode(i);
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      const slice = source.slice(i, end);
      code.push(blankPreservingNewlines(slice));
      comments.push(slice);
      i = end;
      segStart = i;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === 47 && next === 42) {
      flushCode(i);
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      const slice = source.slice(i, end);
      code.push(blankPreservingNewlines(slice));
      comments.push(slice);
      i = end;
      segStart = i;
      continue;
    }

    // Single or double quoted string literal (valid in JS and JSX tag attributes)
    if (ch === 34 || ch === 39) {
      flushCode(i);
      let end = i + 1;
      while (end < len) {
        const c = source.charCodeAt(end);
        if (c === ch) {
          end += 1;
          break;
        }
        if (c === 92 && end + 1 < len) {
          end += 2;
          continue;
        }
        if (c === 10) break;
        end += 1;
      }
      const blank = blankPreservingNewlines(source.slice(i, end));
      code.push(blank);
      comments.push(blank);
      prevToken = ch === 34 ? '"' : "'";
      i = end;
      segStart = i;
      continue;
    }

    if (frame.mode === "jsx-tag") {
      if (ch === 123) {
        flushCode(i + 1);
        stack.push({ mode: "js", braceDepth: 0 });
        prevToken = "{";
        i += 1;
        segStart = i;
        continue;
      }
      if (ch === 60) {
        frame.typeArgAngleDepth += 1;
        i += 1;
        continue;
      }
      if (ch === 61 && next === 62) {
        prevToken = "=>";
        i += 2;
        continue;
      }
      if (ch === 47 && next === 62 && frame.typeArgAngleDepth === 0) {
        flushCode(i);
        code.push("  ");
        comments.push("  ");
        stack.pop();
        prevToken = ">";
        i += 2;
        segStart = i;
        continue;
      }
      if (ch === 62) {
        if (frame.typeArgAngleDepth > 0) {
          frame.typeArgAngleDepth -= 1;
          i += 1;
          continue;
        }
        flushCode(i + 1);
        stack[stack.length - 1] = { mode: "jsx-text" };
        prevToken = ">";
        i += 1;
        segStart = i;
        continue;
      }
      if (ch === 59 && frame.typeArgAngleDepth === 0) {
        flushCode(i);
        stack.pop();
        segStart = i;
        continue;
      }
      if (isIdentStartCode(ch)) {
        let end = i + 1;
        while (end < len && isIdentPartCode(source.charCodeAt(end))) end += 1;
        prevToken = source.slice(i, end);
        i = end;
        continue;
      }
      if (!isWhitespaceCode(ch)) prevToken = source[i];
      i += 1;
      continue;
    }

    // Template literal open `` ` ``
    if (ch === 96) {
      flushCode(i);
      code.push(" ");
      comments.push(" ");
      stack.push({ mode: "template" });
      i += 1;
      segStart = i;
      continue;
    }

    // JSX opening tag or fragment from JS expression context
    if (isJsx && ch === 60 && JSX_PRE_TOKENS.has(prevToken)) {
      const open = looksLikeJsxOpenTag(source, i);
      if (open) {
        flushCode(i);
        if (open.isFragment) {
          const blank = blankPreservingNewlines(source.slice(i, open.nameEnd));
          code.push(blank);
          comments.push(blank);
          stack.push({ mode: "jsx-text" });
        } else {
          const openChunk = source.slice(i, open.nameEnd);
          code.push(openChunk);
          comments.push(blankPreservingNewlines(openChunk));
          stack.push({ mode: "jsx-tag", typeArgAngleDepth: 0 });
          prevToken = openChunk.slice(1);
        }
        i = open.nameEnd;
        segStart = i;
        continue;
      }
    }

    // Possible regex literal `/`
    if (
      ch === 47 &&
      (REGEX_PRE_CHARS.has(prevToken) ||
        REGEX_PRE_KEYWORDS.has(prevToken) ||
        prevToken === "=>")
    ) {
      const regexEnd = tryScanRegexLiteral(source, i);
      if (regexEnd !== -1) {
        flushCode(i);
        const blank = blankPreservingNewlines(source.slice(i, regexEnd));
        code.push(blank);
        comments.push(blank);
        prevToken = "/";
        i = regexEnd;
        segStart = i;
        continue;
      }
    }

    // Track braces for nested JS inside template `${...}` or JSX `{...}`
    if (stack.length > 1) {
      if (ch === 123) {
        frame.braceDepth += 1;
      } else if (ch === 125) {
        if (frame.braceDepth === 0) {
          flushCode(i);
          stack.pop();
          const parentMode = stack[stack.length - 1].mode;
          code.push(parentMode === "template" ? " " : "}");
          comments.push(" ");
          prevToken = "}";
          i += 1;
          segStart = i;
          continue;
        }
        frame.braceDepth -= 1;
      }
    }

    // Identifiers / keywords
    if (isIdentStartCode(ch)) {
      let end = i + 1;
      while (end < len && isIdentPartCode(source.charCodeAt(end))) end += 1;
      prevToken = source.slice(i, end);
      i = end;
      continue;
    }

    // Arrow `=>`
    if (ch === 61 && next === 62) {
      prevToken = "=>";
      i += 2;
      continue;
    }

    if (!isWhitespaceCode(ch)) prevToken = source[i];
    i += 1;
  }

  flushCode(len);
  return { code: code.join(""), comments: comments.join("") };
}

/**
 * Splits Go source into same-length, newline-preserving `code` (comments and
 * raw/interpreted/rune literals blanked) and `comments` (only comment bodies).
 */
export function stripGoSource(source) {
  const len = source.length;
  const code = [];
  const comments = [];
  let i = 0;
  let segStart = 0;

  const flushCode = (end) => {
    if (end > segStart) {
      const chunk = source.slice(segStart, end);
      code.push(chunk);
      comments.push(blankPreservingNewlines(chunk));
    }
  };

  while (i < len) {
    const ch = source.charCodeAt(i);
    const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
    if (ch === 47 && next === 47) {
      flushCode(i);
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      const slice = source.slice(i, end);
      code.push(blankPreservingNewlines(slice));
      comments.push(slice);
      i = end;
      segStart = i;
      continue;
    }
    if (ch === 47 && next === 42) {
      flushCode(i);
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      const slice = source.slice(i, end);
      code.push(blankPreservingNewlines(slice));
      comments.push(slice);
      i = end;
      segStart = i;
      continue;
    }
    if (ch === 96) {
      flushCode(i);
      const close = source.indexOf("`", i + 1);
      const end = close === -1 ? len : close + 1;
      const blank = blankPreservingNewlines(source.slice(i, end));
      code.push(blank);
      comments.push(blank);
      i = end;
      segStart = i;
      continue;
    }
    if (ch === 34 || ch === 39) {
      flushCode(i);
      let end = i + 1;
      while (end < len) {
        const c = source.charCodeAt(end);
        if (c === ch) {
          end += 1;
          break;
        }
        if (c === 92 && end + 1 < len) {
          end += 2;
          continue;
        }
        if (c === 10) break;
        end += 1;
      }
      const blank = blankPreservingNewlines(source.slice(i, end));
      code.push(blank);
      comments.push(blank);
      i = end;
      segStart = i;
      continue;
    }
    i += 1;
  }

  flushCode(len);
  return { code: code.join(""), comments: comments.join("") };
}

export function isRuntimeSyncIoPath(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.length < 4 || !SCAN_ROOTS.includes(parts[0]) || parts[2] !== "src")
    return false;
  if (!JS_SOURCE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return (
    !EXEMPT_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(rel) &&
    !EXTRA_EXEMPT_FILE_PATTERN.test(rel)
  );
}

export function isStrictProcessSyncPath(filePath) {
  const rel = normalizeRepoPath(filePath);
  return STRICT_PROCESS_SYNC_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function stripImportStatements(code) {
  // Blank multi-line and single-line static ES import statements (CRLF-safe; never `import(` or `import.meta`).
  return code.replace(
    /(?:^|\r?\n)[ \t]*import(?=[ \t]+(?:[{*A-Za-z_$]|;|\r?\n))[\s\S]*?(?:from[ \t]*(?:;|\r?\n)|;)/g,
    (match) => blankPreservingNewlines(match),
  );
}

export function countSyncIoInSource(source, relPath) {
  if (!SYNC_FAST_RE.test(source)) {
    return { total: 0, processSync: 0 };
  }
  const { code } = stripJsSource(source, { isJsx: isJsxFilePath(relPath) });
  let total = 0;
  for (const match of code.matchAll(SYNC_IO_CALL_RE)) {
    const before = code.slice(Math.max(0, match.index - 24), match.index);
    if (/\bfunction\s+$/.test(before)) continue;
    total += 1;
  }

  let processSync = 0;
  if (isStrictProcessSyncPath(relPath)) {
    const withoutImports = stripImportStatements(code);
    const seenOffsets = new Set();
    for (const match of withoutImports.matchAll(STRICT_PROC_CALL_RE)) {
      const before = withoutImports.slice(
        Math.max(0, match.index - 24),
        match.index,
      );
      if (/\bfunction\s+$/.test(before)) continue;
      seenOffsets.add(match.index);
      processSync += 1;
    }
    // Also catch uninvoked runtime references, namespace access (`cp.spawnSync`),
    // and destructuring aliases (`const { spawnSync: run } = cp`), while
    // ignoring `typeof spawnSync` and interface/type property signatures.
    for (const match of withoutImports.matchAll(STRICT_PROC_IDENT_RE)) {
      if (seenOffsets.has(match.index)) continue;
      const before = withoutImports.slice(
        Math.max(0, match.index - 24),
        match.index,
      );
      if (
        /\b(?:typeof\s+(?:[\w$]+\.)*|(?:type|interface|function|readonly)\s+)$/.test(
          before,
        )
      ) {
        continue;
      }
      const after = withoutImports.slice(
        match.index + match[0].length,
        match.index + match[0].length + 24,
      );
      if (/^\s*\??\s*:\s*(?:typeof\b|\()/.test(after)) continue;
      processSync += 1;
    }
  }

  return { total, processSync };
}

function validatePathMap(rawMap, label) {
  if (!isObj(rawMap)) throw new Error(`Baseline ${label} must be an object`);
  const clean = Object.create(null);
  let prevKey = null;
  for (const [key, count] of Object.entries(rawMap)) {
    const parts = typeof key === "string" ? key.split("/") : [];
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key !== key.trim() ||
      key.includes("\\") ||
      key.includes("\0") ||
      key.startsWith("/") ||
      /^[A-Za-z]:/.test(key) ||
      parts.length < 4 ||
      !SCAN_ROOTS.includes(parts[0]) ||
      parts.some(
        (s) => s === "" || s === "." || s === ".." || RESERVED_KEYS.has(s),
      )
    ) {
      throw new Error(`Invalid baseline path key in ${label}: ${key}`);
    }
    if (prevKey !== null && compareCodepoint(prevKey, key) >= 0) {
      throw new Error(
        `Baseline ${label} keys must be strictly sorted and unique: "${prevKey}" before "${key}"`,
      );
    }
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new Error(
        `Baseline count for "${key}" in ${label} must be an integer >= 1 (got ${String(count)})`,
      );
    }
    prevKey = key;
    clean[key] = count;
  }
  return clean;
}

export function validateBaseline(raw) {
  if (!isObj(raw)) throw new Error("Baseline must be a JSON object");
  if (raw.version !== BASELINE_VERSION) {
    throw new Error(`Unsupported baseline version: ${String(raw.version)}`);
  }
  const files = validatePathMap(raw.files, "files");
  const strictProcessSyncFiles = validatePathMap(
    raw.strictProcessSyncFiles ?? {},
    "strictProcessSyncFiles",
  );
  for (const key of Object.keys(strictProcessSyncFiles)) {
    if (!isStrictProcessSyncPath(key)) {
      throw new Error(
        `strictProcessSyncFiles key "${key}" must reside under ${STRICT_PROCESS_SYNC_PREFIXES.join(" or ")}`,
      );
    }
  }
  return { version: BASELINE_VERSION, files, strictProcessSyncFiles };
}

export const formatBaselineJson = (baseline) =>
  `${JSON.stringify(validateBaseline(baseline), null, 2)}\n`;

export const loadBaseline = (baselinePath = DEFAULT_BASELINE_PATH) =>
  validateBaseline(parseJsonStrict(fs.readFileSync(baselinePath, "utf8")));

export function scanSyncIo(rootDir, opts = {}) {
  const counts = new Map();
  const processSyncCounts = new Map();
  let scannedCount = 0;

  if (opts.snapshot) {
    for (const [relPath, entry] of opts.snapshot.files) {
      if (!isRuntimeSyncIoPath(relPath)) continue;
      scannedCount += 1;
      const { total, processSync } = countSyncIoInSource(
        entry.content,
        relPath,
      );
      if (total > 0) counts.set(relPath, total);
      if (processSync > 0) processSyncCounts.set(relPath, processSync);
    }
    return { counts, processSyncCounts, scannedCount };
  }

  const candidates = discoverCandidateFiles(rootDir, opts);
  for (const relPath of candidates) {
    if (!isRuntimeSyncIoPath(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    let st;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const content = fs.readFileSync(absPath, "utf8");
    if (hasGeneratedHeader(content)) continue;
    scannedCount += 1;
    const { total, processSync } = countSyncIoInSource(content, relPath);
    if (total > 0) counts.set(relPath, total);
    if (processSync > 0) processSyncCounts.set(relPath, processSync);
  }
  return { counts, processSyncCounts, scannedCount };
}

export function evaluateSyncIoRatchet(scan, rawBaseline, opts = {}) {
  const baseline = validateBaseline(rawBaseline);
  const rawViolations = [];
  const ratchetDownCandidates = [];
  const staleBaselineEntries = [];

  const allSyncKeys = new Set([
    ...scan.counts.keys(),
    ...Object.keys(baseline.files),
  ]);
  for (const relPath of [...allSyncKeys].sort(compareCodepoint)) {
    const current = scan.counts.get(relPath) ?? 0;
    const allowed = baseline.files[relPath] ?? 0;
    if (current > allowed) {
      rawViolations.push({
        path: relPath,
        kind:
          allowed === 0 ? "new_sync_io_file" : "sync_io_count_exceeds_baseline",
        current,
        allowed,
        overage: current - allowed,
      });
    } else if (allowed > 0 && current === 0) {
      staleBaselineEntries.push({ path: relPath, baseline: allowed });
    } else if (allowed > 0 && current < allowed) {
      ratchetDownCandidates.push({
        path: relPath,
        baseline: allowed,
        current,
      });
    }
  }

  const allProcKeys = new Set([
    ...scan.processSyncCounts.keys(),
    ...Object.keys(baseline.strictProcessSyncFiles),
  ]);
  for (const relPath of [...allProcKeys].sort(compareCodepoint)) {
    const current = scan.processSyncCounts.get(relPath) ?? 0;
    const allowed = baseline.strictProcessSyncFiles[relPath] ?? 0;
    if (current > allowed) {
      rawViolations.push({
        path: relPath,
        kind: "forbidden_process_sync_io",
        current,
        allowed,
        overage: current - allowed,
      });
    }
  }

  const { blocking, warnings, scopeMode } = partitionViolationsByTouched(
    rawViolations,
    opts.touchedFiles ?? null,
  );
  const totalCalls = [...scan.counts.values()].reduce((a, b) => a + b, 0);
  return {
    ok: blocking.length === 0,
    scopeMode,
    scannedCount: scan.scannedCount,
    totalCalls,
    baselineFileCount: Object.keys(baseline.files).length,
    strictProcessSyncFileCount: Object.keys(baseline.strictProcessSyncFiles)
      .length,
    violations: blocking,
    warnings,
    ratchetDownCandidates,
    staleBaselineEntries,
  };
}

export function checkSyncIoRatchet(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const baseline = loadBaseline(opts.baselinePath ?? DEFAULT_BASELINE_PATH);
  const strictAll = Boolean(opts.strictAll);
  let touchedInfo = null;
  let touchedFiles = opts.touchedFiles;
  if (touchedFiles === undefined && opts.base) {
    touchedInfo = resolveTouchedFiles(rootDir, opts.base, {
      head: opts.head ?? null,
      gitExec: opts.gitExec ?? null,
    });
    touchedFiles = strictAll ? null : touchedInfo.touchedFiles;
  } else if (strictAll || touchedFiles === undefined) {
    touchedFiles = null;
  }
  const scan = scanSyncIo(rootDir, opts);
  if (scan.scannedCount === 0 && Object.keys(baseline.files).length > 0) {
    throw new Error(
      `sync-io-ratchet scanned 0 runtime files under ${rootDir} while baseline is non-empty`,
    );
  }
  return {
    ...evaluateSyncIoRatchet(scan, baseline, { touchedFiles }),
    base: opts.base ?? null,
    mergeBase: opts.mergeBase ?? touchedInfo?.mergeBase ?? null,
    strictAll,
  };
}

function updateMapMonotonic(currentMap, prevObj, allowIncrease, blockedKind) {
  const next = Object.create(null);
  const lowered = [];
  const removed = [];
  const added = [];
  const increased = [];
  const blockedIncreases = [];
  const keys = new Set([...currentMap.keys(), ...Object.keys(prevObj)]);
  for (const key of [...keys].sort(compareCodepoint)) {
    const current = currentMap.get(key) ?? 0;
    const previous = prevObj[key] ?? 0;
    if (current === 0) {
      if (previous > 0) removed.push({ path: key, previous, current: 0 });
      continue;
    }
    if (previous === 0) {
      if (!allowIncrease) {
        blockedIncreases.push({
          path: key,
          kind: blockedKind,
          previous: 0,
          current,
        });
      }
      added.push({ path: key, previous: 0, current });
      next[key] = current;
    } else if (current > previous) {
      if (!allowIncrease) {
        blockedIncreases.push({
          path: key,
          kind: blockedKind,
          previous,
          current,
        });
      }
      increased.push({ path: key, previous, current });
      next[key] = current;
    } else {
      if (current < previous) lowered.push({ path: key, previous, current });
      next[key] = current;
    }
  }
  return { next, lowered, removed, added, increased, blockedIncreases };
}

export function updateSyncIoBaseline(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const prune = Boolean(opts.prune);
  const allowIncrease = Boolean(opts.allowIncrease);
  if (prune && allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  assertWritableBaselineTarget(baselinePath);
  const existing = fs.existsSync(baselinePath)
    ? loadBaseline(baselinePath)
    : {
        version: BASELINE_VERSION,
        files: Object.create(null),
        strictProcessSyncFiles: Object.create(null),
      };
  const scan = scanSyncIo(rootDir, opts);
  if (scan.scannedCount === 0 && Object.keys(existing.files).length > 0) {
    throw new Error(
      `sync-io-ratchet scanned 0 runtime files under ${rootDir} while baseline is non-empty`,
    );
  }
  const filesUpdate = updateMapMonotonic(
    scan.counts,
    existing.files,
    allowIncrease,
    "sync_io_increase",
  );
  const procUpdate = updateMapMonotonic(
    scan.processSyncCounts,
    existing.strictProcessSyncFiles,
    allowIncrease,
    "forbidden_process_sync_io",
  );
  const blockedIncreases = [
    ...filesUpdate.blockedIncreases,
    ...procUpdate.blockedIncreases,
  ];
  const ok = blockedIncreases.length === 0;
  const baseline = {
    version: BASELINE_VERSION,
    files: filesUpdate.next,
    strictProcessSyncFiles: procUpdate.next,
  };
  if (ok) {
    writeBaselineAtomically(baselinePath, formatBaselineJson(baseline));
  }
  return {
    ok,
    written: ok,
    scannedCount: scan.scannedCount,
    baselineFileCount: Object.keys(baseline.files).length,
    strictProcessSyncFileCount: Object.keys(baseline.strictProcessSyncFiles)
      .length,
    lowered: [...filesUpdate.lowered, ...procUpdate.lowered],
    removed: [...filesUpdate.removed, ...procUpdate.removed],
    added: [...filesUpdate.added, ...procUpdate.added],
    increased: [...filesUpdate.increased, ...procUpdate.increased],
    blockedIncreases,
    baseline,
  };
}

export function pruneSyncIoBaseline(opts = {}) {
  if (opts.allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  return updateSyncIoBaseline({ ...opts, allowIncrease: false, prune: true });
}

function formatSyncIoViolationDetail(v) {
  return v.kind === "forbidden_process_sync_io"
    ? `${v.path}: ${v.current} execFileSync/spawnSync/execSync usage(s) exceeds frozen cap ${v.allowed} (+${v.overage}). Use async execFile/spawn in desktop main and node-services.`
    : `${v.path}: ${v.current} sync I/O call(s) exceeds frozen cap ${v.allowed} (+${v.overage}). Use async node:fs/promises or async child_process APIs.`;
}

export function formatCheckReport(result) {
  const warnings = result.warnings ?? [];
  const warnRows = warnings.map(
    (w) =>
      `  [WARN] ${formatSyncIoViolationDetail(w)} (untouched baseline drift; non-blocking in --base PR mode)`,
  );
  if (result.ok) {
    if (warnRows.length === 0) {
      return `sync-io-ratchet: PASS (${result.scannedCount} runtime files scanned, ${result.baselineFileCount} frozen files / ${result.totalCalls} sync calls, 0 violations)\n`;
    }
    return `sync-io-ratchet: PASS with ${warnRows.length} warning(s) (${result.scannedCount} runtime files scanned, ${result.baselineFileCount} frozen files / ${result.totalCalls} sync calls, 0 blocking violations, ${warnRows.length} untouched baseline drift)\n${warnRows.join("\n")}\n`;
  }
  const rows = result.violations.map(
    (v) => `  - ${formatSyncIoViolationDetail(v)}`,
  );
  const warnBlock =
    warnRows.length > 0
      ? `\nNon-blocking warnings (${warnRows.length} untouched baseline drift):\n${warnRows.join("\n")}`
      : "";
  return `sync-io-ratchet: FAIL (${result.violations.length} violation(s) across ${result.scannedCount} runtime files)\n${rows.join("\n")}${warnBlock}\n`;
}

export function formatUpdateReport(result, mode = "prune") {
  const label = mode === "prune" ? "PRUNED" : "UPDATED";
  if (result.ok) {
    return `sync-io-ratchet: ${label} baseline (${result.baselineFileCount} files, ${result.strictProcessSyncFileCount} strict process-sync files; lowered=${result.lowered.length}, removed=${result.removed.length}, added=${result.added.length}, increased=${result.increased.length})\n`;
  }
  const rows = result.blockedIncreases.map(
    (x) => `  - ${x.path} [${x.kind}]: ${x.previous} -> ${x.current}`,
  );
  return `sync-io-ratchet: REFUSED --${mode} (${result.blockedIncreases.length} increase(s) blocked)\n${rows.join("\n")}\n`;
}

const CLI_USAGE =
  "Usage: node scripts/ratchets/sync-io-ratchet.mjs [--check [--base <ref> [--head <ref>]] [--strict-all] | --prune | --update [--allow-increase]] [--root <dir>] [--baseline <path>] [--json]\n";

export function parseCliArgs(argv) {
  const opts = {
    mode: "check",
    allowIncrease: false,
    strictAll: false,
    base: null,
    head: null,
    json: false,
    help: false,
    rootDir: DEFAULT_REPO_ROOT,
    baselinePath: DEFAULT_BASELINE_PATH,
  };
  let seenMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = i + 1 < argv.length ? argv[i + 1] : "";
      if (!value || value.startsWith("-")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--check" || arg === "--prune" || arg === "--update") {
      const mode = arg.slice(2);
      if (seenMode !== null && seenMode !== mode) {
        throw new Error(`Cannot combine --${seenMode} and --${mode}`);
      }
      seenMode = mode;
      opts.mode = mode;
    } else if (arg === "--allow-increase") opts.allowIncrease = true;
    else if (arg === "--strict-all") opts.strictAll = true;
    else if (arg === "--base") opts.base = next();
    else if (arg === "--head") opts.head = next();
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--baseline") opts.baselinePath = path.resolve(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.allowIncrease && opts.mode !== "update") {
    throw new Error(
      opts.mode === "prune"
        ? "--allow-increase cannot be used with --prune"
        : "--allow-increase requires --update",
    );
  }
  if (opts.head && !opts.base) {
    throw new Error("--head requires --base");
  }
  if (opts.base && opts.mode !== "check") {
    throw new Error("--base requires --check");
  }
  if (opts.strictAll && opts.mode !== "check") {
    throw new Error("--strict-all requires --check");
  }
  return opts;
}

export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let stage = "parse";
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) return (io.stdout.write(CLI_USAGE), 0);
    stage = "run";
    const result =
      opts.mode === "prune"
        ? pruneSyncIoBaseline(opts)
        : opts.mode === "update"
          ? updateSyncIoBaseline(opts)
          : checkSyncIoRatchet(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : opts.mode === "check"
        ? formatCheckReport(result)
        : formatUpdateReport(result, opts.mode);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`sync-io-ratchet: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
