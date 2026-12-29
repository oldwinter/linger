import { randomBytes } from "node:crypto";
import { constants as fsConstants, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import {
  parseDenylistState,
  parseReleasePointer,
} from "@linger/local-installation/release-descriptor";
import { ZipFile } from "yazl";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";
import {
  DiagnosticsSender,
  diagnosticsUploadUrl,
  uploadDiagnostics,
  type PreparedDiagnostics,
} from "./diagnostics-upload.js";
import { isPathWithinRoot } from "./local-models-storage.js";
import { LOCAL_INSTANCE, type Module, type ModuleContext } from "./modules.js";
import { savedSecretValues, savedSecretValuesAsync } from "./provider-keys.js";
import type { StatusModule } from "./status.js";
import {
  ROLLBACK_HISTORY_FILENAME,
  readRollbackHistory,
} from "./v2-rollback-history.js";
import { redactServiceLogText } from "./v2-service-logs.js";

interface LocalServerStatusReader extends Module {
  status(): {
    location: { path: string };
    phase: string;
    step?: string;
    installerStage?: string;
    errorCode?: string;
    errorCauseCode?: string;
    message?: string;
    origin?: string;
  };
}

// A file put into the bundle: where it is read from and its name inside.
export interface DiagnosticsFile {
  readonly file: string;
  readonly entry: string;
  readonly maxBytes?: number;
}

// Files that hold credentials or keys never go into the bundle, whatever
// folder they are found in. Matched on the base name, case-insensitively,
// since Windows paths are.
export const EXCLUDED_NAMES: ReadonlySet<string> = new Set([
  "api-key",
  "byok.json",
  "self-hosted.json",
  "gateway.json",
  "unified-gateway-secret.json",
  "daemon-identity.json",
  "caller.key",
  "control.key",
  "credential.json",
  "launch.html",
  "local-account.json",
  "postgres-password",
  "auth.json",
  ".credentials.json",
  "cookies",
  "cookies-journal",
  "devices.json",
  "device-sessions.json",
  "tls-key.pem",
  "companion-vault.key",
  "companion-entitlement.jwt",
  "companion-recovery.txt",
  "credential-vault.key",
  "credential-vault.enc",
  "credential-vault.meta.json",
  "credential-vault.fallback.key",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
]);

export const excludedFromDiagnostics = (file: string): boolean => {
  const name = path.win32.basename(file).toLowerCase();
  return (
    EXCLUDED_NAMES.has(name) ||
    // .env, services.env, compose.env, native.env, .env.local…
    name.startsWith(".env") ||
    name.endsWith(".env") ||
    // Installer job inputs carry model API keys.
    name.endsWith(".input.json") ||
    /\.(key|pem|p12|pfx|jks|kdbx|sqlite|sqlite-wal|sqlite-shm|db|dump)$/.test(
      name,
    ) ||
    name.includes("credential") ||
    name.includes("secret")
  );
};

// The name inside the zip: `prefix/` and the path below `root`, with forward
// slashes on every platform.
export const diagnosticsEntry = (
  prefix: string,
  root: string,
  file: string,
  pathApi: typeof path = path,
): string =>
  [prefix, ...pathApi.relative(root, file).split(pathApi.sep)]
    .filter(Boolean)
    .join("/");

export { redactDiagnostics };

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Replaces the home folder with ~ as logs print it: native separators,
// forward slashes, and doubled backslashes inside JSON. Windows paths
// compare case-insensitively. The account name in it often names the
// person.
export const homeRedactor = (home: string): ((text: string) => string) => {
  const trimmed = home.replace(/[\\/]+$/, "");
  // A home at the root would turn every path into ~.
  if (trimmed.split(/[\\/]/).filter(Boolean).length < 2) return (text) => text;
  const windows = /^[A-Za-z]:\\/.test(trimmed) || trimmed.includes("\\");
  const forms = new Set([
    trimmed,
    trimmed.replaceAll("\\", "/"),
    trimmed.replaceAll("\\", "\\\\"),
  ]);
  const pattern = new RegExp(
    `(?:${[...forms]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join("|")})(?![\\w.-])`,
    windows ? "gi" : "g",
  );
  return (text) => text.replace(pattern, "~");
};

// Logs keep their newest part; the bundle stays small enough to send.
const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_DIAGNOSTICS_BYTES = 48 * 1024 * 1024;
export const MAX_DIAGNOSTICS_FILES = 200;
// Localmodels stack run records, deployment records, and engine logs are
// capped tighter by both count and byte length so repeated retries never bloat
// the bundle.
export const MAX_LOCALMODELS_FILES = 5;
export const MAX_LOCALMODELS_BYTES = 256 * 1024;
export const MAX_V2_ROLLBACK_HISTORY_BYTES = 256 * 1024;

const MAX_STATE_JSON_BYTES = 256 * 1024;

const readOnlyNoFollowFlags = (): number =>
  fsConstants.O_RDONLY |
  (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0));

