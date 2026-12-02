import { requestUrlText } from "@linger/service-kit";
import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  createBuiltInPersona,
  createCustomPersona,
  CyberDebateOrchestrator,
  listBuiltInPersonaPresets,
  parseDebateSynthesis,
  type DebateProgressEvent,
} from "./cyber-debate.js";
import {
  assertLoopbackUrl,
  createLoopbackLlmCaller,
  type LocalLlmCaller,
} from "./types.js";

function silentLogger() {
  return createJsonLogger({ service: "node-services", level: "off" });
}

describe("loopback URL guard and caller", () => {
  it("accepts loopback hosts and rejects remote hosts", () => {
    expect(assertLoopbackUrl("http://127.0.0.1:11434").hostname).toBe(
      "127.0.0.1",
    );
    expect(assertLoopbackUrl("http://localhost:8080/api").hostname).toBe(
      "localhost",
    );
    expect(assertLoopbackUrl("http://[::1]:8000").hostname).toBe("[::1]");

    expect(() => assertLoopbackUrl("https://api.openai.com")).toThrow(
      /non-loopback/i,
    );
    expect(() => assertLoopbackUrl("http://192.168.1.20:11434")).toThrow(
      /non-loopback/i,
    );
    expect(() => assertLoopbackUrl("file:///etc/passwd")).toThrow(
      /http or https/i,
    );
  });

  it("calls loopback chat completions endpoint and parses usage", async () => {
    let capturedUrl = "";
    const caller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: async (input) => {
        capturedUrl = requestUrlText(input);
        return Response.json({
          model: "qwen3-8b-local",
          choices: [{ message: { content: "Loopback reply" } }],
          usage: { prompt_tokens: 42, completion_tokens: 18 },
        });
      },
      nowMs: () => 1000,
    });

    const reply = await caller({
      modelId: "qwen3-8b-local",
      messages: [{ role: "user", content: "Hello" }],
      maxTokens: 128,
      responseFormat: "text",
    });

    expect(capturedUrl).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(reply.content).toBe("Loopback reply");
    expect(reply.promptTokens).toBe(42);
    expect(reply.completionTokens).toBe(18);
  });
});

