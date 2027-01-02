export const GIT_CONFIG_PROBE_TIMEOUT_MS = 3_000;
export const GIT_CONFIG_PROBE_MAX_BUFFER = 256 * 1024;
export const MAX_DYNAMIC_GIT_DRIVERS = 256;
export const MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES = 1024;
export const MAX_DYNAMIC_GIT_OVERRIDE_BYTES = 16 * 1024;
export const UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE =
  "Untrusted repository git config rejected.";

export const DANGEROUS_CONFIG_PROBE_REGEX =
  "^(filter|hook|diff|merge|includeif|extensions)\\.|^(core\\.attributesfile|core\\.worktree|include\\.path|alias\\.remote-[^.]*|protocol\\..*\\.allow|remote\\..*\\.(promisor|vcs)|submodule\\..*\\.ignore)$";
export const PROBE_STATIC_CONFIG_OVERRIDES =
  "core.fsmonitor=false core.multiPackIndex=false core.commitGraph=false core.pager=cat core.sshCommand=false core.askPass= core.editor=false core.gitProxy= credential.helper= sequence.editor=false".split(
    " ",
  );
export const ALLOWED_GIT_EXTENSION_KEYS = new Set([
  "objectformat",
  "refstorage",
  "worktreeconfig",
  "relativeworktrees",
  "preciousobjects",
  "partialclone",
  "noop",
  "noop-v1",
]);
export const ALLOWED_GIT_REFSTORAGE_VALUES = new Set(["files", "reftable"]);
export const ALLOWED_GIT_OBJECTFORMAT_VALUES = new Set(["sha1", "sha256"]);
export const VALIDATED_GIT_EXTENSION_VALUE_KEYS = new Set([
  "extensions.refstorage",
  "extensions.objectformat",
  "extensions.partialclone",
]);
const SAFE_PARTIAL_CLONE_REMOTE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const MAX_PARTIAL_CLONE_REMOTE_BYTES = 255;
export const REPO_LOCAL_CONFIG_SCOPES = new Set([
  "local",
  "worktree",
  "submodule",
]);
export const CONFIG_AFFECTING_ENV_KEYS = new Set(
  "PATH PATHEXT HOME USERPROFILE HOMEDRIVE HOMEPATH XDG_CONFIG_HOME APPDATA LOCALAPPDATA PROGRAMDATA".split(
    " ",
  ),
);
export const KNOWN_GIT_CONFIG_SCOPES = new Set(
  "system global local worktree command submodule".split(" "),
);
export const UNSAFE_DRIVER_SUBSECTION_RE = /[=\0\r\n]/u;
export const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export type GitConfigPair = readonly [key: string, value: string];

export type DynamicGitConfigResult =
  | {
      readonly ok: true;
      readonly args: readonly string[];
      readonly pairs: readonly GitConfigPair[];
      readonly gitUnavailable?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly invalidGitDir?: boolean;
    };

export function gitDevNullPath(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export function isAllowedGitExtensionKey(lowerKey: string): boolean {
  if (!lowerKey.startsWith("extensions.")) return true;
  const extKey = lowerKey.slice("extensions.".length);
  return !extKey.includes(".") && ALLOWED_GIT_EXTENSION_KEYS.has(extKey);
}

export function isAllowedGitExtensionValue(
  lowerKey: string,
  value: string,
): boolean {
  if (lowerKey === "extensions.refstorage") {
    return ALLOWED_GIT_REFSTORAGE_VALUES.has(value);
  }
  if (lowerKey === "extensions.objectformat") {
    return ALLOWED_GIT_OBJECTFORMAT_VALUES.has(value);
  }
  if (lowerKey === "extensions.partialclone") {
    return (
      value.length > 0 &&
      value.length <= MAX_PARTIAL_CLONE_REMOTE_BYTES &&
      SAFE_PARTIAL_CLONE_REMOTE_RE.test(value) &&
      !value.includes("..") &&
      !value.endsWith(".")
    );
  }
  return true;
}

export function validateScopedGitExtensionValues(
  entries: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const reject = () => ({
    ok: false as const,
    reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  });
  if (entries.length === 0 || entries.length % 2 !== 0) return reject();
  let checkedLocal = 0;
  for (let i = 0; i < entries.length; i += 2) {
    const scope = entries[i]!.toLowerCase();
    const keyVal = entries[i + 1]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) return reject();
    if (!REPO_LOCAL_CONFIG_SCOPES.has(scope)) continue;
    checkedLocal += 1;
    const nl = keyVal.indexOf("\n");
    if (nl <= 0) return reject();
    const lowerKey = keyVal.slice(0, nl).toLowerCase();
    if (
      !VALIDATED_GIT_EXTENSION_VALUE_KEYS.has(lowerKey) ||
      !isAllowedGitExtensionValue(lowerKey, keyVal.slice(nl + 1))
    ) {
      return reject();
    }
  }
  return checkedLocal > 0 ? { ok: true } : reject();
}

