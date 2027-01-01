import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream";

import {
  ATTACH_CONNECT_TIMEOUT_MS,
  ATTACH_STATUS_TIMEOUT_MS,
  DAEMON_FEATURES,
  DESKTOP_BRIDGE_PROTOCOL_VERSION,
  DESKTOP_BRIDGE_SOCKET_NAME,
  DESKTOP_BRIDGE_TOKEN_NAME,
  DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX,
  DETACH_FLUSH_TIMEOUT_MS,
  MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION,
  SPAWN_SOCKET_CONNECT_TIMEOUT_MS,
  STOP_GRACE_MS,
  attachDesktopBridgeSocket,
  canonicalPath,
  canonicalPathForComparison,
  childPidProp,
  computeFileSha256,
  defaultEffectiveUid,
  desktopBridgeSocketPath,
  desktopBridgeTokenPath,
  flushDetachAndClose,
  isSafeExecutablePath,
  isSafeKillableChildPid,
  isWindowsNamedPipePath,
  parseStatusFrame,
  positiveChildPid,
  readDesktopBridgeToken,
  validatePrivateSocketPath,
  type AttachDesktopSocket,
  type AttachDesktopSocketOptions,
  type DaemonChild,
  type DaemonRestartResult,
  type DesktopBridgeRuntimeProxy,
  type DesktopBridgeSocketPathOptions,
  type ParsedDaemonStatus,
  type PrivateSocketValidation,
} from "./computer-daemon-bridge.js";
import {
  isDesktopBridgeSocketReachable,
  probeDaemonInstanceLeaseState,
} from "./daemon-lease-probe.js";
import {
  canSafelySignalAttachedProcess,
  captureAttachedProcessIdentity,
  isProcessExited,
  probeAttachedProcessExit,
  readDaemonOwnerFile,
  signalProcess,
  type AttachedDaemonProcessIdentity,
  type DaemonOwnerRecord,
} from "./daemon-process-exit.js";
import {
  GO_CRASH,
  LOG_RECORD,
  readDetachedLogReason,
} from "./computer-daemon-log.js";
export { readDetachedLogReason } from "./computer-daemon-log.js";
export {
  ATTACH_CONNECT_TIMEOUT_MS,
  ATTACH_STATUS_TIMEOUT_MS,
  DAEMON_FEATURES,
  DESKTOP_BRIDGE_PROTOCOL_VERSION,
  DESKTOP_BRIDGE_SOCKET_NAME,
  DESKTOP_BRIDGE_TOKEN_NAME,
  DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX,
  DETACH_FLUSH_TIMEOUT_MS,
  MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION,
  SPAWN_SOCKET_CONNECT_TIMEOUT_MS,
  STOP_GRACE_MS,
  attachDesktopBridgeSocket,
  canonicalPathForComparison,
  desktopBridgeSocketPath,
  desktopBridgeTokenPath,
  isWindowsNamedPipePath,
  readDesktopBridgeToken,
  validatePrivateSocketPath,
  type AttachDesktopSocket,
  type AttachDesktopSocketOptions,
  type DaemonChild,
  type DesktopBridgeRuntimeProxy,
  type DesktopBridgeSocketPathOptions,
  type PrivateSocketValidation,
};

import {
  ENV_LOCALMODELS_UPDATE_CHANNEL,
  resolveConfiguredKitChannel,
  type KitChannel,
} from "@linger/local-installation/localmodels-active";
import {
  localModelsConfig,
  localmodelsToolFromEnvironment,
  type LocalmodelsComputerTool,
} from "@linger/local-installation/localmodels-computer";
import { localmodelsStateDirectory } from "@linger/local-installation/localmodels-tool";
import { windowsTreeTermination } from "@linger/local-installation/process";
import { mergeCaseInsensitiveEnv } from "@linger/local-installation/service-proxy";

import type { RuntimeState } from "../shared/api.js";
import {
  AssistantFolderAllocationError,
  computeAssistantWorkspacesInstanceId,
  reconcileOfflineFolderCollisions,
  resolveScopedAssistantWorkspacesConfig,
} from "./assistant-workspaces.js";
import type {
  ComputerCredential,
  CredentialStore,
} from "./computer-credential.js";
import { isStandaloneGatewayInstall, type DesktopConfig } from "./config.js";
import { applyAirgapChildEnv, isDesktopAirgapEnabled } from "./airgap-guard.js";
import { NetworkActivityBridge } from "./network-activity.js";
import {
  parseComputerUseApps,
  parseForegroundLease,
  sameComputerUseApps,
  sameForegroundLease,
} from "./computer-use-status.js";
import {
  applyDevLocalmodelsEnvironment,
  ensureDevLocalmodelsDirectories,
} from "./dev-localmodels.js";
import {
  createRotatingLogStream,
  type RotatingLogStreamOptions,
} from "./log.js";
import type {
  ComputerUseApp,
  ExternalForegroundLeaseStatus,
  Module,
  ModuleContext,
  StopReason,
} from "./modules.js";
export type { ComputerUseApp };

export interface ApplyUnifiedLocalmodelsRequest {
  readonly appManifestRaw: string;
  readonly appManifestSignature: string;
  readonly target: string;
  readonly kitArchivePath: string;
  readonly pythonArchivePath?: string;
}

export interface ApplyUnifiedLocalmodelsResult {
  readonly ok: boolean;
  readonly version?: string;
  readonly previousVersion?: string;
  readonly noOp?: boolean;
  readonly rolledBack?: boolean;
  readonly errorCode?: string;
  readonly error?: string;
}
import {
  SYSTEM_PERMISSION_IDS,
  type SystemPermissions,
} from "./system-permissions.js";
import {
  openDaemonProxy,
  shouldOpenDaemonProxy,
  type DaemonProxyProbeOptions,
  type OsProxyConfigState,
} from "./system-proxy.js";

export interface SpawnDaemonLaunchOptions {
  readonly desktopSocket?: string;
  readonly desktopTokenPath?: string;
  readonly gatewayOnly?: boolean;
  readonly standaloneGateway?: boolean;
  readonly requireFreshBridgePeer?: boolean;
}
export type SpawnDaemon = (
  configFile: string,
  env: Record<string, string>,
  launchOptions?: SpawnDaemonLaunchOptions,
) => DaemonChild;

export interface DaemonAttachTelemetry {
  readonly attached: boolean;
  readonly detachedDaemonsKept: number;
  readonly keptActiveOperations: number;
  readonly pendingBinaryRotation: boolean;
  readonly recordedAt?: string;
}

export interface UpdateDrainAck {
  readonly confirmed: boolean;
  readonly draining: boolean;
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
}

interface HostDriver {
  readonly socket: string;
  start(ctx: ModuleContext): Promise<void>;
  stop(): Promise<void>;
}

export interface ComputerDaemonOptions {
  readonly createEmbeddedDriver?: (selected: () => boolean) => HostDriver;
  readonly spawn: SpawnDaemon;
  readonly credentials: CredentialStore;
  // Holds the daemon config and, under state/, its own state.
  readonly directory: string;
  // The bundled teamhub CLI, so runtimes reply with a matching version.
  readonly teamhubCliDirectory?: string;
  // The approval card names the computer; setup may leave the name unset.
  readonly defaultDisplayName?: string;
  // When true during cold boot, passes `--gateway-only` so the Go daemon skips
  // non-model watchers and Runner Gateway WebSocket dials at startup.
  readonly initialGatewayOnly?: () => boolean;
  // The daemon's environment. Resolving the login shell takes a moment, so
  // the first launch waits for it instead of the app start.
  readonly env?:
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  // The app's own macOS permissions, which the daemon asks about over stdio.
  // Only set on macOS; without it the daemon gets no hello and reports the
  // permissions as unknown.
  readonly permissions?: Pick<
    SystemPermissions,
    "status" | "prompt" | "openSettings"
  >;
  // Quits and starts the app again, for a Screen Recording grant to apply.
  readonly relaunch?: () => void;
  // Gives the given directories and the files directly in them an owner-only
  // ACL before the first launch. Only set on Windows, where Node's file modes
  // do nothing and the daemon refuses a config other users could read.
  readonly protect?: (directories: readonly string[]) => Promise<void>;
  // Development override pointing the daemon's localmodels runner at a local
  // llm-inference-lab checkout, even when connecting directly to `pnpm dev`.
  readonly devLocalmodels?: LocalmodelsComputerTool;
  // Resolves OS system proxy settings (fixed or PAC, e.g. Windows WinINET)
  // into standard HTTP_PROXY / HTTPS_PROXY / NO_PROXY when the environment has
  // no explicit HTTPS_PROXY.
  readonly resolveProxy?: (url: string) => Promise<string>;
  // Optional OS-level system proxy/PAC detector (e.g. macOS scutil / Windows
  // WinINET) so PAC rules targeting private hosts fail closed without leaking
  // host OS proxy state into unit tests.
  readonly detectOsProxyConfig?: () => Promise<OsProxyConfigState>;
  // Polling interval for detecting live system-proxy activation while running
  // in global-DIRECT mode without an open loopback relay. Defaults to 10_000ms;
  // set <= 0 to disable periodic polling.
  readonly runtimeProxyWatchIntervalMs?: number;
  // Optional hook notified when the host wakes from sleep so Desktop re-probes
  // for newly enabled system proxy or VPN rules immediately.
  readonly observePowerResume?: (listener: () => void) => () => void;
  // Overrides the graceful shutdown wait before SIGKILL (STOP_GRACE_MS by default).
  readonly stopGraceMs?: number;
  // Overrides the hard fallback wait after SIGKILL (KILL_FALLBACK_MS by default).
  readonly killFallbackMs?: number;
  // Enables detached Unix control socket mode on macOS/Linux (attach-first,
  // detach on update restart, and idle binary rotation). Ignored on Windows.
  readonly detachedSocket?: boolean;
  // Explicit desktop bridge socket path override (defaults to
  // `<stateDir>/desktop-bridge.sock` or a short hashed fallback in `/tmp`).
  readonly desktopSocketPath?: string;
  // Seam for attaching to an already running desktop bridge socket in tests.
  readonly attachSocket?: AttachDesktopSocket;
  // Expected daemon binary path for this Desktop shell build (used to detect
  // outdated binaries on attach and schedule an idle rotation).
  readonly expectedDaemonExecutable?: string;
  // Expected Linger app version for this Desktop shell build.
  readonly expectedAppVersion?: string;
  // Optional SHA-256 override (or lazy resolver) for the expected daemon binary.
  readonly expectedBinarySha256?: string | (() => Promise<string | undefined>);
  // Bounds how long attach-first waits for the first status frame on a live socket.
  readonly attachStatusTimeoutMs?: number;
  // Bounds how long binary rotation waits for the replacement socket daemon's first status frame.
  readonly rotationReadyTimeoutMs?: number;
  // Resolves the currently active Linger home directory so daemonConfig reads
  // assistant workspaces strictly from `scoped[instanceId]` for the active home.
  readonly resolveLingerHome?: () =>
    | string
    | undefined
    | Promise<string | undefined>;
  // Minimum acceptable desktop-bridge protocol version when attaching to a
  // surviving detached Daemon (defaults to 0 so pre-protocol-versioned Daemons
  // remain attachable across a first upgrade hop; negative values are rejected).
  readonly minBridgeProtocolVersion?: number;
  // When true, an attached outdated Daemon emits `computer.binary_rotation_pending`
  // for `DeferredBackgroundUpgradeCoordinator` instead of rotating independently.
  readonly deferBinaryRotationToCoordinator?: boolean;
  // When true on macOS, asks the Go Daemon to host the signed embedded
  // `cua-driver` process directly instead of Electron holding its liveness pipe.
  readonly cuaDaemonHosted?: boolean;
  // Platform override for unit tests; defaults to process.platform.
  readonly platform?: NodeJS.Platform;
  readonly localmodelsKit?: {
    readonly home: string;
    prepareLocalmodelsKit(): Promise<
      { python: string; module_dir: string } | undefined
    >;
  };
  // Reconcile persisted Kit paths before writing computer/config.json on launch.
  readonly reconcileLocalmodelsRuntime?: (
    ctx: ModuleContext,
    env: Readonly<Record<string, string>>,
  ) => Promise<void>;
  // Optional bounded drain hook called before restarting a running Daemon (for
  // example when node-services changes port on return from Gateway Mode) so
  // in-flight Unified Gateway local inference streams finish cleanly.
  readonly waitForGatewayDrain?: (timeoutMs: number) => Promise<void>;
}

export interface ForegroundLeaseAcquireOptions {
  readonly holderId: string;
  readonly ownerKind?: string;
  readonly mode?: "drive";
  readonly ttlMs?: number;
  readonly deferLocalUnifiedMemory?: boolean;
}

// Structured shutdown reason telling the daemon to cancel in-flight Operations
// with this reason before exiting when the user picks "Quit and Stop Tasks".
export const DAEMON_STOP_TASKS_SHUTDOWN_REASON = "desktop_quit_stop_tasks";
// Structured shutdown reason telling the daemon that active Operations are
// interrupted by an app update installation (not a user quit or removed Agent).
export const DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON = "update_install";
// Structured shutdown reason telling the daemon that the host app is restarting.
export const DAEMON_HOST_RESTART_SHUTDOWN_REASON = "host_restart";

// Structured shutdown reason used when rotating an attached Daemon to a newer
// binary once active operations become idle after an update.
export const DAEMON_BINARY_ROTATION_SHUTDOWN_REASON = "desktop_binary_rotation";

const SPAWN_SOCKET_MAX_RECONNECT_ATTEMPTS = 5;
const SPAWN_SOCKET_RECONNECT_BASE_DELAY_MS = 100;
const DETACHED_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DETACHED_LOG_MAX_ROTATIONS = 3;

interface PermissionRequest {
  readonly id: string;
  readonly op: unknown;
  readonly permission: unknown;
}

// The daemon reads the Gateway credential from this variable (gateway.token_env).
export const TOKEN_ENV = "LINGER_COMPUTER_TOKEN";

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// A daemon that stayed up this long resets the backoff.
const HEALTHY_AFTER_MS = 60_000;
// After this many consecutive attempts without a status line, setup stops
// waiting for the daemon and shows the reason.
export const FAILED_AFTER_EXITS = 3;
// After stdin closes the daemon drains tasks and stops parked residents (each
// Pi stopTree can take up to ~7.1 s on Windows), so give graceful shutdown 8 s
// before escalating to a process-tree force kill, and bound ModuleHost above it.
export const DAEMON_STOP_GRACE_MS = 8_000;
export const DAEMON_STOP_TIMEOUT_MS = 12_000;
// Hard fallback bound after SIGKILL / taskkill so a stuck process or inherited
// stdio descriptor can never deadlock #terminate() or #restart().
export const KILL_FALLBACK_MS = 2_000;
// Maximum time to drain daemon stdio into the log after child "exit" before
// destroying pipes kept open by grandchildren and firing onExit.
export const EXIT_DRAIN_MS = 1_000;

export const restartDelay = (failures: number): number =>
  Math.min(BACKOFF_START_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);

// The connection value of the status the SPA reads (ComputerStatus.bridge).
export const connectionState = (gatewayState: string): string => {
  switch (gatewayState) {
    case "connected":
      return "online";
    case "authentication-failed":
      return "auth_failed";
    case "identity-conflict":
      return "identity_conflict";
    case "upgrade-required":
      return "upgrade_required";
    default:
      return "connecting";
  }
};

export const RUNTIME_PATHS = {
  codex: "LINGER_CODEX_PATH",
  claude: "LINGER_CLAUDE_PATH",
  pi: "LINGER_PI_PATH",
  antigravity: "LINGER_ANTIGRAVITY_PATH",
} as const;

// The daemon's environment: the app's, with the runtime the local server's
// installer set up (its executables and profiles: CODEX_HOME,
// CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR) in place of what was inherited.
// Windows names are case-insensitive, so an inherited "Codex_Home" goes too.
export const daemonEnvironment = (
  env: Readonly<Record<string, string>>,
  runtime: Readonly<Record<string, string>> | undefined,
  platformPath: typeof path = path,
): Record<string, string> => {
  const own = Object.entries(runtime ?? {}).filter(([, value]) =>
    platformPath.isAbsolute(value),
  );
  const names = new Set(own.map(([name]) => name.toUpperCase()));
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())),
    ),
    ...Object.fromEntries(own),
  };
};

// Shared maximum UTF-8 byte ceiling for computer config JSON (matches Go
// computerconfig.MaxConfigBytes) so Desktop never writes a mirror Load rejects (F9).
export const MAX_COMPUTER_CONFIG_BYTES = 1024 * 1024;

export interface ExistingAssistantWorkspacesMirror {
  readonly instanceId?: string;
  readonly configRevision?: number;
  readonly mirrorPlaceholder?: boolean;
  readonly defaultRoot?: string;
  readonly overrides?: Readonly<
    Record<
      string,
      { readonly custom_path?: string; readonly folder_name?: string }
    >
  >;
}

