import path from "node:path";

import {
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  linuxFdMatches,
  matchesEntryIdentity,
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
  pinExistingConfinedDirectory,
  readEntryIdentity,
  safeRegularFileSize,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";

export const DEFAULT_SERVICE_LOG_TAIL_BYTES = 8 * 1024;
export const DEFAULT_SERVICE_LOG_TAIL_LINES = 10;
export const DEFAULT_SERVICE_LOG_TAIL_CHARS = 1_500;

export type NativeServiceLogName =
  | "teamhub"
  | "node-services"
  | "web"
  | "postgres"
  | "livekit"
  | "rustxng";

const ALLOWED_SERVICE_LOGS = new Set<NativeServiceLogName>([
  "teamhub",
  "node-services",
  "web",
  "postgres",
  "livekit",
  "rustxng",
]);

const PEM_COMPLETE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNTERMINATED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const PEM_TRUNCATED_TAIL_RE =
  /(?:^[A-Za-z0-9+/=\s]{16,}$\r?\n)*^-----END [A-Z0-9 ]*PRIVATE KEY-----$/gm;

const URI_CREDENTIALS_RE =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]*):[^\s/@]+@/gi;

const COOKIE_HEADER_RE = /(\b(?:set-cookie|cookie)\b\s*[:=]\s*)[^\r\n]+/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const AUTH_HEADER_SCHEME_RE =
  /(\b(?:proxy-)?authorization\s*[:=]\s*(?:Bearer|Basic|Token|ApiKey|Digest|NTLM|Negotiate|AWS4-HMAC-SHA256)\s+)[^\r\n"',}]+/gi;

const JSON_SECRET_KEY_RE =
  /("[\w.-]*(?:password|passwd|passphrase|pass|secret|token|cookie|credential|api[_-]?key|private[_-]?key|access[_-]?key|encryption[_-]?key|identity[_-]?key|signing[_-]?key|auth[_-]?key|master[_-]?key|pgpassword|authorization)[\w.-]*"\s*:\s*)("(?:[^"\\\n]|\\.)*"|[^\s,}\]]+)/gi;

