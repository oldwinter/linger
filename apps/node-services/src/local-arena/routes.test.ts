import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import { CyberDebateOrchestrator } from "./cyber-debate.js";
import { createLocalArenaApp } from "./routes.js";
import type { LocalLlmCaller } from "./types.js";

function silentLogger() {
  return createJsonLogger({ service: "node-services", level: "off" });
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: unknown;
}

function parseSseFrames(raw: string): ParsedSseEvent[] {
  const frames: ParsedSseEvent[] = [];
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return frames;
}

describe("createLocalArenaApp HTTP routes", () => {
  it("serves personas and removes retired blind-battle and self-refine routes", async () => {
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content:
        request.responseFormat === "json_object"
          ? JSON.stringify({
              summary: "Agreed",
              consensus: ["Local first"],
              divergences: [],
              recommendedNextSteps: ["Ship"],
            })
          : `Reply from ${request.modelId}`,
      latencyMs: 12,
    });

    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        logger: silentLogger(),
      }),
    });

    const personasRes = await app.request("/internal/v1/local-arena/personas");
    expect(personasRes.status).toBe(200);
    const personasBody = (await personasRes.json()) as {
      presets: { id: string }[];
    };
    expect(personasBody.presets).toHaveLength(7);

    // Retired BlindBattle and SelfRefine routes return 404.
    const retiredBattle = await app.request(
      "/internal/v1/local-arena/battles",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(retiredBattle.status).toBe(404);

    const retiredRefine = await app.request(
      "/internal/v1/local-arena/self-refine/proposals",
    );
    expect(retiredRefine.status).toBe(404);
  });

  it("enforces body limits and numeric validation on /debates and /debates/stream", async () => {
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content: "reply",
      latencyMs: 5,
    });
    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        logger: silentLogger(),
      }),
    });

    // Oversized JSON payload returns 413 on both JSON and SSE routes.
    const hugeBody = JSON.stringify({
      topic: "A".repeat(300 * 1024),
      personas: [],
    });
    const hugeDebate = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugeBody,
    });
    expect(hugeDebate.status).toBe(413);

    const hugeStream = await app.request(
      "/internal/v1/local-arena/debates/stream",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugeBody,
      },
    );
    expect(hugeStream.status).toBe(413);

    // Non-numeric rounds returns JSON 400 before SSE opens.
    const badRounds = await app.request(
      "/internal/v1/local-arena/debates/stream",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: "Bad rounds",
          personas: [
            { presetId: "sharp_pm", modelId: "qwen3-8b" },
            { presetId: "cost_controller", modelId: "qwen3-8b" },
          ],
          rounds: "two",
        }),
      },
    );
    expect(badRounds.status).toBe(400);
    expect(badRounds.headers.get("content-type")).toContain("application/json");
  });

  it("streams SSE progress and result frames on POST /debates/stream and returns JSON errors on preflight guard rejection", async () => {
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content:
        request.responseFormat === "json_object"
          ? JSON.stringify({
              summary: "Ship streaming SSE jury.",
              consensus: ["Incremental UX reduces perceived latency."],
              divergences: [],
              recommendedNextSteps: ["Deploy SSE endpoint."],
            })
          : `Argument from ${request.modelId}`,
      latencyMs: 5,
    });
    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        hostTotalMemoryBytes: 24 * 1024 ** 3,
        logger: silentLogger(),
      }),
    });

    // 24 GB guard rejects multi-local synchronously with JSON 409 before opening SSE.
    const blocked = await app.request(
      "/internal/v1/local-arena/debates/stream",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: "Multi local SSE preflight",
          personas: [
            { presetId: "sharp_pm", modelId: "qwen3-8b" },
            { presetId: "cost_controller", modelId: "llama3.3-8b" },
          ],
        }),
      },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.headers.get("content-type")).toContain("application/json");
    const blockedBody = (await blocked.json()) as { error: { code: string } };
    expect(blockedBody.error.code).toBe("multi_local_model_blocked");

    // Valid debate streams SSE frames in order and terminates with result.
    const streamRes = await app.request(
      "/internal/v1/local-arena/debates/stream",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: "SSE streaming jury test",
          personas: [
            { presetId: "sharp_pm", modelId: "qwen3-8b" },
            { presetId: "cost_controller", modelId: "qwen3-8b" },
          ],
          rounds: 1,
        }),
      },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    expect(streamRes.headers.get("cache-control")).toBe("no-store");
    expect(streamRes.headers.get("x-accel-buffering")).toBe("no");

    const frames = parseSseFrames(await streamRes.text());
    const progressKinds = frames
      .filter((f) => f.event === "progress")
      .map((f) =>
        typeof f.data === "object" && f.data !== null && "kind" in f.data
          ? f.data.kind
          : undefined,
      );
    expect(progressKinds).toEqual([
      "round_started",
      "turn_completed",
      "turn_completed",
      "synthesis_started",
      "debate_completed",
    ]);
    const resultFrame = frames.find((f) => f.event === "result");
    expect(resultFrame).toBeDefined();
    expect(resultFrame?.data).toMatchObject({
      verdict_card: { schema_version: 1 },
    });

    // Mid-stream runtime failure emits an SSE error frame without leaking secrets.
    const failingApp = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller: async () => {
          throw new Error(
            `upstream down Bearer synthetic_secret_${"Z".repeat(20)}`,
          );
        },
        hostTotalMemoryBytes: 24 * 1024 ** 3,
        logger: silentLogger(),
      }),
    });
    const errStreamRes = await failingApp.request(
      "/internal/v1/local-arena/debates/stream",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: "Mid-stream error test",
          personas: [
            { presetId: "sharp_pm", modelId: "qwen3-8b" },
            { presetId: "cost_controller", modelId: "qwen3-8b" },
          ],
          rounds: 1,
        }),
      },
    );
    expect(errStreamRes.status).toBe(200);
    const errRaw = await errStreamRes.text();
    expect(errRaw).not.toContain("synthetic_secret_");
    const errFrames = parseSseFrames(errRaw);
    const errorFrame = errFrames.find((f) => f.event === "error");
    expect(errorFrame).toBeDefined();
    expect(errorFrame?.data).toMatchObject({ code: "debate_failed" });
  });

  it("exposes GET /guard, maps 24 GB guard errors to 409/429/503, validates provider, and returns verdict_card", async () => {
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let holdFirst = false;

    const llmCaller: LocalLlmCaller = async (request) => {
      if (holdFirst) {
        await blocked;
      }
      return {
        modelId: request.modelId,
        content:
          request.responseFormat === "json_object"
            ? JSON.stringify({
                summary: "Consensus achieved.",
                consensus: ["Use single local model on 24 GB Mac."],
                divergences: [],
                recommendedNextSteps: ["Deploy guard."],
              })
            : "Juror argument.",
        latencyMs: 8,
      };
    };

    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        hostTotalMemoryBytes: 24 * 1024 ** 3,
        logger: silentLogger(),
      }),
    });

    const guardRes = await app.request("/internal/v1/local-arena/guard");
    expect(guardRes.status).toBe(200);
    const guard = (await guardRes.json()) as {
      constrained_24gb: boolean;
      max_active_debates: number;
      max_concurrency: number;
    };
    expect(guard.constrained_24gb).toBe(true);
    expect(guard.max_active_debates).toBe(1);
    expect(guard.max_concurrency).toBe(2);

    // Invalid persona provider -> 400.
    const badProvider = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Invalid provider test",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b", provider: "remote" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
      }),
    });
    expect(badProvider.status).toBe(400);

    // Multi-local model co-load -> 409 multi_local_model_blocked.
    const multiLocal = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Multi-local block",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "llama3.3-8b" },
        ],
      }),
    });
    expect(multiLocal.status).toBe(409);
    const multiBody = (await multiLocal.json()) as {
      error: { code: string };
    };
    expect(multiBody.error.code).toBe("multi_local_model_blocked");

    // Cloud juror without cloudLlmCaller -> 503 cloud_caller_unavailable.
    const missingCloud = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Cloud unavailable",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b", provider: "local" },
          { presetId: "cost_controller", modelId: "gpt-5", provider: "cloud" },
        ],
      }),
    });
    expect(missingCloud.status).toBe(503);
    const cloudBody = (await missingCloud.json()) as {
      error: { code: string };
    };
    expect(cloudBody.error.code).toBe("cloud_caller_unavailable");

    // Overlapping debate -> 429 jury_busy; first completes with verdict_card.
    holdFirst = true;
    const firstPromise = app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Single active debate",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
        rounds: 1,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const secondRes = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Blocked second debate",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
        rounds: 1,
      }),
    });
    expect(secondRes.status).toBe(429);
    const busyBody = (await secondRes.json()) as { error: { code: string } };
    expect(busyBody.error.code).toBe("jury_busy");

    holdFirst = false;
    releaseBlocked();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    const debate = (await firstRes.json()) as {
      verdict_card: {
        schema_version: number;
        verdict_label: string;
        details_collapsed_by_default: boolean;
      };
    };
    expect(debate.verdict_card.schema_version).toBe(1);
    expect(debate.verdict_card.verdict_label).toBe("consensus");
    expect(debate.verdict_card.details_collapsed_by_default).toBe(true);
  });
});