function mapExistingMirrorOverrides(
  raw: ExistingAssistantWorkspacesMirror["overrides"],
):
  | Record<
      string,
      { readonly customPath?: string; readonly folderName?: string }
    >
  | undefined {
  if (!raw) return undefined;
  const mapped: Record<
    string,
    { readonly customPath?: string; readonly folderName?: string }
  > = {};
  for (const [aid, ov] of Object.entries(raw)) {
    mapped[aid] = {
      ...(ov.custom_path ? { customPath: ov.custom_path } : {}),
      ...(ov.folder_name ? { folderName: ov.folder_name } : {}),
    };
  }
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

function readExistingAssistantWorkspacesMirror(
  configFile: string,
): ExistingAssistantWorkspacesMirror | undefined {
  try {
    const raw = readFileSync(configFile, "utf8");
    const parsed = JSON.parse(raw) as {
      readonly assistant_workspaces_instance_id?: unknown;
      readonly assistant_workspaces_config_revision?: unknown;
      readonly assistant_workspaces_mirror_placeholder?: unknown;
      readonly default_assistant_workspace_root?: unknown;
      readonly assistant_workspace_overrides?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const instanceId =
      typeof parsed.assistant_workspaces_instance_id === "string"
        ? parsed.assistant_workspaces_instance_id.trim() || undefined
        : undefined;
    const configRevision =
      typeof parsed.assistant_workspaces_config_revision === "number" &&
      Number.isInteger(parsed.assistant_workspaces_config_revision) &&
      parsed.assistant_workspaces_config_revision >= 0
        ? parsed.assistant_workspaces_config_revision
        : undefined;
    const mirrorPlaceholder =
      parsed.assistant_workspaces_mirror_placeholder === true;
    const defaultRoot =
      typeof parsed.default_assistant_workspace_root === "string"
        ? parsed.default_assistant_workspace_root.trim() || undefined
        : undefined;
    let overrides:
      | Record<
          string,
          { readonly custom_path?: string; readonly folder_name?: string }
        >
      | undefined;
    if (
      parsed.assistant_workspace_overrides &&
      typeof parsed.assistant_workspace_overrides === "object" &&
      !Array.isArray(parsed.assistant_workspace_overrides)
    ) {
      overrides = {};
      for (const [k, v] of Object.entries(
        parsed.assistant_workspace_overrides as Record<string, unknown>,
      )) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as {
          readonly custom_path?: unknown;
          readonly folder_name?: unknown;
        };
        const mapped: { custom_path?: string; folder_name?: string } = {};
        if (typeof rec.custom_path === "string" && rec.custom_path.trim()) {
          mapped.custom_path = rec.custom_path.trim();
        }
        if (typeof rec.folder_name === "string" && rec.folder_name.trim()) {
          mapped.folder_name = rec.folder_name.trim();
        }
        if (mapped.custom_path || mapped.folder_name) {
          overrides[k] = mapped;
        }
      }
      if (Object.keys(overrides).length === 0) {
        overrides = undefined;
      }
    }
    return {
      ...(instanceId ? { instanceId } : {}),
      ...(typeof configRevision === "number" ? { configRevision } : {}),
      ...(mirrorPlaceholder ? { mirrorPlaceholder: true } : {}),
      ...(defaultRoot ? { defaultRoot } : {}),
      ...(overrides ? { overrides } : {}),
    };
  } catch {
    return undefined;
  }
}

// The relocated local-models base directory persists in the generated
// daemon config: the daemon atomically switches `local_models.base_directory`
// there on a successful models-folder relocation, while Desktop regenerates
// that file from runtime-settings env on every launch. Reading the existing
// value back (like the assistant-workspaces mirror) keeps a relocation from
// reverting to the stale env path across a daemon restart.
function readExistingLocalModelsBaseDir(
  configFile: string,
): string | undefined {
  try {
    const raw = readFileSync(configFile, "utf8");
    const parsed = JSON.parse(raw) as {
      readonly local_models?: { readonly base_directory?: unknown };
    };
    const value = parsed?.local_models?.base_directory;
    return typeof value === "string" && value.trim() && path.isAbsolute(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

// Runner ID persisted for zero-DB Standalone Local Model Gateway boots.
export const STANDALONE_GATEWAY_RUNNER_ID = "standalone-gateway";

// The Go daemon config for zero-DB Standalone Gateway mode (no TeamHub gateway
// URL or token required; shares the same state_directory and local_models paths
// as full mode so upgrading preserves downloaded weights, port, and 0600 key).
export const standaloneDaemonConfig = (
  config: DesktopConfig,
  options: {
    readonly directory: string;
    readonly defaultDisplayName?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly platformPath?: typeof path;
    readonly existingLocalModelsBaseDir?: string;
  },
) => {
  const platformPath = options.platformPath ?? path;
  const envLocalModels = localmodelsToolFromEnvironment(
    options.env,
    platformPath,
  );
  const persistedBaseDir = options.existingLocalModelsBaseDir;
  const localModels =
    envLocalModels &&
    persistedBaseDir &&
    platformPath.isAbsolute(persistedBaseDir) &&
    persistedBaseDir !== envLocalModels.baseDirectory
      ? { ...envLocalModels, baseDirectory: persistedBaseDir }
      : envLocalModels;
  return {
    runner_id: STANDALONE_GATEWAY_RUNNER_ID,
    display_name:
      config.displayName || options.defaultDisplayName || "LingerX Gateway",
    standalone_gateway_only: true,
    state_directory: platformPath.join(options.directory, "state"),
    desktop: {},
    ...(localModels ? { local_models: localModelsConfig(localModels) } : {}),
  };
};

// The Go daemon config (computerconfig.Load). Owners come from the
// credential's claims.
export const daemonConfig = (
  config: DesktopConfig,
  credential: ComputerCredential,
  options: {
    readonly directory: string;
    readonly teamhubCliDirectory?: string;
    readonly defaultDisplayName?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly platformPath?: typeof path;
    readonly cuaSocket?: string;
    readonly cuaDaemonHosted?: boolean;
    readonly activeLingerHome?: string;
    readonly assistantWorkspacesInstanceId?: string;
    readonly existingAssistantWorkspacesMirror?: ExistingAssistantWorkspacesMirror;
    readonly existingLocalModelsBaseDir?: string;
  },
) => {
  const platformPath = options.platformPath ?? path;
  const runtimePaths: Record<string, string> = {};
  for (const [runtime, name] of Object.entries(RUNTIME_PATHS)) {
    const value = options.env?.[name];
    if (value && platformPath.isAbsolute(value)) runtimePaths[runtime] = value;
  }
  const envLocalModels = localmodelsToolFromEnvironment(
    options.env,
    platformPath,
  );
  const persistedBaseDir = options.existingLocalModelsBaseDir;
  const localModels =
    envLocalModels &&
    persistedBaseDir &&
    platformPath.isAbsolute(persistedBaseDir) &&
    persistedBaseDir !== envLocalModels.baseDirectory
      ? { ...envLocalModels, baseDirectory: persistedBaseDir }
      : envLocalModels;
  const resolvedInstanceId =
    options.assistantWorkspacesInstanceId ??
    (options.activeLingerHome
      ? computeAssistantWorkspacesInstanceId({
          activeHome: options.activeLingerHome,
          daemonStateDir: platformPath.join(options.directory, "state"),
        })
      : undefined);
  const scopedAssistantWorkspaces = resolveScopedAssistantWorkspacesConfig(
    config.assistantWorkspaces,
    resolvedInstanceId,
  );
  const hasPendingChanges = Boolean(
    scopedAssistantWorkspaces.pendingSync ||
    (scopedAssistantWorkspaces.pendingOps?.length ?? 0) > 0,
  );
  // Cold-start mirror protection (F3, P1-02, P1-05):
  // - NEVER write unconfirmed pending targets into config.json.
  // - NEVER adopt an unowned (empty instanceId) mirror for a scoped instance.
  // - Preserve the existing same-instance mirror's original configRevision
  //   (including 0!) across repeated cold starts so stale baseline mirrors are
  //   never stripped of their revision tag and imported over newer Daemon state.
  const existingMirrorMatchesInstance = Boolean(
    options.existingAssistantWorkspacesMirror &&
    (resolvedInstanceId
      ? options.existingAssistantWorkspacesMirror.instanceId ===
        resolvedInstanceId
      : !options.existingAssistantWorkspacesMirror.instanceId),
  );
  let sourceDefaultRoot: string | undefined;
  let sourceOverrides:
    | Readonly<
        Record<
          string,
          { readonly customPath?: string; readonly folderName?: string }
        >
      >
    | undefined;
  let mirrorConfigRevision: number | undefined;
  let mirrorPlaceholder = false;
  const daemonPlatform: NodeJS.Platform =
    platformPath === path.win32 ? "win32" : process.platform;
  if (hasPendingChanges) {
    if (existingMirrorMatchesInstance) {
      sourceDefaultRoot =
        options.existingAssistantWorkspacesMirror?.defaultRoot;
      sourceOverrides = mapExistingMirrorOverrides(
        options.existingAssistantWorkspacesMirror?.overrides,
      );
      // Preserve the on-disk mirror's existing revision tag (including 0) and
      // placeholder marker across repeated cold starts (P1-05, Round 7 P1).
      mirrorConfigRevision =
        options.existingAssistantWorkspacesMirror?.configRevision;
      mirrorPlaceholder =
        options.existingAssistantWorkspacesMirror?.mirrorPlaceholder === true;
    } else if (scopedAssistantWorkspaces.hasConfirmedBaseline) {
      sourceDefaultRoot = scopedAssistantWorkspaces.confirmedDefaultRoot;
      sourceOverrides = scopedAssistantWorkspaces.confirmedOverrides;
      mirrorConfigRevision = scopedAssistantWorkspaces.baseRevision;
    } else {
      // Never confirmed & no same-instance mirror on disk: emit an explicit
      // placeholder marker so Go Daemon NEVER treats this empty config as a
      // manual offline wipe of existing isolated instance state (Round 7 P1).
      sourceDefaultRoot = undefined;
      sourceOverrides = undefined;
      mirrorConfigRevision = undefined;
      mirrorPlaceholder = true;
    }
  } else {
    const existingMirror = options.existingAssistantWorkspacesMirror;
    const isUnmarkedSameInstanceManualClear =
      existingMirrorMatchesInstance &&
      Boolean(existingMirror) &&
      !existingMirror?.mirrorPlaceholder &&
      !existingMirror?.defaultRoot &&
      !existingMirror?.overrides;
    if (isUnmarkedSameInstanceManualClear) {
      // User manually cleared root & overrides on the same-instance daemon
      // mirror without mirrorPlaceholder: preserve the empty tuple and its
      // original configRevision (or absence) instead of writing cached R@rev
      // back over the manual clear (Round 8 R8-1, Round 9 R9-1).
      sourceDefaultRoot = undefined;
      sourceOverrides = undefined;
      mirrorConfigRevision = existingMirror?.configRevision;
      mirrorPlaceholder = false;
    } else {
      sourceDefaultRoot = scopedAssistantWorkspaces.defaultRoot;
      sourceOverrides = scopedAssistantWorkspaces.overrides;
      mirrorConfigRevision = scopedAssistantWorkspaces.baseRevision;
      if (
        Boolean(resolvedInstanceId) &&
        !scopedAssistantWorkspaces.hasConfirmedBaseline &&
        !sourceDefaultRoot &&
        (!sourceOverrides || Object.keys(sourceOverrides).length === 0)
      ) {
        if (
          existingMirrorMatchesInstance &&
          !existingMirror?.mirrorPlaceholder
        ) {
          sourceDefaultRoot = existingMirror?.defaultRoot;
          sourceOverrides = mapExistingMirrorOverrides(
            existingMirror?.overrides,
          );
          mirrorConfigRevision = existingMirror?.configRevision;
        } else {
          mirrorPlaceholder = true;
        }
      }
    }
  }

  // Reconcile persisted folder collisions outside resolveScopedAssistantWorkspacesConfig
  // with unified exhaustion handling so cold-start config generation never throws
  // and falls back to confirmed baseline when candidates are exhausted (Round 7 P2-06).
  if (sourceOverrides && Object.keys(sourceOverrides).length > 0) {
    const effectiveRootForReconcile =
      sourceDefaultRoot && platformPath.isAbsolute(sourceDefaultRoot)
        ? sourceDefaultRoot
        : undefined;
    try {
      sourceOverrides = reconcileOfflineFolderCollisions(
        sourceOverrides,
        effectiveRootForReconcile,
        daemonPlatform,
      );
    } catch (err) {
      if (!(err instanceof AssistantFolderAllocationError)) {
        throw err;
      }
      if (scopedAssistantWorkspaces.hasConfirmedBaseline) {
        sourceDefaultRoot = scopedAssistantWorkspaces.confirmedDefaultRoot;
        sourceOverrides = scopedAssistantWorkspaces.confirmedOverrides;
        mirrorConfigRevision = scopedAssistantWorkspaces.baseRevision;
        mirrorPlaceholder = false;
      } else if (
        existingMirrorMatchesInstance &&
        !options.existingAssistantWorkspacesMirror?.mirrorPlaceholder
      ) {
        sourceDefaultRoot =
          options.existingAssistantWorkspacesMirror?.defaultRoot;
        sourceOverrides = mapExistingMirrorOverrides(
          options.existingAssistantWorkspacesMirror?.overrides,
        );
        mirrorConfigRevision =
          options.existingAssistantWorkspacesMirror?.configRevision;
        mirrorPlaceholder = false;
      } else {
        sourceDefaultRoot = undefined;
        sourceOverrides = undefined;
        mirrorConfigRevision = undefined;
        mirrorPlaceholder = true;
      }
    }
  }

  const assistantOverrides: Record<
    string,
    { readonly custom_path?: string; readonly folder_name?: string }
  > = {};
  if (sourceOverrides) {
    for (const [agentId, entry] of Object.entries(sourceOverrides)) {
      if (
        !agentId ||
        agentId.length > 128 ||
        agentId.includes("/") ||
        agentId.includes("\\") ||
        agentId.includes("..") ||
        agentId.includes("\0")
      ) {
        continue;
      }
      const mapped: { custom_path?: string; folder_name?: string } = {};
      if (entry.customPath && platformPath.isAbsolute(entry.customPath)) {
        mapped.custom_path = entry.customPath;
      }
      if (
        entry.folderName &&
        !entry.folderName.includes("/") &&
        !entry.folderName.includes("\\") &&
        entry.folderName !== "." &&
        entry.folderName !== ".."
      ) {
        mapped.folder_name = entry.folderName;
      }
      if (mapped.custom_path || mapped.folder_name) {
        assistantOverrides[agentId] = mapped;
      }
    }
  }
  const defaultAssistantRoot =
    sourceDefaultRoot && platformPath.isAbsolute(sourceDefaultRoot)
      ? sourceDefaultRoot
      : undefined;
  return {
    runner_id: credential.computerId,
    display_name:
      config.displayName || options.defaultDisplayName || "LingerX Desktop",
    gateway: { url: credential.gatewayUrl, token_env: TOKEN_ENV },
    state_directory: platformPath.join(options.directory, "state"),
    ...(Object.keys(runtimePaths).length > 0
      ? { runtime_paths: runtimePaths }
      : {}),
    ...(config.preferredRuntime
      ? { preferred_runtime: config.preferredRuntime }
      : {}),
    workspace_grants: config.workspaceGrants.map((g) => ({
      grant_id: g.grantId,
      label: g.label,
      tenant_id: config.tenantId!,
      root_path: g.path,
      mode: g.access === "read_only" ? "read-only" : "workspace-write",
      scope: "owner",
    })),
    ...(defaultAssistantRoot
      ? { default_assistant_workspace_root: defaultAssistantRoot }
      : {}),
    ...(Object.keys(assistantOverrides).length > 0
      ? { assistant_workspace_overrides: assistantOverrides }
      : {}),
    ...(resolvedInstanceId
      ? { assistant_workspaces_instance_id: resolvedInstanceId }
      : {}),
    ...(typeof mirrorConfigRevision === "number"
      ? { assistant_workspaces_config_revision: mirrorConfigRevision }
      : {}),
    ...(mirrorPlaceholder &&
    !defaultAssistantRoot &&
    Object.keys(assistantOverrides).length === 0
      ? { assistant_workspaces_mirror_placeholder: true }
      : {}),
    desktop: {
      ...(options.teamhubCliDirectory
        ? { teamhub_cli_directory: options.teamhubCliDirectory }
        : {}),
      ...(options.cuaSocket
        ? { cua_socket: options.cuaSocket }
        : options.cuaDaemonHosted
          ? { cua_daemon_hosted: true }
          : {}),
    },
    ...(localModels ? { local_models: localModelsConfig(localModels) } : {}),
  };
};

function lookupCaseInsensitiveEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  upperKey: string,
): string | undefined {
  if (!env) return undefined;
  const direct = env[upperKey]?.trim();
  if (direct) return direct;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperKey && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function extractDesktopRuntimeProxy(
  proxyEnv: Readonly<Record<string, string | undefined>>,
  fallbackEnv?: Readonly<Record<string, string | undefined>>,
): DesktopBridgeRuntimeProxy {
  const httpsProxy =
    lookupCaseInsensitiveEnv(proxyEnv, "LINGER_RUNTIME_HTTPS_PROXY") ??
    lookupCaseInsensitiveEnv(proxyEnv, "HTTPS_PROXY") ??
    lookupCaseInsensitiveEnv(fallbackEnv, "HTTPS_PROXY");
  const httpProxy =
    lookupCaseInsensitiveEnv(proxyEnv, "LINGER_RUNTIME_HTTP_PROXY") ??
    lookupCaseInsensitiveEnv(proxyEnv, "HTTP_PROXY") ??
    lookupCaseInsensitiveEnv(fallbackEnv, "HTTP_PROXY");
  const noProxy =
    lookupCaseInsensitiveEnv(proxyEnv, "LINGER_RUNTIME_NO_PROXY") ??
    lookupCaseInsensitiveEnv(proxyEnv, "NO_PROXY") ??
    lookupCaseInsensitiveEnv(fallbackEnv, "NO_PROXY");
  return {
    ...(httpsProxy ? { https_proxy: httpsProxy } : {}),
    ...(httpProxy ? { http_proxy: httpProxy } : {}),
    ...(noProxy ? { no_proxy: noProxy } : {}),
  };
}

const DESKTOP_BRIDGE_CONNECT_TIMEOUT_REASON =
  "desktop bridge socket connect timeout";
const PID_EXIT_POLL_INTERVAL_MS = 20;
const DEFAULT_RUNTIME_PROXY_WATCH_INTERVAL_MS = 10_000;

type DaemonInstanceKind = "standalone" | "managed";

export interface DaemonInstanceSnapshot {
  readonly generation: number;
  readonly connected: boolean;
  readonly kind?: DaemonInstanceKind;
  readonly state: RuntimeState;
  readonly mode?: "full" | "gateway_only";
  readonly modeEpoch: number;
}

interface TrackedStandaloneChild {
  readonly child: DaemonChild;
  readonly origin: "spawned" | "attached";
  pid: number | undefined;
  readonly requireVerifiedProcessExit: boolean;
  bridgeClosed: boolean;
  exited: boolean;
  unconfirmedExit: boolean;
  terminating: Promise<boolean> | undefined;
}

interface UnconfirmedStandaloneAttach {
  readonly reason: string;
  readonly pid: number | undefined;
  readonly hasProcessExitHook: boolean;
  exited: boolean;
}

interface PendingStandaloneOperation {
  readonly promise: Promise<void>;
  readonly kind: "attach" | "launch";
}

type RestartAttemptOrigin =
  | "computer_changed"
  | "config_reload"
  | "binary_reload"
  | "binary_rotation"
  | "upgrade_readiness";

interface RestartAttemptToken {
  readonly id: number;
  readonly origin: RestartAttemptOrigin;
  cancelled: boolean;
  settled: boolean;
  readonly cancelPromise: Promise<void>;
  readonly cancel: () => void;
  readonly markSettled: () => void;
  launchGeneration?: number;
}

type LaunchOutcome =
  | {
      readonly kind: "launched";
      readonly pid?: number;
      readonly child: DaemonChild;
      readonly syncExit?: {
        readonly code: number | null;
        readonly reason?: string;
      };
    }
  | { readonly kind: "attached" }
  | { readonly kind: "skipped" };

function formatRotatedChildExitError(
  code: number | null,
  reason?: string,
): Error {
  return new Error(
    reason
      ? `Rotated Local Computer Daemon exited before becoming ready (${reason})`
      : `Rotated Local Computer Daemon exited before becoming ready (code ${String(code)})`,
  );
}

interface UnconfirmedManagedExitBarrier {
  readonly child: DaemonChild;
  readonly hasProcessExitHook: boolean;
  processExited: boolean;
  readonly pid?: number;
  readonly attachedProcessIdentity?: AttachedDaemonProcessIdentity;
  readonly executablePath?: string;
  readonly ownerSnapshot?: DaemonOwnerRecord;
  readonly socketPath?: string;
  readonly tokenPath?: string;
  readonly stateDirectory: string;
}

type ChildReadyWaitEvent =
  | { readonly kind: "ready" }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly reason?: string;
    }
  | { readonly kind: "replaced" };

// Runs the Go daemon as a child while this computer is enrolled, restarts it
// with exponential backoff after a crash, and restarts it when the Computer,
// its name or its workspace grants change. It exits with the app.
export class ComputerDaemonModule implements Module {
  readonly name = "ComputerDaemon";
  readonly dependsOn = ["Config", "WorkspaceGrants"];
  readonly stopTimeoutMs = DAEMON_STOP_TIMEOUT_MS;
  readonly #options: ComputerDaemonOptions;
  #spawnOverride: SpawnDaemon | undefined;
  #teamhubCliOverride: string | undefined;
  #extraEnv: Readonly<Record<string, string>> | undefined;
  #ctx: ModuleContext | undefined;
  #child: DaemonChild | undefined;
  #childKind: DaemonInstanceKind | undefined;
  #daemonInstanceGeneration = 0;
  #observedDaemonMode: "full" | "gateway_only" | undefined;
  #observedDaemonModeEpoch = 0;
  readonly #standaloneChildren = new Map<DaemonChild, TrackedStandaloneChild>();
  readonly #unconfirmedStandaloneAttaches =
    new Set<UnconfirmedStandaloneAttach>();
  readonly #pendingStandaloneOps = new Set<PendingStandaloneOperation>();
  readonly #backgroundStandaloneCleanups = new Set<Promise<void>>();
  readonly #abortPendingAttachStatusWaits = new Set<() => void>();
  #standaloneStopActive = 0;
  #standaloneStopReason: string | undefined;
  #unconfirmedManagedExit: UnconfirmedManagedExitBarrier | undefined;
  #activeTermination: Promise<void> | undefined;
  #nextRestartAttemptId = 0;
  readonly #pendingRestartAttempts = new Map<number, RestartAttemptToken>();
  readonly networkActivity = new NetworkActivityBridge((message) =>
    this.#send(this.#child, message),
  );
  readonly #pendingAirgapAcks = new Map<
    string,
    (ack: { enabled: boolean; blockedCount: number } | null) => void
  >();
  readonly #pendingModuleAcks = new Map<string, (acked: boolean) => void>();
  readonly #pendingDaemonModeAcks = new Map<
    string,
    (ack: {
      readonly ok: boolean;
      readonly mode?: string;
      readonly daemonGeneration?: number;
      readonly running?: number;
      readonly modelInvokes?: number;
      readonly errorCode?:
        | "DAEMON_NOT_RUNNING"
        | "NOT_SENT"
        | "ACK_TIMEOUT"
        | "ACK_LOST"
        | "REJECTED";
      readonly error?: string;
    }) => void
  >();
  #foregroundLease: ExternalForegroundLeaseStatus | undefined;
  readonly #pendingLocalmodelsApplies = new Map<
    string,
    {
      readonly resolve: (result: ApplyUnifiedLocalmodelsResult) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();
  #driver?: HostDriver;
  #closingDriver?: Promise<void>;
  #state: RuntimeState = "stopped";
  #connection = "disconnected";
  #running = 0;
  #executing: number | undefined;
  #modelInvokes = 0;
  #gatewayActiveRequests: number | undefined;
  #localModelBusyIds: readonly string[] | undefined;
  #herdrCoreWorkingIds: readonly string[] | undefined;
  #herdrCoreWatchOnline: boolean | undefined;
  #computerUseApps: readonly ComputerUseApp[] = [];
  #failures = 0;
  #startedAt = 0;
  #retry: NodeJS.Timeout | undefined;
  #retryKind: DaemonInstanceKind | undefined;
  #stopping = false;
  #pendingShutdownReason: string | undefined;
  #pendingReloadShutdownReason: string | undefined;
  #restartPending = false;
  #pendingImmediateRestartOrigin: RestartAttemptOrigin | undefined;
  #flushPendingImmediateRestart:
    | ((adoptAsUpgradeOwned?: boolean) => RestartAttemptToken | undefined)
    | undefined;
  #cancelPendingImmediateRestart: (() => void) | undefined;
  #cancelIdleRestart?: () => void;
  #restarting: Promise<void> = Promise.resolve();
  #env: Readonly<Record<string, string>> | undefined;
  #activeLocalmodelsKit: ComputerDaemonOptions["localmodelsKit"];
  #launchedKitChannel: KitChannel | undefined;
  #failure: string | undefined;
  // Consecutive launches that never reported a status.
  #startFailures = 0;
  // Invalidates in-flight async launches when a restart or stop overtakes them.
  #launchGeneration = 0;
  // Invalidates only in-flight standalone attaches/launches without cancelling
  // concurrent managed daemon launches or restarts.
  #standaloneGeneration = 0;
  // Set when attached to a live Daemon whose binary/version differs from this
  // Desktop shell; cleared once rotated to the new binary at idle.
  #pendingBinaryRotation = false;
  #attachedAppVersion: string | undefined;
  #attachedExecutablePath: string | undefined;
  #attachedBridgeProtocolVersion: number | undefined;
  #attachedPid: number | undefined;
  #attachedProcessIdentity: AttachedDaemonProcessIdentity | undefined;
  readonly #childReadyWaiters = new Map<
    DaemonChild,
    Set<(event: ChildReadyWaitEvent) => void>
  >();
  #activeProxy:
    | {
        readonly close: () => void;
        readonly payload: DesktopBridgeRuntimeProxy;
        readonly pid?: number;
      }
    | undefined;
  #proxySyncGeneration = 0;
  #proxySyncInFlight = 0;
  #runtimeProxyWatchTimer: NodeJS.Timeout | undefined;
  #runtimeProxyWatchGeneration = 0;
  #observedExecutablePath: string | undefined;
  #observedBridgeProtocolVersion: number | undefined;
  #observedAppVersion: string | undefined;
  readonly #pendingDrainAcks = new Map<string, (ack: UpdateDrainAck) => void>();
  #initialAttachSettled = false;
  #envReady: Promise<Readonly<Record<string, string>>> | undefined;
  #initialAttachDone: Promise<DaemonAttachTelemetry> = Promise.resolve({
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
  });
  #lastAttachTelemetry: DaemonAttachTelemetry = {
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
  };
  #expectedDaemonExecutable: string | undefined;
  #expectedAppVersion: string | undefined;
  #expectedBinarySha256Override:
    | string
    | (() => Promise<string | undefined>)
    | undefined;
  #cachedExpectedSha256:
    | { path: string; value: string | undefined }
    | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: ComputerDaemonOptions) {
    this.#options = options;
    this.#expectedDaemonExecutable = options.expectedDaemonExecutable;
    this.#expectedAppVersion = options.expectedAppVersion;
    this.#expectedBinarySha256Override = options.expectedBinarySha256;
  }

  state(): RuntimeState {
    return this.#state;
  }

  /**
   * Monotonic daemon instance generation ID, incremented on every child spawn,
   * attach, exit, detach, or termination so callers can detect mid-flight swaps.
   */
  daemonInstanceGeneration(): number {
    return this.#daemonInstanceGeneration;
  }

  /**
   * Synchronous snapshot of the currently live daemon instance's monotonic
   * generation, ownership kind, readiness, and last observed mode.
   */
  daemonInstanceSnapshot(): DaemonInstanceSnapshot {
    return {
      generation: this.#daemonInstanceGeneration,
      connected: this.#child !== undefined,
      ...(this.#childKind ? { kind: this.#childKind } : {}),
      state: this.#state,
      ...(this.#observedDaemonMode ? { mode: this.#observedDaemonMode } : {}),
      modeEpoch: this.#observedDaemonModeEpoch,
    };
  }

  /**
   * Records an externally read-back authoritative mode (e.g. GET /v1/daemon-mode)
   * ONLY if the exact daemon generation and mode epoch are still active.
   */
  confirmObservedDaemonMode(
    generation: number,
    mode: "full" | "gateway_only",
    expectedModeEpoch?: number,
  ): boolean {
    if (
      !this.#child ||
      this.#daemonInstanceGeneration !== generation ||
      (expectedModeEpoch !== undefined &&
        this.#observedDaemonModeEpoch !== expectedModeEpoch)
    ) {
      return false;
    }
    this.#observedDaemonMode = mode;
    this.#observedDaemonModeEpoch += 1;
    return true;
  }

  // True when attached to a pre-update Daemon waiting for active operations to
  // reach zero before smoothly rotating to the new binary.
  pendingBinaryRotation(): boolean {
    return this.#pendingBinaryRotation;
  }

  // Sanitized aggregate telemetry from the latest detached daemon re-attach.
  // Exposes only counts and booleans, never PIDs, stdout, env vars, or paths.
  getLastAttachTelemetry(): DaemonAttachTelemetry {
    return {
      ...this.#lastAttachTelemetry,
      pendingBinaryRotation: this.#pendingBinaryRotation,
    };
  }

  // True once the startup attach-first probe has settled (either attached to a
  // surviving detached Daemon or fell back to fresh launch).
  initialAttachSettled(): boolean {
    return this.#initialAttachSettled;
  }

  // Resolves once the startup attach-first probe has received the initial
  // status frame (with live `running`/`modelInvokes` counts) or fallen back to
  // fresh launch, without blocking on slow binary SHA-256 hashing.
  async waitForInitialAttach(
    timeoutMs = 4_000,
  ): Promise<DaemonAttachTelemetry> {
    if (timeoutMs <= 0) return this.getLastAttachTelemetry();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.#initialAttachDone,
        new Promise<DaemonAttachTelemetry>((resolve) => {
          timer = setTimeout(
            () => resolve(this.getLastAttachTelemetry()),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  attachedAppVersion(): string | undefined {
    return this.#attachedAppVersion ?? this.#observedAppVersion;
  }

  attachedExecutablePath(): string | undefined {
    return this.#attachedExecutablePath;
  }

  attachedBridgeProtocolVersion(): number | undefined {
    return this.#attachedBridgeProtocolVersion;
  }

  // Returns the bridge protocol version actually observed from the live
  // Daemon's status frames (attached or freshly spawned), or undefined when no
  // status frame has been received yet (callers fail-closed to 0).
  observedBridgeProtocolVersion(): number | undefined {
    return (
      this.#attachedBridgeProtocolVersion ?? this.#observedBridgeProtocolVersion
    );
  }

  expectedAppVersion(): string | undefined {
    return this.#expectedAppVersion;
  }

  expectedDaemonExecutable(): string | undefined {
    return this.#expectedDaemonExecutable;
  }

  currentExecutablePath(): string | undefined {
    return (
      this.#attachedExecutablePath ??
      this.#observedExecutablePath ??
      this.#expectedDaemonExecutable
    );
  }

  activeRuntimePaths(): {
    readonly executablePath?: string;
    readonly computerToolsDir?: string;
    readonly teamhubCliDirectory?: string;
    readonly cliNodePath?: string;
    readonly toolsNodePath?: string;
    readonly windowsRuntimeDir?: string;
  } {
    const executablePath = this.currentExecutablePath();
    const effectiveEnv = this.#env
      ? { ...this.#env, ...(this.#extraEnv ?? {}) }
      : this.#extraEnv;
    const computerToolsDir = effectiveEnv?.LINGER_COMPUTER_TOOLS_DIR?.trim();
    const cliNodePath = effectiveEnv?.LINGER_CLI_NODE_PATH?.trim();
    const toolsNodePath = effectiveEnv?.LINGER_TOOLS_NODE_PATH?.trim();
    const windowsRuntimeDir = effectiveEnv?.LINGER_WINDOWS_RUNTIME_DIR?.trim();
    const teamhubCliDirectory =
      this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory;
    return {
      ...(executablePath ? { executablePath } : {}),
      ...(computerToolsDir ? { computerToolsDir } : {}),
      ...(teamhubCliDirectory ? { teamhubCliDirectory } : {}),
      ...(cliNodePath ? { cliNodePath } : {}),
      ...(toolsNodePath ? { toolsNodePath } : {}),
      ...(windowsRuntimeDir ? { windowsRuntimeDir } : {}),
    };
  }

  canDetachForUpdate(): boolean {
    return Boolean(this.#child?.detach);
  }

  // True whenever Desktop currently owns, is opening/syncing, or has not yet
  // settled whether it must open an in-process loopback runtime proxy relay
  // for the live managed Daemon. Restarting Electron closes that loopback
  // listener and breaks in-flight Agent runtime requests, so shell-restart
  // survival must fail closed until active work finishes.
  hasDesktopOwnedRuntimeProxy(): boolean {
    if (this.#activeProxy !== undefined || this.#proxySyncInFlight > 0) {
      return true;
    }
    return Boolean(
      this.#child &&
      this.#childKind !== "standalone" &&
      this.#options.resolveProxy &&
      !isDesktopAirgapEnabled() &&
      this.#env === undefined,
    );
  }

  // Rotates the live Daemon to the expected binary right now and waits for the
  // replacement launch to complete. Driven by DeferredBackgroundUpgradeCoordinator
  // after active work drains to zero (or on explicit user force-switch / Resource
  // Manager restart). Surfaces launch failures directly to the caller instead of
  // hiding them behind background retries.
  async rotateToExpectedBinaryNow(): Promise<DaemonRestartResult> {
    if (this.#stopping || !this.#ctx)
      throw new Error("Local Computer Daemon is not running");
    if (this.#cancelPendingImmediateRestart) {
      this.#cancelPendingImmediateRestart();
    }
    this.#clearIdleRestart();
    this.#pendingBinaryRotation = true;
    return this.#restart({ propagateError: true, origin: "binary_rotation" });
  }

  // Where the Go daemon stores its control socket / named pipe discovery
  // files and local instance state.
  stateDirectory(): string {
    return path.join(this.#options.directory, "state");
  }

  // Private control bridge address (Unix domain socket on macOS/Linux,
  // Owner-ACL Named Pipe on Windows), or undefined when detached socket mode is disabled.
  desktopSocketPath(): string | undefined {
    if (!this.#useDesktopSocket()) return undefined;
    return (
      this.#options.desktopSocketPath ??
      desktopBridgeSocketPath(this.stateDirectory(), {
        platform: this.#platform(),
      })
    );
  }

  desktopTokenPath(socketPath?: string): string | undefined {
    const resolvedSocket = socketPath ?? this.desktopSocketPath();
    if (!resolvedSocket) return undefined;
    const token = desktopBridgeTokenPath(resolvedSocket, this.stateDirectory());
    return token || undefined;
  }

  #platform(): NodeJS.Platform {
    return this.#options.platform ?? process.platform;
  }

  #useDesktopSocket(): boolean {
    return this.#options.detachedSocket === true;
  }

  // Operations the daemon is executing right now.
  running(): number {
    return this.#running;
  }

  // Operations actively executing (excluding operations waiting for human
  // approval/input). Falls back to `running()` for older daemons that omit
  // `executing_operations`.
  executingOperations(): number {
    return this.#executing ?? this.#running;
  }

  // True once the connected daemon reports explicit `executing_operations`.
  reportsExecutingOperations(): boolean {
    return this.#executing !== undefined;
  }

  // Live Unified Gateway active request count pushed by the daemon, or
  // undefined when the daemon does not report it.
  gatewayActiveRequests(): number | undefined {
    return this.#gatewayActiveRequests;
  }

  // Live busy (downloading/loading/active) local model IDs pushed by the
  // daemon, or undefined when the daemon does not report them.
  localModelBusyIds(): readonly string[] | undefined {
    return this.#localModelBusyIds;
  }

  herdrCoreWorkingIds(): readonly string[] | undefined {
    return this.#herdrCoreWorkingIds;
  }

  herdrCoreWatchOnline(): boolean | undefined {
    return this.#herdrCoreWatchOnline;
  }

  // One-shot background model invocations the daemon is executing right now.
  modelInvokes(): number {
    return this.#modelInvokes;
  }

  // Desktop applications currently operated by active Computer Use tasks.
  computerUseApps(): readonly ComputerUseApp[] {
    return this.#computerUseApps;
  }

  // Stop ScreenCaptureKit overlays and tasks targeting this application.
  stopComputerUseApp(app: Pick<ComputerUseApp, "bundleId" | "pid">): void {
    this.#send(this.#child, {
      type: "computer_use.stop_app",
      bundle_id: app.bundleId,
      pid: app.pid,
    });
  }

  // Ask the daemon to stop all active Computer Use overlays and tasks.
  stopAllComputerUse(): void {
    this.#send(this.#child, { type: "computer_use.stop_all" });
  }

  // Current external foreground physical desktop lease reported by the daemon.
  foregroundLease(): ExternalForegroundLeaseStatus | undefined {
    return this.#foregroundLease;
  }

  // Acquire or renew an external foreground physical desktop lease (drive mode
  // only) so physical CUA inputs yield cleanly while headless/background AX
  // tasks continue concurrently.
  acquireForegroundLease(options: ForegroundLeaseAcquireOptions): void {
    const child = this.#child;
    const holderId = options.holderId.trim();
    if (!child || !holderId) return;
    this.#send(child, {
      type: "desktop.foreground_lease",
      action: "acquire",
      holder_id: holderId,
      owner_kind: options.ownerKind?.trim() || "skydive",
      mode: options.mode ?? "drive",
      ...(options.ttlMs !== undefined && Number.isFinite(options.ttlMs)
        ? { ttl_ms: Math.max(0, Math.trunc(options.ttlMs)) }
        : {}),
      defer_local_unified_memory: options.deferLocalUnifiedMemory === true,
    });
  }

  // Release the external foreground lease held by holderId, or all holders when
  // holderId is omitted (undefined). Explicit empty/whitespace holderIds are a
  // strict no-op so uninitialized caller teardowns never revoke another
  // holder's active lease.
  releaseForegroundLease(holderId?: string): void {
    const child = this.#child;
    if (!child) return;
    if (holderId !== undefined) {
      const trimmed = holderId.trim();
      if (!trimmed) return;
      this.#send(child, {
        type: "desktop.foreground_lease",
        action: "release",
        holder_id: trimmed,
      });
      return;
    }
    this.#send(child, {
      type: "desktop.foreground_lease",
      action: "release_all",
    });
  }

  // Waits boundedly for the daemon to reach "ready" (e.g. immediately after
  // `reloadBinary` restarts the Go daemon during a combined backend +
  // localmodels update). Resolves `false` immediately when `signal` aborts.
  waitUntilReady(timeoutMs = 15_000, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.#state === "ready" && this.#child && !this.#stopping) {
      return Promise.resolve(true);
    }
    if (this.#stopping || !this.#ctx) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ready: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        signal?.removeEventListener("abort", onAbort);
        resolve(ready);
      };
      const onAbort = (): void => {
        done(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const off = this.#ctx!.bus.on("runtime.state", (next) => {
        if (next === "ready" && this.#child && !this.#stopping) {
          done(true);
        } else if (this.#stopping) {
          done(false);
        }
      });
      const timer = setTimeout(() => {
        done(
          this.#state === "ready" && Boolean(this.#child) && !this.#stopping,
        );
      }, timeoutMs);
      timer.unref?.();
    });
  }

  // Sends a verified Schema 3 app-manifest.json and staged local archive paths
  // to the Go daemon so KitUpdater can drain active inference + CLI jobs,
  // smoke-test, atomically hot-swap localmodels, and trigger Phase 2 engine
  // pre-warming without restarting services.
  applyUnifiedLocalmodels(
    request: ApplyUnifiedLocalmodelsRequest,
    timeoutMs = 20 * 60_000,
  ): Promise<ApplyUnifiedLocalmodelsResult> {
    const child = this.#child;
    if (!child || this.#stopping) {
      return Promise.resolve({
        ok: false,
        errorCode: "daemon_unavailable",
        error: "Local computer daemon is not running",
      });
    }
    const id = randomUUID();
    return new Promise<ApplyUnifiedLocalmodelsResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.#pendingLocalmodelsApplies.delete(id)) return;
        resolve({
          ok: false,
          errorCode: "rpc_timeout",
          error: `Timed out waiting ${timeoutMs}ms for localmodels.apply_unified`,
        });
      }, timeoutMs);
      timer.unref?.();
      this.#pendingLocalmodelsApplies.set(id, { resolve, timer });
      try {
        this.#send(child, {
          type: "localmodels.apply_unified",
          id,
          app_manifest_raw: request.appManifestRaw,
          app_manifest_signature: request.appManifestSignature,
          target: request.target,
          kit_archive_path: request.kitArchivePath,
          ...(request.pythonArchivePath
            ? { python_archive_path: request.pythonArchivePath }
            : {}),
        });
      } catch (error) {
        const pending = this.#pendingLocalmodelsApplies.get(id);
        if (pending) {
          this.#pendingLocalmodelsApplies.delete(id);
          clearTimeout(pending.timer);
          pending.resolve({
            ok: false,
            errorCode: "rpc_send_failed",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
  }

  #failPendingLocalmodelsApplies(errorCode: string, error: string): void {
    for (const [id, pending] of this.#pendingLocalmodelsApplies) {
      this.#pendingLocalmodelsApplies.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, errorCode, error });
    }
  }

  // Reports whether a live daemon bridge connection is currently attached.
  isBridgeConnected(): boolean {
    return this.#child !== undefined;
  }

  // Forwards Desktop air-gap mode to local-daemon's World Radio gateway when connected.
  setWorldRadioAirGapped(enabled: boolean): boolean {
    return this.#send(this.#child, {
      type: "world_radio.set_air_gapped",
      enabled,
    });
  }

  // Engages a reversible admission drain fence on the live Daemon so active
  // work finishes while new Runs pause cleanly until the update installs.
  enterUpdateDrain(
    reason: string = DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  ): void {
    this.#send(this.#child, { type: "drain_enter", reason });
  }

  // Engages the reversible admission drain fence and waits for a synchronous
  // `drain_ack` containing the Daemon's atomic post-fence active work counts.
  // Eliminates the 500ms status-polling TOCTOU race before idle upgrades.
  async enterUpdateDrainConfirmed(
    reason: string = DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    timeoutMs = 1_500,
  ): Promise<UpdateDrainAck> {
    const child = this.#child;
    if (!child) {
      return {
        confirmed: false,
        draining: false,
        activeOperations: this.#running,
        activeModelInvokes: this.#modelInvokes,
      };
    }
    const id = randomBytes(8).toString("hex");
    return new Promise<UpdateDrainAck>((resolve) => {
      let settled = false;
      const finish = (ack: UpdateDrainAck): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#pendingDrainAcks.delete(id);
        resolve(ack);
      };
      const timer = setTimeout(
        () => {
          finish({
            confirmed: false,
            draining: true,
            activeOperations: this.#running,
            activeModelInvokes: this.#modelInvokes,
          });
        },
        Math.max(0, timeoutMs),
      );
      timer.unref?.();
      this.#pendingDrainAcks.set(id, finish);
      this.#send(child, { type: "drain_enter", reason, id });
    });
  }

  #resolvePendingDrainAcksUnconfirmed(): void {
    if (this.#pendingDrainAcks.size === 0) return;
    const fallback: UpdateDrainAck = {
      confirmed: false,
      draining: false,
      activeOperations: this.#running,
      activeModelInvokes: this.#modelInvokes,
    };
    for (const finish of [...this.#pendingDrainAcks.values()]) {
      finish(fallback);
    }
    this.#pendingDrainAcks.clear();
  }

  // Lifts a reversible admission drain fence on the live Daemon.
  exitUpdateDrain(): void {
    this.#send(this.#child, { type: "drain_exit" });
  }

  // Engages the update drain fence and interrupts active Daemon work with a
  // structured update_install reason without terminating the Daemon process,
  // allowing InterruptedTaskWatchdog to auto-resume delegated Tasks and
  // keeping the Daemon reusable if pre-switch backup/rollback aborts.
  async interruptActiveForUpdate(
    reason: string = DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    waitTimeoutMs = 3_000,
  ): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#send(child, { type: "interrupt_for_update", reason });
    if (this.#running + this.#modelInvokes === 0 || !this.#ctx) return;
    const bus = this.#ctx.bus;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        offActivity();
        offModel();
        resolve();
      };
      const check = (): void => {
        if (this.#running + this.#modelInvokes === 0) finish();
      };
      const offActivity = bus.on("runtime.activity", check);
      const offModel = bus.on("runtime.model_activity", check);
      const timer = setTimeout(finish, Math.max(0, waitTimeoutMs));
      timer.unref?.();
      check();
    });
  }

  // online, connecting, auth_failed, upgrade_required, or disconnected
  // while no daemon runs.
  connection(): string {
    return this.#connection;
  }

  // Why the daemon fails before it reports a status, once it failed
  // FAILED_AFTER_EXITS times in a row.
  failure(): string | undefined {
    return this.#failure;
  }

  /**
   * V2 incremental update hook: swaps the daemon executable, teamhub-cli path,
   * and shared Node/tools env overrides, then gracefully restarts when idle.
   */
  reloadBinary(options: {
    readonly spawn: SpawnDaemon;
    readonly teamhubCliDirectory?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly whenIdle?: boolean;
    readonly shutdownReason?: string;
    readonly executablePath?: string;
    readonly appVersion?: string;
    readonly binarySha256?: string;
  }): void {
    this.#spawnOverride = options.spawn;
    if (options.teamhubCliDirectory !== undefined) {
      this.#teamhubCliOverride = options.teamhubCliDirectory;
    }
    if (options.extraEnv !== undefined) {
      this.#extraEnv = options.extraEnv;
    }
    if (options.executablePath !== undefined) {
      this.#expectedDaemonExecutable = options.executablePath;
      this.#cachedExpectedSha256 = undefined;
    }
    if (options.appVersion !== undefined)
      this.#expectedAppVersion = options.appVersion;
    if (options.binarySha256 !== undefined)
      this.#expectedBinarySha256Override = options.binarySha256;
    this.#pendingBinaryRotation = false;
    this.#pendingReloadShutdownReason = options.shutdownReason;
    this.#requestRestart(options.whenIdle ?? true, { origin: "binary_reload" });
  }
  refreshRuntimeEnvironment(extraEnv: Readonly<Record<string, string>>): void {
    this.#extraEnv = { ...(this.#extraEnv ?? {}), ...extraEnv };
    this.#requestRestart(true, {
      waitForModelInvokes: true,
      origin: "config_reload",
    });
  }

  // The localmodels --base-dir the daemon runs with, read from the same
  // environment it launches with; undefined until that environment resolves
  // or when it names no localmodels tool.
  localmodelsBaseDirectory(): string | undefined {
    if (!this.#env || !this.#ctx) return undefined;
    const persisted = readExistingLocalModelsBaseDir(
      path.join(this.#options.directory, "config.json"),
    );
    if (persisted) return persisted;
    return localmodelsToolFromEnvironment(
      this.#launchEnvironment(this.#env, this.#ctx.config.get()),
    )?.baseDirectory;
  }

  #launchEnvironment(
    env: Readonly<Record<string, string>>,
    config: DesktopConfig,
  ): Record<string, string> {
    const baseEnv = daemonEnvironment(env, config.runtimeEnvironment);
    const envWithDev = this.#options.devLocalmodels
      ? applyDevLocalmodelsEnvironment(baseEnv, this.#options.devLocalmodels)
      : baseEnv;
    const merged: Record<string, string> = {
      ...envWithDev,
      ...(this.#extraEnv ?? {}),
    };
    merged[ENV_LOCALMODELS_UPDATE_CHANNEL] = resolveConfiguredKitChannel(
      config.updateChannel,
      merged,
    );
    return merged;
  }

  #onUpdateChannelChanged(): void {
    if (!this.#env || !this.#ctx) return;
    const nextChannel = resolveConfiguredKitChannel(
      this.#ctx.config.get().updateChannel,
      { ...this.#env, ...(this.#extraEnv ?? {}) },
    );
    if (this.#launchedKitChannel === nextChannel) return;
    this.#requestRestart(true, { origin: "config_reload" });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#unsubscribe.push(
      // A different (or no) computer identity applies at once.
      ctx.bus.on("computer.changed", () =>
        this.#requestRestart(false, { origin: "computer_changed" }),
      ),
      // New folders, a new name, or a release-channel change wait for running
      // tasks instead of cancelling them.
      ctx.bus.on("grants.changed", () =>
        this.#requestRestart(true, { origin: "config_reload" }),
      ),
      ctx.bus.on("computer.renamed", () =>
        this.#requestRestart(true, { origin: "config_reload" }),
      ),
      ctx.bus.on("computer.runtime", () =>
        this.#requestRestart(true, { origin: "config_reload" }),
      ),
      ctx.bus.on("update.channel_changed", () =>
        this.#onUpdateChannelChanged(),
      ),
    );
    if (this.#options.observePowerResume) {
      this.#unsubscribe.push(
        this.#options.observePowerResume(() => {
          void this.refreshRuntimeProxyIfActivated();
        }),
      );
    }
    const env = this.#options.env ?? {};
    const protect = this.#protect();
    if (!(env instanceof Promise) && !protect) {
      this.#env = env;
    }
    const envReady = protect
      ? Promise.all([env, protect]).then(([resolved]) => resolved)
      : Promise.resolve(env);
    this.#envReady = envReady;

    const initialStandaloneGen = this.#standaloneGeneration;
    // Attempt detached socket attach immediately without waiting for loginShell
    // so BundleStore and LocalServer learn about active surviving tasks within
    // a few milliseconds on Shell restart.
    const socketPath = this.desktopSocketPath();
    if (socketPath) {
      const generation = ++this.#launchGeneration;
      let resolveStatusPhase!: (telemetry: DaemonAttachTelemetry) => void;
      const statusPhaseDone = new Promise<DaemonAttachTelemetry>((resolve) => {
        resolveStatusPhase = resolve;
      });
      let statusPhaseSettled = false;
      const finishStatusPhase = (): void => {
        if (statusPhaseSettled) return;
        statusPhaseSettled = true;
        resolveStatusPhase(this.getLastAttachTelemetry());
      };
      this.#initialAttachDone = statusPhaseDone;
      const attachAttempt = this.#tryEarlyStartupAttach(
        socketPath,
        generation,
        finishStatusPhase,
      ).finally(() => {
        finishStatusPhase();
        this.#initialAttachSettled = true;
      });
      void Promise.all([attachAttempt, envReady]).then(
        ([outcome, resolved]) => {
          this.#env = resolved;
          if (
            !this.#stopping &&
            !this.#child &&
            !this.#restartPending &&
            generation === this.#launchGeneration &&
            (outcome === "fallback" || outcome === "attached")
          ) {
            if (
              this.#isStandaloneGatewayMode(ctx.config.get()) &&
              initialStandaloneGen !== this.#standaloneGeneration
            ) {
              return;
            }
            void this.#launch({ allowAttach: false });
            return;
          }
          if (
            outcome === "attached" &&
            this.#child &&
            !this.#stopping &&
            this.#options.resolveProxy &&
            !this.#activeProxy
          ) {
            void this.#syncRuntimeProxyForChild(this.#child, this.#attachedPid);
          }
          if (
            outcome === "attached" &&
            this.#pendingBinaryRotation &&
            !this.#options.deferBinaryRotationToCoordinator &&
            !this.#restartPending &&
            !this.#stopping
          ) {
            this.#requestRestart(true, {
              waitForModelInvokes: true,
              origin: "binary_rotation",
            });
          }
        },
      );
      return;
    }

    this.#initialAttachSettled = true;
    this.#initialAttachDone = Promise.resolve(this.getLastAttachTelemetry());
    if (!(env instanceof Promise) && !protect) {
      void this.#launch();
      return;
    }
    void envReady.then((resolved) => {
      this.#env = resolved;
      if (
        this.#stopping ||
        (this.#isStandaloneGatewayMode(ctx.config.get()) &&
          initialStandaloneGen !== this.#standaloneGeneration)
      ) {
        return;
      }
      void this.#launch();
    });
  }

  #isStandaloneGatewayMode(config: DesktopConfig): boolean {
    return isStandaloneGatewayInstall(config) && config.appMode === "gateway";
  }

  #clearRetry(onlyKind?: DaemonInstanceKind): boolean {
    if (this.#retry === undefined) return false;
    if (onlyKind !== undefined && this.#retryKind !== onlyKind) return false;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#retryKind = undefined;
    return true;
  }

  #beginPendingStandalone(kind: "attach" | "launch"): {
    readonly op: PendingStandaloneOperation;
    readonly finish: () => void;
  } {
    let settled = false;
    let resolvePending!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    const op: PendingStandaloneOperation = { promise, kind };
    this.#pendingStandaloneOps.add(op);
    const finish = (): void => {
      if (settled) return;
      settled = true;
      this.#pendingStandaloneOps.delete(op);
      resolvePending();
    };
    return { op, finish };
  }

  #abortAllPendingAttachStatusWaits(): void {
    for (const abort of [...this.#abortPendingAttachStatusWaits]) {
      abort();
    }
    this.#abortPendingAttachStatusWaits.clear();
  }

  #createRestartAttempt(origin: RestartAttemptOrigin): RestartAttemptToken {
    const id = ++this.#nextRestartAttemptId;
    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });
    const token: RestartAttemptToken = {
      id,
      origin,
      cancelled: false,
      settled: false,
      cancelPromise,
      cancel: () => {
        if (token.cancelled || token.settled) return;
        token.cancelled = true;
        if (
          token.launchGeneration !== undefined &&
          this.#launchGeneration === token.launchGeneration
        ) {
          this.#launchGeneration += 1;
        }
        resolveCancel();
      },
      markSettled: () => {
        token.settled = true;
      },
    };
    this.#pendingRestartAttempts.set(id, token);
    return token;
  }

  #cancelAllPendingRestartAttempts(): void {
    for (const attempt of [...this.#pendingRestartAttempts.values()]) {
      attempt.cancel();
    }
  }

  #startBackgroundStandaloneCleanup(reason: string): Promise<void> {
    const cleanup = this.stopStandaloneGateway(reason)
      .catch(() => undefined)
      .finally(() => {
        this.#backgroundStandaloneCleanups.delete(cleanup);
      });
    this.#backgroundStandaloneCleanups.add(cleanup);
    return cleanup;
  }

  async #awaitAndDrainPendingStandaloneForManaged(options: {
    readonly shutdownReason: string;
    readonly isCancelled?: () => boolean;
    readonly cancelSignal?: Promise<void>;
  }): Promise<"clear" | "cancelled"> {
    if (
      this.#pendingStandaloneOps.size > 0 ||
      this.#standaloneChildren.size > 0
    ) {
      this.#standaloneGeneration += 1;
      if (this.#standaloneStopActive === 0) {
        this.#standaloneStopReason = options.shutdownReason;
      }
    }
    while (true) {
      if (this.#stopping || options.isCancelled?.()) return "cancelled";
      const pending = [...this.#pendingStandaloneOps].map((op) => op.promise);
      if (pending.length > 0) {
        const waitAll = Promise.allSettled(pending);
        if (options.cancelSignal) {
          await Promise.race([waitAll, options.cancelSignal]);
          if (this.#stopping || options.isCancelled?.()) return "cancelled";
        } else {
          await waitAll;
        }
        continue;
      }
      this.#reconcileStandaloneBarrier({ allowActiveStandalone: true });
      const activeEntries = [...this.#standaloneChildren.values()].filter(
        (entry) => !entry.exited && !entry.unconfirmedExit,
      );
      if (activeEntries.length === 0) break;
      for (const entry of activeEntries) {
        if (this.#stopping || options.isCancelled?.()) return "cancelled";
        const term = this.#terminateStandaloneEntry(
          entry,
          options.shutdownReason,
        ).catch(() => undefined);
        if (options.cancelSignal) {
          await Promise.race([term, options.cancelSignal]);
          if (this.#stopping || options.isCancelled?.()) return "cancelled";
        } else {
          await term;
        }
      }
    }
    return "clear";
  }

  #resolvePendingDaemonModeAcksLost(): void {
    if (this.#pendingDaemonModeAcks.size === 0) return;
    const lost = {
      ok: false,
      errorCode: "ACK_LOST" as const,
      error:
        "Local Computer Daemon bridge closed before acknowledging mode change.",
    };
    for (const resolve of [...this.#pendingDaemonModeAcks.values()]) {
      resolve(lost);
    }
    this.#pendingDaemonModeAcks.clear();
  }

  #settleChildReadyWaiters(
    child: DaemonChild | undefined,
    event: ChildReadyWaitEvent,
  ): void {
    if (!child) return;
    const waiters = this.#childReadyWaiters.get(child);
    if (!waiters) return;
    this.#childReadyWaiters.delete(child);
    for (const waiter of waiters) waiter(event);
  }

  #clearActiveChildIdentity(): void {
    const previous = this.#child;
    this.#child = undefined;
    this.#childKind = undefined;
    this.#attachedPid = undefined;
    this.#attachedProcessIdentity = undefined;
    this.#observedDaemonMode = undefined;
    this.#daemonInstanceGeneration += 1;
    this.#observedDaemonModeEpoch += 1;
    this.#settleChildReadyWaiters(previous, { kind: "replaced" });
  }

  #recordUnconfirmedStandaloneAttach(params: {
    readonly reason: string;
    readonly child?: DaemonChild;
    readonly pid?: number;
  }): void {
    const pid = isSafeKillableChildPid(params.pid) ? params.pid : undefined;
    const hasProcessExitHook =
      typeof params.child?.onProcessExit === "function";
    const record: UnconfirmedStandaloneAttach = {
      reason: params.reason,
      pid,
      hasProcessExitHook,
      exited: false,
    };
    this.#unconfirmedStandaloneAttaches.add(record);
    if (hasProcessExitHook && params.child?.onProcessExit) {
      params.child.onProcessExit(() => {
        record.exited = true;
        this.#unconfirmedStandaloneAttaches.delete(record);
      });
    }
  }

  #reconcileStandaloneBarrier(options?: {
    readonly allowActiveStandalone?: boolean;
    readonly ignorePendingOp?: PendingStandaloneOperation;
  }): string | undefined {
    for (const [child, entry] of [...this.#standaloneChildren.entries()]) {
      if (entry.exited) {
        this.#standaloneChildren.delete(child);
        continue;
      }
      if (
        typeof child.onProcessExit !== "function" &&
        entry.pid !== undefined &&
        isProcessExited(entry.pid)
      ) {
        entry.exited = true;
        entry.unconfirmedExit = false;
        this.#standaloneChildren.delete(child);
      }
    }
    for (const record of [...this.#unconfirmedStandaloneAttaches]) {
      if (
        record.exited ||
        (!record.hasProcessExitHook &&
          record.pid !== undefined &&
          isProcessExited(record.pid))
      ) {
        record.exited = true;
        this.#unconfirmedStandaloneAttaches.delete(record);
      }
    }
    for (const record of this.#unconfirmedStandaloneAttaches) {
      return record.reason;
    }
    for (const entry of this.#standaloneChildren.values()) {
      if (entry.unconfirmedExit) {
        return "Previous standalone gateway daemon did not confirm OS process exit.";
      }
      if (!options?.allowActiveStandalone && !entry.exited) {
        return "Standalone gateway daemon is still running without confirmed OS process exit.";
      }
    }
    if (!options?.allowActiveStandalone) {
      for (const op of this.#pendingStandaloneOps) {
        if (op !== options?.ignorePendingOp) {
          return "Standalone gateway attachment is still pending; waiting for teardown and confirmed OS process exit.";
        }
      }
    }
    return undefined;
  }

  #trackStandaloneChild(
    child: DaemonChild,
    meta?: {
      readonly origin?: "spawned" | "attached";
      readonly pid?: number;
    },
  ): TrackedStandaloneChild {
    const existing = this.#standaloneChildren.get(child);
    if (existing) {
      if (existing.pid === undefined && isSafeKillableChildPid(meta?.pid)) {
        existing.pid = meta.pid;
      }
      return existing;
    }
    const origin = meta?.origin ?? "spawned";
    const pid = isSafeKillableChildPid(meta?.pid)
      ? meta.pid
      : isSafeKillableChildPid(child.pid)
        ? child.pid
        : undefined;
    if (origin === "attached" && pid !== undefined) {
      // Replacing an earlier bridge-disconnected attached handle for the exact
      // same OS PID avoids duplicate stop attempts while keeping exit tracking.
      for (const [otherChild, otherEntry] of [
        ...this.#standaloneChildren.entries(),
      ]) {
        if (
          otherChild !== child &&
          otherEntry.origin === "attached" &&
          otherEntry.bridgeClosed &&
          otherEntry.pid === pid &&
          !otherEntry.terminating
        ) {
          this.#standaloneChildren.delete(otherChild);
        }
      }
    }
    const requireVerifiedProcessExit =
      origin === "attached" ||
      typeof child.onProcessExit === "function" ||
      child.mode === "socket";
    const entry: TrackedStandaloneChild = {
      child,
      origin,
      pid,
      requireVerifiedProcessExit,
      bridgeClosed: false,
      exited: false,
      unconfirmedExit: false,
      terminating: undefined,
    };
    this.#standaloneChildren.set(child, entry);
    const onConfirmedExit = (): void => {
      entry.exited = true;
      entry.unconfirmedExit = false;
      this.#standaloneChildren.delete(child);
    };
    if (typeof child.onProcessExit === "function") {
      child.onProcessExit(onConfirmedExit);
      child.onExit(() => {
        entry.bridgeClosed = true;
      });
    } else if (origin === "attached" || child.mode === "socket") {
      // Bridge disconnect/close NEVER proves OS process exit for attached or
      // detached-socket children without an OS onProcessExit hook.
      child.onExit(() => {
        entry.bridgeClosed = true;
        if (entry.pid !== undefined && isProcessExited(entry.pid)) {
          onConfirmedExit();
        }
      });
    } else {
      child.onExit(onConfirmedExit);
    }
    return entry;
  }

  async #terminateStandaloneEntry(
    entry: TrackedStandaloneChild,
    reason: string,
  ): Promise<void> {
    if (
      !entry.exited &&
      typeof entry.child.onProcessExit !== "function" &&
      entry.pid !== undefined &&
      isProcessExited(entry.pid)
    ) {
      entry.exited = true;
      entry.unconfirmedExit = false;
    }
    if (entry.exited) {
      this.#standaloneChildren.delete(entry.child);
      if (this.#child === entry.child) {
        this.#clearActiveChildIdentity();
      }
      return;
    }
    if (entry.terminating) {
      const exited = await entry.terminating;
      if (exited) {
        entry.exited = true;
        entry.unconfirmedExit = false;
        this.#standaloneChildren.delete(entry.child);
      } else if (!entry.exited) {
        entry.unconfirmedExit = true;
        throw new Error(
          "Timed out waiting for standalone gateway daemon to exit.",
        );
      }
      return;
    }
    const isActiveChild = this.#child === entry.child;
    let closingDriver: Promise<void> | undefined;
    if (isActiveChild) {
      this.#failPendingLocalmodelsApplies(
        "daemon_restarting",
        "Standalone local computer daemon was stopped",
      );
      closingDriver = this.#closeDriver();
      this.#clearActiveChildIdentity();
      this.#resolvePendingDrainAcksUnconfirmed();
      this.#resolvePendingDaemonModeAcksLost();
      this.#resetAllActivity();
      this.#setComputerUseApps([]);
      this.#setForegroundLease(undefined);
      this.#setConnection("disconnected");
    }
    const rawTerm = this.#terminateHandle(entry.child, {
      shutdownReason: reason,
      requireVerifiedProcessExit: entry.requireVerifiedProcessExit,
      ...(entry.pid !== undefined ? { attachedPid: entry.pid } : {}),
      bridgeClosed: entry.bridgeClosed,
    }).then((res) => res.exited);
    const termPromise = rawTerm.finally(() => {
      if (entry.terminating === termPromise) {
        entry.terminating = undefined;
      }
    });
    entry.terminating = termPromise;
    const activeTerm = termPromise.then(
      () => undefined,
      () => undefined,
    );
    this.#activeTermination = activeTerm;
    try {
      const exited = await termPromise;
      if (exited) {
        entry.exited = true;
        entry.unconfirmedExit = false;
        this.#standaloneChildren.delete(entry.child);
      } else if (!entry.exited) {
        entry.unconfirmedExit = true;
        throw new Error(
          "Timed out waiting for standalone gateway daemon to exit.",
        );
      }
    } finally {
      if (this.#activeTermination === activeTerm) {
        this.#activeTermination = undefined;
      }
      if (isActiveChild) {
        this.#closeActiveProxy();
        await this.#waitDriver(closingDriver);
      }
    }
  }

  /**
   * Stops and terminates any active, pending-attach, or draining standalone
   * gateway daemon instance by explicit instance ownership (never skipping
   * merely because `config.computerId` is now populated, and never touching a
   * managed daemon child or managed crash-retry timer). Throws if a
   * running/draining standalone child fails to confirm OS exit or if an
   * in-flight standalone attachment timed out without confirmed exit.
   */
  async stopStandaloneGateway(reason = "standalone_rollback"): Promise<void> {
    this.#standaloneGeneration += 1;
    this.#standaloneStopReason = reason;
    this.#standaloneStopActive += 1;
    let stoppedAny = this.#clearRetry("standalone");
    try {
      while (true) {
        const pending = [...this.#pendingStandaloneOps].map((op) => op.promise);
        if (pending.length > 0) {
          await Promise.allSettled(pending);
          continue;
        }
        // Reconcile any OS PIDs that have already exited before iterating.
        this.#reconcileStandaloneBarrier({ allowActiveStandalone: true });
        const standaloneEntries: TrackedStandaloneChild[] = [];
        if (this.#child && this.#childKind === "standalone") {
          standaloneEntries.push(
            this.#trackStandaloneChild(this.#child, {
              pid: this.#attachedPid ?? this.#child.pid,
            }),
          );
        }
        for (const entry of this.#standaloneChildren.values()) {
          if (!standaloneEntries.includes(entry)) {
            standaloneEntries.push(entry);
          }
        }
        if (standaloneEntries.length === 0) break;
        stoppedAny = true;
        for (const entry of standaloneEntries) {
          await this.#terminateStandaloneEntry(entry, reason);
        }
      }
      const unconfirmedReason = this.#reconcileStandaloneBarrier();
      if (unconfirmedReason) {
        throw new Error(unconfirmedReason);
      }
    } finally {
      this.#standaloneStopActive -= 1;
    }

    if (stoppedAny && !this.#child && this.#retryKind !== "managed") {
      this.#setState("stopped");
    }
  }

  /**
   * Waits boundedly for any pending, restarting, or configured replacement
   * managed daemon to become ready during a standalone-to-full upgrade so
   * GatewayModeController can switch it to `"full"` mode and verify the ACK.
   */
  async waitForManagedDaemonForUpgrade(
    timeoutMs = 5_000,
  ): Promise<"ready" | "not_ready" | "not_configured"> {
    if (this.#stopping || !this.#ctx) return "not_ready";
    if (this.#reconcileStandaloneBarrier() !== undefined) return "not_ready";
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const remainingMs = (): number => Math.max(0, deadline - Date.now());

    if (
      this.#child &&
      this.#childKind === "managed" &&
      this.#state === "ready"
    ) {
      return "ready";
    }

    let ownedRestartAttempt: RestartAttemptToken | undefined;
    if (this.#flushPendingImmediateRestart) {
      const flushed = this.#flushPendingImmediateRestart(true);
      if (flushed?.origin === "upgrade_readiness") {
        ownedRestartAttempt = flushed;
      }
    }
    const cancelOwnedRestart = (): void => {
      ownedRestartAttempt?.cancel();
    };
    const waitForPendingRestarts = async (): Promise<boolean> => {
      if (this.#pendingRestartAttempts.size === 0) return false;
      const observedRestartChain = this.#restarting;
      const restartBudget = remainingMs();
      if (restartBudget <= 0) return true;
      let timedOut = false;
      let restartTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          observedRestartChain,
          new Promise<void>((resolve) => {
            restartTimer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, restartBudget);
            restartTimer.unref?.();
          }),
        ]);
      } finally {
        if (restartTimer !== undefined) clearTimeout(restartTimer);
      }
      return timedOut;
    };

    const restartTimedOut = await waitForPendingRestarts();
    if (restartTimedOut) {
      cancelOwnedRestart();
    }
    if (this.#stopping || !this.#ctx) return "not_ready";
    if (this.#reconcileStandaloneBarrier() !== undefined) return "not_ready";

    if (this.#child && this.#childKind === "managed") {
      if (this.#state === "ready") return "ready";
      if (remainingMs() <= 0) return "not_ready";
      const ready = await this.waitUntilReady(remainingMs());
      return ready && this.#childKind === "managed" ? "ready" : "not_ready";
    }
    if (restartTimedOut || remainingMs() <= 0) {
      cancelOwnedRestart();
      return "not_ready";
    }

    const config = this.#ctx.config.get();
    const enrolledComputerId = config.computerId?.trim();
    const hasValidCredential = Boolean(
      enrolledComputerId &&
      config.tenantId &&
      this.#options.credentials.read()?.computerId === enrolledComputerId,
    );
    if (this.#retryKind === "managed" || this.#state === "crashed") {
      return "not_ready";
    }
    if (!hasValidCredential) {
      return "not_configured";
    }

    if (!this.#env && this.#envReady) {
      let envTimer: NodeJS.Timeout | undefined;
      try {
        const resolvedEnv = await Promise.race([
          this.#envReady,
          new Promise<undefined>((resolve) => {
            envTimer = setTimeout(() => resolve(undefined), remainingMs());
            envTimer.unref?.();
          }),
        ]);
        if (resolvedEnv && !this.#env) this.#env = resolvedEnv;
      } finally {
        if (envTimer !== undefined) clearTimeout(envTimer);
      }
    }
    if (this.#stopping || !this.#ctx || !this.#env) return "not_ready";
    if (this.#reconcileStandaloneBarrier() !== undefined) return "not_ready";

    while (!this.#child && this.#pendingRestartAttempts.size > 0) {
      const lateRestartTimedOut = await waitForPendingRestarts();
      if (lateRestartTimedOut || this.#stopping || !this.#ctx) {
        return "not_ready";
      }
      if (this.#reconcileStandaloneBarrier() !== undefined) return "not_ready";
    }

    if (!this.#child) {
      const budgetBeforeLaunch = remainingMs();
      if (budgetBeforeLaunch <= 0) return "not_ready";
      if (
        this.#cancelPendingImmediateRestart &&
        this.#pendingImmediateRestartOrigin === "computer_changed" &&
        Boolean(this.#ctx.config.get().computerId?.trim())
      ) {
        this.#cancelPendingImmediateRestart();
      } else if (this.#flushPendingImmediateRestart) {
        this.#flushPendingImmediateRestart(false);
        while (!this.#child && this.#pendingRestartAttempts.size > 0) {
          const lateFlushedTimedOut = await waitForPendingRestarts();
          if (lateFlushedTimedOut || this.#stopping || !this.#ctx) {
            return "not_ready";
          }
          if (this.#reconcileStandaloneBarrier() !== undefined) {
            return "not_ready";
          }
        }
      }
    }

    if (!this.#child && this.#pendingRestartAttempts.size === 0) {
      const budgetBeforeLaunch = remainingMs();
      if (budgetBeforeLaunch <= 0) return "not_ready";
      let launchCancelled = false;
      let resolveLaunchCancel!: () => void;
      const launchCancelSignal = new Promise<void>((resolve) => {
        resolveLaunchCancel = resolve;
      });
      let launchTimedOut = false;
      let launchTimer: NodeJS.Timeout | undefined;
      let launchAttemptGen: number | undefined;
      const launchPromise = this.#launch({
        allowAttach: true,
        isCancelled: () => launchCancelled,
        cancelSignal: launchCancelSignal,
        onLaunchGeneration: (gen) => {
          launchAttemptGen = gen;
        },
      });
      try {
        await Promise.race([
          launchPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            launchTimer = setTimeout(() => {
              launchTimedOut = true;
              resolve();
            }, budgetBeforeLaunch);
            launchTimer.unref?.();
          }),
        ]);
      } finally {
        if (launchTimer !== undefined) clearTimeout(launchTimer);
      }
      if (launchTimedOut) {
        launchCancelled = true;
        resolveLaunchCancel();
        if (
          launchAttemptGen !== undefined &&
          this.#launchGeneration === launchAttemptGen
        ) {
          this.#launchGeneration += 1;
        }
        return "not_ready";
      }
    }
    if (this.#stopping || !this.#ctx) return "not_ready";
    if (!this.#child || this.#childKind !== "managed") return "not_ready";
    if (this.#state === "ready") return "ready";
    const budgetBeforeReady = remainingMs();
    if (budgetBeforeReady <= 0) return "not_ready";
    const ready = await this.waitUntilReady(budgetBeforeReady);
    return ready && this.#childKind === "managed" ? "ready" : "not_ready";
  }

  /**
   * Ensures the Go daemon is running in zero-DB standalone gateway mode and
   * waits boundedly for the bridge to become ready. Used when entering
   * Standalone Gateway from Setup or cold-booting standalone mode.
   */
  async ensureStandaloneGatewayStarted(timeoutMs = 12_000): Promise<boolean> {
    if (this.#stopping || !this.#ctx) return false;
    const config = this.#ctx.config.get();
    if (!this.#isStandaloneGatewayMode(config)) return false;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const remainingMs = (): number => Math.max(0, deadline - Date.now());
    if (!this.#env && this.#envReady) {
      let envTimer: NodeJS.Timeout | undefined;
      try {
        const resolvedEnv = await Promise.race([
          this.#envReady,
          new Promise<undefined>((resolve) => {
            envTimer = setTimeout(() => resolve(undefined), remainingMs());
            envTimer.unref?.();
          }),
        ]);
        if (resolvedEnv && !this.#env) this.#env = resolvedEnv;
      } finally {
        if (envTimer !== undefined) clearTimeout(envTimer);
      }
      if (this.#stopping) return false;
      if (!this.#env) return false;
    }
    if (!this.#env) {
      this.#env = {};
    }
    if (this.#backgroundStandaloneCleanups.size > 0) {
      const cleanupBudget = remainingMs();
      if (cleanupBudget <= 0) return false;
      let cleanupTimedOut = false;
      let cleanupTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.#backgroundStandaloneCleanups]),
          new Promise<void>((resolve) => {
            cleanupTimer = setTimeout(() => {
              cleanupTimedOut = true;
              resolve();
            }, cleanupBudget);
            cleanupTimer.unref?.();
          }),
        ]);
      } finally {
        if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      }
      if (cleanupTimedOut || this.#stopping || !this.#ctx) return false;
      if (!this.#isStandaloneGatewayMode(this.#ctx.config.get())) return false;
    }
    if (
      this.#child &&
      this.#childKind === "standalone" &&
      this.#state === "ready"
    ) {
      return true;
    }
    if (this.#child && this.#childKind !== "standalone") {
      return false;
    }
    this.#clearRetry("standalone");
    this.#failures = 0;
    this.#startFailures = 0;
    this.#setFailure(undefined);
    let launchedHere = false;
    try {
      if (!this.#child) {
        const launchBudget = remainingMs();
        if (launchBudget <= 0) return false;
        launchedHere = true;
        let launchCancelled = false;
        let resolveLaunchCancel!: () => void;
        const launchCancelSignal = new Promise<void>((resolve) => {
          resolveLaunchCancel = resolve;
        });
        let launchTimedOut = false;
        let launchTimer: NodeJS.Timeout | undefined;
        let launchAttemptGen: number | undefined;
        const standaloneAttemptGen = this.#standaloneGeneration;
        const launchPromise = this.#launch({
          allowAttach: true,
          throwOnFailure: true,
          isCancelled: () => launchCancelled,
          cancelSignal: launchCancelSignal,
          onLaunchGeneration: (gen) => {
            launchAttemptGen = gen;
          },
        });
        let launchError: unknown;
        let hasLaunchError = false;
        const settledLaunch = launchPromise.catch((error: unknown) => {
          launchError = error;
          hasLaunchError = true;
        });
        try {
          await Promise.race([
            settledLaunch,
            new Promise<void>((resolve) => {
              launchTimer = setTimeout(() => {
                launchTimedOut = true;
                resolve();
              }, launchBudget);
              launchTimer.unref?.();
            }),
          ]);
        } finally {
          if (launchTimer !== undefined) clearTimeout(launchTimer);
        }
        if (launchTimedOut) {
          launchCancelled = true;
          resolveLaunchCancel();
          if (
            launchAttemptGen !== undefined &&
            this.#launchGeneration === launchAttemptGen
          ) {
            this.#launchGeneration += 1;
          }
          if (this.#standaloneGeneration === standaloneAttemptGen) {
            this.#standaloneGeneration += 1;
          }
          // Decouple bounded startup return from stalled attach/teardown while
          // keeping tracked background cleanup and the standalone barrier armed.
          void this.#startBackgroundStandaloneCleanup(
            "standalone_start_timeout",
          );
          return false;
        }
        if (hasLaunchError) {
          throw launchError;
        }
      }
      if (
        this.#state === "ready" &&
        this.#child &&
        this.#childKind === "standalone"
      ) {
        return true;
      }
      const readyBudget = remainingMs();
      const ready =
        readyBudget > 0 ? await this.waitUntilReady(readyBudget) : false;
      if (!ready) {
        if (
          launchedHere ||
          this.#childKind === "standalone" ||
          this.#standaloneChildren.size > 0 ||
          this.#pendingStandaloneOps.size > 0
        ) {
          const cleanup = this.#startBackgroundStandaloneCleanup(
            "standalone_start_timeout",
          );
          await Promise.race([
            cleanup,
            new Promise<void>((resolve) => setImmediate(resolve)),
          ]);
        }
        return false;
      }
      return true;
    } catch (error) {
      if (
        launchedHere ||
        this.#childKind === "standalone" ||
        this.#standaloneChildren.size > 0 ||
        this.#pendingStandaloneOps.size > 0
      ) {
        const cleanup = this.#startBackgroundStandaloneCleanup(
          "standalone_start_failed",
        );
        await Promise.race([
          cleanup,
          new Promise<void>((resolve) => setImmediate(resolve)),
        ]);
      }
      throw error;
    }
  }

  async #tryEarlyStartupAttach(
    socketPath: string,
    generation: number,
    onStatusAttached?: () => void,
  ): Promise<"attached" | "aborted" | "fallback"> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping || this.#child) return "aborted";
    const standaloneGen = this.#standaloneGeneration;
    const config = ctx.config.get();
    if (this.#isStandaloneGatewayMode(config)) {
      const result = await this.#tryAttachExistingDaemon(
        socketPath,
        STANDALONE_GATEWAY_RUNNER_ID,
        generation,
        "standalone",
        standaloneGen,
        onStatusAttached,
      );
      return result.outcome;
    }
    if (!config.computerId || !config.tenantId) return "fallback";
    const credential = this.#options.credentials.read();
    if (credential?.computerId !== config.computerId) return "fallback";
    const result = await this.#tryAttachExistingDaemon(
      socketPath,
      config.computerId,
      generation,
      "managed",
      undefined,
      onStatusAttached,
    );
    return result.outcome;
  }

  // A failed repair still launches the daemon: it then names the path it
  // refuses, which setup shows.
  #protect(): Promise<void> | undefined {
    const protect = this.#options.protect;
    if (!protect) return undefined;
    const started = Date.now();
    const directory = this.#options.directory;
    return protect([directory, path.join(directory, "state")]).then(
      () =>
        this.#ctx?.log.info("computer_daemon.protected", {
          ms: Date.now() - started,
        }),
      (error: unknown) =>
        this.#ctx?.log.warn("computer_daemon.protect_failed", {
          error: String(error),
        }),
    );
  }

  // Notifies the live Daemon to record the structured stop-tasks shutdown
  // reason and stop active Computer Use tasks WITHOUT closing the channel yet,
  // so local model unloading can still delegate through the live Daemon before
  // `stop()` terminates the Daemon process.
  prepareStopTasksOnQuit(): void {
    this.#stopping = true;
    this.#pendingShutdownReason = DAEMON_STOP_TASKS_SHUTDOWN_REASON;
    this.#clearRetry();
    if (this.#cancelPendingImmediateRestart) {
      this.#cancelPendingImmediateRestart();
    }
    this.#clearIdleRestart();
    const child = this.#child;
    if (!child) return;
    this.#send(child, {
      type: child.mode === "socket" ? "prepare_shutdown" : "shutdown",
      reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
    });
    this.#send(child, { type: "computer_use.stop_all" });
  }

  // Marks the next stop("update") to terminate the live Daemon cleanly rather
  // than detaching it (used for clean-restart updates and macOS TCC relaunches).
  prepareHostRestartTermination(
    reason: string = DAEMON_HOST_RESTART_SHUTDOWN_REASON,
  ): void {
    this.#pendingShutdownReason = reason;
  }

  // Detaches from a socket-managed Daemon during an app update restart so
  // active sessions keep running uninterrupted until the new Desktop shell
  // reattaches. Falls back to normal termination in stdio mode (Windows).
  async detachForUpdate(): Promise<void> {
    this.#stopping = true;
    this.#launchGeneration += 1;
    this.#standaloneGeneration += 1;
    this.#cancelAllPendingRestartAttempts();
    this.#abortAllPendingAttachStatusWaits();
    this.#failPendingLocalmodelsApplies(
      "daemon_restarting",
      "Local computer daemon was detached for update",
    );
    this.#pendingBinaryRotation = false;
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    this.#resolvePendingDrainAcksUnconfirmed();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearRetry();
    if (this.#cancelPendingImmediateRestart) {
      this.#cancelPendingImmediateRestart();
    }
    this.#clearIdleRestart();
    const child = this.#child;
    this.#closeActiveProxy();
    if (!child) {
      await this.#waitDriver(this.#closeDriver());
      this.#setState("stopped");
      return;
    }
    if (!child.detach) {
      await this.#terminate(DAEMON_HOST_RESTART_SHUTDOWN_REASON);
      this.#setState("stopped");
      return;
    }
    this.#clearActiveChildIdentity();
    this.#standaloneChildren.delete(child);
    const closingDriver = this.#closeDriver();
    this.#resetAllActivity();
    this.#setComputerUseApps([]);
    this.#setForegroundLease(undefined);
    this.#setConnection("disconnected");
    try {
      await child.detach();
      this.#ctx?.log.info("computer_daemon.detached_for_update");
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.detach_failed", {
        error: String(error),
      });
    }
    await this.#waitDriver(closingDriver);
    this.#setState("stopped");
  }

  async stop(reason: StopReason = "quit"): Promise<void> {
    if (
      reason === "update" &&
      !this.#pendingShutdownReason &&
      this.#child?.detach
    ) {
      await this.detachForUpdate();
      return;
    }
    this.#stopping = true;
    this.#stopRuntimeProxyWatch();
    this.#cancelAllPendingRestartAttempts();
    this.#abortAllPendingAttachStatusWaits();
    this.#failPendingLocalmodelsApplies(
      "daemon_stopping",
      "Local computer daemon is stopping",
    );
    this.#pendingBinaryRotation = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearRetry();
    if (this.#cancelPendingImmediateRestart) {
      this.#cancelPendingImmediateRestart();
    }
    this.#clearIdleRestart();
    const shutdownReason =
      this.#pendingShutdownReason ??
      (reason === "update" ? DAEMON_HOST_RESTART_SHUTDOWN_REASON : undefined);
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    await this.#terminate({
      ...(shutdownReason ? { shutdownReason } : {}),
      stopManagedServices: reason === "quit",
    });
    this.#setState("stopped");
  }

  async setAirgap(
    enabled: boolean,
    source = "desktop",
    timeoutMs = 3_000,
  ): Promise<{ readonly acked: boolean; readonly blockedCount: number }> {
    if (!this.#child) {
      return { acked: false, blockedCount: 0 };
    }
    const id = randomBytes(8).toString("hex");
    if (enabled) {
      this.#closeActiveProxy();
    }
    const restoringProxy = !enabled && Boolean(this.#options.resolveProxy);
    if (restoringProxy) {
      this.#proxySyncInFlight += 1;
    }
    try {
      const result = await new Promise<{
        readonly acked: boolean;
        readonly blockedCount: number;
      }>((resolve) => {
        const timer = setTimeout(() => {
          this.#pendingAirgapAcks.delete(id);
          resolve({ acked: false, blockedCount: 0 });
        }, timeoutMs);
        timer.unref?.();
        this.#pendingAirgapAcks.set(id, (ack) => {
          clearTimeout(timer);
          if (!ack) {
            resolve({ acked: false, blockedCount: 0 });
            return;
          }
          resolve({ acked: true, blockedCount: ack.blockedCount });
        });
        const sent = this.#send(this.#child, {
          type: "airgap.set",
          id,
          enabled,
          source,
        });
        if (!sent) {
          clearTimeout(timer);
          this.#pendingAirgapAcks.delete(id);
          resolve({ acked: false, blockedCount: 0 });
        }
      });
      if (!enabled && result.acked && this.#child && !this.#stopping) {
        void this.syncRuntimeProxy();
      }
      return result;
    } finally {
      if (restoringProxy) {
        this.#proxySyncInFlight -= 1;
      }
    }
  }

  async setRuntimeModule(
    moduleId: string,
    enabled: boolean,
    timeoutMs = 3_000,
  ): Promise<boolean> {
    if (!this.#child) {
      return false;
    }
    const id = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pendingModuleAcks.delete(id);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      this.#pendingModuleAcks.set(id, (acked) => {
        clearTimeout(timer);
        resolve(acked);
      });
      const sent = this.#send(this.#child, {
        type: "module.set",
        id,
        module: moduleId,
        enabled,
      });
      if (!sent) {
        clearTimeout(timer);
        this.#pendingModuleAcks.delete(id);
        resolve(false);
      }
    });
  }

  async setDaemonMode(
    mode: "full" | "gateway_only",
    timeoutMs = 5_000,
  ): Promise<{
    readonly ok: boolean;
    readonly mode?: string;
    readonly daemonGeneration?: number;
    readonly running?: number;
    readonly modelInvokes?: number;
    readonly errorCode?:
      | "DAEMON_NOT_RUNNING"
      | "NOT_SENT"
      | "ACK_TIMEOUT"
      | "ACK_LOST"
      | "REJECTED";
    readonly error?: string;
  }> {
    if (!this.#child) {
      return {
        ok: false,
        errorCode: "DAEMON_NOT_RUNNING",
        error: "Local Computer Daemon is not running.",
      };
    }
    const expectedGeneration = this.#daemonInstanceGeneration;
    const id = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pendingDaemonModeAcks.delete(id);
        resolve({
          ok: false,
          errorCode: "ACK_TIMEOUT",
          error: "Timed out waiting for Local Computer Daemon mode ack.",
        });
      }, timeoutMs);
      timer.unref?.();
      this.#pendingDaemonModeAcks.set(id, (ack) => {
        clearTimeout(timer);
        if (
          ack.ok &&
          ack.daemonGeneration !== undefined &&
          ack.daemonGeneration !== expectedGeneration
        ) {
          resolve({
            ok: false,
            errorCode: "ACK_LOST",
            error:
              "Local Computer Daemon restarted before acknowledging mode change.",
          });
          return;
        }
        resolve(ack);
      });
      const sent = this.#sendImmediate(this.#child, {
        type: "daemon_mode.set",
        id,
        mode,
      });
      if (!sent) {
        clearTimeout(timer);
        this.#pendingDaemonModeAcks.delete(id);
        resolve({
          ok: false,
          errorCode: "NOT_SENT",
          error:
            "Local Computer Daemon desktop bridge is not connected; daemon_mode.set was not sent.",
        });
      }
    });
  }

  // Stops the daemon for an explicit "Quit and Stop Tasks" or force-update
  // confirmation by sending a structured shutdown reason before closing stdin.
  async stopTasksAndTerminate(
    reason: string = DAEMON_STOP_TASKS_SHUTDOWN_REASON,
  ): Promise<void> {
    this.#stopping = true;
    this.#stopRuntimeProxyWatch();
    this.#cancelAllPendingRestartAttempts();
    this.#abortAllPendingAttachStatusWaits();
    this.#pendingBinaryRotation = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearRetry();
    if (this.#cancelPendingImmediateRestart) {
      this.#cancelPendingImmediateRestart();
    }
    this.#clearIdleRestart();
    this.#pendingShutdownReason = undefined;
    this.#pendingReloadShutdownReason = undefined;
    await this.#terminate({ shutdownReason: reason });
    this.#setState("stopped");
  }

  #clearIdleRestart(): void {
    const cancel = this.#cancelIdleRestart;
    if (!cancel) return;
    this.#cancelIdleRestart = undefined;
    this.#restartPending = false;
    cancel();
  }

  // Events that arrive together (enrollment emits computer and grants
  // changes back to back) cause a single restart.
  #requestRestart(
    whenIdle: boolean,
    options?: {
      readonly waitForModelInvokes?: boolean;
      readonly origin?: RestartAttemptOrigin;
    },
  ): void {
    if (this.#stopping) return;
    if (!whenIdle) {
      this.#clearIdleRestart();
    }
    const ctx = this.#ctx;
    if (!this.#env || !ctx || this.#restartPending) return;
    this.#restartPending = true;
    const waitForModelInvokes = options?.waitForModelInvokes === true;
    const origin: RestartAttemptOrigin = options?.origin ?? "config_reload";
    const isIdle = (): boolean =>
      waitForModelInvokes
        ? this.#running + this.#modelInvokes === 0
        : this.#running === 0;
    const restart = (
      effectiveOrigin: RestartAttemptOrigin = origin,
    ): RestartAttemptToken => {
      this.#restartPending = false;
      this.#failures = 0;
      this.#startFailures = 0;
      this.#setFailure(undefined);
      return this.#startRestart({
        propagateError: false,
        origin: effectiveOrigin,
      }).token;
    };
    if (!whenIdle || isIdle()) {
      const timer = setImmediate(() => {
        this.#pendingImmediateRestartOrigin = undefined;
        this.#flushPendingImmediateRestart = undefined;
        this.#cancelPendingImmediateRestart = undefined;
        restart();
      });
      this.#pendingImmediateRestartOrigin = origin;
      this.#cancelPendingImmediateRestart = () => {
        clearImmediate(timer);
        this.#pendingImmediateRestartOrigin = undefined;
        this.#flushPendingImmediateRestart = undefined;
        this.#cancelPendingImmediateRestart = undefined;
        this.#restartPending = false;
      };
      this.#flushPendingImmediateRestart = (
        adoptAsUpgradeOwned?: boolean,
      ): RestartAttemptToken => {
        clearImmediate(timer);
        this.#pendingImmediateRestartOrigin = undefined;
        this.#flushPendingImmediateRestart = undefined;
        this.#cancelPendingImmediateRestart = undefined;
        const canAdopt =
          adoptAsUpgradeOwned === true &&
          origin === "computer_changed" &&
          Boolean(this.#ctx?.config.get().computerId?.trim());
        return restart(canAdopt ? "upgrade_readiness" : origin);
      };
      return;
    }
    let cancelled = false;
    const checkIdle = (): void => {
      if (cancelled || !isIdle()) return;
      cancel();
      restart();
    };
    const offActivity = ctx.bus.on("runtime.activity", checkIdle);
    const offModelActivity = waitForModelInvokes
      ? ctx.bus.on("runtime.model_activity", checkIdle)
      : undefined;
    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      if (this.#cancelIdleRestart === cancel) {
        this.#cancelIdleRestart = undefined;
      }
      offActivity();
      offModelActivity?.();
    };
    this.#cancelIdleRestart = cancel;
  }

  // Restarts never overlap: the next daemon starts after the previous exited.
  #restart(options?: {
    readonly propagateError?: boolean;
    readonly origin?: RestartAttemptOrigin;
  }): Promise<DaemonRestartResult> {
    return this.#startRestart(options).promise;
  }

  #startRestart(options?: {
    readonly propagateError?: boolean;
    readonly origin?: RestartAttemptOrigin;
  }): {
    readonly token: RestartAttemptToken;
    readonly promise: Promise<DaemonRestartResult>;
  } {
    const propagateError = options?.propagateError === true;
    const origin: RestartAttemptOrigin = options?.origin ?? "config_reload";
    let cycleError: Error | undefined;
    let launchedPid: number | undefined;
    const attempt = this.#createRestartAttempt(origin);
    const abortIfCancelled = (): boolean => {
      if (!attempt.cancelled && !this.#stopping) return false;
      if (propagateError) {
        throw new Error(
          this.#stopping
            ? "Local Computer Daemon is stopping before restart completed"
            : "Local Computer Daemon restart was cancelled before replacement child launched",
        );
      }
      return true;
    };
    const cycle = this.#restarting.then(async () => {
      try {
        if (abortIfCancelled()) return;
        // An earlier restart can arm a retry while this one is queued.
        this.#clearRetry();
        // Wait for loginShell/protect environment resolution BEFORE terminating
        // an attached Daemon so `#launch()` never silently returns on `!this.#env`.
        if (!this.#env && this.#envReady) {
          const resolvedEnv = await Promise.race([
            this.#envReady,
            attempt.cancelPromise.then(() => undefined),
          ]);
          if (resolvedEnv && !this.#env) this.#env = resolvedEnv;
          if (abortIfCancelled()) return;
        }
        const shutdownReason = this.#pendingBinaryRotation
          ? DAEMON_BINARY_ROTATION_SHUTDOWN_REASON
          : this.#pendingReloadShutdownReason;
        this.#pendingBinaryRotation = false;
        this.#pendingReloadShutdownReason = undefined;
        if (
          !this.#stopping &&
          !attempt.cancelled &&
          shutdownReason !== DAEMON_STOP_TASKS_SHUTDOWN_REASON &&
          this.#options.waitForGatewayDrain
        ) {
          await Promise.race([
            this.#options.waitForGatewayDrain(10_000).catch(() => undefined),
            attempt.cancelPromise,
          ]);
          if (abortIfCancelled()) return;
        }
        await this.#terminate({
          ...(shutdownReason ? { shutdownReason } : {}),
          failOnUnconfirmedExit: origin === "binary_rotation",
        });
        if (abortIfCancelled()) return;
        if (
          this.#ctx &&
          !this.#isStandaloneGatewayMode(this.#ctx.config.get())
        ) {
          const pendingOutcome =
            await this.#awaitAndDrainPendingStandaloneForManaged({
              shutdownReason: shutdownReason ?? "computer_changed",
              isCancelled: () => attempt.cancelled,
              cancelSignal: attempt.cancelPromise,
            });
          if (
            pendingOutcome === "cancelled" ||
            attempt.cancelled ||
            this.#stopping
          ) {
            if (propagateError) {
              throw new Error(
                this.#stopping
                  ? "Local Computer Daemon is stopping before restart completed"
                  : "Local Computer Daemon restart was cancelled before replacement child launched",
              );
            }
            return;
          }
        }
        const standaloneBlockReason = this.#reconcileStandaloneBarrier();
        if (standaloneBlockReason) {
          this.#ctx?.log.warn(
            "computer_daemon.launch_blocked_unconfirmed_standalone",
            { reason: standaloneBlockReason },
          );
          this.#setConnection("disconnected");
          this.#setState("stopped");
          if (propagateError) {
            throw new Error(standaloneBlockReason);
          }
          return;
        }
        if (abortIfCancelled()) return;
        const launchPromise = this.#launch({
          allowAttach: false,
          throwOnFailure: propagateError,
          ...(origin === "binary_rotation"
            ? { requireFreshBridgePeer: true }
            : {}),
          isCancelled: () => attempt.cancelled,
          cancelSignal: attempt.cancelPromise,
          onLaunchGeneration: (gen) => {
            attempt.launchGeneration = gen;
          },
        });
        // Absorb late rejections if this attempt is cancelled before launchPromise settles.
        launchPromise.catch(() => undefined);
        const launchOutcome = await Promise.race([
          launchPromise,
          attempt.cancelPromise.then(
            (): LaunchOutcome => ({ kind: "skipped" }),
          ),
        ]);
        if (abortIfCancelled()) return;
        if (launchOutcome.kind !== "launched") {
          if (propagateError) {
            throw new Error(
              "Local Computer Daemon restart did not launch a replacement child",
            );
          }
          return;
        }
        if (launchOutcome.syncExit) {
          if (origin === "binary_rotation" || propagateError) {
            throw formatRotatedChildExitError(
              launchOutcome.syncExit.code,
              launchOutcome.syncExit.reason,
            );
          }
          return;
        }
        launchedPid = launchOutcome.pid;
        const launchedChild = launchOutcome.child;
        if (
          origin === "binary_rotation" &&
          launchedChild.mode === "socket" &&
          typeof launchedChild.onProcessExit === "function"
        ) {
          await this.#waitForRotatedChildReady(launchedChild, attempt);
          if (abortIfCancelled()) return;
        }
      } finally {
        attempt.markSettled();
        this.#pendingRestartAttempts.delete(attempt.id);
      }
    });
    const settled = cycle.catch((error: unknown) => {
      cycleError = error instanceof Error ? error : new Error(String(error));
      // A cycle that threw must not leave the chain rejected, or every
      // later restart would silently not run.
      this.#ctx?.log.warn("computer_daemon.restart_failed", {
        error: cycleError.message,
      });
    });
    this.#restarting = settled;
    const promise = settled.then(() => {
      if (propagateError && cycleError !== undefined) throw cycleError;
      return launchedPid !== undefined ? { launchedPid } : undefined;
    });
    return { token: attempt, promise };
  }

  #waitForRotatedChildReady(
    child: DaemonChild,
    attempt: RestartAttemptToken,
  ): Promise<void> {
    if (this.#child === child && this.#state === "ready") {
      return Promise.resolve();
    }
    const timeoutMs =
      this.#options.rotationReadyTimeoutMs ?? SPAWN_SOCKET_CONNECT_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const set = this.#childReadyWaiters.get(child);
        if (set) {
          set.delete(onEvent);
          if (set.size === 0) this.#childReadyWaiters.delete(child);
        }
      };
      const finishOk = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const finishErr = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onEvent = (event: ChildReadyWaitEvent): void => {
        if (event.kind === "ready") {
          finishOk();
          return;
        }
        if (event.kind === "exited") {
          finishErr(formatRotatedChildExitError(event.code, event.reason));
          return;
        }
        finishErr(
          new Error(
            this.#stopping
              ? "Local Computer Daemon is stopping before rotated replacement became ready"
              : "Rotated Local Computer Daemon was replaced before becoming ready",
          ),
        );
      };

      let waiters = this.#childReadyWaiters.get(child);
      if (!waiters) {
        waiters = new Set();
        this.#childReadyWaiters.set(child, waiters);
      }
      waiters.add(onEvent);

      if (this.#child === child && this.#state === "ready") {
        finishOk();
        return;
      }
      if (attempt.cancelled || this.#stopping || this.#child !== child) {
        onEvent({ kind: "replaced" });
        return;
      }
      void attempt.cancelPromise.then(() => {
        finishErr(
          new Error(
            this.#stopping
              ? "Local Computer Daemon is stopping before rotated replacement became ready"
              : "Local Computer Daemon restart was cancelled before rotated replacement became ready",
          ),
        );
      });
      timer = setTimeout(() => {
        timer = undefined;
        finishErr(
          new Error(
            "Timed out waiting for rotated Local Computer Daemon to become ready",
          ),
        );
      }, timeoutMs);
      timer.unref?.();
    });
  }

  #scheduleRetry(
    kind: DaemonInstanceKind,
    startFailure: string | undefined,
    log: (delay: number) => void,
  ): void {
    this.#failures += 1;
    const delay = restartDelay(this.#failures);
    this.#setState("crashed");
    log(delay);
    if (startFailure !== undefined) {
      this.#startFailures += 1;
      if (this.#startFailures >= FAILED_AFTER_EXITS)
        this.#setFailure(startFailure);
    }
    this.#clearRetry();
    this.#retryKind = kind;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#retryKind = undefined;
      void this.#launch();
    }, delay);
  }

  /** Stops the Electron-hosted CuaDriver process if one is running. */
  async stopHostDriver(): Promise<void> {
    await this.#closeDriver();
  }

  #closeDriver(expectedDriver?: HostDriver): Promise<void> | undefined {
    const driver = this.#driver;
    if (!driver) {
      return expectedDriver === undefined ? this.#closingDriver : undefined;
    }
    if (expectedDriver !== undefined && driver !== expectedDriver) {
      return undefined;
    }
    this.#driver = undefined;
    const closing = driver
      .stop()
      .catch((error: unknown) => {
        this.#ctx?.log.warn("computer_daemon.driver_stop_failed", {
          error: String(error),
        });
      })
      .finally(() => {
        if (this.#closingDriver === closing) {
          this.#closingDriver = undefined;
        }
      });
    this.#closingDriver = closing;
    return closing;
  }

  async #resolveExpectedBinarySha256(): Promise<string | undefined> {
    const override = this.#expectedBinarySha256Override;
    if (typeof override === "string") return override;
    if (typeof override === "function") {
      try {
        return await override();
      } catch {
        return undefined;
      }
    }
    const executable = this.#expectedDaemonExecutable;
    if (!executable) return undefined;
    const resolved = canonicalPath(executable);
    if (this.#cachedExpectedSha256?.path === resolved) {
      return this.#cachedExpectedSha256.value;
    }
    const digest = await computeFileSha256(resolved);
    this.#cachedExpectedSha256 = { path: resolved, value: digest };
    return digest;
  }

  async #isAttachedBinaryOutdated(
    status: ParsedDaemonStatus,
  ): Promise<boolean> {
    if (this.#expectedAppVersion) {
      const reportedVersion = status.app_version?.trim() ?? "";
      if (!reportedVersion || reportedVersion !== this.#expectedAppVersion) {
        return true;
      }
    }
    const expectedSha = await this.#resolveExpectedBinarySha256();
    if (expectedSha) {
      const reportedSha = status.binary_sha256?.trim().toLowerCase() ?? "";
      if (!reportedSha || reportedSha !== expectedSha.trim().toLowerCase()) {
        return true;
      }
    }
    if (this.#expectedDaemonExecutable) {
      const platform = this.#platform();
      if (!isSafeExecutablePath(status.executable_path, platform)) {
        return true;
      }
      if (
        canonicalPathForComparison(status.executable_path, platform) !==
        canonicalPathForComparison(this.#expectedDaemonExecutable, platform)
      ) {
        return true;
      }
    }
    return false;
  }

  #closeActiveProxy(): void {
    this.#stopRuntimeProxyWatch();
    const active = this.#activeProxy;
    this.#activeProxy = undefined;
    this.#proxySyncGeneration += 1;
    active?.close();
  }

  #daemonProxyProbeOptions(): DaemonProxyProbeOptions | undefined {
    return this.#options.detectOsProxyConfig
      ? { detectOsProxyConfig: this.#options.detectOsProxyConfig }
      : undefined;
  }

  #stopRuntimeProxyWatch(): void {
    this.#runtimeProxyWatchGeneration += 1;
    if (this.#runtimeProxyWatchTimer !== undefined) {
      clearTimeout(this.#runtimeProxyWatchTimer);
      this.#runtimeProxyWatchTimer = undefined;
    }
  }

  #scheduleRuntimeProxyWatch(child: DaemonChild): void {
    this.#stopRuntimeProxyWatch();
    const intervalMs =
      this.#options.runtimeProxyWatchIntervalMs ??
      DEFAULT_RUNTIME_PROXY_WATCH_INTERVAL_MS;
    if (
      intervalMs <= 0 ||
      this.#stopping ||
      this.#child !== child ||
      this.#childKind === "standalone" ||
      !this.#options.resolveProxy ||
      this.#activeProxy !== undefined ||
      isDesktopAirgapEnabled()
    ) {
      return;
    }
    const watchGen = this.#runtimeProxyWatchGeneration;
    this.#runtimeProxyWatchTimer = setTimeout(() => {
      this.#runtimeProxyWatchTimer = undefined;
      void this.#pollRuntimeProxyActivation(child, watchGen);
    }, intervalMs);
    this.#runtimeProxyWatchTimer.unref?.();
  }

  async #pollRuntimeProxyActivation(
    child: DaemonChild,
    watchGen: number,
  ): Promise<void> {
    if (
      this.#stopping ||
      this.#child !== child ||
      this.#childKind === "standalone" ||
      watchGen !== this.#runtimeProxyWatchGeneration ||
      this.#activeProxy !== undefined ||
      !this.#options.resolveProxy ||
      isDesktopAirgapEnabled()
    ) {
      return;
    }
    const outcome = await this.#probeAndActivateRuntimeProxyForChild(child);
    if (
      (outcome === "direct" || outcome === "relay") &&
      !this.#stopping &&
      this.#child === child &&
      watchGen === this.#runtimeProxyWatchGeneration &&
      this.#activeProxy === undefined &&
      !isDesktopAirgapEnabled()
    ) {
      this.#scheduleRuntimeProxyWatch(child);
    }
  }

  async #probeAndActivateRuntimeProxyForChild(
    child: DaemonChild,
  ): Promise<"environment" | "direct" | "relay" | "skipped"> {
    if (
      this.#stopping ||
      this.#child !== child ||
      this.#childKind === "standalone" ||
      !this.#options.resolveProxy ||
      isDesktopAirgapEnabled()
    ) {
      return "skipped";
    }
    if (this.#activeProxy !== undefined) {
      return "relay";
    }
    const ctx = this.#ctx;
    if (!ctx) return "skipped";
    const config = ctx.config.get();
    const credential = this.#options.credentials.read();
    if (!config.computerId || !credential) return "skipped";
    const baseEnv = this.#launchEnvironment(this.#env ?? {}, config);
    const directUrls = [
      credential.gatewayUrl,
      ...(config.serverUrl ? [config.serverUrl] : []),
    ];
    const kind = await shouldOpenDaemonProxy(
      baseEnv,
      this.#options.resolveProxy,
      directUrls,
      undefined,
      this.#daemonProxyProbeOptions(),
    ).catch(() => "relay" as const);
    if (this.#stopping || this.#child !== child || isDesktopAirgapEnabled()) {
      return "skipped";
    }
    if (kind === "relay") {
      await this.#syncRuntimeProxyForChild(
        child,
        this.#attachedPid ?? positiveChildPid(child.pid),
      );
      return "relay";
    }
    return kind;
  }

  /**
   * Re-probes system proxy settings when the managed Daemon is running in
   * global-DIRECT mode without a Desktop-owned loopback relay. If a system
   * proxy or PAC rule has since been activated, opens the relay and pushes
   * `update_runtime_proxy` immediately so `hasDesktopOwnedRuntimeProxy()`
   * flips to `true` fail-closed.
   */
  async refreshRuntimeProxyIfActivated(): Promise<boolean> {
    if (this.hasDesktopOwnedRuntimeProxy()) {
      return true;
    }
    const child = this.#child;
    if (!child || this.#stopping) {
      return this.hasDesktopOwnedRuntimeProxy();
    }
    await this.#probeAndActivateRuntimeProxyForChild(child);
    return this.hasDesktopOwnedRuntimeProxy();
  }

  /**
   * Opens or refreshes Desktop's loopback runtime proxy relay and pushes the
   * active proxy settings to the connected Daemon over Desktop Bridge.
   */
  async syncRuntimeProxy(): Promise<void> {
    const child = this.#child;
    if (!child || this.#stopping) return;
    await this.#syncRuntimeProxyForChild(
      child,
      this.#attachedPid ?? positiveChildPid(child.pid),
    );
  }

  async #syncRuntimeProxyForChild(
    child: DaemonChild,
    observedPid?: number,
  ): Promise<void> {
    if (
      this.#stopping ||
      this.#child !== child ||
      !this.#options.resolveProxy ||
      isDesktopAirgapEnabled()
    ) {
      return;
    }
    const ctx = this.#ctx;
    if (!ctx) return;
    const config = ctx.config.get();
    const credential = this.#options.credentials.read();
    if (!config.computerId || !credential) return;

    // Once Desktop opens a loopback relay for a live daemon, keep it alive for
    // that daemon's lifetime (proxy-chain resolves system proxy per request, so
    // toggling system proxy off later stays direct without breaking active runs
    // that already inherited the loopback port).
    if (
      this.#activeProxy &&
      (observedPid === undefined ||
        this.#activeProxy.pid === undefined ||
        this.#activeProxy.pid === observedPid)
    ) {
      this.#stopRuntimeProxyWatch();
      this.#send(child, {
        type: "update_runtime_proxy",
        ...this.#activeProxy.payload,
      });
      return;
    }

    const syncGeneration = ++this.#proxySyncGeneration;
    const baseEnv = this.#launchEnvironment(this.#env ?? {}, config);
    const directUrls = [
      credential.gatewayUrl,
      ...(config.serverUrl ? [config.serverUrl] : []),
    ];
    this.#proxySyncInFlight += 1;
    try {
      let proxy: Awaited<ReturnType<typeof openDaemonProxy>>;
      try {
        proxy = await openDaemonProxy(
          baseEnv,
          this.#options.resolveProxy,
          directUrls,
          undefined,
          this.#daemonProxyProbeOptions(),
        );
      } catch (error) {
        ctx.log.warn("computer_daemon.runtime_proxy_sync_failed", {
          error: String(error),
        });
        return;
      }
      if (
        this.#stopping ||
        this.#child !== child ||
        syncGeneration !== this.#proxySyncGeneration ||
        isDesktopAirgapEnabled()
      ) {
        proxy.close?.();
        return;
      }
      const payload = extractDesktopRuntimeProxy(proxy.env, baseEnv);
      const previousProxy = this.#activeProxy;
      this.#activeProxy = proxy.close
        ? {
            close: proxy.close,
            payload,
            ...(observedPid !== undefined ? { pid: observedPid } : {}),
          }
        : undefined;
      if (this.#activeProxy) {
        this.#stopRuntimeProxyWatch();
      } else if (proxy.source === "system") {
        this.#scheduleRuntimeProxyWatch(child);
      } else {
        this.#stopRuntimeProxyWatch();
      }
      this.#send(child, {
        type: "update_runtime_proxy",
        ...payload,
      });
      if (previousProxy && previousProxy.close !== proxy.close) {
        previousProxy.close();
      }
      ctx.log.info("computer_daemon.runtime_proxy_synced", {
        source: proxy.source,
        has_https_proxy: Boolean(payload.https_proxy),
      });
    } finally {
      this.#proxySyncInFlight -= 1;
    }
  }

  async #tryAttachExistingDaemon(
    socketPath: string,
    computerId: string,
    generation: number,
    kind: DaemonInstanceKind,
    standaloneGen: number | undefined,
    onStatusAttached?: () => void,
    cancellation?: {
      readonly isCancelled?: () => boolean;
      readonly cancelSignal?: Promise<void>;
    },
  ): Promise<
    | { readonly outcome: "attached"; readonly child: DaemonChild }
    | { readonly outcome: "aborted" }
    | { readonly outcome: "fallback" }
  > {
    const pendingStandalone =
      kind === "standalone"
        ? this.#beginPendingStandalone("attach")
        : undefined;
    try {
      const attemptCancelled = (): boolean =>
        cancellation?.isCancelled?.() === true;
      const standaloneCancelled = (): boolean =>
        kind === "standalone" &&
        standaloneGen !== undefined &&
        standaloneGen !== this.#standaloneGeneration;
      const attach = this.#options.attachSocket ?? attachDesktopBridgeSocket;
      const tokenPath = this.desktopTokenPath(socketPath);
      let attached: DaemonChild | undefined;
      try {
        attached = await attach(socketPath, {
          features: this.#options.permissions ? DAEMON_FEATURES : [],
          ...(tokenPath ? { tokenPath } : {}),
          ...(this.#options.stopGraceMs !== undefined
            ? { stopGraceMs: this.#options.stopGraceMs }
            : {}),
          platform: this.#platform(),
          ...(this.#activeProxy
            ? { runtimeProxy: this.#activeProxy.payload }
            : {}),
        });
      } catch (error) {
        this.#ctx?.log.warn("computer_daemon.attach_failed", {
          error: String(error),
        });
        if (
          this.#stopping ||
          attemptCancelled() ||
          generation !== this.#launchGeneration
        ) {
          return { outcome: "aborted" };
        }
        return { outcome: "fallback" };
      }
      if (!attached) {
        if (
          this.#stopping ||
          attemptCancelled() ||
          generation !== this.#launchGeneration
        ) {
          return { outcome: "aborted" };
        }
        return { outcome: "fallback" };
      }
      const shouldInspectStandalone = kind === "standalone" && !this.#stopping;
      if (
        this.#stopping ||
        (!shouldInspectStandalone &&
          (this.#child ||
            attemptCancelled() ||
            generation !== this.#launchGeneration))
      ) {
        await attached.detach?.();
        return { outcome: "aborted" };
      }

      const buffered: string[] = [];
      let liveForward = false;
      let attachedProcessExited = false;
      let firstFrameOutcome: "status" | "timeout" | "closed" | undefined;
      let resolveFirst!: (status: ParsedDaemonStatus | undefined) => void;
      const firstStatusPromise = new Promise<ParsedDaemonStatus | undefined>(
        (resolve) => {
          resolveFirst = resolve;
        },
      );
      let settledFirst = false;
      const abortOnStop = (): void => {
        finishFirst(undefined, "closed");
      };
      const finishFirst = (
        status: ParsedDaemonStatus | undefined,
        outcome: "status" | "timeout" | "closed",
      ): void => {
        if (settledFirst) return;
        settledFirst = true;
        firstFrameOutcome = outcome;
        clearTimeout(statusTimer);
        this.#abortPendingAttachStatusWaits.delete(abortOnStop);
        resolveFirst(status);
      };
      this.#abortPendingAttachStatusWaits.add(abortOnStop);
      const statusTimeoutMs =
        this.#options.attachStatusTimeoutMs ?? ATTACH_STATUS_TIMEOUT_MS;
      const statusTimer = setTimeout(
        () => finishFirst(undefined, "timeout"),
        statusTimeoutMs,
      );
      statusTimer.unref?.();

      if (typeof attached.onProcessExit === "function") {
        attached.onProcessExit(() => {
          attachedProcessExited = true;
          if (!settledFirst) finishFirst(undefined, "closed");
        });
      }
      if (kind === "managed" && cancellation?.cancelSignal) {
        void cancellation.cancelSignal.then(() => {
          if (!settledFirst) finishFirst(undefined, "timeout");
        });
      }

      attached.onLine((line) => {
        if (liveForward) {
          this.#handleChildLine(attached, line);
          return;
        }
        buffered.push(line);
        const parsed = parseStatusFrame(line);
        if (parsed) finishFirst(parsed, "status");
      });
      attached.onExit(() => {
        if (!settledFirst) finishFirst(undefined, "closed");
      });
      if (this.#options.permissions && this.#options.attachSocket) {
        this.#send(attached, { type: "hello", features: DAEMON_FEATURES });
      }

      const isAttachedConfirmedExited = (): boolean => {
        if (typeof attached.onProcessExit === "function") {
          return attachedProcessExited;
        }
        const knownPid = isSafeKillableChildPid(attached.pid)
          ? attached.pid
          : undefined;
        return knownPid !== undefined && isProcessExited(knownPid);
      };

      const firstStatus = await firstStatusPromise;
      if (
        this.#stopping ||
        this.#child ||
        attemptCancelled() ||
        generation !== this.#launchGeneration ||
        standaloneCancelled() ||
        (kind === "standalone" &&
          this.#ctx !== undefined &&
          !this.#isStandaloneGatewayMode(this.#ctx.config.get()))
      ) {
        const cancelledComputerId = firstStatus?.computer_id?.trim() ?? "";
        if (
          !this.#stopping &&
          cancelledComputerId === STANDALONE_GATEWAY_RUNNER_ID
        ) {
          const entry = this.#trackStandaloneChild(attached, {
            origin: "attached",
            pid: firstStatus?.pid ?? attached.pid,
          });
          if (this.#standaloneStopActive === 0) {
            await this.#terminateStandaloneEntry(
              entry,
              this.#standaloneStopReason ?? "standalone_rollback",
            ).catch(() => undefined);
          }
        } else {
          if (
            !this.#stopping &&
            kind === "standalone" &&
            !cancelledComputerId &&
            !isAttachedConfirmedExited()
          ) {
            const unconfirmedReason =
              firstFrameOutcome === "timeout"
                ? "Timed out waiting for standalone gateway daemon initial status frame; daemon exit is unconfirmed."
                : "Standalone gateway attachment ended before confirming daemon identity or OS process exit.";
            this.#ctx?.log.warn(
              "computer_daemon.standalone_attach_unconfirmed",
              {
                socket: socketPath,
                outcome: firstFrameOutcome,
              },
            );
            this.#recordUnconfirmedStandaloneAttach({
              reason: unconfirmedReason,
              child: attached,
              pid: attached.pid,
            });
          }
          await attached.detach?.();
        }
        return { outcome: "aborted" };
      }
      if (!firstStatus) {
        this.#ctx?.log.warn("computer_daemon.attach_timeout", {
          socket: socketPath,
        });
        if (kind === "standalone" && !isAttachedConfirmedExited()) {
          this.#recordUnconfirmedStandaloneAttach({
            reason:
              firstFrameOutcome === "timeout"
                ? "Timed out waiting for standalone gateway daemon initial status frame; daemon exit is unconfirmed."
                : "Standalone gateway attachment closed before confirming daemon identity or OS process exit.",
            child: attached,
            pid: attached.pid,
          });
          await attached.detach?.();
          return { outcome: "aborted" };
        }
        await attached.detach?.();
        return { outcome: "fallback" };
      }
      const reportedComputerId = firstStatus.computer_id?.trim() ?? "";
      if (!reportedComputerId) {
        this.#ctx?.log.warn("computer_daemon.attach_missing_computer_id", {
          expected_computer_id: computerId,
        });
        if (kind === "standalone" && !isAttachedConfirmedExited()) {
          this.#recordUnconfirmedStandaloneAttach({
            reason:
              "Standalone gateway attachment received status without computer_id; daemon identity and exit are unconfirmed.",
            child: attached,
            pid: firstStatus.pid ?? attached.pid,
          });
          await attached.detach?.();
          return { outcome: "aborted" };
        }
        await attached.detach?.();
        if (
          this.#stopping ||
          generation !== this.#launchGeneration ||
          standaloneCancelled()
        ) {
          return { outcome: "aborted" };
        }
        return { outcome: "fallback" };
      }
      if (reportedComputerId !== computerId) {
        this.#ctx?.log.info("computer_daemon.attach_computer_mismatch", {
          daemon_computer_id: reportedComputerId,
          expected_computer_id: computerId,
        });
        if (reportedComputerId === STANDALONE_GATEWAY_RUNNER_ID) {
          const entry = this.#trackStandaloneChild(attached, {
            origin: "attached",
            pid: firstStatus.pid ?? attached.pid,
          });
          try {
            await this.#terminateStandaloneEntry(entry, "computer_changed");
          } catch (error) {
            this.#ctx?.log.warn(
              "computer_daemon.standalone_mismatch_stop_failed",
              {
                error: error instanceof Error ? error.message : String(error),
              },
            );
            return { outcome: "aborted" };
          }
        } else {
          const mismatchExecutable = isSafeExecutablePath(
            firstStatus.executable_path,
          )
            ? firstStatus.executable_path
            : undefined;
          const mismatchIdentity =
            typeof attached.onProcessExit === "function"
              ? undefined
              : captureAttachedProcessIdentity(
                  firstStatus.pid ?? attached.pid,
                  {
                    stateDirectory: this.stateDirectory(),
                    ...(mismatchExecutable
                      ? { executablePath: mismatchExecutable }
                      : {}),
                    platform: this.#platform(),
                  },
                );
          await this.#terminateHandle(attached, {
            shutdownReason: "computer_changed",
            ...(mismatchIdentity
              ? {
                  requireVerifiedProcessExit: true,
                  attachedPid: mismatchIdentity.pid,
                  attachedProcessIdentity: mismatchIdentity,
                }
              : {}),
          });
        }
        if (
          this.#stopping ||
          generation !== this.#launchGeneration ||
          standaloneCancelled()
        ) {
          return { outcome: "aborted" };
        }
        return { outcome: "fallback" };
      }
      const minProtocol =
        this.#options.minBridgeProtocolVersion ??
        MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION;
      const reportedProtocol = firstStatus.bridge_protocol_version ?? 0;
      if (reportedProtocol < minProtocol) {
        this.#ctx?.log.warn("computer_daemon.attach_protocol_incompatible", {
          daemon_protocol: reportedProtocol,
          min_protocol: minProtocol,
        });
        if (reportedComputerId === STANDALONE_GATEWAY_RUNNER_ID) {
          const entry = this.#trackStandaloneChild(attached, {
            origin: "attached",
            pid: firstStatus.pid ?? attached.pid,
          });
          entry.bridgeClosed = true;
          await attached.detach?.();
          return { outcome: "aborted" };
        }
        await attached.detach?.();
        if (
          this.#stopping ||
          generation !== this.#launchGeneration ||
          standaloneCancelled()
        ) {
          return { outcome: "aborted" };
        }
        return { outcome: "fallback" };
      }

      this.#child = attached;
      this.#childKind = kind;
      this.#daemonInstanceGeneration += 1;
      this.#observedDaemonMode =
        kind === "standalone" || firstStatus.gateway_state === "gateway_only"
          ? "gateway_only"
          : undefined;
      this.#observedDaemonModeEpoch += 1;
      if (kind === "standalone") {
        this.#trackStandaloneChild(attached, {
          origin: "attached",
          pid: firstStatus.pid ?? attached.pid,
        });
        pendingStandalone?.finish();
      }
      this.#startedAt = Date.now();
      this.#pendingBinaryRotation = false;
      this.#attachedAppVersion = firstStatus.app_version?.trim() || undefined;
      this.#attachedExecutablePath = isSafeExecutablePath(
        firstStatus.executable_path,
      )
        ? firstStatus.executable_path
        : undefined;
      this.#attachedBridgeProtocolVersion = reportedProtocol;
      this.#attachedPid = firstStatus.pid;
      this.#attachedProcessIdentity =
        typeof attached.onProcessExit === "function"
          ? undefined
          : captureAttachedProcessIdentity(firstStatus.pid ?? attached.pid, {
              stateDirectory: this.stateDirectory(),
              ...(this.#attachedExecutablePath
                ? { executablePath: this.#attachedExecutablePath }
                : {}),
              platform: this.#platform(),
            });
      this.#wireChildExit(attached, kind);
      this.#ctx?.bus.emit("computer.bridge_connected");
      liveForward = true;
      for (const line of buffered.splice(0)) {
        if (this.#child !== attached) break;
        this.#handleChildLine(attached, line);
      }
      if (this.#child !== attached || this.#stopping) {
        return { outcome: "aborted" };
      }
      this.#ctx?.log.info("computer_daemon.attached", {
        pid: firstStatus.pid,
        app_version: firstStatus.app_version,
        active_operations: this.#running,
        active_model_invokes: this.#modelInvokes,
        bridge_protocol_version: reportedProtocol,
      });

      const keptActiveOperations = Math.max(
        0,
        Math.trunc(
          typeof firstStatus.active_operations === "number" &&
            Number.isFinite(firstStatus.active_operations)
            ? firstStatus.active_operations
            : this.#running,
        ),
      );
      this.#lastAttachTelemetry = {
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations,
        pendingBinaryRotation: false,
        recordedAt: new Date().toISOString(),
      };
      // Notify startup callers (LocalServer / BundleStore) immediately once
      // live active work counts are known, before hashing the ~80MB binary.
      onStatusAttached?.();

      // Push a live runtime proxy relay over Desktop Bridge immediately so an
      // attached daemon surviving a Desktop restart or connect-timeout never
      // remains pinned to a closed loopback proxy port.
      if (
        this.#env !== undefined &&
        this.#options.resolveProxy &&
        !isDesktopAirgapEnabled()
      ) {
        await this.#syncRuntimeProxyForChild(attached, firstStatus.pid);
        if (
          this.#child !== attached ||
          this.#stopping ||
          generation !== this.#launchGeneration
        ) {
          return { outcome: "aborted" };
        }
      }

      const outdated = await this.#isAttachedBinaryOutdated(firstStatus);
      if (
        outdated &&
        this.#child === attached &&
        !this.#stopping &&
        generation === this.#launchGeneration
      ) {
        this.#pendingBinaryRotation = true;
        this.#ctx?.log.info("computer_daemon.binary_rotation_pending", {
          running: this.#running,
          model_invokes: this.#modelInvokes,
          daemon_pid: firstStatus.pid,
          daemon_version: firstStatus.app_version,
          expected_version: this.#expectedAppVersion,
        });
        this.#ctx?.bus.emit("computer.binary_rotation_pending");
        if (!this.#options.deferBinaryRotationToCoordinator) {
          this.#requestRestart(true, {
            waitForModelInvokes: true,
            origin: "binary_rotation",
          });
        }
      }
      this.#lastAttachTelemetry = {
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations,
        pendingBinaryRotation: this.#pendingBinaryRotation,
        recordedAt: new Date().toISOString(),
      };
      return { outcome: "attached", child: attached };
    } finally {
      pendingStandalone?.finish();
    }
  }

  async #launch(options?: {
    readonly allowAttach?: boolean;
    readonly throwOnFailure?: boolean;
    readonly requireFreshBridgePeer?: boolean;
    readonly isCancelled?: () => boolean;
    readonly cancelSignal?: Promise<void>;
    readonly onLaunchGeneration?: (generation: number) => void;
  }): Promise<LaunchOutcome> {
    const generation = ++this.#launchGeneration;
    options?.onLaunchGeneration?.(generation);
    const standaloneGen = this.#standaloneGeneration;
    const isCancelled = (): boolean => options?.isCancelled?.() === true;
    let pendingStandalone:
      | {
          readonly op: PendingStandaloneOperation;
          readonly finish: () => void;
        }
      | undefined =
      this.#ctx && this.#isStandaloneGatewayMode(this.#ctx.config.get())
        ? this.#beginPendingStandalone("launch")
        : undefined;
    try {
      if (this.#closingDriver) await this.#closingDriver;
      if (
        this.#stopping ||
        this.#child ||
        this.#driver ||
        !this.#env ||
        isCancelled() ||
        generation !== this.#launchGeneration
      ) {
        if (options?.throwOnFailure && !this.#child) {
          throw new Error(
            this.#stopping
              ? "Local Computer Daemon is stopping"
              : "Local Computer Daemon launch preconditions were not satisfied",
          );
        }
        return { kind: "skipped" };
      }
      const ctx = this.#ctx!;
      let child: DaemonChild;
      let kit: ComputerDaemonOptions["localmodelsKit"];
      let launchKind: DaemonInstanceKind = "managed";
      let startingDriver: HostDriver | undefined;
      let closeProxy: (() => void) | undefined;
      let proxyPayload: DesktopBridgeRuntimeProxy | undefined;
      let launchProxySource: "environment" | "system" | undefined;
      let proxySyncTracked = false;
      let launchedGatewayOnly = false;
      try {
        let config = ctx.config.get();
        let standalone = this.#isStandaloneGatewayMode(config);
        launchKind = standalone ? "standalone" : "managed";
        if (standalone && !pendingStandalone) {
          pendingStandalone = this.#beginPendingStandalone("launch");
        } else if (!standalone && pendingStandalone) {
          pendingStandalone.finish();
          pendingStandalone = undefined;
        }
        if (standalone && standaloneGen !== this.#standaloneGeneration) {
          return { kind: "skipped" };
        }
        if (!standalone && this.#pendingStandaloneOps.size > 0) {
          const pendingOutcome =
            await this.#awaitAndDrainPendingStandaloneForManaged({
              shutdownReason: "computer_changed",
              isCancelled: () =>
                isCancelled() || generation !== this.#launchGeneration,
              ...(options?.cancelSignal
                ? { cancelSignal: options.cancelSignal }
                : {}),
            });
          if (
            pendingOutcome === "cancelled" ||
            this.#stopping ||
            this.#child ||
            this.#driver ||
            isCancelled() ||
            generation !== this.#launchGeneration
          ) {
            return { kind: "skipped" };
          }
          config = ctx.config.get();
          standalone = this.#isStandaloneGatewayMode(config);
          launchKind = standalone ? "standalone" : "managed";
          if (standalone) {
            return { kind: "skipped" };
          }
        }
        const entryBarrier = this.#reconcileStandaloneBarrier({
          allowActiveStandalone: standalone,
          ...(pendingStandalone
            ? { ignorePendingOp: pendingStandalone.op }
            : {}),
        });
        if (entryBarrier) {
          ctx.log.warn(
            "computer_daemon.launch_blocked_unconfirmed_standalone",
            {
              reason: entryBarrier,
            },
          );
          this.#setConnection("disconnected");
          this.#setState("stopped");
          if (options?.throwOnFailure) {
            throw new Error(entryBarrier);
          }
          return { kind: "skipped" };
        }
        let credential: ComputerCredential | undefined;
        if (!standalone) {
          if (!config.computerId || !config.tenantId) {
            this.#setConnection("disconnected");
            this.#setState("stopped");
            if (options?.throwOnFailure)
              throw new Error("Local Computer Daemon is not enrolled");
            return { kind: "skipped" };
          }
          credential = this.#options.credentials.read();
          if (credential?.computerId !== config.computerId) {
            // Reconnecting this computer stores a new credential.
            ctx.log.warn("computer_daemon.no_credential");
            this.#setConnection("auth_failed");
            this.#setState("stopped");
            if (options?.throwOnFailure)
              throw new Error(
                "Local Computer Daemon credentials are unavailable",
              );
            return { kind: "skipped" };
          }
        }
        const socketPath = this.desktopSocketPath();
        if (socketPath && options?.allowAttach !== false) {
          const attachId = standalone
            ? STANDALONE_GATEWAY_RUNNER_ID
            : config.computerId!;
          const attached = await this.#tryAttachExistingDaemon(
            socketPath,
            attachId,
            generation,
            launchKind,
            standalone ? standaloneGen : undefined,
            undefined,
            {
              isCancelled,
              ...(options?.cancelSignal
                ? { cancelSignal: options.cancelSignal }
                : {}),
            },
          );
          if (attached.outcome !== "fallback") {
            return attached.outcome === "attached"
              ? { kind: "attached" }
              : { kind: "skipped" };
          }
          if (
            this.#stopping ||
            this.#child ||
            this.#driver ||
            isCancelled() ||
            generation !== this.#launchGeneration ||
            (standalone && standaloneGen !== this.#standaloneGeneration)
          ) {
            return { kind: "skipped" };
          }
        }
        if (!standalone && this.#options.reconcileLocalmodelsRuntime) {
          const rawEnv = { ...this.#env, ...(this.#extraEnv ?? {}) };
          try {
            await this.#options.reconcileLocalmodelsRuntime(ctx, rawEnv);
          } catch (error) {
            ctx.log.warn("computer_daemon.localmodels_reconcile_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          if (
            this.#stopping ||
            this.#child ||
            this.#driver ||
            isCancelled() ||
            generation !== this.#launchGeneration
          )
            return { kind: "skipped" };
          config = ctx.config.get();
          if (!config.computerId || !config.tenantId) {
            this.#setConnection("disconnected");
            this.#setState("stopped");
            return { kind: "skipped" };
          }
        }
        let env = this.#launchEnvironment(this.#env, config);
        this.#launchedKitChannel = resolveConfiguredKitChannel(
          config.updateChannel,
          env,
        );
        if (isDesktopAirgapEnabled()) {
          env = applyAirgapChildEnv(env, true) as Record<string, string>;
        } else if (!standalone && this.#options.resolveProxy && credential) {
          const startedAt = Date.now();
          const directUrls = [
            credential.gatewayUrl,
            ...(config.serverUrl ? [config.serverUrl] : []),
          ];
          this.#proxySyncInFlight += 1;
          proxySyncTracked = true;
          const proxy = await openDaemonProxy(
            env,
            this.#options.resolveProxy,
            directUrls,
            undefined,
            this.#daemonProxyProbeOptions(),
          );
          launchProxySource = proxy.source;
          closeProxy = proxy.close;
          proxyPayload = extractDesktopRuntimeProxy(proxy.env, env);
          if (
            this.#stopping ||
            this.#child ||
            this.#driver ||
            isCancelled() ||
            generation !== this.#launchGeneration
          )
            return { kind: "skipped" };
          ctx.log.info("computer_daemon.system_proxy", {
            source: proxy.source,
            ms: Date.now() - startedAt,
          });
          env = mergeCaseInsensitiveEnv(env, proxy.env);
        }
        if (this.#options.devLocalmodels) {
          await ensureDevLocalmodelsDirectories(env);
          if (
            this.#stopping ||
            this.#child ||
            this.#driver ||
            isCancelled() ||
            generation !== this.#launchGeneration ||
            (standalone && standaloneGen !== this.#standaloneGeneration)
          )
            return { kind: "skipped" };
        }
        let activeLingerHome: string | undefined;
        if (!standalone) {
          // Resolve activeLingerHome BEFORE starting any embedded driver or writing
          // config.json, and re-verify launch validity immediately after awaiting
          // so a stop()/restart arriving during async home resolution never writes
          // config.json or spawns a stale child (P1-10). Keep sync/undefined fast
          // path free of extra microtask ticks for synchronous fake-timer callers.
          const maybeActiveHome = this.#options.resolveLingerHome?.();
          if (
            typeof maybeActiveHome === "string" ||
            maybeActiveHome === undefined
          ) {
            activeLingerHome = maybeActiveHome;
          } else {
            activeLingerHome = await maybeActiveHome;
            if (
              this.#stopping ||
              this.#child ||
              this.#driver ||
              isCancelled() ||
              generation !== this.#launchGeneration
            ) {
              return { kind: "skipped" };
            }
            config = ctx.config.get();
            if (
              !config.computerId ||
              !config.tenantId ||
              this.#options.credentials.read()?.token !== credential!.token
            ) {
              return { kind: "skipped" };
            }
          }
          if (this.#options.createEmbeddedDriver) {
            if (isCancelled() || generation !== this.#launchGeneration) {
              return { kind: "skipped" };
            }
            const selected = (): boolean => {
              const current = ctx.config.get();
              return (
                this.#driver === driver &&
                !this.#stopping &&
                !isCancelled() &&
                generation === this.#launchGeneration &&
                current.computerId === config.computerId &&
                current.tenantId === config.tenantId
              );
            };
            const driver = this.#options.createEmbeddedDriver(selected);
            startingDriver = driver;
            this.#driver = driver;
            await driver.start(ctx);
            if (this.#driver !== driver) return { kind: "skipped" };
            if (
              !selected() ||
              isCancelled() ||
              generation !== this.#launchGeneration ||
              this.#options.credentials.read()?.token !== credential!.token
            ) {
              await this.#closeDriver(driver);
              return { kind: "skipped" };
            }
          }
        }
        if (
          this.#stopping ||
          this.#child ||
          isCancelled() ||
          generation !== this.#launchGeneration ||
          (standalone && standaloneGen !== this.#standaloneGeneration)
        ) {
          if (startingDriver) {
            await this.#closeDriver(startingDriver);
          }
          return { kind: "skipped" };
        }
        const preSpawnBarrier = this.#reconcileStandaloneBarrier({
          ...(pendingStandalone
            ? { ignorePendingOp: pendingStandalone.op }
            : {}),
        });
        if (preSpawnBarrier) {
          if (startingDriver) {
            await this.#closeDriver(startingDriver);
          }
          ctx.log.warn(
            "computer_daemon.launch_blocked_unconfirmed_standalone",
            {
              reason: preSpawnBarrier,
            },
          );
          this.#setConnection("disconnected");
          this.#setState("stopped");
          if (options?.throwOnFailure) {
            throw new Error(preSpawnBarrier);
          }
          return { kind: "skipped" };
        }
        if (!standalone && this.#unconfirmedManagedExit) {
          const managedBlockReason =
            await this.#reconcileUnconfirmedManagedExit();
          if (managedBlockReason) {
            if (startingDriver) {
              await this.#closeDriver(startingDriver);
            }
            ctx.log.warn("computer_daemon.launch_blocked_unconfirmed_managed", {
              reason: managedBlockReason,
            });
            this.#setConnection("disconnected");
            this.#setState("stopped");
            if (options?.throwOnFailure) {
              throw new Error(managedBlockReason);
            }
            return { kind: "skipped" };
          }
        }
        // A separately enrolled Computer owns its own model state and signed installer.
        const state = env.LINGER_LOCALMODELS_STATE;
        const { localmodelsKit } = this.#options;
        if (
          localmodelsKit &&
          state &&
          path.isAbsolute(state) &&
          path.relative(
            localmodelsStateDirectory(localmodelsKit.home),
            state,
          ) === ""
        ) {
          kit = localmodelsKit;
        }
        const configFile = standalone
          ? this.#writeStandaloneConfig(config, env)
          : this.#writeConfig(config, credential!, env, activeLingerHome);
        this.#setState("starting");
        this.#setConnection("connecting");
        this.#startedAt = Date.now();
        this.#pendingBinaryRotation = false;
        this.#attachedAppVersion = undefined;
        this.#attachedExecutablePath = undefined;
        this.#attachedBridgeProtocolVersion = undefined;
        this.#attachedPid = undefined;
        this.#attachedProcessIdentity = undefined;
        this.#observedExecutablePath = undefined;
        this.#observedBridgeProtocolVersion = undefined;
        this.#observedAppVersion = undefined;
        this.#resolvePendingDrainAcksUnconfirmed();
        const spawnFn = this.#spawnOverride ?? this.#options.spawn;
        const launchEnv = standalone
          ? { ...env }
          : {
              ...env,
              [TOKEN_ENV]: credential!.token,
            };
        const tokenPath = socketPath
          ? this.desktopTokenPath(socketPath)
          : undefined;
        const gatewayOnly =
          standalone ||
          Boolean(
            this.#options.initialGatewayOnly?.() ||
            ctx.config.get().appMode === "gateway",
          );
        launchedGatewayOnly = gatewayOnly;
        child = socketPath
          ? spawnFn(configFile, launchEnv, {
              desktopSocket: socketPath,
              ...(tokenPath ? { desktopTokenPath: tokenPath } : {}),
              ...(gatewayOnly ? { gatewayOnly: true } : {}),
              ...(standalone ? { standaloneGateway: true } : {}),
              ...(options?.requireFreshBridgePeer
                ? { requireFreshBridgePeer: true }
                : {}),
            })
          : spawnFn(
              configFile,
              launchEnv,
              gatewayOnly || standalone
                ? {
                    ...(gatewayOnly ? { gatewayOnly: true } : {}),
                    ...(standalone ? { standaloneGateway: true } : {}),
                  }
                : undefined,
            );
        const childPid = positiveChildPid(child.pid);
        if (closeProxy) {
          this.#stopRuntimeProxyWatch();
          const ownedClose = closeProxy;
          const previousProxy = this.#activeProxy;
          this.#activeProxy = {
            close: ownedClose,
            payload: proxyPayload ?? {},
            ...(childPid !== undefined ? { pid: childPid } : {}),
          };
          previousProxy?.close();
          if (child.onProcessExit) {
            child.onProcessExit(() => {
              if (
                this.#activeProxy &&
                (this.#activeProxy.close === ownedClose ||
                  (childPid !== undefined &&
                    this.#activeProxy.pid === childPid))
              ) {
                this.#closeActiveProxy();
              }
            });
          } else {
            child.onExit(() => {
              if (this.#activeProxy?.close === ownedClose) {
                this.#closeActiveProxy();
              } else {
                ownedClose();
              }
            });
          }
        } else if (child.onProcessExit && childPid !== undefined) {
          child.onProcessExit(() => {
            if (this.#activeProxy?.pid === childPid) {
              this.#closeActiveProxy();
            }
          });
        }
        closeProxy = undefined;
      } catch (error) {
        if (startingDriver) {
          if (this.#driver !== startingDriver) {
            return { kind: "skipped" };
          }
          void this.#closeDriver(startingDriver);
        }
        if (
          this.#stopping ||
          isCancelled() ||
          generation !== this.#launchGeneration ||
          (launchKind === "standalone" &&
            standaloneGen !== this.#standaloneGeneration)
        ) {
          return { kind: "skipped" };
        }
        this.#setConnection("disconnected");
        // Node's invalid argument message can include a credential from env.
        const reason =
          error instanceof Error &&
          "code" in error &&
          error.code === "ERR_INVALID_ARG_VALUE"
            ? "Invalid daemon launch argument (ERR_INVALID_ARG_VALUE)"
            : String(error);
        this.#scheduleRetry(launchKind, reason, (delay) =>
          ctx.log.warn("computer_daemon.launch_failed", {
            error: reason,
            restart_in_ms: delay,
          }),
        );
        if (options?.throwOnFailure) throw new Error(reason, { cause: error });
        return { kind: "skipped" };
      } finally {
        if (proxySyncTracked) {
          this.#proxySyncInFlight -= 1;
          proxySyncTracked = false;
        }
        // Until spawn succeeds, even a superseded launch owns its listener.
        closeProxy?.();
      }
      this.#child = child;
      this.#childKind = launchKind;
      this.#activeLocalmodelsKit = kit;
      this.#daemonInstanceGeneration += 1;
      this.#observedDaemonMode = launchedGatewayOnly ? "gateway_only" : "full";
      this.#observedDaemonModeEpoch += 1;
      if (launchKind === "standalone") {
        this.#trackStandaloneChild(child, {
          origin: "spawned",
          pid: child.pid,
        });
      }
      pendingStandalone?.finish();
      pendingStandalone = undefined;
      const { permissions } = this.#options;
      const features = [];
      if (permissions) features.push("permissions.v1");
      if (kit) features.push("localmodels.prepare.v1");
      if (features.length) this.#send(child, { type: "hello", features });
      child.onLine((line) => this.#handleChildLine(child, line));
      let syncExit:
        | { readonly code: number | null; readonly reason?: string }
        | undefined;
      this.#wireChildExit(child, launchKind, (code, reason) => {
        syncExit = { code, ...(reason ? { reason } : {}) };
      });
      if (
        !syncExit &&
        launchKind === "managed" &&
        this.#options.resolveProxy &&
        !this.#activeProxy &&
        !isDesktopAirgapEnabled() &&
        launchProxySource !== "environment"
      ) {
        this.#scheduleRuntimeProxyWatch(child);
      }
      if (!syncExit) {
        ctx.bus.emit("computer.bridge_connected");
      }
      const launchedPid = positiveChildPid(child.pid);
      return {
        kind: "launched",
        child,
        ...(launchedPid !== undefined ? { pid: launchedPid } : {}),
        ...(syncExit ? { syncExit } : {}),
      };
    } finally {
      pendingStandalone?.finish();
    }
  }

  #handleChildLine(child: DaemonChild, line: string): void {
    if (this.#child !== child) return;
    let status: {
      type?: unknown;
      id?: unknown;
      op?: unknown;
      permission?: unknown;
      draining?: unknown;
      gateway_state?: unknown;
      active_operations?: unknown;
      executing_operations?: unknown;
      active_model_invokes?: unknown;
      active_gateway_requests?: unknown;
      local_model_busy_ids?: unknown;
      herdr_core_working_ids?: unknown;
      herdr_core_watch_online?: unknown;
      computer_use_apps?: unknown;
      pid?: unknown;
      foreground_lease?: unknown;
      executable_path?: unknown;
      app_version?: unknown;
      bridge_protocol_version?: unknown;
      events?: unknown;
      enabled?: unknown;
      blocked_count?: unknown;
      ok?: unknown;
      mode?: unknown;
      daemon_mode?: unknown;
      running?: unknown;
      model_invokes?: unknown;
      version?: unknown;
      previous_version?: unknown;
      no_op?: unknown;
      rolled_back?: unknown;
      error_code?: unknown;
      error?: unknown;
    };
    try {
      status = JSON.parse(line) as typeof status;
    } catch {
      return;
    }
    if (this.networkActivity.receive(status)) return;
    if (status.type === "drain_ack" && typeof status.id === "string") {
      const activeOperations =
        typeof status.active_operations === "number"
          ? Math.max(0, Math.trunc(status.active_operations))
          : this.#running;
      const activeModelInvokes =
        typeof status.active_model_invokes === "number"
          ? Math.max(0, Math.trunc(status.active_model_invokes))
          : this.#modelInvokes;
      const pending = this.#pendingDrainAcks.get(status.id);
      if (pending) {
        pending({
          confirmed: true,
          draining: status.draining === true,
          activeOperations,
          activeModelInvokes,
        });
      }
      return;
    }
    if (status.type === "airgap.ack" && typeof status.id === "string") {
      const resolve = this.#pendingAirgapAcks.get(status.id);
      if (resolve) {
        this.#pendingAirgapAcks.delete(status.id);
        resolve({
          enabled: status.enabled === true,
          blockedCount:
            typeof status.blocked_count === "number" ? status.blocked_count : 0,
        });
      }
      return;
    }
    if (status.type === "module.ack" && typeof status.id === "string") {
      const resolve = this.#pendingModuleAcks.get(status.id);
      if (resolve) {
        this.#pendingModuleAcks.delete(status.id);
        resolve(status.ok === true);
      }
      return;
    }
    if (status.type === "daemon_mode.ack" && typeof status.id === "string") {
      const normalizedMode =
        typeof status.mode === "string" ? status.mode.trim() : "";
      if (normalizedMode === "full" || normalizedMode === "gateway_only") {
        this.#observedDaemonMode = normalizedMode;
        this.#observedDaemonModeEpoch += 1;
      }
      const resolve = this.#pendingDaemonModeAcks.get(status.id);
      if (resolve) {
        this.#pendingDaemonModeAcks.delete(status.id);
        resolve({
          ok: status.ok === true,
          daemonGeneration: this.#daemonInstanceGeneration,
          ...(status.ok !== true ? { errorCode: "REJECTED" as const } : {}),
          ...(typeof status.mode === "string" ? { mode: status.mode } : {}),
          ...(typeof status.running === "number"
            ? { running: status.running }
            : {}),
          ...(typeof status.model_invokes === "number"
            ? { modelInvokes: status.model_invokes }
            : {}),
          ...(typeof status.error === "string" && status.error
            ? { error: status.error }
            : {}),
        });
      }
      return;
    }
    if (status.type === "localmodels.apply_unified_result") {
      if (typeof status.id === "string") {
        const pending = this.#pendingLocalmodelsApplies.get(status.id);
        if (pending) {
          this.#pendingLocalmodelsApplies.delete(status.id);
          clearTimeout(pending.timer);
          pending.resolve({
            ok: status.ok === true,
            ...(typeof status.version === "string"
              ? { version: status.version }
              : {}),
            ...(typeof status.previous_version === "string"
              ? { previousVersion: status.previous_version }
              : {}),
            ...(status.no_op === true ? { noOp: true } : {}),
            ...(status.rolled_back === true ? { rolledBack: true } : {}),
            ...(typeof status.error_code === "string"
              ? { errorCode: status.error_code }
              : {}),
            ...(typeof status.error === "string"
              ? { error: status.error }
              : {}),
          });
        }
      }
      return;
    }
    if (
      status.type === "localmodels.prepare" &&
      typeof status.id === "string" &&
      this.#activeLocalmodelsKit
    ) {
      const response = { type: "localmodels.prepared", id: status.id };
      void this.#activeLocalmodelsKit.prepareLocalmodelsKit().then(
        (tool) => this.#send(child, { ...response, ok: true, ...tool }),
        (error) => {
          this.#ctx?.log.warn("computer_daemon.kit_prepare_failed", {
            error: String(error),
          });
          this.#send(child, { ...response, ok: false });
        },
      );
      return;
    }
    if (status.type === "permission.request") {
      if (typeof status.id === "string")
        void this.#answer(child, {
          id: status.id,
          op: status.op,
          permission: status.permission,
        });
      return;
    }
    if (status.type !== "status") return;
    const statusPid = positiveChildPid(
      typeof status.pid === "number" ? status.pid : undefined,
    );
    const childPid = positiveChildPid(child.pid);
    if (
      child.mode === "socket" &&
      typeof child.onProcessExit === "function" &&
      statusPid !== undefined &&
      childPid !== undefined &&
      statusPid !== childPid
    ) {
      return;
    }
    if (
      status.daemon_mode === "full" ||
      status.daemon_mode === "gateway_only"
    ) {
      if (this.#observedDaemonMode !== status.daemon_mode) {
        this.#observedDaemonMode = status.daemon_mode;
        this.#observedDaemonModeEpoch += 1;
      }
    } else if (status.gateway_state === "gateway_only") {
      if (this.#observedDaemonMode !== "gateway_only") {
        this.#observedDaemonMode = "gateway_only";
        this.#observedDaemonModeEpoch += 1;
      }
    }
    this.#startFailures = 0;
    this.#setFailure(undefined);
    this.#setState("ready");
    this.#settleChildReadyWaiters(child, { kind: "ready" });
    if (typeof status.gateway_state === "string")
      this.#setConnection(connectionState(status.gateway_state));
    const nextRunning =
      typeof status.active_operations === "number"
        ? status.active_operations
        : this.#running;
    const nextExecuting =
      typeof status.executing_operations === "number" &&
      Number.isFinite(status.executing_operations)
        ? Math.max(0, Math.trunc(status.executing_operations))
        : this.#executing;
    const nextModelInvokes =
      typeof status.active_model_invokes === "number"
        ? status.active_model_invokes
        : this.#modelInvokes;
    const nextGatewayActiveRequests =
      typeof status.active_gateway_requests === "number" &&
      Number.isFinite(status.active_gateway_requests)
        ? Math.max(0, Math.trunc(status.active_gateway_requests))
        : this.#gatewayActiveRequests;
    let nextLocalModelBusyIds = this.#localModelBusyIds;
    if (Array.isArray(status.local_model_busy_ids)) {
      nextLocalModelBusyIds = status.local_model_busy_ids
        .filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        )
        .map((id) => id.trim());
    } else if (typeof status.active_gateway_requests === "number") {
      // Daemon supports gateway/model activity fields and omitted empty array via omitempty.
      nextLocalModelBusyIds = [];
    }
    let nextHerdrCoreWorkingIds = this.#herdrCoreWorkingIds;
    if (Array.isArray(status.herdr_core_working_ids)) {
      nextHerdrCoreWorkingIds = status.herdr_core_working_ids
        .filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        )
        .map((id) => id.trim());
    } else if (typeof status.herdr_core_watch_online === "boolean") {
      nextHerdrCoreWorkingIds = [];
    }
    const nextHerdrCoreWatchOnline =
      typeof status.herdr_core_watch_online === "boolean"
        ? status.herdr_core_watch_online
        : this.#herdrCoreWatchOnline;
    this.#applyActivityFrame({
      running: nextRunning,
      executing: nextExecuting,
      modelInvokes: nextModelInvokes,
      gatewayActiveRequests: nextGatewayActiveRequests,
      localModelBusyIds: nextLocalModelBusyIds,
      herdrCoreWorkingIds: nextHerdrCoreWorkingIds,
      herdrCoreWatchOnline: nextHerdrCoreWatchOnline,
    });
    if (
      typeof status.executable_path === "string" &&
      isSafeExecutablePath(status.executable_path)
    ) {
      this.#observedExecutablePath = status.executable_path;
    }
    if (typeof status.app_version === "string" && status.app_version.trim()) {
      this.#observedAppVersion = status.app_version.trim();
    }
    if (
      typeof status.bridge_protocol_version === "number" &&
      Number.isInteger(status.bridge_protocol_version) &&
      status.bridge_protocol_version >= 0
    ) {
      this.#observedBridgeProtocolVersion = status.bridge_protocol_version;
    } else if (this.#observedBridgeProtocolVersion === undefined) {
      this.#observedBridgeProtocolVersion = 0;
    }
    this.#setComputerUseApps(parseComputerUseApps(status.computer_use_apps));
    this.#setForegroundLease(parseForegroundLease(status.foreground_lease));
  }

  #wireChildExit(
    child: DaemonChild,
    kind: DaemonInstanceKind,
    onExitObserved?: (code: number | null, reason?: string) => void,
  ): void {
    const ctx = this.#ctx!;
    child.onExit((code, reason) => {
      onExitObserved?.(code, reason);
      if (this.#child !== child) return;
      this.#settleChildReadyWaiters(child, {
        kind: "exited",
        code,
        ...(reason ? { reason } : {}),
      });
      this.#clearActiveChildIdentity();
      this.#pendingBinaryRotation = false;
      this.#attachedAppVersion = undefined;
      this.#attachedExecutablePath = undefined;
      this.#attachedBridgeProtocolVersion = undefined;
      this.#stopRuntimeProxyWatch();
      if (reason !== DESKTOP_BRIDGE_CONNECT_TIMEOUT_REASON) {
        this.#closeActiveProxy();
      }
      this.#observedExecutablePath = undefined;
      this.#observedBridgeProtocolVersion = undefined;
      this.#observedAppVersion = undefined;
      this.#resolvePendingDrainAcksUnconfirmed();
      this.#resolvePendingDaemonModeAcksLost();
      this.#failPendingLocalmodelsApplies(
        "daemon_exited",
        reason ?? `Local computer daemon exited (${String(code)})`,
      );
      void this.#closeDriver();
      this.#resetAllActivity();
      this.#setComputerUseApps([]);
      this.#setForegroundLease(undefined);
      this.#setConnection("disconnected");
      if (this.#stopping) return;
      if (Date.now() - this.#startedAt >= HEALTHY_AFTER_MS) this.#failures = 0;
      const startFailure =
        this.#state === "ready"
          ? undefined
          : (reason ?? `exit code ${String(code)}`);
      this.#scheduleRetry(kind, startFailure, (delay) =>
        ctx.log.warn("computer_daemon.exited", {
          code,
          restart_in_ms: delay,
          ...(reason ? { reason } : {}),
        }),
      );
    });
  }

  // Requests run independently; each writes its own complete response line.
  async #answer(child: DaemonChild, request: PermissionRequest): Promise<void> {
    const respond = (body: object): void =>
      void this.#send(child, {
        type: "permission.response",
        id: request.id,
        ...body,
      });
    const permissions = this.#options.permissions;
    if (!permissions) return respond({ ok: false, error: "unsupported" });
    const id = SYSTEM_PERMISSION_IDS.find((p) => p === request.permission);
    let step: () => Promise<unknown>;
    switch (request.op) {
      case "status":
        step = async () => {};
        break;
      case "prompt":
      case "open_settings":
        if (!id) return respond({ ok: false, error: "invalid_permission" });
        step =
          request.op === "prompt"
            ? () => permissions.prompt(id)
            : () => permissions.openSettings(id);
        break;
      case "relaunch":
        if (!this.#options.relaunch)
          return respond({ ok: false, error: "unsupported" });
        step = async () => {};
        break;
      default:
        return respond({ ok: false, error: "unsupported" });
    }
    try {
      await step();
      respond({ ok: true, permissions: permissions.status() });
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.permission_failed", {
        op: request.op,
        error: String(error),
      });
      return respond({ ok: false, error: "failed" });
    }
    // The daemon has its answer before the app quits and closes its stdin.
    if (request.op === "relaunch") this.#options.relaunch!();
  }

  #send(child: DaemonChild | undefined, message: object): boolean {
    if (!child) return false;
    try {
      child.write(JSON.stringify(message));
      return true;
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.write_failed", {
        error: String(error),
      });
      return false;
    }
  }

  #sendImmediate(child: DaemonChild | undefined, message: object): boolean {
    if (!child) return false;
    const serialized = JSON.stringify(message);
    try {
      if (typeof child.writeImmediate === "function") {
        return child.writeImmediate(serialized);
      }
      child.write(serialized);
      return true;
    } catch (error) {
      this.#ctx?.log.warn("computer_daemon.write_failed", {
        error: String(error),
      });
      return false;
    }
  }

  async #waitDriver(closingDriver: Promise<void> | undefined): Promise<void> {
    if (!closingDriver) return;
    const killFallbackMs = this.#options.killFallbackMs ?? KILL_FALLBACK_MS;
    let driverTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        closingDriver,
        new Promise<void>((resolve) => {
          driverTimer = setTimeout(resolve, killFallbackMs);
          driverTimer.unref?.();
        }),
      ]);
    } finally {
      if (driverTimer !== undefined) clearTimeout(driverTimer);
    }
  }

  async #terminateHandle(
    child: DaemonChild,
    options?: {
      readonly shutdownReason?: string;
      readonly stopManagedServices?: boolean;
      readonly requireVerifiedProcessExit?: boolean;
      readonly attachedPid?: number;
      readonly attachedProcessIdentity?: AttachedDaemonProcessIdentity;
      readonly bridgeClosed?: boolean;
      readonly stateDirectory?: string;
      readonly attachedExecutablePath?: string;
      readonly preShutdownOwner?: DaemonOwnerRecord;
      readonly requireLeaseReleaseOnSocketExit?: boolean;
    },
  ): Promise<{ readonly exited: boolean }> {
    const stopGraceMs = this.#options.stopGraceMs ?? DAEMON_STOP_GRACE_MS;
    const killFallbackMs = this.#options.killFallbackMs ?? KILL_FALLBACK_MS;
    const shutdownReason = options?.shutdownReason;
    const stopManagedServices = options?.stopManagedServices === true;
    const requireVerifiedProcessExit =
      options?.requireVerifiedProcessExit === true;
    const requireLeaseReleaseOnSocketExit =
      options?.requireLeaseReleaseOnSocketExit === true;
    const stateDirectory = options?.stateDirectory;
    const attachedExecutablePath = options?.attachedExecutablePath;
    const preShutdownOwner = options?.preShutdownOwner;
    const leaseProbeOptions = {
      platform: this.#platform(),
      ...(attachedExecutablePath
        ? { executablePath: attachedExecutablePath }
        : {}),
    };
    const leasePollIntervalMs =
      this.#platform() === "darwin" ? 75 : PID_EXIT_POLL_INTERVAL_MS;
    const hasProcessExitHook = typeof child.onProcessExit === "function";
    const attachedIdentity = !hasProcessExitHook
      ? options?.attachedProcessIdentity
      : undefined;
    const verifiedPid =
      !hasProcessExitHook && requireVerifiedProcessExit
        ? attachedIdentity
          ? attachedIdentity.pid
          : isSafeKillableChildPid(options?.attachedPid)
            ? options.attachedPid
            : isSafeKillableChildPid(child.pid)
              ? child.pid
              : undefined
        : undefined;
    const checkProcessExited = (deepCheck = false): boolean => {
      if (attachedIdentity) {
        return probeAttachedProcessExit(attachedIdentity, { deepCheck });
      }
      return verifiedPid !== undefined && isProcessExited(verifiedPid);
    };
    const escalateSignal = (
      signal: "SIGTERM" | "SIGKILL",
    ): "sent" | "esrch" | "failed" | "skipped" => {
      if (attachedIdentity) {
        const decision = canSafelySignalAttachedProcess(attachedIdentity);
        if (decision === "exited") return "esrch";
        if (decision === "skip") return "skipped";
        return signalProcess(attachedIdentity.pid, signal);
      }
      if (verifiedPid === undefined) return "skipped";
      return signalProcess(verifiedPid, signal);
    };
    if (
      !hasProcessExitHook &&
      requireVerifiedProcessExit &&
      verifiedPid !== undefined &&
      checkProcessExited(true)
    ) {
      if (attachedIdentity) {
        try {
          child.stop();
        } catch {
          // Process already exited; ignore bridge close failures.
        }
      }
      return { exited: true };
    }
    return new Promise<{ readonly exited: boolean }>((resolve, reject) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let sigtermTimer: NodeJS.Timeout | undefined;
      let killFallbackTimer: NodeJS.Timeout | undefined;
      let pollInterval: NodeJS.Timeout | undefined;
      let sigtermSent = false;
      let forceKillEscalated = false;
      let bridgeExitedCleanly = false;
      let pollTick = 0;
      const clearTimers = (): void => {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        if (sigtermTimer !== undefined) {
          clearTimeout(sigtermTimer);
          sigtermTimer = undefined;
        }
        if (killFallbackTimer !== undefined) {
          clearTimeout(killFallbackTimer);
          killFallbackTimer = undefined;
        }
        if (pollInterval !== undefined) {
          clearInterval(pollInterval);
          pollInterval = undefined;
        }
      };
      const finish = (exited: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({ exited });
      };
      const sendSigtermOnce = (): void => {
        if (sigtermSent || settled || verifiedPid === undefined) return;
        sigtermSent = true;
        if (escalateSignal("SIGTERM") === "esrch") {
          finish(true);
        }
      };
      const armKillFallbackTimer = (delayMs: number): void => {
        killFallbackTimer = setTimeout(() => {
          killFallbackTimer = undefined;
          if (verifiedPid !== undefined && checkProcessExited(true)) {
            finish(true);
            return;
          }
          this.#ctx?.log.warn("computer_daemon.kill_timeout", {
            grace_ms: stopGraceMs,
            kill_fallback_ms: killFallbackMs,
          });
          finish(false);
        }, delayMs);
        killFallbackTimer.unref?.();
      };
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (verifiedPid !== undefined && checkProcessExited(true)) {
          finish(true);
          return;
        }
        if (bridgeExitedCleanly && requireLeaseReleaseOnSocketExit) {
          const leaseState = probeDaemonInstanceLeaseState(
            stateDirectory,
            preShutdownOwner,
            leaseProbeOptions,
          );
          if (leaseState === "free") {
            finish(true);
            return;
          }
          this.#ctx?.log.warn("computer_daemon.kill_timeout", {
            grace_ms: stopGraceMs,
            kill_fallback_ms: killFallbackMs,
            lease_state: leaseState,
          });
          finish(false);
          return;
        }
        forceKillEscalated = true;
        this.#ctx?.log.warn("computer_daemon.kill");
        try {
          child.kill();
        } catch (error) {
          if (!settled) {
            settled = true;
            clearTimers();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }
        if (settled) return;
        if (attachedIdentity && attachedIdentity.platform !== "win32") {
          // Honor the full stopGraceMs graceful-exit budget BEFORE sending
          // SIGTERM to a verified POSIX attached daemon, then escalate to
          // SIGKILL only if SIGTERM does not terminate the process.
          sigtermSent = true;
          if (escalateSignal("SIGTERM") === "esrch") {
            finish(true);
            return;
          }
          const sigtermWaitMs = Math.min(
            Math.max(50, Math.floor(killFallbackMs / 2)),
            killFallbackMs,
          );
          const sigkillWaitMs = Math.max(50, killFallbackMs - sigtermWaitMs);
          sigtermTimer = setTimeout(() => {
            sigtermTimer = undefined;
            if (checkProcessExited(true)) {
              finish(true);
              return;
            }
            if (escalateSignal("SIGKILL") === "esrch") {
              finish(true);
              return;
            }
            armKillFallbackTimer(sigkillWaitMs);
          }, sigtermWaitMs);
          sigtermTimer.unref?.();
          return;
        }
        if (verifiedPid !== undefined) {
          if (escalateSignal("SIGKILL") === "esrch") {
            finish(true);
            return;
          }
        }
        armKillFallbackTimer(killFallbackMs);
      }, stopGraceMs);
      graceTimer.unref?.();

      if (hasProcessExitHook) {
        child.onProcessExit!(() => finish(true));
      } else if (requireVerifiedProcessExit) {
        // Bridge close NEVER proves OS process exit for attached or socket-mode
        // children; confirm via verified OS PID exit probing.
        child.onExit(() => {
          if (verifiedPid === undefined) return;
          if (checkProcessExited(false)) {
            finish(true);
            return;
          }
          // For verified managed attached daemons shutting down gracefully,
          // let clean teardown finish instead of blasting SIGTERM the moment
          // an older daemon closes its bridge socket early; escalation timers
          // handle genuinely hung processes safely.
          if (!attachedIdentity) {
            sendSigtermOnce();
          }
        });
        if (verifiedPid !== undefined) {
          pollInterval = setInterval(() => {
            pollTick += 1;
            if (checkProcessExited(pollTick % 20 === 0)) {
              finish(true);
            }
          }, PID_EXIT_POLL_INTERVAL_MS);
          pollInterval.unref?.();
          if (!attachedIdentity) {
            if (options?.bridgeClosed) {
              sendSigtermOnce();
            } else if (stopGraceMs > 0) {
              const termDelayMs = Math.min(
                Math.max(10, Math.floor(stopGraceMs / 2)),
                stopGraceMs,
              );
              sigtermTimer = setTimeout(() => {
                sigtermTimer = undefined;
                sendSigtermOnce();
              }, termDelayMs);
              sigtermTimer.unref?.();
            }
          }
        }
      } else {
        child.onExit((code) => {
          // For attached socket handles without a verified PID, force-kill
          // escalation or non-zero bridge exit only drops our local socket and
          // never confirms the remote daemon exited.
          if (child.mode === "socket" && (forceKillEscalated || code !== 0)) {
            finish(false);
            return;
          }
          if (
            child.mode === "socket" &&
            requireLeaseReleaseOnSocketExit &&
            stateDirectory &&
            probeDaemonInstanceLeaseState(
              stateDirectory,
              preShutdownOwner,
              leaseProbeOptions,
            ) !== "free"
          ) {
            bridgeExitedCleanly = true;
            if (!pollInterval) {
              pollInterval = setInterval(() => {
                if (
                  probeDaemonInstanceLeaseState(
                    stateDirectory,
                    preShutdownOwner,
                    leaseProbeOptions,
                  ) === "free"
                ) {
                  finish(true);
                }
              }, leasePollIntervalMs);
              pollInterval.unref?.();
            }
            return;
          }
          finish(true);
        });
      }

      if (settled) return;
      if (
        !options?.bridgeClosed &&
        (shutdownReason || stopManagedServices || child.mode === "socket")
      ) {
        this.#send(child, {
          type: "shutdown",
          ...(shutdownReason ? { reason: shutdownReason } : {}),
          ...(stopManagedServices ? { stop_managed_services: true } : {}),
        });
      }
      try {
        child.stop();
      } catch (error) {
        if (!settled) {
          settled = true;
          clearTimers();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  async #reconcileUnconfirmedManagedExit(options?: {
    readonly failOnUnconfirmedExit?: boolean;
    readonly retrySignal?: boolean;
  }): Promise<string | undefined> {
    const barrier = this.#unconfirmedManagedExit;
    if (!barrier) return undefined;

    const checkStillLive = async (): Promise<boolean> => {
      if (barrier.hasProcessExitHook && !barrier.processExited) {
        return true;
      }
      if (barrier.attachedProcessIdentity) {
        if (
          !probeAttachedProcessExit(barrier.attachedProcessIdentity, {
            deepCheck: true,
          })
        ) {
          return true;
        }
      } else if (
        barrier.pid !== undefined &&
        isSafeKillableChildPid(barrier.pid) &&
        !isProcessExited(barrier.pid)
      ) {
        return true;
      }
      if (
        probeDaemonInstanceLeaseState(
          barrier.stateDirectory,
          barrier.ownerSnapshot,
          {
            platform: this.#platform(),
            ...(barrier.executablePath
              ? { executablePath: barrier.executablePath }
              : {}),
          },
        ) !== "free"
      ) {
        return true;
      }
      if (await isDesktopBridgeSocketReachable(barrier.socketPath)) {
        return true;
      }
      return false;
    };

    let stillLive = await checkStillLive();
    if (
      stillLive &&
      options?.retrySignal &&
      barrier.attachedProcessIdentity &&
      !probeAttachedProcessExit(barrier.attachedProcessIdentity, {
        deepCheck: true,
      })
    ) {
      const decision = canSafelySignalAttachedProcess(
        barrier.attachedProcessIdentity,
      );
      if (decision === "signal") {
        const res = signalProcess(
          barrier.attachedProcessIdentity.pid,
          "SIGKILL",
        );
        if (res === "sent") {
          const deadline =
            Date.now() + (this.#options.killFallbackMs ?? KILL_FALLBACK_MS);
          while (Date.now() < deadline) {
            if (!(await checkStillLive())) {
              stillLive = false;
              break;
            }
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, PID_EXIT_POLL_INTERVAL_MS);
              timer.unref?.();
            });
          }
          if (stillLive) {
            stillLive = await checkStillLive();
          }
        } else if (res === "esrch") {
          stillLive = await checkStillLive();
        }
      } else if (decision === "exited") {
        stillLive = await checkStillLive();
      }
    }

    if (!stillLive) {
      this.#unconfirmedManagedExit = undefined;
      return undefined;
    }

    const reason =
      "Previous Local Computer Daemon did not confirm exit before binary rotation";
    this.#ctx?.log.warn("computer_daemon.attached_exit_unconfirmed", {
      ...(barrier.pid !== undefined ? { pid: barrier.pid } : {}),
    });
    if (options?.failOnUnconfirmedExit) {
      this.#setConnection("disconnected");
      this.#setState("stopped");
      throw new Error(reason);
    }
    return reason;
  }

  async #terminate(
    reasonOrOptions?:
      | string
      | {
          readonly shutdownReason?: string;
          readonly stopManagedServices?: boolean;
          readonly failOnUnconfirmedExit?: boolean;
        },
  ): Promise<void> {
    const options =
      typeof reasonOrOptions === "string"
        ? { shutdownReason: reasonOrOptions }
        : reasonOrOptions;
    this.#launchGeneration += 1;
    if (
      this.#stopping ||
      !this.#ctx ||
      !this.#isStandaloneGatewayMode(this.#ctx.config.get())
    ) {
      this.#standaloneGeneration += 1;
    }
    this.#failPendingLocalmodelsApplies(
      "daemon_restarting",
      "Local computer daemon was terminated",
    );
    const closingDriver = this.#closeDriver();
    const child = this.#child;
    const childKind = this.#childKind;
    const activeAttachedPid = this.#attachedPid;
    const activeAttachedIdentity = this.#attachedProcessIdentity;
    const activeAttachedExecutablePath = this.#attachedExecutablePath;
    if (!child) {
      this.#closeActiveProxy();
      if (this.#activeTermination) {
        await this.#activeTermination.catch(() => undefined);
      }
      // Also drain any surviving standalone entries (e.g. bridge dropped while
      // the OS standalone process is still running) before returning.
      this.#reconcileStandaloneBarrier({ allowActiveStandalone: true });
      for (const entry of [...this.#standaloneChildren.values()]) {
        if (!entry.exited && !entry.unconfirmedExit) {
          await this.#terminateStandaloneEntry(
            entry,
            options?.shutdownReason ?? "computer_changed",
          ).catch(() => undefined);
        }
      }
      if (this.#unconfirmedManagedExit) {
        await this.#reconcileUnconfirmedManagedExit({
          ...(options?.failOnUnconfirmedExit
            ? { failOnUnconfirmedExit: true }
            : {}),
          retrySignal: true,
        });
      }
      return this.#waitDriver(closingDriver);
    }
    const stateDirectory = this.stateDirectory();
    const socketPath = this.desktopSocketPath();
    const tokenPath = socketPath
      ? this.desktopTokenPath(socketPath)
      : undefined;
    const preShutdownOwner =
      childKind === "managed" && child.mode === "socket"
        ? readDaemonOwnerFile(stateDirectory)
        : undefined;
    this.#clearActiveChildIdentity();
    this.#resolvePendingDrainAcksUnconfirmed();
    this.#resolvePendingDaemonModeAcksLost();
    this.#resetAllActivity();
    this.#setComputerUseApps([]);
    this.#setForegroundLease(undefined);
    this.#setConnection("disconnected");
    const standaloneEntry =
      childKind === "standalone"
        ? this.#trackStandaloneChild(child, {
            pid: activeAttachedPid ?? child.pid,
          })
        : undefined;
    const hasProcessExitHook = typeof child.onProcessExit === "function";
    const rawTerm = this.#terminateHandle(child, {
      ...options,
      ...(standaloneEntry
        ? {
            requireVerifiedProcessExit:
              standaloneEntry.requireVerifiedProcessExit,
            ...(standaloneEntry.pid !== undefined
              ? { attachedPid: standaloneEntry.pid }
              : {}),
            bridgeClosed: standaloneEntry.bridgeClosed,
          }
        : activeAttachedIdentity
          ? {
              requireVerifiedProcessExit: true,
              attachedPid: activeAttachedIdentity.pid,
              attachedProcessIdentity: activeAttachedIdentity,
            }
          : child.mode === "socket" && !hasProcessExitHook
            ? {
                stateDirectory,
                ...(activeAttachedExecutablePath
                  ? { attachedExecutablePath: activeAttachedExecutablePath }
                  : {}),
                ...(preShutdownOwner ? { preShutdownOwner } : {}),
                requireLeaseReleaseOnSocketExit: true,
              }
            : {}),
    }).then((res) => res.exited);
    const termPromise = standaloneEntry
      ? rawTerm.finally(() => {
          if (standaloneEntry.terminating === termPromise) {
            standaloneEntry.terminating = undefined;
          }
        })
      : rawTerm;
    if (standaloneEntry) {
      standaloneEntry.terminating = termPromise;
    }
    const activeTerm = termPromise.then(
      () => undefined,
      () => undefined,
    );
    this.#activeTermination = activeTerm;
    try {
      const exited = await termPromise;
      if (standaloneEntry) {
        if (exited) {
          standaloneEntry.exited = true;
          standaloneEntry.unconfirmedExit = false;
          this.#standaloneChildren.delete(standaloneEntry.child);
        } else if (!standaloneEntry.exited) {
          standaloneEntry.unconfirmedExit = true;
          this.#ctx?.log.warn("computer_daemon.standalone_exit_unconfirmed", {
            ...(standaloneEntry.pid !== undefined
              ? { pid: standaloneEntry.pid }
              : {}),
          });
        }
      } else if (!exited) {
        const barrierPid =
          activeAttachedIdentity?.pid ??
          activeAttachedPid ??
          positiveChildPid(child.pid);
        const barrier: UnconfirmedManagedExitBarrier = {
          child,
          hasProcessExitHook,
          processExited: false,
          ...(barrierPid !== undefined ? { pid: barrierPid } : {}),
          ...(activeAttachedIdentity
            ? { attachedProcessIdentity: activeAttachedIdentity }
            : {}),
          ...(activeAttachedExecutablePath
            ? { executablePath: activeAttachedExecutablePath }
            : {}),
          ...(preShutdownOwner ? { ownerSnapshot: preShutdownOwner } : {}),
          ...(socketPath ? { socketPath } : {}),
          ...(tokenPath ? { tokenPath } : {}),
          stateDirectory,
        };
        if (hasProcessExitHook) {
          child.onProcessExit!(() => {
            barrier.processExited = true;
            if (this.#unconfirmedManagedExit === barrier) {
              this.#unconfirmedManagedExit = undefined;
            }
          });
        }
        this.#unconfirmedManagedExit = barrier;
        this.#ctx?.log.warn("computer_daemon.attached_exit_unconfirmed", {
          ...(barrierPid !== undefined ? { pid: barrierPid } : {}),
        });
        if (options?.failOnUnconfirmedExit) {
          this.#setState("stopped");
          throw new Error(
            "Previous Local Computer Daemon did not confirm exit before binary rotation",
          );
        }
      } else {
        this.#unconfirmedManagedExit = undefined;
      }
    } finally {
      if (this.#activeTermination === activeTerm) {
        this.#activeTermination = undefined;
      }
      this.#closeActiveProxy();
      await this.#waitDriver(closingDriver);
    }
  }

  #writeStandaloneConfig(
    config: DesktopConfig,
    env: Readonly<Record<string, string>>,
  ): string {
    const directory = this.#options.directory;
    mkdirSync(path.join(directory, "state"), { recursive: true, mode: 0o700 });
    const file = path.join(directory, "standalone-config.json");
    const existingLocalModelsBaseDir =
      readExistingLocalModelsBaseDir(file) ??
      readExistingLocalModelsBaseDir(path.join(directory, "config.json"));
    const payload = standaloneDaemonConfig(config, {
      directory,
      ...(this.#options.defaultDisplayName
        ? { defaultDisplayName: this.#options.defaultDisplayName }
        : {}),
      ...(existingLocalModelsBaseDir ? { existingLocalModelsBaseDir } : {}),
      env,
    });
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_COMPUTER_CONFIG_BYTES) {
      throw new Error(
        `Standalone gateway config exceeds maximum size (${byteLength} > ${MAX_COMPUTER_CONFIG_BYTES} bytes)`,
      );
    }
    const staged = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, serialized, { mode: 0o600 });
      renameSync(staged, file);
    } catch (err) {
      try {
        unlinkSync(staged);
      } catch {
        // Ignore cleanup errors for staged file.
      }
      throw err;
    }
    return file;
  }

  #writeConfig(
    config: DesktopConfig,
    credential: ComputerCredential,
    env: Readonly<Record<string, string>>,
    activeLingerHome?: string,
  ): string {
    const directory = this.#options.directory;
    mkdirSync(path.join(directory, "state"), { recursive: true, mode: 0o700 });
    const file = path.join(directory, "config.json");
    const existingMirror = readExistingAssistantWorkspacesMirror(file);
    const existingLocalModelsBaseDir =
      readExistingLocalModelsBaseDir(file) ??
      readExistingLocalModelsBaseDir(
        path.join(directory, "standalone-config.json"),
      );
    const payload = daemonConfig(config, credential, {
      directory,
      cuaSocket: this.#driver?.socket,
      ...(!this.#driver?.socket && this.#options.cuaDaemonHosted
        ? { cuaDaemonHosted: true }
        : {}),
      ...((this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory)
        ? {
            teamhubCliDirectory:
              this.#teamhubCliOverride ?? this.#options.teamhubCliDirectory,
          }
        : {}),
      ...(this.#options.defaultDisplayName
        ? { defaultDisplayName: this.#options.defaultDisplayName }
        : {}),
      ...(activeLingerHome ? { activeLingerHome } : {}),
      ...(existingMirror
        ? { existingAssistantWorkspacesMirror: existingMirror }
        : {}),
      ...(existingLocalModelsBaseDir ? { existingLocalModelsBaseDir } : {}),
      env,
    });
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_COMPUTER_CONFIG_BYTES) {
      // Preserve the existing readable config.json on disk when serialized
      // size would exceed Go computerconfig.MaxConfigBytes (F9).
      throw new Error(
        `Computer config exceeds maximum size (${byteLength} > ${MAX_COMPUTER_CONFIG_BYTES} bytes)`,
      );
    }
    const staged = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, serialized, { mode: 0o600 });
      renameSync(staged, file);
    } catch (err) {
      try {
        unlinkSync(staged);
      } catch {
        // Ignore cleanup errors for uncreated or already-moved staged file.
      }
      throw err;
    }
    return file;
  }

  #setFailure(failure: string | undefined): void {
    if (this.#failure === failure) return;
    this.#failure = failure;
    this.#ctx?.bus.emit("computer.failed", failure);
  }

  #applyActivityFrame(next: {
    readonly running: number;
    readonly executing: number | undefined;
    readonly modelInvokes: number;
    readonly gatewayActiveRequests: number | undefined;
    readonly localModelBusyIds: readonly string[] | undefined;
    readonly herdrCoreWorkingIds: readonly string[] | undefined;
    readonly herdrCoreWatchOnline: boolean | undefined;
  }): void {
    const runningChanged = this.#running !== next.running;
    const executingChanged = this.#executing !== next.executing;
    const modelInvokesChanged = this.#modelInvokes !== next.modelInvokes;
    const gatewayChanged =
      this.#gatewayActiveRequests !== next.gatewayActiveRequests;
    const prevModels = this.#localModelBusyIds;
    const nextModels = next.localModelBusyIds;
    const localModelsChanged =
      prevModels === undefined || nextModels === undefined
        ? prevModels !== nextModels
        : prevModels.length !== nextModels.length ||
          prevModels.some((v, i) => v !== nextModels[i]);
    const prevHerdr = this.#herdrCoreWorkingIds;
    const nextHerdr = next.herdrCoreWorkingIds;
    const herdrChanged =
      prevHerdr === undefined || nextHerdr === undefined
        ? prevHerdr !== nextHerdr
        : prevHerdr.length !== nextHerdr.length ||
          prevHerdr.some((v, i) => v !== nextHerdr[i]);
    const herdrOnlineChanged =
      this.#herdrCoreWatchOnline !== next.herdrCoreWatchOnline;

    if (
      !runningChanged &&
      !executingChanged &&
      !modelInvokesChanged &&
      !gatewayChanged &&
      !localModelsChanged &&
      !herdrChanged &&
      !herdrOnlineChanged
    ) {
      return;
    }

    // Mutate all fields atomically before emitting any bus event so listeners
    // observe a coherent frame and never see a transient zero-run dip during a
    // same-frame handoff (e.g. gateway request -> local model download).
    this.#running = next.running;
    this.#executing = next.executing;
    this.#modelInvokes = next.modelInvokes;
    this.#gatewayActiveRequests = next.gatewayActiveRequests;
    this.#localModelBusyIds = next.localModelBusyIds;
    this.#herdrCoreWorkingIds = next.herdrCoreWorkingIds;
    this.#herdrCoreWatchOnline = next.herdrCoreWatchOnline;

    this.#ctx?.bus.emit("runtime.activity_frame", {
      running: this.#running,
      executing: this.#executing,
      modelInvokes: this.#modelInvokes,
      gatewayActiveRequests: this.#gatewayActiveRequests,
      localModelBusyIds: this.#localModelBusyIds,
      herdrCoreWorkingIds: this.#herdrCoreWorkingIds,
      herdrCoreWatchOnline: this.#herdrCoreWatchOnline,
    });
    if (runningChanged) {
      this.#ctx?.bus.emit("runtime.activity", this.#running);
    }
    if (executingChanged) {
      this.#ctx?.bus.emit("runtime.executing_activity", this.#executing ?? 0);
    }
    if (modelInvokesChanged) {
      this.#ctx?.bus.emit("runtime.model_activity", this.#modelInvokes);
    }
    if (gatewayChanged) {
      this.#ctx?.bus.emit(
        "runtime.gateway_activity",
        this.#gatewayActiveRequests ?? 0,
      );
    }
    if (localModelsChanged) {
      this.#ctx?.bus.emit(
        "runtime.local_model_activity",
        this.#localModelBusyIds ?? [],
      );
    }
  }

  #resetAllActivity(): void {
    this.#applyActivityFrame({
      running: 0,
      executing: undefined,
      modelInvokes: 0,
      gatewayActiveRequests: undefined,
      localModelBusyIds: undefined,
      herdrCoreWorkingIds: undefined,
      herdrCoreWatchOnline: undefined,
    });
  }

  #setComputerUseApps(apps: readonly ComputerUseApp[]): void {
    if (sameComputerUseApps(this.#computerUseApps, apps)) return;
    this.#computerUseApps = apps;
    this.#ctx?.bus.emit("computer_use.changed", apps);
  }

  #setForegroundLease(lease: ExternalForegroundLeaseStatus | undefined): void {
    if (sameForegroundLease(this.#foregroundLease, lease)) return;
    this.#foregroundLease = lease;
    this.#ctx?.bus.emit("foreground_lease.changed", lease);
  }

  #setConnection(connection: string): void {
    if (this.#connection === connection) return;
    this.#connection = connection;
    this.#ctx?.bus.emit("computer.connection", connection);
  }

  #setState(state: RuntimeState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#ctx?.bus.emit("runtime.state", state);
  }
}

