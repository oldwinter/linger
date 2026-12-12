import { parseAgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerAiControlRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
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
          { error: { code: error.errorCode, message: error.message } },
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

  it("maps benchmark and hub search upstream error codes to proper HTTP statuses", async () => {
    const cases: readonly { code: string; status: number }[] = [
      { code: "LOCAL_BENCHMARK_INVALID", status: 400 },
      { code: "HUB_SEARCH_INVALID", status: 400 },
      { code: "LOCAL_BENCHMARK_ALREADY_RUNNING", status: 409 },
      { code: "LOCAL_BENCHMARK_MODEL_NOT_LOADED", status: 409 },
      { code: "LOCAL_BENCHMARK_MEMORY_PRESSURE", status: 409 },
      { code: "LOCAL_BENCHMARK_NOT_RUNNING", status: 409 },
      { code: "HUB_SEARCH_RATE_LIMITED", status: 503 },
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
  });
});
