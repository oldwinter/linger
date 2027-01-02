import {
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  hasControlChar,
  isDangerousSubmoduleConfigEntry,
  validateLexedExtensionEntries,
  type ParsedGitConfigEntry,
} from "./git-hardening-policy.js";

interface ConfigParseFailure {
  readonly ok: false;
  readonly reason: string;
}

type LexGitConfigResult =
  | {
      readonly ok: true;
      readonly entries: readonly ParsedGitConfigEntry[];
      readonly hasIncludeIfSection: boolean;
      readonly hasExtensionsSubsection: boolean;
    }
  | ConfigParseFailure;

const failConfig = (reason: string): ConfigParseFailure => ({
  ok: false,
  reason,
});

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isKeyChar(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57) || code === 45;
}

function isSectionHeaderChar(code: number): boolean {
  return isKeyChar(code) || code === 46;
}

function lexSectionHeader(
  text: string,
  startIndex: number,
):
  | {
      readonly nextIndex: number;
      readonly section: string;
      readonly hasSubsection: boolean;
    }
  | undefined {
  const len = text.length;
  let i = startIndex + 1;
  const nameStart = i;
  while (i < len && isSectionHeaderChar(text.charCodeAt(i))) i += 1;
  const rawName = text.slice(nameStart, i);
  if (rawName.length === 0 || i >= len) return undefined;

  const dotIdx = rawName.indexOf(".");
  const baseName = (
    dotIdx === -1 ? rawName : rawName.slice(0, dotIdx)
  ).toLowerCase();
  if (baseName.length === 0) return undefined;
  let hasSubsection = dotIdx !== -1;

  if (text[i] === "]") {
    i += 1;
  } else if (text[i] === " " || text[i] === "\t") {
    while (i < len && (text[i] === " " || text[i] === "\t")) i += 1;
    if (i >= len || text[i] !== '"') return undefined;
    hasSubsection = true;
    i += 1;
    let closed = false;
    while (i < len) {
      const sc = text[i]!;
      if (sc === "\n") return undefined;
      if (sc === "\\") {
        i += 1;
        if (i >= len || text[i] === "\n") return undefined;
        i += 1;
      } else if (sc === '"') {
        i += 1;
        closed = true;
        break;
      } else {
        i += 1;
      }
    }
    if (!closed || i >= len || text[i] !== "]") return undefined;
    i += 1;
  } else {
    return undefined;
  }
  return { nextIndex: i, section: baseName, hasSubsection };
}

function lexConfigValue(
  text: string,
  startIndex: number,
):
  | {
      readonly nextIndex: number;
      readonly value: string;
      readonly hasTrailingWhitespace: boolean;
    }
  | undefined {
  const len = text.length;
  let i = startIndex;
  let inQuotes = false;
  let hasTrailingWhitespace = false;
  const chars: string[] = [];
  const pendingWs: string[] = [];

  while (i < len) {
    const vc = text[i]!;
    if (vc === "\n") {
      if (inQuotes) return undefined;
      if (pendingWs.length > 0) hasTrailingWhitespace = true;
      i += 1;
      break;
    }
    if (!inQuotes && (vc === "#" || vc === ";")) {
      pendingWs.length = 0;
      while (i < len && text[i] !== "\n") i += 1;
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
      if (i >= len) return undefined;
      const esc = text[i]!;
      i += 1;
      if (esc === "\n") continue;
      if (esc === "\\" || esc === '"') chars.push(esc);
      else if (esc === "n") chars.push("\n");
      else if (esc === "t") chars.push("\t");
      else if (esc === "b") chars.push("\b");
      else return undefined;
      continue;
    }
    chars.push(vc);
    i += 1;
  }

  if (inQuotes) return undefined;
  if (pendingWs.length > 0) hasTrailingWhitespace = true;
  return { nextIndex: i, value: chars.join(""), hasTrailingWhitespace };
}

/**
 * Single-pass character-level Git config lexer matching `git` `config.c`:
 * - `#` and `;` outside double quotes start a comment that ends strictly at
 *   raw `\n` (never continued by a trailing `\`).
 * - Backslash escapes (`\"`, `\\`, `\n`, `\t`, `\b`) and `\`+`\n` line
 *   continuations are handled identically both inside and outside double quotes.
 * - Fails closed on bare `\r`, NUL bytes, unknown escape sequences, dangling
 *   `\` at EOF, unclosed double quotes, and malformed section/key syntax.
 */
