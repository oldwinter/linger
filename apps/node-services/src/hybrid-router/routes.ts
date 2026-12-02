import { errorMessage, isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { HybridTaskRouter } from "./router.js";
import type { SavingsLedger } from "./savings-ledger.js";
import {
  isHybridTaskKind,
  isRoutingTier,
  type TaskRoutingPolicyPatch,
} from "./types.js";

export interface HybridRouterRouteServices {
  readonly router: HybridTaskRouter;
  readonly ledger: SavingsLedger;
}

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json({ error: { code, message } }, { status });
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
    const requestedModel = context.req.query("reference_model_id")?.trim();
    if (requestedModel) {
      try {
        await services.ledger.setDefaultReferenceModel(requestedModel);
      } catch {
        // Ignore unknown query overrides and return the active reference model.
      }
    }
    const config = services.router.getConfig();
    return context.json({
      routing_policies: config.policies,
      savings: services.ledger.getSnapshot(),
      pricing_models: services.ledger.listPricingRates(),
    });
  });

  app.patch(`${prefix}/routing/:taskKind`, async (context) => {
    const taskKind = context.req.param("taskKind");
    if (!isHybridTaskKind(taskKind)) {
      return jsonError(
        400,
        "invalid_task_kind",
        `Unknown taskKind: ${taskKind}`,
      );
    }
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!isRecord(body) || typeof body.model_id !== "string") {
      return jsonError(400, "invalid_request", "model_id is required");
    }
    try {
      await services.ledger.setDefaultReferenceModel(body.model_id.trim());
      return context.json(services.ledger.getSnapshot(), 200);
    } catch (error) {
      return jsonError(400, "invalid_reference_model", errorMessage(error));
    }
  });

  return app;
}
