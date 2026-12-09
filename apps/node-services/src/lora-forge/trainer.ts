import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { errorMessage, isWindowsReservedName } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type {
  AdapterDatasetProvenance,
  LoraAdapterRegistry,
  LoraAdapterVersion,
} from "./adapter-registry.js";
import type { IdleGateEvaluation, IdleGateMonitor } from "./idle-gate.js";
import {
  assertSafeLocalForgePath,
  hasAsciiControlChars,
  sanitizeForgeErrorMessage,
  validateForgeIdentifier,
  validateLocalForgePath,
  type DatasetFormat,
  type LoraBackendKind,
} from "./types.js";

export interface LoraTrainingHyperparameters {
  readonly maxSteps: number;
  readonly batchSize: number;
  readonly learningRate: number;
  /** Apple Silicon MLX lora layers (default 16). */
  readonly loraLayers?: number;
  /** Enable MLX gradient checkpointing to cut unified memory peak (default true). */
  readonly gradCheckpoint?: boolean;
  /** NVIDIA Unsloth/PEFT LoRA rank (default 16). */
  readonly loraRank?: number;
  /** NVIDIA Unsloth/PEFT LoRA alpha (default 32). */
  readonly loraAlpha?: number;
  readonly reportInterval?: number;
  readonly saveEvery?: number;
}

export interface LoraTrainingJobConfig {
  readonly jobId?: string;
  readonly adapterName: string;
  readonly backend: LoraBackendKind;
  readonly pythonExecutable?: string;
  readonly baseModelId: string;
  readonly baseModelPath: string;
  readonly datasetDir: string;
  readonly outputAdapterDir: string;
  readonly allowedRootDir?: string;
  /** Optional read-only allowed root for `baseModelPath` (e.g. downloaded oMLX models dir). */
  readonly baseModelAllowedRootDir?: string;
  readonly datasetFormat: DatasetFormat;
  readonly datasetProvenance: AdapterDatasetProvenance;
  readonly hyperparameters?: Partial<LoraTrainingHyperparameters>;
  readonly resumeAdapterFile?: string;
}

