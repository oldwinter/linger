import { UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE } from "./git-hardening-policy.js";

// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;

interface ConfigParseFailure {
  readonly ok: false;
  readonly reason: string;
}

const fail = (reason: string): ConfigParseFailure => ({ ok: false, reason });

function joinGitConfigContinuationLines(rawConfig: string): readonly string[] {
  const logical: string[] = [];
  let acc = "";
  for (const line of rawConfig.replace(/\r\n/gu, "\n").split("\n")) {
    let slashes = 0;
    for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 1) {
      acc += line.slice(0, -1);
      continue;
    }
    logical.push(acc + line);
    acc = "";
  }
  if (acc.length > 0) logical.push(acc);
  return logical;
}

function parseGitConfigValue(
  rawAfterEq: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  let i = 0;
  while (
    i < rawAfterEq.length &&
    (rawAfterEq[i] === " " || rawAfterEq[i] === "\t")
  ) {
    i += 1;
  }
  let inQuotes = false;
  const chars: string[] = [];
  let nonTrimLen = 0;
  for (; i < rawAfterEq.length; i += 1) {
    const ch = rawAfterEq[i]!;
    if (inQuotes) {
      if (ch === "\\") {
        i += 1;
        if (i >= rawAfterEq.length) return { ok: false };
        const esc = rawAfterEq[i]!;
        if (esc === "\\" || esc === '"') chars.push(esc);
        else if (esc === "n") chars.push("\n");
        else if (esc === "t") chars.push("\t");
        else if (esc === "b") chars.push("\b");
        else return { ok: false };
        nonTrimLen = chars.length;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        chars.push(ch);
        nonTrimLen = chars.length;
      }
    } else if (ch === "#" || ch === ";") {
      break;
    } else if (ch === '"') {
      inQuotes = true;
    } else {
      chars.push(ch);
      if (ch !== " " && ch !== "\t") nonTrimLen = chars.length;
    }
  }
  return inQuotes
    ? { ok: false }
    : { ok: true, value: chars.slice(0, nonTrimLen).join("") };
}

function findSectionHeaderClose(line: string): number {
  let inQuotes = false;
  for (let i = 1; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === "\\") {
        i += 1;
        if (i >= line.length) return -1;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === "]") {
      return i;
    }
  }
  return -1;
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
  const values: string[] = [];
  let inCoreSection = false;

  for (const logicalLine of joinGitConfigContinuationLines(rawConfig)) {
    let rest = logicalLine.trimStart();
    while (rest.length > 0) {
      if (rest[0] === "#" || rest[0] === ";") break;
      if (rest[0] === "[") {
        const closeIdx = findSectionHeaderClose(rest);
        if (closeIdx === -1) {
          return fail("Refusing to run Git: malformed git config section.");
        }
        const coreMatch = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*$/u.exec(
          rest.slice(1, closeIdx),
        );
        inCoreSection = coreMatch?.[1]?.toLowerCase() === "core";
        rest = rest.slice(closeIdx + 1).trimStart();
        continue;
      }
      if (!inCoreSection) break;
      const keyMatch = /^([A-Za-z][A-Za-z0-9-]*)(.*)$/u.exec(rest);
      if (!keyMatch) {
        return fail("Refusing to run Git: malformed [core] config entry.");
      }
      const key = keyMatch[1]!.toLowerCase();
      const afterKey = keyMatch[2]!.trimStart();
      if (afterKey.length === 0 || afterKey[0] === "#" || afterKey[0] === ";") {
        if (key === "worktree") {
          return fail("Refusing to run Git: core.worktree requires a path.");
        }
        break;
      }
      if (afterKey[0] !== "=") {
        return fail("Refusing to run Git: malformed [core] assignment.");
      }
      if (key === "worktree") {
        const parsedVal = parseGitConfigValue(afterKey.slice(1));
        if (
          !parsedVal.ok ||
          !parsedVal.value ||
          CONTROL_CHAR_RE.test(parsedVal.value)
        ) {
          return fail("Refusing to run Git: invalid core.worktree value.");
        }
        values.push(parsedVal.value);
      }
      break;
    }
  }
  return { ok: true, values };
}

/**
 * Pure-FS parser extracting all repo-local `[include] path` values and
 * rejecting any `[includeIf ...]` section or malformed config section header
 * without spawning Git.
 */
export function parseRepoLocalIncludesFromConfigText(
  rawConfig: string,
):
  | { readonly ok: true; readonly includePaths: readonly string[] }
  | ConfigParseFailure {
  const cleaned = rawConfig.startsWith("\uFEFF")
    ? rawConfig.slice(1)
    : rawConfig;
  const includePaths: string[] = [];
  let inIncludeSection = false;

  for (const logicalLine of joinGitConfigContinuationLines(cleaned)) {
    let rest = logicalLine.trimStart();
    while (rest.length > 0) {
      if (rest[0] === "#" || rest[0] === ";") break;
      if (rest[0] === "[") {
        const closeIdx = findSectionHeaderClose(rest);
        if (closeIdx === -1) {
          return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        const headerBody = rest.slice(1, closeIdx);
        const plainMatch = /^([A-Za-z][A-Za-z0-9-]*)$/u.exec(headerBody);
        const subMatch = plainMatch
          ? null
          : /^([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+"|\.)/u.exec(headerBody);
        const sectionName = (
          plainMatch?.[1] ??
          subMatch?.[1] ??
          ""
        ).toLowerCase();
        if (!sectionName || sectionName === "includeif") {
          return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        inIncludeSection = sectionName === "include" && plainMatch !== null;
        rest = rest.slice(closeIdx + 1).trimStart();
        continue;
      }
      if (!inIncludeSection) break;
      const keyMatch = /^([A-Za-z][A-Za-z0-9-]*)(.*)$/u.exec(rest);
      if (!keyMatch) {
        return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const key = keyMatch[1]!.toLowerCase();
      const afterKey = keyMatch[2]!.trimStart();
      if (afterKey.length === 0 || afterKey[0] === "#" || afterKey[0] === ";") {
        if (key === "path") {
          return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        break;
      }
      if (afterKey[0] !== "=") {
        return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      if (key === "path") {
        const parsedVal = parseGitConfigValue(afterKey.slice(1));
        if (
          !parsedVal.ok ||
          !parsedVal.value ||
          CONTROL_CHAR_RE.test(parsedVal.value) ||
          parsedVal.value.includes("\uFFFD")
        ) {
          return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        includePaths.push(parsedVal.value);
      }
      break;
    }
  }
  return { ok: true, includePaths };
}
