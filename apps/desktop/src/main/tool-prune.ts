import { chmod, lstat, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { pinnedNativeComponentKeys } from "@linger/local-installation/native-dependencies";
import { foldersInUse } from "@linger/local-installation/native-process";

const SHA256_RE = /^[a-f0-9]{64}$/;
const COMPONENT_KEY_RE = /^(?:[a-f0-9]{64}(?:-utf8)?|[a-f0-9]{128})$/;
const EMBEDDED_HEX_RE = /\b[a-f0-9]{64}(?:-utf8)?\b|\b[a-f0-9]{128}\b/g;
const VERIFIED_STAMP_SUFFIX = ".verified.json";
const MAX_STATE_FILE_BYTES = 256 * 1024;

export type ToolKeySource = Iterable<string> | (() => Iterable<string>);

export interface DistributionArtifactKeys {
  readonly localmodelsKeys: readonly string[];
  readonly nativeComponentKeys: readonly string[];
}

export interface PruneToolArtifactsOptions {
  readonly home: string;
  readonly distributionFile: string;
  readonly stagedLocalmodelsKeys?: ToolKeySource;
  readonly stagedNativeComponentKeys?: ToolKeySource;
  readonly pinnedComponentKeys?: readonly string[];
  readonly environment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly findFoldersInUse?: (
    folders: readonly string[],
  ) => Promise<Set<string>>;
  readonly removeDirectory?: (folder: string) => Promise<void>;
  readonly log?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn?: (event: string, data?: Record<string, unknown>) => void;
  };
}

export interface PruneToolArtifactsResult {
  readonly removedLocalmodels: readonly string[];
  readonly removedNativeComponents: readonly string[];
}

function addNativeKeyVariants(target: Set<string>, sha256: unknown): void {
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return;
  target.add(sha256);
  target.add(`${sha256}-utf8`);
}

function addSourceArrayKeys(target: Set<string>, list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    addNativeKeyVariants(target, (item as { sha256?: unknown }).sha256);
  }
}

export async function readDistributionArtifactKeys(
  distributionFile: string,
): Promise<DistributionArtifactKeys | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(distributionFile, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as {
    readonly localmodelsTool?: { readonly sha256?: unknown };
    readonly nativeSources?: unknown;
    readonly voiceTools?: unknown;
  };
  const localmodelsKeys = new Set<string>();
  const toolSha = record.localmodelsTool?.sha256;
  if (typeof toolSha === "string" && SHA256_RE.test(toolSha)) {
    localmodelsKeys.add(toolSha);
  }
  const nativeComponentKeys = new Set<string>();
  addSourceArrayKeys(nativeComponentKeys, record.nativeSources);
  addSourceArrayKeys(nativeComponentKeys, record.voiceTools);
  return {
    localmodelsKeys: [...localmodelsKeys],
    nativeComponentKeys: [...nativeComponentKeys],
  };
}

async function collectHashesFromFile(
  file: string,
  target: Set<string>,
): Promise<void> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_STATE_FILE_BYTES) return;
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(EMBEDDED_HEX_RE)) {
      const value = match[0];
      target.add(value);
      if (value.endsWith("-utf8")) {
        target.add(value.slice(0, -"-utf8".length));
      } else if (value.length === 64) {
        target.add(`${value}-utf8`);
      }
    }
  } catch {
    // Missing or unreadable metadata files are ignored.
  }
}

async function collectHashesFromDirectory(
  directory: string,
  target: Set<string>,
  depth: number,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isFile()) {
      await collectHashesFromFile(fullPath, target);
    } else if (entry.isDirectory() && depth > 0) {
      await collectHashesFromDirectory(fullPath, target, depth - 1);
    }
  }
}

async function collectReferencedLocalmodelsKeys(
  home: string,
): Promise<Set<string>> {
  const referenced = new Set<string>();
  const runtimeRoot = path.join(home, "runtime", "localmodels");
  await collectHashesFromFile(
    path.join(runtimeRoot, "state", "plan.json"),
    referenced,
  );
  await collectHashesFromFile(
    path.join(runtimeRoot, "tools", "owned.json"),
    referenced,
  );
  await collectHashesFromDirectory(
    path.join(runtimeRoot, "state", "deployments"),
    referenced,
    2,
  );
  await collectHashesFromDirectory(
    path.join(runtimeRoot, "models", "deployments"),
    referenced,
    2,
  );
  return referenced;
}

