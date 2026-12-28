import { spawn, type SpawnOptions } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

import { windowsTreeTermination } from "@linger/local-installation/process";

export interface BundledPiPrewarmHost {
  prewarm(reason: string): void;
}

export interface BundledPiPrewarmLogger {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
}

export interface BundledPiChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export type BundledPiSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => BundledPiChild;

export interface BundledPiPrewarmerOptions {
  readonly computerToolsDir: string | (() => string);
  readonly toolsNodePath?: string | (() => string | undefined);
  readonly log?: BundledPiPrewarmLogger;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly timeoutMs?: number;
  readonly stopWaitMs?: number;
  readonly isRegularFile?: (filePath: string) => boolean;
  readonly spawn?: BundledPiSpawn;
}

interface InFlightRun {
  readonly done: Promise<void>;
  abort(): void;
  forceFinishOnStopTimeout(): void;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_STOP_WAIT_MS = 2_500;
const POSIX_SIGKILL_DELAY_MS = 2_000;

export interface PiCompactionThresholds {
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
}

export const PI_MIN_COMPACTION_RESERVE_TOKENS = 6_144;
export const PI_MAX_COMPACTION_RESERVE_TOKENS = 16_384;
export const PI_MIN_COMPACTION_KEEP_RECENT_TOKENS = 1_024;
export const PI_MAX_COMPACTION_KEEP_RECENT_TOKENS = 20_000;
export const LOCAL_PI_SOFT_COMPACTION_MIN_WINDOW = 16 * 1024;
export const LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW = 64 * 1024;
export const LOCAL_PI_128K_WINDOW = 128 * 1024;
export const LOCAL_PI_32K_WINDOW = 32 * 1024;
export const LOCAL_PI_32K_SOFT_TRIGGER_TOKENS = 20 * 1024;
export const LOCAL_PI_64K_SOFT_TRIGGER_TOKENS = 24 * 1024;
export const LOCAL_PI_128K_SOFT_TRIGGER_TOKENS = 32 * 1024;
export const LOCAL_PI_SOFT_MAX_KEEP_RECENT_TOKENS = 6_144;
export const LOCAL_PI_HIGH_MAX_KEEP_RECENT_TOKENS = 8_192;

const EXTGW_MAGPIE_PREFIX = "extgw-magpie/";

const EXTGW_MAGPIE_LOCAL_BACKEND_PREFIXES = [
  "omlx/",
  "o-mlx/",
  "omlx-server/",
  "omlx-serve/",
  "mlx/",
  "mlx-lm/",
  "mlx-serve/",
  "ollama/",
  "lmstudio/",
  "lm-studio/",
  "local-llama/",
  "llama.cpp/",
  "llamacpp/",
] as const;

const LOCAL_PI_MODEL_PREFIXES = [
  "localmodels-lib-",
  "localmodels/",
  "localmodels-library/",
  "localmodels-llm/",
  "local-llama/",
  "llama.cpp/",
  "llamacpp/",
  "omlx/",
  "omlx-",
  "o-mlx/",
  "o-mlx-",
  "mlx/",
  "mlx-",
  "ollama/",
  "lmstudio/",
  "lm-studio/",
  "local:",
] as const;

/**
 * Reports whether modelId targets a Daemon-managed BYOK model, matching Go's
 * IsByokPiModel (exact "localmodels-byok", "localmodels-byok/*", legacy
 * "* /localmodels-byok", and provider-position "localmodels-byok-* /<model>"
 * without misclassifying local model names prefixed with "localmodels-byok-").
 */
export function isByokPiModelId(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === "localmodels-byok" ||
    lower.endsWith("/localmodels-byok") ||
    lower.startsWith("localmodels-byok/")
  ) {
    return true;
  }
  const slashIdx = lower.indexOf("/");
  if (slashIdx < 0) return false;
  const provider = lower.slice(0, slashIdx).trim();
  const rest = lower.slice(slashIdx + 1).trim();
  if (!rest) return false;
  if (provider.startsWith("localmodels-byok-")) {
    return true;
  }
  if (provider === "localmodels-library" || provider === "localmodels") {
    const innerSlash = rest.indexOf("/");
    if (innerSlash > 0) {
      const innerProvider = rest.slice(0, innerSlash).trim();
      const innerRest = rest.slice(innerSlash + 1).trim();
      if (
        innerRest !== "" &&
        (innerProvider === "localmodels-byok" ||
          innerProvider.startsWith("localmodels-byok-"))
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasLocalModelRemainder(value: string, prefix: string): boolean {
  if (!value.startsWith(prefix)) return false;
  const rest = value.slice(prefix.length).trim();
  if (!rest) return false;
  if (prefix.endsWith("-")) {
    const slashIdx = rest.indexOf("/");
    if (slashIdx >= 0) {
      return (
        rest.slice(0, slashIdx).trim() !== "" &&
        rest.slice(slashIdx + 1).trim() !== ""
      );
    }
  }
  return true;
}

/**
 * Reports whether modelId names a managed local inference model (llama.cpp,
 * oMLX, MLX, managed local library/agent alias, or a local backend wrapped
 * behind extgw-magpie/) matching Go's IsLocalPiCompactionModel. Cloud and BYOK
 * models (including localmodels/localmodels-byok and
 * localmodels-library/localmodels-byok) return false.
 */
export function isLocalPiModelId(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower || isByokPiModelId(lower)) return false;
  if (lower.startsWith(EXTGW_MAGPIE_PREFIX)) {
    const inner = lower.slice(EXTGW_MAGPIE_PREFIX.length);
    return EXTGW_MAGPIE_LOCAL_BACKEND_PREFIXES.some((prefix) =>
      hasLocalModelRemainder(inner, prefix),
    );
  }
  return LOCAL_PI_MODEL_PREFIXES.some((prefix) =>
    hasLocalModelRemainder(lower, prefix),
  );
}

/**
 * Computes Pi compaction thresholds matching Go's PiCompactionThresholdsForModel.
 * For local models above 16K context, ramps rolling compaction smoothly from
 * 20K at 32K -> 24K at 64K -> 28K at 96K -> 32K cap at >=128K to avoid KV
 * cache spikes and prefill cliffs on 24 GB unified memory, while leaving
 * <=16K and cloud/BYOK frontier model thresholds unchanged.
 */
export function computePiCompactionThresholds(
  contextWindow: number,
  options?: { readonly modelId?: string; readonly localModel?: boolean },
): PiCompactionThresholds {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { reserveTokens: 0, keepRecentTokens: 0 };
  }
  const windowTokens = Math.trunc(contextWindow);
  const isLocal =
    options?.localModel ??
    (options?.modelId ? isLocalPiModelId(options.modelId) : false);

  if (isLocal && windowTokens > LOCAL_PI_SOFT_COMPACTION_MIN_WINDOW) {
    let softTrigger: number;
    if (windowTokens <= LOCAL_PI_32K_WINDOW) {
      softTrigger = Math.min(
        LOCAL_PI_32K_SOFT_TRIGGER_TOKENS,
        Math.max(
          Math.trunc(windowTokens / 2),
          windowTokens - PI_MIN_COMPACTION_RESERVE_TOKENS,
        ),
      );
    } else if (windowTokens <= LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW) {
      const span = LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW - LOCAL_PI_32K_WINDOW;
      const triggerDelta =
        LOCAL_PI_64K_SOFT_TRIGGER_TOKENS - LOCAL_PI_32K_SOFT_TRIGGER_TOKENS;
      softTrigger =
        LOCAL_PI_32K_SOFT_TRIGGER_TOKENS +
        Math.trunc(
          ((windowTokens - LOCAL_PI_32K_WINDOW) * triggerDelta) / span,
        );
    } else if (windowTokens < LOCAL_PI_128K_WINDOW) {
      const span = LOCAL_PI_128K_WINDOW - LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW;
      const triggerDelta =
        LOCAL_PI_128K_SOFT_TRIGGER_TOKENS - LOCAL_PI_64K_SOFT_TRIGGER_TOKENS;
      softTrigger =
        LOCAL_PI_64K_SOFT_TRIGGER_TOKENS +
        Math.trunc(
          ((windowTokens - LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW) *
            triggerDelta) /
            span,
        );
    } else {
      softTrigger = LOCAL_PI_128K_SOFT_TRIGGER_TOKENS;
    }
    let reserveTokens = windowTokens - softTrigger;
    if (reserveTokens < PI_MIN_COMPACTION_RESERVE_TOKENS) {
      reserveTokens = Math.min(
        PI_MIN_COMPACTION_RESERVE_TOKENS,
        Math.trunc(windowTokens / 2),
      );
    }
    const headroom = Math.max(0, windowTokens - reserveTokens);
    const keepRecentTokens =
      windowTokens <= LOCAL_PI_SOFT_COMPACTION_MAX_WINDOW
        ? Math.min(
            Math.max(
              Math.trunc(windowTokens / 8),
              PI_MIN_COMPACTION_KEEP_RECENT_TOKENS,
            ),
            LOCAL_PI_SOFT_MAX_KEEP_RECENT_TOKENS,
            Math.trunc(headroom / 2),
          )
        : Math.min(
            Math.max(
              Math.trunc(headroom / 4),
              PI_MIN_COMPACTION_KEEP_RECENT_TOKENS,
            ),
            LOCAL_PI_HIGH_MAX_KEEP_RECENT_TOKENS,
            Math.trunc(headroom / 2),
          );
    return { reserveTokens, keepRecentTokens };
  }

  let reserveTokens = Math.min(
    Math.max(Math.trunc(windowTokens / 4), PI_MIN_COMPACTION_RESERVE_TOKENS),
    PI_MAX_COMPACTION_RESERVE_TOKENS,
  );
  const half = Math.trunc(windowTokens / 2);
  if (reserveTokens > half) {
    reserveTokens = half;
  }
  const headroom = Math.max(0, windowTokens - reserveTokens);
  const keepRecentTokens = Math.min(
    Math.max(
      Math.trunc(windowTokens / 8),
      PI_MIN_COMPACTION_KEEP_RECENT_TOKENS,
    ),
    PI_MAX_COMPACTION_KEEP_RECENT_TOKENS,
    Math.trunc(headroom / 2),
  );
  return { reserveTokens, keepRecentTokens };
}

// Electron, host-shell Node flags, and daemon-owned Pi warmup/runtime env vars
// must never leak from ambient host environments into the bundled Pi CLI or
// its bundled node executable.
const STRIPPED_ENV_KEYS = new Set([
  "electron_run_as_node",
  "node_path",
  "node_options",
  "linger_tools_node_path",
  "linger_pi_prefix_warmup",
  "linger_pi_omlx_warmup",
  "linger_pi_warmup_read_only",
  "linger_pi_ui_budget",
  "linger_pi_prefill_progress",
  "linger_pi_omlx_cache_off",
  "linger_pi_omlx_cache_store_off",
]);

const WINDOWS_ABS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_ABS_UNC_RE = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/u;

function isAbsoluteForPlatform(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    return (
      WINDOWS_ABS_DRIVE_RE.test(filePath) || WINDOWS_ABS_UNC_RE.test(filePath)
    );
  }
  return path.posix.isAbsolute(filePath);
}

function defaultIsRegularFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sanitizeChildEnv(
  source: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_KEYS.has(key.toLowerCase())) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function windowsSystemRoot(env: Readonly<NodeJS.ProcessEnv>): string {
  let windir: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const lower = key.toLowerCase();
    if (lower === "systemroot") return trimmed;
    if (lower === "windir" && windir === undefined) windir = trimmed;
  }
  return windir ?? "C:\\Windows";
}