const ENV_OR_KV_SECRET_RE =
  /((?:\b(?:[A-Za-z0-9_.-]*[_-])?(?:password|passwd|passphrase|pass|secret(?:[_-]?seed)?|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|encryption[_-]?key|identity[_-]?key|signing[_-]?key|auth[_-]?key|master[_-]?key|credential|pgpassword|authorization)|\b[A-Z][A-Z0-9_]*_KEY)\b["']?\s*[:=]\s*)(?:(?:Bearer|Basic|Token|ApiKey)\s+[^\s"']+|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s,;}]+)/gi;

const KNOWN_TOKEN_PREFIX_RE =
  /\b(?:sk[-_][A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|GOCSPX-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/g;

const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

/**
 * Redacts credentials, tokens, connection URIs, cookies, and private keys
 * from service log excerpts before writing them into Desktop structured logs.
 */
export function redactServiceLogText(text: string): string {
  let sanitized = text
    .replace(PEM_COMPLETE_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(PEM_UNTERMINATED_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(PEM_TRUNCATED_TAIL_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(URI_CREDENTIALS_RE, "$1$2:[REDACTED]@")
    .replace(COOKIE_HEADER_RE, "$1[REDACTED]")
    .replace(AUTH_HEADER_SCHEME_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(JSON_SECRET_KEY_RE, '$1"[REDACTED]"')
    .replace(ENV_OR_KV_SECRET_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]");

  sanitized = redactDiagnostics(sanitized);
  return sanitized;
}

/**
 * Maps a health probe name (e.g. `teamhub-healthz`, `node-services-healthz`,
 * `web-healthz`) to its native service log name under
 * `<home>/instances/<instanceName>/native/logs/<service>.log`.
 */
export function probeNameToServiceLog(
  probeName: string,
): NativeServiceLogName | undefined {
  const normalized = probeName
    .trim()
    .toLowerCase()
    .replace(/-healthz$/, "");
  if (ALLOWED_SERVICE_LOGS.has(normalized as NativeServiceLogName)) {
    return normalized as NativeServiceLogName;
  }
  return undefined;
}

interface SanitizedLogTailOptions {
  readonly maxBytes?: number;
  readonly maxLines?: number;
  readonly maxChars?: number;
  // The model log panel must never render a clipped identity or path.
  readonly maskPartialLines?: boolean;
  readonly rootDir?: string;
}

async function readSanitizedLogTailInPinnedDir(
  pinnedDir: PinnedConfinedDirectory,
  filename: string,
  options: SanitizedLogTailOptions,
): Promise<string | undefined> {
  const maxBytes = Math.max(
    0,
    Math.floor(options.maxBytes ?? DEFAULT_SERVICE_LOG_TAIL_BYTES),
  );
  const maxLines = options.maxLines ?? DEFAULT_SERVICE_LOG_TAIL_LINES;
  const maxChars = options.maxChars ?? DEFAULT_SERVICE_LOG_TAIL_CHARS;
  if (maxBytes <= 0) return undefined;

  let raw: string;
  try {
    const opened = await openRegularFileInPinnedDir(pinnedDir, filename);
    if (!opened.ok) return undefined;
    const { handle, stat: openStat, realPath } = opened;
    const openId = readEntryIdentity(openStat);
    try {
      if (!openId) return undefined;
      const fileSize = safeRegularFileSize(openStat);
      if (fileSize <= 0) return undefined;
      const start = Math.max(0, fileSize - maxBytes);
      const length = fileSize - start;
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length - offset,
          start + offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const postStat = await handle.stat({ bigint: true });
      if (
        !isSingleLinkRegularFile(postStat) ||
        !matchesEntryIdentity(postStat, openId)
      ) {
        return undefined;
      }
      const stillConfined =
        process.platform === "linux"
          ? await linuxFdMatches(handle.fd, realPath, pinnedDir.baseReal)
          : await pinnedDir.verifyStillConfined();
      if (!stillConfined || !(await pinnedDir.verifyStillConfined())) {
        return undefined;
      }
      raw = buffer.subarray(0, offset).toString("utf8");
      if (start > 0) {
        const firstNewline = raw.indexOf("\n");
        if (firstNewline >= 0) {
          raw = raw.slice(firstNewline + 1);
        } else if (options.maskPartialLines) {
          return "[REDACTED]";
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return undefined;
  }

  const sanitized = redactServiceLogText(raw);
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-maxLines);

  if (lines.length === 0) return undefined;
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  const tail = joined.slice(-(maxChars - 1));
  if (options.maskPartialLines) {
    // Credential replacement can expand the result past the character cap.
    const newline = tail.indexOf("\n");
    return newline < 0 ? "[REDACTED]" : tail.slice(newline + 1);
  }
  return `…${tail}`;
}

/**
 * Reads at most the last `maxBytes` of `filePath` strictly through a confined
 * single-link regular-file descriptor (`O_NOFOLLOW | O_NONBLOCK`, `nlink === 1n`,
 * and Linux `/proc/self/fd` confinement), sanitizes secrets, and bounds the
 * result to the last `maxLines` non-empty lines and `maxChars` characters.
 */
export async function readSanitizedLogTail(
  filePath: string,
  options: SanitizedLogTailOptions = {},
): Promise<string | undefined> {
  const resolvedFile = path.resolve(filePath);
  const filename = path.basename(resolvedFile);
  const parentDir = path.dirname(resolvedFile);
  if (!isSafeSingleBasename(filename)) return undefined;
  const pinnedDir =
    options.rootDir !== undefined
      ? await openPinnedConfinedDirectory(options.rootDir, parentDir, {
          allowSameDir: true,
        })
      : await pinExistingConfinedDirectory(parentDir);
  if (!pinnedDir) return undefined;
  try {
    return await readSanitizedLogTailInPinnedDir(pinnedDir, filename, options);
  } finally {
    await pinnedDir.close();
  }
}

export interface FailedServiceLogReaderOptions {
  readonly getHome: () => string;
  readonly instanceName?: string;
  readonly maxBytes?: number;
  readonly maxLines?: number;
  readonly maxChars?: number;
}

/**
 * Creates a lazy reader that captures sanitized, bounded tails of failed
 * native service logs under `<home>/instances/<instanceName>/native/logs/`.
 */
export function createFailedServiceLogReader(
  options: FailedServiceLogReaderOptions,
): (failedProbes: readonly string[]) => Promise<Record<string, string>> {
  const instanceName = options.instanceName ?? "desktop";
  return async (
    failedProbes: readonly string[],
  ): Promise<Record<string, string>> => {
    if (!isSafeSingleBasename(instanceName)) return {};
    const services = new Set<NativeServiceLogName>();
    for (const probe of failedProbes) {
      const service = probeNameToServiceLog(probe);
      if (service) services.add(service);
    }
    if (services.size === 0) return {};

    const home = path.resolve(options.getHome());
    const logsDir = path.join(
      home,
      "instances",
      instanceName,
      "native",
      "logs",
    );
    const pinnedLogsDir = await openPinnedConfinedDirectory(home, logsDir);
    if (!pinnedLogsDir) return {};
    const result: Record<string, string> = {};
    try {
      await Promise.all(
        [...services].map(async (service) => {
          const tail = await readSanitizedLogTailInPinnedDir(
            pinnedLogsDir,
            `${service}.log`,
            {
              maxBytes: options.maxBytes,
              maxLines: options.maxLines,
              maxChars: options.maxChars,
            },
          );
          if (tail) {
            result[service] = tail;
          }
        }),
      );
      return result;
    } finally {
      await pinnedLogsDir.close();
    }
  };
}