async function collectReferencedProcessKeys(
  home: string,
): Promise<Set<string>> {
  const referenced = new Set<string>();
  await collectHashesFromDirectory(
    path.join(home, "native", "processes"),
    referenced,
    0,
  );
  let instances;
  try {
    instances = await readdir(path.join(home, "instances"), {
      withFileTypes: true,
    });
  } catch {
    return referenced;
  }
  for (const entry of instances) {
    if (!entry.isDirectory()) continue;
    await collectHashesFromDirectory(
      path.join(home, "instances", entry.name, "native", "processes"),
      referenced,
      0,
    );
  }
  return referenced;
}

function collectEnvironmentLocalmodelsOverrides(
  environment: NodeJS.ProcessEnv | undefined,
): { readonly ok: boolean; readonly keys: Set<string> } {
  const keys = new Set<string>();
  const raw = environment?.LINGER_LOCALMODELS_TOOL_JSON?.trim();
  if (!raw) return { ok: true, keys };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, keys };
    }
    const sha256 = (parsed as { readonly sha256?: unknown }).sha256;
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
      return { ok: false, keys };
    }
    keys.add(sha256);
    return { ok: true, keys };
  } catch {
    return { ok: false, keys };
  }
}

function collectEnvironmentComponentOverrides(
  environment: NodeJS.ProcessEnv | undefined,
): { readonly ok: boolean; readonly keys: Set<string> } {
  const keys = new Set<string>();
  if (!environment) return { ok: true, keys };
  for (const name of [
    "LINGER_NATIVE_DEPENDENCIES_JSON",
    "LINGER_NATIVE_VOICE_TOOLS_JSON",
  ] as const) {
    const raw = environment[name];
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { ok: false, keys };
      addSourceArrayKeys(keys, parsed);
    } catch {
      return { ok: false, keys };
    }
  }
  return { ok: true, keys };
}

function readKeySource(source: ToolKeySource | undefined): Set<string> {
  if (!source) return new Set();
  const values = typeof source === "function" ? source() : source;
  return new Set(values);
}

function keySourceHas(source: ToolKeySource | undefined, key: string): boolean {
  if (!source) return false;
  const values = typeof source === "function" ? source() : source;
  if (values instanceof Set) return values.has(key);
  for (const item of values) {
    if (item === key) return true;
  }
  return false;
}

