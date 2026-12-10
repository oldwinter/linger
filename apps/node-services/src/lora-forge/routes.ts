import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { LoraAdapterRegistry } from "./adapter-registry.js";
import {
  buildPersonalDataset,
  type DatasetManifest,
  type PersonalDatasetSources,
  type ScrubCounts,
} from "./dataset-builder.js";
import type { IdleGateMonitor } from "./idle-gate.js";
import {
  discoverLocalOmlxBaseModelPath,
  validateTrainingBaseModelPath,
} from "./omlx-model-discovery.js";
import type { BaseVsLoraSandbox, SandboxComparisonVote } from "./sandbox.js";
import {
  buildTrainingCommandSpec,
  type LoraTrainer,
  type LoraTrainingJobConfig,
  type TrainingJobStatus,
} from "./trainer.js";
import {
  assertSafeLocalForgePath,
  MAX_FORGE_HTTP_BODY_BYTES,
  PayloadTooLargeError,
  readBoundedJsonRequest,
  sanitizeForgeErrorMessage,
  toSafeForgeDirSlug,
  validateForgeIdentifier,
  validateLocalForgePath,
  type DatasetFormat,
  type LoraBackendKind,
} from "./types.js";

const LATEST_DATASET_FILENAME = "latest-dataset.json";
const MAX_LATEST_DATASET_FILE_BYTES = 1024 * 1024;
const DEFAULT_JOB_TOTAL_STEPS = 200;

export interface LoraForgeRouteServices {
  readonly idleGateMonitor: IdleGateMonitor;
  readonly adapterRegistry: LoraAdapterRegistry;
  readonly trainer: LoraTrainer;
  readonly sandbox: BaseVsLoraSandbox;
  readonly forgeRootDir: string;
  readonly loadPersonalSources?: () => Promise<PersonalDatasetSources>;
  readonly shutdownSignal?: AbortSignal;
  /** Optional environment override for oMLX model path discovery. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Optional home directory override for deterministic `~/.omlx/models` discovery tests. */
  readonly homeDir?: string;
  /** Optional explicit `omlx-runtime.json` descriptor file override. */
  readonly descriptorFile?: string;
}

interface PersistedLatestDatasetDocument {
  readonly version: 1;
  readonly manifest: DatasetManifest;
}

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message: sanitizeForgeErrorMessage(message) } },
    { status },
  );
}

function isDatasetFormat(value: unknown): value is DatasetFormat {
  return value === "sft" || value === "dpo";
}

function isBackendKind(value: unknown): value is LoraBackendKind {
  return value === "mlx" || value === "unsloth_peft";
}

function isSandboxVote(value: unknown): value is SandboxComparisonVote {
  return value === "lora_better" || value === "base_better" || value === "tie";
}

function isNonNegativeFiniteInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isConfinedWithin(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !path.isAbsolute(rel)
  );
}

async function parseJsonBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  try {
    const data = await readBoundedJsonRequest(
      request,
      MAX_FORGE_HTTP_BODY_BYTES,
    );
    return { ok: true, data };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return {
        ok: false,
        response: jsonError(413, "payload_too_large", error.message),
      };
    }
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_json",
        "Request body must be valid JSON",
      ),
    };
  }
}

function readOptionalNonNegativeInt(
  value: unknown,
  fallback: number,
): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

function parseScrubCounts(raw: unknown): ScrubCounts | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonNegativeFiniteInt(raw.private_key) ||
    !isNonNegativeFiniteInt(raw.jwt) ||
    !isNonNegativeFiniteInt(raw.api_key) ||
    !isNonNegativeFiniteInt(raw.credential) ||
    !isNonNegativeFiniteInt(raw.email) ||
    !isNonNegativeFiniteInt(raw.phone)
  ) {
    return null;
  }
  return {
    private_key: raw.private_key,
    jwt: raw.jwt,
    api_key: raw.api_key,
    credential: raw.credential,
    email: raw.email,
    phone: raw.phone,
  };
}