// Verifies that `root` is a non-symlink directory, every path segment from
// `root` down to `targetPath` is a non-symlink, and `realpath(targetPath)`
// remains contained within `realpath(root)`.
const hasNoSymlinkBelow = async (
  root: string,
  targetPath: string,
): Promise<boolean> => {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const rootInfo = await lstat(resolvedRoot).catch(() => undefined);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return false;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const info = await lstat(cursor).catch(() => undefined);
    if (!info || info.isSymbolicLink()) return false;
  }
  const [rootReal, targetReal] = await Promise.all([
    realpath(resolvedRoot).catch(() => undefined),
    realpath(resolvedTarget).catch(() => undefined),
  ]);
  if (!rootReal || !targetReal) return false;
  return isPathWithinRoot(rootReal, targetReal, process.platform);
};

// Reads a bounded regular file using O_NOFOLLOW + fstat to prevent symlink
// TOCTOU escapes and unbounded memory reads.
const readBoundedRegularFile = async (
  file: string,
  maxBytes: number,
): Promise<string | undefined> => {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, readOnlyNoFollowFlags());
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      return undefined;
    }
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
};

const readTail = async (
  file: string,
  maxBytes: number = MAX_FILE_BYTES,
): Promise<string> => {
  const limit = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : MAX_FILE_BYTES;
  const handle = await open(file, readOnlyNoFollowFlags());
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error("Diagnostics entry is not a regular file");
    }
    const { size } = info;
    const start = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    return start > 0
      ? `[first ${start} bytes left out]\n${text.slice(text.indexOf("\n") + 1)}`
      : text;
  } finally {
    await handle.close();
  }
};

const isFileBelow = async (root: string, file: string): Promise<boolean> => {
  if (!(await hasNoSymlinkBelow(root, file))) return false;
  return lstat(file).then(
    (info) => !info.isSymbolicLink() && info.isFile(),
    () => false,
  );
};

const newestRegularFiles = async (
  candidates: readonly string[],
  limit: number,
  root?: string,
): Promise<string[]> => {
  const dated = await Promise.all(
    candidates.map(async (file) => {
      const info = await lstat(file).catch(() => undefined);
      if (!info || info.isSymbolicLink() || !info.isFile()) return undefined;
      if (root !== undefined && !(await hasNoSymlinkBelow(root, file))) {
        return undefined;
      }
      return { file, mtimeMs: info.mtimeMs };
    }),
  );
  return dated
    .filter((item): item is { file: string; mtimeMs: number } => Boolean(item))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file))
    .slice(0, limit)
    .map((item) => item.file)
    .sort();
};

const MAX_SECRET_FILE_BYTES = 4 * 1024;
const MAX_ENDPOINT_STATE_BYTES = 64 * 1024;

// Per-deployment bearer keys and saved endpoint credentials stay out of
// the zip as files, and their values are also scrubbed from every bundled text
// in case an engine, daemon log, or step record echoes them verbatim.
const localmodelsSecretValues = async (home: string): Promise<string[]> => {
  const keyFiles = [
    ...(await listFilesBelow(
      home,
      path.join(home, "runtime", "localmodels", "models", "deployments"),
      1,
      (file) => path.basename(file) === "api-key",
    )),
    path.join(home, "runtime", "localmodels", "state", "speech", "api-key"),
    path.join(home, "runtime", "localmodels", "state", "tts", "api-key"),
  ];
  const secrets = await Promise.all(
    keyFiles.map(async (file) => {
      if (!(await hasNoSymlinkBelow(home, file))) return undefined;
      const raw = await readBoundedRegularFile(file, MAX_SECRET_FILE_BYTES);
      const value = raw?.trim() ?? "";
      return value.length >= 4 ? value : undefined;
    }),
  );
  const state = path.join(home, "runtime", "localmodels", "state");
  const connections = await listFilesBelow(
    home,
    path.join(state, "remote-kits"),
    0,
    (file) => file.endsWith(".json"),
  );
  for (const file of [
    path.join(state, "byok.json"),
    path.join(state, "self-hosted.json"),
    ...connections,
  ]) {
    if (!(await hasNoSymlinkBelow(home, file))) continue;
    const raw = await readBoundedRegularFile(file, MAX_ENDPOINT_STATE_BYTES);
    if (!raw) continue;
    try {
      const record = JSON.parse(raw) as {
        api_key?: unknown;
        token?: unknown;
      };
      for (const candidate of [record?.api_key, record?.token]) {
        if (typeof candidate === "string" && candidate.trim().length >= 4) {
          secrets.push(candidate.trim());
        }
      }
    } catch {
      /* An unreadable connection must not prevent diagnostics collection. */
    }
  }
  return secrets.filter((value): value is string => Boolean(value));
};