// Starts the daemon executable with only the given environment. Its stderr
// (the daemon log) and any stdout that is not a status line go to logFile.

export interface SpawnDaemonOptions extends RotatingLogStreamOptions {
  // Maximum time to drain stdio into the log after the daemon emits "exit"
  // before destroying pipes inherited by grandchildren and firing onExit.
  readonly exitDrainMs?: number;
  // Platform override for unit tests; defaults to process.platform.
  readonly platform?: NodeJS.Platform;
  // Child process spawner override for unit tests; defaults to node:child_process.spawn.
  readonly spawnProcess?: typeof spawn;
  // Bounds initial detached socket connection polling; defaults to SPAWN_SOCKET_CONNECT_TIMEOUT_MS.
  readonly connectTimeoutMs?: number;
  // Bounds automatic reconnect attempts after an unexpected socket close.
  readonly maxReconnectAttempts?: number;
  // Initial exponential backoff delay between automatic socket reconnect attempts.
  readonly reconnectBaseDelayMs?: number;
  // Expected UID override for socket/token ownership validation in unit tests.
  readonly expectedUid?: number;
}

function windowsSystemRoot(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.SystemRoot ||
    env.SYSTEMROOT ||
    env.WINDIR ||
    env.windir ||
    process.env.SystemRoot ||
    process.env.WINDIR ||
    "C:\\Windows"
  );
}