function lexGitConfig(rawConfig: string): LexGitConfigResult {
  const reject = (): ConfigParseFailure =>
    failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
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
  let hasExtensionsSubsection = false;
  let i = 0;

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
      while (i < len && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "[") {
      const header = lexSectionHeader(text, i);
      if (!header) return reject();
      i = header.nextIndex;
      currentSection = header.section;
      currentHasSubsection = header.hasSubsection;
      if (header.section === "includeif") hasIncludeIfSection = true;
      if (header.section === "extensions" && header.hasSubsection) {
        hasExtensionsSubsection = true;
      }
      continue;
    }

    if (!isAsciiAlpha(text.charCodeAt(i))) return reject();
    const keyStart = i;
    i += 1;
    while (i < len && isKeyChar(text.charCodeAt(i))) i += 1;
    const key = text.slice(keyStart, i).toLowerCase();
    while (i < len && (text[i] === " " || text[i] === "\t")) i += 1;

    if (i >= len || text[i] === "\n") {
      entries.push({
        section: currentSection,
        hasSubsection: currentHasSubsection,
        key,
        hasValue: false,
        value: "",
        hasTrailingWhitespace: false,
      });
      if (i < len) i += 1;
      continue;
    }

    if (text[i] !== "=") return reject();
    const val = lexConfigValue(text, i + 1);
    if (!val) return reject();
    i = val.nextIndex;
    entries.push({
      section: currentSection,
      hasSubsection: currentHasSubsection,
      key,
      hasValue: true,
      value: val.value,
      hasTrailingWhitespace: val.hasTrailingWhitespace,
    });
  }

  return { ok: true, entries, hasIncludeIfSection, hasExtensionsSubsection };
}

function parseRepoConfigEntries(
  rawConfig: string,
  options: {
    readonly rejectDangerousSubmoduleKeys: boolean;
    readonly allowIncludeIf?: boolean;
  },
):
  | {
      readonly ok: true;
      readonly includePaths: readonly string[];
      readonly coreWorktreeValues: readonly string[];
      readonly isSha256: boolean;
    }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || (!options.allowIncludeIf && lexed.hasIncludeIfSection)) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  const extCheck = validateLexedExtensionEntries(
    lexed.entries,
    lexed.hasExtensionsSubsection,
  );
  if (!extCheck.ok) return extCheck;

  const includePaths: string[] = [];
  const coreWorktreeValues: string[] = [];
  let isSha256 = false;
  for (const entry of lexed.entries) {
    if (
      options.rejectDangerousSubmoduleKeys &&
      isDangerousSubmoduleConfigEntry(entry)
    ) {
      return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    if (entry.hasSubsection) continue;
    if (
      entry.section === "extensions" &&
      entry.key === "objectformat" &&
      entry.value === "sha256"
    ) {
      isSha256 = true;
      continue;
    }
    const isIncludePath = entry.section === "include" && entry.key === "path";
    const isCoreWorktree = entry.section === "core" && entry.key === "worktree";
    if (!isIncludePath && !isCoreWorktree) continue;
    if (
      !entry.hasValue ||
      !entry.value ||
      hasControlChar(entry.value) ||
      entry.value.includes("\uFFFD")
    ) {
      return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    if (isIncludePath) includePaths.push(entry.value);
    else coreWorktreeValues.push(entry.value);
  }
  return { ok: true, includePaths, coreWorktreeValues, isSha256 };
}

export function validateRepoLocalExtensionsFromConfigText(
  rawConfig: string,
): { readonly ok: true } | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  return validateLexedExtensionEntries(
    lexed.entries,
    lexed.hasExtensionsSubsection,
  );
}

export function parseAndValidateRepoLocalConfigText(
  rawConfig: string,
  options?: { readonly allowIncludeIf?: boolean },
):
  | {
      readonly ok: true;
      readonly includePaths: readonly string[];
      readonly coreWorktreeValues: readonly string[];
      readonly isSha256: boolean;
    }
  | ConfigParseFailure {
  return parseRepoConfigEntries(rawConfig, {
    rejectDangerousSubmoduleKeys: false,
    allowIncludeIf: options?.allowIncludeIf,
  });
}

export function parseAndValidateSubmoduleConfigText(rawConfig: string):
  | {
      readonly ok: true;
      readonly includePaths: readonly string[];
      readonly coreWorktreeValues: readonly string[];
      readonly isSha256: boolean;
    }
  | ConfigParseFailure {
  return parseRepoConfigEntries(rawConfig, {
    rejectDangerousSubmoduleKeys: true,
  });
}

export function parseSubmodulePathsFromGitmodulesText(
  rawConfig: string,
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  const paths: string[] = [];
  for (const entry of lexed.entries) {
    if (
      entry.section === "submodule" &&
      entry.hasSubsection &&
      entry.key === "path"
    ) {
      if (
        !entry.hasValue ||
        !entry.value ||
        hasControlChar(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      paths.push(entry.value);
    }
  }
  return { ok: true, paths };
}

export function parseCoreWorktreeValuesFromConfigText(
  rawConfig: string,
):
  | { readonly ok: true; readonly values: readonly string[] }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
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
        hasControlChar(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      values.push(entry.value);
    }
  }
  return { ok: true, values };
}

export function parseRepoLocalIncludesFromConfigText(
  rawConfig: string,
):
  | { readonly ok: true; readonly includePaths: readonly string[] }
  | ConfigParseFailure {
  const lexed = lexGitConfig(rawConfig);
  if (!lexed.ok || lexed.hasIncludeIfSection) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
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
        hasControlChar(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      includePaths.push(entry.value);
    }
  }
  return { ok: true, includePaths };
}
