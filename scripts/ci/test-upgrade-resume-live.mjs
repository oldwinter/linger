#!/usr/bin/env node
/**
 * Layer B: Local Real-Binary Cross-Version Upgrade & Session Resume Smoke Runner.
 *
 * Exercises locally installed real `agy` (Antigravity) and `codex` (Codex) CLI
 * binaries through the real compiled `linger-computer-daemon`, real compiled
 * `teamhub` server + isolated ephemeral PostgreSQL database, and real
 * `node-services` Agent Manager stack (`RunnerGateway` + `ContextExecutor` +
 * `RunLoop` + `RoomReplyGuard` + `teamhub` CLI), proving:
 *   Phase 1 (pre-v0.12.0 baseline, empty `instance_id`) ->
 *   Real TeamHub + Node Services + Daemon restart ->
 *   Phase 2 (v0.12.x upgrade with `assistant_workspaces_instance_id`) ->
 *   original session resumed with deterministic workspace & memory token
 *   verification, 0 `CONTEXT_VIEW_FAILED` / `context_conflict`, and
 *   0 `reply_undelivered` / `execution_failed`.
 *
 * Isolation guarantee:
 *   All writable state, SQLite stores, PostgreSQL clusters, workspaces,
 *   visible folders, and daemon configs are strictly confined inside a fresh
 *   temporary directory under `os.tmpdir()`, and all HTTP/WebSocket listeners
 *   bind `127.0.0.1:0`. Live user directories (`~/.lingerx`, `~/.linger`,
 *   `~/Library/Application Support/LingerX`, and XDG linger directories) are
 *   never touched, and `--report` paths inside live user directories are
 *   hard-rejected before any directory creation or file write.
 *
 * Usage:
 *   node scripts/ci/test-upgrade-resume-live.mjs [options]
 *
 * Options:
 *   --dry-run             Probe local binaries/auth and emit sanitized report without live turns
 *   --runtimes <csv>      Subset of runtimes to run: antigravity,codex (default: antigravity,codex)
 *   --require-all         Fail if any requested runtime binary or auth source is unavailable
 *   --daemon-bin <path>   Reuse a prebuilt linger-computer-daemon binary
 *   --cli-dir <path>      Reuse a prebuilt teamhub-cli directory
 *   --teamhub-bin <path>  Reuse a prebuilt teamhub binary
 *   --migrate-bin <path>  Reuse a prebuilt teamhub migrate binary
 *   --account-bin <path>  Reuse a prebuilt teamhub account binary
 *   --agy-bin <path>      Explicit path to real `agy` executable
 *   --codex-bin <path>    Explicit path to real `codex` executable
 *   --report <path>       Write the structured sanitized JSON report to this file
 *   --timeout-ms <ms>     Per-turn timeout in milliseconds (default: 120000)
 *   --help                Print usage and exit
 */

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
export const liveTempPrefix = (platform = process.platform) =>
  platform === "win32" ? "linger-upgrade-resume-live-" : "lx-";
const SUPPORTED_RUNTIMES = new Set(["antigravity", "codex"]);