export interface ValidatedCommandSpec {
  readonly backend: LoraBackendKind;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface TrainingProgressSnapshot {
  readonly step: number;
  readonly totalSteps: number;
  readonly progressPercent: number;
  readonly loss: number;
  readonly valLoss?: number;
  readonly learningRate?: number;
  readonly tokensPerSec?: number;
  readonly etaSeconds?: number;
  readonly rawLine: string;
}

export interface ProcessRunCallbacks {
  readonly onStdoutLine: (line: string) => void;
  readonly onStderrLine: (line: string) => void;
}

export interface ProcessRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface LocalProcessRunner {
  run(
    spec: ValidatedCommandSpec,
    callbacks: ProcessRunCallbacks,
    signal: AbortSignal,
  ): Promise<ProcessRunResult>;
}

export interface NodeProcessRunnerOptions {
  /** Maximum buffered characters per stdout/stderr line (default 16 KiB). */
  readonly maxLineBytes?: number;
  /** Maximum total stdout+stderr bytes processed per run (default 16 MiB). */
  readonly maxOutputBytes?: number;
  /** Hard execution timeout in ms (default 4 hours). */
  readonly maxDurationMs?: number;
  /** Grace period in ms after SIGTERM before escalating to SIGKILL (default 5s). */
  readonly killGraceMs?: number;
  /** Optional parent environment override for deterministic testing. */
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export type TrainingJobStatus =
  | "completed"
  | "blocked_by_idle_gate"
  | "paused_by_idle_gate"
  | "cancelled"
  | "failed";

export interface LoraTrainingJobResult {
  readonly jobId: string;
  readonly status: TrainingJobStatus;
  readonly backend: LoraBackendKind;
  readonly commandSpec?: ValidatedCommandSpec;
  readonly preflightGate: IdleGateEvaluation;
  readonly tripGate?: IdleGateEvaluation;
  readonly lastProgress?: TrainingProgressSnapshot;
  readonly registeredAdapter?: LoraAdapterVersion;
  readonly errorMessage?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface LoraTrainerOptions {
  readonly idleGateMonitor: IdleGateMonitor;
  readonly adapterRegistry: LoraAdapterRegistry;
  readonly processRunner?: LocalProcessRunner;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
  /** Maximum concurrent local LoRA training processes (default 1 for 24GB unified memory safety). */
  readonly maxConcurrentJobs?: number;
}

export class LoraTrainerBusyError extends Error {
  constructor(message = "A local LoRA training job is already in progress") {
    super(message);
    this.name = "LoraTrainerBusyError";
  }
}

const DEFAULT_HYPERPARAMETERS: Required<LoraTrainingHyperparameters> = {
  maxSteps: 200,
  batchSize: 2,
  learningRate: 1e-5,
  loraLayers: 16,
  gradCheckpoint: true,
  loraRank: 16,
  loraAlpha: 32,
  reportInterval: 10,
  saveEvery: 50,
};

const DEFAULT_MAX_LINE_BYTES = 16 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DURATION_MS = 4 * 60 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const MAX_PROGRESS_LINE_CHARS = 4_096;

const PYTHON_BASENAME_PATTERN = /^python(?:3(?:\.\d{1,2})?)?(?:\.exe)?$/iu;
const SHELL_META_PATTERN = /[\s;&|`$<>'"*?[\]{}()!~]/u;

// Strict non-secret OS and ML runtime environment allowlist. Host secrets,
// API keys, tokens, proxy credentials, and dynamic-loader hooks (LD_PRELOAD,
// DYLD_INSERT_LIBRARIES, PYTHONPATH, PYTHONSTARTUP, NODE_OPTIONS) are excluded.
const ALLOWED_CHILD_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "CONDA_DEFAULT_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "LOCALAPPDATA",
  "CUDA_VISIBLE_DEVICES",
  "PYTORCH_ENABLE_MPS_FALLBACK",
  "METAL_DEVICE_WRAPPER_TYPE",
  "MLX_USE_DEFAULT_MEMORY_LIMIT",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
];

/**
 * Builds a minimal, secret-free child environment by copying only allowlisted
 * non-secret runtime variables from `parentEnv` and overlaying `specEnv`.
 */
export function buildSanitizedChildEnv(
  specEnv: Readonly<Record<string, string>>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const sanitized = Object.create(null) as Record<string, string>;
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const value = parentEnv[key];
    if (typeof value === "string" && !value.includes("\0")) {
      sanitized[key] = value;
    }
  }
  for (const [key, value] of Object.entries(specEnv)) {
    if (typeof value === "string" && !value.includes("\0")) {
      sanitized[key] = value;
    }
  }
  return { ...sanitized };
}

function validatePositiveInt(
  value: number,
  label: string,
  min: number,
  max: number,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `${label} must be an integer between ${String(min)} and ${String(max)}, got ${String(value)}`,
    );
  }
  return value;
}

function validateLearningRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(
      `learningRate must be a finite number in (0, 1), got ${String(value)}`,
    );
  }
  return value;
}

function validatePythonExecutable(raw: string | undefined): string {
  const executable = raw?.trim() || "python3";
  if (
    executable.length > 512 ||
    hasAsciiControlChars(executable) ||
    executable.startsWith("-") ||
    SHELL_META_PATTERN.test(executable)
  ) {
    throw new Error(`Invalid python executable "${executable}"`);
  }
  if (executable.startsWith("\\\\") || executable.startsWith("//")) {
    throw new Error(`Invalid python executable "${executable}"`);
  }
  const hasSeparator = executable.includes("/") || executable.includes("\\");
  if (hasSeparator) {
    const segments = executable.split(/[/\\]+/u);
    if (
      segments.includes("..") ||
      segments.some(
        (segment) => segment !== "" && isWindowsReservedName(segment),
      )
    ) {
      throw new Error(`Invalid python executable "${executable}"`);
    }
    const isAbsoluteWin = /^[a-zA-Z]:[/\\]/u.test(executable);
    if (!path.isAbsolute(executable) && !isAbsoluteWin) {
      throw new Error(
        `Python executable path must be absolute or a bare python binary name, got "${executable}"`,
      );
    }
  }
  const baseName = path.basename(executable.replaceAll("\\", "/"));
  if (!PYTHON_BASENAME_PATTERN.test(baseName)) {
    throw new Error(
      `Executable "${baseName}" is not a permitted Python interpreter binary`,
    );
  }
  return executable;
}

/**
 * Generates an exact, shell-free validated command specification for either
 * Apple Silicon MLX (`mlx_lm.lora`) or NVIDIA Unsloth/PEFT local LoRA runs.
 */
export function buildTrainingCommandSpec(
  config: LoraTrainingJobConfig,
): ValidatedCommandSpec {
  if (config.backend !== "mlx" && config.backend !== "unsloth_peft") {
    throw new Error(`Unsupported LoRA backend "${String(config.backend)}"`);
  }
  if (config.datasetFormat !== "sft" && config.datasetFormat !== "dpo") {
    throw new Error(
      `Unsupported LoRA dataset format "${String(config.datasetFormat)}"`,
    );
  }
  validateForgeIdentifier(config.baseModelId, "baseModelId", {
    maxLength: 200,
    allowColon: true,
    allowSlash: true,
  });
  validateForgeIdentifier(config.adapterName, "adapterName", {
    maxLength: 120,
    allowSpaces: true,
    allowColon: true,
  });
  if (config.jobId !== undefined && config.jobId.trim().length > 0) {
    validateForgeIdentifier(config.jobId, "jobId", { maxLength: 128 });
  }

  const executable = validatePythonExecutable(config.pythonExecutable);
  const baseModelPath = validateLocalForgePath(
    config.baseModelPath,
    "baseModelPath",
    config.baseModelAllowedRootDir ?? config.allowedRootDir,
  );
  const datasetDir = validateLocalForgePath(
    config.datasetDir,
    "datasetDir",
    config.allowedRootDir,
  );
  const outputAdapterDir = validateLocalForgePath(
    config.outputAdapterDir,
    "outputAdapterDir",
    config.allowedRootDir,
  );
  const resumeAdapterFile = config.resumeAdapterFile
    ? validateLocalForgePath(
        config.resumeAdapterFile,
        "resumeAdapterFile",
        config.allowedRootDir,
      )
    : undefined;

  const merged: Required<LoraTrainingHyperparameters> = {
    ...DEFAULT_HYPERPARAMETERS,
    ...config.hyperparameters,
  };
  const maxSteps = validatePositiveInt(merged.maxSteps, "maxSteps", 1, 50_000);
  const batchSize = validatePositiveInt(merged.batchSize, "batchSize", 1, 64);
  const learningRate = validateLearningRate(merged.learningRate);
  const reportInterval = validatePositiveInt(
    merged.reportInterval,
    "reportInterval",
    1,
    1_000,
  );
  const saveEvery = validatePositiveInt(
    merged.saveEvery,
    "saveEvery",
    1,
    10_000,
  );

  if (config.backend === "mlx") {
    const loraLayers = validatePositiveInt(
      merged.loraLayers,
      "loraLayers",
      1,
      128,
    );
    const args: string[] = [
      "-m",
      "mlx_lm.lora",
      "--model",
      baseModelPath,
      "--train",
      "--data",
      datasetDir,
      "--adapter-path",
      outputAdapterDir,
      "--fine-tune-type",
      "lora",
      "--iters",
      String(maxSteps),
      "--batch-size",
      String(batchSize),
      "--learning-rate",
      String(learningRate),
      "--num-layers",
      String(loraLayers),
      "--steps-per-report",
      String(reportInterval),
      "--save-every",
      String(saveEvery),
    ];
    if (merged.gradCheckpoint) {
      args.push("--grad-checkpoint");
    }
    if (resumeAdapterFile) {
      args.push("--resume-adapter-file", resumeAdapterFile);
    }
    return {
      backend: "mlx",
      executable,
      args,
      cwd: outputAdapterDir,
      env: {
        PYTHONUNBUFFERED: "1",
        PYTHONNOUSERSITE: "1",
        HF_HUB_OFFLINE: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        TRANSFORMERS_OFFLINE: "1",
        DO_NOT_TRACK: "1",
      },
    };
  }

  const loraRank = validatePositiveInt(merged.loraRank, "loraRank", 4, 128);
  const loraAlpha = validatePositiveInt(merged.loraAlpha, "loraAlpha", 4, 256);
  const args: string[] = [
    "-m",
    "unsloth_peft_runner",
    "--model",
    baseModelPath,
    "--dataset-dir",
    datasetDir,
    "--output-dir",
    outputAdapterDir,
    "--mode",
    config.datasetFormat,
    "--max-steps",
    String(maxSteps),
    "--batch-size",
    String(batchSize),
    "--learning-rate",
    String(learningRate),
    "--lora-rank",
    String(loraRank),
    "--lora-alpha",
    String(loraAlpha),
    "--logging-steps",
    String(reportInterval),
    "--save-steps",
    String(saveEvery),
    "--local-files-only",
  ];
  if (resumeAdapterFile) {
    args.push("--resume-from-checkpoint", resumeAdapterFile);
  }
  return {
    backend: "unsloth_peft",
    executable,
    args,
    cwd: outputAdapterDir,
    env: {
      PYTHONUNBUFFERED: "1",
      PYTHONNOUSERSITE: "1",
      HF_HUB_OFFLINE: "1",
      HF_HUB_DISABLE_TELEMETRY: "1",
      TRANSFORMERS_OFFLINE: "1",
      TOKENIZERS_PARALLELISM: "false",
      DO_NOT_TRACK: "1",
    },
  };
}

const MLX_TRAIN_LINE =
  /^Iter\s+(\d{1,9}):\s+Train loss\s+([0-9.eE+-]{1,32})(?:,\s+Learning Rate\s+([0-9.eE+-]{1,32}))?(?:,\s+It\/sec\s+([0-9.eE+-]{1,32}))?(?:,\s+Tokens\/sec\s+([0-9.eE+-]{1,32}))?/u;
const MLX_VAL_LINE = /^Iter\s+(\d{1,9}):\s+Val loss\s+([0-9.eE+-]{1,32})/u;
const PEFT_STEP_PATTERN = /\bStep\s+(\d{1,9})\/(\d{1,9})\b/iu;
const PEFT_LOSS_PATTERN = /\bloss\s*[=:]\s*([0-9.eE+-]{1,32})\b/iu;
const PEFT_ETA_PATTERN = /\beta\s*[=:]\s*(\d{1,9})s\b/iu;

function toProgressPercent(step: number, totalSteps: number): number {
  if (
    !Number.isFinite(step) ||
    !Number.isFinite(totalSteps) ||
    totalSteps <= 0
  ) {
    return 0;
  }
  return Math.min(
    100,
    Math.max(0, Number(((step / totalSteps) * 100).toFixed(1))),
  );
}

/**
 * Parses structured training progress (step, loss, valLoss, tokens/sec, ETA)
 * from MLX or Unsloth/PEFT stdout lines.
 */
export function parseTrainingProgressLine(
  line: string,
  backend: LoraBackendKind,
  totalSteps: number,
  previous?: TrainingProgressSnapshot,
): TrainingProgressSnapshot | null {
  const trimmed = line.slice(0, MAX_PROGRESS_LINE_CHARS).trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const step =
          typeof record.step === "number" &&
          Number.isFinite(record.step) &&
          record.step >= 0
            ? Math.trunc(record.step)
            : undefined;
        const loss =
          typeof record.loss === "number" && Number.isFinite(record.loss)
            ? record.loss
            : undefined;
        if (step !== undefined && loss !== undefined) {
          const stepsGoal =
            typeof record.total_steps === "number" &&
            Number.isFinite(record.total_steps) &&
            record.total_steps > 0
              ? Math.trunc(record.total_steps)
              : totalSteps;
          const valLoss =
            typeof record.val_loss === "number" &&
            Number.isFinite(record.val_loss)
              ? record.val_loss
              : previous?.valLoss;
          const etaSeconds =
            typeof record.eta_seconds === "number" &&
            Number.isFinite(record.eta_seconds)
              ? Math.max(0, Math.round(record.eta_seconds))
              : undefined;
          const tokensPerSec =
            typeof record.tokens_per_sec === "number" &&
            Number.isFinite(record.tokens_per_sec) &&
            record.tokens_per_sec >= 0
              ? record.tokens_per_sec
              : undefined;
          const learningRate =
            typeof record.learning_rate === "number" &&
            Number.isFinite(record.learning_rate) &&
            record.learning_rate > 0
              ? record.learning_rate
              : undefined;
          return {
            step,
            totalSteps: stepsGoal,
            progressPercent: toProgressPercent(step, stepsGoal),
            loss,
            ...(valLoss !== undefined ? { valLoss } : {}),
            ...(learningRate !== undefined ? { learningRate } : {}),
            ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
            ...(etaSeconds !== undefined ? { etaSeconds } : {}),
            rawLine: trimmed,
          };
        }
      }
    } catch {
      // Fall through to text parsers.
    }
  }

  if (backend === "mlx") {
    const trainMatch = MLX_TRAIN_LINE.exec(trimmed);
    if (trainMatch?.[1] && trainMatch[2]) {
      const step = Number.parseInt(trainMatch[1], 10);
      const loss = Number.parseFloat(trainMatch[2]);
      if (!Number.isFinite(step) || !Number.isFinite(loss)) {
        return null;
      }
      const learningRate = trainMatch[3]
        ? Number.parseFloat(trainMatch[3])
        : undefined;
      const itPerSec = trainMatch[4]
        ? Number.parseFloat(trainMatch[4])
        : undefined;
      const tokensPerSec = trainMatch[5]
        ? Number.parseFloat(trainMatch[5])
        : undefined;
      const etaSeconds =
        itPerSec !== undefined &&
        Number.isFinite(itPerSec) &&
        itPerSec > 0 &&
        step < totalSteps
          ? Math.max(0, Math.round((totalSteps - step) / itPerSec))
          : step >= totalSteps
            ? 0
            : undefined;
      return {
        step,
        totalSteps,
        progressPercent: toProgressPercent(step, totalSteps),
        loss,
        ...(previous?.valLoss !== undefined
          ? { valLoss: previous.valLoss }
          : {}),
        ...(learningRate !== undefined && Number.isFinite(learningRate)
          ? { learningRate }
          : {}),
        ...(tokensPerSec !== undefined && Number.isFinite(tokensPerSec)
          ? { tokensPerSec }
          : {}),
        ...(etaSeconds !== undefined ? { etaSeconds } : {}),
        rawLine: trimmed,
      };
    }

    const valMatch = MLX_VAL_LINE.exec(trimmed);
    if (valMatch?.[1] && valMatch[2]) {
      const step = Number.parseInt(valMatch[1], 10);
      const valLoss = Number.parseFloat(valMatch[2]);
      if (!Number.isFinite(step) || !Number.isFinite(valLoss)) {
        return null;
      }
      return {
        step,
        totalSteps,
        progressPercent: toProgressPercent(step, totalSteps),
        loss: previous?.loss ?? valLoss,
        valLoss,
        ...(previous?.tokensPerSec !== undefined
          ? { tokensPerSec: previous.tokensPerSec }
          : {}),
        ...(previous?.etaSeconds !== undefined
          ? { etaSeconds: previous.etaSeconds }
          : {}),
        rawLine: trimmed,
      };
    }
  }

  const stepMatch = PEFT_STEP_PATTERN.exec(trimmed);
  const lossMatch = stepMatch ? PEFT_LOSS_PATTERN.exec(trimmed) : null;
  if (stepMatch?.[1] && stepMatch[2] && lossMatch?.[1]) {
    const step = Number.parseInt(stepMatch[1], 10);
    const parsedTotal = Number.parseInt(stepMatch[2], 10);
    const loss = Number.parseFloat(lossMatch[1]);
    if (!Number.isFinite(step) || !Number.isFinite(loss)) {
      return null;
    }
    const etaMatch = PEFT_ETA_PATTERN.exec(trimmed);
    const etaSeconds = etaMatch?.[1]
      ? Number.parseInt(etaMatch[1], 10)
      : undefined;
    const effectiveTotal = parsedTotal > 0 ? parsedTotal : totalSteps;
    return {
      step,
      totalSteps: effectiveTotal,
      progressPercent: toProgressPercent(step, effectiveTotal),
      loss,
      ...(previous?.valLoss !== undefined ? { valLoss: previous.valLoss } : {}),
      ...(etaSeconds !== undefined && Number.isFinite(etaSeconds)
        ? { etaSeconds }
        : {}),
      rawLine: trimmed,
    };
  }

  return null;
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Default OS child-process runner executing validated specs with `shell: false`,
 * an allowlisted secret-free environment, bounded stdout/stderr buffers,
 * execution timeout, and SIGTERM -> SIGKILL escalation.
 */
export function createNodeProcessRunner(
  options: NodeProcessRunnerOptions = {},
): LocalProcessRunner {
  const maxLineBytes = clampFiniteInt(
    options.maxLineBytes,
    DEFAULT_MAX_LINE_BYTES,
    256,
    1024 * 1024,
  );
  const maxOutputBytes = clampFiniteInt(
    options.maxOutputBytes,
    DEFAULT_MAX_OUTPUT_BYTES,
    1024,
    128 * 1024 * 1024,
  );
  const maxDurationMs = clampFiniteInt(
    options.maxDurationMs,
    DEFAULT_MAX_DURATION_MS,
    100,
    24 * 60 * 60 * 1000,
  );
  const killGraceMs = clampFiniteInt(
    options.killGraceMs,
    DEFAULT_KILL_GRACE_MS,
    50,
    60_000,
  );

  return {
    run(spec, callbacks, signal): Promise<ProcessRunResult> {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          resolve({ exitCode: null, signal: "SIGTERM" });
          return;
        }

        const childEnv = buildSanitizedChildEnv(
          spec.env,
          options.baseEnv ?? process.env,
        );
        const useProcessGroup = process.platform !== "win32";
        const child = spawn(spec.executable, [...spec.args], {
          cwd: spec.cwd,
          env: childEnv,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          detached: useProcessGroup,
          windowsHide: true,
        });

        let settled = false;
        let terminating = false;
        let timedOut = false;
        let totalOutputBytes = 0;
        let stdoutBuffer = "";
        let stderrBuffer = "";
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = (): void => {
          signal.removeEventListener("abort", onAbort);
          clearTimeout(durationTimer);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
        };

        const sendSignal = (sig: NodeJS.Signals): void => {
          if (
            useProcessGroup &&
            typeof child.pid === "number" &&
            child.pid > 0
          ) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {
              // Fall back to signaling the direct child if group lookup fails.
            }
          }
          try {
            child.kill(sig);
          } catch {
            // Child may already have exited.
          }
        };

        const terminateChild = (): void => {
          if (terminating || settled) return;
          terminating = true;
          sendSignal("SIGTERM");
          // Keep killTimer ref'd while termination is active so Node cannot
          // exit before SIGKILL escalation runs and leave an orphan GPU job.
          killTimer = setTimeout(() => {
            if (settled) return;
            sendSignal("SIGKILL");
            child.stdout.destroy();
            child.stderr.destroy();
          }, killGraceMs);
        };

        const durationTimer = setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, maxDurationMs);
        durationTimer.unref?.();

        const flushLines = (
          chunk: Buffer,
          buffer: string,
          emit: (line: string) => void,
        ): string => {
          if (totalOutputBytes >= maxOutputBytes) {
            // Keep draining stream without retaining unbounded memory.
            return "";
          }
          const remaining = maxOutputBytes - totalOutputBytes;
          const boundedChunk =
            chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          totalOutputBytes += boundedChunk.byteLength;

          const combined = buffer + boundedChunk.toString("utf8");
          const parts = combined.split(/\r?\n/u);
          let trailing = parts.pop() ?? "";
          for (const line of parts) {
            emit(
              line.length > maxLineBytes ? line.slice(0, maxLineBytes) : line,
            );
          }
          if (trailing.length > maxLineBytes) {
            trailing = trailing.slice(0, maxLineBytes);
          }
          return trailing;
        };

        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBuffer = flushLines(
            chunk,
            stdoutBuffer,
            callbacks.onStdoutLine,
          );
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderrBuffer = flushLines(
            chunk,
            stderrBuffer,
            callbacks.onStderrLine,
          );
        });

        const onAbort = (): void => {
          terminateChild();
        };
        signal.addEventListener("abort", onAbort, { once: true });

        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });

        child.on("close", (exitCode, termSignal) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (stdoutBuffer.length > 0) callbacks.onStdoutLine(stdoutBuffer);
          if (stderrBuffer.length > 0) callbacks.onStderrLine(stderrBuffer);
          if (timedOut) {
            reject(
              new Error(
                `Local LoRA training process timed out after ${String(maxDurationMs)}ms`,
              ),
            );
            return;
          }
          resolve({ exitCode, signal: termSignal });
        });
      });
    },
  };
}

/**
 * Runs idle-gated local LoRA fine-tuning jobs on Apple Silicon MLX or NVIDIA
 * Unsloth/PEFT, cleanly pausing if host conditions trip and registering
 * completed weights into the hot-swappable adapter registry.
 */
export class LoraTrainer {
  readonly #idleGateMonitor: IdleGateMonitor;
  readonly #adapterRegistry: LoraAdapterRegistry;
  readonly #processRunner: LocalProcessRunner;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #maxConcurrentJobs: number;
  #activeJobs = 0;
  #stopping = false;
  readonly #activeRuns = new Set<{
    readonly controller: AbortController;
    readonly done: Promise<void>;
    readonly markShutdown: () => void;
  }>();

  constructor(options: LoraTrainerOptions) {
    this.#idleGateMonitor = options.idleGateMonitor;
    this.#adapterRegistry = options.adapterRegistry;
    this.#processRunner = options.processRunner ?? createNodeProcessRunner();
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "lora-forge",
        component: "trainer",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#maxConcurrentJobs = clampFiniteInt(
      options.maxConcurrentJobs,
      1,
      1,
      4,
    );
  }

  /** Returns the count of currently executing training jobs. */
  getActiveJobCount(): number {
    return this.#activeJobs;
  }

  /**
   * Aborts all active training jobs and waits up to `timeoutMs` for their
   * child processes to terminate (or be SIGKILL'd).
   */
  async stop(timeoutMs = DEFAULT_KILL_GRACE_MS + 5_000): Promise<void> {
    this.#stopping = true;
    const runs = [...this.#activeRuns];
    for (const run of runs) {
      run.markShutdown();
      if (!run.controller.signal.aborted) {
        run.controller.abort(new Error("Local LoRA trainer is shutting down"));
      }
    }
    if (runs.length === 0) return;
    const drain = Promise.allSettled(runs.map((run) => run.done)).then(
      () => undefined,
    );
    const boundedMs = Math.max(0, Math.trunc(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        drain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundedMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async runTrainingJob(
    config: LoraTrainingJobConfig,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: TrainingProgressSnapshot) => void;
    },
  ): Promise<LoraTrainingJobResult> {
    // Validate paths and command specification synchronously before reserving a slot.
    const commandSpec = buildTrainingCommandSpec(config);

    if (this.#activeJobs >= this.#maxConcurrentJobs) {
      throw new LoraTrainerBusyError();
    }
    this.#activeJobs += 1;
    const runController = new AbortController();
    let shutdownCancelled = false;
    let resolveRunDone!: () => void;
    const runDone = new Promise<void>((resolve) => {
      resolveRunDone = resolve;
    });
    const activeRun = {
      controller: runController,
      done: runDone,
      markShutdown: () => {
        shutdownCancelled = true;
      },
    };
    this.#activeRuns.add(activeRun);
    if (this.#stopping) {
      shutdownCancelled = true;
      runController.abort(new Error("Local LoRA trainer is shutting down"));
    }

    try {
      const jobId =
        config.jobId?.trim() || `job_${this.#createId().slice(0, 12)}`;
      const startedAt = this.#now().toISOString();
      const totalSteps =
        config.hyperparameters?.maxSteps ?? DEFAULT_HYPERPARAMETERS.maxSteps;

      // Enforce live symlink confinement before creating directories or launching processes.
      const safeBaseModelPath = await assertSafeLocalForgePath(
        config.baseModelPath,
        "baseModelPath",
        config.baseModelAllowedRootDir ?? config.allowedRootDir,
      );
      await assertSafeLocalForgePath(
        config.datasetDir,
        "datasetDir",
        config.allowedRootDir,
      );
      await assertSafeLocalForgePath(
        config.outputAdapterDir,
        "outputAdapterDir",
        config.allowedRootDir,
      );
      if (config.resumeAdapterFile) {
        await assertSafeLocalForgePath(
          config.resumeAdapterFile,
          "resumeAdapterFile",
          config.allowedRootDir,
        );
      }

      const preflightGate = await this.#idleGateMonitor.checkNow();
      if (!preflightGate.permitted) {
        this.#logger.log("info", "lora_forge.training_blocked_by_idle_gate", {
          job_id: jobId,
          blocking_reasons: preflightGate.blockingReasons,
        });
        return {
          jobId,
          status: "blocked_by_idle_gate",
          backend: config.backend,
          commandSpec,
          preflightGate,
          finishedAt: this.#now().toISOString(),
          startedAt,
        };
      }