export function staticHardenedGitConfigPairs(
  platform: NodeJS.Platform = process.platform,
): readonly GitConfigPair[] {
  return [
    ["core.quotepath", "false"],
    ["core.fsmonitor", "false"],
    ["core.multiPackIndex", "false"],
    ["core.commitGraph", "false"],
    ["core.hooksPath", gitDevNullPath(platform)],
    ["core.excludesFile", gitDevNullPath(platform)],
    ["core.pager", "cat"],
    ["core.sshCommand", "false"],
    ["core.askPass", ""],
    ["core.editor", "false"],
    ["core.gitProxy", ""],
    ["credential.helper", ""],
    ["sequence.editor", "false"],
    ["protocol.allow", "never"],
    ["protocol.file.allow", "never"],
    ["protocol.git.allow", "never"],
    ["protocol.ssh.allow", "never"],
    ["protocol.http.allow", "never"],
    ["protocol.https.allow", "never"],
    ["protocol.ext.allow", "never"],
    ["protocol.ftp.allow", "never"],
    ["protocol.ftps.allow", "never"],
    ["protocol.fd.allow", "never"],
    ["submodule.recurse", "false"],
    ["status.relativePaths", "true"],
    ["status.submoduleSummary", "false"],
    ["diff.external", ""],
    ["diff.orderFile", gitDevNullPath(platform)],
    ["diff.mnemonicPrefix", "false"],
    ["diff.noprefix", "false"],
    ["diff.submodule", "short"],
    ["diff.ignoreSubmodules", "all"],
    ["log.mailmap", "false"],
    ["mailmap.file", ""],
    ["mailmap.blob", ""],
    ["log.showSignature", "false"],
    ["gpg.program", "false"],
    ["gpg.openpgp.program", "false"],
    ["gpg.x509.program", "false"],
    ["gpg.ssh.program", "false"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["init.templateDir", ""],
  ];
}

export function hardenedGitPrefixArgs(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const args: string[] = ["--no-pager", "--literal-pathspecs"];
  for (const [key, value] of staticHardenedGitConfigPairs(platform)) {
    args.push("-c", `${key}=${value}`);
  }
  return args;
}

export const HARDENED_GIT_PREFIX_ARGS: readonly string[] =
  hardenedGitPrefixArgs(process.platform);

/** Strips inherited GIT_* and SSH_ASKPASS* vars and enforces non-interactive, zero-transport defaults. */
export function hardenedGitEnv(
  env?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (
      upper.startsWith("GIT_") ||
      upper === "SSH_ASKPASS" ||
      upper === "SSH_ASKPASS_REQUIRE"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = "0";
  cleaned.GIT_LITERAL_PATHSPECS = "1";
  cleaned.GIT_NO_LAZY_FETCH = "1";
  cleaned.GIT_ALLOW_PROTOCOL = "";
  cleaned.GCM_INTERACTIVE = "never";
  cleaned.SSH_ASKPASS = "";
  cleaned.SSH_ASKPASS_REQUIRE = "never";
  return cleaned;
}

// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

const DANGEROUS_SUBMODULE_CORE_KEYS = new Set([
  "sshcommand",
  "hookspath",
  "askpass",
  "editor",
  "gitproxy",
  "pager",
  "attributesfile",
  "excludesfile",
  "alternateobjectdirectories",
]);

export function decodeProbeEntries(
  rawStdout: Buffer | string,
):
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const buf = Buffer.isBuffer(rawStdout)
    ? rawStdout
    : Buffer.from(rawStdout, "utf8");
  const entries: string[] = [];
  let start = 0;
  for (let i = 0; i <= buf.byteLength; i += 1) {
    if (i < buf.byteLength && buf[i] !== 0) continue;
    if (i === buf.byteLength && start === buf.byteLength) break;
    const slice = buf.subarray(start, i);
    start = i + 1;
    if (slice.byteLength === 0) {
      return {
        ok: false,
        reason: "Git config safety probe returned an empty config key.",
      };
    }
    try {
      entries.push(STRICT_UTF8_DECODER.decode(slice));
    } catch {
      return {
        ok: false,
        reason:
          "Git config contains non-UTF-8 driver bytes that cannot be neutralized safely.",
      };
    }
  }
  return { ok: true, entries };
}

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
  readonly hasTrailingWhitespace: boolean;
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
      if (baseName === "extensions" && hasSub) hasExtensionsSubsection = true;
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
        hasTrailingWhitespace: false,
      });
      if (i < len) i += 1;
      continue;
    }

    if (text[i] !== "=") return reject();
    i += 1;

    let inQuotes = false;
    let hasTrailingWhitespace = false;
    const chars: string[] = [];
    const pendingWs: string[] = [];

    while (i < len) {
      const vc = text[i]!;
      if (vc === "\n") {
        if (inQuotes) return reject();
        if (pendingWs.length > 0) hasTrailingWhitespace = true;
        i += 1;
        break;
      }
      if (!inQuotes && (vc === "#" || vc === ";")) {
        pendingWs.length = 0;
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
    if (pendingWs.length > 0) hasTrailingWhitespace = true;
    entries.push({
      section: currentSection,
      hasSubsection: currentHasSubsection,
      key,
      hasValue: true,
      value: chars.join(""),
      hasTrailingWhitespace,
    });
  }

  return { ok: true, entries, hasIncludeIfSection, hasExtensionsSubsection };
}

