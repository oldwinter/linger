import { isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { isUnknownReferenceModelError } from "./hardening-lingerx.js";
import type { HybridRouterRuntimeBridge } from "./runtime-bridge.js";
import type { SavingsLedger } from "./savings-ledger.js";
import {
  unavailableDecisionHealth,
  unavailableModelQueueHealth,
  unavailableRetrievalHealth,
  type CompanionHealthSummary,
  type MemoryCompanionHealth,
  type ModelQueueControlEndpoint,
  type ModelQueueControls,
  type ModelQueueHealth,
} from "../companion-health.js";
import {
  hasAsciiControlChars,
  HybridRouterPayloadTooLargeError,
  isDangerousKey,
  MAX_ROUTER_HTTP_BODY_BYTES,
  readBoundedRouterJson,
  sanitizeRouterErrorMessage,
} from "./types.js";

export interface HybridRouterRouteServices {
  readonly ledger: SavingsLedger;
  readonly runtimeBridge: HybridRouterRuntimeBridge;
  readonly getMemoryCompanionHealth?: () => MemoryCompanionHealth | undefined;
  readonly getModelQueueHealth?: (
    computerId?: string,
  ) => ModelQueueHealth | undefined;
  readonly modelQueueControls?: ModelQueueControls;
}

const MAX_MODEL_ID_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4;

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message: sanitizeRouterErrorMessage(message) } },
    { status, headers: { "cache-control": "no-store" } },
  );
}

function parseQueueEndpoint(
  value: unknown,
):
  | { readonly ok: true; readonly endpoint: ModelQueueControlEndpoint }
  | { readonly ok: false; readonly response: Response } {
  if (!isRecord(value)) {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "computer_id and runtime_type are required",
      ),
    };
  }
  const computerId =
    typeof value.computer_id === "string" ? value.computer_id.trim() : "";
  const runtimeType =
    typeof value.runtime_type === "string" ? value.runtime_type.trim() : "";
  if (value.model !== undefined && typeof value.model !== "string") {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "Invalid model queue endpoint",
      ),
    };
  }
  const model =
    typeof value.model === "string" ? value.model.trim() : undefined;
  const supportedRuntimeTypes = new Set([
    "codex",
    "claude",
    "pi",
    "antigravity",
    "gemini",
    "cursor",
    "opencode",
    "hermes",
    "dsh",
  ]);
  if (
    computerId.length === 0 ||
    computerId.length > MAX_MODEL_ID_LENGTH ||
    hasAsciiControlChars(computerId) ||
    isDangerousKey(computerId) ||
    !supportedRuntimeTypes.has(runtimeType) ||
    (model !== undefined &&
      (model.length === 0 ||
        model.length > MAX_MODEL_ID_LENGTH ||
        hasAsciiControlChars(model) ||
        isDangerousKey(model)))
  ) {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "Invalid model queue endpoint",
      ),
    };
  }
  return {
    ok: true,
    endpoint: {
      computer_id: computerId,
      runtime_type: runtimeType,
      ...(model ? { model } : {}),
    },
  };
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
 * Creates a Hono HTTP app exposing monthly Savings Cockpit and live oMLX
 * availability endpoints under `/internal/v1/hybrid-router`.
 */
export function createHybridRouterApp(
  services: HybridRouterRouteServices,
  basePrefix = "/internal/v1/hybrid-router",
): Hono {
  const prefix = basePrefix.replace(/\/+$/u, "");
  const app = new Hono();

  app.use("*", async (context, next) => {
    await next();
    context.header("cache-control", "no-store");
  });

  app.notFound(() => jsonError(404, "not_found", "Route not found"));
  app.onError((error) =>
    jsonError(
      500,
      "hybrid_router_internal_error",
      sanitizeRouterErrorMessage(error),
    ),
  );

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
      return context.json({
        savings: services.ledger.getSnapshot(),
        pricing_models: services.ledger.listPricingRates(),
        runtime_availability: services.runtimeBridge.getAvailability(),
      });
    } catch (error) {
      return jsonError(
        500,
        "hybrid_router_overview_failed",
        sanitizeRouterErrorMessage(error),
      );
    }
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
      if (isUnknownReferenceModelError(error)) {
        return jsonError(
          400,
          "invalid_reference_model",
          sanitizeRouterErrorMessage(error),
        );
      }
      return jsonError(
        500,
        "savings_ledger_persist_failed",
        sanitizeRouterErrorMessage(error),
      );
    }
  });

  app.put(`${prefix}/availability`, async (context) => {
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

    try {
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
    } catch (error) {
      return jsonError(
        400,
        "invalid_request",
        sanitizeRouterErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/companion-health`, (context) => {
    const rawComputerIdParam = context.req.query("computer_id");
    let computerId: string | undefined;
    if (rawComputerIdParam !== undefined) {
      const trimmed = rawComputerIdParam.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_MODEL_ID_LENGTH ||
        hasAsciiControlChars(trimmed) ||
        isDangerousKey(trimmed)
      ) {
        return jsonError(400, "invalid_request", "Invalid computer_id");
      }
      computerId = trimmed;
    }
    const memoryHealth = services.getMemoryCompanionHealth?.();
    const queueHealth = services.getModelQueueHealth?.(computerId);
    const payload: CompanionHealthSummary = {
      observed_at: new Date().toISOString(),
      retrieval: memoryHealth?.retrieval ?? unavailableRetrievalHealth(),
      decision: memoryHealth?.decision ?? unavailableDecisionHealth(),
      model_queue: queueHealth ?? unavailableModelQueueHealth(),
    };
    return context.json(payload, 200);
  });

  for (const action of ["pause", "resume"] as const) {
    app.post(`${prefix}/companion-health/queue/${action}`, async (context) => {
      if (!services.modelQueueControls) {
        return jsonError(
          503,
          "unavailable",
          "Model queue controls are unavailable",
        );
      }
      const parsed = await parseJsonBody(context.req.raw);
      if (!parsed.ok) return parsed.response;
      const endpoint = parseQueueEndpoint(parsed.data);
      if (!endpoint.ok) return endpoint.response;
      const changed = services.modelQueueControls[action](endpoint.endpoint);
      return context.json({ changed }, 200);
    });
  }

  app.post(`${prefix}/companion-health/queue/cancel`, async (context) => {
    if (!services.modelQueueControls) {
      return jsonError(
        503,
        "unavailable",
        "Model queue controls are unavailable",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    if (!isRecord(parsed.data) || typeof parsed.data.key !== "string") {
      return jsonError(400, "invalid_request", "key is required");
    }
    const endpoint = parseQueueEndpoint(parsed.data);
    if (!endpoint.ok) return endpoint.response;
    const key = parsed.data.key.trim();
    if (
      key.length === 0 ||
      key.length > 256 ||
      hasAsciiControlChars(key) ||
      isDangerousKey(key)
    ) {
      return jsonError(400, "invalid_request", "Invalid model queue key");
    }
    const canceled = services.modelQueueControls.cancel(endpoint.endpoint, key);
    return context.json({ canceled }, 200);
  });

  return app;
}
