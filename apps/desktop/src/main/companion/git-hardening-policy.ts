export const GIT_CONFIG_PROBE_TIMEOUT_MS = 3_000;
export const GIT_CONFIG_PROBE_MAX_BUFFER = 256 * 1024;
export const MAX_DYNAMIC_GIT_DRIVERS = 256;
export const MAX_DYNAMIC_GIT_DRIVER_NAME_BYTES = 1024;
export const MAX_DYNAMIC_GIT_OVERRIDE_BYTES = 16 * 1024;
export const UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE =
  "Untrusted repository git config rejected.";

export const DANGEROUS_CONFIG_PROBE_REGEX =
  "^(filter|hook|diff|merge|includeif)\\.|^(core\\.attributesfile|core\\.worktree|include\\.path|alias\\.remote-[^.]*|protocol\\..*\\.allow|remote\\..*\\.(promisor|vcs)|submodule\\..*\\.ignore)$";
export const PROBE_STATIC_CONFIG_OVERRIDES =
  "core.fsmonitor=false core.multiPackIndex=false core.pager=cat core.sshCommand=false core.askPass= core.editor=false core.gitProxy= credential.helper= sequence.editor=false".split(
    " ",
  );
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

export function staticHardenedGitConfigPairs(
  platform: NodeJS.Platform = process.platform,
): readonly GitConfigPair[] {
  return [
    ["core.quotepath", "false"],
    ["core.fsmonitor", "false"],
    ["core.multiPackIndex", "false"],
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