function rotateDetachedLogIfNeeded(
  logFile: string,
  maxBytes = DETACHED_LOG_MAX_BYTES,
  maxRotations = DETACHED_LOG_MAX_ROTATIONS,
): void {
  try {
    const info = lstatSync(logFile);
    if (!info.isFile() || info.size < maxBytes) return;
    for (let i = maxRotations; i >= 1; i--) {
      const from = i === 1 ? logFile : `${logFile}.${String(i - 1)}`;
      const to = `${logFile}.${String(i)}`;
      if (existsSync(from)) renameSync(from, to);
    }
  } catch {
    // Best-effort log rotation before launch.
  }
}

function spawnDetachedSocketDaemon(
  executable: string,
  logFile: string,
  configFile: string,
  env: Record<string, string>,
  desktopSocket: string,
  logOptions?: SpawnDaemonOptions,
  desktopTokenPath?: string,
  gatewayOnly = false,
  standaloneGateway = false,
  requireFreshBridgePeer = false,
): DaemonChild {
  const platform = logOptions?.platform ?? process.platform;
  const spawnProcess = logOptions?.spawnProcess ?? spawn;
  const expectedUid = logOptions?.expectedUid ?? defaultEffectiveUid();
  const connectTimeoutMs =
    logOptions?.connectTimeoutMs ?? SPAWN_SOCKET_CONNECT_TIMEOUT_MS;
  const maxReconnectAttempts =
    logOptions?.maxReconnectAttempts ?? SPAWN_SOCKET_MAX_RECONNECT_ATTEMPTS;
  const reconnectBaseDelayMs =
    logOptions?.reconnectBaseDelayMs ?? SPAWN_SOCKET_RECONNECT_BASE_DELAY_MS;
  const isNamedPipe = isWindowsNamedPipePath(desktopSocket);
  const stateDir = path.join(path.dirname(configFile), "state");
  const tokenPath =
    desktopTokenPath ?? desktopBridgeTokenPath(desktopSocket, stateDir);

  mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  rotateDetachedLogIfNeeded(
    logFile,
    logOptions?.maxFileBytes,
    logOptions?.maxRotations,
  );
  if (fsConstants.O_NOFOLLOW === undefined) {
    try {
      if (lstatSync(logFile).isSymbolicLink()) {
        throw new Error(`Refusing symlinked detached daemon log: ${logFile}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    (fsConstants.O_NOFOLLOW ?? 0);
  const logFd = openSync(logFile, openFlags, 0o600);
  let logOffset = 0;
  try {
    logOffset = fstatSync(logFd).size;
  } catch {
    logOffset = 0;
  }
  const preSpawnToken = tokenPath
    ? readDesktopBridgeToken(tokenPath, expectedUid, platform)
    : undefined;
  let child: ReturnType<typeof spawn>;
  try {
    const argv = ["--config", configFile, "--desktop-socket", desktopSocket];
    if (gatewayOnly) argv.push("--gateway-only");
    if (standaloneGateway) argv.push("--standalone-gateway");
    child = spawnProcess(executable, argv, {
      cwd: path.dirname(configFile),
      env,
      // Regular file descriptors for stdout/stderr (pointing to
      // `<userData>/logs/computer-daemon.log`, outside `<installDir>` and
      // with no pipes to Electron) so detaching on update survives cleanly
      // across Unix and Windows while preserving daemon diagnostics.
      stdio: ["ignore", logFd, logFd],
      detached: true,
      windowsHide: true,
    });
  } finally {
    closeSync(logFd);
  }

  const lines: ((line: string) => void)[] = [];
  const queuedLines: string[] = [];
  const exits: ((code: number | null, reason?: string) => void)[] = [];
  const processExits: ((code: number | null) => void)[] = [];
  const pendingWrites: string[] = [];
  let helloFeatures: string[] = [];
  let socket: Socket | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  let connectTimer: NodeJS.Timeout | undefined;
  let preConnectStopTimer: NodeJS.Timeout | undefined;
  let detached = false;
  let stopping = false;
  let shutdownSent = false;
  let hasConnected = false;
  let reconnectAttempts = 0;
  let exited: { code: number | null; reason?: string } | undefined;
  let processExited: { code: number | null } | undefined;
  let spawnError: string | undefined;

  const clearTimers = (): void => {
    if (connectTimer !== undefined) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
    if (preConnectStopTimer !== undefined) {
      clearTimeout(preConnectStopTimer);
      preConnectStopTimer = undefined;
    }
  };

  const notifyProcessExit = (code: number | null): void => {
    if (processExited) return;
    processExited = { code };
    for (const listener of processExits.splice(0)) listener(code);
  };

  const notifyExit = (code: number | null, reason?: string): void => {
    if (exited || detached) return;
    clearTimers();
    rl?.close();
    rl = undefined;
    if (socket && !socket.destroyed) socket.destroy();
    socket = undefined;
    if (
      reason === DESKTOP_BRIDGE_CONNECT_TIMEOUT_REASON &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      // Child is still starting up: do not kill its process or fire
      // processExits; unref so Desktop can still exit cleanly while keeping
      // the OS exit listener attached for proxy lifecycle tracking.
      child.unref?.();
    }
    const effectiveReason = reason ?? readDetachedLogReason(logFile, logOffset);
    exited = { code, ...(effectiveReason ? { reason: effectiveReason } : {}) };
    for (const listener of exits.splice(0))
      listener(exited.code, exited.reason);
  };

  const onChildError = (error: Error): void => {
    notifyProcessExit(null);
    if (detached) return;
    spawnError = `spawn failed: ${String(error)}`;
    notifyExit(null, spawnError);
  };
  const onChildExit = (code: number | null): void => {
    notifyProcessExit(code);
    if (detached) return;
    notifyExit(code, spawnError);
  };
  child.once("error", onChildError);
  child.once("exit", onChildExit);

  const connectDeadline = Date.now() + connectTimeoutMs;

  const scheduleNextConnect = (delayMs: number): void => {
    if (detached || exited || connectTimer !== undefined) return;
    connectTimer = setTimeout(() => {
      connectTimer = undefined;
      attemptConnect();
    }, delayMs);
    connectTimer.unref?.();
  };

  const handleReconnectOrFail = (reason: string): void => {
    if (detached || exited || stopping) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      notifyExit(child.exitCode, reason);
      return;
    }
    if (!hasConnected) {
      if (Date.now() > connectDeadline) {
        notifyExit(null, "desktop bridge socket connect timeout");
        return;
      }
      scheduleNextConnect(50);
      return;
    }
    reconnectAttempts += 1;
    if (reconnectAttempts > maxReconnectAttempts) {
      notifyExit(null, reason);
      return;
    }
    const backoffMs =
      reconnectBaseDelayMs * 2 ** Math.max(0, reconnectAttempts - 1);
    scheduleNextConnect(backoffMs);
  };

  const attemptConnect = (): void => {
    if (detached || exited) return;
    if (!hasConnected && Date.now() > connectDeadline) {
      if (!stopping) notifyExit(null, "desktop bridge socket connect timeout");
      return;
    }
    if (
      !isNamedPipe &&
      !validatePrivateSocketPath(desktopSocket, expectedUid).ok
    ) {
      handleReconnectOrFail("desktop bridge socket unavailable");
      return;
    }
    const authToken = tokenPath
      ? readDesktopBridgeToken(tokenPath, expectedUid, platform)
      : undefined;
    if (!authToken) {
      handleReconnectOrFail("desktop bridge auth token unavailable");
      return;
    }
    const conn = createConnection(desktopSocket);
    let settled = false;
    conn.once("connect", () => {
      if (settled) return;
      settled = true;
      if (detached || exited) {
        conn.destroy();
        return;
      }
      if (preConnectStopTimer !== undefined) {
        clearTimeout(preConnectStopTimer);
        preConnectStopTimer = undefined;
      }
      let peerPidMismatch = false;
      socket = conn;
      conn.on("error", () => {});
      rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        if (detached || exited || peerPidMismatch) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          conn.destroy();
          return;
        }
        if (line.startsWith("{")) {
          const parsedStatus = parseStatusFrame(line);
          if (parsedStatus) {
            const expectedPid = isSafeKillableChildPid(child.pid)
              ? child.pid
              : undefined;
            const wrongPid =
              expectedPid !== undefined &&
              parsedStatus.pid !== undefined &&
              parsedStatus.pid !== expectedPid;
            const stalePreSpawnPeer =
              requireFreshBridgePeer &&
              preSpawnToken !== undefined &&
              authToken === preSpawnToken &&
              (expectedPid === undefined || parsedStatus.pid !== expectedPid);
            if (wrongPid || stalePreSpawnPeer) {
              // Connected to a different (still-running previous) daemon on the
              // shared socket path; never treat its status frame as our child.
              peerPidMismatch = true;
              conn.destroy();
              return;
            }
            hasConnected = true;
            reconnectAttempts = 0;
          }
          if (lines.length === 0) queuedLines.push(line);
          else for (const listener of [...lines]) listener(line);
        }
      });
      conn.once("close", () => {
        rl?.close();
        rl = undefined;
        const wasCurrent = socket === conn;
        if (wasCurrent) socket = undefined;
        if (detached || stopping || exited || !wasCurrent) return;
        handleReconnectOrFail(
          peerPidMismatch
            ? "desktop bridge peer pid mismatch"
            : "desktop bridge socket closed",
        );
      });
      if (conn.writable) {
        conn.write(
          `${JSON.stringify({
            type: "hello",
            auth_token: authToken,
            bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
            features: helloFeatures,
          })}\n`,
        );
      }
      for (const queued of pendingWrites.splice(0)) {
        if (conn.writable) conn.write(`${queued}\n`);
      }
      if (stopping && !shutdownSent && conn.writable) {
        shutdownSent = true;
        conn.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
    });
    conn.once("error", () => {
      if (settled) return;
      settled = true;
      conn.destroy();
      if (detached || exited) return;
      handleReconnectOrFail("desktop bridge socket closed");
    });
  };
  attemptConnect();

  return {
    ...childPidProp(child.pid),
    mode: "socket",
    onExit: (listener) => {
      if (exited) listener(exited.code, exited.reason);
      else exits.push(listener);
    },
    onProcessExit: (listener) => {
      if (processExited) listener(processExited.code);
      else processExits.push(listener);
    },
    onLine: (listener) => {
      lines.push(listener);
      if (lines.length === 1 && queuedLines.length > 0) {
        for (const line of queuedLines.splice(0)) listener(line);
      }
    },
    write: (line) => {
      if (detached || exited) return;
      let isHello = false;
      try {
        const parsed = JSON.parse(line) as {
          type?: unknown;
          features?: unknown;
        };
        if (parsed.type === "shutdown") shutdownSent = true;
        if (parsed.type === "hello") {
          isHello = true;
          if (Array.isArray(parsed.features)) {
            helloFeatures = parsed.features.filter(
              (feature): feature is string => typeof feature === "string",
            );
          }
        }
      } catch {
        // Forward non-JSON line as-is.
      }
      if (socket && !socket.destroyed && socket.writable) {
        socket.write(`${line}\n`);
      } else if (!isHello) {
        pendingWrites.push(line);
      }
    },
    writeImmediate: (line) => {
      if (
        detached ||
        exited ||
        !socket ||
        socket.destroyed ||
        !socket.writable
      ) {
        return false;
      }
      socket.write(`${line}\n`);
      return true;
    },
    stop: () => {
      if (detached || processExited || stopping) return;
      stopping = true;
      if (!exited && socket && !socket.destroyed && socket.writable) {
        if (!shutdownSent) {
          shutdownSent = true;
          socket.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        }
        return;
      }
      if (exited) {
        // Bridge already disconnected or timed out while the OS process is
        // still alive: signal SIGTERM directly.
        try {
          if (platform !== "win32" && isSafeKillableChildPid(child.pid))
            process.kill(-child.pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
        }
        return;
      }
      // Socket not yet connected: queue shutdown and fall back to SIGTERM if
      // the daemon is still initializing past a short grace window.
      if (!shutdownSent) {
        shutdownSent = true;
        pendingWrites.push(JSON.stringify({ type: "shutdown" }));
      }
      preConnectStopTimer = setTimeout(() => {
        preConnectStopTimer = undefined;
        if (detached || processExited || socket) return;
        try {
          if (platform !== "win32" && isSafeKillableChildPid(child.pid))
            process.kill(-child.pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
        }
      }, 500);
      preConnectStopTimer.unref?.();
    },
    kill: () => {
      if (detached || processExited) return;
      clearTimers();
      rl?.close();
      if (socket && !socket.destroyed) socket.destroy();
      try {
        if (platform !== "win32" && isSafeKillableChildPid(child.pid))
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    },
    detach: async () => {
      if (detached) return;
      detached = true;
      clearTimers();
      exits.length = 0;
      processExits.length = 0;
      pendingWrites.length = 0;
      rl?.close();
      rl = undefined;
      child.removeListener("error", onChildError);
      child.removeListener("exit", onChildExit);
      child.unref?.();
      const activeSocket = socket;
      socket = undefined;
      if (activeSocket) {
        await flushDetachAndClose(activeSocket);
      }
    },
  };
}

// Cap buffered log bytes when disk writes stall so stderr stays draining
// without growing memory unboundedly.
const MAX_LOG_BUFFER_BYTES = 1024 * 1024;

export const spawnDaemon =
  (
    executable: string,
    logFile: string,
    logOptions?: SpawnDaemonOptions,
  ): SpawnDaemon =>
  (configFile, env, launchOptions) => {
    const platform = logOptions?.platform ?? process.platform;
    if (launchOptions?.desktopSocket) {
      return spawnDetachedSocketDaemon(
        executable,
        logFile,
        configFile,
        env,
        launchOptions.desktopSocket,
        logOptions,
        launchOptions.desktopTokenPath,
        Boolean(launchOptions.gatewayOnly),
        Boolean(launchOptions.standaloneGateway),
        Boolean(launchOptions.requireFreshBridgePeer),
      );
    }
    const spawnProcess = logOptions?.spawnProcess ?? spawn;
    const exitDrainMs = logOptions?.exitDrainMs ?? EXIT_DRAIN_MS;
    mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const argv = ["--config", configFile];
    if (launchOptions?.gatewayOnly) argv.push("--gateway-only");
    if (launchOptions?.standaloneGateway) argv.push("--standalone-gateway");
    const child = spawnProcess(executable, argv, {
      cwd: path.dirname(configFile),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // The daemon must lead its own process group, which it stops with its
      // runtimes. It still exits with the app: its stdin closes then.
      detached: platform !== "win32",
      windowsHide: true,
    });
    const log = createRotatingLogStream(logFile, logOptions);
    // A full or stalled disk can break or backpressure the log while the daemon
    // is still serving. Do not use child.stderr.pipe(log): pipe() and unpipe()
    // pause child.stderr on log stream errors or backpressure even with
    // readline attached, which would fill the OS pipe buffer and block the
    // daemon on stderr writes.
    log.on("error", () => {});
    const writeLog = (chunk: string | Buffer): void => {
      if (
        log.destroyed ||
        log.writableEnded ||
        !log.writable ||
        log.writableLength >= MAX_LOG_BUFFER_BYTES
      ) {
        return;
      }
      log.write(chunk);
    };
    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null, reason?: string) => void)[] = [];
    let exiting = false;
    let exited: { code: number | null; reason?: string } | undefined;
    let reason: string | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer | string) => {
      writeLog(chunk);
    });
    // The daemon prints why it stopped as its last line outside its log;
    // its log records (a timestamp, then the level) may come from any time
    // before. A Go runtime crash leads with its panic line, then a trace.
    let crashed = false;
    const stderrLines = createInterface({ input: child.stderr });
    stderrLines.on("line", (line) => {
      const text = line.trim();
      if (!text || crashed || LOG_RECORD.test(text)) return;
      crashed = GO_CRASH.test(text);
      reason = text.slice(0, 500);
    });
    const stdoutLines = createInterface({ input: child.stdout });
    stdoutLines.on("line", (line) => {
      if (line.startsWith("{")) for (const listener of lines) listener(line);
      else writeLog(`${line}\n`);
    });
    const exit = (code: number | null, destroyPipes = false): void => {
      if (exiting) return;
      exiting = true;
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      if (destroyPipes) {
        stderrLines.close();
        stdoutLines.close();
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      const result = { code, ...(reason ? { reason } : {}) };
      if (!log.destroyed && !log.writableEnded) log.end();
      let logTimer: NodeJS.Timeout | undefined;
      const notify = (): void => {
        if (exited) return;
        exited = result;
        if (logTimer !== undefined) {
          clearTimeout(logTimer);
          logTimer = undefined;
        }
        for (const listener of exits.splice(0))
          listener(result.code, result.reason);
      };
      logTimer = setTimeout(() => {
        logTimer = undefined;
        if (!log.destroyed) log.destroy();
        notify();
      }, exitDrainMs);
      logTimer.unref?.();
      // Listeners hear of the exit once the log file holds everything the
      // daemon wrote, or once the log has failed or exceeded the drain cap.
      finished(log, () => {
        notify();
      });
    };
    // stdin errors when the daemon already exited; exit reports that.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      reason = `spawn failed: ${String(error)}`;
      writeLog(`${reason}\n`);
      exit(null);
    });
    // If a grandchild inherits stdout/stderr pipes, "close" may never fire
    // after the daemon itself exits. Allow a bounded drain window after "exit"
    // before tearing down the pipes and resolving exit listeners.
    child.once("exit", (code) => {
      if (exiting || drainTimer !== undefined) return;
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        exit(code, true);
      }, exitDrainMs);
      drainTimer.unref?.();
    });
    // close follows exit once stdout and stderr are drained into the log.
    child.on("close", (code) => exit(code));
    return {
      ...childPidProp(child.pid),
      onExit: (listener) => {
        if (exited) listener(exited.code, exited.reason);
        else exits.push(listener);
      },
      onLine: (listener) => lines.push(listener),
      write: (line) => {
        if (child.stdin.writable) child.stdin.write(`${line}\n`);
      },
      writeImmediate: (line) => {
        if (exiting || exited || !child.stdin.writable) return false;
        child.stdin.write(`${line}\n`);
        return true;
      },
      stop: () => child.stdin.end(),
      // Its whole process tree (Windows) or process group (POSIX), for a daemon
      // that hangs past graceful shutdown.
      kill: () =>
        terminateDaemonChild(child, {
          platform,
          systemRoot: windowsSystemRoot(env),
          spawnFn: spawnProcess,
          isExiting: () => exiting,
        }),
    };
  };

export interface KillableDaemonProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export function terminateDaemonChild(
  child: KillableDaemonProcess,
  deps: {
    readonly platform?: NodeJS.Platform;
    readonly systemRoot?: string;
    readonly spawnFn?: typeof spawn;
    readonly processKill?: (pid: number, signal?: NodeJS.Signals) => void;
    readonly isExiting?: () => boolean;
  } = {},
): void {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawnFn ?? spawn;
  const processKill =
    deps.processKill ??
    ((pid: number, signal?: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const isExiting = deps.isExiting ?? (() => false);
  try {
    if (platform === "win32") {
      let fallbackSent = false;
      const fallbackKill = (): void => {
        if (isExiting() || fallbackSent) return;
        fallbackSent = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      };
      const invocation = windowsTreeTermination(child, deps.systemRoot);
      if (invocation) {
        const cleanup = spawnFn(invocation.command, invocation.args, {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        cleanup.unref?.();
        cleanup.once("error", fallbackKill);
        cleanup.once?.("close", (code: number | null) => {
          if (!isExiting() && code !== 0) fallbackKill();
        });
        return;
      }
      if (child.exitCode === null && child.signalCode === null) {
        fallbackKill();
      }
      return;
    }
    if (isSafeKillableChildPid(child.pid)) {
      processKill(-child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

// Runs the daemon's Windows platform helper, which applies an owner-only ACL
// to each directory and the files directly in it.
export const protectWithDaemon =
  (executable: string, timeoutMs = 60_000) =>
  (directories: readonly string[]): Promise<void> =>
    new Promise((resolve, reject) => {
      const child = spawn(executable, ["platform"], {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
        timeout: timeoutMs,
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2_000);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              stderr.trim() || `platform helper exited ${String(code)}`,
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          action: "protect-private-directories",
          paths: directories,
        }),
      );
    });
