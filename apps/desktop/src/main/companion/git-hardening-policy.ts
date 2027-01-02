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