function validateLexedExtensions(
  lexed: Extract<LexGitConfigResult, { readonly ok: true }>,
): { readonly ok: true } | ConfigParseFailure {
  if (lexed.hasExtensionsSubsection) {
    return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  for (const entry of lexed.entries) {
    if (entry.section !== "extensions") continue;
    if (entry.hasSubsection || !ALLOWED_GIT_EXTENSION_KEYS.has(entry.key)) {
      return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const fullKey = `extensions.${entry.key}`;
    if (VALIDATED_GIT_EXTENSION_VALUE_KEYS.has(fullKey)) {
      if (
        !entry.hasValue ||
        entry.hasTrailingWhitespace ||
        !isAllowedGitExtensionValue(fullKey, entry.value)
      ) {
        return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      continue;
    }
    if (
      entry.hasValue &&
      (CONTROL_CHAR_RE.test(entry.value) || entry.value.includes("\uFFFD"))
    ) {
      return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
  }
  return { ok: true };
}

function isDangerousSubmoduleConfigEntry(entry: ParsedGitConfigEntry): boolean {
  const { section, hasSubsection, key, hasValue, value } = entry;
  if (section === "hook") return true;
  if (section === "core" && !hasSubsection) {
    if (key === "fsmonitor") {
      return !hasValue || value.trim().toLowerCase() !== "false";
    }
    return DANGEROUS_SUBMODULE_CORE_KEYS.has(key);
  }
  if (section === "credential" && key === "helper") return true;
  if (section === "sequence" && !hasSubsection && key === "editor") return true;
  if (
    section === "diff" &&
    !hasSubsection &&
    (key === "external" || key === "orderfile")
  ) {
    return true;
  }
  if (section === "gpg" && key === "program") return true;
  if (section === "protocol" && key === "allow") return true;
  if (section === "remote" && hasSubsection) {
    if (key === "promisor") {
      return !hasValue || value.trim().toLowerCase() !== "false";
    }
    return key === "vcs" || key === "uploadpack" || key === "receivepack";
  }
  if (section === "alias" && !hasSubsection && key.startsWith("remote-")) {
    return true;
  }
  if (section === "init" && !hasSubsection && key === "templatedir") {
    return true;
  }
  if (
    section === "mailmap" &&
    !hasSubsection &&
    (key === "file" || key === "blob")
  ) {
    return true;
  }
  return section === "submodule" && key === "gitdir";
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
  const extCheck = validateLexedExtensions(lexed);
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
      CONTROL_CHAR_RE.test(entry.value) ||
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
  return validateLexedExtensions(lexed);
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
        CONTROL_CHAR_RE.test(entry.value) ||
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
        CONTROL_CHAR_RE.test(entry.value) ||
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
        CONTROL_CHAR_RE.test(entry.value) ||
        entry.value.includes("\uFFFD")
      ) {
        return failConfig(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      includePaths.push(entry.value);
    }
  }
  return { ok: true, includePaths };
}

/**
 * Pure-FS Git index (DIRC v2/v3/v4, SHA-1/SHA-256) scanner extracting all
 * tracked gitlink (`mode 160000`) paths plus any split-index `link` OID so
 * submodule gitdirs are validated even without `.gitmodules` or `.git/modules`.
 */
export function parseGitIndexGitlinkPaths(
  buf: Buffer,
  hashBytes: 20 | 32,
):
  | {
      readonly ok: true;
      readonly gitlinks: readonly string[];
      readonly sharedIndexOid?: string;
    }
  | ConfigParseFailure {
  const fail = (): ConfigParseFailure =>
    failConfig("Refusing to run Git: git index file is malformed.");
  if (
    buf.byteLength < 12 + hashBytes ||
    buf[0] !== 0x44 ||
    buf[1] !== 0x49 ||
    buf[2] !== 0x52 ||
    buf[3] !== 0x43
  ) {
    return fail();
  }
  const ver = buf.readUInt32BE(4);
  if (ver !== 2 && ver !== 3 && ver !== 4) return fail();
  const count = buf.readUInt32BE(8);
  const minFixed = 40 + hashBytes + 2;
  if (count > Math.floor((buf.byteLength - 12) / minFixed)) return fail();

  const seen = new Set<string>();
  let off = 12;
  let prevNameBuf: Buffer = Buffer.alloc(0);

  for (let i = 0; i < count; i += 1) {
    if (off + minFixed > buf.byteLength) return fail();
    const mode = buf.readUInt32BE(off + 24);
    const flags = buf.readUInt16BE(off + 40 + hashBytes);
    const extended = ver >= 3 && (flags & 0x4000) !== 0;
    let nameOff = off + minFixed + (extended ? 2 : 0);
    if (nameOff >= buf.byteLength) return fail();

    let fullNameBuf: Buffer;
    if (ver === 4) {
      let b = buf[nameOff++]!;
      let strip = b & 0x7f;
      while ((b & 0x80) !== 0) {
        if (nameOff >= buf.byteLength || strip > 0x01000000) return fail();
        b = buf[nameOff++]!;
        strip = ((strip + 1) << 7) | (b & 0x7f);
      }
      if (strip > prevNameBuf.byteLength) return fail();
      const nul = buf.indexOf(0, nameOff);
      if (nul === -1) return fail();
      const suffix = buf.subarray(nameOff, nul);
      fullNameBuf =
        strip === 0 && prevNameBuf.byteLength === 0
          ? suffix
          : Buffer.concat([
              prevNameBuf.subarray(0, prevNameBuf.byteLength - strip),
              suffix,
            ]);
      prevNameBuf = fullNameBuf;
      off = nul + 1;
    } else {
      const nul = buf.indexOf(0, nameOff);
      if (nul === -1) return fail();
      fullNameBuf = buf.subarray(nameOff, nul);
      off += (nul - off + 1 + 7) & ~7;
    }

    if (mode === 0o160000) {
      try {
        seen.add(STRICT_UTF8_DECODER.decode(fullNameBuf));
      } catch {
        return fail();
      }
    }
  }

  let sharedIndexOid: string | undefined;
  const trailerEnd = buf.byteLength - hashBytes;
  while (off + 8 <= trailerEnd) {
    const sig = buf.subarray(off, off + 4).toString("ascii");
    const extSize = buf.readUInt32BE(off + 4);
    off += 8;
    if (off + extSize > trailerEnd) return fail();
    if (sig === "link" && extSize >= hashBytes) {
      const oidHex = buf.subarray(off, off + hashBytes).toString("hex");
      if (!/^0+$/u.test(oidHex)) sharedIndexOid = oidHex;
    }
    off += extSize;
  }

  return {
    ok: true,
    gitlinks: [...seen],
    ...(sharedIndexOid ? { sharedIndexOid } : {}),
  };
}

export function isAbsWorktreeAnchored(
  raw: string,
  targets: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const sep = platform === "win32" ? "\\" : "/";
  const clean = (
    platform === "win32"
      ? raw.replace(/\//gu, "\\").replace(/\\+/gu, "\\")
      : raw.replace(/\/+/gu, "/")
  ).replace(/[\\/]+$/u, "");
  const ci = platform === "win32" || platform === "darwin";
  const fold = (s: string) => (ci ? s.toLowerCase() : s);
  const rawFold = fold(clean);
  return targets.some((t) => {
    const aliases =
      platform === "darwin" && /^\/private\/(?:var|tmp|etc)\//u.test(t)
        ? [t, t.slice("/private".length)]
        : [t];
    return aliases.some((a) => {
      const af = fold(a.replace(/[\\/]+$/u, ""));
      if (rawFold === af) return true;
      if (!rawFold.startsWith(`${af}${sep}`)) return false;
      let depth = 0;
      for (const seg of rawFold.slice(af.length + 1).split(sep)) {
        if (!seg || seg === ".") continue;
        depth += seg === ".." ? -1 : 1;
        if (depth < 0) return false;
      }
      return true;
    });
  });
}