describe("CyberDebateOrchestrator", () => {
  it("exposes all four built-in personas and supports custom personas", () => {
    const presets = listBuiltInPersonaPresets();
    expect(presets.map((p) => p.id)).toEqual([
      "sharp_pm",
      "paranoid_security",
      "pragmatic_architect",
      "cost_controller",
    ]);

    const pm = createBuiltInPersona("sharp_pm", "qwen3-8b");
    expect(pm.isBuiltIn).toBe(true);
    expect(pm.modelId).toBe("qwen3-8b");

    const custom = createCustomPersona({
      name: "UX Researcher",
      roleLabel: "Research Lead",
      systemPrompt: "Focus on user mental models and friction.",
      modelId: "llama3.3-8b",
      focusTags: ["ux"],
    });
    expect(custom.id).toBe("custom_ux_researcher");
    expect(custom.isBuiltIn).toBe(false);
  });

  it("runs N-round debate, preserves full transcript, enforces concurrency cap, and parses moderator synthesis", async () => {
    let activeCalls = 0;
    let peakConcurrency = 0;
    const seenRequests: { modelId: string; userPrompt: string }[] = [];

    const llmCaller: LocalLlmCaller = async (request) => {
      activeCalls += 1;
      peakConcurrency = Math.max(peakConcurrency, activeCalls);
      const userPrompt = request.messages.at(-1)?.content ?? "";
      seenRequests.push({ modelId: request.modelId, userPrompt });

      await new Promise((resolve) => setTimeout(resolve, 10));
      activeCalls -= 1;

      if (request.responseFormat === "json_object") {
        return {
          modelId: request.modelId,
          content: JSON.stringify({
            summary:
              "Ship local-first architecture with explicit user approval.",
            consensus: [
              "Keep all inference on loopback.",
              "Require human review before overwriting notes.",
            ],
            divergences: [
              {
                topic: "Background training frequency",
                positions: [
                  {
                    personaId: "cost_controller",
                    stance: "Run weekly to preserve battery lifespan.",
                  },
                  {
                    personaId: "sharp_pm",
                    stance: "Run nightly when plugged into AC power.",
                  },
                ],
              },
            ],
            recommendedNextSteps: [
              "Implement AC-power and thermal idle gate.",
              "Add Base-vs-LoRA sandbox comparison.",
            ],
          }),
          promptTokens: 120,
          completionTokens: 90,
          latencyMs: 12,
        };
      }

      return {
        modelId: request.modelId,
        content: `Argument from ${request.modelId} addressing round.`,
        promptTokens: 60,
        completionTokens: 40,
        latencyMs: 10,
      };
    };

    const orchestrator = new CyberDebateOrchestrator({
      llmCaller,
      logger: silentLogger(),
    });
    const events: DebateProgressEvent[] = [];

    const result = await orchestrator.runDebate({
      topic: "Should personal LoRA training run nightly or weekly?",
      personas: [
        createBuiltInPersona("sharp_pm", "qwen3-8b"),
        createBuiltInPersona("paranoid_security", "gemma3-12b"),
        createBuiltInPersona("pragmatic_architect", "deepseek-r1-8b"),
        createBuiltInPersona("cost_controller", "llama3.3-8b"),
      ],
      rounds: 2,
      maxConcurrency: 2,
      moderatorModelId: "qwen3-14b",
      onEvent: (event) => events.push(event),
    });

    expect(peakConcurrency).toBeLessThanOrEqual(2);
    expect(result.requestedRounds).toBe(2);
    expect(result.completedRounds).toBe(2);
    expect(result.rounds).toHaveLength(2);
    expect(result.rounds[0]?.turns).toHaveLength(4);
    expect(result.rounds[1]?.turns).toHaveLength(4);
    expect(result.budgetExhausted).toBe(false);

    // Round 2 prompts must include Round 1 transcript.
    const round2Prompt = seenRequests[4]?.userPrompt ?? "";
    expect(round2Prompt).toContain("=== Round 1 ===");
    expect(round2Prompt).toContain("Sharp PM");

    expect(result.moderatorModelId).toBe("qwen3-14b");
    expect(result.synthesis.parseMode).toBe("structured");
    expect(result.synthesis.consensus).toHaveLength(2);
    expect(result.synthesis.divergences).toHaveLength(1);
    expect(result.synthesis.divergences[0]?.positions).toHaveLength(2);
    expect(result.synthesis.recommendedNextSteps).toHaveLength(2);

    expect(events.filter((e) => e.kind === "round_started")).toHaveLength(2);
    expect(events.filter((e) => e.kind === "turn_completed")).toHaveLength(8);
    expect(events.some((e) => e.kind === "synthesis_started")).toBe(true);
    expect(events.at(-1)?.kind).toBe("debate_completed");
  });

  it("halts early when total token budget is exhausted and still runs synthesis", async () => {
    let personaCalls = 0;
    const llmCaller: LocalLlmCaller = async (request) => {
      if (request.responseFormat === "json_object") {
        return {
          modelId: request.modelId,
          content: JSON.stringify({
            summary: "Synthesized after budget stop.",
            consensus: ["Budget enforced cleanly."],
            divergences: [],
            recommendedNextSteps: [
              "Increase token budget if deeper rounds needed.",
            ],
          }),
          promptTokens: 30,
          completionTokens: 20,
          latencyMs: 5,
        };
      }
      personaCalls += 1;
      return {
        modelId: request.modelId,
        content: "Turn argument",
        promptTokens: 100,
        completionTokens: 100,
        latencyMs: 5,
      };
    };

    const orchestrator = new CyberDebateOrchestrator({
      llmCaller,
      logger: silentLogger(),
    });

    const result = await orchestrator.runDebate({
      topic: "Token cap test",
      personas: [
        createBuiltInPersona("sharp_pm", "m1"),
        createBuiltInPersona("cost_controller", "m2"),
      ],
      rounds: 4,
      maxConcurrency: 1,
      maxTotalTokens: 350,
    });

    expect(result.budgetExhausted).toBe(true);
    expect(personaCalls).toBe(2);
    expect(result.completedRounds).toBe(1);
    expect(result.synthesis.consensus).toContain("Budget enforced cleanly.");
  });

  it("aborts cleanly when AbortSignal fires mid-debate", async () => {
    const controller = new AbortController();
    let callCount = 0;

    const llmCaller: LocalLlmCaller = async (request, signal) => {
      callCount += 1;
      if (callCount === 2) {
        controller.abort(new Error("User opened interactive chat"));
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("aborted");
      }
      return {
        modelId: request.modelId,
        content: "Argument",
        promptTokens: 10,
        completionTokens: 10,
        latencyMs: 2,
      };
    };

    const orchestrator = new CyberDebateOrchestrator({
      llmCaller,
      logger: silentLogger(),
    });

    await expect(
      orchestrator.runDebate({
        topic: "Cancellation test",
        personas: [
          createBuiltInPersona("sharp_pm", "m1"),
          createBuiltInPersona("paranoid_security", "m2"),
        ],
        rounds: 3,
        maxConcurrency: 1,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/User opened interactive chat/i);
  });

  it("falls back safely when moderator returns non-JSON prose", () => {
    const parsed = parseDebateSynthesis(
      "Both engineers agreed on loopback isolation.",
    );
    expect(parsed.parseMode).toBe("fallback");
    expect(parsed.summary).toBe("Both engineers agreed on loopback isolation.");
    expect(parsed.consensus).toEqual([]);
  });
});