async function validatePersistedDatasetManifest(
  raw: unknown,
  resolvedForgeRoot: string,
  realForgeRoot: string,
): Promise<DatasetManifest | null> {
  if (!isRecord(raw) || raw.version !== 1) return null;
  if (
    typeof raw.datasetId !== "string" ||
    !isDatasetFormat(raw.format) ||
    typeof raw.createdAt !== "string" ||
    typeof raw.trainPath !== "string" ||
    typeof raw.validPath !== "string" ||
    typeof raw.manifestPath !== "string" ||
    !isNonNegativeFiniteInt(raw.totalInputRecords) ||
    !isNonNegativeFiniteInt(raw.duplicatesRemoved) ||
    !isNonNegativeFiniteInt(raw.trainCount) ||
    !isNonNegativeFiniteInt(raw.evalCount) ||
    !isRecord(raw.sourceCounts) ||
    !isNonNegativeFiniteInt(raw.sourceCounts.wiki) ||
    !isNonNegativeFiniteInt(raw.sourceCounts.pocket_note) ||
    !isNonNegativeFiniteInt(raw.sourceCounts.my_rules) ||
    !isNonNegativeFiniteInt(raw.sourceCounts.blind_battle) ||
    !isRecord(raw.scrubSummary) ||
    !isNonNegativeFiniteInt(raw.scrubSummary.totalRedactions) ||
    !isNonNegativeFiniteInt(raw.scrubSummary.redactedRecords) ||
    typeof raw.trainSha256 !== "string" ||
    typeof raw.validSha256 !== "string" ||
    typeof raw.manifestSha256 !== "string"
  ) {
    return null;
  }
  const byCategory = parseScrubCounts(raw.scrubSummary.byCategory);
  if (!byCategory) return null;

  try {
    const datasetId = validateForgeIdentifier(raw.datasetId, "datasetId", {
      maxLength: 128,
    });
    const trainPath = await assertSafeLocalForgePath(
      raw.trainPath,
      "trainPath",
      resolvedForgeRoot,
    );
    const validPath = await assertSafeLocalForgePath(
      raw.validPath,
      "validPath",
      resolvedForgeRoot,
    );
    const manifestPath = await assertSafeLocalForgePath(
      raw.manifestPath,
      "manifestPath",
      resolvedForgeRoot,
    );

    // Ensure the persisted train JSONL file still exists and stays realpath-confined.
    const trainStat = await fs.lstat(trainPath);
    if (trainStat.isSymbolicLink() || !trainStat.isFile()) {
      return null;
    }
    const realTrainPath = await fs.realpath(trainPath);
    if (!isConfinedWithin(realForgeRoot, realTrainPath)) {
      return null;
    }

    return {
      version: 1,
      datasetId,
      format: raw.format,
      createdAt: raw.createdAt,
      trainPath,
      validPath,
      manifestPath,
      totalInputRecords: raw.totalInputRecords,
      duplicatesRemoved: raw.duplicatesRemoved,
      trainCount: raw.trainCount,
      evalCount: raw.evalCount,
      sourceCounts: {
        wiki: raw.sourceCounts.wiki,
        pocket_note: raw.sourceCounts.pocket_note,
        my_rules: raw.sourceCounts.my_rules,
        blind_battle: raw.sourceCounts.blind_battle,
      },
      scrubSummary: {
        totalRedactions: raw.scrubSummary.totalRedactions,
        redactedRecords: raw.scrubSummary.redactedRecords,
        byCategory,
      },
      trainSha256: raw.trainSha256.slice(0, 128),
      validSha256: raw.validSha256.slice(0, 128),
      manifestSha256: raw.manifestSha256.slice(0, 128),
    };
  } catch {
    return null;
  }
}

async function loadPersistedLatestDataset(
  resolvedForgeRoot: string,
  latestDatasetFile: string,
): Promise<DatasetManifest | null> {
  try {
    await assertSafeLocalForgePath(
      latestDatasetFile,
      "latestDatasetPath",
      resolvedForgeRoot,
    );
    const stat = await fs.lstat(latestDatasetFile);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_LATEST_DATASET_FILE_BYTES
    ) {
      return null;
    }
    const [realForgeRoot, realMetadataPath] = await Promise.all([
      fs.realpath(resolvedForgeRoot),
      fs.realpath(latestDatasetFile),
    ]);
    if (!isConfinedWithin(realForgeRoot, realMetadataPath)) {
      return null;
    }
    const rawText = await fs.readFile(realMetadataPath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    return await validatePersistedDatasetManifest(
      parsed.manifest,
      resolvedForgeRoot,
      realForgeRoot,
    );
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return null;
    return null;
  }
}

