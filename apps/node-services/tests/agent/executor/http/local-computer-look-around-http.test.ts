import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerLookAroundRoutes,
} from "../../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalLookAroundSweepError,
  type LocalComputerManagement,
  type LocalLookAroundSweepCommand,
  type LocalLookAroundSweepResult,
} from "../../../../src/agent/runner-gateway/local-computer-management.js";
import {
  DEFAULT_LOOK_AROUND_MAX_DURATION_SEC,
  MAX_LOOK_AROUND_MAX_DURATION_SEC,
  MIN_LOOK_AROUND_MAX_DURATION_SEC,
} from "../../../../src/agent/runner-gateway/runner-look-around.js";

const path =
  "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/look-around:run";

const basePayload = {
  run_id: "lookaround_run_1",
  agent_id: "agent-1",
  runtime_type: "codex",
  model_id: "codex-default",
  workspace_grant_id: "grant-1",
  assignment_revision: 1,
  policy_mode: "read_only_sweep",
  prompt: "Inspect repo oldwinter/linger.",
} as const;

const createApp = (
  runLookAroundSweep: (
    command: LocalLookAroundSweepCommand,
  ) => Promise<LocalLookAroundSweepResult>,
  readJsonBodyOverride?: () => Promise<unknown>,
) => {
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: {
      runLookAroundSweep,
    } as unknown as LocalComputerManagement,
    pathId: (context, name) => context.req.param(name) ?? "",
    readJsonBody: readJsonBodyOverride ?? ((context) => context.req.json()),
  });
  const app = new Hono();
  registerLocalComputerLookAroundRoutes(app, handlers);
  app.onError((error, context) =>
    error instanceof LocalComputerHttpError
      ? context.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        )
      : context.json({ error: { code: "INTERNAL", message: "internal" } }, 500),
  );
  return app;
};

const post = (app: Hono, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("Agent Management Look Around HTTP route", () => {
  it.each([
    MIN_LOOK_AROUND_MAX_DURATION_SEC,
    60,
    900,
    901,
    1200,
    MAX_LOOK_AROUND_MAX_DURATION_SEC,
  ])(
    "accepts max_duration_sec=%i and forwards it unchanged",
    async (maxDurationSec) => {
      const runLookAroundSweep = vi.fn(
        async (command: LocalLookAroundSweepCommand) => ({
          runId: command.runId,
          operationId: "op-1",
          finalResponse: "ok",
        }),
      );
      const response = await post(createApp(runLookAroundSweep), {
        ...basePayload,
        max_duration_sec: maxDurationSec,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        run_id: basePayload.run_id,
        operation_id: "op-1",
        final_response: "ok",
      });
      expect(runLookAroundSweep).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-1",
          ownerActorId: "actor-1",
          computerId: "computer-1",
          policyMode: "read_only_sweep",
          maxDurationSec,
        }),
      );
    },
  );

  it("defaults omitted max_duration_sec to DEFAULT_LOOK_AROUND_MAX_DURATION_SEC", async () => {
    const runLookAroundSweep = vi.fn(
      async (command: LocalLookAroundSweepCommand) => ({
        runId: command.runId,
        operationId: "op-default",
        finalResponse: "ok",
      }),
    );
    const response = await post(createApp(runLookAroundSweep), basePayload);
    expect(response.status).toBe(200);
    expect(runLookAroundSweep).toHaveBeenCalledWith(
      expect.objectContaining({
        maxDurationSec: DEFAULT_LOOK_AROUND_MAX_DURATION_SEC,
      }),
    );
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["above ceiling (1801)", MAX_LOOK_AROUND_MAX_DURATION_SEC + 1],
    ["non-integer float", 1.5],
    ["null", null],
    ["string", "600"],
    ["boolean", true],
  ])(
    "rejects invalid max_duration_sec (%s) with 400 LOOK_AROUND_INVALID_REQUEST",
    async (_label, invalidDuration) => {
      const runLookAroundSweep = vi.fn();
      const response = await post(createApp(runLookAroundSweep), {
        ...basePayload,
        max_duration_sec: invalidDuration,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "LOOK_AROUND_INVALID_REQUEST" },
      });
      expect(runLookAroundSweep).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
  ])(
    "rejects non-finite max_duration_sec (%s) with 400 LOOK_AROUND_INVALID_REQUEST",
    async (_label, nonFiniteDuration) => {
      const runLookAroundSweep = vi.fn();
      const app = createApp(runLookAroundSweep, async () => ({
        ...basePayload,
        max_duration_sec: nonFiniteDuration,
      }));
      const response = await app.request(path, { method: "POST" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "LOOK_AROUND_INVALID_REQUEST" },
      });
      expect(runLookAroundSweep).not.toHaveBeenCalled();
    },
  );

  it("allows only POST", async () => {
    const response = await createApp(vi.fn()).request(path, { method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it.each([
    [new LocalComputerNotFoundError(), 404, "LOCAL_COMPUTER_NOT_FOUND"],
    [new LocalComputerOfflineError(), 503, "LOCAL_COMPUTER_OFFLINE"],
    [
      new LocalLookAroundSweepError(
        "LOOK_AROUND_RUNTIME_UNSUPPORTED",
        "unsupported runtime",
        false,
      ),
      409,
      "LOOK_AROUND_RUNTIME_UNSUPPORTED",
    ],
    [
      new LocalLookAroundSweepError(
        "LOOK_AROUND_TIMEOUT",
        "Look Around sweep timed out after 1800s",
        true,
      ),
      504,
      "LOOK_AROUND_TIMEOUT",
    ],
  ])("maps %s to HTTP %i", async (error, expectedStatus, code) => {
    const response = await post(
      createApp(async () => {
        throw error;
      }),
      { ...basePayload, max_duration_sec: MAX_LOOK_AROUND_MAX_DURATION_SEC },
    );
    expect(response.status).toBe(expectedStatus);
    expect(await response.json()).toMatchObject({ error: { code } });
  });
});
