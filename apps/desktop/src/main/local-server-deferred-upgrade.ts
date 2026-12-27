import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ModuleContext } from "./modules.js";
import { prestageRuntimeFromUpdateBundle } from "./runtime-staging.js";

export function resolveStagedInstallerDirectory(
  stagedBundle: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32"
    ? path.join(stagedBundle, "resources", "app", "dist", "installer")
    : path.join(
        stagedBundle,
        "Contents",
        "Resources",
        "app",
        "dist",
        "installer",
      );
}

export async function prepareUpdateSharedNode<TBundle>(options: {
  readonly installerDirectory: string;
  readonly isWindows: boolean;
  readonly signal: AbortSignal;
  readonly ctx: ModuleContext | undefined;
  readonly readBundledRuntime: (installerDirectory: string) => Promise<TBundle>;
  readonly resolveSharedNodeSpec: (
    bundle: TBundle,
    isWindows: boolean,
  ) => { readonly version: string; readonly sha256: string } | undefined;
  readonly resolveBundledNodePath: (
    isWindows: boolean,
    installerDirectory: string,
  ) => string | undefined;
  readonly desktopNodeDirectory: (version: string) => string;
  readonly copySharedNode: (
    source: string,
    directory: string,
    relativeBinary: string,
    sha256: string,
    isWindows: boolean,
    signal: AbortSignal,
  ) => Promise<boolean>;
}): Promise<void> {
  options.signal.throwIfAborted();
  const bundle = await options.readBundledRuntime(options.installerDirectory);
  options.signal.throwIfAborted();
  const spec = options.resolveSharedNodeSpec(bundle, options.isWindows);
  if (!spec) return;
  const source = options.resolveBundledNodePath(
    options.isWindows,
    options.installerDirectory,
  );
  if (!source) return;
  const directory = options.desktopNodeDirectory(spec.version);
  const relativeBinary = options.isWindows
    ? "node.exe"
    : path.join("bin", "node");
  if (existsSync(path.join(directory, relativeBinary))) return;
  const startedAt = Date.now();
  const copied = await options.copySharedNode(
    source,
    directory,
    relativeBinary,
    spec.sha256,
    options.isWindows,
    options.signal,
  );
  if (copied) {
    options.ctx?.log.info("local_server.update_node_prepared", {
      version: spec.version,
      ms: Date.now() - startedAt,
    });
  }
}

export async function resolveUpdateSourceArchive(options: {
  readonly installerDirectory: string;
  readonly target: string;
  readonly readTeamhubBinaries: (
    dir: string,
  ) => Promise<
    | { readonly target?: string; readonly sourceArchiveSha256?: string }
    | undefined
  >;
  readonly readBundledRuntime: (
    installerDirectory: string,
  ) => Promise<
    | { readonly target?: string; readonly sourceArchiveSha256?: string }
    | undefined
  >;
}): Promise<{ archiveFile: string; sha256: string } | undefined> {
  const entries = await readdir(
    path.join(options.installerDirectory, "source"),
    { withFileTypes: true },
  ).catch(() => undefined);
  const archives = entries?.filter(
    (entry) =>
      entry.isFile() &&
      !entry.name.startsWith(".") &&
      !entry.name.endsWith(".partial") &&
      entry.name.endsWith(".tar.gz"),
  );
  if (archives?.length !== 1) return undefined;
  const [teamhubManifest, runtimeManifest] = await Promise.all([
    options
      .readTeamhubBinaries(
        path.join(
          options.installerDirectory,
          "native",
          `teamhub-${options.target}`,
        ),
      )
      .catch(() => undefined),
    options.readBundledRuntime(options.installerDirectory),
  ]);
  const teamhubDigest =
    teamhubManifest?.target === options.target
      ? teamhubManifest.sourceArchiveSha256
      : undefined;
  const runtimeDigest =
    runtimeManifest?.target === options.target &&
    typeof runtimeManifest.sourceArchiveSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(runtimeManifest.sourceArchiveSha256)
      ? runtimeManifest.sourceArchiveSha256
      : undefined;
  if (!teamhubDigest && !runtimeDigest) return undefined;
  if (teamhubDigest && runtimeDigest && teamhubDigest !== runtimeDigest) {
    return undefined;
  }
  return {
    archiveFile: archives[0]!.name,
    sha256: (teamhubDigest ?? runtimeDigest)!,
  };
}

export interface DetachedWorkSnapshot {
  readonly activeWork: number;
  readonly attachedVersion?: string;
  readonly pendingBinaryRotation?: boolean;
}

export interface DeferredSourceUpgradeOptions {
  readonly waitForActiveDetachedWork?: () => Promise<DetachedWorkSnapshot>;
  readonly onDeferredSourceUpgrade?: (info: {
    readonly runningVersion?: string;
    readonly targetVersion: string;
  }) => void;
  /** Staged runtime env vars (`LINGER_COMPUTER_TOOLS_DIR`, `LINGER_TOOLS_NODE_PATH`, `LINGER_WINDOWS_RUNTIME_DIR`) forwarded to installer/inspect child processes. */
  readonly stagedRuntimeEnv?: () => Readonly<Record<string, string>>;
}

