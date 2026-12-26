import { parseAgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerAiControlRoutes,
  VALID_LOCAL_AI_CONTROL_ACTIONS,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import { runnerGatewayEnvelopeSchema } from "@linger/wire-contracts/runner-gateway/schema";
import {
  LocalAiControlError,
  type LocalAiControlActionName,
  type LocalAiControlCommand,
  type LocalAiControlResult,
  type LocalComputerManagement,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";

const path =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-ai-control";

const createApp = (
  localAiControl: (
    command: LocalAiControlCommand,
  ) => Promise<LocalAiControlResult>,
) => {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      localAiControl,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: (context) => context.req.json(),
  });
  const app = new Hono();
  registerLocalComputerAiControlRoutes(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json(
          {
            error: {
              code: error.errorCode,
              message: error.message,
              ...(error.retryable ? { retryable: true } : {}),
            },
          },
          error.status,
        )
      : context.json({ error: { code: "internal" } }, 500),
  );
  return app;
};

describe("Agent Management local_ai_control P2 actions", () => {
  const actions: readonly LocalAiControlActionName[] = [
    "local_benchmark_start",
    "local_benchmark_status",
    "local_benchmark_cancel",
    "local_models_hub_search",
    "local_perf_rollup",
  ];

  it("accepts all five P2 local_ai_control actions in HTTP route and wire envelope schema", async () => {
    const mockControl = vi.fn(
      async (
        command: LocalAiControlCommand,
      ): Promise<LocalAiControlResult> => ({
        action: command.action,
        result: { ok: true, action: command.action },
      }),
    );
    const app = createApp(mockControl);

    for (const action of actions) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, payload: { test: true } }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        action,
        result: { ok: true, action },
      });

      const parsed = parseAgentToDaemonEnvelope({
        type: "execute",
        kind: "local_ai_control",
        protocol_version: "2",
        command_id: `cmd-${action}`,
        runner_id: "computer-1",
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        connection_epoch: 1,
        expires_at: "2026-12-12T12:00:00.000Z",
        action,
        payload: { test: true },
      });
      expect(parsed.type).toBe("execute");
      if (parsed.type === "execute") {
        expect(parsed.kind).toBe("local_ai_control");
      }
    }
  });

  it("accepts all 8 autoreview_* and 3 enterprise local_ai_control actions in HTTP route and wire envelope schema (#1755)", async () => {
    const newActions: readonly LocalAiControlActionName[] = [
      "autoreview_status",
      "autoreview_update_config",
      "autoreview_upsert_rule",
      "autoreview_delete_rule",
      "autoreview_reset_breaker",
      "autoreview_record_approval",
      "autoreview_revoke_autonomy",
      "autoreview_evaluate",
      "update_org_policy",
      "org_policy_status",
      "flush_enterprise_audit",
    ];
    const mockControl = vi.fn(
      async (
        command: LocalAiControlCommand,
      ): Promise<LocalAiControlResult> => ({
        action: command.action,
        result: { ok: true, action: command.action },
      }),
    );
    const app = createApp(mockControl);

    for (const action of newActions) {
      expect(VALID_LOCAL_AI_CONTROL_ACTIONS.has(action)).toBe(true);
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, payload: { test: true } }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        action,
        result: { ok: true, action },
      });

      const parsed = parseAgentToDaemonEnvelope({
        type: "execute",
        kind: "local_ai_control",
        protocol_version: "2",
        command_id: `cmd-${action}`,
        runner_id: "computer-1",
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        connection_epoch: 1,
        expires_at: "2026-12-12T12:00:00.000Z",
        action,
        payload: { test: true },
      });
      expect(parsed.type).toBe("execute");
      if (parsed.type === "execute") {
        expect(parsed.kind).toBe("local_ai_control");
      }
    }

    const schemaEnum = new Set<string>(
      runnerGatewayEnvelopeSchema.$defs.LocalAiControlAction.enum,
    );
    expect([...VALID_LOCAL_AI_CONTROL_ACTIONS].sort()).toEqual(
      [...schemaEnum].sort(),
    );
  });

  it("maps benchmark, hub search, autoreview, and enterprise upstream error codes to proper HTTP statuses", async () => {
    const cases: readonly { code: string; status: number }[] = [
      { code: "LOCAL_BENCHMARK_INVALID", status: 400 },
      { code: "HUB_SEARCH_INVALID", status: 400 },
      { code: "AUTOREVIEW_NON_LOOPBACK_ENDPOINT", status: 400 },
      { code: "AUTOREVIEW_INVALID", status: 400 },
      { code: "ORG_POLICY_INVALID", status: 400 },
      { code: "POLICY_LOCKED", status: 403 },
      { code: "AUTOREVIEW_POLICY_LOCKED", status: 403 },
      { code: "LOCAL_BENCHMARK_ALREADY_RUNNING", status: 409 },
      { code: "LOCAL_BENCHMARK_MODEL_NOT_LOADED", status: 409 },
      { code: "LOCAL_BENCHMARK_MEMORY_PRESSURE", status: 409 },
      { code: "LOCAL_BENCHMARK_NOT_RUNNING", status: 409 },
      { code: "HUB_SEARCH_AIRGAP_BLOCKED", status: 409 },
      { code: "AIRGAP_BLOCKED", status: 409 },
      { code: "PAYLOAD_TOO_LARGE", status: 413 },
      { code: "HUB_SEARCH_RATE_LIMITED", status: 503 },
      { code: "LOCAL_MEDIA_NOT_INSTALLED", status: 503 },
      { code: "AIRLOCK_PERSIST_FAILED", status: 503 },
      { code: "HUB_SEARCH_TIMEOUT", status: 504 },
      { code: "LOCAL_MEDIA_TIMEOUT", status: 504 },
      { code: "HUB_SEARCH_UPSTREAM_FAILED", status: 502 },
    ];

    for (const testCase of cases) {
      const app = createApp(async () => {
        throw new LocalAiControlError(testCase.code, "boom", false);
      });
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "local_benchmark_start" }),
      });
      expect(response.status).toBe(testCase.status);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe(testCase.code);
    }

    const retryableApp = createApp(async () => {
      throw new LocalAiControlError(
        "AIRLOCK_PERSIST_FAILED",
        "Failed to persist Privacy Airlock configuration",
        true,
      );
    });
    const retryableResp = await retryableApp.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "update_policy" }),
    });
    expect(retryableResp.status).toBe(503);
    const retryableBody = (await retryableResp.json()) as {
      error: { code: string; retryable?: boolean };
    };
    expect(retryableBody.error.code).toBe("AIRLOCK_PERSIST_FAILED");
    expect(retryableBody.error.retryable).toBe(true);
  });
});