/**
 * Runs the bundled Pi CLI (`pi.exe --version` on Windows, `pi --version` on
 * POSIX) at most once per app session when the user expresses intent to use
 * Local Model, BYOK, or Pi. Warms OS/AV scanning and V8 bytecode compile cache
 * in the background without ever touching Codex/Claude/Subscription paths.
 */
export class BundledPiPrewarmer implements BundledPiPrewarmHost {
  readonly #computerToolsDir: string | (() => string);
  readonly #toolsNodePath: string | (() => string | undefined) | undefined;
  readonly #log: BundledPiPrewarmLogger | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<NodeJS.ProcessEnv>;
  readonly #timeoutMs: number;
  readonly #stopWaitMs: number;
  readonly #isRegularFile: (filePath: string) => boolean;
  readonly #spawn: BundledPiSpawn;
  #stopped = false;
  #settled = false;
  #inFlight: InFlightRun | undefined;
  #stopPromise: Promise<void> | undefined;

  constructor(options: BundledPiPrewarmerOptions) {
    this.#computerToolsDir = options.computerToolsDir;
    this.#toolsNodePath = options.toolsNodePath;
    this.#log = options.log;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#stopWaitMs = options.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
    this.#isRegularFile = options.isRegularFile ?? defaultIsRegularFile;
    this.#spawn = options.spawn ?? spawn;
  }