export function parseLiveSmokeArgs(argv) {
  const options = {
    dryRun: false,
    requireAll: false,
    runtimes: ["antigravity", "codex"],
    daemonBin: "",
    cliDir: "",
    teamhubBin: "",
    migrateBin: "",
    accountBin: "",
    agyBin: "",
    codexBin: "",
    reportPath: "",
    timeoutMs: 120_000,
    help: false,
  };

  const nextValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--require-all") {
      options.requireAll = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--runtimes") {
      const raw = nextValue(i, "--runtimes");
      i += 1;
      const list = raw
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
      if (list.length === 0) {
        throw new Error("--runtimes must specify at least one runtime");
      }
      for (const rt of list) {
        if (!SUPPORTED_RUNTIMES.has(rt)) {
          throw new Error(
            `Unsupported runtime "${rt}"; expected antigravity or codex`,
          );
        }
      }
      options.runtimes = [...new Set(list)];
    } else if (arg === "--daemon-bin") {
      options.daemonBin = nextValue(i, "--daemon-bin");
      i += 1;
    } else if (arg === "--cli-dir") {
      options.cliDir = nextValue(i, "--cli-dir");
      i += 1;
    } else if (arg === "--teamhub-bin") {
      options.teamhubBin = nextValue(i, "--teamhub-bin");
      i += 1;
    } else if (arg === "--migrate-bin") {
      options.migrateBin = nextValue(i, "--migrate-bin");
      i += 1;
    } else if (arg === "--account-bin") {
      options.accountBin = nextValue(i, "--account-bin");
      i += 1;
    } else if (arg === "--agy-bin") {
      options.agyBin = nextValue(i, "--agy-bin");
      i += 1;
    } else if (arg === "--codex-bin") {
      options.codexBin = nextValue(i, "--codex-bin");
      i += 1;
    } else if (arg === "--report") {
      options.reportPath = nextValue(i, "--report");
      i += 1;
    } else if (arg === "--timeout-ms") {
      const parsed = Number(nextValue(i, "--timeout-ms"));
      i += 1;
      if (!Number.isSafeInteger(parsed) || parsed < 5_000 || parsed > 600_000) {
        throw new Error(
          "--timeout-ms must be an integer between 5000 and 600000",
        );
      }
      options.timeoutMs = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  if (existsSync(cursor)) {
    try {
      base = realpathSync(cursor);
    } catch {
      base = cursor;
    }
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

function isSameOrDescendant(candidate, parent) {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

export function forbiddenLiveUserDirectories(
  homeDir = os.homedir(),
  env = process.env,
) {
  const homeRoots = [
    ...new Set([path.resolve(homeDir), canonicalizePath(homeDir)]),
  ];
  const entries = [];
  for (const root of homeRoots) {
    entries.push(
      path.join(root, ".lingerx"),
      path.join(root, ".linger"),
      path.join(root, "Library", "Application Support", "LingerX"),
      path.join(root, "Library", "Application Support", "Linger"),
      path.join(root, ".config", "linger"),
      path.join(root, ".config", "lingerx"),
      path.join(root, ".local", "share", "linger"),
      path.join(root, ".local", "share", "lingerx"),
      path.join(root, ".cache", "linger"),
      path.join(root, ".cache", "lingerx"),
    );
  }
  for (const key of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ]) {
    const raw = (env?.[key] ?? "").trim();
    if (!raw) continue;
    for (const xdgRoot of [path.resolve(raw), canonicalizePath(raw)]) {
      entries.push(path.join(xdgRoot, "linger"), path.join(xdgRoot, "lingerx"));
    }
  }
  const expanded = new Set();
  for (const item of entries) {
    expanded.add(path.resolve(item));
    expanded.add(canonicalizePath(item));
  }
  return [...expanded];
}

export function assertSafeReportPath(
  reportPath,
  homeDir = os.homedir(),
  env = process.env,
) {
  if (!reportPath) return;
  const rawResolved = path.resolve(reportPath);
  const canonicalResolved = canonicalizePath(reportPath);
  const forbiddenDirs = forbiddenLiveUserDirectories(homeDir, env);
  for (const forbidden of forbiddenDirs) {
    if (
      isSameOrDescendant(rawResolved, forbidden) ||
      isSameOrDescendant(canonicalResolved, forbidden)
    ) {
      throw new Error(
        `Isolation violation: refusing to write --report inside live user directory ${forbidden}`,
      );
    }
  }
}

export function assertIsolatedPath(
  targetPath,
  isolatedRoot,
  homeDir = os.homedir(),
  env = process.env,
) {
  const resolvedRoot = canonicalizePath(isolatedRoot);
  const resolvedTarget = canonicalizePath(targetPath);

  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Isolation violation: path ${resolvedTarget} escapes isolated root ${resolvedRoot}`,
    );
  }
  for (const forbidden of forbiddenLiveUserDirectories(homeDir, env)) {
    if (isSameOrDescendant(resolvedTarget, forbidden)) {
      throw new Error(
        `Isolation violation: refusing to touch live user directory ${forbidden}`,
      );
    }
  }
}

function collectPathAliases(rawPath) {
  if (!rawPath) return [];
  const aliases = new Set([rawPath]);
  const resolved = path.resolve(rawPath);
  aliases.add(resolved);
  aliases.add(canonicalizePath(rawPath));
  for (const item of [...aliases]) {
    if (item.startsWith("/private/var/")) {
      aliases.add(item.slice("/private".length));
    } else if (item.startsWith("/var/")) {
      aliases.add(`/private${item}`);
    } else if (item.startsWith("/private/tmp/")) {
      aliases.add(item.slice("/private".length));
    } else if (item.startsWith("/tmp/")) {
      aliases.add(`/private${item}`);
    }
  }
  return [...aliases]
    .filter((entry) => entry && entry !== "/" && entry.length > 1)
    .sort((a, b) => b.length - a.length);
}

const SENSITIVE_FIELD_NAMES_PATTERN =
  "refresh_?token|access_?token|id_?token|session_?token|oauth_?token|auth_?token|gateway_?token|runner_?token|bearer_?token|csrf_?token|token|password|passwd|passphrase|secret|client_?secret|api_?secret|signing_?secret|api_?key|apikey|private_?key|access_?key|secret_?key|authorization|set-?cookie|cookie";

// Unified sensitive key pattern covering both base secret names AND prefixed
// env/config keys (OPENAI_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY,
// LINGER_*_TOKEN/KEY/SECRET/PASSWORD, *_API_KEY, *_TOKEN, *_SECRET, *_PASSWORD,
// camelCase equivalents), while never matching safe telemetry keys (*_verified, *_present).
const SENSITIVE_JSON_KEY_PATTERN = `(?:${SENSITIVE_FIELD_NAMES_PATTERN}|[A-Za-z0-9_-]*(?:[_-](?:api_?key|apikey|access_?token|refresh_?token|id_?token|auth_?token|session_?token|oauth_?token|bearer_?token|gateway_?token|runner_?token|token|secret|password|passwd|passphrase|private_?key|access_?key|secret_?key)|ApiKey|AccessToken|RefreshToken|IdToken|AuthToken|SessionToken|ClientSecret|PrivateKey|SecretKey|Password|Passwd))`;

const ENV_SECRET_ASSIGNMENT_NAME_PATTERN =
  "(?:OPENAI_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY|LINGER_[A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)|[A-Z][A-Z0-9_]*(?:_API_KEY|_APIKEY|_ACCESS_TOKEN|_REFRESH_TOKEN|_ID_TOKEN|_AUTH_TOKEN|_SESSION_TOKEN|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY))";

const SAFE_TELEMETRY_KEY_SUFFIX_RE =
  /(?:_verified|_count|_present|_preserved|_received|_ok|_status|_ms|_found)$/i;

const SENSITIVE_OBJECT_KEY_RE = new RegExp(
  `(?:^|[^a-z0-9])(?:${SENSITIVE_FIELD_NAMES_PATTERN}|credentials?)(?:$|[^a-z0-9])`,
  "i",
);

export function isSensitiveObjectKey(rawKey) {
  const normalized = String(rawKey ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  if (SAFE_TELEMETRY_KEY_SUFFIX_RE.test(normalized)) {
    return false;
  }
  return SENSITIVE_OBJECT_KEY_RE.test(normalized);
}

const ESCAPED_JSON_SECRET_RE = new RegExp(
  `(\\\\+"(?:${SENSITIVE_JSON_KEY_PATTERN})\\\\+"\\s*:\\s*\\\\+")(?!<redacted)(?:[^"\\\\]|\\\\(?!"))*(\\\\+")`,
  "gi",
);
const DOUBLE_QUOTED_JSON_SECRET_RE = new RegExp(
  `("(?:${SENSITIVE_JSON_KEY_PATTERN})"\\s*:\\s*")(?!<redacted)(?:\\\\.|[^"\\\\])*(")`,
  "gi",
);
const SINGLE_QUOTED_JSON_SECRET_RE = new RegExp(
  `('(?:${SENSITIVE_JSON_KEY_PATTERN})'\\s*:\\s*')(?!<redacted)(?:\\\\.|[^'\\\\])*(')`,
  "gi",
);
const UNQUOTED_JSON_VALUE_SECRET_RE = new RegExp(
  `((?:\\\\*["'])(?:${SENSITIVE_JSON_KEY_PATTERN})(?:\\\\*["'])\\s*:\\s*)(?!\\\\*["']|<redacted|null\\b|true\\b|false\\b)([^\\s,}\\]]+)`,
  "gi",
);
const ESCAPED_QUOTED_ENV_SECRET_ASSIGNMENT_RE = new RegExp(
  `(\\b${ENV_SECRET_ASSIGNMENT_NAME_PATTERN}\\s*=\\s*)(\\\\+")(?!<redacted)(?:[^"\\\\]|\\\\(?!"))*\\2`,
  "g",
);
const QUOTED_ENV_SECRET_ASSIGNMENT_RE = new RegExp(
  `(\\b${ENV_SECRET_ASSIGNMENT_NAME_PATTERN}\\s*=\\s*)(["'])(?!<redacted)(?:\\\\.|[^"'\\\\])*\\2`,
  "g",
);
const UNQUOTED_ENV_SECRET_ASSIGNMENT_RE = new RegExp(
  `(\\b${ENV_SECRET_ASSIGNMENT_NAME_PATTERN}\\s*=\\s*)(?!\\\\*["']|<redacted)([^\\s"',;}\\])\`\\\\]+)`,
  "g",
);
const ESCAPED_QUOTED_KV_SECRET_RE = new RegExp(
  `(\\b(?:${SENSITIVE_JSON_KEY_PATTERN})\\b\\s*[:=]\\s*)(\\\\+")(?!<redacted)(?:[^"\\\\]|\\\\(?!"))*\\2`,
  "gi",
);
const QUOTED_KV_SECRET_RE = new RegExp(
  `(\\b(?:${SENSITIVE_JSON_KEY_PATTERN})\\b\\s*[:=]\\s*)(["'])(?!<redacted)(?:\\\\.|[^"'\\\\])*\\2`,
  "gi",
);
const GENERIC_KV_SECRET_RE = new RegExp(
  `(\\b(?:${SENSITIVE_JSON_KEY_PATTERN})\\b\\s*[:=]\\s*)(?!\\\\*["']|<redacted)([^\\s"',;}\\])\`\\\\]+)`,
  "gi",
);

export function sanitizeText(value, homeDir = os.homedir(), tmpRoot = "") {
  let out = String(value ?? "");
  for (const alias of collectPathAliases(tmpRoot)) {
    out = out.split(alias).join("<isolated-tmp>");
  }
  for (const alias of collectPathAliases(homeDir)) {
    out = out.split(alias).join("<user-home>");
  }
  // Redact residual macOS per-user /private/var/folders or /var/folders temp paths.
  out = out.replace(
    /(?:\/private)?\/var\/folders\/[^\s"'<>)\]]+/g,
    "<isolated-tmp>",
  );
  // Redact Linger, OAuth, JWT, cloud, VCS, Slack, and generic secret formats.
  // Use `(?<![A-Za-z0-9])` instead of `\b` so underscore-prefixed keys such as
  // `token_AIza...` or `key_ghp_...` are also scrubbed cleanly.
  out = out.replace(
    /(?<![A-Za-z0-9])th_(?:agent|run)_[A-Za-z0-9_.-]+/g,
    "<redacted-token>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])sr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    "<redacted-sr1>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "<redacted-jwt>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}\b/g,
    "<redacted-api-key>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/g,
    "<redacted-gh-token>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    "<redacted-slack-token>",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
    "<redacted-api-key>",
  );
  out = out.replace(
    /(postgres(?:ql)?:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    "$1<redacted>$3",
  );
  out = out.replace(
    /(Authorization\s*:\s*)(?:Bearer\s+|Basic\s+)?[^\r\n"']+/gi,
    "$1<redacted>",
  );
  out = out.replace(/((?:Set-)?Cookie\s*:\s*)[^\r\n"']+/gi, "$1<redacted>");
  out = out.replace(
    /\bBearer\s+(?!<redacted)[^\s"',;]+/gi,
    "Bearer <redacted>",
  );
  out = out.replace(
    /\bBasic\s+(?!<redacted)[A-Za-z0-9+/=]{8,}/gi,
    "Basic <redacted>",
  );
  // Redact stringified JSON (escaped, double-quoted, single-quoted, unquoted),
  // env-var assignments (OPENAI_API_KEY=..., etc.), and generic key=value pairs.
  out = out.replace(ESCAPED_JSON_SECRET_RE, "$1<redacted>$2");
  out = out.replace(DOUBLE_QUOTED_JSON_SECRET_RE, "$1<redacted>$2");
  out = out.replace(SINGLE_QUOTED_JSON_SECRET_RE, "$1<redacted>$2");
  out = out.replace(UNQUOTED_JSON_VALUE_SECRET_RE, "$1<redacted>");
  out = out.replace(
    ESCAPED_QUOTED_ENV_SECRET_ASSIGNMENT_RE,
    "$1$2<redacted>$2",
  );
  out = out.replace(QUOTED_ENV_SECRET_ASSIGNMENT_RE, "$1$2<redacted>$2");
  out = out.replace(UNQUOTED_ENV_SECRET_ASSIGNMENT_RE, "$1<redacted>");
  out = out.replace(ESCAPED_QUOTED_KV_SECRET_RE, "$1$2<redacted>$2");
  out = out.replace(QUOTED_KV_SECRET_RE, "$1$2<redacted>$2");
  out = out.replace(GENERIC_KV_SECRET_RE, "$1<redacted>");
  return out;
}

export function sanitizeReport(report, homeDir = os.homedir(), tmpRoot = "") {
  const seen = new WeakSet();
  const scrub = (node) => {
    if (typeof node === "string") return sanitizeText(node, homeDir, tmpRoot);
    if (node instanceof Error) {
      const next = {
        name: sanitizeText(node.name, homeDir, tmpRoot),
        message: sanitizeText(node.message, homeDir, tmpRoot),
        ...(node.stack
          ? { stack: sanitizeText(node.stack, homeDir, tmpRoot) }
          : {}),
        ...(node.cause !== undefined ? { cause: scrub(node.cause) } : {}),
      };
      for (const [k, v] of Object.entries(node)) {
        const cleanKey = sanitizeText(k, homeDir, tmpRoot);
        next[cleanKey] =
          isSensitiveObjectKey(k) && v !== null && v !== undefined
            ? "<redacted>"
            : scrub(v);
      }
      return next;
    }
    if (Array.isArray(node)) return node.map(scrub);
    if (node && typeof node === "object") {
      if (seen.has(node)) return "<circular>";
      seen.add(node);
      const next = {};
      for (const [k, v] of Object.entries(node)) {
        const cleanKey = sanitizeText(k, homeDir, tmpRoot);
        next[cleanKey] =
          isSensitiveObjectKey(k) && v !== null && v !== undefined
            ? "<redacted>"
            : scrub(v);
      }
      return next;
    }
    return node;
  };
  return scrub(report);
}

const RESIDUAL_SECRET_PATTERNS = [
  {
    label: "Linger token",
    pattern: /(?<![A-Za-z0-9])th_(?:agent|run)_[A-Za-z0-9_.-]+/,
  },
  {
    label: "Linger sr1 token",
    pattern: /(?<![A-Za-z0-9])sr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  },
  {
    label: "JWT",
    pattern:
      /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    label: "Google API key",
    pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}\b/,
  },
  {
    label: "GitHub token",
    pattern: /(?<![A-Za-z0-9])(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b/,
  },
  {
    label: "Slack token",
    pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    label: "API key sk-*",
    pattern:
      /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/,
  },
  {
    label: "Postgres password URI",
    pattern: /postgres(?:ql)?:\/\/[^:\s/@]+:(?!<redacted>)[^@\s/]+@/i,
  },
  {
    label: "macOS per-user temp path",
    pattern: /(?:\/private)?\/var\/folders\/[^\s"'<>)\]]+/,
  },
  {
    label: "unredacted sensitive JSON field",
    pattern: new RegExp(
      `"(?:${SENSITIVE_JSON_KEY_PATTERN})"\\s*:(?!\\s*(?:"<redacted(?:-[a-z-]+)?>"|null\\b))`,
      "i",
    ),
  },
  {
    label: "unredacted stringified JSON secret",
    pattern: new RegExp(
      `\\\\+"(?:${SENSITIVE_JSON_KEY_PATTERN})\\\\+"\\s*:(?!\\s*(?:\\\\+"<redacted|<redacted|null\\b|true\\b|false\\b))`,
      "i",
    ),
  },
  {
    label: "unredacted single-quoted secret",
    pattern: new RegExp(
      `'(?:${SENSITIVE_JSON_KEY_PATTERN})'\\s*:(?!\\s*'<redacted)`,
      "i",
    ),
  },
  {
    label: "unredacted env secret assignment",
    pattern: new RegExp(
      `\\b${ENV_SECRET_ASSIGNMENT_NAME_PATTERN}\\s*=(?!\\s*(?:\\\\*["'])?<redacted)(?!\\s*(?:\\\\*["']){2}(?:\\s|$|[,;}\\])]))\\s*(?:\\\\*["'])?[^\\s"',;}\\])\`\\\\]+`,
    ),
  },
  {
    label: "unredacted key=value secret",
    pattern: new RegExp(
      `\\b(?:${SENSITIVE_JSON_KEY_PATTERN})\\s*=(?!\\s*(?:\\\\*["'])?<redacted)(?!\\s*(?:\\\\*["']){2}(?:\\s|$|[,;}\\])]))\\s*(?:\\\\*["'])?[^\\s"',;}\\])\`\\\\]+`,
      "i",
    ),
  },
  {
    label: "unredacted Bearer header/token",
    pattern: /\bBearer(?=\s)(?!\s+<redacted)\s+[^\s"',;\\]+/i,
  },
  {
    label: "unredacted Authorization header",
    pattern:
      /Authorization\s*:(?!\s*(?:(?:Bearer|Basic)\s+)?<redacted)\s*[^\r\n"'\\]+/i,
  },
  {
    label: "unredacted Cookie header",
    pattern: /(?:Set-)?Cookie\s*:(?!\s*<redacted)\s*[^\r\n"'\\]+/i,
  },
];

export function assertNoSensitiveResidue(
  serializedJson,
  homeDir = os.homedir(),
  tmpRoot = "",
) {
  for (const alias of collectPathAliases(homeDir)) {
    if (serializedJson.includes(alias)) {
      throw new Error(
        "Redaction audit failed: raw user home directory alias survived serialization",
      );
    }
  }
  for (const alias of collectPathAliases(tmpRoot)) {
    if (serializedJson.includes(alias)) {
      throw new Error(
        "Redaction audit failed: raw temporary root alias survived serialization",
      );
    }
  }
  for (const check of RESIDUAL_SECRET_PATTERNS) {
    if (check.pattern.test(serializedJson)) {
      throw new Error(
        `Redaction audit failed: unsanitized ${check.label} survived serialization`,
      );
    }
  }
}

export function serializeSanitizedReport(
  report,
  homeDir = os.homedir(),
  tmpRoot = "",
) {
  const scrubbed = sanitizeReport(report, homeDir, tmpRoot);
  const json = `${JSON.stringify(scrubbed, null, 2)}\n`;
  assertNoSensitiveResidue(json, homeDir, tmpRoot);
  return { report: scrubbed, json };
}

function isExecutableFile(filePath) {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(explicitPath, envVar, candidates) {
  const explicit = (explicitPath || process.env[envVar] || "").trim();
  if (explicit) return isExecutableFile(explicit) ? explicit : "";
  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (isExecutableFile(candidate)) return candidate;
      continue;
    }
    for (const dir of pathDirs) {
      const full = path.join(dir, candidate);
      if (isExecutableFile(full)) return full;
    }
  }
  return "";
}

function pickWhitelistedEnv(baseEnv, allowedKeys) {
  const out = {};
  for (const key of allowedKeys) {
    const value = baseEnv?.[key];
    if (typeof value === "string" && value.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

export function buildMinimalProbeEnv(probeHome, extraPathDir = "") {
  const pathEntries = [
    extraPathDir,
    path.dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter(Boolean);
  return {
    HOME: probeHome,
    TMPDIR: probeHome,
    PATH: [...new Set(pathEntries)].join(path.delimiter),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
  };
}

export function buildMinimalGoBuildEnv(buildTmpDir, baseEnv = process.env) {
  const env = {
    ...pickWhitelistedEnv(baseEnv, [
      "HOME",
      "PATH",
      "GOPATH",
      "GOMODCACHE",
      "GOCACHE",
      "GOTOOLCHAIN",
      "GOPROXY",
      "GONOSUMDB",
      "GOSUMDB",
      "GOPRIVATE",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
    ]),
    TMPDIR: buildTmpDir,
    CGO_ENABLED: "0",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  const goModPath = path.join(repoRoot, "apps/teamhub/go.mod");
  if (
    (!env.GOTOOLCHAIN || env.GOTOOLCHAIN === "auto") &&
    existsSync(goModPath)
  ) {
    const match = /^toolchain\s+(\S+)/m.exec(readFileSync(goModPath, "utf8"));
    if (match?.[1]) {
      env.GOTOOLCHAIN = match[1];
    }
  }
  return env;
}

export function buildMinimalNodeBuildEnv(buildTmpDir, baseEnv = process.env) {
  return {
    ...pickWhitelistedEnv(baseEnv, ["HOME", "PATH", "NODE_OPTIONS"]),
    TMPDIR: buildTmpDir,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
  };
}

export function buildMinimalLiveRunnerEnv({
  isolatedHome,
  tmpRoot,
  binaries,
  eligibleRuntimes = [],
  baseEnv = process.env,
}) {
  const allowedBase = [
    "PATH",
    "USER",
    "LOGNAME",
    "NODE_OPTIONS",
    "RUNNER_TEMP",
    "LINGER_P0_PG_BIN",
    "LINGER_P0_POSTGRES_ADMIN_URL",
    "E2E_REAL_PG_BIN",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  if (eligibleRuntimes.includes("codex")) {
    allowedBase.push("OPENAI_API_KEY");
  }
  if (eligibleRuntimes.includes("antigravity")) {
    allowedBase.push("GEMINI_API_KEY", "AGY_CLI_DISABLE_AUTO_UPDATE");
  }
  return {
    ...pickWhitelistedEnv(baseEnv, allowedBase),
    HOME: isolatedHome,
    TMPDIR: tmpRoot,
    RUNNER_TEMP:
      (baseEnv?.RUNNER_TEMP ?? "").trim() ||
      path.dirname(path.resolve(tmpRoot)),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    ...(eligibleRuntimes.includes("antigravity")
      ? { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
      : {}),
    LINGER_P0_DAEMON_BINARY: binaries.daemonBin,
    LINGER_P0_TEAMHUB_CLI_DIR: binaries.cliDir,
    LINGER_P0_TEAMHUB_BINARY: binaries.teamhubBin,
    LINGER_P0_TEAMHUB_MIGRATE_BINARY: binaries.migrateBin,
    LINGER_P0_TEAMHUB_ACCOUNT_BINARY: binaries.accountBin,
  };
}

function probeBinaryVersion(binaryPath, probeHome) {
  if (!binaryPath) return { ok: false, version: "" };
  const probe = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env: buildMinimalProbeEnv(probeHome, path.dirname(binaryPath)),
  });
  const line = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  return { ok: probe.status === 0 && Boolean(line), version: line ?? "" };
}

function resolveHostAuthSources(
  homeDir,
  selectedRuntimes = ["antigravity", "codex"],
) {
  const selected = new Set(selectedRuntimes);
  const codexHome = (process.env.CODEX_HOME ?? "").trim()
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(homeDir, ".codex");
  const codexAuthFile = path.join(codexHome, "auth.json");

  const agySourceDir = (
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_HOME ||
    path.join(homeDir, ".gemini", "antigravity-cli")
  ).trim();
  const agyTokenFile = path.join(agySourceDir, "antigravity-oauth-token");
  const agySettingsFile = path.join(agySourceDir, "settings.json");
  const agyInstallIdFile = path.join(agySourceDir, "installation_id");

  return {
    codex: selected.has("codex")
      ? {
          authPresent:
            existsSync(codexAuthFile) || Boolean(process.env.OPENAI_API_KEY),
          authFile: existsSync(codexAuthFile) ? codexAuthFile : "",
        }
      : { authPresent: false, authFile: "" },
    antigravity: selected.has("antigravity")
      ? {
          authPresent:
            existsSync(agyTokenFile) || Boolean(process.env.GEMINI_API_KEY),
          sourceDir: agySourceDir,
          files: [agyTokenFile, agySettingsFile, agyInstallIdFile].filter((f) =>
            existsSync(f),
          ),
        }
      : { authPresent: false, sourceDir: "", files: [] },
  };
}

export function stageReadOnlyAuthCopies(
  isolatedHome,
  isolatedRoot,
  hostAuth,
  homeDir,
  selectedRuntimes = ["antigravity", "codex"],
) {
  assertIsolatedPath(isolatedHome, isolatedRoot, homeDir);
  const selected = new Set(selectedRuntimes);

  if (selected.has("codex")) {
    const isolatedCodexDir = path.join(isolatedHome, ".codex");
    assertIsolatedPath(isolatedCodexDir, isolatedRoot, homeDir);
    mkdirSync(isolatedCodexDir, { recursive: true, mode: 0o700 });
    if (hostAuth.codex?.authFile) {
      const dest = path.join(isolatedCodexDir, "auth.json");
      assertIsolatedPath(dest, isolatedRoot, homeDir);
      copyFileSync(hostAuth.codex.authFile, dest);
    }
  }

  if (selected.has("antigravity")) {
    const isolatedAgyDir = path.join(
      isolatedHome,
      ".gemini",
      "antigravity-cli",
    );
    assertIsolatedPath(isolatedAgyDir, isolatedRoot, homeDir);
    mkdirSync(isolatedAgyDir, { recursive: true, mode: 0o700 });
    for (const src of hostAuth.antigravity?.files ?? []) {
      const dest = path.join(isolatedAgyDir, path.basename(src));
      assertIsolatedPath(dest, isolatedRoot, homeDir);
      copyFileSync(src, dest);
    }
  }
}

function makeWritableTreeSync(root) {
  const walk = (current) => {
    try {
      chmodSync(current, 0o700);
    } catch {
      return;
    }
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile()) {
        try {
          chmodSync(child, 0o600);
        } catch {
          // Best-effort.
        }
      }
    }
  };
  walk(root);
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function terminateChildGroupSync(pid, graceMs = 5_000) {
  const sendSignal = (sig) => {
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall back to direct PID signaling.
      }
    }
    try {
      process.kill(pid, sig);
    } catch {
      // Already exited.
    }
  };
  sendSignal("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    sleepSync(50);
  }
  sendSignal("SIGKILL");
  const killDeadline = Date.now() + 1_500;
  while (Date.now() < killDeadline && isPidAlive(pid)) {
    sleepSync(25);
  }
}

/**
 * Defense-in-depth cleanup: locates any `postmaster.pid` remaining under a
 * temporary root, terminates its `postgres` process (waiting until confirmed
 * dead), and lets the caller safely delete the entire directory tree.
 */
function stopResidualPostgresUnderRootSync(rootDir) {
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && entry.name === "postmaster.pid") {
        try {
          const firstLine = readFileSync(full, "utf8")
            .split(/\r?\n/)[0]
            ?.trim();
          const pid = Number.parseInt(firstLine ?? "", 10);
          if (Number.isInteger(pid) && pid > 1 && isPidAlive(pid)) {
            terminateChildGroupSync(pid, 3_000);
          }
        } catch {
          // Best-effort defense-in-depth.
        }
      }
    }
  };
  visit(rootDir);
}

function spawnTrackedAsync(command, args, spawnOptions, tracker) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...spawnOptions,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) {
      tracker.childPids.add(child.pid);
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    const cleanupPid = () => {
      if (child.pid) tracker.childPids.delete(child.pid);
    };
    child.once("error", (err) => {
      cleanupPid();
      reject(err);
    });
    child.once("close", (code, signal) => {
      cleanupPid();
      resolve({ code: code ?? 1, signal, stdout, stderr });
    });
  });
}

async function ensureBinaries(options, tmpRoot, homeDir, tracker) {
  const buildDir = path.join(tmpRoot, "build");
  assertIsolatedPath(buildDir, tmpRoot, homeDir);
  mkdirSync(buildDir, { recursive: true, mode: 0o700 });

  const goEnv = buildMinimalGoBuildEnv(buildDir, process.env);
  const nodeBuildEnv = buildMinimalNodeBuildEnv(buildDir, process.env);
  const tasks = [];

  let daemonBin = (
    options.daemonBin ||
    process.env.LINGER_P0_DAEMON_BINARY ||
    ""
  ).trim();
  if (daemonBin) {
    daemonBin = path.resolve(daemonBin);
    if (!existsSync(daemonBin)) {
      throw new Error(`--daemon-bin does not exist: ${daemonBin}`);
    }
  } else {
    daemonBin = path.join(buildDir, "linger-computer-daemon");
    tasks.push(
      spawnTrackedAsync(
        "go",
        [
          "build",
          "-trimpath",
          "-tags=linger_daemon_fixture",
          "-o",
          daemonBin,
          "./cmd/linger-computer-daemon",
        ],
        { cwd: path.join(repoRoot, "apps/computer/local-daemon"), env: goEnv },
        tracker,
      ).then((res) => {
        if (res.code !== 0) {
          throw new Error(
            `Failed to build linger-computer-daemon: ${res.stderr || res.stdout}`,
          );
        }
      }),
    );
  }

  let cliDir = (
    options.cliDir ||
    process.env.LINGER_P0_TEAMHUB_CLI_DIR ||
    ""
  ).trim();
  if (cliDir) {
    cliDir = path.resolve(cliDir);
    if (!existsSync(path.join(cliDir, "teamhub.js"))) {
      throw new Error(`--cli-dir missing teamhub.js: ${cliDir}`);
    }
  } else {
    cliDir = path.join(buildDir, "cli");
    tasks.push(
      spawnTrackedAsync(
        process.execPath,
        [
          path.join(repoRoot, "apps/teamhub-cli/scripts/build-cli.mjs"),
          "--outdir",
          cliDir,
        ],
        { cwd: repoRoot, env: nodeBuildEnv },
        tracker,
      ).then((res) => {
        if (res.code !== 0) {
          throw new Error(
            `Failed to build teamhub-cli: ${res.stderr || res.stdout}`,
          );
        }
      }),
    );
  }

  const teamHubDir = path.join(repoRoot, "apps/teamhub");
  const resolveOrBuildTeamHubBinary = (explicit, envVar, name, pkg) => {
    const raw = (explicit || process.env[envVar] || "").trim();
    if (raw) {
      const resolved = path.resolve(raw);
      if (!existsSync(resolved)) {
        throw new Error(
          `${envVar} / --${name}-bin does not exist: ${resolved}`,
        );
      }
      return resolved;
    }
    const outPath = path.join(buildDir, name);
    tasks.push(
      spawnTrackedAsync(
        "go",
        ["build", "-trimpath", "-o", outPath, pkg],
        { cwd: teamHubDir, env: goEnv },
        tracker,
      ).then((res) => {
        if (res.code !== 0) {
          throw new Error(
            `Failed to build ${name}: ${res.stderr || res.stdout}`,
          );
        }
      }),
    );
    return outPath;
  };

  const teamhubBin = resolveOrBuildTeamHubBinary(
    options.teamhubBin,
    "LINGER_P0_TEAMHUB_BINARY",
    "teamhub",
    "./cmd/teamhub",
  );
  const migrateBin = resolveOrBuildTeamHubBinary(
    options.migrateBin,
    "LINGER_P0_TEAMHUB_MIGRATE_BINARY",
    "teamhub-migrate",
    "./cmd/migrate",
  );
  const accountBin = resolveOrBuildTeamHubBinary(
    options.accountBin,
    "LINGER_P0_TEAMHUB_ACCOUNT_BINARY",
    "teamhub-account",
    "./cmd/account",
  );

  await Promise.all(tasks);
  return { daemonBin, cliDir, teamhubBin, migrateBin, accountBin };
}

async function runLiveRunner(
  specFile,
  binaries,
  isolatedHome,
  tmpRoot,
  eligibleRuntimes,
  tracker,
) {
  const nodeServicesDir = path.join(repoRoot, "apps/node-services");
  const runnerScript = path.join(
    nodeServicesDir,
    "tests/agent/runner-gateway/upgrade-resume-live-runner.ts",
  );
  const localTsxBin = path.join(
    nodeServicesDir,
    "node_modules/.bin",
    process.platform === "win32" ? "tsx.cmd" : "tsx",
  );
  const env = buildMinimalLiveRunnerEnv({
    isolatedHome,
    tmpRoot,
    binaries,
    eligibleRuntimes,
    baseEnv: process.env,
  });
  if (existsSync(localTsxBin)) {
    return spawnTrackedAsync(
      localTsxBin,
      [runnerScript, specFile],
      { cwd: nodeServicesDir, env },
      tracker,
    );
  }
  return spawnTrackedAsync(
    "pnpm",
    [
      "--filter",
      "@linger/node-services",
      "exec",
      "tsx",
      runnerScript,
      specFile,
    ],
    { cwd: repoRoot, env },
    tracker,
  );
}

function writeReportFile(reportPath, json, homeDir) {
  if (!reportPath) return;
  assertSafeReportPath(reportPath, homeDir, process.env);
  const resolved = path.resolve(reportPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, json, "utf8");
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/ci/test-upgrade-resume-live.mjs [options]",
      "",
      "Options:",
      "  --dry-run             Probe real binaries & auth readiness without running live turns",
      "  --runtimes <csv>      Runtimes to verify: antigravity,codex (default: antigravity,codex)",
      "  --require-all         Fail when any requested runtime binary or auth source is absent",
      "  --daemon-bin <path>   Reuse a prebuilt linger-computer-daemon binary",
      "  --cli-dir <path>      Reuse a prebuilt teamhub-cli directory",
      "  --teamhub-bin <path>  Reuse a prebuilt teamhub binary",
      "  --migrate-bin <path>  Reuse a prebuilt teamhub migrate binary",
      "  --account-bin <path>  Reuse a prebuilt teamhub account binary",
      "  --agy-bin <path>      Override antigravity (`agy`) binary path",
      "  --codex-bin <path>    Override codex (`codex`) binary path",
      "  --report <path>       Write structured sanitized JSON report to file",
      "  --timeout-ms <ms>     Per-turn timeout in live mode (default: 120000)",
      "  --help                Show this help text",
      "",
    ].join("\n"),
  );
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseLiveSmokeArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }

  const startedAt = new Date().toISOString();
  const homeDir = os.homedir();

  // Fail closed BEFORE touching the filesystem if --report targets a live user dir.
  assertSafeReportPath(options.reportPath, homeDir, process.env);

  const tracker = {
    tmpRoots: new Set(),
    childPids: new Set(),
  };

  let signalHandled = false;
  const handleTerminationSignal = (signal) => {
    if (signalHandled) return;
    signalHandled = true;
    for (const pid of [...tracker.childPids]) {
      terminateChildGroupSync(pid);
    }
    tracker.childPids.clear();
    for (const dir of [...tracker.tmpRoots]) {
      try {
        stopResidualPostgresUnderRootSync(dir);
        makeWritableTreeSync(dir);
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on termination signal.
      }
    }
    tracker.tmpRoots.clear();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  const onSigInt = () => handleTerminationSignal("SIGINT");
  const onSigTerm = () => handleTerminationSignal("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const probeHome = mkdtempSync(
    path.join(os.tmpdir(), "linger-upgrade-resume-probe-"),
  );
  tracker.tmpRoots.add(probeHome);

  try {
    const discovered = {
      antigravity: findExecutable(options.agyBin, "LINGER_SMOKE_AGY_BIN", [
        "agy",
        path.join(homeDir, ".local/bin/agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
      ]),
      codex: findExecutable(options.codexBin, "LINGER_SMOKE_CODEX_BIN", [
        "codex",
        path.join(homeDir, ".local/bin/codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
      ]),
    };
    const hostAuth = resolveHostAuthSources(homeDir, options.runtimes);

    const probes = {};
    for (const rt of options.runtimes) {
      const binPath = discovered[rt];
      const ver = probeBinaryVersion(binPath, probeHome);
      probes[rt] = {
        binary_found: Boolean(binPath),
        version_probe_ok: ver.ok,
        version: ver.version,
        auth_source_present: hostAuth[rt].authPresent,
        eligible_for_live:
          Boolean(binPath) && ver.ok && hostAuth[rt].authPresent,
      };
    }

    const missingRequired = options.runtimes.filter(
      (rt) => !probes[rt].eligible_for_live,
    );

    if (options.dryRun) {
      const { report, json } = serializeSanitizedReport(
        {
          schema_version: "1",
          mode: "dry_run",
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          platform: `${process.platform}/${process.arch}`,
          isolated_state_verified: true,
          live_user_dirs_untouched: true,
          requested_runtimes: options.runtimes,
          runtimes: probes,
          ok: !options.requireAll || missingRequired.length === 0,
          ...(options.requireAll && missingRequired.length > 0
            ? {
                missing_required_runtimes: missingRequired,
              }
            : {}),
        },
        homeDir,
        probeHome,
      );
      writeReportFile(options.reportPath, json, homeDir);
      process.stdout.write(json);
      return report.ok ? 0 : 1;
    }

    if (options.requireAll && missingRequired.length > 0) {
      const { json } = serializeSanitizedReport(
        {
          schema_version: "1",
          mode: "live",
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          platform: `${process.platform}/${process.arch}`,
          isolated_state_verified: true,
          live_user_dirs_untouched: true,
          requested_runtimes: options.runtimes,
          runtimes: probes,
          ok: false,
          error: `Missing or unauthenticated required runtimes: ${missingRequired.join(", ")}`,
        },
        homeDir,
        probeHome,
      );
      writeReportFile(options.reportPath, json, homeDir);
      process.stdout.write(json);
      return 1;
    }

    const eligibleRuntimes = options.runtimes.filter(
      (rt) => probes[rt].eligible_for_live,
    );
    if (eligibleRuntimes.length === 0) {
      const { json } = serializeSanitizedReport(
        {
          schema_version: "1",
          mode: "live",
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          platform: `${process.platform}/${process.arch}`,
          isolated_state_verified: true,
          live_user_dirs_untouched: true,
          requested_runtimes: options.runtimes,
          runtimes: probes,
          ok: true,
          skipped_reason:
            "No requested local real CLI binaries with host auth were discovered (pass --require-all to fail closed).",
        },
        homeDir,
        probeHome,
      );
      writeReportFile(options.reportPath, json, homeDir);
      process.stdout.write(json);
      return 0;
    }

    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), liveTempPrefix()));
    tracker.tmpRoots.add(tmpRoot);

    const isolatedHomeRoot = path.join(tmpRoot, "home");
    const runRoot = path.join(tmpRoot, "run");
    const specFile = path.join(tmpRoot, "live-spec.json");
    const resultFile = path.join(tmpRoot, "live-result.json");
    assertIsolatedPath(isolatedHomeRoot, tmpRoot, homeDir);
    assertIsolatedPath(runRoot, tmpRoot, homeDir);
    mkdirSync(isolatedHomeRoot, { recursive: true, mode: 0o700 });
    mkdirSync(runRoot, { recursive: true, mode: 0o700 });

    // Strictly isolate staged credentials per runtime home (P1-5):
    // single-runtime runs never touch the other runtime's credentials, and
    // dual-runtime runs isolate each runtime inside its own home subdir.
    const perRuntimeHomes = {};
    for (const rt of eligibleRuntimes) {
      const rtHome = path.join(isolatedHomeRoot, rt);
      assertIsolatedPath(rtHome, tmpRoot, homeDir);
      mkdirSync(rtHome, { recursive: true, mode: 0o700 });
      stageReadOnlyAuthCopies(rtHome, tmpRoot, hostAuth, homeDir, [rt]);
      perRuntimeHomes[rt] = rtHome;
    }
    const binaries = await ensureBinaries(options, tmpRoot, homeDir, tracker);

    writeFileSync(
      specFile,
      JSON.stringify(
        {
          runRoot,
          isolatedHome: isolatedHomeRoot,
          resultFile,
          timeoutMs: options.timeoutMs,
          runtimes: eligibleRuntimes.map((rt) => ({
            type: rt,
            executablePath: discovered[rt],
            version: probes[rt].version,
            isolatedHome: perRuntimeHomes[rt],
          })),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const execRes = await runLiveRunner(
      specFile,
      binaries,
      isolatedHomeRoot,
      tmpRoot,
      eligibleRuntimes,
      tracker,
    );
    let runnerResults = {};
    if (existsSync(resultFile)) {
      runnerResults = JSON.parse(readFileSync(resultFile, "utf8"));
    }

    const combinedRuntimes = {};
    for (const rt of options.runtimes) {
      combinedRuntimes[rt] = {
        ...probes[rt],
        ...(runnerResults[rt]
          ? { execution: runnerResults[rt] }
          : { execution: { status: "skipped" } }),
      };
    }

    const ok =
      execRes.code === 0 &&
      eligibleRuntimes.every(
        (rt) => combinedRuntimes[rt]?.execution?.status === "passed",
      );

    const { json } = serializeSanitizedReport(
      {
        schema_version: "1",
        mode: "live",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        platform: `${process.platform}/${process.arch}`,
        isolated_state_verified: true,
        live_user_dirs_untouched: true,
        requested_runtimes: options.runtimes,
        executed_runtimes: eligibleRuntimes,
        runtimes: combinedRuntimes,
        ok,
        ...(ok
          ? {}
          : {
              runner_exit_code: execRes.code,
              runner_stderr_tail: execRes.stderr.slice(-1_500),
            }),
      },
      homeDir,
      tmpRoot,
    );

    writeReportFile(options.reportPath, json, homeDir);
    process.stdout.write(json);
    return ok ? 0 : 1;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    for (const pid of [...tracker.childPids]) {
      terminateChildGroupSync(pid);
    }
    tracker.childPids.clear();
    for (const dir of [...tracker.tmpRoots]) {
      try {
        stopResidualPostgresUnderRootSync(dir);
        makeWritableTreeSync(dir);
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore best-effort cleanup errors.
      }
    }
    tracker.tmpRoots.clear();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const rawMessage = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `test-upgrade-resume-live failed: ${sanitizeText(rawMessage, os.homedir())}\n`,
      );
      process.exitCode = 1;
    });
}
