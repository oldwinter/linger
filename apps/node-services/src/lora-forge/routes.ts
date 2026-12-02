import { errorMessage, isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { LoraAdapterRegistry } from "./adapter-registry.js";
import {
  buildPersonalDataset,
  type PersonalDatasetSources,
} from "./dataset-builder.js";
import type { IdleGateMonitor } from "./idle-gate.js";
import type { BaseVsLoraSandbox, SandboxComparisonVote } from "./sandbox.js";
import type { LoraTrainer, LoraTrainingJobConfig } from "./trainer.js";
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
  const prefix = basePrefix.replace(/\/+$/u, "");
  const app = new Hono();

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
    const outputDir = typeof body.outputDir === "string" ? body.outputDir : "";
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
      return context.json(built.manifest, 201);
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
      typeof body.adapterName !== "string" ||
      typeof body.baseModelId !== "string" ||
      typeof body.baseModelPath !== "string" ||
      typeof body.datasetDir !== "string" ||
      typeof body.outputAdapterDir !== "string" ||
      !isRecord(body.datasetProvenance)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "Missing required training job fields",
      );
    }

    const prov = body.datasetProvenance;
    const config: LoraTrainingJobConfig = {
      adapterName: body.adapterName,
      backend: body.backend,
      baseModelId: body.baseModelId,
      baseModelPath: body.baseModelPath,
      datasetDir: body.datasetDir,
      outputAdapterDir: body.outputAdapterDir,
      allowedRootDir: services.forgeRootDir,
      datasetFormat: body.datasetFormat,
      datasetProvenance: {
        datasetId:
          typeof prov.datasetId === "string" ? prov.datasetId : "unknown",
        format: body.datasetFormat,
        trainCount: typeof prov.trainCount === "number" ? prov.trainCount : 0,
        evalCount: typeof prov.evalCount === "number" ? prov.evalCount : 0,
        totalRedactions:
          typeof prov.totalRedactions === "number" ? prov.totalRedactions : 0,
        manifestSha256:
          typeof prov.manifestSha256 === "string" ? prov.manifestSha256 : "",
      },
    };

    try {
      const result = await services.trainer.runTrainingJob(config, {
        signal: context.req.raw.signal,
      });
      return context.json(result, 200);
    } catch (error) {
      return jsonError(400, "training_job_failed", errorMessage(error));
    }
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