// Verified localmodels kits are sealed read-only (0o500 dirs / 0o400 files on
// POSIX, read-only attribute on Windows). Restore write permissions top-down
// before rm() while verifying every entry with lstat so symlinks are never
// followed or chmodded.
async function makeTreeWritableNoFollow(
  currentPath: string,
  isRoot = false,
): Promise<boolean> {
  let info;
  try {
    info = await lstat(currentPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return !isRoot;
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    if (isRoot) {
      throw new Error("Refusing to prune symbolic link target");
    }
    return true;
  }
  if (info.isDirectory()) {
    if (process.platform === "win32") {
      await chmod(currentPath, 0o700).catch(() => undefined);
    } else {
      await chmod(currentPath, 0o700);
    }
    const names = await readdir(currentPath);
    for (const name of names) {
      await makeTreeWritableNoFollow(path.join(currentPath, name), false);
    }
    return true;
  }
  if (isRoot) {
    throw new Error("Refusing to prune non-directory cache entry");
  }
  if (info.isFile()) {
    await chmod(currentPath, 0o600);
  }
  return true;
}

async function pruneHashDirectory(options: {
  readonly parent: string;
  readonly area: "localmodels" | "native_components";
  readonly keyPattern: RegExp;
  readonly protectedKeys: ReadonlySet<string>;
  readonly stagedKeys?: ToolKeySource;
  readonly signal?: AbortSignal;
  readonly findFoldersInUse: (
    folders: readonly string[],
  ) => Promise<Set<string>>;
  readonly removeDirectory: (folder: string) => Promise<void>;
  readonly log?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn?: (event: string, data?: Record<string, unknown>) => void;
  };
}): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(options.parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const existingNames = new Set(entries.map((entry) => entry.name));
  const candidates: string[] = [];
  const orphanStamps: { readonly file: string; readonly key: string }[] = [];

  for (const entry of entries) {
    if (entry.isDirectory() && options.keyPattern.test(entry.name)) {
      if (
        !options.protectedKeys.has(entry.name) &&
        !keySourceHas(options.stagedKeys, entry.name)
      ) {
        candidates.push(path.join(options.parent, entry.name));
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(VERIFIED_STAMP_SUFFIX)) {
      const key = entry.name.slice(0, -VERIFIED_STAMP_SUFFIX.length);
      if (
        options.keyPattern.test(key) &&
        !options.protectedKeys.has(key) &&
        !keySourceHas(options.stagedKeys, key) &&
        !existingNames.has(key) &&
        !existingNames.has(`${key}.partial`)
      ) {
        orphanStamps.push({
          file: path.join(options.parent, entry.name),
          key,
        });
      }
    }
  }

  for (const stamp of orphanStamps) {
    if (options.signal?.aborted) return [];
    if (keySourceHas(options.stagedKeys, stamp.key)) continue;
    await rm(stamp.file, { force: true }).catch(() => undefined);
  }

  if (!candidates.length) return [];
  const inUse = await options.findFoldersInUse(candidates);
  if (options.signal?.aborted) return [];

  const removed: string[] = [];
  for (const folder of candidates) {
    if (options.signal?.aborted) break;
    const key = path.basename(folder);
    // Re-check live staged keys after the async process scan so a concurrent
    // prepareUpdateTool cannot lose a newly staged cache directory.
    if (keySourceHas(options.stagedKeys, key)) continue;
    if (inUse.has(folder)) {
      options.log?.info("local_server.tool_in_use", {
        area: options.area,
        key: key.slice(0, 12),
      });
      continue;
    }
    try {
      const existed = await makeTreeWritableNoFollow(folder, true);
      if (!existed) continue;
      await options.removeDirectory(folder);
    } catch (error) {
      options.log?.warn?.("local_server.tool_prune_failed", {
        area: options.area,
        key: key.slice(0, 12),
        error: String(error),
      });
      continue;
    }
    await rm(`${folder}${VERIFIED_STAMP_SUFFIX}`, { force: true }).catch(
      () => undefined,
    );
    removed.push(key);
  }
  if (removed.length) {
    options.log?.info("local_server.tools_pruned", {
      area: options.area,
      count: removed.length,
    });
  }
  return removed;
}

/**
 * Prunes obsolete content-addressed caches under `tools/localmodels/` and
 * `tools/native/components/` (plus matching `.verified.json` stamps) while
 * keeping active distribution pins, staged update pins, package-pinned
 * toolchains, deployment/process-referenced hashes, and any folder currently
 * held open by a live process (`foldersInUse`).
 */
export async function pruneStaleToolArtifacts(
  options: PruneToolArtifactsOptions,
): Promise<PruneToolArtifactsResult> {
  if (options.signal?.aborted) {
    return { removedLocalmodels: [], removedNativeComponents: [] };
  }
  const active = await readDistributionArtifactKeys(options.distributionFile);
  if (!active || options.signal?.aborted) {
    return { removedLocalmodels: [], removedNativeComponents: [] };
  }

  const findFoldersInUse = options.findFoldersInUse ?? foldersInUse;
  const removeDirectory =
    options.removeDirectory ??
    ((folder: string) => rm(folder, { recursive: true, force: true }));

  let removedLocalmodels: string[] = [];
  const envLocalmodelsOverrides = collectEnvironmentLocalmodelsOverrides(
    options.environment,
  );
  if (active.localmodelsKeys.length > 0 && envLocalmodelsOverrides.ok) {
    const referencedLocalmodels = await collectReferencedLocalmodelsKeys(
      options.home,
    );
    const protectedLocalmodels = new Set<string>([
      ...active.localmodelsKeys,
      ...readKeySource(options.stagedLocalmodelsKeys),
      ...envLocalmodelsOverrides.keys,
      ...referencedLocalmodels,
    ]);
    removedLocalmodels = await pruneHashDirectory({
      parent: path.join(options.home, "tools", "localmodels"),
      area: "localmodels",
      keyPattern: SHA256_RE,
      protectedKeys: protectedLocalmodels,
      stagedKeys: options.stagedLocalmodelsKeys,
      signal: options.signal,
      findFoldersInUse,
      removeDirectory,
      log: options.log,
    });
  }

  let removedNativeComponents: string[] = [];
  const envOverrides = collectEnvironmentComponentOverrides(
    options.environment,
  );
  if (
    !options.signal?.aborted &&
    active.nativeComponentKeys.length > 0 &&
    envOverrides.ok
  ) {
    const referencedProcesses = await collectReferencedProcessKeys(
      options.home,
    );
    const protectedComponents = new Set<string>([
      ...active.nativeComponentKeys,
      ...readKeySource(options.stagedNativeComponentKeys),
      ...(options.pinnedComponentKeys ?? pinnedNativeComponentKeys()),
      ...envOverrides.keys,
      ...referencedProcesses,
    ]);
    removedNativeComponents = await pruneHashDirectory({
      parent: path.join(options.home, "tools", "native", "components"),
      area: "native_components",
      keyPattern: COMPONENT_KEY_RE,
      protectedKeys: protectedComponents,
      stagedKeys: options.stagedNativeComponentKeys,
      signal: options.signal,
      findFoldersInUse,
      removeDirectory,
      log: options.log,
    });
  }

  return { removedLocalmodels, removedNativeComponents };
}
