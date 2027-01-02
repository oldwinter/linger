import { UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE } from "./git-hardening-policy.js";

// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

interface ConfigParseFailure {
  readonly ok: false;
  readonly reason: string;
}

interface ParsedGitConfigEntry {
  readonly section: string;
  readonly hasSubsection: boolean;
  readonly key: string;
  readonly hasValue: boolean;
  readonly value: string;
}

type LexGitConfigResult =
  | {
      readonly ok: true;
      readonly entries: readonly ParsedGitConfigEntry[];
      readonly hasIncludeIfSection: boolean;
    }
  | ConfigParseFailure;

const fail = (reason: string): ConfigParseFailure => ({ ok: false, reason });

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isKeyChar(code: number): boolean {
  return (
    isAsciiAlpha(code) || (code >= 48 && code <= 57) || code === 45 // '-'
  );
}

function isSectionHeaderChar(code: number): boolean {
  return isKeyChar(code) || code === 46; // '.'
}

/**
 * Single-pass character-level Git config lexer matching `git` `config.c`:
 * - `#` and `;` outside double quotes start a comment that ends strictly at
 *   raw `\n` (never continued by a trailing `\`).
 * - Backslash escapes (`\"`, `\\`, `\n`, `\t`, `\b`) and `\`+`\n` line
 *   continuations are handled identically both inside and outside double quotes;
 *   pending unquoted whitespace after at least one emitted value character is
 *   flushed before any non-whitespace token (including `\`+`\n` and `"`), and
 *   discarded only at an unquoted `#`/`;` comment or EOL/EOF.
 * - Fails closed on bare `\r`, NUL bytes, unknown escape sequences, dangling
 *   `\` at EOF, unclosed double quotes, and malformed section/key syntax.
 */