const localmodelsFiles = async (
  home: string,
  prefix: string,
): Promise<DiagnosticsFile[]> => {
  const root = path.join(home, "runtime", "localmodels");
  const stateRoot = path.join(root, "state");
  const toolsRoot = path.join(home, "tools", "localmodels");
  const stateRootSafe = await hasNoSymlinkBelow(home, stateRoot);
  const toolsRootSafe = await hasNoSymlinkBelow(home, toolsRoot);
  const modelSource = path.join(stateRoot, "model-source.json");
  const regionState = path.join(stateRoot, "region.json");
  const runtimeIndex = path.join(stateRoot, "runtime-index.json");
  const kitRecords = toolsRootSafe
    ? ["active.json", "bundled.json", "rejected.json"].map((name) =>
        path.join(toolsRoot, name),
      )
    : [];
  const libraryModels = await listFilesBelow(
    home,
    path.join(stateRoot, "library", "models"),
    0,
    (file) => /\.json$/.test(file),
  );
  const jobDomains = ["library", "speech", "tts"] as const;
  const domainJobFiles = (
    await Promise.all(
      jobDomains.map(async (domain) => {
        const jobsDir = path.join(stateRoot, domain, "jobs");
        const [records, logs] = await Promise.all([
          listFilesBelow(home, jobsDir, 0, (file) => /\.json$/.test(file)),
          listFilesBelow(home, jobsDir, 0, (file) => /\.log$/.test(file)),
        ]);
        return [
          ...(await newestRegularFiles(records, MAX_LOCALMODELS_FILES, home)),
          ...(await newestRegularFiles(logs, MAX_LOCALMODELS_FILES, home)),
        ];
      }),
    )
  ).flat();
  const stackRuns = await listFilesBelow(
    home,
    path.join(stateRoot, "stacks"),
    0,
    (file) => /\.(?:run\.json|progress)$/.test(file),
  );
  const deployments = await listFilesBelow(
    home,
    path.join(stateRoot, "deployments", "local"),
    0,
    (file) => /\.json$/.test(file),
  );
  const serverLogs = await listFilesBelow(
    home,
    path.join(root, "models", "deployments"),
    1,
    (file) => path.basename(file) === "server.log",
  );
  const engineLogs = await listFilesBelow(
    home,
    path.join(root, "models", "deployments"),
    1,
    (file) => path.basename(file) === "engine.log",
  );
  const selected = [
    ...(stateRootSafe ? await newestRegularFiles([modelSource], 1, home) : []),
    ...(stateRootSafe ? await newestRegularFiles([regionState], 1, home) : []),
    ...(stateRootSafe ? await newestRegularFiles([runtimeIndex], 1, home) : []),
    ...(await newestRegularFiles(kitRecords, kitRecords.length, home)),
    ...(await newestRegularFiles(libraryModels, MAX_LOCALMODELS_FILES, home)),
    ...domainJobFiles,
    ...(await newestRegularFiles(stackRuns, MAX_LOCALMODELS_FILES, home)),
    ...(await newestRegularFiles(deployments, MAX_LOCALMODELS_FILES, home)),
    ...(await newestRegularFiles(serverLogs, MAX_LOCALMODELS_FILES, home)),
    ...(await newestRegularFiles(engineLogs, MAX_LOCALMODELS_FILES, home)),
  ];
  return selected.map((file) => ({
    file,
    entry: diagnosticsEntry(prefix, home, file),
    maxBytes: MAX_LOCALMODELS_BYTES,
  }));
};

const listFiles = async (
  directory: string,
  depth: number,
  keep: (file: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  const dirInfo = await lstat(directory).catch(() => undefined);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return [];
  }
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !skip.has(entry.name))
        files.push(...(await listFiles(file, depth - 1, keep, skip)));
    } else if (entry.isFile() && keep(file)) {
      files.push(file);
    }
  }
  return files.sort();
};

