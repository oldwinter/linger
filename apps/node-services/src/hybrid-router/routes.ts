import { isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { HybridTaskRouter } from "./router.js";
import type { HybridRouterRuntimeBridge } from "./runtime-bridge.js";
import type { SavingsLedger } from "./savings-ledger.js";
import {
  hasAsciiControlChars,
  HybridRouterPayloadTooLargeError,
  isDangerousKey,
  isHybridTaskKind,
  isRoutingTier,
  MAX_ROUTER_HTTP_BODY_BYTES,
  readBoundedRouterJson,
  sanitizeRouterErrorMessage,
  type TaskRoutingPolicyPatch,
} from "./types.js";

export interface HybridRouterRouteServices {
  readonly router: HybridTaskRouter;
  readonly ledger: SavingsLedger;
  readonly runtimeBridge?: HybridRouterRuntimeBridge;
}

const MAX_LATENCY_BUDGET_MS = 3_600_000;
const MAX_RETRY_OR_ERROR_THRESHOLD = 100;
const MAX_MODEL_ID_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4;

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message: sanitizeRouterErrorMessage(message) } },
    { status },
  );
}

async function parseJsonBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  try {
    const data = await readBoundedRouterJson(
      request,
      MAX_ROUTER_HTTP_BODY_BYTES,
    );
    return { ok: true, data };
  } catch (error) {
    if (error instanceof HybridRouterPayloadTooLargeError) {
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

/**
 * Creates a Hono HTTP app exposing Hybrid Task Router policy and monthly
 * Savings Cockpit endpoints under `/internal/v1/hybrid-router`.
 */
export function createHybridRouterApp(
  services: HybridRouterRouteServices,
  basePrefix = "/internal/v1/hybrid-router",
): Hono {
  const prefix = basePrefix.replace(/\/+$/u, "");
  const app = new Hono();

  app.get(`${prefix}/overview`, async (context) => {
    try {
      const requestedModel = context.req.query("reference_model_id")?.trim();
      if (
        requestedModel &&
        requestedModel.length <= MAX_MODEL_ID_LENGTH &&
        !hasAsciiControlChars(requestedModel) &&
        !isDangerousKey(requestedModel)
      ) {
        const currentModel = services.ledger.getSnapshot().referenceModelId;
        if (requestedModel !== currentModel) {
          try {
            await services.ledger.setDefaultReferenceModel(requestedModel);
          } catch {
            // Ignore unknown query overrides and return the active reference model.
          }
        }
      }
      const config = services.router.getConfig();
      return context.json({
        routing_policies: config.policies,
        savings: services.ledger.getSnapshot(),
        pricing_models: services.ledger.listPricingRates(),
        ...(services.runtimeBridge
          ? { runtime_availability: services.runtimeBridge.getAvailability() }
          : {}),
      });
    } catch (error) {
      return jsonError(
        500,
        "hybrid_router_overview_failed",
        sanitizeRouterErrorMessage(error),
      );
    }
  });

  app.patch(`${prefix}/routing/:taskKind`, async (context) => {
    const taskKind = context.req.param("taskKind");
    if (!isHybridTaskKind(taskKind)) {
      return jsonError(400, "invalid_task_kind", "Unknown hybrid taskKind");
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body)) {
      return jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      );
    }
    if (body.tier !== undefined && !isRoutingTier(body.tier)) {
      return jsonError(400, "invalid_tier", "Unsupported routing tier");
    }
    if (
      body.latencyBudgetMs !== undefined &&
      (typeof body.latencyBudgetMs !== "number" ||
        !Number.isFinite(body.latencyBudgetMs) ||
        body.latencyBudgetMs <= 0 ||
        body.latencyBudgetMs > MAX_LATENCY_BUDGET_MS)
    ) {
      return jsonError(
        400,
        "invalid_request",
        `latencyBudgetMs must be a finite number in (0, ${String(MAX_LATENCY_BUDGET_MS)}]`,
      );
    }
    if (
      body.minConfidence !== undefined &&
      (typeof body.minConfidence !== "number" ||
        !Number.isFinite(body.minConfidence) ||
        body.minConfidence < 0 ||
        body.minConfidence > 1)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "minConfidence must be a finite number in [0, 1]",
      );
    }
    if (
      body.maxConsecutiveToolErrors !== undefined &&
      (typeof body.maxConsecutiveToolErrors !== "number" ||
        !Number.isFinite(body.maxConsecutiveToolErrors) ||
        body.maxConsecutiveToolErrors < 0 ||
        body.maxConsecutiveToolErrors > MAX_RETRY_OR_ERROR_THRESHOLD)
    ) {
      return jsonError(
        400,
        "invalid_request",
        `maxConsecutiveToolErrors must be a finite number in [0, ${String(MAX_RETRY_OR_ERROR_THRESHOLD)}]`,
      );
    }
    if (
      body.maxSchemaRetries !== undefined &&
      (typeof body.maxSchemaRetries !== "number" ||
        !Number.isFinite(body.maxSchemaRetries) ||
        body.maxSchemaRetries < 0 ||
        body.maxSchemaRetries > MAX_RETRY_OR_ERROR_THRESHOLD)
    ) {
      return jsonError(
        400,
        "invalid_request",
        `maxSchemaRetries must be a finite number in [0, ${String(MAX_RETRY_OR_ERROR_THRESHOLD)}]`,
      );
    }
    if (
      body.requirePrivacyAirlockOnCloud !== undefined &&
      typeof body.requirePrivacyAirlockOnCloud !== "boolean"
    ) {
      return jsonError(
        400,
        "invalid_request",
        "requirePrivacyAirlockOnCloud must be a boolean",
      );
    }

    const currentPolicy = services.router.getPolicy(taskKind);
    const effectiveTier = body.tier ?? currentPolicy.tier;
    if (
      effectiveTier === "cloud_with_airlock" &&
      body.requirePrivacyAirlockOnCloud === false
    ) {
      return jsonError(
        400,
        "airlock_required_for_tier",
        "cloud_with_airlock requires Privacy Airlock to remain enabled",
      );
    }

    const patch: TaskRoutingPolicyPatch = {
      ...(body.tier !== undefined ? { tier: body.tier } : {}),
      ...(typeof body.latencyBudgetMs === "number"
        ? { latencyBudgetMs: body.latencyBudgetMs }
        : {}),
      ...(typeof body.minConfidence === "number"
        ? { minConfidence: body.minConfidence }
        : {}),
      ...(typeof body.maxConsecutiveToolErrors === "number"
        ? { maxConsecutiveToolErrors: body.maxConsecutiveToolErrors }
        : {}),
      ...(typeof body.maxSchemaRetries === "number"
        ? { maxSchemaRetries: body.maxSchemaRetries }
        : {}),
      ...(typeof body.requirePrivacyAirlockOnCloud === "boolean"
        ? { requirePrivacyAirlockOnCloud: body.requirePrivacyAirlockOnCloud }
        : {}),
    };
    const updated = services.router.updatePolicy(taskKind, patch);
    return context.json(updated, 200);
  });

  app.put(`${prefix}/savings/reference-model`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body) || typeof body.model_id !== "string") {
      return jsonError(400, "invalid_request", "model_id is required");
    }
    const modelId = body.model_id.trim();
    if (
      modelId.length === 0 ||
      modelId.length > MAX_MODEL_ID_LENGTH ||
      hasAsciiControlChars(modelId) ||
      isDangerousKey(modelId)
    ) {
      return jsonError(
        400,
        "invalid_reference_model",
        "model_id must be a valid model identifier",
      );
    }
    try {
      await services.ledger.setDefaultReferenceModel(modelId);
      return context.json(services.ledger.getSnapshot(), 200);
    } catch (error) {
      return jsonError(
        400,
        "invalid_reference_model",
        sanitizeRouterErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/route`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body) || !isHybridTaskKind(body.taskKind)) {
      return jsonError(
        400,
        "invalid_task_kind",
        "taskKind must be a valid hybrid task kind",
      );
    }
    if (
      body.localModelReady !== undefined &&
      typeof body.localModelReady !== "boolean"
    ) {
      return jsonError(
        400,
        "invalid_request",
        "localModelReady must be a boolean",
      );
    }
    if (
      body.privacySensitive !== undefined &&
      typeof body.privacySensitive !== "boolean"
    ) {
      return jsonError(
        400,
        "invalid_request",
        "privacySensitive must be a boolean",
      );
    }
    if (
      body.priority !== undefined &&
      (typeof body.priority !== "number" ||
        !Number.isFinite(body.priority) ||
        body.priority < 0 ||
        body.priority > 1_000)
    ) {
      return jsonError(
        400,
        "invalid_request",
        "priority must be a finite number in [0, 1000]",
      );
    }
    for (const field of ["localModelId", "cloudModelId"] as const) {
      const value = body[field];
      if (value !== undefined) {
        if (
          typeof value !== "string" ||
          value.trim().length === 0 ||
          value.trim().length > MAX_MODEL_ID_LENGTH ||
          hasAsciiControlChars(value) ||
          isDangerousKey(value.trim())
        ) {
          return jsonError(
            400,
            "invalid_request",
            `${field} must be a valid model identifier`,
          );
        }
      }
    }
    const decision = services.router.route({
      taskKind: body.taskKind,
      ...(typeof body.localModelReady === "boolean"
        ? { localModelReady: body.localModelReady }
        : {}),
      ...(typeof body.privacySensitive === "boolean"
        ? { privacySensitive: body.privacySensitive }
        : {}),
      ...(typeof body.priority === "number"
        ? { priority: Math.trunc(body.priority) }
        : {}),
      ...(typeof body.localModelId === "string"
        ? { localModelId: body.localModelId.trim() }
        : {}),
      ...(typeof body.cloudModelId === "string"
        ? { cloudModelId: body.cloudModelId.trim() }
        : {}),
    });
    return context.json(decision, 200);
  });

  app.post(`${prefix}/availability`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body)) {
      return jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      );
    }
    for (const field of [
      "localModelAvailable",
      "memoryArbiterYielded",
      "privacyAirlockEnabled",
    ] as const) {
      if (body[field] !== undefined && typeof body[field] !== "boolean") {
        return jsonError(400, "invalid_request", `${field} must be a boolean`);
      }
    }
    if (
      body.activeLocalModelId !== undefined &&
      body.activeLocalModelId !== null
    ) {
      if (
        typeof body.activeLocalModelId !== "string" ||
        body.activeLocalModelId.trim().length === 0 ||
        body.activeLocalModelId.trim().length > MAX_MODEL_ID_LENGTH ||
        hasAsciiControlChars(body.activeLocalModelId) ||
        isDangerousKey(body.activeLocalModelId.trim())
      ) {
        return jsonError(
          400,
          "invalid_request",
          "activeLocalModelId must be a valid model identifier or null",
        );
      }
    }
    if (
      body.activeLocalModelBytes !== undefined &&
      body.activeLocalModelBytes !== null
    ) {
      if (
        typeof body.activeLocalModelBytes !== "number" ||
        !Number.isFinite(body.activeLocalModelBytes) ||
        body.activeLocalModelBytes < 0 ||
        body.activeLocalModelBytes > MAX_REPORTED_MODEL_BYTES
      ) {
        return jsonError(
          400,
          "invalid_request",
          "activeLocalModelBytes must be a finite non-negative byte count or null",
        );
      }
    }

    if (services.runtimeBridge) {
      const snapshot = services.runtimeBridge.updateAvailability({
        ...(typeof body.localModelAvailable === "boolean"
          ? { localModelAvailable: body.localModelAvailable }
          : {}),
        ...(typeof body.memoryArbiterYielded === "boolean"
          ? { memoryArbiterYielded: body.memoryArbiterYielded }
          : {}),
        ...(typeof body.privacyAirlockEnabled === "boolean"
          ? { privacyAirlockEnabled: body.privacyAirlockEnabled }
          : {}),
        ...(body.activeLocalModelId === null ||
        typeof body.activeLocalModelId === "string"
          ? { activeLocalModelId: body.activeLocalModelId }
          : {}),
        ...(body.activeLocalModelBytes === null ||
        typeof body.activeLocalModelBytes === "number"
          ? { activeLocalModelBytes: body.activeLocalModelBytes }
          : {}),
      });
      return context.json(snapshot, 200);
    }

    if (typeof body.privacyAirlockEnabled === "boolean") {
      services.router.setPrivacyAirlockEnabled(body.privacyAirlockEnabled);
    }
    const prev = services.router.getConfig().localModelAvailable;
    const nextLocal =
      typeof body.localModelAvailable === "boolean"
        ? body.localModelAvailable
        : prev;
    const yielded = body.memoryArbiterYielded === true;
    services.router.setLocalModelAvailable(nextLocal && !yielded);
    const updatedConfig = services.router.getConfig();
    return context.json(
      {
        localModelAvailable: nextLocal,
        memoryArbiterYielded: yielded,
        effectiveLocalAvailable: updatedConfig.localModelAvailable,
        privacyAirlockEnabled: updatedConfig.privacyAirlockEnabled,
        activeLocalModelId:
          typeof body.activeLocalModelId === "string"
            ? body.activeLocalModelId.trim()
            : null,
        activeLocalModelBytes:
          typeof body.activeLocalModelBytes === "number"
            ? Math.floor(body.activeLocalModelBytes)
            : 0,
        updatedAt: new Date().toISOString(),
      },
      200,
    );
  });

  return app;
}