function lexGitConfig(rawConfig: string): LexGitConfigResult {
  const reject = (): ConfigParseFailure =>
    fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  const start = rawConfig.startsWith("\uFEFF") ? 1 : 0;

  let hasCr = false;
  for (let k = start; k < rawConfig.length; k += 1) {
    const code = rawConfig.charCodeAt(k);
    if (code === 0) return reject();
    if (code === 13) {
      if (rawConfig.charCodeAt(k + 1) !== 10) return reject();
      hasCr = true;
    }
  }

  const sliced = start === 0 ? rawConfig : rawConfig.slice(start);
  const text = hasCr ? sliced.replace(/\r\n/gu, "\n") : sliced;
  const len = text.length;

  const entries: ParsedGitConfigEntry[] = [];
  let currentSection = "";
  let currentHasSubsection = false;
  let hasIncludeIfSection = false;
  let i = 0;

  const skipHorizWs = (): void => {
    while (i < len && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
  };

  const skipCommentToEol = (): void => {
    while (i < len && text[i] !== "\n") {
      i += 1;
    }
  };

  while (i < len) {
    while (
      i < len &&
      (text[i] === " " || text[i] === "\t" || text[i] === "\n")
    ) {
      i += 1;
    }
    if (i >= len) break;

    const ch = text[i]!;
    if (ch === "#" || ch === ";") {
      skipCommentToEol();
      continue;
    }

    if (ch === "[") {
      i += 1;
      const nameStart = i;
      while (i < len && isSectionHeaderChar(text.charCodeAt(i))) {
        i += 1;
      }
      const rawName = text.slice(nameStart, i);
      if (rawName.length === 0 || i >= len) return reject();

      const dotIdx = rawName.indexOf(".");
      const baseName = (
        dotIdx === -1 ? rawName : rawName.slice(0, dotIdx)
      ).toLowerCase();
      if (baseName.length === 0) return reject();
      let hasSub = dotIdx !== -1;

      if (text[i] === "]") {
        i += 1;
      } else if (text[i] === " " || text[i] === "\t") {
        skipHorizWs();
        if (i >= len || text[i] !== '"') return reject();
        hasSub = true;
        i += 1;
        let closed = false;
        while (i < len) {
          const sc = text[i]!;
          if (sc === "\n") return reject();
          if (sc === "\\") {
            i += 1;
            if (i >= len || text[i] === "\n") return reject();
            i += 1;
          } else if (sc === '"') {
            i += 1;
            closed = true;
            break;
          } else {
            i += 1;
          }
        }
        if (!closed || i >= len || text[i] !== "]") return reject();
        i += 1;
      } else {
        return reject();
      }

      currentSection = baseName;
      currentHasSubsection = hasSub;
      if (baseName === "includeif") hasIncludeIfSection = true;
      continue;
    }

    if (!isAsciiAlpha(text.charCodeAt(i))) return reject();
    const keyStart = i;
    i += 1;
    while (i < len && isKeyChar(text.charCodeAt(i))) {
      i += 1;
    }
    const key = text.slice(keyStart, i).toLowerCase();
    skipHorizWs();

    if (i >= len || text[i] === "\n") {
      entries.push({
        section: currentSection,
        hasSubsection: currentHasSubsection,
        key,
        hasValue: false,
        value: "",
      });
      if (i < len) i += 1;
      continue;
    }

    if (text[i] !== "=") return reject();
    i += 1;

    let inQuotes = false;
    const chars: string[] = [];
    const pendingWs: string[] = [];

    while (i < len) {
      const vc = text[i]!;
      if (vc === "\n") {
        if (inQuotes) return reject();
        i += 1;
        break;
      }
      if (!inQuotes && (vc === "#" || vc === ";")) {
        skipCommentToEol();
        if (i < len && text[i] === "\n") i += 1;
        break;
      }
      if (!inQuotes && (vc === " " || vc === "\t")) {
        if (chars.length > 0) pendingWs.push(vc);
        i += 1;
        continue;
      }
      if (pendingWs.length > 0) {
        for (const ws of pendingWs) chars.push(ws);
        pendingWs.length = 0;
      }
      if (vc === '"') {
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      if (vc === "\\") {
        i += 1;
        if (i >= len) return reject();
        const esc = text[i]!;
        i += 1;
        if (esc === "\n") continue;
        if (esc === "\\" || esc === '"') chars.push(esc);
        else if (esc === "n") chars.push("\n");
        else if (esc === "t") chars.push("\t");
        else if (esc === "b") chars.push("\b");
        else return reject();
        continue;
      }
      chars.push(vc);
      i += 1;
    }

    if (inQuotes) return reject();
    entries.push({
      section: currentSection,
      hasSubsection: currentHasSubsection,
      key,
      hasValue: true,
      value: chars.join(""),
    });
  }

  return { ok: true, entries, hasIncludeIfSection };
}

/**
 * Pure-FS parser extracting all `[core] worktree` values directly from a single
 * Git config file without spawning Git. Fails closed on syntax anomalies.
 */
export function parseCoreWorktreeValuesFromConfigText(
  rawConfig: string,
):
  | { readonly ok: true; readonly values: readonly string[] }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }

  const values: string[] = [];
  for (const entry of lexed.entries) {
    if (
      entry.section === "core" &&
      !entry.hasSubsection &&
      entry.key === "worktree"
    ) {
      if (
        !entry.hasValue ||
        !entry.value ||
        CONTROL_CHAR_RE.test(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      values.push(entry.value);
    }
  }
  return { ok: true, values };
}

/**
 * Pure-FS parser extracting all repo-local `[include] path` values and
 * rejecting any `[includeIf ...]` section or malformed config syntax
 * without spawning Git.
 */
export function parseRepoLocalIncludesFromConfigText(
  rawConfig: string,
):
  | { readonly ok: true; readonly includePaths: readonly string[] }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }

  const includePaths: string[] = [];
  for (const entry of lexed.entries) {
    if (
      entry.section === "include" &&
      !entry.hasSubsection &&
      entry.key === "path"
    ) {
      if (
        !entry.hasValue ||
        !entry.value ||
        CONTROL_CHAR_RE.test(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      includePaths.push(entry.value);
    }
  }
  return { ok: true, includePaths };
}