  prewarm(reason: string): void {
    if (this.#stopped || this.#settled || this.#inFlight) return;

    let toolsDir: string;
    try {
      toolsDir =
        typeof this.#computerToolsDir === "function"
          ? this.#computerToolsDir()
          : this.#computerToolsDir;
    } catch {
      this.#settled = true;
      return;
    }
    if (!toolsDir) {
      this.#settled = true;
      return;
    }

    const platformPath = this.#platform === "win32" ? path.win32 : path.posix;
    const binaryName = this.#platform === "win32" ? "pi.exe" : "pi";
    const executable = platformPath.join(toolsDir, "bin", binaryName);

    let exists: boolean;
    try {
      exists = this.#isRegularFile(executable);
    } catch {
      exists = false;
    }
    if (!exists) {
      // Dev checkouts without bundled computer tools settle once rather than
      // re-probing the filesystem on every tab switch.
      this.#settled = true;
      return;
    }

    const startedAt = Date.now();
    const childEnv = sanitizeChildEnv(this.#env);
    let resolvedToolsNode: string | undefined;
    try {
      resolvedToolsNode =
        typeof this.#toolsNodePath === "function"
          ? this.#toolsNodePath()
          : this.#toolsNodePath;
    } catch {
      resolvedToolsNode = undefined;
    }
    const trimmedToolsNode = resolvedToolsNode?.trim();
    if (
      trimmedToolsNode &&
      isAbsoluteForPlatform(trimmedToolsNode, this.#platform)
    ) {
      childEnv.LINGER_TOOLS_NODE_PATH = trimmedToolsNode;
    }
    let child: BundledPiChild;
    try {
      child = this.#spawn(executable, ["--version"], {
        env: childEnv,
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      this.#settled = true;
      this.#warn("pi_prewarm.failed", {
        reason,
        elapsed_ms: elapsedSince(startedAt),
        timed_out: false,
        error: errorMessage(error),
      });
      return;
    }

    this.#info("pi_prewarm.started", {
      reason,
      platform: this.#platform,
    });

