import { describe, expect, it } from "vitest";

import { LocalDecisionClient } from "../../src/memory/local-decision-client.js";

describe("LocalDecisionClient.getStats", () => {
  it("reports disabled state cleanly when disabled", () => {
    const client = new LocalDecisionClient({ enabled: false });
    const stats = client.getStats();
    expect(stats.enabled).toBe(false);
    expect(stats.circuitOpen).toBe(false);
    expect(stats.consecutiveFailures).toBe(0);
    expect(stats.inFlight).toBe(0);
    expect(stats.model).toBe("clef-flash-4bit");
  });

  it("tracks inFlight during evaluation and opens circuit breaker after consecutive failures", async () => {
    let now = 1_000;
    let observedInFlightDuringRequest = 0;
    let shouldFail = false;

    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
      decisionModel: "clef-flash-4bit",
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 10_000,
      now: () => now,
      fetch: async () => {
        observedInFlightDuringRequest = client.getStats().inFlight;
        if (shouldFail) {
          return new Response("upstream error", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            answers: {
              status: {
                type: "choice",
                choice: "current",
                probabilities: { current: 0.9, superseded: 0.1 },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const request = {
      state: "evidence text",
      questions: {
        status: {
          type: "choice" as const,
          instructions: "classify",
          criteria: { current: "still true", superseded: "replaced" },
        },
      },
    };

    const okResult = await client.evaluateSystemOne(request);
    expect(okResult).not.toBeNull();
    expect(observedInFlightDuringRequest).toBe(1);
    expect(client.getStats().inFlight).toBe(0);
    expect(client.getStats().consecutiveFailures).toBe(0);
    expect(client.getStats().circuitOpen).toBe(false);

    shouldFail = true;
    await client.evaluateSystemOne(request);
    await client.evaluateSystemOne(request);

    const openStats = client.getStats();
    expect(openStats.consecutiveFailures).toBe(2);
    expect(openStats.circuitOpen).toBe(true);
    expect(openStats.inFlight).toBe(0);

    now += 11_000;
    expect(client.getStats().circuitOpen).toBe(false);
  });
});