const listFilesBelow = async (
  root: string,
  directory: string,
  depth: number,
  keep: (file: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  if (!(await hasNoSymlinkBelow(root, directory))) return [];
  return listFiles(directory, depth, keep, skip);
};

// What an installation home holds that explains a failure: the installer's
// job logs, the instance settings and the service logs. Data folders are
// never walked.
export const installationFiles = async (
  home: string,
  prefix: string,
): Promise<DiagnosticsFile[]> => {
  const homeInfo = await lstat(home).catch(() => undefined);
  if (!homeInfo || homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
    return [];
  }
  const files: DiagnosticsFile[] = [];
  const add = (file: string) =>
    files.push({ file, entry: diagnosticsEntry(prefix, home, file) });
  for (const file of [
    path.join(home, "desktop", "local-server.json"),
    path.join(home, "runtime", "model-services", "controller.log"),
  ])
    if (await isFileBelow(home, file)) add(file);
  for (const file of await listFilesBelow(
    home,
    path.join(home, "installer"),
    1,
    (file) => /\.(json|log)$/.test(file),
  ))
    add(file);
  // V2 incremental update state and release descriptors (never walk store/,
  // downloads/, or database backups).
  for (const name of [
    "current.json",
    "previous.json",
    "pending.json",
    "denylist.json",
  ]) {
    const file = path.join(home, "state", name);
    if (await isFileBelow(home, file)) add(file);
  }
  const rollbackHistoryFile = path.join(
    home,
    "state",
    ROLLBACK_HISTORY_FILENAME,
  );
  if (await isFileBelow(home, rollbackHistoryFile)) {
    files.push({
      file: rollbackHistoryFile,
      entry: diagnosticsEntry(prefix, home, rollbackHistoryFile),
      maxBytes: MAX_V2_ROLLBACK_HISTORY_BYTES,
    });
  }
  for (const file of await listFilesBelow(
    home,
    path.join(home, "releases"),
    1,
    (file) => path.basename(file) === "release.json",
  ))
    add(file);
  files.push(...(await localmodelsFiles(home, prefix)));
  const instances = path.join(home, "instances");
  if (await hasNoSymlinkBelow(home, instances)) {
    const instancesInfo = await lstat(instances).catch(() => undefined);
    if (
      instancesInfo &&
      !instancesInfo.isSymbolicLink() &&
      instancesInfo.isDirectory()
    ) {
      for (const entry of await readdir(instances, {
        withFileTypes: true,
      }).catch(() => [])) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        for (const file of await listFiles(
          path.join(instances, entry.name),
          3,
          (file) => /\.(json|log)$/.test(file),
          new Set([
            "backups",
            "data",
            "postgres-data",
            "node_modules",
            "processes",
          ]),
        ))
          add(file);
      }
    }
  }
  return files.filter((item) => !excludedFromDiagnostics(item.file));
};

// The Desktop's own logs and settings under its userData folder; the
// Gateway credential and the web session's cookies stay out.
export const desktopFiles = async (
  userData: string,
): Promise<DiagnosticsFile[]> => {
  const rootInfo = await lstat(userData).catch(() => undefined);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return [];
  }
  const files: DiagnosticsFile[] = [];
  for (const file of await listFilesBelow(
    userData,
    path.join(userData, "logs"),
    0,
    () => true,
  ))
    files.push({ file, entry: diagnosticsEntry("desktop", userData, file) });
  for (const file of await listFilesBelow(
    userData,
    path.join(userData, "computer", "state", "service-logs"),
    1,
    () => true,
  ))
    files.push({ file, entry: diagnosticsEntry("desktop", userData, file) });
  for (const file of [
    path.join(userData, "config.json"),
    path.join(userData, "computer", "config.json"),
  ])
    if (await isFileBelow(userData, file))
      files.push({ file, entry: diagnosticsEntry("desktop", userData, file) });
  const daemonJobStreams = await listFilesBelow(
    userData,
    path.join(userData, "computer", "state", "local-models", "jobs"),
    0,
    (file) => /\.jsonl$/.test(file),
  );
  for (const file of await newestRegularFiles(
    daemonJobStreams,
    MAX_LOCALMODELS_FILES,
    userData,
  )) {
    files.push({
      file,
      entry: diagnosticsEntry("desktop", userData, file),
      maxBytes: MAX_LOCALMODELS_BYTES,
    });
  }
  return files.filter((item) => !excludedFromDiagnostics(item.file));
};