      let tripGate: IdleGateEvaluation | undefined;
      let userCancelled = false;

      const onExternalAbort = (): void => {
        userCancelled = true;
        runController.abort(
          options?.signal?.reason ??
            new Error("Training job cancelled by caller"),
        );
      };
      if (options?.signal) {
        if (options.signal.aborted) {
          onExternalAbort();
        } else {
          options.signal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }
      }

      if (shutdownCancelled || userCancelled || runController.signal.aborted) {
        options?.signal?.removeEventListener("abort", onExternalAbort);
        return {
          jobId,
          status: "cancelled",
          backend: config.backend,
          commandSpec,
          preflightGate,
          startedAt,
          finishedAt: this.#now().toISOString(),
        };
      }

      await fs.mkdir(commandSpec.cwd, { recursive: true, mode: 0o700 });

      const stopWatching = this.#idleGateMonitor.watch(
        runController,
        (evaluation) => {
          tripGate = evaluation;
        },
      );

      let lastProgress: TrainingProgressSnapshot | undefined;
      const handleLine = (line: string): void => {
        const parsed = parseTrainingProgressLine(
          line,
          config.backend,
          totalSteps,
          lastProgress,
        );
        if (parsed) {
          lastProgress = parsed;
          options?.onProgress?.(parsed);
        }
      };