export async function executeDeferredSourceUpgrade<TRecord>(options: {
  readonly suspendRecovery: (reason: string) => Promise<() => void>;
  readonly readRecord: () => Promise<TRecord | undefined>;
  readonly hasSourceUpdate: (record: TRecord) => boolean;
  readonly getPhase: () => string;
  readonly setPending: (pending: boolean) => void;
  readonly runResume: (record: TRecord) => Promise<void>;
}): Promise<void> {
  const release = await options.suspendRecovery("deferred_source_upgrade");
  try {
    const record = await options.readRecord();
    if (!record) {
      options.setPending(false);
      return;
    }
    options.setPending(false);
    try {
      await options.runResume(record);
    } catch (error) {
      options.setPending(true);
      throw error;
    }
    const latest = await options.readRecord();
    if (
      options.getPhase() !== "ready" ||
      (latest !== undefined && options.hasSourceUpdate(latest))
    ) {
      options.setPending(true);
      throw new Error(
        "Deferred local server upgrade did not reach ready on the new version.",
      );
    }
  } finally {
    release();
  }
}

export async function tryDeferSourceUpdateOnActiveWork(options: {
  readonly allowDeferSourceUpdate: boolean | undefined;
  readonly waitForActiveDetachedWork:
    | (() => Promise<DetachedWorkSnapshot>)
    | undefined;
  readonly onDeferredSourceUpgrade:
    | DeferredSourceUpgradeOptions["onDeferredSourceUpgrade"]
    | undefined;
  readonly origin: string;
  readonly home: string;
  readonly recordVersion: string | undefined;
  readonly targetVersion: string;
  readonly startedAt: number;
  readonly signal: AbortSignal;
  readonly ctx: ModuleContext | undefined;
  readonly isReachable: (origin: string) => Promise<boolean>;
  readonly onDeferredReady: (origin: string, home: string) => Promise<void>;
}): Promise<boolean> {
  if (
    options.allowDeferSourceUpdate === false ||
    !options.waitForActiveDetachedWork
  ) {
    return false;
  }
  const detached = await options
    .waitForActiveDetachedWork()
    .catch((): DetachedWorkSnapshot => ({ activeWork: 0 }));
  options.signal.throwIfAborted();
  if (
    detached.activeWork <= 0 ||
    !(await options.isReachable(options.origin))
  ) {
    return false;
  }
  options.signal.throwIfAborted();
  await options.onDeferredReady(options.origin, options.home);
  options.signal.throwIfAborted();
  const runningVersion = options.recordVersion ?? detached.attachedVersion;
  options.ctx?.log.info("local_server.source_update_deferred", {
    active_work: detached.activeWork,
    from_version: runningVersion,
    target_version: options.targetVersion,
    ms: Date.now() - options.startedAt,
  });
  options.onDeferredSourceUpgrade?.({
    ...(runningVersion ? { runningVersion } : {}),
    targetVersion: options.targetVersion,
  });
  return true;
}

export async function prestageBundledToolAndRuntime<
  TTool extends { readonly sha256: string },
>(options: {
  readonly home: string;
  readonly installerDirectory: string;
  readonly stagedBundle: string;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
  readonly ctx: ModuleContext | undefined;
  readonly preStagedLocalmodelsKeys: Set<string>;
  readonly preStagedNativeComponentKeys: Set<string>;
  readonly readDistributionArtifactKeys: (file: string) => Promise<
    | {
        readonly localmodelsKeys: readonly string[];
        readonly nativeComponentKeys: readonly string[];
      }
    | undefined
  >;
  readonly readPublishedTool: (file: string) => Promise<TTool | undefined>;
  readonly shouldPrepareTool?: () => Promise<boolean>;
  readonly requirePublishedTool?: boolean;
  readonly onPrepareToolError?: (error: unknown) => Promise<void> | void;
  readonly ensureTool: (
    home: string,
    source: TTool,
    distributionFile: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly prepareTasks: readonly Promise<void>[];
}): Promise<void> {
  const prepareTool = async (): Promise<void> => {
    const distributionFile = path.join(
      options.installerDirectory,
      "distribution.json",
    );
    const stagedKeys =
      await options.readDistributionArtifactKeys(distributionFile);
    if (stagedKeys) {
      for (const key of stagedKeys.localmodelsKeys) {
        options.preStagedLocalmodelsKeys.add(key);
      }
      for (const key of stagedKeys.nativeComponentKeys) {
        options.preStagedNativeComponentKeys.add(key);
      }
    }
    if (options.shouldPrepareTool && !(await options.shouldPrepareTool())) {
      return;
    }
    try {
      const source = await options.readPublishedTool(distributionFile);
      if (!source) {
        if (options.requirePublishedTool) {
          throw new Error("Missing LocalModels distribution");
        }
        return;
      }
      const startedAt = Date.now();
      await options.ensureTool(
        options.home,
        source,
        distributionFile,
        options.signal,
      );
      options.ctx?.log.info("local_server.update_tool_prepared", {
        sha256: source.sha256.slice(0, 12),
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      options.signal.throwIfAborted();
      await options.onPrepareToolError?.(error);
      throw error;
    }
  };
  const results = await Promise.allSettled([
    prepareTool(),
    ...options.prepareTasks,
    prestageRuntimeFromUpdateBundle({
      home: options.home,
      stagedBundle: options.stagedBundle,
      platform: options.platform,
      signal: options.signal,
    }),
  ]);
  options.signal.throwIfAborted();
  const rejected = results.find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
}
