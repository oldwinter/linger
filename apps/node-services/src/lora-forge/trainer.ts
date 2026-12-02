import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";

import { errorMessage } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type {
  AdapterDatasetProvenance,
  LoraAdapterRegistry,
  LoraAdapterVersion,
} from "./adapter-registry.js";
import type { IdleGateEvaluation, IdleGateMonitor } from "./idle-gate.js";
import {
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
}

const DEFAULT_HYPERPARAMETERS: Required<LoraTrainingHyperparameters> = {
  maxSteps: 200,
  batchSize: 2,
  learningRate: 1e-5,
  loraLayers: 16,
  loraRank: 16,
  loraAlpha: 32,
  reportInterval: 10,
  saveEvery: 50,
};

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
  if (executable.includes("\0") || /[\s;&|`$<>]/u.test(executable)) {
    throw new Error(`Invalid python executable "${executable}"`);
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
  const executable = validatePythonExecutable(config.pythonExecutable);
  const baseModelPath = validateLocalForgePath(
    config.baseModelPath,
    "baseModelPath",
    config.allowedRootDir,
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
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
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
      HF_HUB_OFFLINE: "1",
      TRANSFORMERS_OFFLINE: "1",
      TOKENIZERS_PARALLELISM: "false",
    },
  };
}

const MLX_TRAIN_LINE =
  /^Iter\s+(\d+):\s+Train loss\s+([0-9.eE+-]+)(?:,\s+Learning Rate\s+([0-9.eE+-]+))?(?:,\s+It\/sec\s+([0-9.eE+-]+))?(?:,\s+Tokens\/sec\s+([0-9.eE+-]+))?/u;
const MLX_VAL_LINE = /^Iter\s+(\d+):\s+Val loss\s+([0-9.eE+-]+)/u;
const PEFT_KV_LINE =
  /Step\s+(\d+)\/(\d+)[^\n]*loss[=:]\s*([0-9.eE+-]+)(?:[^\n]*eta[=:]\s*(\d+)s)?/iu;

function toProgressPercent(step: number, totalSteps: number): number {
  if (totalSteps <= 0) return 0;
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
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const step = typeof record.step === "number" ? record.step : undefined;
        const loss = typeof record.loss === "number" ? record.loss : undefined;
        if (step !== undefined && loss !== undefined) {
          const stepsGoal =
            typeof record.total_steps === "number" && record.total_steps > 0
              ? record.total_steps
              : totalSteps;
          const valLoss =
            typeof record.val_loss === "number"
              ? record.val_loss
              : previous?.valLoss;
          const etaSeconds =
            typeof record.eta_seconds === "number"
              ? Math.max(0, Math.round(record.eta_seconds))
              : undefined;
          const tokensPerSec =
            typeof record.tokens_per_sec === "number"
              ? record.tokens_per_sec
              : undefined;
          const learningRate =
            typeof record.learning_rate === "number"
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
        itPerSec && itPerSec > 0 && step < totalSteps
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

  const kvMatch = PEFT_KV_LINE.exec(trimmed);
  if (kvMatch?.[1] && kvMatch[2] && kvMatch[3]) {
    const step = Number.parseInt(kvMatch[1], 10);
    const parsedTotal = Number.parseInt(kvMatch[2], 10);
    const loss = Number.parseFloat(kvMatch[3]);
    const etaSeconds = kvMatch[4] ? Number.parseInt(kvMatch[4], 10) : undefined;
    return {
      step,
      totalSteps: parsedTotal > 0 ? parsedTotal : totalSteps,
      progressPercent: toProgressPercent(
        step,
        parsedTotal > 0 ? parsedTotal : totalSteps,
      ),
      loss,
      ...(previous?.valLoss !== undefined ? { valLoss: previous.valLoss } : {}),
      ...(etaSeconds !== undefined ? { etaSeconds } : {}),
      rawLine: trimmed,
    };
  }

  return null;
}

/**
 * Default OS child-process runner executing validated specs with `shell: false`
 * and graceful SIGTERM cancellation.
 */
export function createNodeProcessRunner(): LocalProcessRunner {
  return {
    run(spec, callbacks, signal): Promise<ProcessRunResult> {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          resolve({ exitCode: null, signal: "SIGTERM" });
          return;
        }

        const child = spawn(spec.executable, [...spec.args], {
          cwd: spec.cwd,
          env: { ...process.env, ...spec.env },
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let stdoutBuffer = "";
        let stderrBuffer = "";

        const flushLines = (
          chunk: Buffer,
          buffer: string,
          emit: (line: string) => void,
        ): string => {
          const combined = buffer + chunk.toString("utf8");
          const parts = combined.split(/\r?\n/u);
          const trailing = parts.pop() ?? "";
          for (const line of parts) {
            emit(line);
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
          child.kill("SIGTERM");
        };
        signal.addEventListener("abort", onAbort, { once: true });

        child.on("error", (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        });

        child.on("close", (exitCode, termSignal) => {
          signal.removeEventListener("abort", onAbort);
          if (stdoutBuffer.length > 0) callbacks.onStdoutLine(stdoutBuffer);
          if (stderrBuffer.length > 0) callbacks.onStderrLine(stderrBuffer);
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
  }

  async runTrainingJob(
    config: LoraTrainingJobConfig,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: TrainingProgressSnapshot) => void;
    },
  ): Promise<LoraTrainingJobResult> {
    const jobId =
      config.jobId?.trim() || `job_${this.#createId().slice(0, 12)}`;
    const startedAt = this.#now().toISOString();

    // Validate paths and command specification before consulting or running processes.
    const commandSpec = buildTrainingCommandSpec(config);
    const totalSteps =
      config.hyperparameters?.maxSteps ?? DEFAULT_HYPERPARAMETERS.maxSteps;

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

    await fs.mkdir(commandSpec.cwd, { recursive: true });

    const runController = new AbortController();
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

      if (userCancelled || options?.signal?.aborted) {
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
        weightsPath: commandSpec.cwd,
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
          : userCancelled
            ? "cancelled"
            : "failed",
        backend: config.backend,
        commandSpec,
        preflightGate,
        ...(tripGate ? { tripGate } : {}),
        ...(lastProgress ? { lastProgress } : {}),
        errorMessage: errorMessage(error),
        startedAt,
        finishedAt: this.#now().toISOString(),
      };
    } finally {
      stopWatching();
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