export interface DiagnosticsOptions {
  readonly userData: string;
  // Installation homes: the default LINGER_HOME and, when elsewhere, the
  // folder the installation went into.
  readonly homes: readonly string[];
  // The folder the zip is saved in.
  readonly output: string;
  // Shown first in the bundle: version, platform and the setup state.
  readonly summary: Record<string, unknown>;
  readonly now?: Date;
  // The person's home folder, replaced with ~ everywhere.
  readonly userHome?: string;
}

export interface RecentLogsOptions {
  readonly logsDir: string;
  readonly homes?: readonly string[];
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly userHome?: string;
}

// Reads the tail of the newest regular .log files inside `logsDir`, applying
// the same secret, credential, service-log, and home-path redaction pipeline
// as `collectDiagnostics`. Returns null when no non-empty log files exist.
export const readRecentRedactedLogs = async (
  options: RecentLogsOptions,
): Promise<string | null> => {
  const logsDir = path.resolve(options.logsDir);
  const maxBytes = Math.max(1_024, Math.floor(options.maxBytes ?? 24_000));
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? 3));
  let entries: string[];
  try {
    entries = await readdir(logsDir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((name) => name.toLowerCase().endsWith(".log"))
    .map((name) => path.join(logsDir, name))
    .filter((file) => !excludedFromDiagnostics(file));
  const recentFiles = await newestRegularFiles(candidates, maxFiles);
  if (recentFiles.length === 0) return null;

  const homes = [
    ...new Set((options.homes ?? []).map((home) => path.resolve(home))),
  ];
  const keys = [
    ...new Set([
      ...homes.flatMap((home) => savedSecretValues(home, LOCAL_INSTANCE)),
      ...(
        await Promise.all(homes.map((home) => localmodelsSecretValues(home)))
      ).flat(),
    ]),
  ].sort((a, b) => b.length - a.length);
  const withoutHome = homeRedactor(options.userHome ?? os.homedir());

  const perFileBudget = Math.max(
    1_024,
    Math.floor(maxBytes / recentFiles.length),
  );
  const sections: string[] = [];
  for (const file of recentFiles) {
    if (!(await isFileBelow(logsDir, file))) continue;
    let raw: string;
    try {
      raw = await readTail(file, perFileBudget);
    } catch {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let sanitized = trimmed;
    for (const key of keys) sanitized = sanitized.replaceAll(key, "[REDACTED]");
    sanitized = withoutHome(redactServiceLogText(redactDiagnostics(sanitized)));
    sections.push(`=== ${path.basename(file)} ===\n${sanitized}`);
  }
  if (sections.length === 0) return null;
  const combined = sections.join("\n\n");
  return combined.length > maxBytes ? combined.slice(-maxBytes) : combined;
};

const NON_HOME_SENSITIVE_PATH_RE =
  /(?:\\\\[^\\\s"'`]+\\[^\s"'`]+|[A-Za-z]:[\\/][^\s"'`]+|(?<![A-Za-z0-9._:])\/(?:Users|home)\/[^/\s"'`]+(?:\/[^\s"'`]*)?|(?<![A-Za-z0-9._:])\/(?:data|workspace|workspaces|Volumes|opt|srv|mnt|etc|var|private|root)\/[^\s"'`]+)/gi;

const URL_CREDENTIALS_RE =
  /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:"'`]+(?::[^\s/@"'`]*)?@)/gi;

export interface DiagnosticPayloadRedactionOptions {
  readonly homes?: readonly string[];
  readonly userHome?: string;
  readonly extraSecrets?: readonly string[];
}

async function buildDiagnosticTextRedactor(
  options: DiagnosticPayloadRedactionOptions,
): Promise<(input: string) => string> {
  const homes = [
    ...new Set(
      (options.homes ?? []).filter(Boolean).map((h) => path.resolve(h)),
    ),
  ];
  const [providerSecrets, localModelSecrets] = await Promise.all([
    Promise.all(
      homes.map((home) => savedSecretValuesAsync(home, LOCAL_INSTANCE)),
    ),
    Promise.all(homes.map((home) => localmodelsSecretValues(home))),
  ]);
  const keys = [
    ...new Set([
      ...providerSecrets.flat(),
      ...localModelSecrets.flat(),
      ...(options.extraSecrets ?? []),
    ]),
  ]
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  const withoutHome = homeRedactor(options.userHome ?? os.homedir());

  return (text: string): string => {
    let sanitized = text;
    for (const key of keys) {
      sanitized = sanitized.replaceAll(key, "[REDACTED]");
    }
    sanitized = withoutHome(redactServiceLogText(redactDiagnostics(sanitized)));
    sanitized = sanitized.replace(URL_CREDENTIALS_RE, "$1[REDACTED]@");
    sanitized = sanitized.replace(
      NON_HOME_SENSITIVE_PATH_RE,
      "[REDACTED_PATH]",
    );
    return sanitized;
  };
}

function redactDiagnosticValueSync(
  value: unknown,
  redactText: (input: string) => string,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactDiagnosticValueSync(item, redactText, seen),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[redactText(k)] = redactDiagnosticValueSync(v, redactText, seen);
  }
  return out;
}

/**
 * Recursively redacts a structured diagnostic payload BEFORE JSON serialization
 * so raw secrets containing quotes, backslashes, newlines, or Unicode characters,
 * Windows backslash/UNC paths, and non-home absolute paths are matched against
 * their unescaped plaintext values and never slip past JSON escaping.
 */
export async function redactDiagnosticValue(
  value: unknown,
  options: DiagnosticPayloadRedactionOptions,
): Promise<unknown> {
  const redactText = await buildDiagnosticTextRedactor(options);
  return redactDiagnosticValueSync(value, redactText, new WeakSet<object>());
}

/**
 * Redacts standalone diagnostic payloads (such as Resource Manager exports)
 * using the exact same full secret pipeline as `collectDiagnostics`: saved
 * provider keys, localmodels secret files, service log redaction, diagnostic
 * patterns, home directory masking, URL credentials, and non-home sensitive paths.
 */
export async function redactDiagnosticPayloadText(
  text: string,
  options: DiagnosticPayloadRedactionOptions,
): Promise<string> {
  const redactText = await buildDiagnosticTextRedactor(options);
  return redactText(text);
}

// Writes linger-diagnostics-<time>.zip with every text redacted and
// returns its path, entries and size.
export const collectDiagnostics = async (
  options: DiagnosticsOptions,
): Promise<PreparedDiagnostics> => {
  const zip = new ZipFile();
  const added = new Set<string>();
  const homes = [...new Set(options.homes.map((home) => path.resolve(home)))];
  // The saved keys themselves, wherever a service printed them. Sort longest
  // first so a shorter key never shadows a longer key containing it.
  const keys = [
    ...new Set([
      ...homes.flatMap((home) => savedSecretValues(home, LOCAL_INSTANCE)),
      ...(
        await Promise.all(homes.map((home) => localmodelsSecretValues(home)))
      ).flat(),
    ]),
  ].sort((a, b) => b.length - a.length);
  const withoutHome = homeRedactor(options.userHome ?? os.homedir());
  let remainingTotalBytes = MAX_TOTAL_DIAGNOSTICS_BYTES;
  const addText = (
    entry: string,
    text: string,
    options?: { readonly enforceBudget?: boolean },
  ): boolean => {
    if (added.has(entry)) return false;
    for (const key of keys) text = text.replaceAll(key, "[REDACTED]");
    const redacted = Buffer.from(
      withoutHome(redactServiceLogText(redactDiagnostics(text))),
      "utf8",
    );
    if (options?.enforceBudget) {
      if (redacted.byteLength > remainingTotalBytes) return false;
      remainingTotalBytes -= redacted.byteLength;
    }
    added.add(entry);
    zip.addBuffer(redacted, entry);
    return true;
  };
  const files: Array<{ item: DiagnosticsFile; root: string }> = (
    await desktopFiles(options.userData)
  ).map((item) => ({
    item,
    root: options.userData,
  }));
  let v2UpdateSummary: Record<string, unknown> | undefined;
  for (const [index, home] of homes.entries()) {
    const prefix = index === 0 ? "linger-home" : `linger-home-${index + 1}`;
    for (const item of await installationFiles(home, prefix)) {
      files.push({ item, root: home });
    }
    if (!v2UpdateSummary) {
      const readBoundedJsonBelow = async <T>(
        file: string,
        parse: (value: unknown) => T,
      ): Promise<T | undefined> => {
        if (!(await hasNoSymlinkBelow(home, file))) return undefined;
        const raw = await readBoundedRegularFile(file, MAX_STATE_JSON_BYTES);
        if (!raw) return undefined;
        return parse(JSON.parse(raw));
      };
      const [current, denylist, rollbacks] = await Promise.all([
        readBoundedJsonBelow(
          path.join(home, "state", "current.json"),
          parseReleasePointer,
        ).catch(() => undefined),
        readBoundedJsonBelow(
          path.join(home, "state", "denylist.json"),
          parseDenylistState,
        ).catch(() => undefined),
        readRollbackHistory(home, 5).catch(() => []),
      ]);
      if (
        current ||
        (denylist && denylist.entries.length > 0) ||
        rollbacks.length > 0
      ) {
        v2UpdateSummary = {
          ...(current ? { currentVersion: current.appVersion } : {}),
          denylistedVersions:
            denylist?.entries.map((entry) => entry.appVersion) ?? [],
          recentRollbacks: rollbacks.map((record) => ({
            timestamp: record.timestamp,
            failedVersion: record.failedVersion,
            restoredVersion: record.restoredVersion,
            stage: record.stage,
            failedServices: record.failedServices,
            reason: redactServiceLogText(record.reason),
            dbRestored: record.dbRestored,
            ...(record.manualRecoveryRequired
              ? { manualRecoveryRequired: true }
              : {}),
          })),
        };
      }
    }
  }
  const cappedFiles = files.slice(0, MAX_DIAGNOSTICS_FILES);
  const skippedByCount = files.length - cappedFiles.length;
  addText(
    "summary.json",
    JSON.stringify(
      {
        ...options.summary,
        ...(v2UpdateSummary ? { v2Update: v2UpdateSummary } : {}),
        os: `${os.type()} ${os.release()} ${os.arch()}`,
        homes,
        files: cappedFiles.map(({ item }) => item.entry),
        ...(skippedByCount > 0 ? { omittedFiles: skippedByCount } : {}),
      },
      null,
      2,
    ),
  );
  for (const { item, root } of cappedFiles) {
    if (remainingTotalBytes <= 0) break;
    try {
      if (!(await isFileBelow(root, item.file))) continue;
      const cap = Math.min(
        item.maxBytes ?? MAX_FILE_BYTES,
        remainingTotalBytes,
      );
      addText(item.entry, await readTail(item.file, cap), {
        enforceBudget: true,
      });
    } catch (error) {
      addText(`${item.entry}.error.txt`, String(error), {
        enforceBudget: true,
      });
    }
  }
  zip.end();
  const stamp = (options.now ?? new Date())
    .toISOString()
    .replace(/\..*$/, "")
    .replaceAll(/[-:]/g, "")
    .replace("T", "-");
  const target = path.join(options.output, `linger-diagnostics-${stamp}.zip`);
  const partial = `${target}.${randomBytes(4).toString("hex")}.partial`;
  await mkdir(options.output, { recursive: true });
  try {
    await pipeline(
      zip.outputStream,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    await rename(partial, target);
  } finally {
    await rm(partial, { force: true });
  }
  return {
    file: target,
    entries: [...added],
    bytes: (await stat(target)).size,
  };
};

export interface DiagnosticsModuleOptions {
  readonly userData: string;
  readonly logs: string;
  // The default LINGER_HOME.
  readonly home: string;
  readonly version: string;
  // Where saved bundles go, normally Downloads.
  readonly output: () => string;
  readonly openFolder: (folder: string) => Promise<string>;
  readonly showFile: (file: string) => void;
  // Where a bundle waits for consent; deleted once sent or declined.
  readonly outbox: string;
}

// "Show Logs", "Save Diagnostics" and "Send Diagnostics" for the setup
// page, the start failure page and the tray.
export class DiagnosticsModule implements Module {
  readonly name = "Diagnostics";
  readonly dependsOn: readonly string[] = [];
  readonly stopDependsOn = ["LocalServer", "ComputerDaemon", "Status"];
  readonly #options: DiagnosticsModuleOptions;
  #ctx: ModuleContext | undefined;
  #saving: Promise<string> | undefined;
  #outboxCleanup: Promise<void> | undefined;
  readonly sender: DiagnosticsSender;

  constructor(options: DiagnosticsModuleOptions) {
    this.#options = options;
    this.sender = new DiagnosticsSender({
      endpoint: () => this.uploadUrl(),
      prepare: async () => {
        await this.#outboxCleanup;
        const existingOutbox = await lstat(options.outbox).catch(
          () => undefined,
        );
        if (
          existingOutbox &&
          (existingOutbox.isSymbolicLink() || !existingOutbox.isDirectory())
        ) {
          throw new Error(
            "Diagnostics outbox path must be a regular directory",
          );
        }
        await mkdir(options.outbox, { recursive: true, mode: 0o700 });
        return this.#collect(options.outbox);
      },
      upload: (endpoint, bundle, onProgress) =>
        uploadDiagnostics({
          endpoint,
          file: bundle.file,
          bytes: bundle.bytes,
          client: {
            version: options.version,
            platform: `${process.platform}-${process.arch}`,
          },
          onProgress,
        }),
      discard: (file) => rm(file, { force: true }),
      onChange: (state) => {
        if (state.phase === "sent")
          this.#ctx?.log.info("diagnostics.sent", {
            host: state.host,
            report_id: state.reportId,
          });
        if (state.phase === "failed")
          this.#ctx?.log.warn("diagnostics.send_failed", {
            error: state.error,
          });
        this.#ctx?.bus.emit("diagnostics.changed");
      },
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    // Remove any bundle left behind by a previous interrupted send off the
    // synchronous startup critical path; `sender.prepare` and `stop()` wait
    // on this promise so there is no race with a new send or teardown.
    const cleanup = rm(this.#options.outbox, {
      recursive: true,
      force: true,
    }).catch((error: unknown) => {
      ctx.log.warn("diagnostics.outbox_cleanup_failed", {
        error: String(error),
      });
    });
    this.#outboxCleanup = cleanup.finally(() => {
      if (this.#outboxCleanup === cleanup) this.#outboxCleanup = undefined;
    });
  }

  // The receiver Send Diagnostics uploads to; none hides it.
  uploadUrl(): string | undefined {
    const config = this.#ctx?.config.get();
    return config && diagnosticsUploadUrl(config);
  }

  async stop(): Promise<void> {
    await this.#outboxCleanup;
    await this.sender.cancel().catch(() => undefined);
  }

  // Opens the log folder in Explorer, Finder or the file manager.
  async openLogs(): Promise<void> {
    const error = await this.#options.openFolder(this.#options.logs);
    if (error) throw new Error(`Couldn't open ${this.#options.logs}: ${error}`);
  }

  // Reads and redacts the tail of recent desktop/daemon log files for one-click
  // clipboard copy from the tray menu. Returns null when no log entries exist.
  async readRecentLogs(maxBytes = 24_000): Promise<string | null> {
    const logsDir = path.resolve(this.#options.logs);
    const local =
      this.#optionalModule<LocalServerStatusReader>("LocalServer")?.status();
    const homes = [
      ...new Set(
        [this.#options.home, ...(local ? [local.location.path] : [])].map((h) =>
          path.resolve(h),
        ),
      ),
    ];
    return readRecentRedactedLogs({
      logsDir,
      homes,
      maxBytes,
    });
  }

  // Saves the bundle and shows it in its folder; one at a time.
  save(): Promise<string> {
    this.#saving ??= this.#save().finally(() => {
      this.#saving = undefined;
    });
    return this.#saving;
  }

  async #save(): Promise<string> {
    const { file } = await this.#collect(this.#options.output());
    this.#ctx?.log.info("diagnostics.saved", { file });
    this.#options.showFile(file);
    return file;
  }

  #collect(output: string): Promise<PreparedDiagnostics> {
    const local =
      this.#optionalModule<LocalServerStatusReader>("LocalServer")?.status();
    const daemon = this.#optionalModule<ComputerDaemonModule>("ComputerDaemon");
    const status = this.#optionalModule<StatusModule>("Status")?.current();
    const config = this.#ctx?.config.get();
    return collectDiagnostics({
      userData: this.#options.userData,
      homes: [this.#options.home, ...(local ? [local.location.path] : [])],
      output,
      summary: {
        version: this.#options.version,
        platform: `${process.platform}-${process.arch}`,
        serverUrl: config?.serverUrl,
        computerId: config?.computerId,
        status,
        daemon: daemon && {
          runtime: daemon.state(),
          connection: daemon.connection(),
          running: daemon.running(),
          failure: daemon.failure(),
        },
        localServer: local && {
          phase: local.phase,
          step: local.step,
          ...(local.installerStage ? { stage: local.installerStage } : {}),
          ...(local.errorCode ? { errorCode: local.errorCode } : {}),
          ...(local.errorCauseCode
            ? { errorCauseCode: local.errorCauseCode }
            : {}),
          message: local.message,
          origin: local.origin,
        },
      },
    });
  }

  #optionalModule<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx?.get<T>(name);
    } catch {
      return undefined;
    }
  }
}
