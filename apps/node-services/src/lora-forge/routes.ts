import path from "node:path";

import { errorMessage, isRecord } from "@linger/service-kit";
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
import type {
  LoraTrainer,
  LoraTrainingJobConfig,
  TrainingJobStatus,
} from "./trainer.js";
import type { DatasetFormat, LoraBackendKind } from "./types.js";

export interface LoraForgeRouteServices {
  readonly idleGateMonitor: IdleGateMonitor;
  readonly adapterRegistry: LoraAdapterRegistry;
  readonly trainer: LoraTrainer;
  readonly sandbox: BaseVsLoraSandbox;
  readonly forgeRootDir: string;
  readonly loadPersonalSources?: () => Promise<PersonalDatasetSources>;
}

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json({ error: { code, message } }, { status });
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
      return jsonError(500, "lora_forge_overview_failed", errorMessage(error));
    }
  });

  app.get(`${prefix}/idle-gate`, async (context) => {
    try {
      const evaluation = await services.idleGateMonitor.checkNow();
      return context.json(evaluation);
    } catch (error) {
      return jsonError(500, "idle_gate_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/datasets/build`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!isRecord(body) || !isDatasetFormat(body.format)) {
      return jsonError(400, "invalid_request", "format must be sft or dpo");
    }
    const outputDir =
      typeof body.outputDir === "string" && body.outputDir.trim()
        ? body.outputDir
        : path.join(services.forgeRootDir, "datasets", `ds-${Date.now()}`);
    try {
      const sources = services.loadPersonalSources
        ? await services.loadPersonalSources()
        : {};
      const built = await buildPersonalDataset({
        outputDir,
        allowedRootDir: services.forgeRootDir,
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
      return jsonError(400, "dataset_build_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/jobs`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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

    const adapterName =
      typeof body.adapterName === "string" && body.adapterName.trim()
        ? body.adapterName
        : `${body.baseModelId}-personal-${Date.now()}`;
    const baseModelPath =
      typeof body.baseModelPath === "string" && body.baseModelPath.trim()
        ? body.baseModelPath
        : path.join(services.forgeRootDir, "models", body.baseModelId);
    const datasetDir =
      typeof body.datasetDir === "string" && body.datasetDir.trim()
        ? body.datasetDir
        : latestDataset
          ? path.dirname(latestDataset.trainPath)
          : path.join(services.forgeRootDir, "datasets", "latest");
    const outputAdapterDir =
      typeof body.outputAdapterDir === "string" && body.outputAdapterDir.trim()
        ? body.outputAdapterDir
        : path.join(services.forgeRootDir, "adapters", adapterName);
    const prov = isRecord(body.datasetProvenance) ? body.datasetProvenance : {};
    const config: LoraTrainingJobConfig = {
      adapterName,
      backend: body.backend,
      baseModelId: body.baseModelId,
      baseModelPath,
      datasetDir,
      outputAdapterDir,
      allowedRootDir: services.forgeRootDir,
      datasetFormat: body.datasetFormat,
      datasetProvenance: {
        datasetId:
          typeof prov.datasetId === "string"
            ? prov.datasetId
            : (latestDataset?.datasetId ?? "unknown"),
        format: body.datasetFormat,
        trainCount:
          typeof prov.trainCount === "number"
            ? prov.trainCount
            : (latestDataset?.trainCount ?? 0),
        evalCount:
          typeof prov.evalCount === "number"
            ? prov.evalCount
            : (latestDataset?.evalCount ?? 0),
        totalRedactions:
          typeof prov.totalRedactions === "number"
            ? prov.totalRedactions
            : (latestDataset?.scrubSummary.totalRedactions ?? 0),
        manifestSha256:
          typeof prov.manifestSha256 === "string"
            ? prov.manifestSha256
            : (latestDataset?.manifestSha256 ?? ""),
      },
    };

    const backendKind = body.backend;
    const baseModelId = body.baseModelId;
    const jobId = `job-${Date.now()}`;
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
    activeJobController = new AbortController();
    const signal = AbortSignal.any([
      context.req.raw.signal,
      activeJobController.signal,
    ]);
    try {
      const result = await services.trainer.runTrainingJob(config, {
        signal,
        onProgress: (snapshot) => {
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
      return jsonError(400, "training_job_failed", errorMessage(error));
    } finally {
      activeJobController = null;
    }
  });

  app.post(`${prefix}/jobs/:jobId/cancel`, (context) => {
    const jobId = context.req.param("jobId");
    if (activeJobController) {
      activeJobController.abort();
    }
    if (activeJob && activeJob.jobId === jobId) {
      activeJob = {
        ...activeJob,
        status: "cancelled",
      };
      return context.json(activeJob, 200);
    }
    return context.json(
      {
        jobId,
        status: "cancelled",
        backend: "mlx",
        baseModelId: "unknown",
        step: 0,
        totalSteps: 0,
        progressPercent: 0,
        loss: 0,
      },
      200,
    );
  });

  app.get(`${prefix}/adapters`, async (context) => {
    const baseModelId = context.req.query("baseModelId");
    const includeArchived = context.req.query("includeArchived") === "true";
    const adapters = await services.adapterRegistry.listAdapters({
      ...(baseModelId ? { baseModelId } : {}),
      includeArchived,
    });
    return context.json({ adapters });
  });

  app.post(`${prefix}/adapters/:adapterId/activate`, async (context) => {
    try {
      const adapter = await services.adapterRegistry.activateAdapter(
        context.req.param("adapterId"),
      );
      return context.json(adapter);
    } catch (error) {
      return jsonError(400, "adapter_activate_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/adapters/rollback`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!isRecord(body) || typeof body.baseModelId !== "string") {
      return jsonError(400, "invalid_request", "baseModelId is required");
    }
    try {
      const result = await services.adapterRegistry.rollbackAdapter(
        body.baseModelId,
      );
      return context.json(result);
    } catch (error) {
      return jsonError(400, "adapter_rollback_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/sandbox/run`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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
    const prompts = body.prompts.filter(
      (item): item is string => typeof item === "string",
    );
    try {
      const run = await services.sandbox.runComparison({
        adapterId: body.adapterId,
        prompts,
        signal: context.req.raw.signal,
      });
      return context.json(run, 200);
    } catch (error) {
      return jsonError(400, "sandbox_run_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/sandbox/:runId/rate`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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
      const updated = services.sandbox.ratePrompt(
        context.req.param("runId"),
        body.promptId,
        body.rating,
      );
      return context.json(updated, 200);
    } catch (error) {
      return jsonError(400, "sandbox_rate_failed", errorMessage(error));
    }
  });

  return app;
}