      this.#logger.log("info", "lora_forge.training_started", {
        job_id: jobId,
        backend: config.backend,
        base_model_id: config.baseModelId,
        total_steps: totalSteps,
      });

      try {
        const result = await this.#processRunner.run(
          commandSpec,
          {
            onStdoutLine: handleLine,
            onStderrLine: handleLine,
          },
          runController.signal,
        );

        if (tripGate) {
          this.#logger.log("warn", "lora_forge.training_paused_by_idle_gate", {
            job_id: jobId,
            step: lastProgress?.step ?? 0,
            blocking_reasons: tripGate.blockingReasons,
          });
          return {
            jobId,
            status: "paused_by_idle_gate",
            backend: config.backend,
            commandSpec,
            preflightGate,
            tripGate,
            ...(lastProgress ? { lastProgress } : {}),
            startedAt,
            finishedAt: this.#now().toISOString(),
          };
        }

        if (userCancelled || shutdownCancelled || options?.signal?.aborted) {
          return {
            jobId,
            status: "cancelled",
            backend: config.backend,
            commandSpec,
            preflightGate,
            ...(lastProgress ? { lastProgress } : {}),
            startedAt,
            finishedAt: this.#now().toISOString(),
          };
        }

        if (result.exitCode !== 0) {
          const message = `Local LoRA trainer exited with code ${String(result.exitCode ?? "null")}`;
          this.#logger.log("error", "lora_forge.training_failed", {
            job_id: jobId,
            exit_code: result.exitCode,
            signal: result.signal,
          });
          return {
            jobId,
            status: "failed",
            backend: config.backend,
            commandSpec,
            preflightGate,
            ...(lastProgress ? { lastProgress } : {}),
            errorMessage: message,
            startedAt,
            finishedAt: this.#now().toISOString(),
          };
        }

        const registeredAdapter = await this.#adapterRegistry.registerAdapter({
          name: config.adapterName,
          backend: config.backend,
          baseModelId: config.baseModelId,
          baseModelPath: safeBaseModelPath,
          weightsPath: commandSpec.cwd,
          adapterPath: commandSpec.cwd,
          datasetProvenance: config.datasetProvenance,
          finalTrainLoss: lastProgress?.loss ?? 0,
          ...(lastProgress?.valLoss !== undefined
            ? { finalEvalLoss: lastProgress.valLoss }
            : {}),
          totalSteps: lastProgress?.step ?? totalSteps,
          activateImmediately: false,
        });

        this.#logger.log("info", "lora_forge.training_completed", {
          job_id: jobId,
          adapter_id: registeredAdapter.id,
          final_train_loss: registeredAdapter.finalTrainLoss,
        });

        return {
          jobId,
          status: "completed",
          backend: config.backend,
          commandSpec,
          preflightGate,
          ...(lastProgress ? { lastProgress } : {}),
          registeredAdapter,
          startedAt,
          finishedAt: this.#now().toISOString(),
        };
      } catch (error) {
        return {
          jobId,
          status: tripGate
            ? "paused_by_idle_gate"
            : userCancelled || shutdownCancelled
              ? "cancelled"
              : "failed",
          backend: config.backend,
          commandSpec,
          preflightGate,
          ...(tripGate ? { tripGate } : {}),
          ...(lastProgress ? { lastProgress } : {}),
          errorMessage: sanitizeForgeErrorMessage(errorMessage(error)),
          startedAt,
          finishedAt: this.#now().toISOString(),
        };
      } finally {
        stopWatching();
        options?.signal?.removeEventListener("abort", onExternalAbort);
      }
    } finally {
      this.#activeRuns.delete(activeRun);
      this.#activeJobs = Math.max(0, this.#activeJobs - 1);
      resolveRunDone();
    }
  }
}