    let finished = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let childError: unknown;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
    };

    const terminate = (): void => {
      if (finished || terminating) return;
      terminating = true;
      if (this.#platform === "win32") {
        let directKillSent = false;
        const fallbackKill = (): void => {
          if (finished || directKillSent) return;
          directKillSent = true;
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        };
        if (child.pid !== undefined) {
          try {
            const termination = windowsTreeTermination(
              { pid: child.pid, exitCode: null, signalCode: null },
              windowsSystemRoot(this.#env),
            );
            if (termination) {
              const killer = this.#spawn(
                termination.command,
                termination.args,
                {
                  stdio: "ignore",
                  windowsHide: true,
                  shell: false,
                },
              );
              killer.once("error", fallbackKill);
              killer.once("close", (code) => {
                if (!finished && code !== 0) {
                  fallbackKill();
                }
              });
              return;
            }
          } catch {
            // Fall back to direct termination if taskkill cannot be spawned.
          }
        }
        fallbackKill();
        return;
      }

      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      escalationTimer = setTimeout(() => {
        escalationTimer = undefined;
        if (finished) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, POSIX_SIGKILL_DELAY_MS);
      escalationTimer.unref?.();
    };

    const run: InFlightRun = {
      done,
      abort: () => {
        if (finished) return;
        aborted = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        terminate();
      },
      forceFinishOnStopTimeout: () => {
        if (finished) return;
        try {
          if (this.#platform === "win32") {
            // Direct kill triggers linger-pi-launcher's Job Object teardown if
            // taskkill is still pending or failed to terminate the tree.
            child.kill();
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Already exited.
        }
        finish({});
      },
    };

    const finish = (outcome: {
      readonly code?: number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly error?: unknown;
    }): void => {
      if (finished) return;
      finished = true;
      clearTimers();
      this.#settled = true;
      if (this.#inFlight === run) {
        this.#inFlight = undefined;
      }
      const effectiveError = outcome.error ?? childError;
      const elapsedMs = elapsedSince(startedAt);
      if (aborted) {
        this.#info("pi_prewarm.aborted", {
          reason,
          elapsed_ms: elapsedMs,
        });
      } else if (
        !timedOut &&
        effectiveError === undefined &&
        outcome.code === 0 &&
        (outcome.signal === null || outcome.signal === undefined)
      ) {
        this.#info("pi_prewarm.completed", {
          reason,
          elapsed_ms: elapsedMs,
        });
      } else {
        this.#warn("pi_prewarm.failed", {
          reason,
          elapsed_ms: elapsedMs,
          timed_out: timedOut,
          ...(outcome.code !== null && outcome.code !== undefined
            ? { code: outcome.code }
            : {}),
          ...(outcome.signal !== null && outcome.signal !== undefined
            ? { signal: outcome.signal }
            : {}),
          ...(effectiveError !== undefined
            ? { error: errorMessage(effectiveError) }
            : {}),
        });
      }
      resolveDone();
    };

    this.#inFlight = run;

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      if (finished || aborted) return;
      timedOut = true;
      terminate();
    }, this.#timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (error) => {
      if (finished) return;
      if (child.pid === undefined) {
        finish({ error });
        return;
      }
      // Keep the run in-flight until "close" (or stop timeout) so POSIX
      // SIGKILL escalation and stop() teardown remain intact for a live PID.
      childError ??= error;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      terminate();
    });
    child.once("close", (code, signal) => {
      finish({ code, signal });
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#stopPromise) {
      await this.#stopPromise;
      return;
    }
    const inFlight = this.#inFlight;
    if (!inFlight) return;

    const stopTask = (async () => {
      inFlight.abort();
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const waitLimit = new Promise<"timeout">((resolve) => {
        waitTimer = setTimeout(() => resolve("timeout"), this.#stopWaitMs);
        waitTimer.unref?.();
      });
      try {
        const outcome = await Promise.race([
          inFlight.done.then(() => "exited" as const),
          waitLimit,
        ]);
        if (outcome === "timeout") {
          inFlight.forceFinishOnStopTimeout();
        }
      } finally {
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
        }
      }
    })();

    this.#stopPromise = stopTask;
    try {
      await stopTask;
    } finally {
      if (this.#stopPromise === stopTask) {
        this.#stopPromise = undefined;
      }
    }
  }

  #info(event: string, fields: Record<string, unknown>): void {
    try {
      this.#log?.info(event, fields);
    } catch {
      // Prewarm logging must never throw.
    }
  }

  #warn(event: string, fields: Record<string, unknown>): void {
    try {
      this.#log?.warn(event, fields);
    } catch {
      // Prewarm logging must never throw.
    }
  }
}