async function writePersistedLatestDatasetAtomic(
  resolvedForgeRoot: string,
  latestDatasetFile: string,
  manifest: DatasetManifest,
): Promise<void> {
  await assertSafeLocalForgePath(
    latestDatasetFile,
    "latestDatasetPath",
    resolvedForgeRoot,
  );
  await fs.mkdir(path.dirname(latestDatasetFile), {
    recursive: true,
    mode: 0o700,
  });
  const payload: PersistedLatestDatasetDocument = {
    version: 1,
    manifest,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_LATEST_DATASET_FILE_BYTES) {
    throw new Error("Persisted dataset metadata exceeds size limit");
  }
  const tempPath = `${latestDatasetFile}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, serialized, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(tempPath, latestDatasetFile);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Creates a standalone Hono HTTP app exposing Feature #10 endpoints under a
 * caller-chosen prefix (default `/internal/v1/lora-forge`) for Wave-2 wiring.
 */
export function createLoraForgeApp(
  services: LoraForgeRouteServices,
  basePrefix = "/internal/v1/lora-forge",
): Hono {
  interface ActiveJobOverview {
    readonly jobId: string;
    readonly status: "running" | TrainingJobStatus;
    readonly backend: LoraBackendKind;
    readonly baseModelId: string;
    readonly baseModelPath?: string;
    readonly step: number;
    readonly totalSteps: number;
    readonly progressPercent: number;
    readonly loss: number;
    readonly valLoss?: number;
    readonly etaSeconds?: number;
    readonly adapterId?: string;
    readonly errorMessage?: string;
  }

  const prefix = basePrefix.replace(/\/+$/u, "");
  const resolvedForgeRoot = validateLocalForgePath(
    services.forgeRootDir,
    "forgeRootDir",
  );
  const latestDatasetFile = path.join(
    resolvedForgeRoot,
    LATEST_DATASET_FILENAME,
  );
  const app = new Hono();
  let latestDataset: DatasetManifest | null = null;
  let latestDatasetLoaded = false;
  let latestDatasetLoadPromise: Promise<void> | undefined;
  let latestDatasetPersistQueue: Promise<void> = Promise.resolve();
  let activeJob: ActiveJobOverview | null = null;
  let activeJobController: AbortController | null = null;

  const ensureLatestDatasetLoaded = async (): Promise<void> => {
    if (latestDatasetLoaded) return;
    if (!latestDatasetLoadPromise) {
      latestDatasetLoadPromise = loadPersistedLatestDataset(
        resolvedForgeRoot,
        latestDatasetFile,
      )
        .then((loaded) => {
          if (!latestDatasetLoaded) {
            latestDataset = loaded;
            latestDatasetLoaded = true;
          }
        })
        .catch(() => {
          if (!latestDatasetLoaded) {
            latestDataset = null;
            latestDatasetLoaded = true;
          }
        })
        .finally(() => {
          latestDatasetLoadPromise = undefined;
        });
    }
    await latestDatasetLoadPromise;
  };

  const persistLatestDataset = (manifest: DatasetManifest): Promise<void> => {
    const next = latestDatasetPersistQueue.then(() =>
      writePersistedLatestDatasetAtomic(
        resolvedForgeRoot,
        latestDatasetFile,
        manifest,
      ),
    );
    latestDatasetPersistQueue = next.catch(() => undefined);
    return next;
  };

  app.get(`${prefix}/overview`, async (context) => {
    try {
      await ensureLatestDatasetLoaded();
      const [idleGate, adapters] = await Promise.all([
        services.idleGateMonitor.checkNow(),
        services.adapterRegistry.listAdapters({ includeArchived: false }),
      ]);
      const activeAdapters = adapters.filter((adapter) => adapter.active);
      return context.json({
        idleGate,
        latestDataset: latestDataset
          ? {
              datasetId: latestDataset.datasetId,
              format: latestDataset.format,
              trainCount: latestDataset.trainCount,
              evalCount: latestDataset.evalCount,
              sourceCounts: latestDataset.sourceCounts,
              totalRedactions: latestDataset.scrubSummary.totalRedactions,
              byCategory: latestDataset.scrubSummary.byCategory,
              createdAt: latestDataset.createdAt,
            }
          : null,
        activeJob,
        adapters,
        activeAdapters,
      });
    } catch (error) {
      return jsonError(
        500,
        "lora_forge_overview_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/idle-gate`, async (context) => {
    try {
      const evaluation = await services.idleGateMonitor.checkNow();
      return context.json(evaluation);
    } catch (error) {
      return jsonError(
        500,
        "idle_gate_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/datasets/build`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body) || !isDatasetFormat(body.format)) {
      return jsonError(400, "invalid_request", "format must be sft or dpo");
    }
    if (body.evalRatio !== undefined) {
      if (
        typeof body.evalRatio !== "number" ||
        !Number.isFinite(body.evalRatio) ||
        body.evalRatio < 0 ||
        body.evalRatio > 0.5
      ) {
        return jsonError(
          400,
          "invalid_request",
          "evalRatio must be a finite number between 0 and 0.5",
        );
      }
    }
    if (body.outputDir !== undefined && typeof body.outputDir !== "string") {
      return jsonError(
        400,
        "invalid_request",
        "outputDir must be a string path",
      );
    }

    const outputDir =
      typeof body.outputDir === "string" && body.outputDir.trim()
        ? body.outputDir
        : path.join(resolvedForgeRoot, "datasets", `ds-${String(Date.now())}`);
    try {
      const validatedOutput = validateLocalForgePath(
        outputDir,
        "outputDir",
        resolvedForgeRoot,
      );
      if (validatedOutput === resolvedForgeRoot) {
        return jsonError(
          400,
          "invalid_request",
          "outputDir must be a subdirectory inside forgeRootDir",
        );
      }
      const loadedSources = services.loadPersonalSources
        ? await services.loadPersonalSources()
        : {};
      const sourceFlags = isRecord(body.sources) ? body.sources : undefined;
      const includeFlag = (key: string): boolean =>
        sourceFlags?.[key] !== false;
      const sources: PersonalDatasetSources = {
        ...(includeFlag("wiki") && loadedSources.wikiExcerpts
          ? { wikiExcerpts: loadedSources.wikiExcerpts }
          : {}),
        ...(includeFlag("pocketNotes") && loadedSources.pocketNotes
          ? { pocketNotes: loadedSources.pocketNotes }
          : {}),
        ...(includeFlag("myRules") && loadedSources.myRulesCorrections
          ? { myRulesCorrections: loadedSources.myRulesCorrections }
          : {}),
        ...(includeFlag("blindBattles") && loadedSources.battlePairs
          ? { battlePairs: loadedSources.battlePairs }
          : {}),
      };
      const built = await buildPersonalDataset({
        outputDir: validatedOutput,
        allowedRootDir: resolvedForgeRoot,
        format: body.format,
        sources,
        evalRatio:
          typeof body.evalRatio === "number" ? body.evalRatio : undefined,
      });
      latestDataset = built.manifest;
      latestDatasetLoaded = true;
      await persistLatestDataset(built.manifest);
      return context.json(
        {
          ...built.manifest,
          totalRedactions: built.manifest.scrubSummary.totalRedactions,
          byCategory: built.manifest.scrubSummary.byCategory,
        },
        201,
      );
    } catch (error) {
      return jsonError(
        400,
        "dataset_build_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/jobs/:jobId`, (context) => {
    let jobId: string;
    try {
      jobId = validateForgeIdentifier(context.req.param("jobId"), "jobId", {
        maxLength: 128,
      });
    } catch (error) {
      return jsonError(
        400,
        "invalid_request",
        sanitizeForgeErrorMessage(error),
      );
    }
    if (!activeJob || activeJob.jobId !== jobId) {
      return jsonError(
        404,
        "job_not_found",
        "No training job matches the requested jobId",
      );
    }
    return context.json(activeJob, 200);
  });

  app.post(`${prefix}/jobs`, async (context) => {
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local LoRA Forge is shutting down",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (
      !isRecord(body) ||
      !isBackendKind(body.backend) ||
      !isDatasetFormat(body.datasetFormat) ||
      typeof body.baseModelId !== "string"
    ) {
      return jsonError(
        400,
        "invalid_request",
        "backend, baseModelId, and datasetFormat are required",
      );
    }

    if (
      activeJobController !== null ||
      services.trainer.getActiveJobCount() > 0
    ) {
      return jsonError(
        409,
        "training_job_already_running",
        "A local LoRA training job is already in progress",
      );
    }

    await ensureLatestDatasetLoaded();

    let baseModelId: string;
    let adapterName: string;
    let baseModelPath: string;
    let baseModelAllowedRootDir: string;
    let datasetDir: string;
    let outputAdapterDir: string;
    try {
      baseModelId = validateForgeIdentifier(body.baseModelId, "baseModelId", {
        maxLength: 200,
        allowColon: true,
        allowSlash: true,
      });
      if (
        body.adapterName !== undefined &&
        typeof body.adapterName !== "string"
      ) {
        throw new Error("adapterName must be a string");
      }
      adapterName =
        typeof body.adapterName === "string" && body.adapterName.trim()
          ? validateForgeIdentifier(body.adapterName, "adapterName", {
              maxLength: 120,
              allowSpaces: true,
              allowColon: true,
            })
          : `${toSafeForgeDirSlug(baseModelId, "model")}-personal-${String(Date.now())}`;

      if (
        body.baseModelPath !== undefined &&
        typeof body.baseModelPath !== "string"
      ) {
        throw new Error("baseModelPath must be a string");
      }
      if (
        body.datasetDir !== undefined &&
        typeof body.datasetDir !== "string"
      ) {
        throw new Error("datasetDir must be a string");
      }
      if (
        body.outputAdapterDir !== undefined &&
        typeof body.outputAdapterDir !== "string"
      ) {
        throw new Error("outputAdapterDir must be a string");
      }

      if (typeof body.baseModelPath === "string" && body.baseModelPath.trim()) {
        const validatedBase = await validateTrainingBaseModelPath({
          rawBaseModelPath: body.baseModelPath,
          forgeRootDir: resolvedForgeRoot,
          environment: services.environment,
          homeDir: services.homeDir,
          descriptorFile: services.descriptorFile,
        });
        baseModelPath = validatedBase.baseModelPath;
        baseModelAllowedRootDir = validatedBase.allowedRootDir;
      } else {
        const discovered = await discoverLocalOmlxBaseModelPath({
          baseModelId,
          forgeRootDir: resolvedForgeRoot,
          environment: services.environment,
          homeDir: services.homeDir,
          descriptorFile: services.descriptorFile,
        });
        if (discovered) {
          baseModelPath = discovered.baseModelPath;
          baseModelAllowedRootDir = discovered.matchedRootDir;
        } else {
          baseModelPath = validateLocalForgePath(
            path.join(
              resolvedForgeRoot,
              "models",
              toSafeForgeDirSlug(baseModelId, "model"),
            ),
            "baseModelPath",
            resolvedForgeRoot,
          );
          baseModelAllowedRootDir = resolvedForgeRoot;
        }
      }

      datasetDir = await assertSafeLocalForgePath(
        typeof body.datasetDir === "string" && body.datasetDir.trim()
          ? body.datasetDir
          : latestDataset
            ? path.dirname(latestDataset.trainPath)
            : path.join(resolvedForgeRoot, "datasets", "latest"),
        "datasetDir",
        resolvedForgeRoot,
      );
      outputAdapterDir = await assertSafeLocalForgePath(
        typeof body.outputAdapterDir === "string" &&
          body.outputAdapterDir.trim()
          ? body.outputAdapterDir
          : path.join(
              resolvedForgeRoot,
              "adapters",
              toSafeForgeDirSlug(adapterName, "adapter"),
            ),
        "outputAdapterDir",
        resolvedForgeRoot,
      );
      if (outputAdapterDir === resolvedForgeRoot) {
        throw new Error(
          "outputAdapterDir must be a subdirectory inside forgeRootDir",
        );
      }
    } catch (error) {
      return jsonError(
        400,
        "invalid_request",
        sanitizeForgeErrorMessage(error),
      );
    }

    const prov = isRecord(body.datasetProvenance) ? body.datasetProvenance : {};
    const trainCount = readOptionalNonNegativeInt(
      prov.trainCount,
      latestDataset?.trainCount ?? 0,
    );
    const evalCount = readOptionalNonNegativeInt(
      prov.evalCount,
      latestDataset?.evalCount ?? 0,
    );
    const totalRedactions = readOptionalNonNegativeInt(
      prov.totalRedactions,
      latestDataset?.scrubSummary.totalRedactions ?? 0,
    );
    if (trainCount === null || evalCount === null || totalRedactions === null) {
      return jsonError(
        400,
        "invalid_request",
        "datasetProvenance counts must be non-negative finite numbers",
      );
    }

    const backendKind = body.backend;
    const jobId = `job-${String(Date.now())}-${randomUUID().slice(0, 6)}`;
    const config: LoraTrainingJobConfig = {
      jobId,
      adapterName,
      backend: backendKind,
      baseModelId,
      baseModelPath,
      baseModelAllowedRootDir,
      datasetDir,
      outputAdapterDir,
      allowedRootDir: resolvedForgeRoot,
      datasetFormat: body.datasetFormat,
      datasetProvenance: {
        datasetId:
          typeof prov.datasetId === "string"
            ? prov.datasetId.slice(0, 128)
            : (latestDataset?.datasetId ?? "unknown"),
        format: body.datasetFormat,
        trainCount,
        evalCount,
        totalRedactions,
        manifestSha256:
          typeof prov.manifestSha256 === "string"
            ? prov.manifestSha256.slice(0, 128)
            : (latestDataset?.manifestSha256 ?? ""),
      },
    };

    try {
      buildTrainingCommandSpec(config);
    } catch (error) {
      return jsonError(
        400,
        "invalid_request",
        sanitizeForgeErrorMessage(error),
      );
    }

    // Re-check shutdown and busy state after async filesystem checks to avoid TOCTOU races.
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local LoRA Forge is shutting down",
      );
    }
    if (
      activeJobController !== null ||
      services.trainer.getActiveJobCount() > 0
    ) {
      return jsonError(
        409,
        "training_job_already_running",
        "A local LoRA training job is already in progress",
      );
    }

    const jobController = new AbortController();
    activeJobController = jobController;
    const initialJob: ActiveJobOverview = {
      jobId,
      status: "running",
      backend: backendKind,
      baseModelId,
      baseModelPath,
      step: 0,
      totalSteps: DEFAULT_JOB_TOTAL_STEPS,
      progressPercent: 0,
      loss: 0,
    };
    activeJob = initialJob;

    const onShutdownAbort = (): void => {
      if (!jobController.signal.aborted) {
        jobController.abort(
          services.shutdownSignal?.reason ??
            new Error("Local LoRA Forge is shutting down"),
        );
      }
    };
    if (services.shutdownSignal) {
      if (services.shutdownSignal.aborted) {
        onShutdownAbort();
      } else {
        services.shutdownSignal.addEventListener("abort", onShutdownAbort, {
          once: true,
        });
      }
    }

    // Deliberately detach training from context.req.raw.signal so proxy timeouts
    // never abort long-running MLX LoRA jobs; only explicit cancel or shutdown stops them.
    const backgroundSignal = services.shutdownSignal
      ? AbortSignal.any([jobController.signal, services.shutdownSignal])
      : jobController.signal;

    const runBackground = async (): Promise<void> => {
      try {
        const result = await services.trainer.runTrainingJob(config, {
          signal: backgroundSignal,
          onProgress: (snapshot) => {
            if (
              activeJobController !== jobController ||
              jobController.signal.aborted
            ) {
              return;
            }
            activeJob = {
              jobId,
              status: "running",
              backend: backendKind,
              baseModelId,
              baseModelPath,
              step: snapshot.step,
              totalSteps: snapshot.totalSteps,
              progressPercent: snapshot.progressPercent,
              loss: snapshot.loss,
              ...(snapshot.valLoss !== undefined
                ? { valLoss: snapshot.valLoss }
                : {}),
              ...(snapshot.etaSeconds !== undefined
                ? { etaSeconds: snapshot.etaSeconds }
                : {}),
            };
          },
        });
        const prev = activeJob?.jobId === jobId ? activeJob : undefined;
        const statusMessage =
          result.errorMessage ??
          (result.status === "blocked_by_idle_gate" &&
          result.preflightGate.blockingReasons.length > 0
            ? result.preflightGate.blockingReasons.join("; ")
            : result.status === "paused_by_idle_gate" &&
                result.tripGate &&
                result.tripGate.blockingReasons.length > 0
              ? result.tripGate.blockingReasons.join("; ")
              : undefined);
        activeJob = {
          jobId: result.jobId,
          status: result.status,
          backend: result.backend,
          baseModelId,
          baseModelPath,
          step: result.lastProgress?.step ?? prev?.step ?? 0,
          totalSteps:
            result.lastProgress?.totalSteps ??
            prev?.totalSteps ??
            DEFAULT_JOB_TOTAL_STEPS,
          progressPercent:
            result.status === "completed"
              ? (result.lastProgress?.progressPercent ?? 100)
              : (result.lastProgress?.progressPercent ??
                prev?.progressPercent ??
                0),
          loss: result.lastProgress?.loss ?? prev?.loss ?? 0,
          ...(result.lastProgress?.valLoss !== undefined
            ? { valLoss: result.lastProgress.valLoss }
            : prev?.valLoss !== undefined
              ? { valLoss: prev.valLoss }
              : {}),
          ...(result.lastProgress?.etaSeconds !== undefined
            ? { etaSeconds: result.lastProgress.etaSeconds }
            : {}),
          ...(result.registeredAdapter
            ? { adapterId: result.registeredAdapter.id }
            : {}),
          ...(statusMessage ? { errorMessage: statusMessage } : {}),
        };
      } catch (error) {
        const safeMsg = sanitizeForgeErrorMessage(error);
        const prev = activeJob?.jobId === jobId ? activeJob : undefined;
        activeJob = {
          jobId,
          status: "failed",
          backend: backendKind,
          baseModelId,
          baseModelPath,
          step: prev?.step ?? 0,
          totalSteps: prev?.totalSteps ?? DEFAULT_JOB_TOTAL_STEPS,
          progressPercent: prev?.progressPercent ?? 0,
          loss: prev?.loss ?? 0,
          errorMessage: safeMsg,
        };
      } finally {
        services.shutdownSignal?.removeEventListener("abort", onShutdownAbort);
        if (activeJobController === jobController) {
          activeJobController = null;
        }
      }
    };

    void runBackground();
    return context.json(initialJob, 202);
  });

  app.post(`${prefix}/jobs/:jobId/cancel`, (context) => {
    let jobId: string;
    try {
      jobId = validateForgeIdentifier(context.req.param("jobId"), "jobId", {
        maxLength: 128,
      });
    } catch (error) {
      return jsonError(
        400,
        "invalid_request",
        sanitizeForgeErrorMessage(error),
      );
    }
    if (!activeJob || activeJob.jobId !== jobId) {
      return jsonError(
        404,
        "job_not_found",
        "No active training job matches the requested jobId",
      );
    }
    if (activeJobController) {
      activeJobController.abort(new Error("Training job cancelled by user"));
    }
    activeJob = {
      ...activeJob,
      status: "cancelled",
    };
    return context.json(activeJob, 200);
  });

  app.get(`${prefix}/adapters`, async (context) => {
    try {
      const rawBaseModelId = context.req.query("baseModelId");
      let baseModelId: string | undefined;
      if (rawBaseModelId !== undefined && rawBaseModelId.trim().length > 0) {
        try {
          baseModelId = validateForgeIdentifier(rawBaseModelId, "baseModelId", {
            maxLength: 200,
            allowColon: true,
            allowSlash: true,
          });
        } catch (error) {
          return jsonError(
            400,
            "invalid_request",
            sanitizeForgeErrorMessage(error),
          );
        }
      }
      const includeArchived = context.req.query("includeArchived") === "true";
      const adapters = await services.adapterRegistry.listAdapters({
        ...(baseModelId ? { baseModelId } : {}),
        includeArchived,
      });
      return context.json({ adapters });
    } catch (error) {
      return jsonError(
        500,
        "adapter_list_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/adapters/:adapterId/activate`, async (context) => {
    try {
      const adapterId = validateForgeIdentifier(
        context.req.param("adapterId"),
        "adapterId",
        { maxLength: 128 },
      );
      const existing = await services.adapterRegistry.getAdapter(adapterId);
      if (existing) {
        const verifiedPath = await assertSafeLocalForgePath(
          existing.adapterPath ?? existing.weightsPath,
          "adapterPath",
          resolvedForgeRoot,
        );
        if (verifiedPath === resolvedForgeRoot) {
          throw new Error(
            "Adapter artifact path must stay strictly inside forgeRootDir",
          );
        }
      }
      const adapter = await services.adapterRegistry.activateAdapter(adapterId);
      return context.json(adapter);
    } catch (error) {
      return jsonError(
        400,
        "adapter_activate_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/adapters/rollback`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body) || typeof body.baseModelId !== "string") {
      return jsonError(400, "invalid_request", "baseModelId is required");
    }
    try {
      const baseModelId = validateForgeIdentifier(
        body.baseModelId,
        "baseModelId",
        { maxLength: 200, allowColon: true, allowSlash: true },
      );
      const result =
        await services.adapterRegistry.rollbackAdapter(baseModelId);
      return context.json(result);
    } catch (error) {
      return jsonError(
        400,
        "adapter_rollback_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/sandbox/run`, async (context) => {
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local LoRA Forge is shutting down",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (
      !isRecord(body) ||
      typeof body.adapterId !== "string" ||
      !Array.isArray(body.prompts)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "adapterId and prompts[] are required",
      );
    }
    if (
      !body.prompts.every((item): item is string => typeof item === "string")
    ) {
      return jsonError(
        400,
        "invalid_request",
        "prompts[] must contain only strings",
      );
    }
    if (
      body.maxTokens !== undefined &&
      (typeof body.maxTokens !== "number" ||
        !Number.isFinite(body.maxTokens) ||
        body.maxTokens < 1)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "maxTokens must be a positive finite number",
      );
    }
    try {
      const run = await services.sandbox.runComparison({
        adapterId: body.adapterId,
        prompts: body.prompts,
        ...(typeof body.maxTokens === "number"
          ? { maxTokens: body.maxTokens }
          : {}),
        signal: services.shutdownSignal
          ? AbortSignal.any([context.req.raw.signal, services.shutdownSignal])
          : context.req.raw.signal,
      });
      return context.json(run, 200);
    } catch (error) {
      return jsonError(
        400,
        "sandbox_run_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/sandbox/:runId/rate`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (
      !isRecord(body) ||
      typeof body.promptId !== "string" ||
      !isSandboxVote(body.rating)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "promptId and rating (lora_better | base_better | tie) are required",
      );
    }
    try {
      const runId = validateForgeIdentifier(
        context.req.param("runId"),
        "runId",
        { maxLength: 128 },
      );
      const promptId = validateForgeIdentifier(body.promptId, "promptId", {
        maxLength: 128,
      });
      const updated = services.sandbox.ratePrompt(runId, promptId, body.rating);
      return context.json(updated, 200);
    } catch (error) {
      return jsonError(
        400,
        "sandbox_rate_failed",
        sanitizeForgeErrorMessage(error),
      );
    }
  });

  return app;
}
