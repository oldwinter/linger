import path from "node:path";

import { isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { LoraAdapterRegistry } from "./adapter-registry.js";
import {
  buildPersonalDataset,
  type DatasetManifest,
  type PersonalDatasetSources,
} from "./dataset-builder.js";
import type { IdleGateMonitor } from "./idle-gate.js";
import type { BaseVsLoraSandbox, SandboxComparisonVote } from "./sandbox.js";
import {
  LoraTrainerBusyError,
  type LoraTrainer,
  type LoraTrainingJobConfig,
  type TrainingJobStatus,
} from "./trainer.js";
import {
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

export interface LoraForgeRouteServices {
  readonly idleGateMonitor: IdleGateMonitor;
  readonly adapterRegistry: LoraAdapterRegistry;
  readonly trainer: LoraTrainer;
  readonly sandbox: BaseVsLoraSandbox;
  readonly forgeRootDir: string;
  readonly loadPersonalSources?: () => Promise<PersonalDatasetSources>;
  readonly shutdownSignal?: AbortSignal;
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
    readonly step: number;
    readonly totalSteps: number;
    readonly progressPercent: number;
    readonly loss: number;
    readonly valLoss?: number;
    readonly etaSeconds?: number;
    readonly errorMessage?: string;
  }

  const prefix = basePrefix.replace(/\/+$/u, "");
  const resolvedForgeRoot = validateLocalForgePath(
    services.forgeRootDir,
    "forgeRootDir",
  );
  const app = new Hono();
  let latestDataset: DatasetManifest | null = null;
  let activeJob: ActiveJobOverview | null = null;
  let activeJobController: AbortController | null = null;

  app.get(`${prefix}/overview`, async (context) => {
    try {
      const [idleGate, adapters] = await Promise.all([
        services.idleGateMonitor.checkNow(),
        services.adapterRegistry.listAdapters({ includeArchived: false }),
      ]);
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

    if (activeJobController !== null) {
      return jsonError(
        409,
        "training_job_already_running",
        "A local LoRA training job is already in progress",
      );
    }

    let baseModelId: string;
    let adapterName: string;
    let baseModelPath: string;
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

      baseModelPath = validateLocalForgePath(
        typeof body.baseModelPath === "string" && body.baseModelPath.trim()
          ? body.baseModelPath
          : path.join(
              resolvedForgeRoot,
              "models",
              toSafeForgeDirSlug(baseModelId, "model"),
            ),
        "baseModelPath",
        resolvedForgeRoot,
      );
      datasetDir = validateLocalForgePath(
        typeof body.datasetDir === "string" && body.datasetDir.trim()
          ? body.datasetDir
          : latestDataset
            ? path.dirname(latestDataset.trainPath)
            : path.join(resolvedForgeRoot, "datasets", "latest"),
        "datasetDir",
        resolvedForgeRoot,
      );
      outputAdapterDir = validateLocalForgePath(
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
    const jobId = `job-${String(Date.now())}`;
    const config: LoraTrainingJobConfig = {
      jobId,
      adapterName,
      backend: backendKind,
      baseModelId,
      baseModelPath,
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

    const jobController = new AbortController();
    activeJobController = jobController;
    activeJob = {
      jobId,
      status: "running",
      backend: backendKind,
      baseModelId,
      step: 0,
      totalSteps: 200,
      progressPercent: 0,
      loss: 0,
    };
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
    const signal = services.shutdownSignal
      ? AbortSignal.any([
          context.req.raw.signal,
          jobController.signal,
          services.shutdownSignal,
        ])
      : AbortSignal.any([context.req.raw.signal, jobController.signal]);
    try {
      const result = await services.trainer.runTrainingJob(config, {
        signal,
        onProgress: (snapshot) => {
          if (activeJobController !== jobController) return;
          activeJob = {
            jobId,
            status: "running",
            backend: backendKind,
            baseModelId,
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
      activeJob = {
        jobId: result.jobId,
        status: result.status,
        backend: result.backend,
        baseModelId,
        step: result.lastProgress?.step ?? 0,
        totalSteps: result.lastProgress?.totalSteps ?? 0,
        progressPercent: result.lastProgress?.progressPercent ?? 100,
        loss: result.lastProgress?.loss ?? 0,
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      };
      return context.json(result, 200);
    } catch (error) {
      const safeMsg = sanitizeForgeErrorMessage(error);
      if (error instanceof LoraTrainerBusyError) {
        return jsonError(409, "training_job_already_running", safeMsg);
      }
      activeJob = {
        jobId,
        status: "failed",
        backend: backendKind,
        baseModelId,
        step: activeJob?.step ?? 0,
        totalSteps: activeJob?.totalSteps ?? 0,
        progressPercent: activeJob?.progressPercent ?? 0,
        loss: activeJob?.loss ?? 0,
        errorMessage: safeMsg,
      };
      return jsonError(400, "training_job_failed", safeMsg);
    } finally {
      services.shutdownSignal?.removeEventListener("abort", onShutdownAbort);
      if (activeJobController === jobController) {
        activeJobController = null;
      }
    }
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
